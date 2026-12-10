/**
 * Result PDF extraction (Phase 2 Stage A, design doc §6; Stage B
 * backend swap 2026-11-30).
 *
 * The Result PDF is a SCANNED IMAGE (no text layer — its text is drawn
 * as vector paths). Pipeline:
 *   1. pdfjs-dist + `@napi-rs/canvas` render each page to pixels
 *      (`render.server.ts`) — the pure-JS replacement for
 *      `pdftoppm`; no poppler binary is needed.
 *   2. Orientation is auto-detected: the page is tried at 0/90/180/270°
 *      and the orientation whose header OCR contains "Result Sheet" /
 *      "Programme" / "Batch No" wins (the supplied PDF is landscape
 *      content on a portrait page and needs a 90° clockwise turn).
 *   3. The table grid is found by scanning for long horizontal/vertical
 *      dark runs; row bands and LG/GP column pairs follow the grid.
 *   4. Each cell is OCR'd individually with tesseract.js (WASM)
 *      (`ocr.server.ts`) — the pure-JS replacement for the `tesseract`
 *      binary; `--psm 7`, TSV for confidence. Full-page OCR FAILS on
 *      this dense table (verified during Stage A: 0 roll numbers
 *      recovered at 300 dpi psm 6), while per-cell OCR recovers 25/25
 *      roll numbers on page 1. Cells with no ink are skipped without
 *      an OCR call.
 *   5. Header (examination, programme, year/term, batch, academic year)
 *      is parsed from the region above the table.
 *
 * OCR is imperfect on this dense table — that is why Admin preview +
 * correction is MANDATORY and nothing here auto-publishes. Every record
 * carries its OCR confidence; low-confidence cells are flagged
 * `ambiguous` for admin review.
 *
 * Server dependencies: NONE beyond npm (pdfjs-dist, @napi-rs/canvas,
 * tesseract.js with vendored `eng.traineddata`). Render's native Node
 * image ships no poppler/tesseract binaries and none are needed
 * anymore. Missing/unloadable JS backends fail CLOSED with a clear
 * message. No page image is kept or logged.
 *
 * Server-only: uses node:fs. Never import from client code.
 */
import { decodePng, encodePngGray, rotateCcw, crop, darkPixelCount, type GrayImage } from "./png.ts";
import { getPdfPageCount, renderPdfPageToPng } from "./render.server.ts";
import { ocrToText, ocrToTsv, type TsvWord } from "./ocr.server.ts";

export interface ExtractedResultRecord {
  studentIdRaw: string;
  courseCodeRaw: string;
  courseTitleRaw: string;
  letterGrade: string | null;
  gradePoint: string | null;
  /** regular | retake | supplementary — from the `*` marker (R/S footnote). */
  status: "regular" | "retake" | "supplementary";
  ocrConfidence: number | null;
  /** Low confidence or unparseable grade — needs admin review. */
  ambiguous: boolean;
  page: number;
}

export interface ResultHeader {
  examination: string | null;
  programme: string | null;
  yearTerm: string | null;
  batch: string | null;
  academicYear: string | null;
  printedOn: string | null;
  pageCount: number | null;
}

export interface ResultExtraction {
  header: ResultHeader;
  courses: { code: string; title: string }[];
  records: ExtractedResultRecord[];
  pagesProcessed: number[];
  warnings: string[];
}

export interface ExtractResultPdfOptions {
  /** 1-based pages to process (default: all). Page 1 only keeps tests fast. */
  pages?: number[];
  dpi?: number;
  /**
   * Quarter turns CCW the page needs (0-3), when already known — skips
   * the orientation probe. The background job learns it from page 1
   * and passes it for later pages.
   */
  orientationTurns?: number;
}

const ROLL_RE = /(\d{3}-\d{3}-\d{3})/;
const COURSE_CODE_RE = /([A-Z]{2,4}-\d{3})/;
const GRADE_RE = /^([A-F][+-]?)(?:\*?\(([RS])\))?$/;
const GP_RE = /^(\d(?:\.\d{1,2})?)$/;

function wordsToText(words: TsvWord[]): string {
  return words.map((w) => w.text).join(" ");
}

async function ocrWords(image: GrayImage, psm: "6" | "7"): Promise<TsvWord[]> {
  return ocrToTsv(encodePngGray(image), psm);
}

async function ocrPlainText(image: GrayImage, psm: "6" | "7"): Promise<string> {
  return ocrToText(encodePngGray(image), psm);
}

/**
 * Crop a table cell to its ink bounding box, with a white border.
 *
 * A full-cell crop defeats Tesseract on these short grade tokens: the
 * mostly-empty cell plus the grid lines at its edges makes psm 7 read
 * "3.5" as empty and "0" as "OO". Trimming to the ink (grid lines
 * excluded — ink within 4 px of the cell border is ignored) with an
 * 8 px white border reads the same cells exactly ("3.5", "A-").
 * Returns null when the cell holds no ink.
 */
export function trimCellToInk(
  image: GrayImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  pad = 6,
): GrayImage | null {
  const w = x1 - x0;
  const h = y1 - y0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let y = 0; y < h; y += 1) {
    const base = (y0 + y) * image.width + x0;
    for (let x = 0; x < w; x += 1) {
      if (image.data[base + x] < 200) {
        if (x <= 4 || x >= w - 5 || y <= 4 || y >= h - 5) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (minX === Infinity) return null;
  const cx0 = Math.max(0, minX - pad);
  const cy0 = Math.max(0, minY - pad);
  const cx1 = Math.min(w, maxX + pad + 1);
  const cy1 = Math.min(h, maxY + pad + 1);
  const inner = crop(image, x0 + cx0, y0 + cy0, x0 + cx1, y0 + cy1);
  const border = 8;
  const out: GrayImage = {
    width: inner.width + border * 2,
    height: inner.height + border * 2,
    data: Buffer.alloc((inner.width + border * 2) * (inner.height + border * 2), 255),
  };
  for (let y = 0; y < inner.height; y += 1) {
    out.data.set(
      inner.data.subarray(y * inner.width, (y + 1) * inner.width),
      (y + border) * out.width + border,
    );
  }
  return out;
}

/** Long horizontal dark runs -> grid line y-centers (clustered). */
function detectLines(image: GrayImage, horizontal: boolean): number[] {
  const { width, height } = image;
  const lines: number[] = [];
  if (horizontal) {
    const x0 = Math.floor(width * 0.04);
    const x1 = Math.ceil(width * 0.96);
    const span = x1 - x0;
    for (let y = 0; y < height; y += 1) {
      let dark = 0;
      const base = y * width;
      for (let x = x0; x < x1; x += 1) if (image.data[base + x] < 128) dark += 1;
      if (dark > span * 0.55) lines.push(y);
    }
  } else {
    const y0 = Math.floor(height * 0.05);
    const y1 = Math.ceil(height * 0.95);
    const span = y1 - y0;
    for (let x = 0; x < width; x += 1) {
      let dark = 0;
      for (let y = y0; y < y1; y += 1) if (image.data[y * width + x] < 128) dark += 1;
      if (dark > span * 0.55) lines.push(x);
    }
  }
  // Cluster consecutive rows/cols (a thick rule is several px wide).
  const clusters: number[][] = [];
  for (const v of lines) {
    const last = clusters[clusters.length - 1];
    if (last && v - last[last.length - 1] <= 3) last.push(v);
    else clusters.push([v]);
  }
  return clusters.map((c) => Math.round(c.reduce((a, b) => a + b, 0) / c.length));
}

function parseHeaderText(text: string): ResultHeader {
  // Programme: parse LINE-based. The flat psm-6 reading order interleaves
  // decorative header text between the programme line and the year line,
  // so a flat regex over-captures ("... Engineering <garbage> Result
  // Sheet"). The programme is one printed line: take the text after
  // "Programme:" on that line, cut at any year/Batch/Result Sheet marker.
  let programme: string | null = null;
  const progLine = text.split(/\n/).find((l) => /Programme:/i.test(l));
  if (progLine) {
    const after = (progLine.split(/Programme:/i)[1] ?? "").trim();
    programme =
      after
        .split(/\s+\d+(?:st|nd|rd|th)\s+year/i)[0]
        .split(/\s+Batch\s*No/i)[0]
        .split(/\s+Result Sheet/i)[0]
        .trim() || null;
  }
  const flat = text.replace(/\s+/g, " ");
  const exam = /(Spring|Autumn|Summer)\s+Term\s+Final\s+Examination[-\s]*(\d{4})/i.exec(flat);
  if (!programme) {
    // Fallback when the programme line was not isolated (periods in
    // "B.Sc." mean the capture must not stop at the first ".").
    const prog = /Programme:\s*(.+?)(?:\s+\d+(?:st|nd|rd|th)\s+year|\s+Batch\s*No|\s+Result Sheet|\s*$)/i.exec(flat);
    programme = prog ? prog[1].trim() : null;
  }
  const yearTerm = /(\d+(?:st|nd|rd|th))\s+year\s*:?\s*(\d+(?:st|nd|rd|th))\s+term/i.exec(flat);
  const batch = /Batch\s*No:\s*(\d+(?:st|nd|rd|th)?)/i.exec(flat);
  const acad = /Academic\s*Year:\s*(Spring|Autumn|Summer)\s*(\d{4})/i.exec(flat);
  const printed = /Printed on\s*(\d{2}\/\d{2}\/\d{4})/i.exec(flat);
  const pages = /Page\s*(\d+)\s*\/\s*(\d+)/i.exec(flat);
  return {
    examination: exam ? `${exam[1]} Term Final Examination - ${exam[2]}` : null,
    programme,
    yearTerm: yearTerm ? `${yearTerm[1]} year ${yearTerm[2]} term` : null,
    batch: batch ? batch[1] : null,
    academicYear: acad ? `${acad[1]} ${acad[2]}` : null,
    printedOn: printed ? printed[1] : null,
    pageCount: pages ? Number(pages[2]) : null,
  };
}

interface PageGeometry {
  hLines: number[];
  vLines: number[];
  /** Index into hLines of the LG/GP header band's bottom line. */
  headerBottomIdx: number;
  courses: { code: string; title: string; xCenter: number }[];
}

/** Parse one cell's OCR into a letter grade (+status) or a grade point. */
export function parseGradeCell(text: string): {
  letterGrade: string | null;
  status: "regular" | "retake" | "supplementary";
  gradePoint: string | null;
  ambiguous: boolean;
} {
  const t = text.replace(/[\s|]+/g, "").replace(/—/g, "-").trim();
  if (t === "") return { letterGrade: null, status: "regular", gradePoint: null, ambiguous: false };
  // Grade point is a bare number; letter grades contain a letter.
  if (/^\d/.test(t) && GP_RE.test(t)) {
    return { letterGrade: null, status: "regular", gradePoint: t, ambiguous: false };
  }
  const m = GRADE_RE.exec(t);
  if (m) {
    return {
      letterGrade: m[1],
      status: m[2] === "R" ? "retake" : m[2] === "S" ? "supplementary" : "regular",
      gradePoint: null,
      ambiguous: false,
    };
  }
  // Grade point with the decimal point lost by OCR ("325" -> 3.25,
  // "25" -> 2.50, "375" -> 3.75, "400" -> 4.00). Only values on the
  // printed scale are repaired; anything else stays ambiguous.
  // Every repair is flagged ambiguous so Admin still reviews it.
  const missingDecimal = /^(\d{2,3})$/.exec(t);
  if (missingDecimal) {
    const digits = missingDecimal[1];
    const value = Number(digits) / (digits.length === 3 ? 100 : 10);
    const known = [4, 3.75, 3.5, 3.25, 3, 2.75, 2.5, 2.25, 2, 0];
    if (known.includes(value)) {
      return { letterGrade: null, status: "regular", gradePoint: value.toFixed(2), ambiguous: true };
    }
  }
  // LG/GP order flip inside one cell ("+ A", "A-3.5", "3.5A-"): the
  // cell holds both tokens. Return both — the caller merges them
  // into the record — flagged ambiguous, never silently re-ordered
  // into a clean grade.
  const gradeToken = /([A-F][+-]?(?:\*?\([RS]\))?)/.exec(t);
  const pointToken = /(\d(?:\.\d{1,2})?)/.exec(t);
  if (gradeToken && pointToken) {
    const gm = GRADE_RE.exec(gradeToken[1]);
    const point = Number(pointToken[1]);
    if (gm && Number.isFinite(point) && point >= 0 && point <= 4) {
      return {
        letterGrade: gm[1],
        status: gm[2] === "R" ? "retake" : gm[2] === "S" ? "supplementary" : "regular",
        gradePoint: pointToken[1],
        ambiguous: true,
      };
    }
  }
  // "+" printed before the letter ("+ A" -> "A+").
  const plusFirst = /^\+([A-F][+-]?)$/.exec(t);
  if (plusFirst) {
    return { letterGrade: `${plusFirst[1]}+`, status: "regular", gradePoint: null, ambiguous: true };
  }
  // Common OCR confusions: "F*(S)" read as "F*(5)" / "F*(8)", "A-" as "A_",
  // "+" read as "t" ("Bt" -> "B+", "At+" -> "A+"), and the retake /
  // supplementary marker mangled ("FXR)", "FAR)", "FR)" -> "F*(R)").
  // Every repair is flagged ambiguous below so Admin still reviews it.
  const fixed = t
    .replace(/\(\s*[58]\s*\)/, "(S)")
    .replace(/[—_]/g, "-")
    .replace(/([A-F])t\+?$/, "$1+")
    .replace(/^([A-F])[^()+\-]*\(?([RS])\)$/, "$1*($2)");
  const m2 = GRADE_RE.exec(fixed);
  if (m2) {
    return {
      letterGrade: m2[1],
      status: m2[2] === "R" ? "retake" : m2[2] === "S" ? "supplementary" : "regular",
      gradePoint: null,
      ambiguous: true,
    };
  }
  return { letterGrade: null, status: "regular", gradePoint: null, ambiguous: true };
}

async function processPage(
  image: GrayImage,
  pageNo: number,
  warnings: string[],
): Promise<{ header: ResultHeader; courses: { code: string; title: string }[]; records: ExtractedResultRecord[] }> {
  const hLines = detectLines(image, true);
  const vLines = detectLines(image, false);
  if (hLines.length < 5 || vLines.length < 4) {
    warnings.push(`page ${pageNo}: table grid not found (${hLines.length} horizontal, ${vLines.length} vertical lines)`);
    return { header: parseHeaderText(""), courses: [], records: [] };
  }
  // Header text: everything above the first grid line.
  const headerImg = crop(image, 0, 0, image.width, hLines[0]);
  const headerText = await ocrPlainText(headerImg, "6");
  const header = parseHeaderText(headerText);
  // Footer strip ("Printed on ...", "Page N/M") lives below the table.
  const footerImg = crop(image, 0, Math.floor(image.height * 0.9), image.width, image.height);
  const footerText = await ocrPlainText(footerImg, "6");
  const footer = parseHeaderText(footerText);
  if (footer.printedOn) header.printedOn = footer.printedOn;
  if (footer.pageCount) header.pageCount = footer.pageCount;

  // Header zone (first lines) -> LG/GP band + course codes, via TSV.
  const zoneBottom = hLines[Math.min(3, hLines.length - 1)];
  const zoneImg = crop(image, 0, hLines[0], image.width, zoneBottom);
  const zoneWords = await ocrWords(zoneImg, "6");
  // Words are relative to the zone crop; shift y back.
  const lgY = zoneWords
    .filter((w) => w.text === "LG" || w.text === "GP")
    .map((w) => w.y + hLines[0]);
  let headerBottomIdx = 2; // observed geometry: data starts after line 2
  if (lgY.length > 0) {
    const y = lgY[0];
    for (let i = 0; i < hLines.length - 1; i += 1) {
      if (y >= hLines[i] && y < hLines[i + 1]) {
        headerBottomIdx = i + 1;
        break;
      }
    }
  } else {
    // NOTE (WASM backend): tesseract.js does not return the small
    // LG/GP labels from the zone read (nor from the isolated LG/GP
    // band — too sparse for its block segmenter), so this fallback is
    // the NORMAL path for this backend, not an error. The assumed
    // geometry (data after grid line 3) is verified by the real-PDF
    // test: 52 records / 25 roll numbers on page 1.
    warnings.push(`page ${pageNo}: LG/GP header row not found by OCR — assuming data starts after grid line 3`);
  }

  // Course codes + titles from the zone words above the LG/GP band.
  const codeWords = zoneWords
    .filter((w) => COURSE_CODE_RE.test(w.text))
    .map((w) => {
      const m = COURSE_CODE_RE.exec(w.text);
      return { code: m ? m[1] : w.text, x: w.x + w.w / 2, y: w.y + hLines[0] };
    })
    .sort((a, b) => a.x - b.x);
  const courses: { code: string; title: string; xCenter: number }[] = [];
  for (let i = 0; i < codeWords.length; i += 1) {
    const c = codeWords[i];
    const nextX = i + 1 < codeWords.length ? codeWords[i + 1].x : image.width;
    const titleWords = zoneWords
      .filter((w) => w.x + w.w / 2 > c.x + 40 && w.x + w.w / 2 < nextX && w.y + hLines[0] < hLines[headerBottomIdx])
      .filter((w) => !/^(LG|GP|Roll|Number)$/.test(w.text))
      .sort((a, b) => a.x - b.x)
      .map((w) => w.text);
    // The zone OCR can repeat a word ("Data Structure Lab Lab"); drop
    // consecutive duplicates before joining.
    const title = titleWords
      .filter((w, i) => i === 0 || w !== titleWords[i - 1])
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    courses.push({ code: c.code, title, xCenter: c.x });
  }
  if (courses.length === 0) {
    warnings.push(`page ${pageNo}: no course codes found in the table header`);
    return { header, courses: [], records: [] };
  }

  // Column pairs from vertical lines: [roll | LG GP | LG GP | ...].
  // Expected: 2 + 2*courses lines. Use the detected lines in order; if the
  // count mismatches, fall back to equal slicing between first/last line.
  let bounds: number[];
  if (vLines.length === 2 + 2 * courses.length) {
    bounds = vLines;
  } else {
    warnings.push(
      `page ${pageNo}: expected ${2 + 2 * courses.length} vertical grid lines, found ${vLines.length} — slicing columns evenly`,
    );
    const left = vLines[0];
    const right = vLines[vLines.length - 1];
    const n = 1 + courses.length * 2;
    bounds = Array.from({ length: n + 1 }, (_, i) => Math.round(left + ((right - left) * i) / n));
  }
  const rollX = [bounds[0], bounds[1]];
  const colPairs = courses.map((_, j) => [bounds[1 + 2 * j], bounds[2 + 2 * j], bounds[3 + 2 * j]]);

  const records: ExtractedResultRecord[] = [];
  const dataStart = headerBottomIdx;
  for (let r = dataStart; r < hLines.length - 1; r += 1) {
    const y0 = hLines[r] + 2;
    const y1 = hLines[r + 1] - 2;
    if (y1 - y0 < 10) continue;
    // Roll number cell (psm 7, single line) — trimmed to its ink so the
    // grid lines don't confuse Tesseract.
    const rollImg = trimCellToInk(image, rollX[0] + 2, y0, rollX[1] - 2, y1);
    if (!rollImg) {
      warnings.push(`page ${pageNo} row ${r - dataStart + 1}: roll number cell is empty — row skipped`);
      continue;
    }
    const rollWords = await ocrWords(rollImg, "7");
    const rollText = wordsToText(rollWords);
    // A Roll Number wrapped across text fragments ("232-115- 149")
    // does not match ROLL_RE with the space in place. Retry on the
    // whitespace-stripped text; a repair is flagged ambiguous on the
    // row's records below, never silently accepted.
    let rollMatch = ROLL_RE.exec(rollText);
    let rollWrapped = false;
    if (!rollMatch) {
      rollMatch = ROLL_RE.exec(rollText.replace(/[\s|]+/g, ""));
      rollWrapped = Boolean(rollMatch);
      if (rollWrapped) {
        warnings.push(`page ${pageNo} row ${r - dataStart + 1}: roll number wrapped across fragments ("${rollText.trim()}") — repaired, needs Admin review`);
      }
    }
    if (!rollMatch) {
      warnings.push(`page ${pageNo} row ${r - dataStart + 1}: roll number not readable ("${rollText.trim()}") — row skipped`);
      continue;
    }
    // Multi-row cell grouping: several students' values stacked in
    // one row band. The band's first roll is kept (below) but every
    // record from the band is flagged ambiguous so the publish gate
    // blocks until Admin reviews — the extra rolls are never silently
    // dropped, and never silently assigned to the first roll.
    const rollsInBand = [
      ...new Set(
        [...rollText.matchAll(/\d{3}-\d{3}-\d{3}/g)].map((mm) => mm[1]),
      ),
    ];
    const multiRollBand = rollsInBand.length > 1;
    if (multiRollBand) {
      warnings.push(`page ${pageNo} row ${r - dataStart + 1}: ${rollsInBand.length} roll numbers in one row band (${rollsInBand.join(", ")}) — records flagged ambiguous for Admin review`);
    }
    const studentIdRaw = rollMatch[1];
    for (let j = 0; j < courses.length; j += 1) {
      const [lgX0, lgX1, gpX1] = colPairs[j];
      const course = courses[j];
      let letterGrade: string | null = null;
      let gradePoint: string | null = null;
      let status: "regular" | "retake" | "supplementary" = "regular";
      let confidence: number | null = null;
      let ambiguous = rollWrapped || multiRollBand;
      let anyInk = false;
      // LG cell — trimmed to its ink (see trimCellToInk).
      const lgInk = darkPixelCount(image, lgX0 + 4, y0 + 3, lgX1 - 4, y1 - 3);
      if (lgInk > 40) {
        anyInk = true;
        const lgImg = trimCellToInk(image, lgX0 + 3, y0, lgX1 - 3, y1);
        if (!lgImg) {
          ambiguous = true;
        } else {
          const lgWords = await ocrWords(lgImg, "7");
          const lgText = wordsToText(lgWords);
          const confs = lgWords.map((w) => w.conf).filter((c) => c >= 0);
          if (confs.length > 0) confidence = Math.min(...confs);
          const parsed = parseGradeCell(lgText);
          letterGrade = parsed.letterGrade;
          status = parsed.status;
          // LG/GP order flip inside the LG cell ("A- 3.5"): the cell
          // also carried the point — keep it, flagged ambiguous by
          // the parser.
          if (parsed.gradePoint !== null) gradePoint = parsed.gradePoint;
          if (parsed.ambiguous) ambiguous = true;
          if (parsed.letterGrade === null && lgText.trim() !== "") {
            ambiguous = true;
            warnings.push(`page ${pageNo} ${studentIdRaw} ${course.code}: LG cell unreadable ("${lgText.trim()}")`);
          }
        }
      }
      // GP cell — trimmed to its ink (see trimCellToInk).
      const gpInk = darkPixelCount(image, lgX1 + 4, y0 + 3, gpX1 - 4, y1 - 3);
      if (gpInk > 40) {
        anyInk = true;
        const gpImg = trimCellToInk(image, lgX1 + 3, y0, gpX1 - 3, y1);
        if (!gpImg) {
          ambiguous = true;
        } else {
          const gpWords = await ocrWords(gpImg, "7");
          const gpText = wordsToText(gpWords);
          const confs = gpWords.map((w) => w.conf).filter((c) => c >= 0);
          if (confs.length > 0) confidence = confidence === null ? Math.min(...confs) : Math.min(confidence, ...confs);
          const parsed = parseGradeCell(gpText);
          gradePoint = parsed.gradePoint;
          // LG/GP order flip inside the GP cell ("3.5 A-"): the cell
          // also carried the letter — keep it, flagged ambiguous by
          // the parser.
          if (parsed.letterGrade !== null) {
            letterGrade = parsed.letterGrade;
            status = parsed.status;
          }
          if (parsed.ambiguous) ambiguous = true;
          if (parsed.gradePoint === null && gpText.trim() !== "") {
            ambiguous = true;
            warnings.push(`page ${pageNo} ${studentIdRaw} ${course.code}: GP cell unreadable ("${gpText.trim()}")`);
          }
        }
      }
      if (!anyInk) continue; // student has no grade for this course on this page
      if (confidence !== null && confidence < 60) ambiguous = true;
      if (letterGrade === null && gradePoint === null) {
        ambiguous = true;
        warnings.push(`page ${pageNo} ${studentIdRaw} ${course.code}: cell has ink but no grade could be parsed`);
        continue;
      }
      records.push({
        studentIdRaw,
        courseCodeRaw: course.code,
        courseTitleRaw: course.title,
        letterGrade,
        gradePoint,
        status,
        ocrConfidence: confidence,
        ambiguous,
        page: pageNo,
      });
    }
  }
  return { header, courses: courses.map((c) => ({ code: c.code, title: c.title })), records };
}

/** Detect the rotation (quarter turns CCW) that makes the header readable. */
async function detectOrientation(pageImage: GrayImage): Promise<number> {
  let bestTurns = 0;
  let bestScore = -1;
  for (let turns = 0; turns < 4; turns += 1) {
    const rotated = rotateCcw(pageImage, turns);
    const probe = crop(rotated, 0, 0, rotated.width, Math.floor(rotated.height * 0.25));
    const text = await ocrPlainText(probe, "6");
    const flat = text.replace(/\s+/g, " ");
    let score = 0;
    if (/Result Sheet/i.test(flat)) score += 3;
    if (/Programme:/i.test(flat)) score += 2;
    if (/Batch\s*No:/i.test(flat)) score += 2;
    if (/Metropolitan/i.test(flat)) score += 1;
    if (/Examination/i.test(flat)) score += 1;
    if (score > bestScore) {
      bestScore = score;
      bestTurns = turns;
    }
  }
  return bestTurns;
}

/** Extract a scanned Result PDF file into header + courses + records. */
export async function extractResultPdf(
  pdfPath: string,
  options: ExtractResultPdfOptions = {},
): Promise<ResultExtraction> {
  const dpi = options.dpi ?? 300;
  const totalPages = await getPdfPageCount(pdfPath);
  const wanted = options.pages ?? (totalPages > 0 ? Array.from({ length: totalPages }, (_, i) => i + 1) : []);
  if (wanted.length === 0) throw new Error("could not determine the Result PDF page count");
  const warnings: string[] = [];

  // Orientation probe on page 1 at 150 dpi (fast), unless the caller
  // already knows the rotation (the background job learns it from
  // page 1 and passes it for later pages).
  let turns = options.orientationTurns;
  if (turns === undefined || !Number.isInteger(turns) || turns < 0 || turns > 3) {
    const probePng = await renderPdfPageToPng(pdfPath, 1, 150);
    turns = await detectOrientation(decodePng(probePng));
    if (turns === 0) warnings.push("orientation probe found no readable header at any rotation — using 0°");
  }

  const records: ExtractedResultRecord[] = [];
  let header: ResultHeader = {
    examination: null,
    programme: null,
    yearTerm: null,
    batch: null,
    academicYear: null,
    printedOn: null,
    pageCount: totalPages || null,
  };
  let courses: { code: string; title: string }[] = [];
  const pagesProcessed: number[] = [];
  for (const pageNo of wanted) {
    let image: GrayImage;
    try {
      image = rotateCcw(decodePng(await renderPdfPageToPng(pdfPath, pageNo, dpi)), turns);
    } catch (err) {
      warnings.push(`page ${pageNo}: render failed (${err instanceof Error ? err.message : String(err)}) — skipped`);
      continue;
    }
    const res = await processPage(image, pageNo, warnings);
    if (pageNo === wanted[0] || !header.programme) {
      if (res.header.programme) header = { ...res.header, pageCount: header.pageCount };
      else if (pageNo === wanted[0]) header = { ...header, ...res.header, pageCount: header.pageCount };
    }
    if (courses.length === 0) courses = res.courses;
    records.push(...res.records);
    pagesProcessed.push(pageNo);
  }
  return { header, courses, records, pagesProcessed, warnings };
}

/**
 * Routine PDF extraction (Phase 2 Stage A, design doc §5; Stage B
 * backend swap 2026-11-30).
 *
 * The Routine PDF is TEXT-based (Google Sheets export), so extraction is
 * positional text parsing — no OCR. `pdfjs-dist` (`getTextContent`)
 * gives every text run with its position; runs are split into words
 * and fed to the same positional parser (`extractFromWords`) that the
 * old `pdftotext -bbox` path used, so the parsing logic and its test
 * expectations are unchanged.
 *
 * Server dependency: NONE beyond npm. pdfjs-dist is a pure-JS PDF
 * reader — no `pdftotext` (poppler-utils) binary is needed, which is
 * what makes this work on Render's native Node image (it ships no
 * poppler tools). The extractor fails CLOSED with a clear message when
 * the PDF cannot be read; it never invents entries.
 *
 * Server-only: uses node:fs. Never import from client code.
 */
import { readFile } from "node:fs/promises";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"] as const;
export type DayName = (typeof DAY_NAMES)[number];

export interface RoutineSlot {
  index: number;
  startTime: string; // "09:00" 24h
  endTime: string; // "10:30" 24h
  label: string; // "9:00 AM - 10:30 AM" as printed
}

export interface RoutineEntry {
  batchNo: string; // "58"
  batchLabel: string; // "58 A" as printed (combined labels stay raw here)
  section: string; // "A" (combined labels are SPLIT — one entry per section)
  studentCount: number | null;
  dayOfWeek: number; // 0=Sunday .. 4=Thursday
  dayName: DayName;
  slotIndex: number;
  startTime: string;
  endTime: string;
  courseShortForm: string;
  room: string | null;
  facultyShortForm: string | null;
  rawCourse: string;
  rawRoom: string | null;
  rawFaculty: string | null;
  page: number;
}

export interface RoutineExtraction {
  university: string | null;
  term: string | null;
  sessionYear: string | null;
  sessionName: string | null;
  slots: RoutineSlot[];
  days: DayName[];
  entries: RoutineEntry[];
  warnings: string[];
}

/** The six slots printed in the Autumn 2026 routine (fallback only). */
export const FALLBACK_SLOTS: RoutineSlot[] = [
  { index: 0, startTime: "09:00", endTime: "10:30", label: "9:00 AM - 10:30 AM" },
  { index: 1, startTime: "10:30", endTime: "12:00", label: "10:30 AM - 12:00 PM" },
  { index: 2, startTime: "12:00", endTime: "13:30", label: "12:00 PM - 1:30 PM" },
  { index: 3, startTime: "13:30", endTime: "15:00", label: "1:30 PM - 3:00 PM" },
  { index: 4, startTime: "15:00", endTime: "16:30", label: "3:00 PM - 4:30 PM" },
  { index: 5, startTime: "16:30", endTime: "18:00", label: "4:30 PM - 6:00 PM" },
];

interface BboxWord {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
  text: string;
  page: number;
  pageWidth: number;
}

const WORD_RE =
  /<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g;
const PAGE_RE = /<page width="([\d.]+)" height="([\d.]+)">/g;

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** Parse `pdftotext -bbox` XHTML into words (pure, unit-testable). */
export function parseBboxXml(xml: string): BboxWord[] {
  const pages: { start: number; width: number }[] = [];
  for (const m of xml.matchAll(PAGE_RE)) {
    pages.push({ start: m.index ?? 0, width: Number(m[1]) });
  }
  const words: BboxWord[] = [];
  for (const m of xml.matchAll(WORD_RE)) {
    const idx = m.index ?? 0;
    let page = 0;
    let pageWidth = 842;
    for (let i = 0; i < pages.length; i += 1) {
      if (pages[i].start <= idx) {
        page = i;
        pageWidth = pages[i].width;
      }
    }
    words.push({
      xMin: Number(m[1]),
      yMin: Number(m[2]),
      xMax: Number(m[3]),
      yMax: Number(m[4]),
      text: decodeXmlEntities(m[5]),
      page,
      pageWidth,
    });
  }
  return words;
}

/** "9:00" + "AM" -> "09:00"; "1:30" + "PM" -> "13:30". */
export function to24h(hour: string, minute: string, ampm: string): string | null {
  const h = Number(hour);
  const m = Number(minute);
  if (!Number.isInteger(h) || h < 1 || h > 12 || !Number.isInteger(m) || m < 0 || m > 59) return null;
  let hh = h % 12;
  if (ampm.toUpperCase() === "PM") hh += 12;
  return `${String(hh).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

const TIME_WORD_RE = /^(\d{1,2}):(\d{2})$/;

/**
 * Derive the six time slots from a page's header words. The header line
 * holds 12 time tokens (start+end per slot) in x order; pairing them
 * sequentially gives the slots. Falls back to FALLBACK_SLOTS (with a
 * warning) when the header cannot be parsed.
 */
export function parseSlots(pageWords: BboxWord[], warnings: string[]): RoutineSlot[] {
  // Header words sit near the top of the page (y < 30% of the max y here
  // is unreliable — instead take words that look like times anywhere on
  // the page, in reading order; the header is the only place times
  // appear in this document).
  const times: { x: number; text: string; next: string | null }[] = [];
  const sorted = [...pageWords].sort((a, b) => a.yMin - b.yMin || a.xMin - b.xMin);
  for (let i = 0; i < sorted.length; i += 1) {
    const w = sorted[i];
    if (!TIME_WORD_RE.test(w.text)) continue;
    // The AM/PM marker is the next word on the same line.
    const ampm = sorted
      .slice(i + 1, i + 3)
      .find((n) => Math.abs(n.yMin - w.yMin) < 3 && /^(AM|PM)$/i.test(n.text));
    times.push({ x: w.xMin, text: w.text, next: ampm ? ampm.text.toUpperCase() : null });
  }
  // Times must come in start/end pairs, six pairs, x-ascending. Dedupe
  // repeated header rows (some pages print the header twice).
  const slots: RoutineSlot[] = [];
  const seen = new Set<string>();
  for (let i = 0; i + 1 < times.length && slots.length < 6; i += 2) {
    const s = times[i];
    const e = times[i + 1];
    if (!s.next || !e.next) continue;
    const sm = TIME_WORD_RE.exec(s.text);
    const em = TIME_WORD_RE.exec(e.text);
    if (!sm || !em) continue;
    const start = to24h(sm[1], sm[2], s.next);
    const end = to24h(em[1], em[2], e.next);
    if (!start || !end) continue;
    const key = `${start}-${end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    slots.push({ index: slots.length, startTime: start, endTime: end, label: `${s.text} ${s.next} - ${e.text} ${e.next}` });
  }
  if (slots.length !== 6) {
    warnings.push(
      `slot header parsed ${slots.length} slot(s), expected 6 — falling back to the standard six slots`,
    );
    return FALLBACK_SLOTS;
  }
  return slots;
}

/** Room tokens as printed: 503, 405, E6, E-2, GL-1, GL2, L70, E5, 109 … */
export const ROOM_RE = /^(\d{2,4}[A-Z]?|E-?\d|GL-?\d+|L\d+)$/;
/** Faculty short forms: SAS, SRC, New1, AJMJ, BKD … */
const FACULTY_RE = /^[A-Za-z]{2,4}\d?$/;

interface SlotTokens {
  course: string;
  room: string | null;
  faculty: string | null;
  ambiguous: boolean;
}

/** Split one slot's tokens (x order) into course / room / faculty. */
export function splitSlotTokens(tokens: string[]): SlotTokens {
  if (tokens.length === 0) return { course: "", room: null, faculty: null, ambiguous: false };
  const roomIdx = tokens.findIndex((t) => ROOM_RE.test(t));
  if (roomIdx === -1) {
    if (tokens.length === 1) return { course: tokens[0], room: null, faculty: null, ambiguous: true };
    // No room detected: last token is the faculty form, the rest the course.
    return {
      course: tokens.slice(0, -1).join(" "),
      room: null,
      faculty: tokens[tokens.length - 1],
      ambiguous: true,
    };
  }
  const course = tokens.slice(0, roomIdx).join(" ");
  const room = tokens[roomIdx];
  const after = tokens.slice(roomIdx + 1);
  const faculty = after.length > 0 ? after.join(" ") : null;
  const ambiguous =
    course === "" || (faculty !== null && !FACULTY_RE.test(faculty)) || after.length > 1;
  return { course, room, faculty, ambiguous };
}

const BATCH_ROW_RE = /^\d{2}$/;
const SECTION_LABEL_RE = /^[A-Z](\+[A-Z])*$/;

function groupLines(words: BboxWord[]): BboxWord[][] {
  const sorted = [...words].sort((a, b) => a.yMin - b.yMin || a.xMin - b.xMin);
  const lines: BboxWord[][] = [];
  for (const w of sorted) {
    const line = lines.find((l) => Math.abs(l[0].yMin - w.yMin) < 3);
    if (line) line.push(w);
    else lines.push([w]);
  }
  for (const line of lines) line.sort((a, b) => a.xMin - b.xMin);
  return lines;
}

/** Pure extraction from parsed bbox words (unit-testable without pdftotext). */
export function extractFromWords(allWords: BboxWord[]): RoutineExtraction {
  const warnings: string[] = [];
  const pages = new Map<number, BboxWord[]>();
  for (const w of allWords) {
    const list = pages.get(w.page) ?? [];
    list.push(w);
    pages.set(w.page, list);
  }

  // Header (page 0): university / term / session year.
  // The academic session is derived from the PDF itself (owner
  // ruling 2026-12-11: no manual session selector). The header must
  // state EXACTLY ONE term and EXACTLY ONE year: zero of either means
  // the session is missing, and more than one distinct value means
  // it is ambiguous — either way the term/year stay null and the
  // admin server fails the extraction with a clear reason.
  const firstPage = pages.get(0) ?? [];
  const flat = firstPage.map((w) => w.text).join(" ");
  const distinctTerms = [...new Set([...flat.matchAll(/(Autumn|Spring|Summer)/g)].map((m) => m[1]))];
  const distinctYears = [...new Set([...flat.matchAll(/Routine\s+(\d{4})/g)].map((m) => m[1]))];
  if (distinctTerms.length === 0) {
    warnings.push("routine header states no term (Autumn, Spring or Summer) — the academic session cannot be determined");
  } else if (distinctTerms.length > 1) {
    warnings.push(`routine header names more than one term (${distinctTerms.join(", ")}) — the academic session is ambiguous`);
  }
  if (distinctYears.length === 0) {
    warnings.push("routine header states no year — the academic session cannot be determined");
  } else if (distinctYears.length > 1) {
    warnings.push(`routine header names more than one year (${distinctYears.join(", ")}) — the academic session is ambiguous`);
  }
  const termMatch = distinctTerms.length === 1 ? distinctTerms[0] : null;
  const yearMatch = distinctYears.length === 1 ? distinctYears[0] : null;
  const university = /Metropolitan/.test(flat) ? "Metropolitan University" : null;

  const entries: RoutineEntry[] = [];
  const days: DayName[] = [];
  let slots: RoutineSlot[] = [];

  for (const [pageNo, pageWords] of [...pages.entries()].sort((a, b) => a[0] - b[0])) {
    const pageSlots = parseSlots(pageWords, warnings);
    if (slots.length === 0) slots = pageSlots;
    // Sub-column anchors from the header's
    // "Course short form / Required Room / Faculty Short Form" row:
    // three per slot (course, room, faculty). A word belongs to the
    // sub-column whose anchor x is the greatest anchor x <= the word's
    // centre. This is exact: the old midpoint boundaries between slot
    // start times cut through the faculty column, swallowing the
    // faculty token into the next slot's course (e.g. slot-1 faculty
    // "SAS" was read as the prefix of slot-2's course "SAS CG&IP Lab").
    //
    // The anchor word may be a multi-word run under the pdfjs backend
    // ("Course short", "Faculty Short") rather than the single word
    // `pdftotext -bbox` produced ("Course", "Faculty"), so a run that
    // STARTS with the label counts as the anchor. The anchor x is the
    // run's start either way.
    const anchors = pageWords
      .filter(
        (w) =>
          w.yMin < 110 &&
          (w.text === "Course" ||
            w.text === "Required" ||
            w.text === "Faculty" ||
            w.text.startsWith("Course ") ||
            w.text.startsWith("Required ") ||
            w.text.startsWith("Faculty ")),
      )
      .sort((a, b) => a.xMin - b.xMin);
    const anchorXs = anchors.map((w) => w.xMin);
    const useAnchors = anchors.length === pageSlots.length * 3;
    if (!useAnchors) {
      warnings.push(
        `page ${pageNo + 1}: expected ${pageSlots.length * 3} header sub-column anchors, found ${anchors.length} — falling back to slot-midpoint boundaries`,
      );
    }
    // Slot boundaries from the header's start-time x positions (fallback
    // only, used when the sub-column anchors are missing).
    const headerTimes = pageWords
      .filter((w) => TIME_WORD_RE.test(w.text))
      .sort((a, b) => a.xMin - b.xMin)
      .filter((w, i, arr) => i === 0 || w.xMin - arr[i - 1].xMin > 5);
    // Start-time x positions: every other time token (start,end,start,end…).
    const starts: number[] = [];
    for (let i = 0; i < headerTimes.length && starts.length < 6; i += 2) {
      starts.push(headerTimes[i].xMin);
    }
    const pageWidth = pageWords[0]?.pageWidth ?? 842;
    const boundaries: number[] =
      starts.length === 6
        ? [
            starts[0] - 10,
            ...starts.slice(0, 5).map((s, i) => (s + starts[i + 1]) / 2),
            pageWidth,
          ]
        : [170, 300, 420, 540, 660, 780, pageWidth];

    const dayWord = pageWords.find((w) => (DAY_NAMES as readonly string[]).includes(w.text));
    const dayName = (dayWord?.text ?? null) as DayName | null;
    if (!dayName) {
      warnings.push(`page ${pageNo + 1}: no day label found — page skipped`);
      continue;
    }
    const dayOfWeek = DAY_NAMES.indexOf(dayName);
    days.push(dayName);

    for (const line of groupLines(pageWords)) {
      // Strip the day label word if it shares this line.
      const cells = line.filter((w) => w.text !== dayName);
      if (cells.length < 3) continue;
      if (!BATCH_ROW_RE.test(cells[0].text)) continue;
      if (!SECTION_LABEL_RE.test(cells[1].text)) continue;
      if (!/^\d+$/.test(cells[2].text)) continue;
      const batchNo = cells[0].text;
      const batchLabel = `${batchNo} ${cells[1].text}`;
      const sections = cells[1].text.split("+");
      const studentCount = Number(cells[2].text);
      // Remaining words belong to slots.
      const rest = cells.slice(3);
      if (useAnchors) {
        const buckets: { course: string[]; room: string[]; faculty: string[] }[] =
          pageSlots.map(() => ({ course: [], room: [], faculty: [] }));
        for (const w of rest) {
          const cx = (w.xMin + w.xMax) / 2;
          let ai = -1;
          for (let i = 0; i < anchorXs.length; i += 1) {
            if (anchorXs[i] <= cx) ai = i;
            else break;
          }
          if (ai === -1) continue;
          const slot = Math.floor(ai / 3);
          const sub = ai % 3;
          if (sub === 0) buckets[slot].course.push(w.text);
          else if (sub === 1) buckets[slot].room.push(w.text);
          else buckets[slot].faculty.push(w.text);
        }
        for (let s = 0; s < pageSlots.length; s += 1) {
          const b = buckets[s];
          if (b.course.length === 0 && b.room.length === 0 && b.faculty.length === 0) continue;
          const course = b.course.join(" ");
          const room = b.room.length > 0 ? b.room.join(" ") : null;
          const faculty = b.faculty.length > 0 ? b.faculty.join(" ") : null;
          if (course === "") continue;
          const ambiguous =
            b.room.length > 1 ||
            (room !== null && !ROOM_RE.test(room)) ||
            b.faculty.length > 1 ||
            (faculty !== null && !FACULTY_RE.test(faculty)) ||
            (room === null && faculty === null);
          if (ambiguous) {
            warnings.push(
              `ambiguous slot tokens on ${dayName} ${batchLabel} slot ${s + 1}: ${[...b.course, ...b.room, ...b.faculty].join(" ")}`,
            );
          }
          for (const section of sections) {
            entries.push({
              batchNo,
              batchLabel,
              section,
              studentCount: Number.isFinite(studentCount) ? studentCount : null,
              dayOfWeek,
              dayName,
              slotIndex: s,
              startTime: pageSlots[s].startTime,
              endTime: pageSlots[s].endTime,
              courseShortForm: course,
              room,
              facultyShortForm: faculty,
              rawCourse: course,
              rawRoom: room,
              rawFaculty: faculty,
              page: pageNo + 1,
            });
          }
        }
        continue;
      }
      const bySlot: string[][] = pageSlots.map(() => []);
      for (const w of rest) {
        const cx = (w.xMin + w.xMax) / 2;
        let slot = 0;
        for (let i = 0; i < boundaries.length - 1; i += 1) {
          if (cx >= boundaries[i] && cx < boundaries[i + 1]) {
            slot = i;
            break;
          }
        }
        bySlot[slot].push(w.text);
      }
      for (let s = 0; s < pageSlots.length; s += 1) {
        const tokens = bySlot[s];
        if (tokens.length === 0) continue;
        const split = splitSlotTokens(tokens);
        if (split.course === "") continue;
        if (split.ambiguous) {
          warnings.push(
            `ambiguous slot tokens on ${dayName} ${batchLabel} slot ${s + 1}: ${tokens.join(" ")}`,
          );
        }
        for (const section of sections) {
          entries.push({
            batchNo,
            batchLabel,
            section,
            studentCount: Number.isFinite(studentCount) ? studentCount : null,
            dayOfWeek,
            dayName,
            slotIndex: s,
            startTime: pageSlots[s].startTime,
            endTime: pageSlots[s].endTime,
            courseShortForm: split.course,
            room: split.room,
            facultyShortForm: split.faculty,
            rawCourse: split.course,
            rawRoom: split.room,
            rawFaculty: split.faculty,
            page: pageNo + 1,
          });
        }
      }
    }
  }

  return {
    university,
    term: termMatch,
    sessionYear: yearMatch,
    sessionName:
      termMatch && yearMatch ? `${termMatch} ${yearMatch}` : null,
    slots,
    days,
    entries,
    warnings,
  };
}

/**
 * Read a PDF with pdfjs-dist and return its words as bounding boxes in
 * the same top-down point coordinates `pdftotext -bbox` used, so
 * `extractFromWords` is backend-agnostic.
 *
 * pdfjs text items are runs (e.g. "9:00 AM - 10:30 AM", "58 B+I"), not
 * words, so each run is split on whitespace; a token's box is its
 * proportional slice of the run's width (positions only need to be
 * roughly right — line grouping and sub-column bucketing use centres).
 * The transform is `[a, b, c, d, e, f]` in PDF user space (origin
 * bottom-left, y up); `e`/`f` are the baseline origin, `width` the run
 * width and `height` the font height. Top-down: yMin = H - (f + height),
 * yMax = H - f, where H is the page height in points. Rotated text
 * (non-zero b/c) is skipped — the Routine PDF has none.
 */
export async function pdfjsToBboxWords(pdfPath: string): Promise<BboxWord[]> {
  let data: Uint8Array;
  try {
    data = new Uint8Array(await readFile(pdfPath));
  } catch (err) {
    throw new Error(
      `Routine extraction cannot read the PDF file: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  type PdfDoc = Awaited<ReturnType<typeof pdfjsLib.getDocument>["promise"]>;
  // The loading task owns teardown (its destroy() aborts the worker and
  // frees the document); the proxy has no destroy in this pdfjs version.
  const loadingTask = pdfjsLib.getDocument({ data });
  let doc: PdfDoc;
  try {
    doc = await loadingTask.promise;
  } catch (err) {
    throw new Error(
      `Routine extraction cannot parse the PDF (pdfjs-dist): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const words: BboxWord[] = [];
  try {
    for (let p = 0; p < doc.numPages; p += 1) {
      const page = await doc.getPage(p + 1);
      const viewport = page.getViewport({ scale: 1 });
      const pageWidth = viewport.width;
      const pageHeight = viewport.height;
      const content = await page.getTextContent();
      for (const item of content.items) {
        if (!("str" in item) || typeof item.str !== "string") continue;
        const transform = item.transform as unknown as number[];
        const [a, b, c, d, e, f] = transform;
        if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01 || a === 0) continue;
        const runWidth = item.width;
        const runHeight = item.height;
        if (!Number.isFinite(runWidth) || !Number.isFinite(runHeight)) continue;
        // Split the run on whitespace, keeping proportional x slices.
        const raw = item.str;
        let cursor = 0; // char offset into the run
        for (const token of raw.split(/\s+/)) {
          if (token === "") {
            cursor += 1;
            continue;
          }
          const start = raw.indexOf(token, cursor);
          if (start === -1) continue;
          const frac0 = start / Math.max(raw.length, 1);
          const frac1 = (start + token.length) / Math.max(raw.length, 1);
          cursor = start + token.length;
          const xMin = e + runWidth * frac0;
          const xMax = e + runWidth * frac1;
          const yMax = pageHeight - f;
          const yMin = pageHeight - (f + runHeight);
          words.push({ xMin, yMin, xMax, yMax, text: token, page: p, pageWidth });
        }
      }
    }
  } catch (err) {
    if (err instanceof Error && /Routine extraction cannot/.test(err.message)) throw err;
    throw new Error(
      `Routine extraction failed while reading PDF text (pdfjs-dist): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
  return words;
}

/** Extract a Routine PDF file into structured entries (pure-JS backend). */
export async function extractRoutinePdf(pdfPath: string): Promise<RoutineExtraction> {
  return extractFromWords(await pdfjsToBboxWords(pdfPath));
}

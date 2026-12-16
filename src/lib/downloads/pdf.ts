/**
 * Minimal pure-TypeScript PDF generator (D10).
 *
 * No PDF-generation dependency exists in the project (pdfjs-dist is a
 * reader) and none may be added, so downloads are built here: a
 * valid, uncompressed PDF 1.4 file using the core Helvetica /
 * Helvetica-Bold fonts (no embedding), A4 pages, wrapped text lines,
 * optional rules, and a "Page i of n" footer. The xref table carries
 * exact byte offsets. Pure and environment-free (no Node APIs), so
 * the same code runs on the server and in tests.
 *
 * Text is encoded as WinAnsi/latin-1: common typographic characters
 * are mapped to ASCII equivalents and anything else outside latin-1
 * becomes "?" — a name with such a character degrades visibly rather
 * than corrupting the file structure.
 */

export interface PdfLine {
  text: string;
  /** Font size in points. Default 10. */
  size?: number;
  bold?: boolean;
  /** Extra space above the line, in points. */
  gapBefore?: number;
  /** Left indent in points. */
  indent?: number;
  /** Draw a light rule under the line. */
  rule?: boolean;
}

export interface PdfDocument {
  title: string;
  subtitle?: string;
  lines: PdfLine[];
  /** Footer text shown on every page (page number is appended). */
  footer?: string;
}

const PAGE_W = 595.28; // A4
const PAGE_H = 841.89;
const MARGIN = 48;
const CONTENT_W = PAGE_W - MARGIN * 2;
const TOP = PAGE_H - MARGIN;
const BOTTOM = MARGIN + 24; // room for the footer

const CHAR_MAP: Record<string, string> = {
  "—": "-",
  "–": "-",
  "·": "-",
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
  "…": "...",
  "×": "x",
  "≥": ">=",
  "≤": "<=",
  "→": "->",
  "\u00a0": " ",
};

/** Map text to latin-1-safe characters for the core fonts. */
export function sanitizePdfText(text: string): string {
  let out = "";
  for (const ch of text) {
    const mapped = CHAR_MAP[ch];
    if (mapped !== undefined) {
      out += mapped;
    } else if (ch === "\n" || ch === "\r" || ch === "\t") {
      out += " ";
    } else {
      const code = ch.codePointAt(0) ?? 0;
      out += code >= 32 && code <= 255 ? ch : "?";
    }
  }
  return out;
}

function escapePdfString(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** Rough Helvetica advance width: ~0.52em average for mixed text. */
function maxChars(size: number, indent: number): number {
  return Math.max(8, Math.floor((CONTENT_W - indent) / (size * 0.52)));
}

function wrapLine(line: PdfLine): PdfLine[] {
  const size = line.size ?? 10;
  const limit = maxChars(size, line.indent ?? 0);
  const text = sanitizePdfText(line.text);
  if (text.length <= limit) return [{ ...line, text }];
  const wrapped: PdfLine[] = [];
  let current = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const pieces: string[] = [];
    let rest = word;
    while (rest.length > limit) {
      pieces.push(rest.slice(0, limit));
      rest = rest.slice(limit);
    }
    pieces.push(rest);
    for (const piece of pieces) {
      if (!current) {
        current = piece;
      } else if (current.length + 1 + piece.length <= limit) {
        current += ` ${piece}`;
      } else {
        wrapped.push({ ...line, text: current, gapBefore: wrapped.length === 0 ? line.gapBefore : 0, rule: false });
        current = piece;
      }
    }
  }
  if (current || wrapped.length === 0) {
    wrapped.push({
      ...line,
      text: current,
      gapBefore: wrapped.length === 0 ? line.gapBefore : 0,
    });
  }
  return wrapped;
}

interface PlacedLine {
  line: PdfLine;
  y: number;
}

function paginate(lines: PdfLine[]): PlacedLine[][] {
  const pages: PlacedLine[][] = [[]];
  let y = TOP;
  for (const raw of lines) {
    for (const line of wrapLine(raw)) {
      const size = line.size ?? 10;
      const height = (line.gapBefore ?? 0) + size * 1.45;
      if (y - height < BOTTOM && pages[pages.length - 1].length > 0) {
        pages.push([]);
        y = TOP;
      }
      y -= (line.gapBefore ?? 0) + size;
      pages[pages.length - 1].push({ line, y });
      y -= size * 0.45;
    }
  }
  return pages;
}

function pageContent(page: PlacedLine[], footer: string): string {
  const ops: string[] = [];
  for (const { line, y } of page) {
    const size = line.size ?? 10;
    const x = MARGIN + (line.indent ?? 0);
    if (line.text) {
      const font = line.bold ? "/F2" : "/F1";
      // Warm ink on white; headings slightly darker via bold only.
      ops.push(`BT 0.13 0.12 0.10 rg ${font} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${escapePdfString(line.text)}) Tj ET`);
    }
    if (line.rule) {
      const ruleY = (y - size * 0.45).toFixed(2);
      ops.push(`0.78 0.76 0.72 RG 0.7 w ${MARGIN} ${ruleY} m ${(PAGE_W - MARGIN).toFixed(2)} ${ruleY} l S`);
    }
  }
  const footerText = escapePdfString(sanitizePdfText(footer));
  ops.push(`BT 0.42 0.40 0.37 rg /F1 8 Tf ${MARGIN} ${(MARGIN - 8).toFixed(2)} Td (${footerText}) Tj ET`);
  return ops.join("\n");
}

function latin1Bytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}

/** Build a complete PDF file. Returns the raw bytes. */
export function buildPdf(doc: PdfDocument): Uint8Array {
  const headerLines: PdfLine[] = [
    { text: doc.title, size: 17, bold: true },
    ...(doc.subtitle ? [{ text: doc.subtitle, size: 10, gapBefore: 4 } satisfies PdfLine] : []),
    { text: "", size: 6, gapBefore: 6, rule: true },
  ];
  const pages = paginate([...headerLines, ...doc.lines]);
  const footerBase = doc.footer ?? "UniConnect - Metropolitan University";

  // Object layout: 1 catalog, 2 pages, 3 regular font, 4 bold font,
  // then (page, contents) pairs.
  const objects: string[] = [];
  const pageObjectIds = pages.map((_, i) => 5 + i * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  pages.forEach((page, i) => {
    const pageId = pageObjectIds[i];
    const contentId = pageId + 1;
    const content = pageContent(page, `${footerBase}  |  Page ${i + 1} of ${pages.length}`);
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] = `<< /Length ${latin1Bytes(content).length} >>\nstream\n${content}\nendstream`;
  });

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = latin1Bytes(pdf).length;
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xrefStart = latin1Bytes(pdf).length;
  const count = objects.length;
  pdf += `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let id = 1; id < count; id++) {
    pdf += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return latin1Bytes(pdf);
}

/** Base64-encode bytes without Node or DOM assumptions beyond btoa/Buffer. */
export function bytesToBase64(bytes: Uint8Array): string {
  const buf = (globalThis as { Buffer?: typeof Buffer }).Buffer;
  if (buf) return buf.from(bytes).toString("base64");
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

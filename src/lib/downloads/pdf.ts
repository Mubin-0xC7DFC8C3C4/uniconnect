/**
 * Minimal pure-TypeScript PDF generator (D10).
 *
 * No PDF-generation dependency exists in the project (pdfjs-dist is a
 * reader) and none may be added, so downloads are built here: a
 * valid, uncompressed PDF 1.4 file using the core Helvetica /
 * Helvetica-Bold fonts (no embedding), A4 portrait or landscape
 * pages, wrapped text lines, real bordered tables with repeating
 * header rows, optional rules, and a "Page i of n" footer. The xref
 * table carries exact byte offsets. Pure and environment-free (no
 * Node APIs), so the same code runs on the server and in tests.
 *
 * Text is encoded as WinAnsi/latin-1: common typographic characters
 * are mapped to ASCII equivalents and anything else outside latin-1
 * becomes "?" — a name with such a character degrades visibly rather
 * than corrupting the file structure.
 */

export interface PdfLine {
  kind?: "line";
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

export interface PdfTableColumn {
  header: string;
  /** Relative column width. Default 1. */
  weight?: number;
}

export interface PdfTable {
  kind: "table";
  columns: PdfTableColumn[];
  /** Cell text; explicit newlines are preserved as cell lines. */
  rows: string[][];
  /** Body font size in points. Default 8. */
  fontSize?: number;
  /** Header font size in points. Default: body size. */
  headerFontSize?: number;
  /** Extra space above the table, in points. */
  gapBefore?: number;
  /** Render the first column bold (for example, weekday names). */
  firstColumnBold?: boolean;
}

export type PdfBlock = PdfLine | PdfTable;

export interface PdfDocument {
  title: string;
  subtitle?: string;
  lines: PdfLine[];
  /** Interleaved lines/tables. When present, used instead of `lines`. */
  blocks?: PdfBlock[];
  orientation?: "portrait" | "landscape";
  /** Footer text shown on every page (page number is appended). */
  footer?: string;
}

interface PageLayout {
  pageW: number;
  pageH: number;
  margin: number;
  contentW: number;
  top: number;
  bottom: number;
}

function pageLayout(orientation: PdfDocument["orientation"]): PageLayout {
  const landscape = orientation === "landscape";
  const pageW = landscape ? 841.89 : 595.28; // A4
  const pageH = landscape ? 595.28 : 841.89;
  const margin = landscape ? 36 : 48;
  return {
    pageW,
    pageH,
    margin,
    contentW: pageW - margin * 2,
    top: pageH - margin,
    bottom: margin + 24, // room for the footer
  };
}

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
function maxCharsForWidth(width: number, size: number, bold = false): number {
  return Math.max(4, Math.floor(width / (size * (bold ? 0.56 : 0.52))));
}

function wrapTextToWidth(text: string, width: number, size: number, bold = false): string[] {
  const limit = maxCharsForWidth(width, size, bold);
  const clean = sanitizePdfText(text);
  if (clean.length <= limit) return [clean];
  const wrapped: string[] = [];
  let current = "";
  for (const word of clean.split(/\s+/).filter(Boolean)) {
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
        wrapped.push(current);
        current = piece;
      }
    }
  }
  if (current || wrapped.length === 0) wrapped.push(current);
  return wrapped;
}

function wrapLine(line: PdfLine, layout: PageLayout): PdfLine[] {
  const size = line.size ?? 10;
  const width = layout.contentW - (line.indent ?? 0);
  const parts = wrapTextToWidth(line.text, width, size, line.bold);
  return parts.map((text, index) => ({
    ...line,
    text,
    gapBefore: index === 0 ? line.gapBefore : 0,
    rule: index === parts.length - 1 ? line.rule : false,
  }));
}

function wrapCell(text: string, columnWidth: number, size: number, bold = false): string[] {
  const lines: string[] = [];
  for (const segment of String(text ?? "").split(/\r?\n/)) {
    if (segment.trim() === "") {
      lines.push("");
    } else {
      lines.push(...wrapTextToWidth(segment, columnWidth - 10, size, bold));
    }
  }
  return lines.length > 0 ? lines : [""];
}

interface PlacedLine {
  kind: "line";
  line: PdfLine;
  y: number;
}

interface PlacedTableFragment {
  kind: "table";
  table: PdfTable;
  columnWidths: number[];
  headerLines: string[][];
  rowLines: string[][];
  yTop: number;
  headerHeight: number;
  rowHeight: number;
}

type PlacedBlock = PlacedLine | PlacedTableFragment;

function paginate(blocks: PdfBlock[], layout: PageLayout): PlacedBlock[][] {
  const pages: PlacedBlock[][] = [[]];
  let y = layout.top;

  const newPage = () => {
    pages.push([]);
    y = layout.top;
  };

  const placeLine = (raw: PdfLine) => {
    for (const line of wrapLine(raw, layout)) {
      const size = line.size ?? 10;
      const height = (line.gapBefore ?? 0) + size * 1.45;
      if (y - height < layout.bottom && pages[pages.length - 1].length > 0) {
        newPage();
      }
      y -= (line.gapBefore ?? 0) + size;
      pages[pages.length - 1].push({ kind: "line", line, y });
      y -= size * 0.45;
    }
  };

  const placeTable = (table: PdfTable) => {
    const fontSize = table.fontSize ?? 8;
    const headerFontSize = table.headerFontSize ?? fontSize;
    const weights = table.columns.map((column) => Math.max(0.1, column.weight ?? 1));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    const columnWidths = weights.map((weight) => (layout.contentW * weight) / totalWeight);
    const headerLines = table.columns.map((column, index) =>
      wrapCell(column.header, columnWidths[index], headerFontSize, true),
    );
    const headerLineHeight = headerFontSize * 1.25;
    const headerHeight =
      Math.max(1, ...headerLines.map((lines) => lines.length)) * headerLineHeight + 8;
    const bodyLineHeight = fontSize * 1.25;
    const rows = table.rows.length > 0 ? table.rows : [table.columns.map(() => "")];

    if (table.gapBefore) {
      if (y - table.gapBefore < layout.bottom && pages[pages.length - 1].length > 0) {
        newPage();
      } else {
        y -= table.gapBefore;
      }
    }

    let headerPending = true;
    for (const row of rows) {
      let remaining = table.columns.map((_, index) =>
        wrapCell(row[index] ?? "", columnWidths[index], fontSize, table.firstColumnBold && index === 0),
      );
      let firstFragment = true;
      while (firstFragment || remaining.some((lines) => lines.length > 0)) {
        const available = y - layout.bottom;
        const fragmentHeaderHeight = headerPending ? headerHeight : 0;
        const maxBodyLines = Math.floor(
          (available - fragmentHeaderHeight - 8) / bodyLineHeight,
        );
        if (maxBodyLines < 1) {
          if (pages[pages.length - 1].length === 0) {
            // A fresh page still cannot fit the header plus one body
            // line only in a pathological layout; force one line so
            // pagination always makes progress.
            break;
          }
          newPage();
          headerPending = true;
          continue;
        }
        const fragmentLines = remaining.map((lines) => lines.slice(0, maxBodyLines));
        const fragmentLineCount = Math.max(1, ...fragmentLines.map((lines) => lines.length));
        const rowHeight = fragmentLineCount * bodyLineHeight + 8;
        pages[pages.length - 1].push({
          kind: "table",
          table,
          columnWidths,
          headerLines,
          rowLines: fragmentLines,
          yTop: y,
          headerHeight: fragmentHeaderHeight,
          rowHeight,
        });
        y -= fragmentHeaderHeight + rowHeight;
        headerPending = false;
        remaining = remaining.map((lines) => lines.slice(maxBodyLines));
        firstFragment = false;
        if (remaining.some((lines) => lines.length > 0)) {
          newPage();
          headerPending = true;
        }
      }
    }
  };

  for (const block of blocks) {
    if (block.kind === "table") placeTable(block);
    else placeLine(block);
  }
  return pages;
}

function textOp(text: string, x: number, y: number, size: number, bold = false): string {
  const font = bold ? "/F2" : "/F1";
  return `BT 0.13 0.12 0.10 rg ${font} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${escapePdfString(text)}) Tj ET`;
}

function pageContent(page: PlacedBlock[], footer: string, layout: PageLayout): string {
  const ops: string[] = [];
  for (const placed of page) {
    if (placed.kind === "line") {
      const { line, y } = placed;
      const size = line.size ?? 10;
      const x = layout.margin + (line.indent ?? 0);
      if (line.text) ops.push(textOp(line.text, x, y, size, line.bold));
      if (line.rule) {
        const ruleY = (y - size * 0.45).toFixed(2);
        ops.push(
          `0.78 0.76 0.72 RG 0.7 w ${layout.margin} ${ruleY} m ${(layout.pageW - layout.margin).toFixed(2)} ${ruleY} l S`,
        );
      }
      continue;
    }

    const fontSize = placed.table.fontSize ?? 8;
    const headerFontSize = placed.table.headerFontSize ?? fontSize;
    const drawRow = (
      cells: string[][],
      rowTop: number,
      rowHeight: number,
      size: number,
      header: boolean,
    ) => {
      let x = layout.margin;
      cells.forEach((lines, columnIndex) => {
        const width = placed.columnWidths[columnIndex];
        const fill = header ? "0.94 0.93 0.90" : "1 1 1";
        ops.push(
          `${fill} rg 0.78 0.76 0.72 RG 0.7 w ${x.toFixed(2)} ${(rowTop - rowHeight).toFixed(2)} ${width.toFixed(2)} ${rowHeight.toFixed(2)} re B`,
        );
        lines.forEach((line, lineIndex) => {
          if (!line) return;
          const baseline = rowTop - 5 - size * 0.85 - lineIndex * size * 1.25;
          ops.push(
            textOp(
              line,
              x + 5,
              baseline,
              size,
              header || (placed.table.firstColumnBold === true && columnIndex === 0),
            ),
          );
        });
        x += width;
      });
    };
    if (placed.headerHeight > 0) {
      drawRow(placed.headerLines, placed.yTop, placed.headerHeight, headerFontSize, true);
    }
    drawRow(
      placed.rowLines,
      placed.yTop - placed.headerHeight,
      placed.rowHeight,
      fontSize,
      false,
    );
  }
  const footerText = escapePdfString(sanitizePdfText(footer));
  ops.push(
    `BT 0.42 0.40 0.37 rg /F1 8 Tf ${layout.margin} ${(layout.margin - 8).toFixed(2)} Td (${footerText}) Tj ET`,
  );
  return ops.join("\n");
}

function latin1Bytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}

/** Build a complete PDF file. Returns the raw bytes. */
export function buildPdf(doc: PdfDocument): Uint8Array {
  const layout = pageLayout(doc.orientation);
  const headerLines: PdfLine[] = [
    { text: doc.title, size: 17, bold: true },
    ...(doc.subtitle ? [{ text: doc.subtitle, size: 10, gapBefore: 4 } satisfies PdfLine] : []),
    { text: "", size: 6, gapBefore: 6, rule: true },
  ];
  const pages = paginate([...headerLines, ...(doc.blocks ?? doc.lines)], layout);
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
    const content = pageContent(page, `${footerBase}  |  Page ${i + 1} of ${pages.length}`, layout);
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${layout.pageW} ${layout.pageH}] ` +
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

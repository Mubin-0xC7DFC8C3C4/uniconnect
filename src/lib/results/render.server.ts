/**
 * Pure-JS PDF rasterizer for the Result extractor (Phase 2 Stage B).
 *
 * The Result PDF is a scanned image with its text drawn as vector
 * paths — there is no text layer — so a page must be RENDERED to pixels
 * before OCR. On Render's native Node image there is no `pdftoppm`;
 * this module renders with pdfjs-dist on a `@napi-rs/canvas` 2D canvas
 * instead (both pure npm, no system binaries, no service-type change).
 *
 * The one sharp edge is the canvas class identity: pdfjs-dist
 * polyfills the global `Path2D`/`DOMMatrix` from the `@napi-rs/canvas`
 * copy IT resolves, and its `clip(Path2D)` call rejects a `Path2D`
 * from any OTHER copy. The install is pinned so npm keeps exactly one
 * copy (`@napi-rs/canvas@^1`, matching pdfjs-dist's optional
 * dependency — verified after install: no nested copy under
 * `pdfjs-dist/node_modules`). `loadCanvasModule()` additionally
 * verifies `globalThis.Path2D` is the canvas module's class after
 * pdfjs loads, and fails CLOSED with a clear message if the copies
 * ever diverge again (e.g. after a dependency upgrade) instead of
 * rendering silently wrong output.
 *
 * Server-only. Never import from client code.
 */
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

type PdfDoc = Awaited<ReturnType<typeof pdfjsLib.getDocument>["promise"]>;

interface NapiCanvasModule {
  createCanvas: (width: number, height: number) => {
    getContext: (kind: "2d") => unknown;
    encode: (format: "png") => Promise<Buffer>;
  };
  Path2D?: unknown;
}

let canvasModulePromise: Promise<NapiCanvasModule> | null = null;

/**
 * Resolve `@napi-rs/canvas` the same way pdfjs-dist does — via a
 * `require` rooted at pdfjs-dist's own build file — so the canvas
 * class and pdfjs's polyfilled `Path2D` are the same instance. Falls
 * back to a plain import if that resolution fails.
 */
async function loadCanvasModule(): Promise<NapiCanvasModule> {
  if (canvasModulePromise) return canvasModulePromise;
  canvasModulePromise = (async (): Promise<NapiCanvasModule> => {
    const candidates: Array<() => Promise<NapiCanvasModule>> = [
      async () => {
        const pdfjsUrl = import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs");
        const req = createRequire(pdfjsUrl);
        return req("@napi-rs/canvas") as NapiCanvasModule;
      },
      async () => {
        const mod = (await import("@napi-rs/canvas")) as unknown as NapiCanvasModule;
        return mod;
      },
    ];
    let lastError: unknown = null;
    for (const load of candidates) {
      try {
        const mod = await load();
        if (typeof mod.createCanvas !== "function") {
          throw new Error("@napi-rs/canvas did not export createCanvas");
        }
        // pdfjs-dist polyfills global Path2D from its copy at import
        // time. If the copy we hold is a different class, clip() will
        // reject pdfjs's paths — fail closed now, with the cause.
        if (
          typeof globalThis.Path2D === "function" &&
          mod.Path2D !== undefined &&
          globalThis.Path2D !== mod.Path2D
        ) {
          throw new Error(
            "pdfjs-dist and @napi-rs/canvas resolved to different module copies " +
              "(Path2D class mismatch) — run `npm dedupe` so a single @napi-rs/canvas " +
              "copy satisfies pdfjs-dist's optional dependency.",
          );
        }
        return mod;
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error(
      `Result extraction cannot load the PDF renderer (@napi-rs/canvas): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  })();
  return canvasModulePromise;
}

async function openPdf(pdfPath: string): Promise<{ doc: PdfDoc; loadingTask: ReturnType<typeof pdfjsLib.getDocument> }> {
  let data: Uint8Array;
  try {
    data = new Uint8Array(await readFile(pdfPath));
  } catch (err) {
    throw new Error(
      `Result extraction cannot read the PDF file: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const loadingTask = pdfjsLib.getDocument({ data });
  try {
    const doc = await loadingTask.promise;
    return { doc, loadingTask };
  } catch (err) {
    await loadingTask.destroy().catch(() => undefined);
    throw new Error(
      `Result extraction cannot parse the PDF (pdfjs-dist): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Number of pages in a PDF (replaces the old `pdfinfo` call). */
export async function getPdfPageCount(pdfPath: string): Promise<number> {
  const { doc, loadingTask } = await openPdf(pdfPath);
  try {
    return doc.numPages;
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}

/**
 * Render one PDF page to PNG bytes at the requested DPI.
 *
 * A 300 dpi A4 page is 2480x3508 px (~35 MB RGBA while held). Callers
 * should decode and release the buffer promptly; only one page is ever
 * rendered at a time. Throws a clear error (never an empty image) when
 * rendering fails.
 */
export async function renderPdfPageToPng(pdfPath: string, pageNo: number, dpi: number): Promise<Buffer> {
  if (!Number.isInteger(pageNo) || pageNo < 1) {
    throw new Error(`Result extraction: page number must be a positive integer (got ${pageNo}).`);
  }
  if (!Number.isFinite(dpi) || dpi < 72 || dpi > 600) {
    throw new Error(`Result extraction: DPI must be between 72 and 600 (got ${dpi}).`);
  }
  const napi = await loadCanvasModule();
  const { doc, loadingTask } = await openPdf(pdfPath);
  try {
    if (pageNo > doc.numPages) {
      throw new Error(
        `Result extraction: page ${pageNo} does not exist (PDF has ${doc.numPages} pages).`,
      );
    }
    const page = await doc.getPage(pageNo);
    const viewport = page.getViewport({ scale: dpi / 72 });
    const canvas = napi.createCanvas(
      Math.max(1, Math.ceil(viewport.width)),
      Math.max(1, Math.ceil(viewport.height)),
    );
    // @napi-rs/canvas's 2D context is structurally the DOM one pdfjs
    // renders into; the cast is the boundary between the two.
    const ctx = canvas.getContext("2d") as unknown as CanvasRenderingContext2D;
    await page.render({
      canvas: canvas as unknown as HTMLCanvasElement,
      canvasContext: ctx,
      viewport,
    }).promise;
    return await canvas.encode("png");
  } catch (err) {
    if (err instanceof Error && /Result extraction/.test(err.message)) throw err;
    throw new Error(
      `Result extraction cannot render page ${pageNo} (pdfjs-dist): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}

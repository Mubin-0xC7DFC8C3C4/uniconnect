/**
 * OCR backend for the Result extractor: tesseract.js (WASM) (Phase 2
 * Stage B).
 *
 * The Result PDF is scanned, so every cell is OCR'd. The native
 * `tesseract` binary does not exist on Render's native Node image, so
 * OCR runs in-process via tesseract.js (WebAssembly build of the same
 * Tesseract engine, LSTM-only). The English traineddata is VENDORED in
 * this repo (`./tessdata/eng.traineddata`, the standard
 * `tessdata_fast` file) and loaded from disk — the worker never
 * downloads language data from a CDN at runtime, so the first OCR
 * after a deploy costs no download and works even if the CDN is
 * unreachable. NOTE (2026-11-30): the binary is deliberately NOT in
 * the GitHub push (snapshot push accepts UTF-8 files only); on
 * deploys whose checkout lacks the vendored file, the postbuild step
 * (`scripts/copy-pglite-assets.mjs`) downloads the identical public
 * tessdata_fast file into the built bundle, so the worker still loads
 * it from disk. If the vendored file is ever missing, the worker falls
 * back to tesseract.js's default (jsdelivr CDN download); if that
 * fails too, OCR fails CLOSED with a clear error — never an empty
 * result presented as success.
 *
 * One worker is shared per process (worker start-up loads the ~30 MB
 * WASM core once). It is deliberately NOT terminated between pages:
 * a 14-page extraction makes ~2000 recognise calls against the same
 * worker. Tests should call `terminateOcrWorker()` when done so the
 * test process can exit.
 *
 * Accuracy/speed (measured on this machine, page 1 of the real Result
 * PDF): the WASM engine reads the same cells as the native binary;
 * expect roughly 2-4x the native per-cell time. The full 14-page
 * extraction is a background job (see `src/lib/jobs/`), never in the
 * request path. Memory: the worker holds ~100-200 MB; Render Free has
 * 512 MB — one page is processed at a time and page images are
 * released promptly (see `render.server.ts`).
 *
 * Server-only. Never import from client code.
 */
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWorker, OEM, PSM } from "tesseract.js";

export interface TsvWord {
  text: string;
  conf: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type OcrPsm = "6" | "7";

const WORKER_START_TIMEOUT_MS = 120_000;
const RECOGNIZE_TIMEOUT_MS = 120_000;

type OcrWorker = Awaited<ReturnType<typeof createWorker>>;

let workerPromise: Promise<OcrWorker> | null = null;
let workerInfo: { langPath: string | null; vendored: boolean } | null = null;

/** Where the vendored `eng.traineddata` lives, if present. */
export function resolveTessdataDir(): string | null {
  const candidates: string[] = [];
  try {
    candidates.push(fileURLToPath(new URL("./tessdata/", import.meta.url)));
  } catch {
    // import.meta.url unusable (bundled without a file URL) — fall through.
  }
  // Render runs from the repo checkout, so the source tree is present
  // at runtime even though the server code itself is bundled.
  candidates.push(join(process.cwd(), "src", "lib", "results", "tessdata"));
  for (const dir of candidates) {
    try {
      if (existsSync(join(dir, "eng.traineddata"))) return dir;
    } catch {
      // Ignore unreadable candidates.
    }
  }
  return null;
}

/** Diagnostics for tests/logs: which language data the worker uses. */
export function getOcrBackendInfo(): { langPath: string | null; vendored: boolean } | null {
  return workerInfo;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`OCR timed out (${what} took longer than ${Math.round(ms / 1000)}s)`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * The shared OCR worker (created once). Fails CLOSED when the WASM
 * core or the language data cannot be loaded.
 */
export async function getOcrWorker(): Promise<OcrWorker> {
  if (workerPromise) return workerPromise;
  workerPromise = (async (): Promise<OcrWorker> => {
    const tessdataDir = resolveTessdataDir();
    const options: Parameters<typeof createWorker>[2] = {
      // Plain (uncompressed) vendored file: do not append `.gz`.
      gzip: tessdataDir !== null ? false : undefined,
      // Keep any CDN-fallback download in the OS temp dir, never in
      // the repo working directory.
      cachePath: join(tmpdir(), "tesseract-cache"),
      ...(tessdataDir !== null ? { langPath: tessdataDir } : {}),
    };
    let worker: OcrWorker;
    try {
      worker = await withTimeout(
        createWorker("eng", OEM.LSTM_ONLY, options),
        WORKER_START_TIMEOUT_MS,
        "starting the tesseract.js worker",
      );
    } catch (err) {
      workerPromise = null;
      throw new Error(
        `Result extraction cannot start OCR (tesseract.js): ${err instanceof Error ? err.message : String(err)}. ` +
          `The vendored language data is ${tessdataDir ?? "MISSING — expected src/lib/results/tessdata/eng.traineddata"}.`,
      );
    }
    workerInfo = { langPath: tessdataDir, vendored: tessdataDir !== null };
    return worker;
  })();
  return workerPromise;
}

/** Terminate the shared worker (tests; lets the process exit). */
export async function terminateOcrWorker(): Promise<void> {
  if (!workerPromise) return;
  const worker = await workerPromise.catch(() => null);
  workerPromise = null;
  workerInfo = null;
  if (worker) await worker.terminate().catch(() => undefined);
}

/** Parse tesseract TSV output (12 columns, header row) into words. */
export function parseOcrTsv(tsv: string): TsvWord[] {
  const lines = tsv.split("\n");
  const words: TsvWord[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split("\t");
    if (cols.length < 12) continue;
    const text = cols[11];
    if (!text) continue;
    const conf = Number(cols[10]);
    words.push({
      text,
      conf: Number.isFinite(conf) ? conf : -1,
      x: Number(cols[6]),
      y: Number(cols[7]),
      w: Number(cols[8]),
      h: Number(cols[9]),
    });
  }
  return words;
}

function psmMode(psm: OcrPsm): (typeof PSM)[keyof typeof PSM] {
  // These are the tesseract CLI numbers the Stage A pipeline used:
  // 6 = single uniform block of text (headers/zones), 7 = single line
  // (table cells). NOTE: tesseract.js's PSM.AUTO is 3, NOT 6 — mapping
  // "6" to AUTO silently changed the segmentation and lost the LG/GP
  // header row (found 2026-11-30 while comparing WASM vs native
  // output on the real Result PDF).
  return psm === "7" ? PSM.SINGLE_LINE : PSM.SINGLE_BLOCK;
}

/**
 * OCR a PNG image (Buffer) with word-level confidences (TSV).
 * `psm "6"` = automatic page segmentation (headers/zones),
 * `"7"` = single text line (table cells). The page-segmentation mode
 * is a worker parameter in tesseract.js v7 (set before each call —
 * calls in this pipeline are sequential, so there is no race).
 */
export async function ocrToTsv(png: Buffer, psm: OcrPsm): Promise<TsvWord[]> {
  const worker = await getOcrWorker();
  let result: Awaited<ReturnType<OcrWorker["recognize"]>>;
  try {
    await withTimeout(
      worker.setParameters({ tessedit_pageseg_mode: psmMode(psm) }),
      RECOGNIZE_TIMEOUT_MS,
      `OCR setParameters (psm ${psm})`,
    );
    result = await withTimeout(
      worker.recognize(png, undefined, { tsv: true }),
      RECOGNIZE_TIMEOUT_MS,
      `OCR (psm ${psm})`,
    );
  } catch (err) {
    if (err instanceof Error && /OCR timed out/.test(err.message)) throw err;
    throw new Error(
      `Result extraction OCR failed (psm ${psm}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const tsv = result.data.tsv;
  if (typeof tsv !== "string" || tsv.length === 0) {
    throw new Error(`Result extraction OCR returned no TSV output (psm ${psm}).`);
  }
  return parseOcrTsv(tsv);
}

/** OCR a PNG image (Buffer) to plain text. */
export async function ocrToText(png: Buffer, psm: OcrPsm): Promise<string> {
  const worker = await getOcrWorker();
  let result: Awaited<ReturnType<OcrWorker["recognize"]>>;
  try {
    await withTimeout(
      worker.setParameters({ tessedit_pageseg_mode: psmMode(psm) }),
      RECOGNIZE_TIMEOUT_MS,
      `OCR setParameters (psm ${psm})`,
    );
    result = await withTimeout(
      worker.recognize(png, undefined, { text: true }),
      RECOGNIZE_TIMEOUT_MS,
      `OCR (psm ${psm})`,
    );
  } catch (err) {
    if (err instanceof Error && /OCR timed out/.test(err.message)) throw err;
    throw new Error(
      `Result extraction OCR failed (psm ${psm}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return result.data.text ?? "";
}

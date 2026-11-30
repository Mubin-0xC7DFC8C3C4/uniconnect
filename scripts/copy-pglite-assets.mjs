#!/usr/bin/env node
/**
 * Copy PGlite's runtime data files into the Nitro server output.
 *
 * WHY: `@electric-sql/pglite` loads its Postgres engine at RUNTIME from
 * files next to its own module (`pglite.data`, `pglite.wasm`,
 * `initdb.wasm` in `node_modules/@electric-sql/pglite/dist/`). Nitro
 * bundles the JS into `.output/server/_libs/` but does NOT copy those
 * data files, so the bundled server fails at first use with:
 *
 *   [db] PGLite bootstrap failed: Error: ENOENT ... open
 *   '.../.output/server/_libs/pglite.data'
 *
 * and every DB-backed route (including `GET /api/health`) 500s.
 * Verified 2026-11-29 against the node-server build: /login and
 * /register rendered (200) but /api/health returned 500 until these
 * files were copied.
 *
 * PRODUCTION IMPACT: none — on Render, `DATABASE_URL` is set, so the
 * app uses the `pg` Pool and never loads PGlite (it is imported on
 * demand only). This step exists so the BUILT bundle can still run
 * locally / in staging without a live database (PGLite fallback),
 * which is how the built bundle is smoke-tested before deploy.
 *
 * The same Nitro gap applies to pdfjs-dist (Phase 2 Stage B, Agent 3,
 * 2026-11-30): the bundled pdfjs loads its worker at RUNTIME via
 * `import(GlobalWorkerOptions.workerSrc)`, defaulting to
 * `./pdf.worker.mjs` next to the bundled `pdfjs-dist.mjs` chunk — and
 * Nitro does not copy `node_modules/pdfjs-dist/build/pdf.worker.mjs`
 * into `.output/server/_libs/`. Without it, EVERY extraction call in
 * the built bundle fails with `Setting up fake worker failed:
 * Cannot find module '.../.output/server/_libs/pdf.worker.mjs'`
 * (proven by the built-artifact probe 2026-11-30). So this script
 * also copies `pdf.worker.mjs` into `_libs/`; unlike PGlite this one
 * matters in PRODUCTION too (extraction runs on Render from the
 * built bundle).
 *
 * The same Nitro gap applies to tesseract.js's Node worker (Phase 2
 * Stage B, Agent 3, 2026-11-30): the bundled chunk spawns its OCR
 * worker thread from `<bundle-dir>/../../worker-script/node/index.js`
 * (`.output/worker-script/node/index.js`), which Nitro does not copy,
 * so the first OCR call in the built bundle fails with
 * `Cannot find module '.../.output/worker-script/node/index.js'`
 * (proven by the built-artifact probe 2026-11-30). This script
 * therefore also copies the whole `tesseract.js/src/` tree to
 * `.output/` (preserving the relative layout the worker's requires
 * need). Like pdf.worker.mjs, this one matters in PRODUCTION.
 *
 * And the vendored language data (same date): the Result extractor
 * ships `src/lib/results/tessdata/eng.traineddata` (tessdata_fast)
 * and loads it from `./tessdata/` next to its own module — which in
 * the built bundle is `.output/server/_ssr/tessdata/`. Nitro does
 * not copy it, so without this step the built server falls back to
 * downloading `eng.traineddata` from the CDN into the process CWD
 * on first OCR (works, but a runtime download on every fresh
 * instance, plus a stray 5 MB file in the repo root). Copying it
 * here keeps extraction fully self-contained on Render.
 *
 * BINARY / NOT-PUSHED (2026-11-30): `eng.traineddata` is a 4 MB
 * binary, and the GitHub snapshot push accepts UTF-8 files only —
 * the whole push is rejected if the binary is in the manifest. So
 * the file is deliberately NOT in the repo push (see .gitignore)
 * and is provisioned by THIS script at build time instead: prefer
 * the local vendored copy when present (local dev / tests); when
 * absent (notably on Render, whose checkout has no vendored file),
 * download the identical file from the official public
 * `tesseract-ocr/tessdata_fast` source. No credential or token —
 * the URL is public. The download is FAIL-CLOSED: any failure
 * throws here, so the build never ships a bundle whose OCR silently
 * has no language data.
 *
 * The script FAILS LOUDLY (non-zero exit) if the output layout is not
 * what it expects, so a Nitro upgrade that moves the chunk directory
 * breaks the build instead of silently shipping a bundle whose local
 * DB fallback is dead.
 */
import { copyFile, cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIST = join(ROOT, "node_modules", "@electric-sql", "pglite", "dist");
const LIBS = join(ROOT, ".output", "server", "_libs");

// The files PGlite reads at runtime (see the bundled chunk:
// `readFile(<chunk-dir>/pglite.data)`; the WASM files are loaded the
// same way when the engine starts).
const FILES = ["pglite.data", "pglite.wasm", "initdb.wasm"];

// Official public source for the tessdata_fast English language data
// (the same file the repo vendors locally for tests). No credential or
// token: the URL is public. Used ONLY when the local vendored file is
// absent (notably on Render, where the binary is deliberately not
// pushed — see header).
const TRAINEDDATA_URL =
  "https://github.com/tesseract-ocr/tessdata_fast/raw/main/eng.traineddata";
// Sanity floor: the real tessdata_fast eng file is ~4.1 MB. Anything
// far smaller is an error page, not language data.
const TRAINEDDATA_MIN_BYTES = 1_000_000;

/**
 * Download eng.traineddata from the official public tessdata source.
 * FAILS CLOSED: any network error, non-2xx status, or implausibly
 * small body throws, so the build never ships a bundle whose OCR
 * silently has no language data.
 */
async function downloadTraineddata(dest) {
  console.log(
    `[copy-pglite-assets] vendored eng.traineddata absent — downloading ${TRAINEDDATA_URL}`,
  );
  let res;
  try {
    res = await fetch(TRAINEDDATA_URL, { signal: AbortSignal.timeout(120_000) });
  } catch (err) {
    throw new Error(
      `[copy-pglite-assets] FAILED to download eng.traineddata from ${TRAINEDDATA_URL}: ` +
        `${err instanceof Error ? err.message : String(err)} — ` +
        `OCR language data is required; fix the network/source instead of shipping a bundle without it.`,
    );
  }
  if (!res.ok) {
    throw new Error(
      `[copy-pglite-assets] FAILED to download eng.traineddata: ${TRAINEDDATA_URL} returned HTTP ${res.status} — ` +
        `OCR language data is required; fix the source instead of shipping a bundle without it.`,
    );
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length < TRAINEDDATA_MIN_BYTES) {
    throw new Error(
      `[copy-pglite-assets] downloaded eng.traineddata is only ${bytes.length} bytes ` +
        `(expected > ${TRAINEDDATA_MIN_BYTES}) — refusing to ship a suspicious file; ` +
        `OCR language data is required.`,
    );
  }
  await writeFile(dest, bytes);
  console.log(
    `[copy-pglite-assets] eng.traineddata downloaded (${bytes.length} bytes) -> .output/server/_ssr/tessdata/eng.traineddata`,
  );
}

async function main() {
  const entries = await readdir(LIBS).catch(() => null);
  if (!entries) {
    throw new Error(
      `[copy-pglite-assets] ${LIBS} does not exist — run 'vite build' first (node-server preset).`,
    );
  }
  const chunk = entries.find((name) => name.startsWith("electric-sql__pglite"));
  if (!chunk) {
    throw new Error(
      `[copy-pglite-assets] no electric-sql__pglite chunk in ${LIBS} — the Nitro output layout changed; fix this script instead of shipping a bundle with a dead PGlite fallback.`,
    );
  }
  for (const file of FILES) {
    const src = join(DIST, file);
    if (!existsSync(src)) {
      throw new Error(`[copy-pglite-assets] missing source file: ${src}`);
    }
    await copyFile(src, join(LIBS, file));
    console.log(`[copy-pglite-assets] ${file} -> .output/server/_libs/${file}`);
  }

  // pdfjs-dist's worker (see header): the bundled pdfjs-dist.mjs chunk
  // imports `./pdf.worker.mjs` at runtime for its fake worker. Copy the
  // matching non-min build (the bundle is built from pdf.mjs).
  const workerSrc = join(ROOT, "node_modules", "pdfjs-dist", "build", "pdf.worker.mjs");
  if (!existsSync(workerSrc)) {
    throw new Error(`[copy-pglite-assets] missing source file: ${workerSrc}`);
  }
  await copyFile(workerSrc, join(LIBS, "pdf.worker.mjs"));
  console.log(`[copy-pglite-assets] pdf.worker.mjs -> .output/server/_libs/pdf.worker.mjs`);

  // tesseract.js's Node worker (see header): the bundled tesseract.js
  // chunk spawns its OCR worker thread from a FILE path computed as
  // `<bundle-dir>/../../worker-script/node/index.js` — i.e.
  // `.output/worker-script/node/index.js` — and Nitro does not copy
  // it. That worker then requires its siblings relatively
  // (`../utils/log`, `../constants/PSM`, `./utils/dump`, …), so the
  // whole `tesseract.js/src/` tree is copied to `.output/` (preserving
  // the relative layout); the npm packages it requires
  // (`tesseract.js-core`, `wasm-feature-detect`, …) resolve from the
  // repo-root `node_modules`, which Render installs at build time.
  // Without this, the first OCR call in the built bundle fails with
  // `Cannot find module '.../.output/worker-script/node/index.js'`
  // (proven by the built-artifact probe 2026-11-30).
  const tessSrc = join(ROOT, "node_modules", "tesseract.js", "src");
  const tessOut = join(ROOT, ".output");
  if (!existsSync(tessSrc)) {
    throw new Error(`[copy-pglite-assets] missing source dir: ${tessSrc}`);
  }
  await cp(tessSrc, tessOut, { recursive: true });
  const tessWorker = join(tessOut, "worker-script", "node", "index.js");
  if (!existsSync(tessWorker)) {
    throw new Error(`[copy-pglite-assets] tesseract worker not copied: ${tessWorker}`);
  }
  console.log(`[copy-pglite-assets] tesseract.js/src/* -> .output/ (worker-script, utils, constants, …)`);
  // Package scope: the repo's package.json is `"type": "module"`, but
  // the copied tesseract.js files are CommonJS (`require(...)`). A
  // `.js` file under `.output/` with no nearer package.json would
  // load as ESM and die with `require is not defined` (proven by the
  // built-artifact probe 2026-11-30). `.output/package.json` with
  // `"type": "commonjs"` restores the scope those files had inside
  // `node_modules/tesseract.js/` (whose package.json is commonjs).
  // It does NOT affect the server: `.output/server/package.json`
  // (Nitro-generated, `"type": "module"`) is nearer for server files.
  // Nitro does not generate `.output/package.json` itself; if a
  // future version starts doing so with `"type": "module"`, fail
  // loudly instead of silently breaking the worker.
  const outPkg = join(tessOut, "package.json");
  const existing = await readFile(outPkg, "utf8").catch(() => null);
  if (existing !== null) {
    let parsed;
    try {
      parsed = JSON.parse(existing);
    } catch {
      throw new Error(`[copy-pglite-assets] .output/package.json exists but is not valid JSON — refusing to overwrite it.`);
    }
    if (parsed?.type !== "commonjs") {
      throw new Error(
        `[copy-pglite-assets] .output/package.json exists with type ${JSON.stringify(parsed?.type)} — ` +
          `the copied tesseract.js CommonJS worker needs "commonjs" scope; fix the build instead of shipping a dead OCR worker.`,
      );
    }
  } else {
    await writeFile(
      outPkg,
      JSON.stringify(
        {
          name: "uniconnect-output-cjs-scope",
          private: true,
          type: "commonjs",
          description:
            "Package scope for the tesseract.js CommonJS worker files copied to .output/ by copy-pglite-assets.mjs. Do not edit by hand.",
        },
        null,
        2,
      ) + "\n",
    );
    console.log(`[copy-pglite-assets] .output/package.json -> {"type": "commonjs"} (tesseract worker scope)`);
  }
  // Vendored language data (see header): the extractor's `./tessdata/`
  // candidate resolves next to its own chunk, i.e.
  // `.output/server/_ssr/tessdata/` in the built bundle. Prefer the
  // vendored tessdata_fast file when present; when absent (the binary
  // is not in the repo push), download the identical public file at
  // build time so the built server never needs the CDN download at
  // runtime. Fails loudly if the `_ssr` layout moved or the download
  // fails — never silently ship a bundle without language data.
  const ssrDir = join(ROOT, ".output", "server", "_ssr");
  const tessdataSrc = join(ROOT, "src", "lib", "results", "tessdata", "eng.traineddata");
  if (!existsSync(ssrDir)) {
    throw new Error(`[copy-pglite-assets] ${ssrDir} does not exist — the Nitro output layout changed; fix this script instead of shipping a bundle that downloads language data at runtime.`);
  }
  await mkdir(join(ssrDir, "tessdata"), { recursive: true });
  const tessdataDest = join(ssrDir, "tessdata", "eng.traineddata");
  if (existsSync(tessdataSrc)) {
    await copyFile(tessdataSrc, tessdataDest);
    console.log(`[copy-pglite-assets] eng.traineddata (vendored) -> .output/server/_ssr/tessdata/eng.traineddata`);
  } else {
    await downloadTraineddata(tessdataDest);
  }
  console.log("[copy-pglite-assets] done.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

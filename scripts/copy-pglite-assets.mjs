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
 * The script FAILS LOUDLY (non-zero exit) if the output layout is not
 * what it expects, so a Nitro upgrade that moves the chunk directory
 * breaks the build instead of silently shipping a bundle whose local
 * DB fallback is dead.
 */
import { copyFile, readdir } from "node:fs/promises";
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
  console.log("[copy-pglite-assets] done.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

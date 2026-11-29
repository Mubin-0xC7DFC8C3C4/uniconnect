import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LIBS = join(ROOT, ".output", "server", "_libs");
const FILES = ["pglite.data", "pglite.wasm", "initdb.wasm"];

test("postbuild is wired to copy-pglite-assets.mjs", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(
    pkg.scripts?.postbuild,
    "node scripts/copy-pglite-assets.mjs",
    "npm run build must copy PGlite's runtime data files into the server output (see scripts/copy-pglite-assets.mjs)",
  );
});

test("copy-pglite-assets.mjs populates .output/server/_libs (skipped without a build)", (t) => {
  // The copy only makes sense after `vite build` produced the server
  // output. On a fresh checkout (no .output) there is nothing to copy
  // into, and the script correctly fails — so skip instead of failing
  // the suite for a missing build.
  if (!existsSync(join(LIBS, "electric-sql__pglite.mjs"))) {
    t.skip("no node-server build output yet — run `vite build` first");
    return;
  }
  const result = spawnSync("node", ["scripts/copy-pglite-assets.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `copy script failed: ${result.stderr}`);
  for (const file of FILES) {
    const path = join(LIBS, file);
    assert.ok(existsSync(path), `missing ${file} in .output/server/_libs`);
    assert.ok(statSync(path).size > 0, `${file} is empty`);
  }
});

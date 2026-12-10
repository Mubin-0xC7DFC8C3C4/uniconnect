/**
 * Deletion-constants boundary test (Phase 2g).
 *
 * The Settings page imports `deletion-constants.ts` into the browser
 * bundle, so that module must stay client-safe: no imports at all (a
 * value import of the server module `services/deletion.ts` pulls in
 * `../util.ts` → `node:crypto`, which crashes client evaluation and
 * the whole Settings page fails to hydrate — caught by the harness in
 * H-29/H-32). This test pins the boundary at source level: if anyone
 * adds an import here, it fails loudly instead of breaking the page
 * in a browser.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  DELETION_CONFIRMATION_TEXT,
  MAX_DELETION_REASON_LENGTH,
} from "./deletion-constants.ts";

describe("faculty deletion constants (client-safe boundary)", () => {
  it("carries the exact confirmation text and reason limit", () => {
    assert.equal(DELETION_CONFIRMATION_TEXT, "DELETE MY ACCOUNT");
    assert.equal(MAX_DELETION_REASON_LENGTH, 500);
  });

  it("has no imports and no node: references (browser-bundle safe)", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const raw = await readFile(join(here, "deletion-constants.ts"), "utf8");
    // The header comment explains the boundary in words (it mentions
    // node:crypto); strip comments so only code is checked.
    const src = raw
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|\s)\/\/.*$/gm, "$1");
    assert.ok(!/^import /m.test(src), "deletion-constants.ts gained an import — the Settings page would bundle it");
    assert.ok(!/from ["']/.test(src), "deletion-constants.ts gained a module reference");
    assert.ok(!/node:/.test(src), "deletion-constants.ts references a node: builtin");
  });
});

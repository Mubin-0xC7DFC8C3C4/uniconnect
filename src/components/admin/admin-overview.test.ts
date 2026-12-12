/**
 * Source pins for the admin Overview (owner directive 2026-12-12):
 * the "Operational warnings" box is removed from the Overview UI.
 * The counts and the rest of the Overview stay; the backend
 * `warnings` data (control-center) is untouched — only the box that
 * rendered it here is gone.
 *
 * No React rendering harness in this repo, so this follows the
 * source-assertion pattern of faculty-success-state.test.ts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const source = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "admin-overview.tsx"),
  "utf8",
);

describe("admin Overview (owner directive 2026-12-12)", () => {
  it("shows no Operational warnings box", () => {
    assert.ok(!source.includes("Operational warnings"));
    assert.ok(!source.includes("data.warnings"));
    assert.ok(!source.includes("TriangleAlert"));
  });

  it("keeps the counts and the rest of the Overview", () => {
    assert.ok(source.includes("Administrative Control Dashboard"));
    assert.ok(source.includes("data.counts"));
    assert.ok(source.includes("Recent activity"));
    assert.ok(source.includes("Processing status"));
  });
});

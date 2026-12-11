/**
 * Tests for the Routine Restore UI wiring (D6).
 *
 * The server-function wrapper and the thin client cannot be imported
 * under plain node (they pull in the TanStack server runtime), so the
 * wiring is pinned by reading the source files as text — the same
 * pattern as the admin review/suspend wrapper pins. The error-message
 * helper is a pure function and is unit-tested directly.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { displayServerError } from "./routine-errors.ts";

async function read(rel: string): Promise<string> {
  return readFile(new URL(rel, import.meta.url), "utf8");
}

describe("displayServerError — plain-language reason for a failed restore", () => {
  it("strips the RESTORE_BLOCKED code prefix and keeps the reason", () => {
    assert.equal(
      displayServerError(
        new Error(
          "RESTORE_BLOCKED: 2 entries no longer resolve against the current academic data — unknown course short form \"AI\". Correct the academic data or the entries first.",
        ),
      ),
      "2 entries no longer resolve against the current academic data — unknown course short form \"AI\". Correct the academic data or the entries first.",
    );
  });

  it("strips other server code prefixes (INVALID_STATUS, NOT_FOUND)", () => {
    assert.equal(
      displayServerError(new Error("INVALID_STATUS: this version is already the current routine — there is nothing to restore.")),
      "this version is already the current routine — there is nothing to restore.",
    );
    assert.equal(
      displayServerError(new Error("NOT_FOUND: routine version not found.")),
      "routine version not found.",
    );
  });

  it("leaves a message without a code prefix unchanged", () => {
    assert.equal(
      displayServerError(new Error("Could not reach the server. Check your connection and try again.")),
      "Could not reach the server. Check your connection and try again.",
    );
  });

  it("falls back to a generic message for empty or non-Error values", () => {
    assert.equal(displayServerError(new Error("   ")), "Something went wrong. Please try again.");
    assert.equal(displayServerError("RESTORE_BLOCKED: boom"), "Something went wrong. Please try again.");
    assert.equal(displayServerError(null), "Something went wrong. Please try again.");
  });
});

describe("preview header conflict count — source pin", () => {
  it("admin-routine.tsx renders the conflict groups in the preview header, from the same data as the error box", async () => {
    const component = await read("../../components/admin/admin-routine.tsx");
    assert.ok(
      component.includes("preview.conflictTypes"),
      "expected the Routine Admin preview header to render the conflict groups from the preview",
    );
    assert.ok(
      component.includes("`${t.count} ${t.label}`"),
      "expected the header to use the same count + label text as the error box breakdown",
    );
  });
});

describe("restore wiring — source pins (wrapper not importable under plain node)", () => {
  it("routine.functions.ts declares a restoreRoutine server fn calling restoreRoutineVersionImpl", async () => {
    const fns = await read("./routine.functions.ts");
    assert.ok(
      fns.includes("export const restoreRoutine = createServerFn"),
      "expected a restoreRoutine server fn in routine.functions.ts",
    );
    assert.ok(
      fns.includes("restoreRoutineVersionImpl"),
      "expected the restoreRoutine wrapper to call restoreRoutineVersionImpl",
    );
    assert.ok(
      fns.includes('versionId: asId(asRecord(data).versionId, "version id")'),
      "expected the restoreRoutine validator to require a version id",
    );
  });

  it("routine-client.ts exports a restoreRoutine client call", async () => {
    const client = await read("./routine-client.ts");
    assert.ok(
      client.includes("export function restoreRoutine("),
      "expected a restoreRoutine export in routine-client.ts",
    );
    assert.ok(
      client.includes("restoreRoutineFn({ data: { versionId } })"),
      "expected the client to call the server fn with the version id",
    );
  });

  it("admin-routine.tsx offers Restore for non-current versions with a confirmation step", async () => {
    const component = await read("../../components/admin/admin-routine.tsx");
    assert.ok(
      component.includes("restoreRoutine("),
      "expected the Routine Admin page to call the restoreRoutine client",
    );
    assert.ok(
      component.includes("Restore"),
      "expected a Restore action in the Routine Admin page",
    );
    assert.ok(
      component.includes("Restore version"),
      "expected a restore confirmation step naming the version",
    );
    assert.ok(
      component.includes("displayServerError("),
      "expected the restore error to be shown through displayServerError",
    );
    assert.ok(
      component.includes("setRestoreVersion(null)"),
      "expected the restore confirmation to close after a successful restore",
    );
  });
});

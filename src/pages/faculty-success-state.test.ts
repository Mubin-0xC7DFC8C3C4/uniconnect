/**
 * Faculty registration success-state copy tests.
 *
 * The faculty success state exists in TWO separate implementations
 * (they do not share a component):
 *   - Tab:        src/pages/faculty-signup-tab.tsx (`done` branch)
 *   - Standalone: src/pages/faculty/faculty-register-page.tsx (`done` branch)
 *
 * Both must show the exact heading "Your account verification is in
 * progress" and the exact subtext "We will send a confirmation to your
 * email once your credentials are verified." — never "Application
 * approved", never implying the account is already verified.
 *
 * There is no React rendering harness in this repo (tests run under
 * `node --test` with type-stripping), so these are source-level
 * assertions over the `done` branch of each file, following the
 * pattern in src/lib/seed-identity-removal.test.ts. They pin the copy
 * and the absence of a Login option in the success state, but they do
 * NOT prove the rendered DOM — that gap is covered by a live browser
 * check, not by this file.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(repoRoot, rel), "utf8");

const HEADING = "Your account verification is in progress";
const SUBTEXT = "We will send a confirmation to your email once your credentials are verified.";

const TAB = "src/pages/faculty-signup-tab.tsx";
const STANDALONE = "src/pages/faculty/faculty-register-page.tsx";

/**
 * The `done` branch of a page file: from `if (done)` up to the form's
 * `return (` (2-space indent — the done branch's own `return (` is
 * indented 4 spaces, so it is not the cut point).
 */
function doneBranch(source: string): string {
  const start = source.indexOf("if (done)");
  assert.notEqual(start, -1, "file must have a `done` branch");
  const end = source.indexOf("\n  return (", start);
  assert.notEqual(end, -1, "file must have a form return after the `done` branch");
  return source.slice(start, end);
}

/** Everything after the `done` branch — the form view. */
function formView(source: string): string {
  const start = source.indexOf("if (done)");
  const end = source.indexOf("\n  return (", start);
  return source.slice(end);
}

describe("faculty success state (tab + standalone)", () => {
  it("shows the exact heading and subtext in the tab success state", () => {
    const branch = doneBranch(read(TAB));
    assert.ok(branch.includes(HEADING), `tab success state must show heading: ${HEADING}`);
    assert.ok(branch.includes(SUBTEXT), `tab success state must show subtext: ${SUBTEXT}`);
  });

  it("shows the exact heading and subtext in the standalone success state", () => {
    const branch = doneBranch(read(STANDALONE));
    assert.ok(branch.includes(HEADING), `standalone success state must show heading: ${HEADING}`);
    assert.ok(branch.includes(SUBTEXT), `standalone success state must show subtext: ${SUBTEXT}`);
  });

  it("never says the application was approved or the account is verified", () => {
    for (const file of [TAB, STANDALONE]) {
      const source = read(file);
      assert.ok(!source.includes("Application approved"), `${file} must not say "Application approved"`);
      assert.ok(!source.includes("Application received"), `${file} must not keep the old heading`);
      assert.ok(
        !source.includes("pending administrator approval"),
        `${file} must not keep the old subtext`,
      );
    }
  });

  it("shows no Login option in the tab success state", () => {
    const branch = doneBranch(read(TAB));
    assert.ok(!branch.includes("Already have an account?"), "tab success state must not show the login line");
    assert.ok(!branch.includes("/login"), "tab success state must not link to /login");
    assert.ok(!branch.includes("Log in"), "tab success state must not show a Login option");
  });

  it("shows no Login option in the standalone success state", () => {
    const branch = doneBranch(read(STANDALONE));
    assert.ok(!branch.includes("/login"), "standalone success state must not link to /login");
    assert.ok(!branch.includes("Log in"), "standalone success state must not show a Login option");
  });

  it("keeps the standalone 'Check my status' button in the success state", () => {
    const branch = doneBranch(read(STANDALONE));
    assert.ok(branch.includes("Check my status"), "standalone success state keeps its status button");
    assert.ok(branch.includes("/faculty/dashboard"), "status button still links to /faculty/dashboard");
  });

  it("still shows the 'Already have an account? Log in' line in the tab form view", () => {
    const form = formView(read(TAB));
    assert.ok(form.includes("Already have an account?"), "tab form view keeps the login line");
    assert.ok(form.includes('to="/login"'), "tab form view login line still links to /login");
  });
});

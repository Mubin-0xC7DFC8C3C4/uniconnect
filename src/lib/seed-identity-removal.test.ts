/**
 * Seed-identity fallback removal regression tests (2026-11-28).
 *
 * The student UI used to fall back to the seed student's identity
 * ("Tahmid Anwar Mubin" / "232-115-310", batch "45", section "A")
 * whenever the store profile was blank — so a real signed-in student
 * with no local profile looked like the seed student in the header,
 * the dashboard, and the admin active-student lookup. The fallbacks
 * are gone: blank means blank (name shows "Student", ID/batch/section
 * show nothing), never a seed identity.
 *
 * NOTE: this file itself contains the forbidden seed strings as search
 * strings — that is the point of the test. It never contains, and must
 * never contain, any real student's personal data.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(repoRoot, rel), "utf8");

// The seed identity literals that must never appear as a UI fallback.
const SEED_STRINGS = [
  "Tahmid Anwar Mubin",
  "232-115-310",
  "Rahim Ahmed",
  "DEMO-2022-0148",
];

test("app-shell.tsx shows the session profile, never the seed identity", () => {
  const src = read("src/components/shell/app-shell.tsx");
  for (const forbidden of SEED_STRINGS) {
    assert.ok(!src.includes(forbidden), `app-shell.tsx must not contain ${forbidden}`);
  }
  assert.ok(
    src.includes('profile.name || "Student"'),
    "app-shell must fall back to blank / 'Student' when no real name is available",
  );
});

test("dashboard-page.tsx shows the session profile, never the seed identity", () => {
  const src = read("src/pages/dashboard-page.tsx");
  for (const forbidden of SEED_STRINGS) {
    assert.ok(!src.includes(forbidden), `dashboard-page.tsx must not contain ${forbidden}`);
  }
  assert.ok(
    src.includes('profile.name || "Student"'),
    "dashboard must fall back to blank / 'Student' when no real name is available",
  );
  // No seed batch/section fallback either: blank stays blank.
  assert.doesNotMatch(src, /displayBatch = !profile\.batch \? "45"/);
  assert.doesNotMatch(src, /displaySection = !profile\.section \? "A"/);
});

test("admin/index.tsx never falls back to the seed student record", () => {
  const src = read("src/routes/admin/index.tsx");
  assert.ok(
    !src.includes('"232-115-310"'),
    'admin/index.tsx must not fall back to the seed student "232-115-310"',
  );
});

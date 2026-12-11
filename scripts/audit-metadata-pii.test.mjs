/**
 * Q-005: no PII in audit-log metadata (source-level enforcement).
 *
 * Scans every `insert into audit_logs` statement in `src/` and
 * asserts that no metadata object puts a person's name, email,
 * phone, or personal_email into the metadata JSON. The one allowed
 * exception is `anonymizedEmail` — the deletion approval's
 * non-routable placeholder (`deleted+<uuid>@invalid.local`), which
 * identifies nobody. Free-text `reason` keys are allowed as keys
 * (the decision trail needs them); the runtime warn-only scan in
 * `src/lib/admin/audit-metadata.ts` flags PII inside the value.
 *
 * If this test fails, the fix is to remove the PII key from the
 * metadata (keep ids, codes, counts, flags) — never to weaken this
 * test.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

// Metadata keys that must never appear in an audit_logs insert.
// `anonymizedEmail` is the deliberate exception (placeholder only).
const FORBIDDEN_METADATA_KEYS = [
  "email",
  "personal_email",
  "personalEmail",
  "full_name",
  "fullName",
  "phone",
  "phone_number",
  "student_name",
  "name",
];

function collectTsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const st = statSync(path);
    if (st.isDirectory()) out.push(...collectTsFiles(path));
    // Test files are excluded: they seed audit rows with synthetic
    // fixture data (and fake SQL recorders) — the rule governs
    // PRODUCTION metadata writes, which live in non-test modules.
    else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry)) out.push(path);
  }
  return out;
}

function auditInsertBlocks(source) {
  // Each `insert into audit_logs` statement runs to its closing
  // `);` — the metadata object lives inside it.
  const blocks = [];
  const re = /insert into audit_logs[\s\S]*?\n\s*\);/g;
  let m;
  while ((m = re.exec(source)) !== null) blocks.push(m[0]);
  return blocks;
}

test("no audit_logs insert puts personal data into metadata", () => {
  const violations = [];
  for (const file of collectTsFiles(SRC_ROOT)) {
    const source = readFileSync(file, "utf8");
    for (const block of auditInsertBlocks(source)) {
      for (const key of FORBIDDEN_METADATA_KEYS) {
        // Match the key as a metadata property (`email:` or `"email":`)
        // but never the allowed `anonymizedEmail` placeholder key.
        const pattern = new RegExp(`(?<!anonymized)["']?\\b${key}\\b["']?\\s*:`, "i");
        if (pattern.test(block)) {
          violations.push(`${file}: metadata key "${key}" in audit_logs insert`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], `audit metadata must not contain PII:\n${violations.join("\n")}`);
});

test("the anonymizedEmail exception is the placeholder form only", () => {
  // audit-metadata.ts asserts the placeholder shape at runtime;
  // here we assert the shape itself is the non-routable one, so a
  // future change to the regex cannot silently widen it.
  const source = readFileSync(join(SRC_ROOT, "lib/admin/audit-metadata.ts"), "utf8");
  assert.match(source, /deleted\+[\s\S]*?@invalid\.local/);
  assert.doesNotMatch(source, /@example\.com|@gmail\.com/);
});

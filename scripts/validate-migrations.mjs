#!/usr/bin/env node
/**
 * Migration validator (Stream C): applies `migrations/*.sql` in order to a
 * FRESH in-memory PGLite database — the same engine `src/lib/db.ts` uses as
 * its local fallback — and checks the result. No live database is ever
 * touched: this script does not read `DATABASE_URL` at all.
 *
 * Checks:
 * 1. Every `migrations/*.sql` file applies cleanly, in filename order
 *    (0001_auth.sql before 0002_registration.sql — 0002's foreign keys
 *    reference the `"user"` table 0001 creates).
 * 2. All expected tables exist (`"user"`, `"session"`, `"account"`,
 *    `"verification"`, `student_profiles`, `verification_requests`,
 *    `id_documents`, `otp_codes`, `admin_reviews`, `admin_roles`,
 *    `audit_logs`).
 * 3. Re-applying is idempotent (every statement is `IF NOT EXISTS`).
 * 4. Key constraints hold: the case-insensitive student-ID unique index
 *    rejects `' MU-123 '` after `'mu-123'`; the one-open-request partial
 *    unique index rejects a second `pending_review` request for the same
 *    user but allows one after the first is `rejected` (the resubmission
 *    path); `id_documents` rejects a second `front` for one request.
 * 5. `migrations/auth/0001_auth.sql` is byte-identical to
 *    `migrations/0001_auth.sql` (the copy 0002's header comment relies on).
 * 6. Phase 2 (0014 academic core, 0015 faculty, 0016 routine, 0017
 *    result — folded in 2026-11-30 from the former separate
 *    `scripts/validate-phase2-migrations.mjs`, now deleted; do not
 *    re-create a second validator): all 0014–0017 tables exist, and
 *    the key constraints hold — course_offerings unique
 *    (course, session, batch, section); faculty_profiles FK to
 *    `"user"`; faculty_assignments maxima are NOT NULL with no
 *    defaults (A1); result_records unique (student, course, semester,
 *    session, attempt_no) with NULLS NOT DISTINCT semantics (two
 *    NULL semester/session rows still collide) while a retake
 *    (attempt_no 2) is allowed.
 * 7. Notification Gap Fix (0018, 2026-11-30): the `notifications`
 *    table exists with its (type, entity, user) duplicate backstop,
 *    the outbox CHECKs accept the six new purposes, and
 *    fac_marks_sheets / fac_marks_submission_history accept the
 *    APPROVED / REOPENED states.
 * 8. Direct login on approval (0019, 2026-11-30 owner correction):
 *    re-applying 0019 after seeding an `approved` row and a legacy
 *    `pending_email_verification` row (both with a `pending_review`
 *    profile and `emailVerified = false`) normalises both requests to
 *    `approved` and backfills both accounts to login-eligible
 *    (profile `active` + `activated_at`, user `emailVerified = true`);
 *    an already-active account is untouched (re-runnable); the 0013
 *    legacy tables/columns and the `activation` OTP purpose still exist.
 * 9. Re-registration + restored activation (0020, 2026-11-30 owner
 *    brief §3): re-applying 0020 after seeding a `rejected`
 *    application and a grandfathered approved account changes NEITHER
 *    (no backfill re-run, no delete); the re-registration-shaped
 *    writes are admissible (rejected profile back to `pending_review`
 *    + a new `pending_review` request while the old request stays
 *    `rejected`, one-open index still guards the new request); the
 *    status CHECK still admits `pending_email_verification` and the
 *    `otp_codes` CHECK still admits `activation`; `"user".email`
 *    UNIQUE is still enforced.
 * 10. OTP-gated re-registration (0021, 2026-12-02 owner decision H1):
 *    re-applying 0021 is idempotent; the `otp_codes` CHECK admits the
 *    new `'reregistration'` purpose; the `reregistration_tokens`
 *    table exists with at most one unconsumed token per user (a second
 *    live insert is rejected, consuming the first admits a new one);
 *    existing applications are untouched (no backfill, no delete).
 * 11. Faculty Portal Phase 2a (0022, 0025, 0026, 0027 — 2026-12-07):
 *    0022 links `fac_section_courses` to `course_offerings` (NULL
 *    column + FK + index, no backfill); 0025 adds ONLY the three
 *    portal read indexes (routine_entries faculty, result_records
 *    course, fac_marks_sheet_entries student) and does NOT duplicate
 *    the existing `idx_fac_att_records_student`; 0026 adds
 *    `routine_entries.routine_version_id` (NULL + FK + index) and
 *    its backfill links an entry only when exactly one version row
 *    exists for its upload; 0027 adds
 *    `verification_requests.academic_selection` jsonb NOT NULL
 *    DEFAULT '{}'. 0023/0024 stay absent (dropped per A5/A15, never
 *    reused), and `student_profiles` gains NO batch_id/section_id
 *    columns (A5).
 * 12. Faculty deletion requests (0028, 2026-12-08 Phase 2g): the
 *    `faculty_deletion_requests` table exists with a status CHECK
 *    admitting pending/approved/rejected; at most one PENDING request
 *    per user (a second pending insert is rejected, a new one after
 *    the first is decided is allowed); the `user_id` FK is NO ACTION
 *    (deleting the user while a request exists is refused, so the
 *    request record survives the anonymization it records).
 * 13. Numbering-sequence check (P-12a W1, 2026-12-09): migration
 *    numbers are unique, strictly increasing, and contiguous except
 *    for the known gaps below; reserved numbers appear in order
 *    (0030 requires 0029, 0031 requires 0029+0030, 0032 requires
 *    0029–0031). Purpose-matching is NOT asserted — a 0029 file
 *    containing the wrong migration is a review concern.
 * 14. Conditional 0029 / 0030 checks (P-12a W2/W3, 2026-12-09): when
 *    the file exists, 0029 must show the live-row partial unique
 *    index with the old UNIQUE gone, and 0030 must show a unique
 *    index admitting at most one `status = 'active'` session, each
 *    with the behavioural proof (second live row / second active
 *    session refused). When the file is absent the checks SKIP with
 *    an explicit line. Both encode PROPOSED content only (AUD-D7
 *    unresolved) — they are not migration authorization.
 * 15. H-1 offering-link index check (P-12a W4, 2026-12-09):
 *    conditional definition assertion — if
 *    `uq_fac_section_courses_offering` exists it MUST be the partial
 *    unique form `on fac_section_courses (course_offering_id) where
 *    course_offering_id is not null`, and the old plain index must be
 *    gone; absence SKIPs (the fold itself is P-12b, AUD-D8 unresolved).
 * 16. M-25 validator gaps (P-12a W5, 2026-12-09): (1) the 0026
 *    zero-version case (an entry on an upload with no version row
 *    stays NULL); (2) FK `delete_rule = 'NO ACTION'` for the 0022,
 *    0026, and both 0028 FKs, plus a refused-delete probe for a
 *    linked `course_offerings` row; (3) index definitions via
 *    `pg_get_indexdef` (columns for the 0022/0025/0026 portal
 *    indexes, columns + predicate for the 0028 partial unique
 *    index); (4) a negative transactionality test that applies a
 *    deliberately broken migration file via the REAL `migrate.mjs`
 *    path against a scratch Postgres and asserts a full rollback
 *    with no `_migrations` row — it runs ONLY when
 *    `SCRATCH_DATABASE_URL` is set, never against production or an
 *    unverified database; locally it SKIPs, in CI (`CI=true`) a
 *    missing scratch configuration FAILS. No PGlite-only simulation.
 *
 * P-0 — Migration numbering authority (Phase 2 remediation, 2026-12-09).
 * This header is the numbering record for `migrations/`. Reserved:
 *   0029 — re-registration / live-row migration (P-10). Proposed: drop
 *     the inline UNIQUE on `fac_faculty_profiles.user_id` (0015:38,
 *     auto-named `fac_faculty_profiles_user_id_key`) and replace it
 *     with the partial unique index `uq_fac_faculty_profiles_live_user
 *     … WHERE approval_status IN ('PENDING','APPROVED','SUSPENDED')`.
 *     Violates the additive-only convention; one-way after the first
 *     re-registration; lands only with the live-row rule, the
 *     3-attempt cap, and the H-28 harness update (AUD-D7 unresolved).
 *   0030 — CB-1 session-uniqueness migration (P-1): partial unique
 *     index admitting at most one `status = 'active'` row in
 *     `academic_sessions`.
 *   0031 — P-2 pairing-as-rows (a new table and/or per-record pairing
 *     columns on `result_records`).
 *   0032 — P-4 voided-state column: additive boolean (e.g. `is_voided
 *     boolean not null default false`) on `result_records`. Do NOT
 *     rewrite the `match_status` CHECK to add a `voided` state.
 *   0033 — events/news system (one-pass, pushed 2026-12-10 as
 *     commit 135e7e13). 0034 — moderator removal (one-pass
 *     completion, 2026-12-10, uncommitted).
 *   0035 — Admin TOTP secrets + recovery codes (Q-006, final
 *     completion 2026-12-11): `admin_totp_secrets` +
 *     `admin_totp_recovery_codes`, AES-256-GCM at rest.
 *   0036 — restricted identity references (Q-007, final completion
 *     2026-12-11): `identity_references` (`rir_` + 128-bit token).
 *   0037 — database-enforced single Platform Admin (Admin Platform
 *     Spec §1, final completion 2026-12-11): partial unique index
 *     admitting at most one `role = 'platform_admin'` row in
 *     `admin_roles`.
 *   0038 — Draft status for academic sessions (D5, Owner Decision
 *     Resolution 2026-12-11): admit 'draft' in the
 *     `academic_sessions.status` CHECK and reclassify sessions with
 *     no routine version and no result publication to 'draft'.
 *   0039 — attempt type joins the result identity key (D1, Owner
 *     Decision Resolution 2026-12-11): replace the `result_records`
 *     unique index with one including `status`
 *     (regular/retake/supplementary), still NULLS NOT DISTINCT.
 *   0040 — dash/space-insensitive student-ID uniqueness (D2, Owner
 *     Decision Resolution 2026-12-11): unique expression index on
 *     `student_profiles` mirroring `normalizeStudentId`.
 *   0041 — result replacement requests (D7, Owner Decision
 *     Resolution 2026-12-11): new `result_replacements` table with
 *     at most one PENDING request per record and per replacement.
 *   0042 — drop the unique constraint on `faculty_profiles`
 *     `.short_form` (D8, Owner Decision Resolution 2026-12-11):
 *     two faculty may share one short form; the matcher marks the
 *     entry ambiguous instead of picking one. The next free number
 *     after 0042 is 0043; assign before implementation, not during.
 *   0043 — applicant-supplied faculty short form on the sign-up
 *     application (Part 2, owner directive 2026-12-11 ~20:57 +06):
 *     nullable `fac_faculty_profiles.short_form`, so routine
 *     matching can link a faculty member's classes once the admin
 *     confirms the value at approval. The next free number after
 *     0043 is 0044; assign before implementation, not during.
 *   0044 — widen the 0027 `academic_selection` shape CHECK to admit
 *     the PENDING free-text selection (Part 2, same directive):
 *     `{departmentName, batchNo, sectionName, pending: true}` with
 *     no id keys, as a third alternative next to `{}` and the
 *     three-id shape. Strict superset — no existing row is
 *     re-validated into failure. The next free number after 0044
 *     is 0045; assign before implementation, not during.
 *   0045 — admit a `removed` state in the `routine_entries`
 *     `match_status` CHECK (Part 3, same directive): a class
 *     removed while resolving a conflict keeps its row instead of
 *     being hard-deleted, so the publish accounting counts it and
 *     nothing is silently lost. Strict superset — no existing row
 *     is re-validated into failure. The next free number after
 *     0045 is 0046; assign before implementation, not during.
 *   0046 — admit the `events_news_published` notification type
 *     (Part 3, owner directive 2026-12-12 ~01:11 +06): widen the
 *     `notifications.type` CHECK and the `email_outbox`
 *     purpose/template CHECKs to admit one new value, so publishing
 *     an event/news can notify active students (in-app + email),
 *     like routine/result publish. Strict superset — no existing
 *     row is re-validated into failure. The next free number after
 *     0046 is 0047; assign before implementation, not during.
 *   0047 — student self-deletion cycles ledger (Part 2, owner
 *     directive 2026-12-12 ~01:11 +06): new
 *     `student_self_deletion_cycles` table keyed by normalized
 *     email + normalized student ID (the counter must survive the
 *     deletion itself), plus the `student_profiles.status` CHECK
 *     widened to admit 'deleted' and `phone` made nullable so
 *     anonymization can clear it. Strict superset for the CHECK;
 *     the ledger is append-only. The next free number after 0047
 *     is 0048; assign before implementation, not during.
 *   RESERVED ORDER (Q-014): 0029 -> 0031 -> 0032 landed first, in
 *     that order, and only then 0035+. The Q-014 narrow exception for
 *     0033/0034 self-expired the moment 0029 landed; it does NOT
 *     excuse any gap and must NOT be extended.
 * Known gaps (allowed by the numbering-sequence check, check 13):
 * 0006–0011 (historical) and 0023–0024 (dropped permanently per
 * A5/A15 — never reused). TBD, NOT reserved: P-8 (only if AUD-D13
 * requires decided-request archival) and P-11 (only if mapping/task
 * tables are needed). These reservations are
 * numbering only — not authorization for any migration or fold
 * (AUD-D7, AUD-D8, AUD-D9 remain unresolved).
 * Numbering exception (owner 2026-12-09, P-1): 0030 may exist while
 * 0029 is absent — P-1 precedes P-10 in the approved remediation
 * order and 0029 is blocked on AUD-D7. The exception is narrow: it
 * applies ONLY to 0030, only while 0029 is absent and no higher
 * reserved number (0031/0032) is present. Once 0029 exists, normal
 * numeric ordering applies. It is NOT generalised to 0031/0032.
 * Numbering exception (owner 2026-12-10, Q-014 Alternative A):
 * 0033 and 0034 may exist while 0029, 0031 and 0032 are absent.
 * Narrow: it applies ONLY to 0033+0034 jointly, only while 0029,
 * 0031 and 0032 are ALL absent. Self-expiring: the moment any of
 * 0029/0031/0032 lands, the exception stops applying and normal
 * ordering resumes — so a later 0029 landing re-exposes the
 * 0031/0032 gaps as failures until those migrations land. It does
 * NOT excuse any other gap, and it does NOT excuse 0031/0032
 * themselves appearing out of order. The absent 0031/0032 remain
 * visible as governance info via `numberingGovernanceNotes`
 * (printed by the main run, never counted as a failure while the
 * exception is in force).
 *
 * Usage: `node scripts/validate-migrations.mjs` (or `npm run db:validate`).
 * Exit 0 = all checks passed; exit 1 = failure, with the failing check
 * named. Requires the `@electric-sql/pglite` dev dependency (already in
 * package.json).
 */
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";

const execFileAsync = promisify(execFile);

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = join(repoRoot, "migrations");

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
}

// A check that does not apply (e.g. a migration file that does not exist
// yet). Logged, never counted as a failure.
function skipCheck(name, detail = "") {
  console.log(`skip ${name}${detail ? ` — ${detail}` : ""}`);
}

// Report results of the form { name, status: "ok" | "fail" | "skip", detail }.
function reportCheckResults(results) {
  for (const r of results) {
    if (r.status === "skip") skipCheck(r.name, r.detail);
    else check(r.name, r.status === "ok", r.detail);
  }
}

// --- P-12a shared helpers (exported for scripts/validate-migrations.test.mjs) ---

// Numbers that may legitimately be absent between the lowest and highest
// migration numbers: 0006–0011 (historical) and 0023–0024 (dropped
// permanently per A5/A15 — never reused). Any other gap is a failure.
export const KNOWN_NUMBERING_GAPS = new Set([6, 7, 8, 9, 10, 11, 23, 24]);

// Reserved migration numbers, in the order they must appear (P-0):
// 0029 re-registration/live-row, 0030 session uniqueness,
// 0031 pairing-as-rows, 0032 voided-state boolean.
const RESERVED_SEQUENCE = [29, 30, 31, 32];

/**
 * Pure numbering-sequence check (P-12a W1). Returns a list of failure
 * messages; empty means the sequence is valid. Asserts:
 * (a) prefixes strictly increasing in the given order (which also
 * catches duplicates), (b) every gap between consecutive numbers is
 * in KNOWN_NUMBERING_GAPS, (c) 0023/0024 are absent, (d) reserved
 * numbers appear in order. Purpose-matching is NOT asserted — a 0029
 * file containing the wrong migration is a review concern, not
 * something this check can see.
 */
export function numberingSequenceFailures(entries) {
  const failures = [];
  // Strict prefix validation (M-1, 2026-12-09): the prefix must be
  // exactly four digits. parseInt() alone silently accepts short
  // prefixes ("29_x.sql" → 29) and non-numeric ones ("README.sql" →
  // NaN, which is invisible to every comparison below), so an
  // unvalidated prefix could pass the sequence check while the file
  // is still applied as a migration. NaN is kept in `numbers` for
  // malformed entries: every comparison with it is false, so the
  // remaining checks ignore it and the format failure stands alone.
  const numbers = entries.map((n) => {
    const prefix = n.split("_")[0];
    if (!/^\d{4}$/.test(prefix)) {
      failures.push(
        `migration filename prefix must be exactly four digits: ${n} (expected NNNN_name.sql)`,
      );
      return Number.NaN;
    }
    return parseInt(prefix, 10);
  });
  // Numbering exception (owner 2026-12-09, P-1): 0030 may exist while
  // 0029 is absent. Narrow: applies ONLY to 0030, only while 0029 is
  // absent and no higher reserved number (0031/0032) is present. Once
  // 0029 exists, or a higher reserved number appears, every check below
  // behaves exactly as before the exception.
  const numberingException0030 =
    numbers.includes(30) &&
    !numbers.includes(29) &&
    !numbers.includes(31) &&
    !numbers.includes(32);
  // Numbering exception (owner 2026-12-10, Q-014 Alternative A):
  // 0033 and 0034 may exist while 0029, 0031 and 0032 are absent.
  // Narrow: applies ONLY to 0033+0034 jointly, only while 0029, 0031
  // and 0032 are ALL absent. Self-expiring: the moment any of
  // 0029/0031/0032 lands, this flag is false and every check below
  // behaves exactly as before the exception.
  const numberingException0033_0034 =
    numbers.includes(33) &&
    numbers.includes(34) &&
    !numbers.includes(29) &&
    !numbers.includes(31) &&
    !numbers.includes(32);
  for (let i = 1; i < numbers.length; i += 1) {
    if (numbers[i] <= numbers[i - 1]) {
      failures.push(
        `numbers not strictly increasing: ${entries[i - 1]} followed by ${entries[i]}`,
      );
    }
  }
  for (let i = 1; i < numbers.length; i += 1) {
    for (let missing = numbers[i - 1] + 1; missing < numbers[i]; missing += 1) {
      if (missing === 29 && numberingException0030) continue;
      if (
        (missing === 29 || missing === 31 || missing === 32) &&
        numberingException0033_0034
      )
        continue;
      if (!KNOWN_NUMBERING_GAPS.has(missing)) {
        failures.push(
          `unexplained gap: ${String(missing).padStart(4, "0")} missing between ${entries[i - 1]} and ${entries[i]}`,
        );
      }
    }
  }
  for (const banned of [23, 24]) {
    if (numbers.includes(banned)) {
      failures.push(
        `migration ${String(banned).padStart(4, "0")} is present but must never be reused`,
      );
    }
  }
  for (let i = 1; i < RESERVED_SEQUENCE.length; i += 1) {
    const num = RESERVED_SEQUENCE[i];
    if (num === 30 && numberingException0030) continue;
    const missingBefore = RESERVED_SEQUENCE.slice(0, i).filter((n) => !numbers.includes(n));
    if (numbers.includes(num) && missingBefore.length > 0) {
      failures.push(
        `${String(num).padStart(4, "0")} present but earlier reserved number(s) missing: ${missingBefore.map((n) => String(n).padStart(4, "0")).join(", ")}`,
      );
    }
  }
  return failures;
}

/**
 * Governance info for gaps the numbering exceptions excuse (Q-014,
 * 2026-12-10). Pure, same input shape as `numberingSequenceFailures`.
 * Returns human-readable lines the main run prints as `info` — never
 * failures — so an excused gap stays visible instead of silently
 * passing. Empty when no exception is in force.
 */
export function numberingGovernanceNotes(entries) {
  const numbers = entries.map((n) => {
    const prefix = n.split("_")[0];
    return /^\d{4}$/.test(prefix) ? parseInt(prefix, 10) : Number.NaN;
  });
  const notes = [];
  if (
    numbers.includes(33) &&
    numbers.includes(34) &&
    !numbers.includes(29) &&
    !numbers.includes(31) &&
    !numbers.includes(32)
  ) {
    notes.push(
      "governance: 0029 (re-registration/live-row, P-10), 0031 (pairing-as-rows, CB-2) and 0032 (voided-state) are absent while 0033/0034 exist under the Q-014 narrow exception — the exception self-expires when any of 0029/0031/0032 lands, and 0031/0032 must land (in reserved order) before any migration numbered above 0034 is added",
    );
  }
  if (
    numbers.includes(30) &&
    !numbers.includes(29) &&
    !numbers.includes(31) &&
    !numbers.includes(32)
  ) {
    notes.push(
      "governance: 0029 is absent while 0030 exists under the P-1 narrow exception — 0029 (P-10) must land before 0031/0032",
    );
  }
  return notes;
}

// Normalize a `pg_get_indexdef` result for stable matching: the
// deparser renders text literals with `::text` casts
// (`'PENDING'::text`), which the migration source does not write.
export function normalizeIndexDef(def) {
  return (def ?? "").replaceAll("::text", "").replace(/\s+/g, " ").trim();
}

// The WHERE predicate of an index definition, canonicalised for
// comparison: `::text` casts, parens and runs of whitespace removed.
// `pg_get_indexdef` deparses `IN (...)` as `= ANY (ARRAY[...])` and
// wraps predicates in parens, so a raw string comparison against the
// migration source never matches. Returns null for a non-partial index.
// Canonicalisation is intentionally scoped to the specific known
// predicates this validator checks (0029 live-status list, 0030
// active, H-1 IS NOT NULL, 0028 pending) — it is NOT a general SQL
// predicate parser and must not be reused for arbitrary predicates.
export function indexPredicate(def) {
  const norm = normalizeIndexDef(def);
  const whereAt = norm.indexOf("WHERE ");
  if (whereAt === -1) return null;
  return norm
    .slice(whereAt + "WHERE ".length)
    .replace(/[()]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// The `pg_get_indexdef` result for one index, or null when it does not exist.
async function indexDefOf(pg, indexName) {
  const rows = (
    await pg.query(
      `select pg_get_indexdef(oid) as def from pg_class where relname = $1 and relkind = 'i'`,
      [indexName],
    )
  ).rows;
  return rows[0]?.def ?? null;
}

// Proposed 0029 DDL (P-10) — PROPOSED ONLY, AUD-D7 unresolved. This
// constant exists so the validator's 0029 checks and their fixture
// proofs share one source of truth. Do NOT create the migration file
// from it; P-10 writes the migration when AUD-D7 is approved.
export const PROPOSED_0029_DDL = `
alter table if exists fac_faculty_profiles
  drop constraint if exists fac_faculty_profiles_user_id_key;
create unique index if not exists uq_fac_faculty_profiles_live_user
  on fac_faculty_profiles (user_id)
  where approval_status in ('PENDING', 'APPROVED', 'SUSPENDED');
`;

// Proposed 0030 DDL (P-1) — PROPOSED ONLY. Same single-source-of-truth
// note as PROPOSED_0029_DDL. P-1 chooses the final index name when it
// writes the migration; the check below asserts the predicate, not the
// name.
export const PROPOSED_0030_DDL = `
create unique index if not exists uq_academic_sessions_one_active
  on academic_sessions ((1))
  where status = 'active';
`;

/**
 * 0029 checks (P-12a W2, reconciliation D18 spec). Runs ONLY when a
 * 0029 file exists — main() gates on file presence. Asserts against
 * the scratch DB, where 0029 has already been applied by the two
 * passes: (i) the live-row partial unique index exists with the
 * live-status predicate, (ii) the old inline UNIQUE is gone,
 * (iii) a second live row for one user is refused while a second
 * REJECTED row is allowed. Returns results of the form
 * { name, status: "ok" | "fail", detail }.
 */
export async function assertLiveRow0029(pg) {
  const results = [];
  const def = await indexDefOf(pg, "uq_fac_faculty_profiles_live_user");
  const norm = normalizeIndexDef(def);
  results.push({
    name: "0029 live-row partial unique index exists with the live-status predicate",
    status:
      def !== null &&
      norm.includes("UNIQUE") &&
      norm.includes("(user_id)") &&
      indexPredicate(def) === "approval_status = ANY ARRAY['PENDING', 'APPROVED', 'SUSPENDED']"
        ? "ok"
        : "fail",
    detail: def ?? "index uq_fac_faculty_profiles_live_user not found",
  });
  const oldConstraint = (
    await pg.query(
      `select count(*) as n from pg_constraint where conname = 'fac_faculty_profiles_user_id_key'`,
    )
  ).rows[0]?.n;
  results.push({
    name: "0029 old inline UNIQUE fac_faculty_profiles_user_id_key is gone",
    status: Number(oldConstraint) === 0 ? "ok" : "fail",
    detail: `pg_constraint rows: ${oldConstraint}`,
  });
  // Behaviour, on a fresh user so no earlier seed interferes.
  // The second live insert uses a distinct designation (L-3,
  // 2026-12-09): with the same designation, a wrong-column index on
  // (designation) would refuse it by designation collision and the
  // behavioural check would pass for the wrong reason.
  await pg.exec(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     values ('u-0029', 'Live Row', 'live-row-0029@e2e-test.example', false, now(), now());
     insert into fac_faculty_profiles (id, user_id, designation, department, approval_status, created_at, updated_at)
     values ('ff-0029-a', 'u-0029', 'Lecturer', 'CSE', 'PENDING', now(), now())`,
  );
  let secondLiveRejected = false;
  try {
    await pg.exec(
      `insert into fac_faculty_profiles (id, user_id, designation, department, approval_status, created_at, updated_at)
       values ('ff-0029-b', 'u-0029', 'Assistant Professor', 'CSE', 'APPROVED', now(), now())`,
    );
  } catch {
    secondLiveRejected = true;
  }
  results.push({
    name: "0029 second live row for one user is refused (PENDING then APPROVED)",
    status: secondLiveRejected ? "ok" : "fail",
    detail: secondLiveRejected ? "rejected" : "second live row was admitted",
  });
  let rejectedOk = false;
  try {
    await pg.exec(
      `insert into fac_faculty_profiles (id, user_id, designation, department, approval_status, created_at, updated_at)
       values ('ff-0029-c', 'u-0029', 'Lecturer', 'CSE', 'REJECTED', now(), now()),
              ('ff-0029-d', 'u-0029', 'Lecturer', 'CSE', 'REJECTED', now(), now())`,
    );
    rejectedOk = true;
  } catch {
    rejectedOk = false;
  }
  results.push({
    name: "0029 second REJECTED row for one user is allowed (history preserved)",
    status: rejectedOk ? "ok" : "fail",
    detail: rejectedOk ? "both REJECTED rows admitted" : "a REJECTED row was refused",
  });
  return results;
}

/**
 * 0030 checks (P-12a W3). Runs ONLY when a 0030 file exists. Asserts:
 * (i) a unique index on `academic_sessions` with predicate
 * `status = 'active'` exists — the index NAME is P-1's choice, so
 * the check asserts the predicate, not the name; (ii) activating a
 * second session is refused while an inactive session is allowed.
 */
export async function assertSessionUniqueness0030(pg) {
  const results = [];
  const indexes = (
    await pg.query(
      `select pg_get_indexdef(i.indexrelid) as def
         from pg_index i join pg_class t on t.oid = i.indrelid
        where t.relname = 'academic_sessions'`,
    )
  ).rows.map((r) => normalizeIndexDef(r.def));
  const activeIndex = indexes.find(
    (d) => d.includes("UNIQUE") && indexPredicate(d) === "status = 'active'",
  );
  results.push({
    name: "0030 unique index admitting at most one active academic session exists",
    status: activeIndex ? "ok" : "fail",
    detail: activeIndex ?? "no UNIQUE index with predicate status = 'active' on academic_sessions",
  });
  await pg.exec(
    `insert into academic_sessions (id, name, term, year, status)
     values ('s-0030-a', 'Spring 2027', 'Spring', 2027, 'active')`,
  );
  let secondActiveRejected = false;
  try {
    await pg.exec(
      `insert into academic_sessions (id, name, term, year, status)
       values ('s-0030-b', 'Autumn 2027', 'Autumn', 2027, 'active')`,
    );
  } catch {
    secondActiveRejected = true;
  }
  results.push({
    name: "0030 activating a second session is refused",
    status: secondActiveRejected ? "ok" : "fail",
    detail: secondActiveRejected ? "rejected" : "second active session was admitted",
  });
  let inactiveOk = false;
  try {
    await pg.exec(
      `insert into academic_sessions (id, name, term, year, status)
       values ('s-0030-c', 'Summer 2027', 'Summer', 2027, 'upcoming')`,
    );
    inactiveOk = true;
  } catch {
    inactiveOk = false;
  }
  results.push({
    name: "0030 an inactive session is still allowed",
    status: inactiveOk ? "ok" : "fail",
    detail: inactiveOk ? "upcoming session admitted" : "inactive session was refused",
  });
  return results;
}

/**
 * H-1 offering-link index check (P-12a W4). CONDITIONAL definition
 * assertion — it must never fail merely because the fold has not
 * landed yet (that would turn the validator red until P-12b):
 * - `uq_fac_section_courses_offering` absent → SKIP (fold not applied).
 * - Present → it MUST be the partial unique form
 *   `on fac_section_courses (course_offering_id) where
 *   course_offering_id is not null`, and the old plain index
 *   `idx_fac_section_courses_offering` must be gone (the audit's H-1
 *   remediation: do not keep both indexes).
 * The existence + behavioural assertions (second link refused, NULL
 * links allowed) land in P-12b together with the fold. Returns
 * results of the form { name, status: "ok" | "fail" | "skip", detail }.
 */
export async function assertOfferingLinkIndexH1(pg) {
  const def = await indexDefOf(pg, "uq_fac_section_courses_offering");
  if (def === null) {
    return [
      {
        name: "H-1 offering-link partial unique index (check 15)",
        status: "skip",
        detail: "uq_fac_section_courses_offering not present — 0022 fold not yet applied (P-12b)",
      },
    ];
  }
  const results = [];
  const norm = normalizeIndexDef(def);
  results.push({
    name: "H-1 offering-link index is the partial unique form (course_offering_id IS NOT NULL)",
    status:
      norm.includes("UNIQUE") &&
      norm.includes("(course_offering_id)") &&
      indexPredicate(def) === "course_offering_id IS NOT NULL"
        ? "ok"
        : "fail",
    detail: def,
  });
  const oldIndex = await indexDefOf(pg, "idx_fac_section_courses_offering");
  results.push({
    name: "H-1 old plain index idx_fac_section_courses_offering is gone (do not keep both)",
    status: oldIndex === null ? "ok" : "fail",
    detail: oldIndex ?? "absent",
  });
  // Any OTHER index on fac_section_courses covering course_offering_id
  // is a duplicate of the folded index, even if the old index was
  // renamed instead of dropped (L-2, 2026-12-09): the check above is
  // name-based and a rename evades it. Unrelated indexes (other
  // columns) must not trip this — the folded index itself is excluded
  // by name, and the column list is matched exactly per column.
  const covering = (
    await pg.query(
      `select c.relname as name, pg_get_indexdef(c.oid) as def
         from pg_index i
         join pg_class t on t.oid = i.indrelid
         join pg_class c on c.oid = i.indexrelid
        where t.relname = 'fac_section_courses'`,
    )
  ).rows;
  const duplicates = covering.filter((row) => {
    if (row.name === "uq_fac_section_courses_offering") return false;
    const cols = normalizeIndexDef(row.def).match(/USING \w+ \(([^)]*)\)/);
    if (!cols) return false;
    return cols[1]
      .split(",")
      .map((s) => s.trim())
      .includes("course_offering_id");
  });
  results.push({
    name: "H-1 no other index on fac_section_courses covers course_offering_id (renamed duplicates rejected)",
    status: duplicates.length === 0 ? "ok" : "fail",
    detail: duplicates.length === 0 ? "none" : duplicates.map((d) => d.name).join(", "),
  });
  return results;
}

// --- P-12a W5(4) scratch-database safety (pure; the runner is below) ---

// The production Supabase project ref and pooler host. A scratch
// database URL must never contain either — this is the guard that keeps
// the transactionality negative test off production.
const PRODUCTION_PROJECT_REF = "bvpejiepcxbmapgjyoyu";
const PRODUCTION_POOLER_HOST = "pooler.supabase.com";

/**
 * Validate a candidate scratch-database URL for the W5(4) negative
 * test. Accepts only a loopback host or a database whose name contains
 * "scratch" or "test". Rejects the production project ref, any
 * Supabase pooler host, and malformed URLs. Returns { ok: true } or
 * { ok: false, reason } — it never throws, and it never defaults to
 * any database.
 */
export function validateScratchDatabaseUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: `not a valid URL: ${url}` };
  }
  const lower = url.toLowerCase();
  // Percent-decoded view (L-1, 2026-12-09): the URL parser does NOT
  // decode the hostname or userinfo (verified: an encoded pooler host
  // stays "%70ooler…" in `parsed.hostname`), so a percent-encoded
  // production ref or pooler host would evade the raw-string checks.
  // Check the decoded form too. Invalid encoding fails closed.
  let decoded;
  try {
    decoded = decodeURIComponent(lower);
  } catch {
    return { ok: false, reason: "URL has invalid percent-encoding — refused" };
  }
  if (lower.includes(PRODUCTION_PROJECT_REF) || decoded.includes(PRODUCTION_PROJECT_REF)) {
    return { ok: false, reason: "URL contains the production Supabase project ref — refused" };
  }
  if (lower.includes(PRODUCTION_POOLER_HOST) || decoded.includes(PRODUCTION_POOLER_HOST)) {
    return { ok: false, reason: "URL uses a Supabase pooler host — refused" };
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    return { ok: false, reason: `unsupported protocol: ${parsed.protocol}` };
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, "").split("/")[0] ?? "");
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  const nameLooksScratch = /scratch|test/i.test(dbName);
  if (!isLoopback && !nameLooksScratch) {
    return {
      ok: false,
      reason: `database "${dbName}" on host "${host}" is neither loopback nor named scratch/test — refused`,
    };
  }
  return { ok: true };
}

/**
 * Decide what the W5(4) negative test does for a given environment
 * (pass `process.env` in the validator; tests pass synthetic envs).
 * - No SCRATCH_DATABASE_URL: skip locally, FAIL in CI (any truthy CI
 *   value) — a missing scratch configuration must never silently
 *   skip in CI.
 * - URL set but unsafe: FAIL always.
 * - URL set and safe: run.
 */
export function decideTransactionalityTest(env) {
  const scratchUrl = env.SCRATCH_DATABASE_URL;
  if (!scratchUrl) {
    // CI is any non-empty value except "false"/"0" (trimmed,
    // case-insensitive): CI=true, CI=1, CI=yes, CI=True all count
    // (M-2, 2026-12-09 — recognising only exactly "true" let other
    // truthy spellings silently skip). A missing scratch database
    // must never silently skip in CI.
    const ciRaw = env.CI;
    const ciEnabled =
      typeof ciRaw === "string" &&
      ciRaw.trim() !== "" &&
      !["false", "0"].includes(ciRaw.trim().toLowerCase());
    if (ciEnabled) {
      return {
        mode: "fail",
        reason:
          "CI is set but SCRATCH_DATABASE_URL is not set — the transactionality negative test cannot run and must not silently skip in CI",
      };
    }
    return {
      mode: "skip",
      reason: "SCRATCH_DATABASE_URL is not set — no scratch Postgres available locally",
    };
  }
  const validation = validateScratchDatabaseUrl(scratchUrl);
  if (!validation.ok) {
    return { mode: "fail", reason: `SCRATCH_DATABASE_URL is unsafe: ${validation.reason}` };
  }
  return { mode: "run", reason: "SCRATCH_DATABASE_URL is set to a validated scratch database" };
}

/**
 * Build the temp layout the W5(4) negative test runs the real
 * `migrate.mjs` from. It MUST mirror the repo layout — `scripts/` and
 * `migrations/` side by side — because `migrate.mjs` resolves its
 * migrations dir as `join(dirname(import.meta.url), "..", "migrations")`.
 * A flat layout (copies at the temp root) resolves to the temp dir's
 * PARENT (`/tmp/migrations`), so the broken file is never seen and the
 * test fails vacuously (found 2026-12-09 during review: the flat layout
 * printed "[migrate] no migrations/ directory — nothing to do" and
 * exited 0). Returns { tmp, migratePath, migrationsDir }. On a build
 * failure the partial temp dir is removed before rethrowing.
 */
export async function createTransactionalityLayout() {
  const tmp = await mkdtemp(join(tmpdir(), "uniconnect-migrate-neg-"));
  try {
    const scriptsDir = join(tmp, "scripts");
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(
      join(scriptsDir, "migrate.mjs"),
      await readFile(join(repoRoot, "scripts", "migrate.mjs"), "utf8"),
    );
    await writeFile(
      join(scriptsDir, "migration-plan.mjs"),
      await readFile(join(repoRoot, "scripts", "migration-plan.mjs"), "utf8"),
    );
    await symlink(join(repoRoot, "node_modules"), join(tmp, "node_modules"), "dir");
    const migrationsDir = join(tmp, "migrations");
    await mkdir(migrationsDir, { recursive: true });
    await writeFile(
      join(migrationsDir, "0001_ok.sql"),
      `create table if not exists tx_probe_ok (id integer primary key);\ninsert into tx_probe_ok values (1);\n`,
    );
    await writeFile(
      join(migrationsDir, "0002_broken.sql"),
      `-- Deliberately broken: DDL first, then a reference to a table\n-- that does not exist. migrate.mjs must roll the whole file back.\ncreate table tx_probe_broken (id integer primary key);\ninsert into tx_probe_broken values (1);\nselect * from tx_probe_missing_table_xyz;\n`,
    );
    return { tmp, migratePath: join(scriptsDir, "migrate.mjs"), migrationsDir };
  } catch (err) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

/**
 * W5(4) negative transactionality test. Applies a deliberately broken
 * migration file via the REAL `migrate.mjs` code path against a
 * validated scratch Postgres and asserts the file fully rolled back
 * with no `_migrations` row. Called only when
 * `decideTransactionalityTest` returned mode "run"; it re-validates
 * the URL itself (defense in depth) and refuses unsafe URLs without
 * spawning anything. There is deliberately NO PGlite fallback:
 * `migrate.mjs` is `pg`-based and PGlite cannot serve the `pg` wire
 * protocol, so a simulation would not exercise the real path.
 *
 * How it runs the real path: `migrate.mjs` resolves its migrations
 * dir relative to its own location, so the test builds a temp layout
 * mirroring the repo — `scripts/` and `migrations/` side by side (see
 * `createTransactionalityLayout`; a flat layout resolves to the temp
 * dir's parent and the broken file is never seen) — COPIES of the
 * current `migrate.mjs` + `migration-plan.mjs` (copied at test time, so
 * it always tests current code), a temp `migrations/` with one good
 * file and one broken file, and a `node_modules` symlink so the temp
 * copy resolves `pg`. The temp dir is removed afterwards; the scratch
 * DB probe artefacts (two tables, two `_migrations` rows) are dropped
 * best-effort. Returns results of the form
 * { name, status: "ok" | "fail", detail }.
 */
export async function runTransactionalityNegativeTest(scratchUrl) {
  const results = [];
  const fail = (name, detail) =>
    results.push({ name, status: "fail", detail: detail ?? "" });
  const ok = (name, detail = "") => results.push({ name, status: "ok", detail });
  // Defense in depth: never run against an unvalidated URL.
  const validation = validateScratchDatabaseUrl(scratchUrl ?? "");
  if (!validation.ok) {
    fail(
      "transactionality negative test refused unsafe SCRATCH_DATABASE_URL",
      validation.reason,
    );
    return results;
  }
  // Mirror migrate.mjs's connection handling (strip sslmode; TLS for
  // non-loopback hosts with the pooler-compatible setting).
  const connectScratch = () => {
    const dbUrl = new URL(scratchUrl);
    const isLoopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(dbUrl.hostname);
    dbUrl.searchParams.delete("sslmode");
    return new pg.Pool({
      connectionString: dbUrl.toString(),
      max: 1,
      ...(isLoopback ? {} : { ssl: { rejectUnauthorized: false } }),
    });
  };
  const layout = await createTransactionalityLayout();
  const tmp = layout.tmp;
  let pool = null;
  try {
    // Run the REAL migrate.mjs. It must exit non-zero (the broken file).
    let childOut = "";
    let childFailed = false;
    try {
      const { stdout, stderr } = await execFileAsync("node", [layout.migratePath], {
        env: { ...process.env, DATABASE_URL: scratchUrl },
        timeout: 60000,
      });
      childOut = `${stdout}\n${stderr}`;
    } catch (err) {
      childFailed = true;
      childOut = `${err.stdout ?? ""}\n${err.stderr ?? ""}\n${err.message ?? ""}`;
    }
    if (!childFailed) {
      fail(
        "transactionality negative test: migrate.mjs must fail on the broken file",
        `migrate.mjs exited 0; output: ${childOut.slice(0, 500)}`,
      );
      return results;
    }
    ok(
      "transactionality negative test: migrate.mjs fails on the broken file",
      "non-zero exit as expected",
    );
    pool = connectScratch();
    const applied = (await pool.query(`select name from _migrations order by name`)).rows.map(
      (r) => r.name,
    );
    if (applied.includes("0001_ok.sql") && !applied.includes("0002_broken.sql")) {
      ok(
        "transactionality negative test: good file recorded, broken file has no _migrations row",
        applied.join(", "),
      );
    } else {
      fail(
        "transactionality negative test: _migrations must contain only 0001_ok.sql",
        applied.join(", "),
      );
    }
    const tables = (
      await pool.query(
        `select table_name from information_schema.tables
          where table_schema = 'public' and table_name in ('tx_probe_ok', 'tx_probe_broken')`,
      )
    ).rows.map((r) => r.table_name);
    if (tables.includes("tx_probe_ok") && !tables.includes("tx_probe_broken")) {
      ok(
        "transactionality negative test: broken file fully rolled back (tx_probe_broken absent, tx_probe_ok present)",
        tables.join(", "),
      );
    } else {
      fail(
        "transactionality negative test: tx_probe_broken must not exist after rollback",
        tables.join(", "),
      );
    }
  } catch (err) {
    fail("transactionality negative test: unexpected error", err?.message || String(err));
  } finally {
    if (pool) {
      try {
        await pool.end();
      } catch {
        // Ignore — the scratch DB is throwaway.
      }
    }
    // Best-effort cleanup of the scratch DB probe artefacts (on a
    // separate connection, so a failed probe cannot block it) and the
    // temp dir. Errors are swallowed: cleanup must never turn a
    // passing test into a failure.
    try {
      const cleanup = connectScratch();
      try {
        await cleanup.query(`drop table if exists tx_probe_ok, tx_probe_broken`);
        await cleanup.query(
          `delete from _migrations where name in ('0001_ok.sql', '0002_broken.sql')`,
        );
      } finally {
        await cleanup.end();
      }
    } catch {
      // Scratch cleanup is best-effort.
    }
    await rm(tmp, { recursive: true, force: true });
  }
  return results;
}

async function main() {
  const entries = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  check(
    "core migrations present (0001_auth, 0002_registration)",
    entries.includes("0001_auth.sql") && entries.includes("0002_registration.sql"),
    entries.join(", "),
  );
  // Migration numbers must be unique: applied files are keyed by basename
  // in _migrations, so a duplicate number is a real failure, not a warning.
  // (Resolved 2026-11-27: the status-token migration was renumbered from
  // 0003 to 0004 before any live database applied either file. Never rename
  // a migration casually after it has been applied anywhere.)
  const prefixes = entries.map((n) => n.split("_")[0]);
  const dupes = [...new Set(prefixes.filter((p, i) => prefixes.indexOf(p) !== i))];
  check("no duplicate migration numbers", dupes.length === 0, dupes.join(", "));

  // P-12a W1 — numbering sequence (check 13). The duplicate-prefix and
  // 0023/0024-absent checks are preserved; this adds contiguity and
  // reserved-number ordering, which the validator did not enforce
  // before (a missing 0029 with 0030 present used to pass silently).
  const sequenceFailures = numberingSequenceFailures(entries);
  if (sequenceFailures.length === 0) {
    check(
      "migration numbering sequence is contiguous (known gaps 0006–0011, 0023–0024 only; reserved numbers in order)",
      true,
    );
    // Excused gaps stay visible as governance info, never as failures.
    for (const note of numberingGovernanceNotes(entries)) {
      console.log(`info ${note}`);
    }
  } else {
    for (const failure of sequenceFailures) check(`numbering sequence: ${failure}`, false);
  }

  const authTop = await readFile(join(migrationsDir, "0001_auth.sql"), "utf8");
  const authNested = await readFile(join(migrationsDir, "auth", "0001_auth.sql"), "utf8");
  check("migrations/auth/0001_auth.sql is byte-identical to migrations/0001_auth.sql", authTop === authNested);

  const pg = new PGlite();
  await pg.waitReady;
  try {
    // Apply in order, twice (idempotency).
    for (let pass = 1; pass <= 2; pass += 1) {
      for (const name of entries) {
        const sql = await readFile(join(migrationsDir, name), "utf8");
        await pg.exec(sql);
      }
      check(`pass ${pass}: all migrations apply cleanly`, true);
    }

    const tables = (
      await pg.query(
        `select table_name from information_schema.tables
          where table_schema = 'public' order by table_name`,
      )
    ).rows.map((r) => r.table_name);
    for (const expected of [
      "user",
      "session",
      "account",
      "verification",
      "student_profiles",
      "verification_requests",
      "id_documents",
      "otp_codes",
      "admin_reviews",
      "admin_roles",
      "audit_logs",
      "email_outbox",
      "verification_status_tokens",
      "activation_tokens",
      "activation_sessions",
      // Phase 2 (0014–0017).
      "departments",
      "programs",
      "batches",
      "sections",
      "academic_sessions",
      "semesters",
      "courses",
      "course_offerings",
      "enrollments",
      "academic_policies",
      "faculty_profiles",
      "faculty_assignments",
      "fac_faculty_profiles",
      "fac_approval_history",
      "fac_section_courses",
      "fac_section_schedules",
      "fac_google_connections",
      "fac_oauth_states",
      "fac_classroom_mappings",
      "fac_coursework_items",
      "fac_student_submissions",
      "fac_sync_runs",
      "fac_attendance_sessions",
      "fac_attendance_records",
      "fac_submission_marks",
      "fac_marks_sheets",
      "fac_marks_sheet_entries",
      "fac_marks_submission_history",
      "fac_audit_logs",
      "routine_uploads",
      "routine_entries",
      "routine_versions",
      "result_uploads",
      "result_records",
      "result_publications",
      "result_corrections",
      "result_replacements",
      "cgpa_records",
      // Notification Gap Fix (0018).
      "notifications",
      // Faculty deletion requests (0028, Phase 2g).
      "faculty_deletion_requests",
    ]) {
      check(`table exists: ${expected}`, tables.includes(expected));
    }

    // Seed the FK parents, then exercise the constraints.
    await pg.exec(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       values ('u-1', 'A', 'a@example.com', false, now(), now()),
              ('u-2', 'B', 'b@example.com', false, now(), now())`,
    );
    await pg.exec(
      `insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
       values ('u-1', 'A', '01700000000', 'a@example.com', 'mu-123', 'pending_review')`,
    );
    let rejected = false;
    try {
      await pg.exec(
        `insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
         values ('u-2', 'B', '01700000001', 'b@example.com', ' MU-123 ', 'pending_review')`,
      );
    } catch {
      rejected = true;
    }
    check("case/whitespace-insensitive student-ID uniqueness ('mu-123' vs ' MU-123 ')", rejected);

    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-1', 'u-1', 'pending_review')`,
    );
    let secondOpenRejected = false;
    try {
      await pg.exec(
        `insert into verification_requests (id, user_id, status) values ('r-2', 'u-1', 'pending_review')`,
      );
    } catch {
      secondOpenRejected = true;
    }
    check("one open request per user (second pending_review rejected)", secondOpenRejected);

    await pg.exec(`update verification_requests set status = 'rejected' where id = 'r-1'`);
    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-2', 'u-1', 'pending_review')`,
    );
    check("new request allowed after previous is rejected (resubmission path)", true);

    await pg.exec(
      `insert into id_documents (id, user_id, verification_request_id, side, storage_key, content_type, byte_size, sha256_hex)
       values ('d-1', 'u-1', 'r-2', 'front', 'k-front', 'image/jpeg', 10, '${"a".repeat(64)}')`,
    );
    let secondFrontRejected = false;
    try {
      await pg.exec(
        `insert into id_documents (id, user_id, verification_request_id, side, storage_key, content_type, byte_size, sha256_hex)
         values ('d-2', 'u-1', 'r-2', 'front', 'k-front-2', 'image/jpeg', 10, '${"b".repeat(64)}')`,
      );
    } catch {
      secondFrontRejected = true;
    }
    check("one front document per request (second front rejected)", secondFrontRejected);

    // 0013_activation: new lifecycle states, activation OTP purpose,
    // activation token/session tables + one-live-per-request guards, and
    // the approval-email outcome columns. (Owner brief 2026-11-29.)
    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-3', 'u-2', 'pending_email_verification')`,
    );
    check("verification_requests accepts 'pending_email_verification'", true);
    await pg.exec(`update verification_requests set status = 'active' where id = 'r-3'`);
    check("verification_requests accepts 'active'", true);
    let badStatusRejected = false;
    try {
      await pg.exec(
        `insert into verification_requests (id, user_id, status) values ('r-4', 'u-2', 'bogus')`,
      );
    } catch {
      badStatusRejected = true;
    }
    check("verification_requests still rejects an unknown status", badStatusRejected);
    await pg.exec(
      `insert into otp_codes (id, user_id, identifier, channel, purpose, code_hash, code_salt, expires_at)
       values ('o-1', 'u-1', 'a@example.com', 'email', 'activation', 'aa', 'bb', now() + interval '10 minutes')`,
    );
    check("otp_codes accepts purpose 'activation'", true);
    const emailCols = (
      await pg.query(
        `select column_name from information_schema.columns
          where table_name = 'verification_requests'
            and column_name in ('activation_email_status', 'activation_email_error', 'activation_email_sent_at')`,
      )
    ).rows.map((r) => r.column_name);
    check(
      "verification_requests has activation_email_* columns",
      emailCols.length === 3,
      emailCols.join(", "),
    );
    // One live activation token per request: a second live token is
    // rejected; consuming the first allows a fresh one (the resend path).
    await pg.exec(
      `insert into activation_tokens (token_hash, verification_request_id, user_id, expires_at)
       values ('tok-1', 'r-2', 'u-1', now() + interval '7 days')`,
    );
    let secondLiveTokenRejected = false;
    try {
      await pg.exec(
        `insert into activation_tokens (token_hash, verification_request_id, user_id, expires_at)
         values ('tok-2', 'r-2', 'u-1', now() + interval '7 days')`,
      );
    } catch {
      secondLiveTokenRejected = true;
    }
    check("one live activation token per request (second live rejected)", secondLiveTokenRejected);
    await pg.exec(`update activation_tokens set consumed_at = now() where token_hash = 'tok-1'`);
    await pg.exec(
      `insert into activation_tokens (token_hash, verification_request_id, user_id, expires_at)
       values ('tok-2', 'r-2', 'u-1', now() + interval '7 days')`,
    );
    check("fresh activation token allowed after the old one is consumed", true);
    // One live activation session per request (same guard).
    await pg.exec(
      `insert into activation_sessions (session_token_hash, verification_request_id, user_id, activation_token_hash, expires_at)
       values ('ses-1', 'r-2', 'u-1', 'tok-2', now() + interval '60 minutes')`,
    );
    let secondLiveSessionRejected = false;
    try {
      await pg.exec(
        `insert into activation_sessions (session_token_hash, verification_request_id, user_id, activation_token_hash, expires_at)
         values ('ses-2', 'r-2', 'u-1', 'tok-2', now() + interval '60 minutes')`,
      );
    } catch {
      secondLiveSessionRejected = true;
    }
    check("one live activation session per request (second live rejected)", secondLiveSessionRejected);
    // The one-open-request rule now covers 'approved' too: u-1's r-2 is
    // pending_review, so a second request in 'approved' must be rejected.
    let secondApprovedRejected = false;
    try {
      await pg.exec(
        `insert into verification_requests (id, user_id, status) values ('r-5', 'u-1', 'approved')`,
      );
    } catch {
      secondApprovedRejected = true;
    }
    check("one open request per user covers 'approved'", secondApprovedRejected);

    // --- Phase 2 (0014–0017) constraint checks (folded in 2026-11-30) ---
    await pg.exec(
      `insert into departments(id,name,code) values('d1','CSE','CSE');
       insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
       insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
       insert into sections(id,batch_id,name) values('s60a','b60','A');
       insert into academic_sessions(id,name,term,year) values('as1','Autumn 2026','Autumn',2026);
       insert into courses(id,code,title,short_form) values('c1','CSE-134','DS Lab','DSP');
       insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
         values('o1','c1','as1','b60','s60a')`,
    );
    let offeringDupRejected = false;
    try {
      await pg.exec(
        `insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
           values('o2','c1','as1','b60','s60a')`,
      );
    } catch {
      offeringDupRejected = true;
    }
    check("course_offerings unique (course, session, batch, section) rejects a duplicate", offeringDupRejected);

    // faculty_profiles FK to "user" is enforced (u-1/u-2 exist from the
    // core seeds above; 'u-nope' does not).
    let facultyFkRejected = false;
    try {
      await pg.exec(`insert into faculty_profiles(id,user_id,designation) values('f1','u-nope','Lecturer')`);
    } catch {
      facultyFkRejected = true;
    }
    check('faculty_profiles FK to "user" is enforced', facultyFkRejected);

    // faculty_assignments maxima are NOT NULL with no defaults (A1):
    // an assignment row without them is rejected.
    await pg.exec(
      `insert into faculty_profiles(id,user_id,designation) values('f2','u-1','Lecturer')`,
    );
    let maximaRejected = false;
    try {
      await pg.exec(
        `insert into faculty_assignments(id,faculty_profile_id,course_offering_id)
           values('fa1','f2','o1')`,
      );
    } catch (e) {
      maximaRejected = /null value/i.test(String((e && e.message) || e));
    }
    check("faculty_assignments maxima are required (no defaults)", maximaRejected);

    // result_records unique (student, course, semester, session,
    // attempt type, attempt_no) — with NULLS NOT DISTINCT semantics:
    // semester_id and academic_session_id are NULL here, and the
    // duplicate must STILL collide (the constraint form is
    // `unique nulls not distinct (...)` after the column list — the
    // only form PostgreSQL 18.7 / PGLite accepts; do not rewrite it).
    // 0039 added the attempt type (`status`) to the key; the
    // duplicate test below still collides because both rows default
    // to 'regular'.
    await pg.exec(
      `insert into result_uploads(id,uploaded_by,original_filename,storage_key)
         values('ru1','u-1','result.pdf','k1');
       insert into result_records(id,result_upload_id,student_user_id,course_id,student_id_raw,attempt_no)
         values('rr1','ru1','u-1','c1','222-115-068',1)`,
    );
    let recordDupRejected = false;
    try {
      await pg.exec(
        `insert into result_records(id,result_upload_id,student_user_id,course_id,student_id_raw,attempt_no)
           values('rr2','ru1','u-1','c1','222-115-068',1)`,
      );
    } catch {
      recordDupRejected = true;
    }
    check("result_records unique (student, course, semester, session, attempt) rejects a duplicate with NULL semester/session", recordDupRejected);
    // ...but a retake (attempt_no 2) is allowed.
    let retakeOk = false;
    try {
      await pg.exec(
        `insert into result_records(id,result_upload_id,student_user_id,course_id,student_id_raw,attempt_no)
           values('rr3','ru1','u-1','c1','222-115-068',2)`,
      );
      retakeOk = true;
    } catch {
      retakeOk = false;
    }
    check("result_records allows a retake as a new attempt (attempt_no 2)", retakeOk);

    // --- D1–D8 (0038–0041, Owner Decision Resolution 2026-12-11) ---
    // 0039: the identity key now includes attempt type (`status`):
    // the same (student, course, semester, session, attempt_no) with
    // a different status is a different identity and is allowed,
    // while the same identity with the same status still collides.
    let retakeTypeOk = false;
    try {
      await pg.exec(
        `insert into result_records(id,result_upload_id,student_user_id,course_id,student_id_raw,attempt_no,status)
           values('rr4','ru1','u-1','c1','222-115-068',1,'retake')`,
      );
      retakeTypeOk = true;
    } catch {
      retakeTypeOk = false;
    }
    check("result_records allows the same attempt number under a different attempt type (retake attempt 1)", retakeTypeOk);
    let sameTypeRejected = false;
    try {
      await pg.exec(
        `insert into result_records(id,result_upload_id,student_user_id,course_id,student_id_raw,attempt_no,status)
           values('rr5','ru1','u-1','c1','222-115-068',1,'regular')`,
      );
    } catch {
      sameTypeRejected = true;
    }
    check("result_records still rejects the same identity under the same attempt type", sameTypeRejected);

    // 0038: 'draft' is admitted in the academic_sessions status
    // CHECK; an unknown status is still rejected.
    let draftOk = false;
    try {
      await pg.exec(
        `insert into academic_sessions(id,name,term,year,status)
           values('as-draft','Autumn 2027','Autumn',2027,'draft')`,
      );
      draftOk = true;
    } catch {
      draftOk = false;
    }
    check("academic_sessions admits status 'draft' (0038)", draftOk);
    let badSessionStatusRejected = false;
    try {
      await pg.exec(
        `insert into academic_sessions(id,name,term,year,status)
           values('as-bad','Autumn 2028','Autumn',2028,'bogus')`,
      );
    } catch {
      badSessionStatusRejected = true;
    }
    check("academic_sessions still rejects an unknown status", badSessionStatusRejected);

    // 0040: the dash/space-insensitive student-ID index rejects
    // '232-115-310' after '232115310' (the old case-insensitive
    // index alone would admit both).
    await pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values('u-n1','N1','n1@e2e-test.example',true),('u-n2','N2','n2@e2e-test.example',true);
       insert into student_profiles(user_id,full_name,phone,personal_email,student_id)
         values('u-n1','N One','01000000001','n1@e2e-test.example','232115310')`,
    );
    let dashedRejected = false;
    try {
      await pg.exec(
        `insert into student_profiles(user_id,full_name,phone,personal_email,student_id)
           values('u-n2','N Two','01000000002','n2@e2e-test.example','232-115-310')`,
      );
    } catch {
      dashedRejected = true;
    }
    check("student_profiles normalised student-ID index rejects a dashed variant of an existing ID (0040)", dashedRejected);

    // 0041: result_replacements — one PENDING request per published
    // record; a request cannot name its own record as its source.
    let replacementOk = false;
    try {
      await pg.exec(
        `insert into result_replacements(id,result_record_id,source_record_id,proposed_letter_grade,proposed_grade_point,requested_by)
           values('rpl-1','rr1','rr3','A','3.75','u-1')`,
      );
      replacementOk = true;
    } catch {
      replacementOk = false;
    }
    check("result_replacements accepts a pending request (0041)", replacementOk);
    let rplSecondPendingRejected = false;
    try {
      await pg.exec(
        `insert into result_replacements(id,result_record_id,source_record_id,proposed_letter_grade,requested_by)
           values('rpl-2','rr1','rr4','A','u-1')`,
      );
    } catch {
      rplSecondPendingRejected = true;
    }
    check("result_replacements rejects a second PENDING request for the same published record", rplSecondPendingRejected);
    let rplSelfSourceRejected = false;
    try {
      await pg.exec(
        `insert into result_replacements(id,result_record_id,source_record_id,proposed_letter_grade,requested_by)
           values('rpl-4','rr3','rr3','A','u-1')`,
      );
    } catch {
      rplSelfSourceRejected = true;
    }
    check("result_replacements rejects a request whose source is its own record", rplSelfSourceRejected);

    // 0042: two faculty profiles may share one short form (D8) —
    // the 0014 unique constraint on faculty_profiles.short_form is
    // gone, so both inserts succeed.
    let sharedShortFormOk = false;
    try {
      await pg.exec(
        `insert into "user"(id,name,email,"emailVerified") values('u-f1','F One','f1@e2e-test.example',true),('u-f2','F Two','f2@e2e-test.example',true);
         insert into faculty_profiles(id,user_id,short_form,approval_status)
           values('fp-d8a','u-f1','D8X','APPROVED'),('fp-d8b','u-f2','D8X','APPROVED')`,
      );
      sharedShortFormOk = true;
    } catch {
      sharedShortFormOk = false;
    }
    check("faculty_profiles admits two profiles sharing one short form (0042)", sharedShortFormOk);

    // --- Notification Gap Fix (0018) constraint checks ---
    // The (type, entity, user) unique index is the duplicate
    // backstop: a second notification for the same event + user is
    // rejected, so a retried publish/submit/approve cannot
    // double-notify. A different user for the same event is fine.
    await pg.exec(
      `insert into notifications(id, user_id, type, title, body, entity_type, entity_id)
         values('n-1','u-1','routine_published','T','B','routine_upload','ru-1')`,
    );
    let notifDupRejected = false;
    try {
      await pg.exec(
        `insert into notifications(id, user_id, type, title, body, entity_type, entity_id)
           values('n-2','u-1','routine_published','T','B','routine_upload','ru-1')`,
      );
    } catch {
      notifDupRejected = true;
    }
    check("notifications unique (type, entity, user) rejects a duplicate", notifDupRejected);
    await pg.exec(
      `insert into notifications(id, user_id, type, title, body, entity_type, entity_id)
         values('n-3','u-2','routine_published','T','B','routine_upload','ru-1')`,
    );
    check("notifications allows the same event for a different user", true);
    // The notifications FK to "user" is enforced.
    let notifFkRejected = false;
    try {
      await pg.exec(
        `insert into notifications(id, user_id, type, title, body, entity_type, entity_id)
           values('n-4','u-nope','routine_published','T','B','routine_upload','ru-1')`,
      );
    } catch {
      notifFkRejected = true;
    }
    check('notifications FK to "user" is enforced', notifFkRejected);
    // The widened outbox CHECKs accept the six new purposes (and the
    // old ones still work — the approval purpose is exercised by the
    // core checks above via the decision path, not re-tested here).
    await pg.exec(
      `insert into email_outbox(id, recipient, subject, purpose, template, template_data)
         values('eo-1','a@example.com','Routine published','routine_published','routine_published','{}'::jsonb),
               ('eo-2','a@example.com','Marks approved','marks_approved','marks_approved','{}'::jsonb)`,
    );
    check("email_outbox accepts the new notification purposes", true);
    let badPurposeRejected = false;
    try {
      await pg.exec(
        `insert into email_outbox(id, recipient, subject, purpose, template, template_data)
           values('eo-3','a@example.com','Bogus','bogus_purpose','bogus_purpose','{}'::jsonb)`,
      );
    } catch {
      badPurposeRejected = true;
    }
    check("email_outbox still rejects an unknown purpose", badPurposeRejected);
    // Marks sheets accept the APPROVED state and the APPROVED /
    // REOPENED history actions (migration 0018).
    await pg.exec(
      `insert into fac_faculty_profiles(id,user_id,designation,department,approval_status,created_at,updated_at)
         values('ff-1','u-1','Lecturer','CSE','APPROVED',now(),now());
       insert into fac_section_courses(id,faculty_profile_id,course_code,course_title,batch_ref,batch_label,section_ref,section_label,max_assignment_marks,max_project_marks,max_others_marks,max_attendance_marks,created_by,created_at,updated_at)
         values('sc-1','ff-1','CSE-421','AI','b60','60','s60a','A',10,15,5,10,'u-1',now(),now());
       insert into fac_marks_sheets(id,section_course_id,status,created_at,updated_at)
         values('ms-1','sc-1','APPROVED',now(),now())`,
    );
    check("fac_marks_sheets accepts status 'APPROVED'", true);
    await pg.exec(
      `insert into fac_marks_submission_history(id,marks_sheet_id,action,actor_user_id,created_at)
         values('mh-1','ms-1','APPROVED','u-1',now()),
               ('mh-2','ms-1','REOPENED','u-1',now())`,
    );
    check("fac_marks_submission_history accepts 'APPROVED' / 'REOPENED'", true);

    // --- Direct login on approval (0019) backfill checks ---
    // Seed an approved row AND a legacy pending_email_verification row,
    // both with a pending_review profile + unverified email (the state
    // an approval under the old workflow left behind), plus an
    // already-active account (must be untouched by a re-run).
    await pg.exec(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       values ('u-3', 'C', 'c@example.com', false, now(), now()),
              ('u-4', 'D', 'd@example.com', false, now(), now()),
              ('u-5', 'E', 'e@example.com', true, now(), now()),
              ('u-6', 'F', 'f@example.com', false, now(), now());
       insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
         values ('u-3', 'C', '01700000003', 'c@example.com', 'mu-103', 'pending_review'),
                ('u-4', 'D', '01700000004', 'd@example.com', 'mu-104', 'pending_review'),
                ('u-5', 'E', '01700000005', 'e@example.com', 'mu-105', 'active');
       update student_profiles set activated_at = '2026-11-30 05:20:56+00' where user_id = 'u-5';
       insert into verification_requests (id, user_id, status) values ('r-6', 'u-3', 'approved'),
              ('r-7', 'u-4', 'pending_email_verification'),
              ('r-8', 'u-5', 'approved')`,
    );
    // Re-apply 0019 itself (the file as shipped — this is the backfill
    // under test, not a copy of its statements).
    await pg.exec(await readFile(join(migrationsDir, "0019_direct_login_on_approval.sql"), "utf8"));
    const backfilled = (
      await pg.query(
        `select vr.id, vr.status as request_status,
                sp.status as profile_status, sp.activated_at,
                u."emailVerified" as email_verified
           from verification_requests vr
           join student_profiles sp on sp.user_id = vr.user_id
           join "user" u on u.id = vr.user_id
          where vr.id in ('r-6', 'r-7')
          order by vr.id`,
      )
    ).rows;
    check(
      "0019 normalises 'pending_email_verification' to 'approved'",
      backfilled.length === 2 &&
        backfilled.every((r) => r.request_status === "approved"),
      backfilled.map((r) => `${r.id}=${r.request_status}`).join(", "),
    );
    check(
      "0019 backfills approved students to profile 'active' + activated_at + emailVerified",
      backfilled.every(
        (r) =>
          r.profile_status === "active" &&
          r.activated_at !== null &&
          r.email_verified === true,
      ),
      backfilled.map((r) => `${r.id}: ${r.profile_status}/${r.email_verified}`).join(", "),
    );
    const untouched = (
      await pg.query(
        `select sp.status as profile_status, sp.activated_at
           from student_profiles sp where sp.user_id = 'u-5'`,
      )
    ).rows[0];
    // PGLite returns timestamptz as a Date — compare via ISO, not String().
    const untouchedActivatedAt =
      untouched?.activated_at instanceof Date
        ? untouched.activated_at.toISOString()
        : String(untouched?.activated_at ?? "");
    check(
      "0019 leaves an already-active account untouched (re-runnable)",
      untouched?.profile_status === "active" &&
        untouchedActivatedAt === "2026-11-30T05:20:56.000Z",
      untouchedActivatedAt,
    );
    // 0013 legacy artefacts are retained (no destructive drop).
    const legacyTables = (
      await pg.query(
        `select table_name from information_schema.tables
          where table_schema = 'public'
            and table_name in ('activation_tokens', 'activation_sessions')`,
      )
    ).rows.map((r) => r.table_name);
    check(
      "0013 activation_tokens / activation_sessions tables still exist (retained legacy)",
      legacyTables.length === 2,
      legacyTables.join(", "),
    );
    const legacyCols = (
      await pg.query(
        `select column_name from information_schema.columns
          where table_name = 'verification_requests'
            and column_name in ('activation_email_status', 'activation_email_error', 'activation_email_sent_at')`,
      )
    ).rows.map((r) => r.column_name);
    check(
      "0013 activation_email_* columns still exist (retained legacy)",
      legacyCols.length === 3,
      legacyCols.join(", "),
    );
    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-9', 'u-6', 'pending_email_verification')`,
    );
    check("verification_requests still accepts legacy 'pending_email_verification'", true);
    await pg.exec(
      `insert into otp_codes (id, user_id, identifier, channel, purpose, code_hash, code_salt, expires_at)
       values ('o-2', 'u-3', 'c@example.com', 'email', 'activation', 'cc', 'dd', now() + interval '10 minutes')`,
    );
    check("otp_codes still accepts purpose 'activation' (faculty flow)", true);

    // --- Re-registration + restored activation (0020) checks ---
    // Seed a rejected application (old request + rejected profile) and
    // a grandfathered approved account (0019 backfill: active +
    // emailVerified), then re-apply 0020 itself and prove it changes
    // NEITHER — no backfill re-run, no delete, no status flip.
    await pg.exec(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       values ('u-7', 'G', 'g@example.com', false, now(), now()),
              ('u-8', 'H', 'h@example.com', true, now(), now());
       insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
         values ('u-7', 'G', '01700000007', 'g@example.com', 'mu-107', 'rejected'),
                ('u-8', 'H', '01700000008', 'h@example.com', 'mu-108', 'active');
       update student_profiles set activated_at = '2026-11-30 06:44:21+00' where user_id = 'u-8';
       insert into verification_requests (id, user_id, status) values ('r-10', 'u-7', 'rejected'),
              ('r-11', 'u-8', 'approved')`,
    );
    await pg.exec(await readFile(join(migrationsDir, "0020_restore_student_activation.sql"), "utf8"));
    const after0020 = (
      await pg.query(
        `select vr.id, vr.status as request_status,
                sp.status as profile_status, sp.activated_at,
                u."emailVerified" as email_verified
           from verification_requests vr
           join student_profiles sp on sp.user_id = vr.user_id
           join "user" u on u.id = vr.user_id
          where vr.id in ('r-10', 'r-11')
          order by vr.id`,
      )
    ).rows;
    const rejectedRow = after0020.find((r) => r.id === "r-10");
    const approvedRow = after0020.find((r) => r.id === "r-11");
    check(
      "0020 leaves a rejected application untouched (no backfill, no delete)",
      after0020.length === 2 &&
        rejectedRow?.request_status === "rejected" &&
        rejectedRow?.profile_status === "rejected" &&
        rejectedRow?.email_verified === false,
      after0020.map((r) => `${r.id}=${r.request_status}/${r.profile_status}`).join(", "),
    );
    const approvedActivatedAt =
      approvedRow?.activated_at instanceof Date
        ? approvedRow.activated_at.toISOString()
        : String(approvedRow?.activated_at ?? "");
    check(
      "0020 leaves a grandfathered approved account untouched (0019 backfill NOT re-run)",
      approvedRow?.request_status === "approved" &&
        approvedRow?.profile_status === "active" &&
        approvedRow?.email_verified === true &&
        approvedActivatedAt === "2026-11-30T06:44:21.000Z",
      approvedActivatedAt,
    );
    // The re-registration-shaped writes the code performs are
    // admissible: the rejected profile returns to pending_review and a
    // NEW pending_review request opens while the old one stays rejected.
    await pg.exec(
      `update student_profiles set status = 'pending_review', rejection_reason = null where user_id = 'u-7';
       insert into verification_requests (id, user_id, status) values ('r-12', 'u-7', 'pending_review')`,
    );
    const rereg = (
      await pg.query(
        `select status from verification_requests where id in ('r-10', 'r-12') order by id`,
      )
    ).rows;
    check(
      "re-registration writes admissible: new pending_review request opens, old request stays rejected",
      rereg.length === 2 &&
        rereg.find((r) => r.status === "rejected") !== undefined &&
        rereg.find((r) => r.status === "pending_review") !== undefined,
      rereg.map((r) => r.status).join(", "),
    );
    // ...but the one-open-request index still guards the NEW request:
    // a second open request for the same user is rejected.
    let secondOpenAfterReregRejected = false;
    try {
      await pg.exec(
        `insert into verification_requests (id, user_id, status) values ('r-14', 'u-7', 'pending_review')`,
      );
    } catch {
      secondOpenAfterReregRejected = true;
    }
    check("one open request per user still guards a re-registered application", secondOpenAfterReregRejected);
    // The status CHECK re-asserted by 0020 still admits the restored
    // activation state (u-2's only request is 'active', which is not in
    // the one-open predicate, so this insert is admissible).
    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-13', 'u-2', 'pending_email_verification')`,
    );
    check("verification_requests still accepts 'pending_email_verification' after 0020", true);
    // The guards 0020 retains still hold: "user".email UNIQUE.
    let duplicateEmailRejected = false;
    try {
      await pg.exec(
        `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         values ('u-9', 'I', 'g@example.com', false, now(), now())`,
      );
    } catch {
      duplicateEmailRejected = true;
    }
    check('"user".email UNIQUE still enforced after 0020 (no second row for a re-registration)', duplicateEmailRejected);

    // --- OTP-gated re-registration (0021) checks ---
    // Re-apply 0021 (it already ran once in the full pass above) and
    // prove the new purpose + token table hold. No backfill, no delete:
    // the rejected application seeded above is untouched.
    await pg.exec(await readFile(join(migrationsDir, "0021_reregistration_otp.sql"), "utf8"));
    await pg.exec(
      `insert into otp_codes (id, user_id, identifier, channel, purpose, code_hash, code_salt, expires_at)
       values ('o-3', 'u-7', 'g@example.com', 'email', 'reregistration', 'ee', 'ff', now() + interval '10 minutes')`,
    );
    check("otp_codes accepts purpose 'reregistration' after 0021", true);
    const reregistrationTables = (
      await pg.query(
        `select table_name from information_schema.tables
          where table_schema = 'public' and table_name = 'reregistration_tokens'`,
      )
    ).rows;
    check("reregistration_tokens table exists after 0021", reregistrationTables.length === 1);
    // One live token per user: a second unconsumed token for the same
    // user is rejected; consuming the first admits a new one (the
    // issuer consumes old tokens before minting).
    await pg.exec(
      `insert into reregistration_tokens (token_hash, user_id, identifier, expires_at)
       values ('tok-1', 'u-7', 'g@example.com', now() + interval '30 minutes')`,
    );
    let secondLiveReregTokenRejected = false;
    try {
      await pg.exec(
        `insert into reregistration_tokens (token_hash, user_id, identifier, expires_at)
         values ('tok-2', 'u-7', 'g@example.com', now() + interval '30 minutes')`,
      );
    } catch {
      secondLiveReregTokenRejected = true;
    }
    check("one live re-registration token per user (second insert rejected)", secondLiveReregTokenRejected);
    await pg.exec(
      `update reregistration_tokens set consumed_at = now() where token_hash = 'tok-1';
       insert into reregistration_tokens (token_hash, user_id, identifier, expires_at)
       values ('tok-2', 'u-7', 'g@example.com', now() + interval '30 minutes')`,
    );
    check("consuming a token admits a fresh one for the same user", true);
    // 0021 changes no existing row: the rejected application is still
    // rejected, the grandfathered account still active.
    const after0021 = (
      await pg.query(
        `select vr.id, vr.status as request_status, sp.status as profile_status
           from verification_requests vr
           join student_profiles sp on sp.user_id = vr.user_id
          where vr.id in ('r-10', 'r-11') order by vr.id`,
      )
    ).rows;
    check(
      "0021 leaves existing applications untouched (no backfill, no delete)",
      after0021.length === 2 &&
        after0021.find((r) => r.id === "r-10")?.request_status === "rejected" &&
        after0021.find((r) => r.id === "r-11")?.request_status === "approved",
      after0021.map((r) => `${r.id}=${r.request_status}/${r.profile_status}`).join(", "),
    );
    // --- Faculty Portal Phase 2a (0022, 0025, 0026, 0027) checks ---
    check(
      "Phase 2a migrations present (0022, 0025, 0026, 0027)",
      ["0022_link_section_courses_to_offerings.sql", "0025_portal_read_indexes.sql",
       "0026_routine_entry_version_link.sql", "0027_application_academic_selection.sql"]
        .every((name) => entries.includes(name)),
      entries.filter((n) => n.startsWith("002")).join(", "),
    );
    check(
      "0023 / 0024 stay absent (dropped per A5/A15 — never reused)",
      !entries.some((n) => n.startsWith("0023") || n.startsWith("0024")),
      entries.filter((n) => n.startsWith("002")).join(", "),
    );
    const colOf = async (table, column) =>
      (
        await pg.query(
          `select data_type, is_nullable, column_default
             from information_schema.columns
            where table_name = $1 and column_name = $2`,
          [table, column],
        )
      ).rows[0];
    const sectionCourseOffering = await colOf("fac_section_courses", "course_offering_id");
    check("fac_section_courses.course_offering_id exists and is nullable (0022)", !!sectionCourseOffering && sectionCourseOffering.is_nullable === "YES");
    const versionCol = await colOf("routine_entries", "routine_version_id");
    check("routine_entries.routine_version_id exists and is nullable (0026)", !!versionCol && versionCol.is_nullable === "YES");
    const academicSel = await colOf("verification_requests", "academic_selection");
    check(
      "verification_requests.academic_selection is jsonb NOT NULL DEFAULT '{}' (0027)",
      !!academicSel &&
        academicSel.data_type === "jsonb" &&
        academicSel.is_nullable === "NO" &&
        String(academicSel.column_default).includes("{}"),
      JSON.stringify(academicSel),
    );
    const profileCacheCols = (
      await pg.query(
        `select column_name from information_schema.columns
          where table_name = 'student_profiles' and column_name in ('batch_id', 'section_id')`,
      )
    ).rows;
    check("student_profiles gains NO batch_id/section_id columns (A5, 0023 stays dropped)", profileCacheCols.length === 0);
    const idxNames = (
      await pg.query(`select indexname from pg_indexes where schemaname = 'public'`)
    ).rows.map((r) => r.indexname);
    check(
      "0022/0025/0026 portal indexes exist",
      ["idx_fac_section_courses_offering", "routine_entries_faculty_idx", "result_records_course_idx",
       "fac_marks_sheet_entries_student_idx", "routine_entries_version_idx"]
        .every((name) => idxNames.includes(name)),
      idxNames.filter((n) => n.includes("fac_") || n.includes("routine_entries") || n.includes("result_records")).join(", "),
    );
    check(
      "0025 does NOT duplicate idx_fac_att_records_student (it already exists from 0015)",
      idxNames.filter((n) => n === "idx_fac_att_records_student").length === 1,
      idxNames.filter((n) => n.includes("att_record")).join(", "),
    );
    // FKs: the link columns must reference the host tables.
    const fkOf = async (table, column) =>
      (
        await pg.query(
          `select ccu.table_name as ref_table, ccu.column_name as ref_column
             from information_schema.table_constraints tc
             join information_schema.key_column_usage kcu
               on kcu.constraint_name = tc.constraint_name
             join information_schema.constraint_column_usage ccu
               on ccu.constraint_name = tc.constraint_name
            where tc.constraint_type = 'FOREIGN KEY' and tc.table_name = $1 and kcu.column_name = $2`,
          [table, column],
        )
      ).rows[0];
    const scFk = await fkOf("fac_section_courses", "course_offering_id");
    check("fac_section_courses.course_offering_id -> course_offerings(id)", scFk?.ref_table === "course_offerings" && scFk?.ref_column === "id", JSON.stringify(scFk));
    const rvFk = await fkOf("routine_entries", "routine_version_id");
    check("routine_entries.routine_version_id -> routine_versions(id)", rvFk?.ref_table === "routine_versions" && rvFk?.ref_column === "id", JSON.stringify(rvFk));
    // M-25(2): FK delete rules — the checks above assert only the
    // referenced table/column. The delete rule must be NO ACTION for
    // every link FK: deleting a referenced row is refused, never a
    // cascade. (Reused by the 0028 faculty_profile_id check below.)
    const deleteRuleOf = async (table, column) =>
      (
        await pg.query(
          `select rc.delete_rule
             from information_schema.referential_constraints rc
             join information_schema.table_constraints tc
               on tc.constraint_name = rc.constraint_name
             join information_schema.key_column_usage kcu
               on kcu.constraint_name = tc.constraint_name
            where tc.table_name = $1 and kcu.column_name = $2`,
          [table, column],
        )
      ).rows[0]?.delete_rule;
    const scDeleteRule = await deleteRuleOf("fac_section_courses", "course_offering_id");
    check(
      "fac_section_courses.course_offering_id FK delete rule is NO ACTION (0022, M-25(2))",
      scDeleteRule === "NO ACTION",
      String(scDeleteRule),
    );
    const rvDeleteRule = await deleteRuleOf("routine_entries", "routine_version_id");
    check(
      "routine_entries.routine_version_id FK delete rule is NO ACTION (0026, M-25(2))",
      rvDeleteRule === "NO ACTION",
      String(rvDeleteRule),
    );
    // Refused-delete probe: deleting a course_offerings row that a
    // section course links to is refused (the 0022 FK, M-25(2)).
    // sc-1 was seeded by the 0018 marks-sheet check with a NULL link;
    // o1 by the Phase 2 seed. Nothing later depends on sc-1's link.
    await pg.exec(`update fac_section_courses set course_offering_id = 'o1' where id = 'sc-1'`);
    let offeringDeleteBlocked = false;
    try {
      await pg.exec(`delete from course_offerings where id = 'o1'`);
    } catch {
      offeringDeleteBlocked = true;
    }
    check("deleting a course_offerings row with a linked section course is refused (M-25(2))", offeringDeleteBlocked);
    // M-25(3): index DEFINITIONS, not just names — a wrong-column
    // index with the right name used to pass. Asserted via
    // pg_get_indexdef (columns only here; the 0028 predicate is
    // asserted in the 0028 section below).
    const portalIndexColumns = {
      idx_fac_section_courses_offering: "(course_offering_id)",
      routine_entries_faculty_idx: "(faculty_profile_id)",
      result_records_course_idx: "(course_id)",
      fac_marks_sheet_entries_student_idx: "(student_ref)",
      routine_entries_version_idx: "(routine_version_id)",
    };
    for (const [indexName, columns] of Object.entries(portalIndexColumns)) {
      const def = await indexDefOf(pg, indexName);
      check(
        `${indexName} definition covers ${columns} (M-25(3))`,
        def !== null && normalizeIndexDef(def).includes(columns),
        def ?? "index not found",
      );
    }
    // 0026 backfill rule, re-applying the file: an entry links only
    // when exactly one version row exists for its upload.
    await pg.exec(
      `insert into "user"(id, name, email, "emailVerified") values ('u-v','V','v@e2e-test.example', true);
       insert into academic_sessions(id, name, term, year, status) values ('as1','Autumn 2026','Autumn',2026,'active') on conflict (id) do nothing;
       insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status)
         values ('u-b1','u-v','a.pdf','k1','as1','published'),
                ('u-b2','u-v','b.pdf','k2','as1','published'),
                ('u-b0','u-v','c.pdf','k0','as1','published');
       insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, is_current)
         values ('vb-1','as1','u-b1',1,true),
                ('vb-2a','as1','u-b2',2,false),
                ('vb-2b','as1','u-b2',3,false);
       insert into routine_entries(id, routine_upload_id, day_of_week, start_time, end_time, match_status)
         values ('eb-1','u-b1',0,'09:00','10:30','matched'),
                ('eb-2','u-b2',0,'09:00','10:30','matched'),
                ('eb-0','u-b0',0,'09:00','10:30','matched')`,
    );
    await pg.exec(await readFile(join(migrationsDir, "0026_routine_entry_version_link.sql"), "utf8"));
    const backfilled0026 = (
      await pg.query(
        `select id, routine_version_id from routine_entries where id in ('eb-1','eb-2') order by id`,
      )
    ).rows;
    check(
      "0026 backfill: exactly-one-version links, multi-version stays NULL (no version invented)",
      backfilled0026.find((r) => r.id === "eb-1")?.routine_version_id === "vb-1" &&
        backfilled0026.find((r) => r.id === "eb-2")?.routine_version_id === null,
      backfilled0026.map((r) => `${r.id}=${r.routine_version_id}`).join(", "),
    );
    // M-25(1): the zero-version case — an entry on an upload with NO
    // version row stays NULL after re-applying 0026. Seeded 'matched'
    // to isolate the zero-version branch; the match_status filter is
    // L-12, a P-12b fold, not this check.
    const zeroVersion = (
      await pg.query(`select routine_version_id from routine_entries where id = 'eb-0'`)
    ).rows[0]?.routine_version_id;
    check(
      "0026 backfill: zero-version upload entry stays NULL (M-25(1))",
      zeroVersion === null,
      `eb-0=${zeroVersion}`,
    );
    // Pre-existing applications keep the empty selection (no backfill).
    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-20', 'u-v', 'pending_review')`,
    );
    const legacySel = (
      await pg.query(`select academic_selection from verification_requests where id = 'r-20'`)
    ).rows[0]?.academic_selection;
    check(
      "pre-existing applications keep academic_selection '{}' (no backfill, 0027)",
      JSON.stringify(legacySel) === "{}",
      JSON.stringify(legacySel),
    );
    // --- Faculty deletion requests (0028, Phase 2g) checks ---
    check(
      "Phase 2g migration present (0028_faculty_deletion_requests.sql)",
      entries.includes("0028_faculty_deletion_requests.sql"),
      entries.filter((n) => n.startsWith("0028")).join(", "),
    );
    // u-1 already has faculty profile 'ff-1' (seeded by the 0018
    // marks-sheet check above); the deletion request points at it.
    await pg.exec(
      `insert into faculty_deletion_requests (id, user_id, faculty_profile_id, status, reason)
       values ('dr-1', 'u-1', 'ff-1', 'pending', 'Leaving the university')`,
    );
    check("faculty_deletion_requests accepts 'pending'", true);
    let badDeletionStatusRejected = false;
    try {
      await pg.exec(
        `insert into faculty_deletion_requests (id, user_id, faculty_profile_id, status)
         values ('dr-bogus', 'u-1', 'ff-1', 'bogus')`,
      );
    } catch {
      badDeletionStatusRejected = true;
    }
    check("faculty_deletion_requests still rejects an unknown status", badDeletionStatusRejected);
    let secondPendingRejected = false;
    try {
      await pg.exec(
        `insert into faculty_deletion_requests (id, user_id, faculty_profile_id, status)
         values ('dr-2', 'u-1', 'ff-1', 'pending')`,
      );
    } catch {
      secondPendingRejected = true;
    }
    check("one PENDING deletion request per user (second pending rejected)", secondPendingRejected);
    // M-25(3): the 0028 partial unique index, asserted from the
    // catalog (columns + predicate), not just by behaviour.
    const pendingIndexDef = await indexDefOf(pg, "faculty_deletion_requests_one_pending_per_user");
    check(
      "0028 partial unique index definition: (user_id) WHERE status = 'pending' (M-25(3))",
      pendingIndexDef !== null &&
        normalizeIndexDef(pendingIndexDef).includes("UNIQUE") &&
        normalizeIndexDef(pendingIndexDef).includes("(user_id)") &&
        indexPredicate(pendingIndexDef) === "status = 'pending'",
      pendingIndexDef ?? "index not found",
    );
    // The user row cannot be deleted while a request exists: the
    // request record must survive the anonymization it records.
    const userFkRule = (
      await pg.query(
        `select rc.delete_rule
           from information_schema.referential_constraints rc
           join information_schema.table_constraints tc
             on tc.constraint_name = rc.constraint_name
           join information_schema.key_column_usage kcu
             on kcu.constraint_name = tc.constraint_name
          where tc.table_name = 'faculty_deletion_requests'
            and kcu.column_name = 'user_id'`,
      )
    ).rows[0]?.delete_rule;
    check(
      'faculty_deletion_requests.user_id FK delete rule is NO ACTION',
      userFkRule === "NO ACTION",
      String(userFkRule),
    );
    // M-25(2): the second 0028 FK — deleting the faculty profile is
    // likewise refused while a request exists.
    const profileFkRule = await deleteRuleOf("faculty_deletion_requests", "faculty_profile_id");
    check(
      "faculty_deletion_requests.faculty_profile_id FK delete rule is NO ACTION (M-25(2))",
      profileFkRule === "NO ACTION",
      String(profileFkRule),
    );
    let userDeleteBlocked = false;
    try {
      await pg.exec(`delete from "user" where id = 'u-1'`);
    } catch {
      userDeleteBlocked = true;
    }
    check("deleting the user is refused while a deletion request exists", userDeleteBlocked);
    const requestSurvives = (
      await pg.query(`select count(*) as n from faculty_deletion_requests where id = 'dr-1'`)
    ).rows[0]?.n;
    check("the deletion request survives the refused user delete", Number(requestSurvives) === 1);
    // Deciding the request frees the user for a later request.
    await pg.exec(`update faculty_deletion_requests set status = 'approved' where id = 'dr-1'`);
    await pg.exec(
      `insert into faculty_deletion_requests (id, user_id, faculty_profile_id, status)
       values ('dr-2', 'u-1', 'ff-1', 'pending')`,
    );
    check("new deletion request allowed after the previous one is decided", true);

    // --- P-12a W2/W3: conditional 0029 / 0030 checks (check 14) ---
    // The files do not exist yet (P-10 / P-1 have not written them);
    // the checks SKIP with an explicit line until they do. When a file
    // exists it was already applied by the two passes above.
    if (entries.some((n) => n.startsWith("0029"))) {
      reportCheckResults(await assertLiveRow0029(pg));
    } else {
      skipCheck("0029 live-row checks (check 14)", "no 0029 file present");
    }
    if (entries.some((n) => n.startsWith("0030"))) {
      reportCheckResults(await assertSessionUniqueness0030(pg));
    } else {
      skipCheck("0030 session-uniqueness checks (check 14)", "no 0030 file present");
    }

    // --- P-12a W4: H-1 conditional definition assertion (check 15) ---
    // Conditional by design: absence SKIPs (the fold is P-12b work, not
    // this validator's job to demand yet). A wrong index FAILS.
    reportCheckResults(await assertOfferingLinkIndexH1(pg));
  } finally {
    await pg.close();
  }

  // --- P-12a W5(4): transactionality negative test (check 16) ---
  // The negative test needs a REAL Postgres (migrate.mjs is pg-based);
  // PGlite cannot serve the pg wire protocol, so there is no local
  // simulation. Locally it SKIPs; in CI a missing scratch database
  // FAILS rather than silently skipping.
  const txDecision = decideTransactionalityTest(process.env);
  if (txDecision.mode === "run") {
    reportCheckResults(await runTransactionalityNegativeTest(process.env.SCRATCH_DATABASE_URL));
  } else if (txDecision.mode === "skip") {
    skipCheck("transactionality negative test (check 16)", txDecision.reason);
  } else {
    check(`transactionality negative test (check 16) — ${txDecision.reason}`, false);
  }

  if (failures > 0) {
    console.error(`[validate-migrations] ${failures} check(s) FAILED.`);
    process.exit(1);
  }
  console.log("[validate-migrations] all checks passed.");
}

// Exported for `scripts/validate-migrations.test.mjs` (P-12a): the pure
// numbering-sequence check and the conditional migration checks are
// unit-tested against fixture schemas. The script still runs `main()`
// only when executed directly — importing it must not run the validator.
const isMainModule = resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url);
if (isMainModule) {
  main().catch((err) => {
    console.error("[validate-migrations] failed:", err?.message || err);
    process.exit(1);
  });
}

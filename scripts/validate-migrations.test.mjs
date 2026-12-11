/**
 * Tests for the P-12a validator extensions in scripts/validate-migrations.mjs.
 *
 * - The pure numbering-sequence check (W1) is unit-tested against the real
 *   `migrations/` listing and synthetic violations.
 * - The conditional 0029 / 0030 / H-1 check logic (W2–W4) is proven against
 *   fixture schemas in a fresh PGlite database: conforming schemas pass,
 *   non-conforming schemas fail, absence skips.
 * - The W5(4) safety decision (which URLs may be used as a scratch
 *   database, and when the real-path negative test skips vs fails) is
 *   unit-tested as pure functions.
 *
 * No live database is ever touched here. The W5(4) real-Postgres negative
 * test itself lives in the validator and runs only when
 * `SCRATCH_DATABASE_URL` is set (see the validator header, check 16);
 * there is no local Postgres on this VM, so it skips here.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import {
  numberingSequenceFailures,
  numberingGovernanceNotes,
  assertLiveRow0029,
  assertSessionUniqueness0030,
  assertOfferingLinkIndexH1,
  runTransactionalityNegativeTest,
  createTransactionalityLayout,
  validateScratchDatabaseUrl,
  decideTransactionalityTest,
  PROPOSED_0029_DDL,
  PROPOSED_0030_DDL,
} from "./validate-migrations.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = join(repoRoot, "migrations");

// Real entries, as the validator sees them (sorted filenames).
async function realEntries() {
  return (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

describe("P-12a W1 — numbering-sequence check", () => {
  it("passes on the current migration sequence", async () => {
    const entries = await realEntries();
    assert.deepEqual(numberingSequenceFailures(entries), []);
  });

  it("the final chain is contiguous: 0029 → 0031 → 0032 → 0035 → 0036 → 0037", async () => {
    const entries = await realEntries();
    for (const n of ["0029", "0031", "0032", "0035", "0036", "0037"]) {
      assert.ok(
        entries.some((e) => e.startsWith(`${n}_`)),
        `migration ${n} is missing from the chain`,
      );
    }
    // No gaps above 0034 other than the reserved 0033/0034 pair
    // itself: the Q-014 exception is spent, so nothing may sit
    // above 0034 without 0029/0031/0032 beneath it.
    assert.deepEqual(numberingSequenceFailures(entries), []);
    assert.deepEqual(
      numberingGovernanceNotes(entries),
      [],
      "no governance note may fire on the final chain — the Q-014 exception has self-expired",
    );
  });

  it("the Q-014 exception no longer applies once 0029 lands", () => {
    // 0033/0034 without 0029/0031/0032 was the exception; with
    // 0029 present but 0031/0032 still absent it must fail again
    // (already covered below) — and with the full chain present no
    // exception note may appear at all.
    const full = [
      "0022_link_section_courses_to_offerings.sql",
      "0025_portal_read_indexes.sql",
      "0026_routine_entry_version_link.sql",
      "0027_application_academic_selection.sql",
      "0028_faculty_deletion_request.sql",
      "0029_reregistration_live_row.sql",
      "0030_session_uniqueness.sql",
      "0031_pairing_as_rows.sql",
      "0032_voided_state.sql",
      "0033_events_news.sql",
      "0034_moderator_removal.sql",
      "0035_admin_totp.sql",
      "0036_identity_references.sql",
      "0037_single_admin.sql",
    ];
    assert.deepEqual(numberingSequenceFailures(full), []);
    assert.deepEqual(numberingGovernanceNotes(full), []);
  });

  it("passes when 0030 is present without 0029 (numbering exception, P-1)", () => {
    const entries = [
      "0022_link_section_courses_to_offerings.sql",
      "0025_portal_read_indexes.sql",
      "0026_routine_entry_version_link.sql",
      "0027_application_academic_selection.sql",
      "0028_faculty_deletion_requests.sql",
      "0030_session_uniqueness.sql",
    ];
    assert.deepEqual(numberingSequenceFailures(entries), []);
  });

  it("still fails when 0031 is present without 0029, even with 0030 (exception is not generalised)", () => {
    const entries = [
      "0028_faculty_deletion_requests.sql",
      "0030_session_uniqueness.sql",
      "0031_pairing_as_rows.sql",
    ];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0031") && f.includes("0029")),
      `expected a 0031-without-0029 failure, got: ${failures.join(" | ")}`,
    );
  });

  it("still fails when 0032 is present without 0029, even with 0030 (exception is not generalised)", () => {
    const entries = [
      "0028_faculty_deletion_requests.sql",
      "0030_session_uniqueness.sql",
      "0032_voided_state.sql",
    ];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0032") && f.includes("0029")),
      `expected a 0032-without-0029 failure, got: ${failures.join(" | ")}`,
    );
  });

  it("still fails on an unexplained gap elsewhere while the 0030 exception is in force", () => {
    const entries = [
      "0021_reregistration_otp.sql",
      "0025_portal_read_indexes.sql",
      "0028_faculty_deletion_requests.sql",
      "0030_session_uniqueness.sql",
    ];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0022") && f.includes("unexplained gap")),
      `expected an unexplained-gap failure for 0022, got: ${failures.join(" | ")}`,
    );
  });

  it("passes when 0029 exists before 0030 (normal ordering restored)", () => {
    const entries = [
      "0028_faculty_deletion_requests.sql",
      "0029_reregistration_live_row.sql",
      "0030_session_uniqueness.sql",
    ];
    assert.deepEqual(numberingSequenceFailures(entries), []);
  });

  it("passes when 0033+0034 exist without 0029/0031/0032 (numbering exception, Q-014 Alternative A)", () => {
    const entries = [
      "0028_faculty_deletion_requests.sql",
      "0030_session_uniqueness.sql",
      "0033_events_news.sql",
      "0034_moderator_removal.sql",
    ];
    assert.deepEqual(numberingSequenceFailures(entries), []);
    const notes = numberingGovernanceNotes(entries);
    assert.equal(notes.length, 2);
    assert.ok(notes.some((n) => n.includes("0029") && n.includes("0031") && n.includes("0032")));
  });

  it("still fails when only 0033 exists without 0034 (exception needs both)", () => {
    const entries = [
      "0028_faculty_deletion_requests.sql",
      "0030_session_uniqueness.sql",
      "0033_events_news.sql",
    ];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0031") && f.includes("unexplained gap")),
      `expected a 0031 gap failure, got: ${failures.join(" | ")}`,
    );
    // The P-1 (0030) governance note still fires — only the 0033/0034
    // note must be absent, because the Q-014 exception needs both.
    assert.ok(
      numberingGovernanceNotes(entries).every((n) => !n.includes("0033/0034")),
      "the 0033/0034 governance note must not appear when only 0033 exists",
    );
  });

  it("still fails when only 0034 exists without 0033 (exception needs both)", () => {
    const entries = [
      "0028_faculty_deletion_requests.sql",
      "0030_session_uniqueness.sql",
      "0034_moderator_removal.sql",
    ];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0031") && f.includes("unexplained gap")),
      `expected a 0031 gap failure, got: ${failures.join(" | ")}`,
    );
  });

  it("self-expires: 0033/0034 with 0029 present but 0031/0032 absent fails again", () => {
    const entries = [
      "0028_faculty_deletion_requests.sql",
      "0029_reregistration_live_row.sql",
      "0030_session_uniqueness.sql",
      "0033_events_news.sql",
      "0034_moderator_removal.sql",
    ];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0031") && f.includes("unexplained gap")),
      `expected the exception to expire once 0029 lands, got: ${failures.join(" | ")}`,
    );
    assert.deepEqual(numberingGovernanceNotes(entries), []);
  });

  it("still fails when 0031 appears without 0029/0030 even with 0033/0034 (exception is not generalised)", () => {
    const entries = [
      "0028_faculty_deletion_requests.sql",
      "0031_pairing_as_rows.sql",
      "0033_events_news.sql",
      "0034_moderator_removal.sql",
    ];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0031") && f.includes("0029")),
      `expected a 0031-without-0029 failure, got: ${failures.join(" | ")}`,
    );
  });

  it("still fails on an unexplained gap elsewhere while the 0033/0034 exception is in force", () => {
    const entries = [
      "0021_reregistration_otp.sql",
      "0025_portal_read_indexes.sql",
      "0028_faculty_deletion_requests.sql",
      "0030_session_uniqueness.sql",
      "0033_events_news.sql",
      "0034_moderator_removal.sql",
    ];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0022") && f.includes("unexplained gap")),
      `expected an unexplained-gap failure for 0022, got: ${failures.join(" | ")}`,
    );
  });

  it("fails on an unexplained gap (0022 missing)", () => {
    const entries = [
      "0021_reregistration_otp.sql",
      "0025_portal_read_indexes.sql",
      "0026_routine_entry_version_link.sql",
    ];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0022")),
      `expected a gap failure naming 0022, got: ${failures.join(" | ")}`,
    );
  });

  it("fails on a duplicate migration number", () => {
    const entries = [
      "0022_link_section_courses_to_offerings.sql",
      "0022_something_else.sql",
      "0025_portal_read_indexes.sql",
    ];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("not strictly increasing")),
      `expected a not-strictly-increasing failure, got: ${failures.join(" | ")}`,
    );
  });

  it("fails when 0023 is present", () => {
    const entries = ["0022_link_section_courses_to_offerings.sql", "0023_dropped.sql"];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0023") && f.includes("never be reused")),
      `expected a 0023 failure, got: ${failures.join(" | ")}`,
    );
  });

  it("fails when 0024 is present", () => {
    const entries = ["0022_link_section_courses_to_offerings.sql", "0024_dropped.sql"];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0024") && f.includes("never be reused")),
      `expected a 0024 failure, got: ${failures.join(" | ")}`,
    );
  });

  it("fails when 0031 is present without 0030", () => {
    const entries = [
      "0028_faculty_deletion_requests.sql",
      "0029_reregistration_live_row.sql",
      "0031_pairing_rows.sql",
    ];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0031") && f.includes("0030")),
      `expected a 0031-without-0030 failure, got: ${failures.join(" | ")}`,
    );
  });

  it("fails when 0032 is present without 0029–0031", () => {
    const entries = ["0028_faculty_deletion_requests.sql", "0032_voided_state.sql"];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("0032") && f.includes("0029")),
      `expected a 0032-without-0029 failure, got: ${failures.join(" | ")}`,
    );
  });

  it("fails on non-increasing order", () => {
    const entries = ["0002_registration.sql", "0001_auth.sql"];
    const failures = numberingSequenceFailures(entries);
    assert.ok(
      failures.some((f) => f.includes("not strictly increasing")),
      `expected a not-strictly-increasing failure, got: ${failures.join(" | ")}`,
    );
  });

  it("passes when the reserved numbers appear in order", () => {
    const entries = [
      "0028_faculty_deletion_requests.sql",
      "0029_reregistration_live_row.sql",
      "0030_session_uniqueness.sql",
      "0031_pairing_rows.sql",
      "0032_voided_state.sql",
    ];
    assert.deepEqual(numberingSequenceFailures(entries), []);
  });

  it("fails on a non-numeric prefix (M-1)", () => {
    const failures = numberingSequenceFailures(["README.sql"]);
    assert.ok(
      failures.some((f) => f.includes("README.sql") && f.includes("four digits")),
      `expected a four-digit-prefix failure, got: ${failures.join(" | ")}`,
    );
  });

  it("fails on a short prefix (M-1)", () => {
    const failures = numberingSequenceFailures(["29_x.sql", "0030_x.sql"]);
    assert.ok(
      failures.some((f) => f.includes("29_x.sql") && f.includes("four digits")),
      `expected a four-digit-prefix failure, got: ${failures.join(" | ")}`,
    );
  });

  it("fails when a non-numeric prefix is mixed with valid entries (M-1)", () => {
    const failures = numberingSequenceFailures(["0001_a.sql", "README.sql"]);
    assert.ok(
      failures.some((f) => f.includes("README.sql") && f.includes("four digits")),
      `expected a four-digit-prefix failure, got: ${failures.join(" | ")}`,
    );
  });

  it("passes on empty input (M-1: no migrations to check; 0001/0002 presence is a separate check)", () => {
    assert.deepEqual(numberingSequenceFailures([]), []);
  });
});

// Helpers shared by the fixture proofs below.
async function freshPg() {
  const pg = new PGlite();
  await pg.waitReady;
  return pg;
}

// True when every result is ok; used to assert a whole check passes.
function allOk(results) {
  return results.every((r) => r.status === "ok");
}

function failedNames(results) {
  return results.filter((r) => r.status !== "ok").map((r) => `${r.name} (${r.status})`);
}

describe("P-12a W2 — 0029 live-row checks (fixture)", () => {
  // Minimal fac_faculty_profiles mirroring 0015:36-48: inline UNIQUE on
  // user_id (auto-named fac_faculty_profiles_user_id_key) and the
  // approval_status CHECK. The "user" parent must exist for the FK and
  // carries the columns the check's behavioural inserts need (0001).
  async function facultyFixturePg() {
    const pg = await freshPg();
    await pg.exec(
      `create table "user" (
         id text primary key,
         name text not null,
         email text not null,
         "emailVerified" boolean not null,
         "createdAt" timestamptz not null,
         "updatedAt" timestamptz not null
       );
       create table fac_faculty_profiles (
         id text primary key,
         user_id text not null unique references "user" (id) on delete cascade,
         designation text not null,
         department text not null,
         approval_status text not null check (approval_status in ('PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED')),
         created_at timestamptz not null,
         updated_at timestamptz not null
       );`,
    );
    return pg;
  }

  it("passes on a conforming schema (proposed 0029 DDL applied)", async () => {
    const pg = await facultyFixturePg();
    try {
      await pg.exec(PROPOSED_0029_DDL);
      const results = await assertLiveRow0029(pg);
      assert.ok(allOk(results), `expected all 0029 checks ok, got: ${failedNames(results).join(", ")}`);
    } finally {
      await pg.close();
    }
  });

  it("fails when 0029 is not applied (old UNIQUE still present, no live index)", async () => {
    const pg = await facultyFixturePg();
    try {
      const results = await assertLiveRow0029(pg);
      assert.ok(
        results.some((r) => r.name.includes("partial unique index") && r.status === "fail"),
        `expected the index check to fail, got: ${JSON.stringify(results)}`,
      );
      assert.ok(
        results.some((r) => r.name.includes("old inline UNIQUE") && r.status === "fail"),
        `expected the old-constraint check to fail, got: ${JSON.stringify(results)}`,
      );
      assert.ok(
        results.some((r) => r.name.includes("second REJECTED row") && r.status === "fail"),
        `expected the REJECTED-rows check to fail on the un-migrated schema, got: ${JSON.stringify(results)}`,
      );
      // Note: the "second live row refused" sub-check passes vacuously
      // here — the OLD unique constraint refuses it, not the live
      // index. The structural checks above are what catch the gap.
    } finally {
      await pg.close();
    }
  });

  it("fails when the live index has the wrong predicate", async () => {
    const pg = await facultyFixturePg();
    try {
      await pg.exec(
        `alter table fac_faculty_profiles drop constraint if exists fac_faculty_profiles_user_id_key;
         create unique index uq_fac_faculty_profiles_live_user
           on fac_faculty_profiles (user_id)
           where approval_status in ('PENDING', 'APPROVED');`,
      );
      const results = await assertLiveRow0029(pg);
      assert.ok(
        results.some((r) => r.name.includes("partial unique index") && r.status === "fail"),
        `expected the predicate check to fail, got: ${JSON.stringify(results)}`,
      );
    } finally {
      await pg.close();
    }
  });

  it("fails the behavioural check when the index is on the wrong column (L-3: no designation collision)", async () => {
    const pg = await facultyFixturePg();
    try {
      await pg.exec(
        `alter table fac_faculty_profiles drop constraint if exists fac_faculty_profiles_user_id_key;
         create unique index uq_fac_faculty_profiles_live_user
           on fac_faculty_profiles (designation)
           where approval_status in ('PENDING', 'APPROVED', 'SUSPENDED');`,
      );
      const results = await assertLiveRow0029(pg);
      // The two live inserts use distinct designations (Lecturer vs
      // Assistant Professor), so a (designation) index cannot refuse
      // the second live row by collision — the behavioural check must
      // fail on its own, independently of the structural check.
      assert.ok(
        results.some((r) => r.name.includes("second live row") && r.status === "fail"),
        `expected the behavioural check to fail, got: ${JSON.stringify(results)}`,
      );
      assert.ok(
        results.some((r) => r.name.includes("partial unique index") && r.status === "fail"),
        `expected the structural check to fail too, got: ${JSON.stringify(results)}`,
      );
    } finally {
      await pg.close();
    }
  });

  it("fails when a plain unique index replaces the partial form", async () => {
    const pg = await facultyFixturePg();
    try {
      await pg.exec(
        `alter table fac_faculty_profiles drop constraint if exists fac_faculty_profiles_user_id_key;
         create unique index uq_fac_faculty_profiles_live_user
           on fac_faculty_profiles (user_id);`,
      );
      const results = await assertLiveRow0029(pg);
      assert.ok(
        results.some((r) => r.name.includes("partial unique index") && r.status === "fail"),
        `expected the predicate check to fail, got: ${JSON.stringify(results)}`,
      );
      assert.ok(
        results.some((r) => r.name.includes("second REJECTED row") && r.status === "fail"),
        `expected the REJECTED-rows check to fail under a plain unique index, got: ${JSON.stringify(results)}`,
      );
    } finally {
      await pg.close();
    }
  });
});

describe("P-12a W3 — 0030 session-uniqueness checks (fixture)", () => {
  // Minimal academic_sessions mirroring 0014:73-85.
  async function sessionsFixturePg() {
    const pg = await freshPg();
    await pg.exec(
      `create table academic_sessions (
         id text primary key,
         name text not null,
         term text not null check (term in ('Autumn', 'Spring', 'Summer')),
         year integer not null,
         status text not null default 'upcoming'
           check (status in ('upcoming', 'active', 'closed')),
         unique (term, year)
       );`,
    );
    return pg;
  }

  it("passes on a conforming schema (proposed 0030 DDL applied)", async () => {
    const pg = await sessionsFixturePg();
    try {
      await pg.exec(PROPOSED_0030_DDL);
      const results = await assertSessionUniqueness0030(pg);
      assert.ok(allOk(results), `expected all 0030 checks ok, got: ${failedNames(results).join(", ")}`);
    } finally {
      await pg.close();
    }
  });

  it("fails when 0030 is not applied (no index, second active admitted)", async () => {
    const pg = await sessionsFixturePg();
    try {
      const results = await assertSessionUniqueness0030(pg);
      assert.ok(
        results.some((r) => r.name.includes("at most one active") && r.status === "fail"),
        `expected the index check to fail, got: ${JSON.stringify(results)}`,
      );
      assert.ok(
        results.some((r) => r.name.includes("second session is refused") && r.status === "fail"),
        `expected the behavioural check to fail, got: ${JSON.stringify(results)}`,
      );
    } finally {
      await pg.close();
    }
  });

  it("fails when the index has the wrong predicate", async () => {
    const pg = await sessionsFixturePg();
    try {
      await pg.exec(
        `create unique index uq_academic_sessions_one_active
           on academic_sessions ((1))
           where status = 'closed';`,
      );
      const results = await assertSessionUniqueness0030(pg);
      assert.ok(
        results.some((r) => r.name.includes("at most one active") && r.status === "fail"),
        `expected the index check to fail, got: ${JSON.stringify(results)}`,
      );
    } finally {
      await pg.close();
    }
  });
});

describe("P-12a W4 — H-1 offering-link index check (fixture)", () => {
  // Minimal fac_section_courses: the check only reads the catalog, so
  // no FKs or other columns are needed.
  async function sectionCoursesFixturePg() {
    const pg = await freshPg();
    await pg.exec(
      `create table fac_section_courses (
         id text primary key,
         course_offering_id text
       );`,
    );
    return pg;
  }

  // The current 0022 state: plain non-unique index, no folded index.
  async function current0022FixturePg() {
    const pg = await sectionCoursesFixturePg();
    await pg.exec(
      `create index idx_fac_section_courses_offering on fac_section_courses (course_offering_id);`,
    );
    return pg;
  }

  it("skips when the folded index is absent (current 0022 state)", async () => {
    const pg = await current0022FixturePg();
    try {
      const results = await assertOfferingLinkIndexH1(pg);
      assert.equal(results.length, 1);
      assert.equal(results[0].status, "skip");
    } finally {
      await pg.close();
    }
  });

  it("passes on the folded form (partial unique, old index gone)", async () => {
    const pg = await sectionCoursesFixturePg();
    try {
      await pg.exec(
        `create unique index uq_fac_section_courses_offering
           on fac_section_courses (course_offering_id)
           where course_offering_id is not null;`,
      );
      const results = await assertOfferingLinkIndexH1(pg);
      assert.ok(allOk(results), `expected all H-1 checks ok, got: ${failedNames(results).join(", ")}`);
    } finally {
      await pg.close();
    }
  });

  it("fails when the index is a plain unique index (no predicate)", async () => {
    const pg = await sectionCoursesFixturePg();
    try {
      await pg.exec(
        `create unique index uq_fac_section_courses_offering
           on fac_section_courses (course_offering_id);`,
      );
      const results = await assertOfferingLinkIndexH1(pg);
      assert.ok(
        results.some((r) => r.name.includes("partial unique form") && r.status === "fail"),
        `expected the form check to fail, got: ${JSON.stringify(results)}`,
      );
    } finally {
      await pg.close();
    }
  });

  it("fails when the index is partial but not unique", async () => {
    const pg = await sectionCoursesFixturePg();
    try {
      await pg.exec(
        `create index uq_fac_section_courses_offering
           on fac_section_courses (course_offering_id)
           where course_offering_id is not null;`,
      );
      const results = await assertOfferingLinkIndexH1(pg);
      assert.ok(
        results.some((r) => r.name.includes("partial unique form") && r.status === "fail"),
        `expected the form check to fail, got: ${JSON.stringify(results)}`,
      );
    } finally {
      await pg.close();
    }
  });

  it("fails when both the folded index and the old plain index exist", async () => {
    const pg = await current0022FixturePg();
    try {
      await pg.exec(
        `create unique index uq_fac_section_courses_offering
           on fac_section_courses (course_offering_id)
           where course_offering_id is not null;`,
      );
      const results = await assertOfferingLinkIndexH1(pg);
      assert.ok(
        results.some((r) => r.name.includes("old plain index") && r.status === "fail"),
        `expected the do-not-keep-both check to fail, got: ${JSON.stringify(results)}`,
      );
    } finally {
      await pg.close();
    }
  });

  it("fails when the old index is renamed instead of dropped (L-2)", async () => {
    const pg = await sectionCoursesFixturePg();
    try {
      await pg.exec(
        `create unique index uq_fac_section_courses_offering
           on fac_section_courses (course_offering_id)
           where course_offering_id is not null;
         create index idx_fac_section_courses_offering_renamed
           on fac_section_courses (course_offering_id);`,
      );
      const results = await assertOfferingLinkIndexH1(pg);
      assert.ok(
        results.some((r) => r.name.includes("no other index") && r.status === "fail"),
        `expected the renamed-duplicate check to fail, got: ${JSON.stringify(results)}`,
      );
    } finally {
      await pg.close();
    }
  });

  it("passes when an unrelated index exists alongside the folded index (L-2)", async () => {
    const pg = await sectionCoursesFixturePg();
    try {
      await pg.exec(
        `create unique index uq_fac_section_courses_offering
           on fac_section_courses (course_offering_id)
           where course_offering_id is not null;
         create index idx_sc_other on fac_section_courses (id);`,
      );
      const results = await assertOfferingLinkIndexH1(pg);
      assert.ok(allOk(results), `expected all H-1 checks ok, got: ${failedNames(results).join(", ")}`);
    } finally {
      await pg.close();
    }
  });
});

describe("P-12a W5(4) — scratch-database safety decision (pure)", () => {
  it("accepts a loopback scratch database", () => {
    assert.deepEqual(validateScratchDatabaseUrl("postgres://user:pass@localhost:5432/scratch_test"), {
      ok: true,
    });
  });

  it("accepts a database whose name contains 'scratch' or 'test'", () => {
    assert.deepEqual(
      validateScratchDatabaseUrl("postgres://user:pass@db.internal.example:5432/scratch_migrations"),
      { ok: true },
    );
    assert.deepEqual(
      validateScratchDatabaseUrl("postgres://user:pass@db.internal.example:5432/app_test"),
      { ok: true },
    );
  });

  it("rejects the production Supabase project ref", () => {
    const result = validateScratchDatabaseUrl(
      "postgres://postgres.bvpejiepcxbmapgjyoyu:secret@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres",
    );
    assert.equal(result.ok, false);
    assert.match(result.reason, /production/i);
  });

  it("rejects any Supabase pooler host", () => {
    const result = validateScratchDatabaseUrl(
      "postgres://postgres.otherref:secret@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres",
    );
    assert.equal(result.ok, false);
    assert.match(result.reason, /pooler/i);
  });

  it("rejects a percent-encoded production ref and pooler host (L-1 regression)", () => {
    const result = validateScratchDatabaseUrl(
      "postgres://postgres.%62vpejiepcxbmapgjyoyu:secret@aws-1-ap-northeast-1.%70ooler.supabase.com:5432/scratch_test",
    );
    assert.equal(result.ok, false);
    assert.match(result.reason, /production/i);
  });

  it("rejects invalid percent-encoding (L-1: fails closed)", () => {
    const result = validateScratchDatabaseUrl("postgres://user:pass@localhost:5432/scratch_%zz");
    assert.equal(result.ok, false);
    assert.match(result.reason, /encoding/i);
  });

  it("accepts a safe URL whose password is percent-encoded", () => {
    assert.deepEqual(
      validateScratchDatabaseUrl("postgres://user:p%40ss@localhost:5432/scratch_test"),
      { ok: true },
    );
  });

  it("rejects a non-loopback database whose name looks like production", () => {
    const result = validateScratchDatabaseUrl(
      "postgres://user:pass@db.internal.example:5432/postgres",
    );
    assert.equal(result.ok, false);
    assert.match(result.reason, /scratch|test|loopback/i);
  });

  it("rejects a malformed URL", () => {
    const result = validateScratchDatabaseUrl("not a url at all");
    assert.equal(result.ok, false);
  });

  it("skips locally when no scratch database is configured", () => {
    assert.deepEqual(decideTransactionalityTest({}), {
      mode: "skip",
      reason: "SCRATCH_DATABASE_URL is not set — no scratch Postgres available locally",
    });
  });

  it("fails in CI when no scratch database is configured", () => {
    const decision = decideTransactionalityTest({ CI: "true" });
    assert.equal(decision.mode, "fail");
    assert.match(decision.reason, /CI is set/);
  });

  it("fails in CI for every truthy CI spelling (M-2)", () => {
    for (const ci of ["true", "1", "yes", "True"]) {
      const decision = decideTransactionalityTest({ CI: ci });
      assert.equal(decision.mode, "fail", `CI=${ci} must fail, got: ${JSON.stringify(decision)}`);
      assert.match(decision.reason, /CI is set/);
    }
  });

  it("skips locally for CI=false and CI=0 (M-2)", () => {
    for (const ci of ["false", "0", "FALSE", " false "]) {
      const decision = decideTransactionalityTest({ CI: ci });
      assert.equal(decision.mode, "skip", `CI=${ci} must skip, got: ${JSON.stringify(decision)}`);
      assert.match(decision.reason, /no scratch Postgres available locally/);
    }
  });

  it("fails when the configured URL is unsafe, even in CI", () => {
    const decision = decideTransactionalityTest({
      CI: "true",
      SCRATCH_DATABASE_URL:
        "postgres://postgres.bvpejiepcxbmapgjyoyu:secret@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres",
    });
    assert.equal(decision.mode, "fail");
    assert.match(decision.reason, /production/i);
  });

  it("runs when a safe scratch database is configured", () => {
    const decision = decideTransactionalityTest({
      SCRATCH_DATABASE_URL: "postgres://user:pass@localhost:5432/scratch_test",
    });
    assert.deepEqual(decision, {
      mode: "run",
      reason: "SCRATCH_DATABASE_URL is set to a validated scratch database",
    });
  });

  it("refuses to run the negative test against an unsafe URL (no spawn, no DB touch)", async () => {
    const results = await runTransactionalityNegativeTest(
      "postgres://postgres.bvpejiepcxbmapgjyoyu:secret@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres",
    );
    assert.equal(results.length, 1);
    assert.equal(results[0].status, "fail");
    assert.match(results[0].name, /refused unsafe/);
  });

  it("refuses to run the negative test with no URL at all", async () => {
    const results = await runTransactionalityNegativeTest(undefined);
    assert.equal(results.length, 1);
    assert.equal(results[0].status, "fail");
    assert.match(results[0].name, /refused unsafe/);
  });

  it("builds a temp layout where migrate.mjs resolves its migrations dir to the temp migrations/ (regression: a flat layout resolved to /tmp/migrations and the broken file was never seen)", async () => {
    const layout = await createTransactionalityLayout();
    try {
      // The exact computation migrate.mjs uses to locate its migrations.
      assert.equal(
        join(dirname(layout.migratePath), "..", "migrations"),
        layout.migrationsDir,
      );
      assert.equal(existsSync(join(layout.migrationsDir, "0001_ok.sql")), true);
      assert.equal(existsSync(join(layout.migrationsDir, "0002_broken.sql")), true);
      // The old flat layout (copies at the temp root) resolved one level
      // too high, so the broken file was never seen.
      assert.notEqual(
        join(dirname(join(layout.tmp, "migrate.mjs")), "..", "migrations"),
        layout.migrationsDir,
      );
    } finally {
      await rm(layout.tmp, { recursive: true, force: true });
    }
  });
});

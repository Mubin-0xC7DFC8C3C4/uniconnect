/**
 * Routine PDF extraction + matching + validation (Phase 2 Stage A).
 *
 * The extraction test runs against the REAL supplied Routine PDF
 * (~/workspace/user/files/CSE_DAY__Routine_-_Autumn_2026.pdf) and is
 * skipped gracefully if the file is absent. Matching/validation run on
 * synthetic data against a fresh PGLite DB (createTestPglite) — no
 * production data, no real student records.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import {
  extractRoutinePdf,
  splitSlotTokens,
  type RoutineEntry,
} from "./extract.server.ts";
import { createSqlRoutineDb, liveRoutineMatchCounts, matchRoutineEntries } from "./match.server.ts";
import {
  conflictTypeSummaries,
  summarizeIssueTypes,
  validateRoutineEntries,
} from "./validate.server.ts";

const ROUTINE_PDF = "/home/hatch/workspace/user/files/CSE_DAY__Routine_-_Autumn_2026.pdf";

function entry(over: Partial<RoutineEntry> = {}): RoutineEntry {
  return {
    batchNo: "60",
    batchLabel: "60 A",
    section: "A",
    studentCount: 36,
    dayOfWeek: 0,
    dayName: "Sunday",
    slotIndex: 0,
    startTime: "09:00",
    endTime: "10:30",
    courseShortForm: "AI",
    room: "503",
    facultyShortForm: "BAH",
    rawCourse: "AI",
    rawRoom: "503",
    rawFaculty: "BAH",
    page: 1,
    ...over,
  };
}

describe("routine extraction against the real PDF", () => {
  it("parses header, days, slots, batches and entries", async (t) => {
    if (!existsSync(ROUTINE_PDF)) {
      t.skip("real Routine PDF not present at " + ROUTINE_PDF);
      return;
    }
    const r = await extractRoutinePdf(ROUTINE_PDF);
    assert.equal(r.university, "Metropolitan University");
    assert.equal(r.term, "Autumn");
    assert.equal(r.sessionYear, "2026");
    assert.equal(r.sessionName, "Autumn 2026");
    assert.deepEqual(r.days, ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"]);
    assert.equal(r.slots.length, 6);
    assert.deepEqual(
      r.slots.map((s) => [s.startTime, s.endTime]),
      [
        ["09:00", "10:30"],
        ["10:30", "12:00"],
        ["12:00", "13:30"],
        ["13:30", "15:00"],
        ["15:00", "16:30"],
        ["16:30", "18:00"],
      ],
    );
    // 600 entries, no warnings, every entry fully resolved (course/room/faculty).
    assert.equal(r.entries.length, 600);
    assert.deepEqual(r.warnings, []);
    assert.equal(r.entries.filter((e) => !e.courseShortForm).length, 0);
    assert.equal(r.entries.filter((e) => !e.room).length, 0);
    assert.equal(r.entries.filter((e) => !e.facultyShortForm).length, 0);
    // Spot-checks against the printed page 1 (Sunday).
    const dsp = r.entries.find(
      (e) => e.dayName === "Sunday" && e.batchLabel === "58 B+I" && e.section === "B" && e.slotIndex === 1,
    );
    assert.ok(dsp, "58 B+I Sunday slot 2 (DSP) present");
    assert.equal(dsp.courseShortForm, "DSP");
    assert.equal(dsp.room, "503");
    assert.equal(dsp.facultyShortForm, "SAS");
    assert.equal(dsp.studentCount, 38);
    const lab = r.entries.find(
      (e) => e.dayName === "Sunday" && e.batchLabel === "58 B+I" && e.section === "I" && e.slotIndex === 2,
    );
    assert.ok(lab);
    assert.equal(lab.courseShortForm, "CG&IP Lab");
    assert.equal(lab.room, "405");
    assert.equal(lab.facultyShortForm, "SRC");
    // Combined label 60 D+E+F+G is split into one entry per section.
    const split = r.entries.filter(
      (e) => e.dayName === "Sunday" && e.batchLabel === "60 D+E+F+G" && e.slotIndex === 2,
    );
    assert.deepEqual(
      split.map((e) => e.section).sort(),
      ["D", "E", "F", "G"],
    );
    assert.ok(split.every((e) => e.courseShortForm === "AI Lab" && e.room === "309" && e.facultyShortForm === "BAH"));
    // Validation of the real extraction: the SOURCE routine itself
    // double-books rooms/faculty (verified against the printed pages —
    // e.g. Monday slot 3 puts both 58 C+G CG&IP and 59 C+H BIC in room
    // 503). Owner ruling 2026-12-12: the PDF is the official master
    // copy, so those 8 conflicts are WARNINGS (badges in the preview)
    // and never block publishing — publishing over them is an
    // audited force publish.
    const report = validateRoutineEntries(r.entries);
    assert.equal(report.errors, 0, JSON.stringify(report.issues, null, 1));
    assert.equal(report.warnings, 8);
    assert.equal(report.issues.filter((i) => i.type === "overlap_room").length, 7);
    assert.equal(report.issues.filter((i) => i.type === "overlap_faculty").length, 1);
    assert.ok(report.issues.every((i) => i.severity === "warning"));
    assert.equal(report.publishable, true);
  });
});

describe("splitSlotTokens (unit)", () => {
  it("splits course / room / faculty; multi-word courses stay together", () => {
    assert.deepEqual(splitSlotTokens(["DSP", "503", "SAS"]), {
      course: "DSP",
      room: "503",
      faculty: "SAS",
      ambiguous: false,
    });
    assert.deepEqual(splitSlotTokens(["CG&IP", "Lab", "405", "SRC"]), {
      course: "CG&IP Lab",
      room: "405",
      faculty: "SRC",
      ambiguous: false,
    });
    assert.deepEqual(splitSlotTokens(["AI", "E6", "RFZ"]), {
      course: "AI",
      room: "E6",
      faculty: "RFZ",
      ambiguous: false,
    });
    assert.deepEqual(splitSlotTokens(["CE", "GL-1", "WIC"]), {
      course: "CE",
      room: "GL-1",
      faculty: "WIC",
      ambiguous: false,
    });
  });

  it("a lone course token is ambiguous (no room/faculty to confirm it)", () => {
    const r = splitSlotTokens(["SRC"]);
    assert.equal(r.course, "SRC");
    assert.equal(r.room, null);
    assert.equal(r.faculty, null);
    assert.equal(r.ambiguous, true);
  });
});

describe("routine matching (synthetic PGLite)", () => {
  let pg: PGlite;
  let sql: import("../db.ts").Sql;
  beforeEach(async () => {
    const t = await createTestPglite();
    pg = t.pg;
    sql = t.sql;
    await pg.exec(
      `insert into departments(id,name,code) values('d1','CSE','CSE');
       insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
       insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
       insert into sections(id,batch_id,name) values('s60a','b60','A'),('s60b','b60','B');
       insert into academic_sessions(id,name,term,year) values('as1','Autumn 2026','Autumn',2026);
       insert into courses(id,code,title,short_form) values('c1','CSE-421','Artificial Intelligence','AI');
       insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
         values('o1','c1','as1','b60','s60a');
       insert into "user"(id,name,email,"emailVerified") values('fac-1','Dr B','b@e2e-test.example',true);
       insert into faculty_profiles(id,user_id,designation,short_form,approval_status)
         values('fp1','fac-1','Lecturer','BAH','APPROVED')`,
    );
  });

  it("matches known course/faculty/batch/section + offering; flags unknowns, never guesses", async () => {
    // Real SQL port, pointed at the test PGLite via its sqlProvider seam.
    const db = createSqlRoutineDb(() => Promise.resolve(sql));
    const { entries, summary } = await matchRoutineEntries(
      [
        entry(),
        entry({ courseShortForm: "NOPE", rawCourse: "NOPE" }),
        entry({ facultyShortForm: "ZZZ", rawFaculty: "ZZZ" }),
        entry({ batchNo: "99", batchLabel: "99 A" }),
      ],
      db,
      "as1",
    );
    assert.equal(summary.total, 4);
    // The unlinked-teacher entry is matched too (2026-12-12): a
    // teacher with no account yet never blocks the class.
    assert.equal(summary.matched, 2);
    assert.equal(summary.unknownCourse, 1);
    assert.equal(summary.unknownFaculty, 1);
    assert.equal(summary.missingBatchSection, 1);
    assert.equal(entries[0].matchStatus, "matched");
    assert.equal(entries[0].courseOfferingId, "o1");
    assert.equal(entries[0].facultyProfileId, "fp1");
    assert.equal(entries[1].matchStatus, "unknown_course");
    assert.equal(entries[1].courseId, null);
    assert.equal(entries[2].matchStatus, "matched");
    assert.equal(entries[2].facultyProfileId, null);
    assert.match(entries[2].matchNotes ?? "", /teacher "ZZZ" not linked yet/);
    assert.equal(entries[3].matchStatus, "missing_batch_section");
  });

  it("counts each unresolved reference independently — one entry can carry all three", async () => {
    // Live 2026-12-11: every routine entry had an unknown course AND
    // an unknown faculty AND a missing batch/section, while the
    // summary said "0 unknown faculty · 0 missing batch/section"
    // because it counted only each entry's FIRST failure. The
    // primary status stays the first failure (it drives the
    // validator), but the summary must agree with the notes.
    const db = createSqlRoutineDb(() => Promise.resolve(sql));
    const { entries, summary } = await matchRoutineEntries(
      [
        entry({
          courseShortForm: "NOPE",
          rawCourse: "NOPE",
          facultyShortForm: "ZZZ",
          rawFaculty: "ZZZ",
          batchNo: "99",
          batchLabel: "99 A",
        }),
      ],
      db,
      "as1",
    );
    assert.equal(entries[0].matchStatus, "unknown_course");
    assert.equal(summary.total, 1);
    assert.equal(summary.matched, 0);
    assert.equal(summary.unknownCourse, 1);
    assert.equal(summary.unknownFaculty, 1);
    assert.equal(summary.missingBatchSection, 1);
    assert.match(entries[0].matchNotes ?? "", /unknown course short form/);
    assert.match(entries[0].matchNotes ?? "", /teacher "ZZZ" not linked yet/);
    assert.match(entries[0].matchNotes ?? "", /not found in the academic DB/);
  });

  it("D8: two faculty sharing one short form leave the teacher unlinked — never auto-linked, never a new account, never blocking", async () => {
    // Short forms carry NO unique constraint: a second profile may
    // legitimately share 'BAH'. The matcher must see both and link
    // neither instead of silently picking one — but since
    // 2026-12-12 the entry is still matched and publishable.
    await pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values('fac-2','Dr C','c@e2e-test.example',true);
       insert into faculty_profiles(id,user_id,designation,short_form,approval_status)
         values('fp2','fac-2','Lecturer','BAH','APPROVED')`,
    );
    const db = createSqlRoutineDb(() => Promise.resolve(sql));
    const { entries, summary } = await matchRoutineEntries([entry()], db, "as1");
    assert.equal(entries[0].matchStatus, "matched");
    assert.equal(entries[0].facultyProfileId, null);
    assert.match(entries[0].matchNotes ?? "", /multiple faculty profiles share short form "BAH"/);
    assert.equal(summary.total, 1);
    assert.equal(summary.matched, 1);
    assert.equal(summary.ambiguous, 1);
    assert.equal(summary.unknownFaculty, 0, "ambiguous is not unknown — the short form resolved to several profiles");
  });

  it("live header counts counted from stored rows equal the matcher summary", async () => {
    // The preview header must not trust the stored extraction
    // summary (written once at extraction time, never updated by
    // corrections): it re-counts from the stored rows. The stored
    // rows round-trip through the batch/section join, so a resolved
    // reference surfaces its batch number / section name and an
    // unresolved one surfaces null — map the matcher output the
    // same way and the two summaries must be identical.
    const db = createSqlRoutineDb(() => Promise.resolve(sql));
    const { entries, summary } = await matchRoutineEntries(
      [
        entry(),
        entry({ courseShortForm: "NOPE", rawCourse: "NOPE" }),
        entry({ facultyShortForm: "ZZZ", rawFaculty: "ZZZ" }),
        entry({ batchNo: "99", batchLabel: "99 A" }),
      ],
      db,
      "as1",
    );
    const stored = entries.map((e) => ({
      matchStatus: e.matchStatus,
      facultyShortForm: e.facultyShortForm,
      facultyProfileId: e.facultyProfileId,
      batchNo: e.batchId ? Number(e.batchNo) : null,
      section: e.sectionId ? e.section : null,
      matchNotes: e.matchNotes,
    }));
    assert.deepEqual(liveRoutineMatchCounts(stored), summary);
  });
});

describe("live routine match counts (from stored rows)", () => {
  it("counts each unresolved reference independently", () => {
    const counts = liveRoutineMatchCounts([
      { matchStatus: "unknown_course", facultyShortForm: "ZZZ", facultyProfileId: null, batchNo: null, section: null },
      { matchStatus: "unknown_faculty", facultyShortForm: "ZZZ", facultyProfileId: null, batchNo: 60, section: "A" },
      { matchStatus: "matched", facultyShortForm: "BAH", facultyProfileId: "fp1", batchNo: 60, section: "A" },
    ]);
    assert.deepEqual(counts, {
      total: 3,
      matched: 1,
      unknownCourse: 1,
      unknownFaculty: 2,
      missingBatchSection: 1,
      ambiguous: 0,
      removed: 0,
    });
  });

  it("a matched entry with no linked teacher counts matched + teacher-not-linked (information)", () => {
    // Since 2026-12-12 an unlinked teacher does not block, but the
    // header still counts it — including among matched entries.
    const counts = liveRoutineMatchCounts([
      { matchStatus: "matched", facultyShortForm: "BAH", facultyProfileId: null, batchNo: 60, section: "A", matchNotes: 'teacher "BAH" not linked yet' },
      {
        matchStatus: "matched",
        facultyShortForm: "SRC",
        facultyProfileId: null,
        batchNo: 60,
        section: "B",
        matchNotes: 'multiple faculty profiles share short form "SRC" — teacher not linked yet; an Admin must decide which one teaches this class',
      },
    ]);
    assert.deepEqual(counts, {
      total: 2,
      matched: 2,
      unknownCourse: 0,
      unknownFaculty: 1,
      missingBatchSection: 0,
      ambiguous: 1,
      removed: 0,
    });
  });

  it("counts follow a correction", () => {
    const before = liveRoutineMatchCounts([
      { matchStatus: "unknown_course", facultyShortForm: "ZZZ", facultyProfileId: null, batchNo: null, section: null },
    ]);
    assert.equal(before.unknownCourse, 1);
    assert.equal(before.unknownFaculty, 1);
    assert.equal(before.missingBatchSection, 1);
    // The same entry after correction: matched, all references resolved.
    const after = liveRoutineMatchCounts([
      { matchStatus: "matched", facultyShortForm: "BAH", facultyProfileId: "fp1", batchNo: 60, section: "A" },
    ]);
    assert.deepEqual(after, {
      total: 1,
      matched: 1,
      unknownCourse: 0,
      unknownFaculty: 0,
      missingBatchSection: 0,
      ambiguous: 0,
      removed: 0,
    });
  });

  it("an entry with no faculty short form is never an unknown faculty", () => {
    const counts = liveRoutineMatchCounts([
      { matchStatus: "missing_batch_section", facultyShortForm: null, facultyProfileId: null, batchNo: null, section: null },
    ]);
    assert.equal(counts.unknownFaculty, 0);
    assert.equal(counts.missingBatchSection, 1);
  });

  it("D8: a legacy ambiguous entry counts as ambiguous only — never as unknown faculty", () => {
    const counts = liveRoutineMatchCounts([
      { matchStatus: "ambiguous", facultyShortForm: "BAH", facultyProfileId: null, batchNo: 60, section: "A" },
    ]);
    assert.deepEqual(counts, {
      total: 1,
      matched: 0,
      unknownCourse: 0,
      unknownFaculty: 0,
      missingBatchSection: 0,
      ambiguous: 1,
      removed: 0,
    });
  });
});

describe("routine validation (synthetic)", () => {
  it("flags duplicates as warnings and invalid times as errors; clean data is publishable", () => {
    // Duplicate = same section double-booked: a conflict warning
    // since 2026-12-12, never a publish blocker.
    const dup = validateRoutineEntries([entry(), entry()]);
    assert.equal(dup.issues.filter((i) => i.type === "duplicate").length, 1);
    assert.equal(dup.issues.find((i) => i.type === "duplicate")?.severity, "warning");
    assert.equal(dup.errors, 0);
    assert.equal(dup.publishable, true);
    const badTime = validateRoutineEntries([entry({ startTime: "10:30", endTime: "09:00" })]);
    assert.equal(badTime.issues.filter((i) => i.type === "invalid_time").length, 1);
    const clean = validateRoutineEntries([entry(), entry({ slotIndex: 1, startTime: "10:30", endTime: "12:00" })]);
    assert.equal(clean.errors, 0);
    assert.equal(clean.publishable, true);
  });

  it("flags same-room and same-faculty overlaps; a joint class is NOT an overlap", () => {
    // Same room, same day/slot, DIFFERENT courses -> overlap_room.
    const room = validateRoutineEntries([
      entry({ courseShortForm: "AI", room: "503" }),
      entry({ batchNo: "61", batchLabel: "61 A", section: "A", courseShortForm: "DSP", room: "503" }),
    ]);
    assert.equal(room.issues.filter((i) => i.type === "overlap_room").length, 1);
    assert.equal(room.errors, 0);
    assert.equal(room.publishable, true, "room conflict is a warning");
    // Same faculty, same day/slot, different rooms/courses -> overlap_faculty.
    const fac = validateRoutineEntries([
      entry({ courseShortForm: "AI", room: "503", facultyShortForm: "BAH" }),
      entry({ batchNo: "61", batchLabel: "61 A", section: "A", courseShortForm: "DSP", room: "504", facultyShortForm: "BAH" }),
    ]);
    assert.equal(fac.issues.filter((i) => i.type === "overlap_faculty").length, 1);
    assert.equal(fac.errors, 0);
    assert.equal(fac.publishable, true, "teacher conflict is a warning");
    // Joint class: same course+room+faculty, split sections (58 B+I) -> no overlap.
    const joint = validateRoutineEntries([
      entry({ batchLabel: "58 B+I", section: "B" }),
      entry({ batchLabel: "58 B+I", section: "I" }),
    ]);
    assert.equal(joint.issues.filter((i) => i.type.startsWith("overlap")).length, 0);
    assert.equal(joint.publishable, true);
  });

  it("surfaces match flags as issues — unknown course blocks, unlinked/ambiguous teacher warns", () => {
    const r = validateRoutineEntries([
      { ...entry(), matchStatus: "unknown_course" },
      { ...entry({ slotIndex: 1, startTime: "10:30", endTime: "12:00" }), matchStatus: "unknown_faculty" },
      { ...entry({ slotIndex: 2, startTime: "12:00", endTime: "13:30" }), matchStatus: "ambiguous" },
    ]);
    assert.equal(r.issues.filter((i) => i.type === "unknown_course").length, 1);
    assert.equal(r.issues.find((i) => i.type === "unknown_course")?.severity, "error");
    assert.equal(r.issues.filter((i) => i.type === "unknown_faculty").length, 1);
    assert.equal(r.issues.find((i) => i.type === "unknown_faculty")?.severity, "warning");
    assert.match(r.issues.find((i) => i.type === "unknown_faculty")?.message ?? "", /not linked yet — this does not block publishing/);
    assert.equal(r.issues.filter((i) => i.type === "ambiguous").length, 1);
    assert.equal(r.issues.find((i) => i.type === "ambiguous")?.severity, "warning");
    assert.equal(r.publishable, false, "the unknown course still blocks");

    // Teacher warnings alone never block.
    const teacherOnly = validateRoutineEntries([
      { ...entry(), matchStatus: "unknown_faculty" },
      { ...entry({ slotIndex: 1, startTime: "10:30", endTime: "12:00" }), matchStatus: "ambiguous" },
    ]);
    assert.equal(teacherOnly.errors, 0);
    assert.equal(teacherOnly.warnings, 2);
    assert.equal(teacherOnly.publishable, true);
  });

  it("issue messages never leak the unresolved-<id> key", () => {
    // Re-validation from stored rows gives unresolved entries a
    // synthetic `unresolved-<id>` batch/section key (admin.server.ts)
    // so they are not false-reported as duplicates. Live 2026-12-11
    // that key leaked into an error the admin read: `unknown course
    // short form "AD&A" ( section unresolved-8c52a39d-…, Sunday
    // slot 1)`.
    const id = "8c52a39d-0452-4aa7-bc51-7d06a15d0b31";
    const r = validateRoutineEntries([
      {
        ...entry(),
        batchNo: `unresolved-${id}`,
        batchLabel: "",
        section: `unresolved-${id}`,
        matchStatus: "unknown_course",
      },
    ]);
    assert.equal(r.errors, 1);
    assert.ok(
      !r.issues.some((i) => i.message.includes("unresolved-")),
      JSON.stringify(r.issues),
    );
    assert.match(r.issues[0].message, /batch and section not resolved/);
  });

  it("summarizeIssueTypes breaks errors down by type and adds up to the total", () => {
    const r = validateRoutineEntries([
      { ...entry(), matchStatus: "unknown_course" },
      { ...entry({ slotIndex: 1, startTime: "10:30", endTime: "12:00" }), matchStatus: "unknown_course" },
      {
        ...entry({ batchNo: "61", batchLabel: "61 A", section: "A", facultyShortForm: "AAA" }),
        matchStatus: "matched",
      },
      {
        ...entry({ batchNo: "62", batchLabel: "62 A", section: "A", courseShortForm: "DSP", facultyShortForm: "BBB" }),
        matchStatus: "matched",
      },
    ]);
    // 2 unknown-course errors + 1 room-conflict warning (entries 1,
    // 3 and 4 share room 503, Sunday slot 1, with different courses).
    assert.equal(r.errors, 2);
    assert.equal(r.warnings, 1);
    const byType = summarizeIssueTypes(r.issues);
    assert.deepEqual(byType, [
      { type: "unknown_course", label: "unknown course", count: 2 },
    ]);
    assert.equal(
      byType.reduce((n, t) => n + t.count, 0),
      r.errors,
    );
    // Conflicts live in the warning breakdown.
    assert.deepEqual(summarizeIssueTypes(r.issues, "warning"), [
      { type: "overlap_room", label: "room conflict", count: 1 },
    ]);
  });

  it("conflictTypeSummaries keeps only the overlap groups, so the header and the error box agree", () => {
    const r = validateRoutineEntries([
      { ...entry(), matchStatus: "unknown_course" },
      { ...entry({ slotIndex: 1, startTime: "10:30", endTime: "12:00" }), matchStatus: "unknown_course" },
      {
        ...entry({ batchNo: "61", batchLabel: "61 A", section: "A", facultyShortForm: "AAA" }),
        matchStatus: "matched",
      },
      {
        ...entry({ batchNo: "62", batchLabel: "62 A", section: "A", courseShortForm: "DSP", facultyShortForm: "BBB" }),
        matchStatus: "matched",
      },
    ]);
    // The breakdown is 2 unknown-course errors + 1 room-conflict
    // warning; the header shows only the conflict part, from the
    // warning breakdown.
    assert.deepEqual(conflictTypeSummaries(summarizeIssueTypes(r.issues, "warning")), [
      { type: "overlap_room", label: "room conflict", count: 1 },
    ]);
    assert.deepEqual(conflictTypeSummaries([]), []);
    assert.deepEqual(
      conflictTypeSummaries([{ type: "unknown_course", label: "unknown course", count: 600 }]),
      [],
    );
  });
});

describe("publish completeness: removed entries and unfamiliar statuses (Part 3)", () => {
  it("a removed entry counts as removed only — never as unknown or missing", () => {
    const counts = liveRoutineMatchCounts([
      { matchStatus: "removed", facultyShortForm: "BAH", facultyProfileId: null, batchNo: null, section: null },
      { matchStatus: "matched", facultyShortForm: "BAH", facultyProfileId: "fp1", batchNo: 60, section: "A" },
    ]);
    assert.deepEqual(counts, {
      total: 2,
      matched: 1,
      unknownCourse: 0,
      unknownFaculty: 0,
      missingBatchSection: 0,
      ambiguous: 0,
      removed: 1,
    });
  });

  it("a stored status the matcher never produces is an error, not a silent pass", () => {
    const r = validateRoutineEntries([
      { ...entry(), matchStatus: "duplicate" },
      { ...entry({ slotIndex: 1, startTime: "10:30", endTime: "12:00" }), matchStatus: "matched" },
    ]);
    assert.equal(r.publishable, false);
    assert.equal(r.issues.filter((i) => i.type === "unmatched").length, 1);
  });
});

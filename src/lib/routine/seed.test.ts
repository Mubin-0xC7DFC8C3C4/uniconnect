/**
 * Routine auto-seeding (owner directive 2026-12-12): reading a
 * Routine PDF creates the academic structure it names — department
 * CSE, program BSc CSE, batches, sections, courses (code = title =
 * printed short form), offerings — idempotently, reusing existing
 * rows untouched. A teacher initial links to an offering only when
 * exactly one APPROVED faculty profile carries it; unlinked or
 * ambiguous teachers never block matching or publishing, and
 * double-booking conflicts are warnings a force publish can
 * override (audited).
 *
 * Synthetic data on a fresh PGLite, plus the real supplied Routine
 * PDF when present (skipped gracefully otherwise). No production
 * data, nothing published outside the throwaway DB.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import { extractRoutinePdf, type RoutineEntry } from "./extract.server.ts";
import { createRoutineDbFromPort, matchRoutineEntries } from "./match.server.ts";
import { seedRoutineAcademicStructure } from "./seed.server.ts";
import { validateRoutineEntries } from "./validate.server.ts";
import { publishRoutineImpl } from "./admin.server.ts";

const ROUTINE_PDF = "/home/hatch/workspace/user/files/CSE_DAY__Routine_-_Autumn_2026.pdf";
const ADMIN = "admin-1";

let t: TestPglite;
let db: DbPort;

function entry(over: Partial<RoutineEntry> = {}): RoutineEntry {
  return {
    batchNo: "60",
    batchLabel: "60 A",
    section: "A",
    studentCount: null,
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

async function tx<T>(fn: (txDb: DbPort) => Promise<T>): Promise<T> {
  return t.pg.transaction(async (txc) => {
    const txDb: DbPort = {
      query: async (text, params = []) =>
        (await txc.query(text, params)).rows as Record<string, unknown>[],
    };
    return fn(txDb);
  });
}

beforeEach(async () => {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified")
      values ('${ADMIN}','Admin','admin@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values ('${ADMIN}','platform_admin', null);
    insert into academic_sessions(id, name, term, year, status)
      values ('as1','Autumn 2026','Autumn',2026,'active');
    insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status)
      values ('up1','${ADMIN}','routine.pdf','routine-uploads/up1/routine.pdf','as1','extracted');
  `);
});

const seed = (entries: RoutineEntry[]) =>
  seedRoutineAcademicStructure(db, {
    uploadId: "up1",
    actorUserId: ADMIN,
    sessionId: "as1",
    entries,
  });

describe("routine auto-seeding", () => {
  it("creates department/program/batches/sections/courses/offerings; second run creates nothing and reuses the same ids", async () => {
    const entries = [
      entry(),
      entry({ section: "B", batchLabel: "60 B", slotIndex: 1, startTime: "10:30", endTime: "12:00" }),
      entry({ batchNo: "61", batchLabel: "61 A", courseShortForm: "AI Lab", rawCourse: "AI Lab", facultyShortForm: "ZZZ", rawFaculty: "ZZZ" }),
    ];
    const first = await seed(entries);
    assert.equal(first.departmentCreated, true);
    assert.equal(first.programCreated, true);
    assert.deepEqual(first.batches, { created: 2, reused: 0 });
    assert.deepEqual(first.sections, { created: 3, reused: 0 });
    assert.equal(first.courses.created, 2);
    assert.deepEqual(first.courses.createdShortForms, ["AI", "AI Lab"]);
    assert.deepEqual(first.courses.failed, []);
    assert.deepEqual(first.offerings, { created: 3, reused: 0, facultyLinked: 0 });
    assert.deepEqual(first.unlinkedTeacherInitials, ["BAH", "ZZZ"]);

    const idsBefore = await t.sql.query<{ id: string }>(
      `select id from courses union all select id from course_offerings union all select id from batches union all select id from sections order by id`,
    );

    const second = await seed(entries);
    assert.equal(second.departmentCreated, false);
    assert.equal(second.programCreated, false);
    assert.equal(second.departmentId, first.departmentId);
    assert.equal(second.programId, first.programId);
    assert.deepEqual(second.batches, { created: 0, reused: 2 });
    assert.deepEqual(second.sections, { created: 0, reused: 3 });
    assert.equal(second.courses.created, 0);
    assert.equal(second.courses.reused, 2);
    assert.deepEqual(second.courses.createdShortForms, []);
    assert.deepEqual(second.offerings, { created: 0, reused: 3, facultyLinked: 0 });

    const idsAfter = await t.sql.query<{ id: string }>(
      `select id from courses union all select id from course_offerings union all select id from batches union all select id from sections order by id`,
    );
    assert.deepEqual(idsAfter, idsBefore, "same row ids after re-seeding");

    // Shape of the seeded rows: ordinal batch names, upper sections,
    // course code=title=short form, owner credit rule (theory 3,
    // lab 1.5), lab typing.
    const batches = await t.sql.query<{ batch_no: number; name: string; status: string }>(
      `select batch_no, name, status from batches order by batch_no`,
    );
    assert.deepEqual(
      batches.map((b) => [Number(b.batch_no), b.name, b.status]),
      [
        [60, "60th", "active"],
        [61, "61st", "active"],
      ],
    );
    const courses = await t.sql.query<{ code: string; title: string; short_form: string; credit: unknown; type: string; department_id: string }>(
      `select code, title, short_form, credit, type, department_id from courses order by short_form`,
    );
    assert.deepEqual(
      courses.map((c) => [c.code, c.title, c.short_form, Number(c.credit), c.type, c.department_id === first.departmentId]),
      [
        ["AI", "AI", "AI", 3, "theory", true],
        ["AI Lab", "AI Lab", "AI Lab", 1.5, "lab", true],
      ],
    );
    const offerings = await t.sql.query<{ status: string; room: unknown; semester_id: unknown }>(
      `select status, room, semester_id from course_offerings`,
    );
    assert.ok(offerings.every((o) => o.status === "scheduled" && o.room === null && o.semester_id === null));

    // One audit row per run, with counts + created short forms +
    // unlinked initials + ids, and no PII fields.
    const audit = await t.sql.query<{ actor_user_id: string; metadata: Record<string, unknown> }>(
      `select actor_user_id, metadata from audit_logs where action = 'routine.academic_seeded' order by created_at`,
    );
    assert.equal(audit.length, 2);
    assert.equal(audit[0].actor_user_id, ADMIN);
    assert.deepEqual(
      (audit[0].metadata.courses as { createdShortForms: string[] }).createdShortForms,
      ["AI", "AI Lab"],
    );
    assert.deepEqual(audit[0].metadata.unlinkedTeacherInitials, ["BAH", "ZZZ"]);
    assert.equal(audit[0].metadata.departmentId, first.departmentId);
    assert.equal(audit[0].metadata.sessionId, "as1");
    await t.pg.close();
  });

  it("reuses an existing department/program/course untouched", async () => {
    await t.pg.exec(`
      insert into departments(id, name, code) values ('d-x','Computer Science','cse');
      insert into programs(id, department_id, name, code) values ('p-x','d-x','B.Sc. in CSE','BSC-CSE');
      insert into courses(id, code, title, short_form, credit, type, department_id)
        values ('c-ai','CSE-421','Artificial Intelligence','AI',3,'theory',null);
    `);
    const summary = await seed([entry(), entry({ courseShortForm: "DSP Lab", rawCourse: "DSP Lab", section: "B", batchLabel: "60 B" })]);
    assert.equal(summary.departmentId, "d-x", "found by upper(code)");
    assert.equal(summary.departmentCreated, false);
    assert.equal(summary.programId, "p-x");
    assert.equal(summary.programCreated, false);
    assert.equal(summary.courses.reused, 1);
    assert.deepEqual(summary.courses.createdShortForms, ["DSP Lab"]);
    const ai = await t.sql.query<{ code: string; title: string; credit: string; department_id: unknown }>(
      `select code, title, credit, department_id from courses where id = 'c-ai'`,
    );
    assert.equal(ai[0].code, "CSE-421");
    assert.equal(ai[0].title, "Artificial Intelligence");
    assert.equal(Number(ai[0].credit), 3);
    assert.equal(ai[0].department_id, null, "existing course untouched");
    await t.pg.close();
  });

  it("a course that cannot be seeded safely fails by name; the rest still seed and match", async () => {
    await t.pg.exec(`
      insert into courses(id, code, title, short_form) values
        ('c-xyz','XYZ','Some Other Course','OTHER'),
        ('c-ai-1','CSE-421','Artificial Intelligence','AI'),
        ('c-ai-2','CSE-422','AI duplicate','ai');
    `);
    const entries = [
      entry({ courseShortForm: "XYZ", rawCourse: "XYZ" }),
      entry({ courseShortForm: "AI", rawCourse: "AI", section: "B", batchLabel: "60 B" }),
      entry({ courseShortForm: "DSP", rawCourse: "DSP", section: "C", batchLabel: "60 C" }),
    ];
    const summary = await seed(entries);
    assert.deepEqual(summary.courses.createdShortForms, ["DSP"]);
    assert.equal(summary.courses.failed.length, 2);
    assert.match(summary.courses.failed.find((f) => f.shortForm === "XYZ")?.error ?? "", /already uses the code "XYZ"/);
    assert.match(summary.courses.failed.find((f) => f.shortForm === "AI")?.error ?? "", /multiple existing courses share the short form "AI"/);

    const { entries: matched, summary: matchSummary } = await matchRoutineEntries(
      entries,
      createRoutineDbFromPort(db),
      "as1",
      { programId: summary.programId },
    );
    // Failed courses stay unknown_course; the seeded one matches
    // (teacher BAH unlinked does not block).
    assert.equal(matched[0].matchStatus, "unknown_course");
    assert.equal(matched[1].matchStatus, "unknown_course", "ambiguous short form never picks a course");
    assert.equal(matched[2].matchStatus, "matched");
    assert.ok(matched[2].courseOfferingId);
    assert.equal(matchSummary.unknownFaculty, 3);
    await t.pg.close();
  });

  it("links an offering's teacher only for exactly one APPROVED profile; never overwrites", async () => {
    await t.pg.exec(`
      insert into "user"(id, name, email, "emailVerified") values
        ('u-bah','Bah','bah@e2e-test.example',true),
        ('u-src1','Src One','src1@e2e-test.example',true),
        ('u-src2','Src Two','src2@e2e-test.example',true),
        ('u-pen','Pending','pen@e2e-test.example',true),
        ('u-keep','Keep','keep@e2e-test.example',true);
      insert into faculty_profiles(id, user_id, short_form, approval_status) values
        ('fp-bah','u-bah','BAH','APPROVED'),
        ('fp-src1','u-src1','SRC','APPROVED'),
        ('fp-src2','u-src2','SRC','APPROVED'),
        ('fp-pen','u-pen','PEN','PENDING'),
        ('fp-keep','u-keep','KEEP','APPROVED');
    `);
    const entries = [
      entry(), // BAH -> linked
      entry({ section: "B", batchLabel: "60 B", facultyShortForm: "SRC", rawFaculty: "SRC" }), // ambiguous
      entry({ section: "C", batchLabel: "60 C", facultyShortForm: "PEN", rawFaculty: "PEN" }), // pending only
      entry({ section: "D", batchLabel: "60 D", facultyShortForm: "ZZZ", rawFaculty: "ZZZ" }), // unlinked
    ];
    const summary = await seed(entries);
    assert.equal(summary.offerings.facultyLinked, 1);
    assert.deepEqual(summary.ambiguousTeacherInitials, ["SRC"]);
    assert.deepEqual(summary.unlinkedTeacherInitials, ["PEN", "ZZZ"]);
    const offerings = await t.sql.query<{ name: string; faculty_profile_id: string | null }>(
      `select s.name, o.faculty_profile_id from course_offerings o join sections s on s.id = o.section_id order by s.name`,
    );
    assert.deepEqual(
      offerings.map((o) => [o.name, o.faculty_profile_id]),
      [
        ["A", "fp-bah"],
        ["B", null],
        ["C", null],
        ["D", null],
      ],
    );

    // Never overwrite: point section A's offering at another teacher,
    // re-seed with BAH, and the existing link stands.
    await t.pg.exec(`update course_offerings set faculty_profile_id = 'fp-keep' where faculty_profile_id = 'fp-bah'`);
    const again = await seed(entries);
    assert.equal(again.offerings.facultyLinked, 0);
    const kept = await t.sql.query<{ faculty_profile_id: string }>(
      `select o.faculty_profile_id from course_offerings o join sections s on s.id = o.section_id where s.name = 'A'`,
    );
    assert.equal(kept[0].faculty_profile_id, "fp-keep");
    await t.pg.close();
  });

  it("unlinked and ambiguous teachers publish; the printed initial is preserved", async () => {
    await t.pg.exec(`
      insert into "user"(id, name, email, "emailVerified") values
        ('u-src1','Src One','src1@e2e-test.example',true),
        ('u-src2','Src Two','src2@e2e-test.example',true);
      insert into faculty_profiles(id, user_id, short_form, approval_status) values
        ('fp-src1','u-src1','SRC','APPROVED'),
        ('fp-src2','u-src2','SRC','APPROVED');
    `);
    const entries = [
      entry({ facultyShortForm: "ZZZ", rawFaculty: "ZZZ" }),
      entry({ section: "B", batchLabel: "60 B", facultyShortForm: "SRC", rawFaculty: "SRC", slotIndex: 1, startTime: "10:30", endTime: "12:00" }),
    ];
    const seeded = await seed(entries);
    const { entries: matched, summary } = await matchRoutineEntries(
      entries,
      createRoutineDbFromPort(db),
      "as1",
      { programId: seeded.programId },
    );
    assert.equal(summary.matched, 2);
    assert.equal(summary.unknownFaculty, 1);
    assert.equal(summary.ambiguous, 1);
    assert.ok(matched.every((e) => e.facultyProfileId === null && e.courseOfferingId));
    assert.match(matched[0].matchNotes ?? "", /teacher "ZZZ" not linked yet/);
    assert.match(matched[1].matchNotes ?? "", /multiple faculty profiles share short form "SRC"/);

    const report = validateRoutineEntries(matched);
    assert.equal(report.errors, 0);
    assert.equal(report.publishable, true);

    for (const e of matched) {
      await db.query(
        `insert into routine_entries
           (routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room,
            batch_id, section_id, faculty_profile_id, course_short_form_raw, faculty_short_form_raw,
            match_status, match_notes)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        ["up1", e.courseOfferingId, e.dayOfWeek, e.startTime, e.endTime, e.room,
         e.batchId, e.sectionId, e.facultyProfileId, e.courseShortForm, e.facultyShortForm,
         e.matchStatus, e.matchNotes],
      );
    }
    const published = await publishRoutineImpl(ADMIN, "up1", { db, tx });
    assert.equal(published.versionNo, 1);
    assert.equal(published.entries, 2);
    assert.equal(published.forcePublished, false);
    const stored = await t.sql.query<{ faculty_short_form_raw: string; faculty_profile_id: unknown }>(
      `select faculty_short_form_raw, faculty_profile_id from routine_entries order by faculty_short_form_raw`,
    );
    assert.deepEqual(
      stored.map((r) => [r.faculty_short_form_raw, r.faculty_profile_id]),
      [
        ["SRC", null],
        ["ZZZ", null],
      ],
      "initials preserved on the published rows",
    );
    await t.pg.close();
  });

  it("real PDF shape: seed + match resolves every entry; only the 8 conflicts warn", { timeout: 120000 }, async (tt) => {
    if (!existsSync(ROUTINE_PDF)) {
      tt.skip("real Routine PDF not present");
      return;
    }
    const extraction = await extractRoutinePdf(ROUTINE_PDF);
    assert.equal(extraction.entries.length, 600);
    const seeded = await seed(extraction.entries);
    assert.deepEqual(seeded.courses.failed, []);
    assert.ok(seeded.courses.created > 0);
    assert.ok(seeded.offerings.created > 0);
    // Batches 58th..67th as printed.
    const batchNos = await t.sql.query<{ batch_no: number }>(
      `select batch_no from batches order by batch_no`,
    );
    assert.deepEqual(batchNos.map((b) => Number(b.batch_no)), [58, 59, 60, 61, 62, 63, 64, 65, 66, 67]);

    const { entries: matched, summary } = await matchRoutineEntries(
      extraction.entries,
      createRoutineDbFromPort(db),
      "as1",
      { programId: seeded.programId },
    );
    assert.equal(summary.total, 600);
    assert.equal(summary.matched, 600);
    assert.equal(summary.unknownCourse, 0);
    assert.equal(summary.missingBatchSection, 0);
    assert.equal(summary.unknownFaculty, 600, "no faculty accounts exist yet — information only");
    assert.ok(matched.every((e) => e.courseOfferingId));

    const report = validateRoutineEntries(matched);
    assert.equal(report.errors, 0, JSON.stringify(report.issues.filter((i) => i.severity === "error")));
    assert.equal(report.warnings, 8);
    assert.equal(report.issues.filter((i) => i.type === "overlap_room").length, 7);
    assert.equal(report.issues.filter((i) => i.type === "overlap_faculty").length, 1);
    assert.equal(report.publishable, true, "conflicts are warnings — force publish is allowed");

    // Re-seeding the same PDF creates nothing.
    const again = await seed(extraction.entries);
    assert.equal(again.courses.created, 0);
    assert.equal(again.offerings.created, 0);
    assert.equal(again.batches.created, 0);
    assert.equal(again.sections.created, 0);
    await t.pg.close();
  });
});

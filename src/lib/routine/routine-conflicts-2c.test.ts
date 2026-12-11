/**
 * Routine conflicts — the 8 known Autumn 2026 conflicts (Phase 2C §5).
 *
 * The real PDF re-verification (600 entries / 8 errors / publishable
 * false) is proven by `routine.test.ts` against the supplied PDF;
 * this file proves the PUBLISH-side behaviour on a synthetic replica
 * of exactly those 8 conflicts (same rooms, days, slots, courses and
 * faculty short forms as the Phase 1 final update §4), against a
 * throwaway PGlite with the REAL admin implementation:
 * - the replica validates to exactly 8 errors (7 × overlap_room +
 *   1 × overlap_faculty), publishable = false, and publish is
 *   refused (PUBLISH_BLOCKED);
 * - a joint class (same course + room + faculty across sections)
 *   is NOT an overlap — the exemption still applies;
 * - resolving each conflict with the Admin's two actions
 *   (change_room for the room conflicts, delete_entry for the
 *   faculty conflict) clears all 8 errors, after which publish
 *   succeeds and the entries carry the new routine_version_id;
 * - an `unknown_faculty` entry stays flagged and blocks publish
 *   until an Admin corrects its short form to a real faculty
 *   record — short forms are never guessed.
 *
 * Conflicts are NEVER auto-resolved: the only path to publishable is
 * an explicit Admin action per conflict (audited).
 * All data is synthetic. No production data.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import {
  correctRoutineEntryImpl,
  createRoutineUploadImpl,
  getRoutineUploadImpl,
  publishRoutineImpl,
  resolveRoutineConflictImpl,
  type RoutineStorage,
} from "./admin.server.ts";

const ADMIN = "admin-1";
let t: TestPglite;
let db: DbPort;

/** Transaction runner over the test PGLite (mirrors withTransaction). */
async function tx<T>(fn: (txDb: DbPort) => Promise<T>): Promise<T> {
  return t.pg.transaction(async (txc) => {
    const txDb: DbPort = {
      query: async (text, params = []) =>
        (await txc.query(text, params)).rows as Record<string, unknown>[],
    };
    return fn(txDb);
  });
}

function fakeStorage(): RoutineStorage {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(Buffer.from("%PDF-1.4 fake")), contentType: "application/pdf" }),
  };
}

/** One class in the replica. `course` is a key into COURSES below. */
interface ReplicaEntry {
  id: string;
  batch: number;
  section: string;
  day: number;
  start: string;
  end: string;
  room: string;
  faculty: string;
  course: string;
}

const COURSES: Record<string, { code: string; title: string; short: string }> = {
  CGIP: { code: "CSE-301", title: "Computer Graphics & Image Processing", short: "CG&IP" },
  BIC: { code: "CSE-302", title: "Bio-Inspired Computing", short: "BIC" },
  WEB: { code: "CSE-401", title: "Web + Project Lab", short: "WEB" },
  SP: { code: "CSE-402", title: "SP Lab", short: "SP" },
  CC: { code: "CSE-303", title: "Cloud Computing", short: "CC" },
  AI: { code: "CSE-421", title: "Artificial Intelligence", short: "AI" },
  TOC: { code: "CSE-304", title: "Theory of Computation", short: "TOC" },
  DSP: { code: "CSE-305", title: "DSP Lab", short: "DSP" },
  CP: { code: "CSE-306", title: "CP Lab", short: "CP" },
  CE: { code: "CSE-307", title: "Computer Engineering", short: "CE" },
};

/** The 8 conflicts, exactly as identified in the Phase 1 final update §4. */
const CONFLICT_ENTRIES: ReplicaEntry[] = [
  // #1 Mon slot 3 (12:00–13:30) room 503: 58 C+G CG&IP (SRC) vs 59 C+H BIC (NZR).
  { id: "c1a", batch: 58, section: "C", day: 1, start: "12:00", end: "13:30", room: "503", faculty: "SRC", course: "CGIP" },
  { id: "c1b", batch: 58, section: "G", day: 1, start: "12:00", end: "13:30", room: "503", faculty: "SRC", course: "CGIP" },
  { id: "c1c", batch: 59, section: "C", day: 1, start: "12:00", end: "13:30", room: "503", faculty: "NZR", course: "BIC" },
  { id: "c1d", batch: 59, section: "H", day: 1, start: "12:00", end: "13:30", room: "503", faculty: "NZR", course: "BIC" },
  // #2 Mon slot 5 (15:00–16:30) room 408: 60 C WEB (GMN) vs 66 D SP (AIA).
  { id: "c2a", batch: 60, section: "C", day: 1, start: "15:00", end: "16:30", room: "408", faculty: "GMN", course: "WEB" },
  { id: "c2b", batch: 66, section: "D", day: 1, start: "15:00", end: "16:30", room: "408", faculty: "AIA", course: "SP" },
  // #3 Mon slot 6 (16:30–18:00) room 408: same pair, next slot.
  { id: "c3a", batch: 60, section: "C", day: 1, start: "16:30", end: "18:00", room: "408", faculty: "GMN", course: "WEB" },
  { id: "c3b", batch: 66, section: "D", day: 1, start: "16:30", end: "18:00", room: "408", faculty: "AIA", course: "SP" },
  // #4 Tue slot 4 (13:30–15:00) room 205: 59 C+H CC (MBL) vs 60 A+B AI (RFZ).
  { id: "c4a", batch: 59, section: "C", day: 2, start: "13:30", end: "15:00", room: "205", faculty: "MBL", course: "CC" },
  { id: "c4b", batch: 59, section: "H", day: 2, start: "13:30", end: "15:00", room: "205", faculty: "MBL", course: "CC" },
  { id: "c4c", batch: 60, section: "A", day: 2, start: "13:30", end: "15:00", room: "205", faculty: "RFZ", course: "AI" },
  { id: "c4d", batch: 60, section: "B", day: 2, start: "13:30", end: "15:00", room: "205", faculty: "RFZ", course: "AI" },
  // #5 Tue slot 5 (15:00–16:30) room 502: 60 A+B TOC (RFZ) vs 60 D+E+F+G AI (BAH).
  { id: "c5a", batch: 60, section: "A", day: 2, start: "15:00", end: "16:30", room: "502", faculty: "RFZ", course: "TOC" },
  { id: "c5b", batch: 60, section: "B", day: 2, start: "15:00", end: "16:30", room: "502", faculty: "RFZ", course: "TOC" },
  { id: "c5c", batch: 60, section: "D", day: 2, start: "15:00", end: "16:30", room: "502", faculty: "BAH", course: "AI" },
  { id: "c5d", batch: 60, section: "E", day: 2, start: "15:00", end: "16:30", room: "502", faculty: "BAH", course: "AI" },
  { id: "c5e", batch: 60, section: "F", day: 2, start: "15:00", end: "16:30", room: "502", faculty: "BAH", course: "AI" },
  { id: "c5f", batch: 60, section: "G", day: 2, start: "15:00", end: "16:30", room: "502", faculty: "BAH", course: "AI" },
  // #6 Thu slot 5 (15:00–16:30) room 311: 58 D+H DSP (IMA) vs 62 A CP (AIA).
  { id: "c6a", batch: 58, section: "D", day: 4, start: "15:00", end: "16:30", room: "311", faculty: "IMA", course: "DSP" },
  { id: "c6b", batch: 58, section: "H", day: 4, start: "15:00", end: "16:30", room: "311", faculty: "IMA", course: "DSP" },
  { id: "c6c", batch: 62, section: "A", day: 4, start: "15:00", end: "16:30", room: "311", faculty: "AIA", course: "CP" },
  // #7 Thu slot 6 (16:30–18:00) room 311: same pair, next slot.
  { id: "c7a", batch: 58, section: "D", day: 4, start: "16:30", end: "18:00", room: "311", faculty: "IMA", course: "DSP" },
  { id: "c7b", batch: 58, section: "H", day: 4, start: "16:30", end: "18:00", room: "311", faculty: "IMA", course: "DSP" },
  { id: "c7c", batch: 62, section: "A", day: 4, start: "16:30", end: "18:00", room: "311", faculty: "AIA", course: "CP" },
  // #8 Sun slot 4 (13:30–15:00) faculty WIC: 61 D CE (E2) vs 61 G CE (E3).
  { id: "c8a", batch: 61, section: "D", day: 0, start: "13:30", end: "15:00", room: "E2", faculty: "WIC", course: "CE" },
  { id: "c8b", batch: 61, section: "G", day: 0, start: "13:30", end: "15:00", room: "E3", faculty: "WIC", course: "CE" },
  // Joint class (exemption control): 58 B+I DSP, same room + faculty + course — NOT an overlap.
  { id: "j1", batch: 58, section: "B", day: 0, start: "09:00", end: "10:30", room: "503", faculty: "SAS", course: "DSP" },
  { id: "j2", batch: 58, section: "I", day: 0, start: "09:00", end: "10:30", room: "503", faculty: "SAS", course: "DSP" },
];

async function seedCore() {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
  const batches = [...new Set(CONFLICT_ENTRIES.map((e) => e.batch))];
  const sections = [...new Map(CONFLICT_ENTRIES.map((e) => [`${e.batch}:${e.section}`, e])).values()];
  const facultyForms = [...new Set(CONFLICT_ENTRIES.map((e) => e.faculty))];
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${ADMIN}','Admin','admin@e2e-test.example', true)
      ${facultyForms.map((f, i) => `,('fac-${f.toLowerCase()}','Faculty ${f}','${f.toLowerCase()}@e2e-test.example', true)`).join("")};
    insert into admin_roles(user_id, role, university) values ('${ADMIN}','platform_admin', null);
    insert into faculty_profiles(id, user_id, short_form, approval_status)
      values ${facultyForms.map((f) => `('fp-${f.toLowerCase()}','fac-${f.toLowerCase()}','${f}','APPROVED')`).join(",")};
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values
      ${batches.map((b) => `('b${b}','p1',${b},'${b}th')`).join(",")};
    insert into sections(id, batch_id, name) values
      ${sections.map((e) => `('s${e.batch}${e.section}','b${e.batch}','${e.section}')`).join(",")};
    insert into academic_sessions(id, name, term, year, status) values ('as1','Autumn 2026','Autumn',2026,'active');
    insert into courses(id, code, title, short_form, credit) values
      ${Object.entries(COURSES).map(([k, c]) => `('co-${k}','${c.code}','${c.title}','${c.short}',3)`).join(",")};
    insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
      values ${[...new Map(CONFLICT_ENTRIES.map((e) => [`${e.course}:${e.batch}:${e.section}`, e])).values()]
        .map((e) => `('o-${e.course}-${e.batch}${e.section}','co-${e.course}','as1','b${e.batch}','s${e.batch}${e.section}')`)
        .join(",")};
  `);
}

async function seedUploadWith(entries: ReplicaEntry[]): Promise<string> {
  const { uploadId } = await createRoutineUploadImpl(
    ADMIN,
    { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
    { db, storage: fakeStorage() },
  );
  // The upload's session is set by extraction (Autumn 2026 -> as1);
  // these tests bypass extraction, so they link it directly.
  await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${uploadId}'`);
  for (const e of entries) {
    await t.pg.exec(
      `insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, faculty_profile_id, course_short_form_raw, faculty_short_form_raw, match_status)
       values ('${e.id}','${uploadId}','o-${e.course}-${e.batch}${e.section}',${e.day},'${e.start}','${e.end}','${e.room}','b${e.batch}','s${e.batch}${e.section}','fp-${e.faculty.toLowerCase()}','${COURSES[e.course].short}','${e.faculty}','matched')`,
    );
  }
  return uploadId;
}

describe("routine conflicts: the 8 known Autumn 2026 conflicts block publish until resolved", () => {
  beforeEach(seedCore);

  it("validates to exactly 8 errors (7 room + 1 faculty), publish refused; joint class exempt", async () => {
    const uploadId = await seedUploadWith(CONFLICT_ENTRIES);
    const preview = await getRoutineUploadImpl(ADMIN, uploadId, { db });
    assert.equal(preview.validation.total, CONFLICT_ENTRIES.length);
    assert.equal(preview.validation.errors, 8, JSON.stringify(preview.validation.issues, null, 1));
    assert.equal(preview.validation.issues.filter((i) => i.type === "overlap_room").length, 7);
    assert.equal(preview.validation.issues.filter((i) => i.type === "overlap_faculty").length, 1);
    assert.equal(preview.validation.warnings, 0);
    assert.equal(preview.validation.publishable, false);
    await assert.rejects(() => publishRoutineImpl(ADMIN, uploadId, { db, tx }), /PUBLISH_BLOCKED/);
    await t.pg.close();
  });

  it("resolving each conflict (change_room / delete_entry) clears all 8 errors and publish succeeds", async () => {
    const uploadId = await seedUploadWith(CONFLICT_ENTRIES);
    // Room conflicts: move EVERY entry of the first course in the
    // group to a fresh room (moving one section only would leave its
    // sibling section double-booked). Faculty conflict: remove one
    // of the two simultaneous WIC classes.
    const roomFixes: { ids: string[]; newRoom: string }[] = [
      { ids: ["c1a", "c1b"], newRoom: "901" },
      { ids: ["c2a"], newRoom: "902" },
      { ids: ["c3a"], newRoom: "903" },
      { ids: ["c4a", "c4b"], newRoom: "904" },
      { ids: ["c5a", "c5b"], newRoom: "905" },
      { ids: ["c6a", "c6b"], newRoom: "906" },
      { ids: ["c7a", "c7b"], newRoom: "907" },
    ];
    for (const fix of roomFixes) {
      for (const id of fix.ids) {
        const r = await resolveRoutineConflictImpl(ADMIN, { entryId: id, action: "change_room", newRoom: fix.newRoom, reason: "2C test: resolve double-booking" }, { db });
        assert.equal(r.action, "change_room");
      }
    }
    const del = await resolveRoutineConflictImpl(ADMIN, { entryId: "c8b", action: "delete_entry", reason: "2C test: remove duplicate WIC class" }, { db });
    assert.equal(del.action, "delete_entry");
    const preview = await getRoutineUploadImpl(ADMIN, uploadId, { db });
    assert.equal(preview.validation.errors, 0, JSON.stringify(preview.validation.issues, null, 1));
    assert.equal(preview.validation.publishable, true);
    const published = await publishRoutineImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published.versionNo, 1);
    assert.equal(published.entries, CONFLICT_ENTRIES.length - 1, "one entry was deleted");
    const linked = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from routine_entries where routine_upload_id = $1 and routine_version_id is not null`,
      [uploadId],
    );
    assert.equal(Number(linked[0].n), CONFLICT_ENTRIES.length - 1, "published entries carry routine_version_id");
    await t.pg.close();
  });
});

describe("routine matching: unknown faculty stays flagged and blocks publish until corrected", () => {
  beforeEach(seedCore);

  it("an unknown short form is never guessed; correcting it to a real faculty record unblocks publish", async () => {
    const { uploadId } = await createRoutineUploadImpl(
      ADMIN,
      { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
      { db, storage: fakeStorage() },
    );
    // The upload's session is set by extraction (Autumn 2026 -> as1);
    // these tests bypass extraction, so they link it directly.
    await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${uploadId}'`);
    await t.pg.exec(
      `insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, faculty_profile_id, course_short_form_raw, faculty_short_form_raw, match_status, match_notes)
       values ('u-1','${uploadId}','o-AI-60A',0,'09:00','10:30','503','b60','s60A',NULL,'AI','ZZZ','unknown_faculty','unknown faculty short form "ZZZ"'),
              ('u-2','${uploadId}','o-AI-60A',0,'10:30','12:00','503','b60','s60A','fp-sas','AI','SAS','matched',NULL)`,
    );
    let preview = await getRoutineUploadImpl(ADMIN, uploadId, { db });
    assert.equal(preview.validation.issues.filter((i) => i.type === "unknown_faculty").length, 1);
    assert.equal(preview.validation.publishable, false);
    await assert.rejects(() => publishRoutineImpl(ADMIN, uploadId, { db, tx }), /PUBLISH_BLOCKED/);
    // Correct the short form to a REAL faculty record (SAS exists in
    // faculty_profiles) — the matcher re-runs and the entry becomes
    // matched; a still-unknown value would stay flagged. The matcher
    // DB must be the test PGlite (the impl's default is the app's
    // getSql(), which has no tables in a bare test process).
    const { createSqlRoutineDb } = await import("./match.server.ts");
    const corrected = await correctRoutineEntryImpl(
      ADMIN,
      { entryId: "u-1", facultyShortForm: "SAS", reason: "2C test: correct short form" },
      { db, routineDb: createSqlRoutineDb(() => Promise.resolve(t.sql)) },
    );
    assert.equal(corrected.matchStatus, "matched");
    preview = await getRoutineUploadImpl(ADMIN, uploadId, { db });
    assert.equal(preview.validation.publishable, true);
    const published = await publishRoutineImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published.versionNo, 1);
    await t.pg.close();
  });
});

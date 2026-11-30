import type { Principal } from '../adapters/interfaces.ts';
import { notFound, validation } from '../domain/errors.ts';
import { formatHundredths as fmt, fromDb, parseHundredths } from '../domain/decimal.ts';
import type { Hundredths } from '../domain/decimal.ts';;
import { CATEGORIES } from '../domain/marks.ts';
import type { Category } from '../domain/marks.ts';;
import { oneOf } from '../domain/validation.ts';
import { ensureObject, newId } from '../util.ts';
import type { Deps } from './context.ts';
import { requireOwnedSectionCourse } from './guards.ts';
import { assertEditable, ensureSheet, maxFor, recomputeSheet } from './marksSheet.ts';

type ItemStatus = 'SUBMITTED' | 'NOT_SUBMITTED' | 'UNAVAILABLE';

/** Tab 1: every enrolled student x every synced coursework item, grouped by category. */
export async function getSubmissionsGrid(deps: Deps, p: Principal | null, courseId: string) {
  const { course } = await requireOwnedSectionCourse(deps, p, courseId);
  const roster = await deps.directory.listEnrolledStudents(course.batchRef, course.sectionRef);
  const items = await deps.db.all<any>('SELECT * FROM fac_coursework_items WHERE section_course_id = ? ORDER BY category, due_at, title', [courseId]);
  const subs = await deps.db.all<any>('SELECT s.* FROM fac_student_submissions s JOIN fac_coursework_items i ON i.id = s.coursework_item_id WHERE i.section_course_id = ?', [courseId]);
  const marks = await deps.db.all<any>('SELECT m.* FROM fac_submission_marks m JOIN fac_coursework_items i ON i.id = m.coursework_item_id WHERE i.section_course_id = ?', [courseId]);
  const subMap = new Map(subs.map((s) => [`${s.coursework_item_id}|${s.student_ref}`, s]));
  const markMap = new Map(marks.map((m) => [`${m.coursework_item_id}|${m.student_ref}`, m]));
  const mapping: any = await deps.db.get('SELECT classroom_course_name, google_connection_id FROM fac_classroom_mappings WHERE section_course_id = ?', [courseId]);
  const lastRun: any = await deps.db.get(`SELECT status, finished_at, stats, error FROM fac_sync_runs WHERE section_course_id = ? ORDER BY started_at DESC LIMIT 1`, [courseId]);
  const sheet: any = await deps.db.get('SELECT status FROM fac_marks_sheets WHERE section_course_id = ?', [courseId]);

  const students = roster.map((st) => {
    const cats = {} as Record<Category, { status: ItemStatus; submitted: number; total: number; items: any[] }>;
    for (const cat of CATEGORIES) {
      const its = items.filter((i) => i.category === cat).map((i) => {
        const s = subMap.get(`${i.id}|${st.studentRef}`); const m = markMap.get(`${i.id}|${st.studentRef}`);
        const status: ItemStatus = s ? s.status : 'UNAVAILABLE';
        return {
          itemId: i.id, title: i.title, maxPoints: fmt(fromDb(i.max_points)), status, submittedAt: s?.submitted_at ?? null,
          attachments: s ? JSON.parse(s.attachments) : [], marks: m ? fmt(fromDb(m.marks)) : null, source: s?.source ?? i.source,
        };
      });
      const submitted = its.filter((x) => x.status === 'SUBMITTED').length;
      const status: ItemStatus = its.length === 0 || its.every((x) => x.status === 'UNAVAILABLE') ? 'UNAVAILABLE' : submitted === its.length ? 'SUBMITTED' : 'NOT_SUBMITTED';
      cats[cat] = { status, submitted, total: its.length, items: its };
    }
    return { studentRef: st.studentRef, studentId: st.studentNumber, name: st.name, categories: cats };
  });
  return {
    classroom: {
      mapped: !!mapping, classroomCourseName: mapping?.classroom_course_name ?? null,
      lastSync: lastRun ? { status: lastRun.status, finishedAt: lastRun.finished_at, stats: lastRun.stats ? JSON.parse(lastRun.stats) : null, error: lastRun.error } : null,
      containsDemoData: items.some((i) => i.source === 'DEMO'),
    },
    items: items.map((i) => ({ id: i.id, title: i.title, category: i.category, categoryOverridden: i.category_overridden === true || i.category_overridden === 1, maxPoints: fmt(fromDb(i.max_points)), source: i.source })),
    categoryMaximums: { ASSIGNMENT: fmt(course.maxAssignment), PROJECT: fmt(course.maxProject), OTHERS: fmt(course.maxOthers) },
    students, locked: sheet?.status === 'SUBMITTED_TO_ADMIN',
  };
}

/** Inline marks save. Server-side checks: ownership, enrollment, item belongs to this course, 0 <= marks <= max, category total <= category max, sheet not locked. */
export async function saveMarks(deps: Deps, p: Principal | null, courseId: string, body: unknown) {
  const { principal, course } = await requireOwnedSectionCourse(deps, p, courseId);
  const b = ensureObject(body);
  if (!Array.isArray(b.entries) || b.entries.length === 0 || b.entries.length > 2000) throw validation('entries must be a non-empty array (max 2000)');
  const roster = await deps.directory.listEnrolledStudents(course.batchRef, course.sectionRef);
  const rosterRefs = new Set(roster.map((s) => s.studentRef));
  const now = deps.clock.now().toISOString();

  const result = await deps.db.transaction(async (tx) => {
    assertEditable(await ensureSheet(tx, courseId, now));
    const items = new Map((await tx.all<any>('SELECT * FROM fac_coursework_items WHERE section_course_id = ?', [courseId])).map((i) => [i.id as string, i]));
    const seen = new Set<string>();
    const pending = new Map<string, Hundredths | null>(); // `${item}|${student}` -> new value
    for (const [idx, raw] of (b.entries as unknown[]).entries()) {
      const e = ensureObject(raw);
      const item = typeof e.itemId === 'string' ? items.get(e.itemId) : undefined;
      if (!item) throw validation(`entries[${idx}]: coursework item does not belong to this course`); // also blocks other faculty's items
      if (typeof e.studentRef !== 'string' || !rosterRefs.has(e.studentRef)) throw validation(`entries[${idx}]: student is not enrolled in this section`);
      const key = `${item.id}|${e.studentRef}`;
      if (seen.has(key)) throw validation(`entries[${idx}]: duplicate entry for the same student and item`);
      seen.add(key);
      let v: Hundredths | null;
      try { v = parseHundredths(e.marks); } catch (err) { throw validation(`entries[${idx}].marks: ${(err as Error).message}`); }
      if (v !== null) {
        const itemMax = fromDb(item.max_points) ?? maxFor(course, item.category);
        if (v < 0 || v > itemMax) throw validation(`entries[${idx}].marks: must be between 0 and ${fmt(itemMax)}`);
      }
      pending.set(key, v);
    }
    // category total check (sum of the student's items in the category, after this request) <= configured category maximum
    const touched = new Set([...pending.keys()].map((k) => `${items.get(k.split('|')[0])!.category}|${k.split('|')[1]}`));
    for (const t of touched) {
      const [cat, student] = t.split('|') as [Category, string];
      let total = 0;
      for (const item of items.values()) {
        if (item.category !== cat) continue;
        const key = `${item.id}|${student}`;
        if (pending.has(key)) total += pending.get(key) ?? 0;
        else { const m: any = await tx.get('SELECT marks FROM fac_submission_marks WHERE coursework_item_id = ? AND student_ref = ?', [item.id, student]); total += fromDb(m?.marks) ?? 0; }
      }
      if (total > maxFor(course, cat)) throw validation(`Total ${cat.toLowerCase()} marks (${fmt(total)}) would exceed the maximum of ${fmt(maxFor(course, cat))}`);
    }
    for (const [key, v] of pending) {
      const [itemId, student] = key.split('|');
      if (v === null) await tx.run('DELETE FROM fac_submission_marks WHERE coursework_item_id = ? AND student_ref = ?', [itemId, student]);
      else await tx.run(`INSERT INTO fac_submission_marks(id,coursework_item_id,student_ref,marks,graded_by,updated_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(coursework_item_id, student_ref) DO UPDATE SET marks = excluded.marks, graded_by = excluded.graded_by, updated_at = excluded.updated_at`, [newId(), itemId, student, fmt(v), principal.userId, now]);
    }
    await recomputeSheet(tx, course, roster, now);
    return pending.size;
  });
  await deps.audit.write({ actorUserId: principal.userId, actorRole: principal.role, action: 'COURSEWORK_MARKS_SAVED', entityType: 'section_course', entityId: courseId, metadata: { count: result } });
  return { saved: result };
}

/** Faculty may correct the detected category or set max points for an item. Sync never overwrites an override. */
export async function updateCourseworkItem(deps: Deps, p: Principal | null, courseId: string, itemId: string, body: unknown) {
  const { principal, course } = await requireOwnedSectionCourse(deps, p, courseId);
  const b = ensureObject(body);
  const item: any = await deps.db.get('SELECT * FROM fac_coursework_items WHERE id = ? AND section_course_id = ?', [itemId, courseId]);
  if (!item) throw notFound('Coursework item not found');
  const category = b.category !== undefined ? oneOf(b.category, CATEGORIES, 'category') : (item.category as Category);
  let maxPoints = fromDb(item.max_points);
  if (b.maxPoints !== undefined) {
    try { maxPoints = parseHundredths(b.maxPoints); } catch (e) { throw validation(`maxPoints: ${(e as Error).message}`); }
    if (maxPoints !== null && (maxPoints < 0 || maxPoints > maxFor(course, category))) throw validation(`maxPoints must be between 0 and ${fmt(maxFor(course, category))}`);
  }
  const roster = await deps.directory.listEnrolledStudents(course.batchRef, course.sectionRef);
  const now = deps.clock.now().toISOString();
  await deps.db.transaction(async (tx) => {
    assertEditable(await ensureSheet(tx, courseId, now));
    await tx.run('UPDATE fac_coursework_items SET category = ?, category_overridden = ?, max_points = ? WHERE id = ?',
      [category, b.category !== undefined ? true : (item.category_overridden === true || item.category_overridden === 1), fmt(maxPoints), itemId]);
    await recomputeSheet(tx, course, roster, now);
  });
  await deps.audit.write({ actorUserId: principal.userId, actorRole: principal.role, action: 'COURSEWORK_ITEM_UPDATED', entityType: 'coursework_item', entityId: itemId, metadata: { category, maxPoints: fmt(maxPoints) } });
  return { id: itemId, category, maxPoints: fmt(maxPoints) };
}

/**
 * Student dashboard — server implementation.
 *
 * One server function composing the existing student impls (routine,
 * results, attendance, courses, notifications, published events /
 * notices, profile) over a single shared DbPort, so the dashboard
 * loads in one round trip instead of seven. This module invents no
 * data: every field comes from an existing impl, and the dashboard
 * page renders exactly what these impls return — including empty
 * states when the student has no enrollment, no published routine,
 * no published results, no attendance records and no notifications.
 *
 * No CGPA is computed or displayed here (Q-001): the results payload
 * carries `overallCgpa` only when the Admin-configured grading
 * policy exists, and the dashboard does not render it.
 */
import type { DbPort } from "../registration/register.server.ts";
import { requireActiveStudent } from "../registration/student-status.server.ts";
import { getMyRoutineImpl, type MyRoutine } from "../routine/student.server.ts";
import { getMyResultsImpl, type MyResults } from "../results/student.server.ts";
import { getMyAttendanceImpl, type MyAttendance } from "../attendance/student.server.ts";
import { getMyCoursesImpl, type MyCourses } from "../catalog/server.ts";
import { listNotifications, type NotificationRow } from "../notifications.server.ts";
import { listPublishedImpl, type PublicEventNews } from "../events-news/server.ts";
import { getMyProfileImpl, type MyProfile } from "./profile.server.ts";
import { ensureSelfEnrollment } from "../admin/enrollments.server.ts";

export type { DbPort, MyRoutine, MyResults, MyAttendance, MyCourses, NotificationRow, PublicEventNews, MyProfile };

async function resolveDb(deps: { db?: DbPort }): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

export interface MyDashboard {
  profile: MyProfile;
  routine: MyRoutine;
  results: MyResults;
  attendance: MyAttendance;
  courses: MyCourses;
  notifications: { notifications: NotificationRow[]; unreadCount: number };
  notices: PublicEventNews[];
  events: PublicEventNews[];
}

export async function getMyDashboardImpl(
  userId: string,
  deps: { db?: DbPort } = {},
): Promise<MyDashboard> {
  const db = await resolveDb(deps);
  await requireActiveStudent(userId, db);
  // Owner flow: the department + batch + section from sign-up
  // auto-determines the routine — enrol from the on-file selection
  // BEFORE composing, so a student approved before the structure /
  // routine was seeded sees their routine on this very load.
  // Already-enrolled students are skipped; an unresolved or missing
  // selection is swallowed (logged) inside and the dashboard renders
  // its honest empty states.
  await ensureSelfEnrollment(db, userId);
  const [profile, routine, results, attendance, courses, notifications, noticesRes, eventsRes] =
    await Promise.all([
      getMyProfileImpl(userId, { db }),
      getMyRoutineImpl(userId, { db }),
      getMyResultsImpl(userId, { db }),
      getMyAttendanceImpl(userId, { db }),
      getMyCoursesImpl(userId, { db }),
      listNotifications(db, userId, 6),
      listPublishedImpl("notice", { db }, 4),
      listPublishedImpl("event", { db }, 4),
    ]);
  return {
    profile,
    routine,
    results,
    attendance,
    courses,
    notifications,
    notices: noticesRes.items,
    events: eventsRes.items,
  };
}

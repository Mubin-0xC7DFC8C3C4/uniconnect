/** Thin typed client for the student attendance endpoint. */
import { getMyAttendance as getMyAttendanceFn, type MyAttendance } from "@/lib/attendance/attendance.functions";

export type { MyAttendance, MyAttendanceCourse, MyAttendanceHistoryRow } from "@/lib/attendance/attendance.functions";

export function fetchMyAttendance(): Promise<MyAttendance> {
  return getMyAttendanceFn();
}

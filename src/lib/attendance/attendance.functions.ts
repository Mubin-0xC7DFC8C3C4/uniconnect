/**
 * Client-safe `createServerFn` wrapper for student attendance.
 * Handler dynamically imports the server-only implementation.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type { MyAttendance } from "./student.server";

export type { MyAttendance, MyAttendanceCourse, MyAttendanceHistoryRow } from "./student.server";

export const getMyAttendance = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<MyAttendance> => {
    const { getMyAttendanceImpl } = await import("./student.server");
    return getMyAttendanceImpl(context.userId);
  });

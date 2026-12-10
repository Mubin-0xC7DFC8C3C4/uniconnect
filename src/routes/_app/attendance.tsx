import { createFileRoute } from "@tanstack/react-router";
import { AttendancePage } from "@/pages/attendance-page";

export const Route = createFileRoute("/_app/attendance")({
  head: () => ({ meta: [{ title: "My Attendance · UniConnect" }] }),
  component: AttendancePage,
});

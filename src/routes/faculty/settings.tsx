import { createFileRoute, redirect } from "@tanstack/react-router";
import { FacultySettingsPage } from "@/pages/faculty/faculty-settings-page";
import { getFacultyGate } from "@/lib/faculty/route-gate.functions";
import { SESSION_EXPIRED_LOGIN_HREF } from "@/lib/auth/session-expired";

/**
 * Route-level faculty guard (server-side, not component-only) — same
 * rule as `/faculty/dashboard` and the other faculty pages: a signed-in
 * faculty user (any approval state; the page itself renders by state —
 * a SUSPENDED requester must still see their pending deletion request,
 * so the page does NOT use `FacultyGate`). Signed-out visitors go to
 * `/login`; signed-in admins with no faculty profile go to `/admin`;
 * signed-in users with no faculty profile go to `/faculty/register`.
 *
 * No faculty shell exists (Phase 1 §1.5; Phases 2A–2F built none): the
 * page is a bare top-level route like the other faculty pages, with
 * its own small link row back to Dashboard / Attendance / Routine /
 * Result, and the dashboard links here — the minimal coherent thing,
 * not a whole new shell.
 */
export const Route = createFileRoute("/faculty/settings")({
  beforeLoad: async () => {
    const gate = await getFacultyGate();
    if (gate.decision === "login") throw redirect({ href: SESSION_EXPIRED_LOGIN_HREF });
    if (gate.decision === "admin") throw redirect({ to: "/admin" });
    if (gate.decision === "register") throw redirect({ to: "/faculty/register" });
  },
  head: () => ({ meta: [{ title: "Settings · Faculty · UniConnect" }] }),
  component: FacultySettingsPage,
});

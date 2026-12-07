import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { AppShell } from "@/components/shell/app-shell";
import { BootScreen } from "@/components/shell/boot-screen";
import { getSessionGate } from "@/lib/auth/session.functions";
import { classifyGate } from "@/lib/auth/session-gate";
import { SESSION_EXPIRED_LOGIN_HREF } from "@/lib/auth/session-expired";
import { useAppStore } from "@/lib/store";

/**
 * Route-level guard for every `/_app/*` page.
 *
 * The gate is a verified backend session check (`getSessionGate`, server
 * function): the visitor needs a Better Auth session AND an `active`
 * student profile. A signed-in non-active student (stale session — a
 * fresh sign-in is denied for unverified users) is redirected to
 * `/login`, where the login page signs the stale session out and shows
 * the specific denial; signed-out visitors to `/login`, and a signed-in
 * user with no student profile to `/register`.
 * An admin is NOT admitted to the student area at all — admins must not
 * open or navigate to any student's personal portal/dashboard, and must
 * not impersonate students — so an admin is sent back to `/admin`.
 * The old Zustand `signedIn` boolean is NOT consulted here — it is only
 * an in-memory cache of a backend-confirmed session (see `src/lib/store`)
 * and can never grant access on its own.
 *
 * Dev behaviour: with auth disabled and no DATABASE_URL the gate runs in
 * dev mode and allows, so the demo pages render exactly as before. With a
 * DATABASE_URL set but auth disabled it fails closed (redirect to /login).
 * If the gate lookup itself fails (network), fail closed to /login.
 */
export const Route = createFileRoute("/_app")({
  beforeLoad: async () => {
    let gate;
    try {
      gate = await getSessionGate();
    } catch {
      throw redirect({ to: "/login" });
    }
    const decision = classifyGate(gate, "student");
    if (decision === "login") throw redirect({ href: SESSION_EXPIRED_LOGIN_HREF });
    if (decision === "register") throw redirect({ to: "/register" });
    if (decision === "admin") throw redirect({ to: "/admin" });
  },
  component: AppLayout,
});

function AppLayout() {
  const hydrated = useAppStore((state) => state.hydrated);

  if (!hydrated) return <BootScreen />;

  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

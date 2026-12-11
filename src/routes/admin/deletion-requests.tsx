import { createFileRoute, redirect } from "@tanstack/react-router";
import { getSessionGate } from "@/lib/auth/session.functions";
import { classifyGate } from "@/lib/auth/session-gate";
import { adminAreaRedirect } from "@/lib/auth/gate-redirects";
import { AdminDeletionRequestsPage } from "@/pages/admin/admin-deletion-requests-page";

/**
 * Route-level admin guard (server-side, not component-only) — same
 * rule as `/admin` and `/admin/faculty`: requires a verified session
 * AND an `admin_roles` row. Signed-out visitors go to `/admin/login`;
 * a signed-in non-admin goes to `/admin/login`.
 * The decision itself additionally requires `platform_admin`
 * (enforced in `src/lib/admin/deletion-requests.server.ts`).
 */
export const Route = createFileRoute("/admin/deletion-requests")({
  beforeLoad: async () => {
    let gate;
    try {
      gate = await getSessionGate();
    } catch {
      throw redirect({ to: "/admin/login" });
    }
    const href = adminAreaRedirect(classifyGate(gate, "admin"));
    if (href) throw redirect({ href });
  },
  head: () => ({ meta: [{ title: "Deletion requests · Admin · UniConnect" }] }),
  component: AdminDeletionRequestsPage,
});

import { useEffect, type ReactNode } from "react";
import { authEnabled } from "./client";
import { loginRedirectForPath } from "./session-expired";

/**
 * App-wide client provider mounted once near the root (in `src/routes/__root.tsx`):
 *
 *   <AuthProvider><Outlet /></AuthProvider>
 *
 * Better Auth's React client (`@/lib/auth/client`) needs NO context provider —
 * its `useSession()` works standalone — so this is a passthrough today. It's
 * kept as the single, stable mount point for any future client-side providers
 * (e.g. a toast or theme provider) without churning the root shell.
 *
 * It also owns the Back/Forward-cache revalidation (BUG 2, 2026-12-07):
 * when the browser restores a page from bfcache, no navigation runs and
 * the route guards never re-check the session — a logged-out visitor
 * would see the stale protected page. On a persisted restore, ask the
 * server whether the session still exists; if it does not, and the
 * restored page is not public, leave for the login page. The
 * "session expired" notice is shown ONLY when the session genuinely
 * expired (`sessionExpired` on the gate — a credential was presented
 * but no longer resolves); a restore after a deliberate logout goes
 * to the plain login page with no notice (owner directive 2026-12-12).
 * A live session means the restore is legitimate, so nothing happens
 * — authenticated Back navigation keeps working exactly as before. A
 * failed check reloads the page so the guards run on a fresh boot
 * instead of trusting stale DOM.
 * (The `no-store` header in `server/middleware/security-headers.ts` is
 * the first layer: it keeps the browser from keeping the page for
 * bfcache at all. This is the second layer, for restores that still
 * happen — e.g. responses served before the header shipped, or a
 * browser that restores despite it.)
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (!event.persisted) return;
      if (!authEnabled) return;
      void (async () => {
        try {
          const { getSessionGate } = await import("./session.functions");
          const gate = await getSessionGate();
          if (gate.signedIn) return;
          const target = loginRedirectForPath(
            window.location.pathname,
            gate.sessionExpired ?? false,
          );
          if (target) window.location.href = target;
        } catch {
          window.location.reload();
          return;
        }
      })();
    }
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  return <>{children}</>;
}

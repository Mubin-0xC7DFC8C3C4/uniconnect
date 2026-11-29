/**
 * Live-preview sign-in popup — REMOVED 2026-11-28 (see `docs/GROK_REMOVAL.md`).
 *
 * The Grok broker OAuth flow (Google/X via `/auth/popup`) is gone: the shared
 * live-preview client secret was committed to the public repo and the broker
 * federation was removed from production auth. This module is kept as a stub
 * ONLY because the Vite `authPopupPlugin` in `vite.config.ts` still loads it
 * in dev (`apply: "serve"`) — deleting the file would turn every `/auth/popup`
 * hit into a 500 instead of a clean 410. The handler refuses every request;
 * no OAuth is initiated, no token is ever issued here.
 *
 * Removing the `authPopupPlugin` from `vite.config.ts` is a separate cleanup
 * (that file is outside the Grok-removal ownership); until then this stub is
 * the fail-closed behaviour.
 */
export async function handleAuthPopupRequest(
  _request: Request,
): Promise<Response> {
  return new Response(
    "Grok sign-in was removed — sign in with email and password instead.",
    {
      status: 410,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

import { createMiddleware } from "@tanstack/react-start";

/**
 * Request middleware that plumbs the Worker `ExecutionContext.waitUntil`
 * into the server-function context (coordinator, 2026-11-28 — the
 * `waitUntil` wiring Stream C documented in `docs/OUTBOX_LIFECYCLE.md`
 * §1 but could not land from its own stream).
 *
 * Why this exists: in this stack (TanStack Start on Nitro
 * `cloudflare_module`), `waitUntil` lives only on the incoming web
 * `Request` (Nitro's `augmentReq` sets `req.waitUntil`). A
 * `createServerFn` handler and a `type: 'function'` middleware (e.g.
 * `authMiddleware`) never see that Request — but a `type: 'request'`
 * middleware does: its server fn receives `{ request, … }`. This
 * middleware reads `waitUntil` off the Request (via
 * `getRequestWaitUntil`, which returns `null` on the dev server / Node
 * / any caller that never had a Request) and puts it in the
 * server-function context as `context.waitUntil`, so handlers that do
 * background work after the response (the post-decision outbox drain)
 * can attach to it instead of fire-and-forgetting.
 *
 * Attach it to a server function BEFORE the function middleware that
 * needs the value, e.g.:
 *
 *   .middleware([waitUntilMiddleware, authMiddleware])
 *
 * Handlers read `context.waitUntil` (`WaitUntilFn | null`); `null`
 * means "fire-and-forget, best effort" — never an error. The drain
 * itself (`drainOutboxInBackground`) treats a missing `waitUntil` as
 * best-effort and never loses mail: rows stay queued and the reaper
 * retries them on the next drain.
 *
 * The `email-worker.server` import is dynamic inside `.server()` on
 * purpose: this file is imported by client-facing server-function
 * modules, and `*.server` modules must never load in the browser.
 */
export const waitUntilMiddleware = createMiddleware({ type: "request" }).server(
  async ({ request, next }) => {
    // Explicit `.ts` extension, matching the `await import("../db.ts")`
    // pattern in `register.server.ts` / `resubmit.server.ts`: the
    // extensionless `@/…` form only resolves under Vite, and this
    // middleware is unit-tested under plain `node --test`.
    const { getRequestWaitUntil } = await import("./email-worker.server.ts");
    const waitUntil = getRequestWaitUntil(request);
    return next({ context: { waitUntil } });
  },
);

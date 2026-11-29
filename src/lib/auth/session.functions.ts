/**
 * Client-safe `createServerFn` wrapper for the session gate.
 *
 * `getSessionGate` must NOT use `authMiddleware`: it has to answer "signed
 * out" instead of throwing 401, so route guards can redirect. It does need
 * the live-preview bearer token forwarded (partitioned iframe cookies), so
 * it carries its own minimal middleware that forwards the bearer context
 * and nothing else — the same client hook `authMiddleware` uses, without
 * its `requireUserId` server step. The handler dynamically imports
 * `./session.server` (server-only; the client bundle must never include it).
 */
import { createMiddleware, createServerFn } from "@tanstack/react-start";
import type { SessionGate } from "./session-gate";

export type { SessionGate } from "./session-gate";

/** Forwards the preview bearer token; performs no authentication itself. */
const sessionContextMiddleware = createMiddleware({ type: "function" })
  .client(async ({ next }) => {
    const { getBearerToken } = await import("./client");
    return next({ sendContext: { bearerToken: getBearerToken() ?? undefined } });
  })
  .server(async ({ next, context }) => {
    const bearerToken = (context as { bearerToken?: string }).bearerToken;
    return next({ context: { bearerToken } });
  });

/**
 * Resolve the current visitor's session gate: signed-in state, student
 * profile status, and admin role — or the dev-mode / signed-out shapes.
 * Never throws for a signed-out visitor (guards branch on the result).
 */
export const getSessionGate = createServerFn({ method: "GET" })
  .middleware([sessionContextMiddleware])
  .handler(async ({ context }): Promise<SessionGate> => {
    // Same-site check (Wave 1 follow-up): a GET that answers with the
    // visitor's session/profile/admin state. assertSameSiteRequest passes
    // same-origin, `none`, header-less, and top-level-GET requests, so it
    // cannot throw for a signed-out same-origin user; it only rejects
    // scripted cross-site reads of session state.
    const { assertSameSiteRequest } = await import("./isolation.server");
    assertSameSiteRequest();
    const { getSessionGateImpl } = await import("./session.server");
    return getSessionGateImpl(context.bearerToken);
  });

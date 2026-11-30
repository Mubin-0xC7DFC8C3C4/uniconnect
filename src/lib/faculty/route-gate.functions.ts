/**
 * Client-safe `createServerFn` wrapper for the faculty route gate.
 *
 * `getFacultyGate` must NOT use `authMiddleware`: it has to answer a
 * decision instead of throwing 401, so route guards can redirect. It
 * does need the live-preview bearer token forwarded (partitioned
 * iframe cookies), so it carries its own minimal middleware that
 * forwards the bearer token and nothing else — the same client hook
 * `authMiddleware` uses, without its `requireUserId` server step
 * (same pattern as `src/lib/auth/session.functions.ts`). The handler
 * dynamically imports `./route-gate.server` (server-only; the client
 * bundle must never include it).
 */
import { createMiddleware, createServerFn } from "@tanstack/react-start";
import type { FacultyGateResult } from "./route-gate.server.ts";

export type { FacultyGateDecision, FacultyGateResult } from "./route-gate.server.ts";

/** Forwards the preview bearer token; performs no authentication itself. */
const sessionContextMiddleware = createMiddleware({ type: "function" })
  .client(async ({ next }) => {
    const { getBearerToken } = await import("../auth/client.ts");
    return next({ sendContext: { bearerToken: getBearerToken() ?? undefined } });
  })
  .server(async ({ next, context }) => {
    const bearerToken = (context as { bearerToken?: string }).bearerToken;
    return next({ context: { bearerToken } });
  });

/**
 * Resolve the current visitor's faculty gate decision: signed-in
 * state, admin role, and faculty approval status — or the dev-mode /
 * signed-out shapes. Never throws for a signed-out visitor (guards
 * branch on the result).
 */
export const getFacultyGate = createServerFn({ method: "GET" })
  .middleware([sessionContextMiddleware])
  .handler(async ({ context }): Promise<FacultyGateResult> => {
    const { assertSameSiteRequest } = await import("../auth/isolation.server");
    assertSameSiteRequest();
    const { getFacultyGateImpl } = await import("./route-gate.server");
    return getFacultyGateImpl(
      (context as { bearerToken?: string }).bearerToken,
    );
  });

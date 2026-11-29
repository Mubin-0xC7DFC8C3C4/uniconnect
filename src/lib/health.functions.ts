/**
 * Client-safe `createServerFn` wrapper for the read-only health check.
 *
 * This file is the ONLY module client code may import for health: it
 * contains no server-only imports — only `createServerFn`, and the
 * implementation is dynamically imported inside the handler (the same
 * pattern as `src/lib/admin/review.functions.ts` and
 * `src/lib/app-data/readiness.ts`).
 *
 * The endpoint is intentionally PUBLIC (no auth middleware): a health
 * check that requires a session cannot tell an operator the site is down
 * before anyone can sign in. That is safe ONLY because the report
 * contains no secrets and no environment values — presence booleans and
 * fixed detail strings (see `./health.server.ts`, and the test that
 * asserts no secret value appears in the output).
 *
 * WIRING (not done here — route files are outside Stream D's ownership):
 * import `getHealth` from a route (e.g. a future
 * `src/routes/api/health.ts` file route, or an admin "system status"
 * call) and return its result. Until a route imports it, this function
 * is registered but unserved; see `docs/HEALTH_MONITORING.md`.
 */
import { createServerFn } from "@tanstack/react-start";
import type { HealthReport } from "./health.server.ts";

export type { HealthCheck, HealthCheckState, HealthReport, HealthStatus } from "./health.server.ts";

export const getHealth = createServerFn({ method: "GET" }).handler(
  async (): Promise<HealthReport> => {
    const { checkHealth } = await import("./health.server.ts");
    const { dbSource, getSql } = await import("@/lib/db");
    const sql = await getSql();
    return checkHealth({
      env: process.env,
      dbSource,
      pingDb: () => sql.query("select 1").then(() => undefined),
    });
  },
);

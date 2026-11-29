/**
 * GET /api/health — public, unauthenticated health report.
 *
 * Wiring for `src/lib/health.server.ts` (`checkHealth`) + the live DB
 * probe (`select 1` via `@/lib/db`), following the design in
 * `docs/HEALTH_MONITORING.md`. The route is intentionally PUBLIC (no
 * session gate): a health check that requires a session cannot tell an
 * operator the site is down before anyone can sign in. That is safe
 * ONLY because the report contains no secrets and no environment
 * values — presence booleans and fixed detail strings, with secret
 * redaction on the one path (DB error text) where external text enters
 * the report. The route-level test asserts no secret value appears in
 * the served report.
 *
 * HTTP STATUS: `ok` -> 200; `degraded` and `down` -> 503. `degraded`
 * means "serving but not production-ready" (a required service is
 * unconfigured, or a dev-only fallback is active in production) and
 * per `docs/HEALTH_MONITORING.md` that IS an incident in production,
 * so a deploy gate or uptime monitor must be able to tell from the
 * status code alone. The body always carries the full report, so a
 * reader can distinguish `down` (database) from `degraded` (config).
 *
 * No caching: `Cache-Control: no-store` — a stale `ok` served after a
 * failure would hide an outage.
 *
 * The handler logic lives in `handleHealthRequest` (exported for
 * tests) so the route file itself stays a thin wiring layer; the
 * handler takes injectable deps and only touches the live DB when the
 * caller does not supply a probe.
 */
import { createFileRoute } from "@tanstack/react-router";
import type {
  CheckHealthDeps,
  DbSource,
  HealthReport,
  HealthStatus,
} from "@/lib/health.server.ts";

/** HTTP status for a health report: only `ok` is a 200. */
export function healthHttpStatus(status: HealthStatus): number {
  return status === "ok" ? 200 : 503;
}

export type HealthRequestDeps = {
  /** Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Defaults to the live `@/lib/db` source. */
  dbSource?: DbSource;
  /** Live DB probe. Defaults to `select 1` via `@/lib/db`. */
  pingDb?: () => Promise<void>;
  /** Defaults to the real `checkHealth`. Injectable for tests. */
  checkHealthImpl?: (deps: CheckHealthDeps) => Promise<HealthReport>;
};

/**
 * Build one health report and its HTTP status. Never throws for a
 * failed probe — a failed probe is data (`status: "down"`, HTTP 503),
 * not an exception. Never includes any environment value in the
 * report (see `checkHealth`).
 */
export async function handleHealthRequest(
  deps: HealthRequestDeps = {},
): Promise<{ httpStatus: number; report: HealthReport }> {
  const check =
    deps.checkHealthImpl ?? (await import("@/lib/health.server.ts")).checkHealth;
  let dbSource = deps.dbSource;
  let pingDb = deps.pingDb;
  if (dbSource === undefined || pingDb === undefined) {
    const { dbSource: liveSource, getSql } = await import("@/lib/db");
    const sql = await getSql();
    dbSource ??= liveSource;
    pingDb ??= () => sql.query("select 1").then(() => undefined);
  }
  const report = await check({
    env: deps.env ?? process.env,
    dbSource,
    pingDb,
  });
  return { httpStatus: healthHttpStatus(report.status), report };
}

export const Route = createFileRoute("/api/health")({
  server: {
    handlers: {
      GET: async ({ request }: { request: Request }) => {
        const { httpStatus, report } = await handleHealthRequest();
        // G9 opportunistic outbox drain (see `src/lib/email-worker.server.ts`):
        // fire-and-forget, never awaited, never allowed to delay or fail
        // this response. The keep-warm cron hits this route every 10
        // minutes, so a decision email whose decision-time drain died is
        // picked up within ~10 minutes with no admin action.
        void triggerOpportunisticOutboxDrain(request);
        return Response.json(report, {
          status: httpStatus,
          headers: { "Cache-Control": "no-store" },
        });
      },
    },
  },
});

/**
 * Start one opportunistic outbox drain (G9). Best-effort only: any
 * failure to start the drain is logged and swallowed — the health
 * response is never affected. `request.waitUntil` (attached by Nitro's
 * Cloudflare handler) is passed through when present so the runtime
 * keeps the drain alive after the response; without it the drain is
 * plain fire-and-forget and the rows stay `queued` for the next trigger.
 */
async function triggerOpportunisticOutboxDrain(
  request: Request,
): Promise<void> {
  try {
    const { getRequestWaitUntil, maybeDrainOutboxOpportunistically } =
      await import("@/lib/email-worker.server.ts");
    maybeDrainOutboxOpportunistically({
      waitUntil: getRequestWaitUntil(request),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[health] opportunistic outbox drain trigger failed (health unaffected): ${message.slice(0, 200)}`,
    );
  }
}

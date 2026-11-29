/**
 * Read-only health check (server-only logic, no framework imports).
 *
 * Design contract (Stream D):
 * - The report NEVER contains a secret or any environment value — only
 *   presence booleans and fixed detail strings. A test asserts this.
 * - A service is reported `verified: true` ONLY when a live probe
 *   succeeded. Configuration presence alone reports `configured: true`
 *   with `verified: false` and state `"configured"` — never `"ok"`.
 *   The ONLY live probe this module performs is the database `select 1`
 *   (injected by the caller); storage, email, Gemini and auth are
 *   configuration-presence checks by design:
 *   - calling Gemini from a health check would burn free-tier quota and
 *     is not a health signal the app needs per request;
 *   - sending a probe email would spam a real inbox;
 *   - R2 has no cheap read-only probe that proves the *write* path.
 * - Overall status:
 *   - `"down"` — the database probe failed (or timed out). Nothing else
 *     can be trusted while the DB is unreachable.
 *   - `"degraded"` — the DB is reachable (or unprobed) but the deployment
 *     is not production-ready: a required service is unconfigured, a
 *     dev-only fallback is active in production (PGLite DB, local
 *     storage, log-only email), or a check errored.
 *   - `"ok"` — the database probe succeeded AND every required service
 *     is configured. Individual non-DB checks are still only
 *     `"configured"`, never verified — see above.
 * - Gemini has a fourth, non-degrading state: `"disabled"`. Production
 *   (owner decision 2026-11-29) runs with automated Gemini verification
 *   intentionally OFF (`GEMINI_ID_VERIFICATION_ENABLED=false`, no
 *   `GEMINI_API_KEY`) — real student ID verification is MANUAL university
 *   review. An intentionally disabled Gemini must NOT make a valid
 *   deployment unhealthy, so `"disabled"` is excluded from the degraded
 *   computation. When the gate is ON, the old fail-closed rule applies:
 *   no key -> `"not_configured"` -> degraded.
 *
 * The caller (see `./health.functions.ts`) injects the DB probe. Pure
 * callers (tests, scripts) pass a fake probe or none at all.
 */

export type HealthCheckState =
  | "ok"
  | "configured"
  | "not_configured"
  | "error"
  /**
   * Intentionally disabled by the operator — NOT a failure. Only Gemini
   * uses this state (gate off, see below); a "disabled" check never
   * degrades the overall status.
   */
  | "disabled";

export interface HealthCheck {
  /** "ok" only after a live probe; "configured" = present, not probed. */
  state: HealthCheckState;
  /** The required configuration for this check is present. */
  configured: boolean;
  /** A live probe of this service succeeded in this check. */
  verified: boolean;
  /** Fixed wording only — never contains an env value. */
  detail: string;
}

export type HealthStatus = "ok" | "degraded" | "down";
export type DbSource = "postgres" | "pglite" | "unknown";

export interface HealthReport {
  status: HealthStatus;
  checkedAt: string;
  /** "postgres" when DATABASE_URL is set, "pglite" fallback otherwise. */
  dbSource: DbSource;
  environment: string;
  checks: {
    database: HealthCheck;
    storage: HealthCheck;
    email: HealthCheck;
    gemini: HealthCheck;
    auth: HealthCheck;
  };
}

export type EnvLike = Record<string, string | undefined>;

export interface CheckHealthDeps {
  env?: EnvLike;
  /** "postgres" | "pglite" (as reported by `@/lib/db`); "unknown" if unset. */
  dbSource?: DbSource;
  /**
   * Live DB probe. When provided it MUST run a cheap read-only query
   * (the functions wrapper passes `select 1`). When omitted the
   * database check reports configuration presence only.
   */
  pingDb?: () => Promise<void>;
  /** Probe timeout in ms (default 5000). A timeout is a probe failure. */
  probeTimeoutMs?: number;
  /**
   * Test override for the production-build signal (see
   * `isProductionEnvironment`). Production callers never pass this —
   * the build flag is read at call time.
   */
  prodBuild?: boolean;
  now?: Date;
}

export interface ProductionDetectionOptions {
  /**
   * Test override for the production-build signal (`import.meta.env.PROD`).
   * Production code never passes this — it is read from the build at call
   * time. Tests pass it explicitly because plain `node --test` has no
   * `import.meta.env` and therefore can never observe a production build.
   */
  prodBuild?: boolean;
}

/**
 * Single shared "is this production?" predicate (G5 decision — see
 * `docs/ENVIRONMENT_DETECTION.md`). G4 (`src/lib/db.ts`) and G5
 * (`storage.server.ts`, `email.server.ts`, this module) MUST agree, so
 * they all call this one function instead of each reading `NODE_ENV`
 * their own way.
 *
 * Production is true when EITHER:
 * - `NODE_ENV=production` is set explicitly (the deployed app gets
 *   this from the Render dashboard env vars — `NODE_ENV=production`
 *   is set in `render.yaml`), OR
 * - `NODE_ENV` is UNSET and the code is running from a production
 *   build (`import.meta.env.PROD`, baked in by Vite at build time).
 *   An unset `NODE_ENV` in a deployed build must NEVER silently mean
 *   "development" — that is the hole G5 closes: the refusals below
 *   (local storage, log-only email, PGLite fallback) all key off this
 *   predicate, so a missing var can never re-open a dev-only path.
 *
 * An EXPLICIT non-production `NODE_ENV` (e.g. `development`) is
 * honoured even in a production build — it is an operator's deliberate
 * opt-out, not a missing configuration. Local `vite preview` of a
 * production build therefore fail-closes unless the operator sets
 * `NODE_ENV=development` (or `DATABASE_URL` + real drivers) explicitly.
 */
export function isProductionEnvironment(
  env: EnvLike = {},
  opts: ProductionDetectionOptions = {},
): boolean {
  const nodeEnv = env.NODE_ENV?.trim();
  if (nodeEnv === "production") return true;
  if (nodeEnv) return false;
  return isProductionBuild(opts.prodBuild);
}

/**
 * True when the code is running from a production Vite bundle. Same
 * guarded read as `src/lib/demo-data.ts`: `import.meta.env` does not
 * exist under plain Node (`node --test`), so the optional chain keeps
 * this importable there. In a Vite production bundle the define plugin
 * replaces `import.meta.env` with the baked env object (`PROD: true`);
 * under `vite dev` `PROD` is `false`.
 */
function isProductionBuild(prodBuildOverride?: boolean): boolean {
  if (typeof prodBuildOverride === "boolean") return prodBuildOverride;
  const viteProd =
    typeof import.meta !== "undefined"
      ? (import.meta as unknown as { env?: Record<string, unknown> }).env
          ?.PROD
      : undefined;
  return viteProd === true;
}

function isSet(env: EnvLike, key: string): boolean {
  const value = env[key]?.trim();
  return Boolean(value);
}

/** Env keys whose values are secrets and must never appear in a report. */
const SECRET_ENV_KEYS = [
  "DATABASE_URL",
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "RESEND_API_KEY",
  "BREVO_API_KEY",
  "GEMINI_API_KEY",
  "BETTER_AUTH_SECRET",
  "SUPABASE_SECRET_KEY",
] as const;

/**
 * Defence in depth: the database error detail echoes probe error text,
 * and a verbose driver error could in principle contain a credential
 * (a connection string, a key). Strip every known secret value from
 * external text before it enters the report.
 */
function redactSecrets(text: string, env: EnvLike): string {
  let redacted = text;
  for (const key of SECRET_ENV_KEYS) {
    const value = env[key]?.trim();
    if (value && value.length >= 8) redacted = redacted.split(value).join("[redacted]");
  }
  return redacted;
}

function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    }),
    new Promise<void>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`database probe timed out after ${ms} ms`)),
        ms,
      );
    }),
  ]);
}

const ok = (detail: string): HealthCheck => ({
  state: "ok",
  configured: true,
  verified: true,
  detail,
});

const configured = (detail: string): HealthCheck => ({
  state: "configured",
  configured: true,
  verified: false,
  detail,
});

const notConfigured = (detail: string): HealthCheck => ({
  state: "not_configured",
  configured: false,
  verified: false,
  detail,
});

const error = (detail: string): HealthCheck => ({
  state: "error",
  configured: false,
  verified: false,
  detail,
});

/**
 * Intentionally disabled by the operator — a deliberate configuration,
 * not a failure. `configured: false` (the service is not configured)
 * and `verified: false`, but the state is distinct from
 * "not_configured" so the aggregation can exclude it from degrading.
 */
const disabled = (detail: string): HealthCheck => ({
  state: "disabled",
  configured: false,
  verified: false,
  detail,
});

/**
 * Build one health report. Never throws for a failed probe — a failed
 * probe is data (`status: "down"`), not an exception. Never includes any
 * environment value in the output.
 */
export async function checkHealth(deps: CheckHealthDeps = {}): Promise<HealthReport> {
  const env = deps.env ?? {};
  const dbSource: DbSource = deps.dbSource ?? (isSet(env, "DATABASE_URL") ? "postgres" : "pglite");
  // One shared predicate (G5): `NODE_ENV=production` from the deploy, or
  // an unset NODE_ENV in a production build. Never `NODE_ENV` alone —
  // the deploy host does not auto-set it.
  const isProduction = isProductionEnvironment(env, { prodBuild: deps.prodBuild });
  const environment = isProduction
    ? "production"
    : env.NODE_ENV?.trim() || "development";
  const timeoutMs = deps.probeTimeoutMs ?? 5000;

  // --- Database: the only live probe. -------------------------------------
  let database: HealthCheck;
  if (deps.pingDb) {
    try {
      await withTimeout(deps.pingDb(), timeoutMs);
      database = ok("database reachable (select 1 succeeded)");
    } catch (err) {
      database = error(
        redactSecrets(
          `database probe failed: ${err instanceof Error ? err.message.slice(0, 200) : "unknown error"}`,
          env,
        ),
      );
    }
  } else if (dbSource === "postgres") {
    database = configured("DATABASE_URL is set; reachability not probed in this check");
  } else {
    database = notConfigured(
      "DATABASE_URL is not set — app runs on the in-memory PGLite fallback (never production)",
    );
  }

  // --- Storage: presence only, never a probe. ------------------------------
  const storageDriver = env.STORAGE_DRIVER?.trim();
  let storage: HealthCheck;
  if (storageDriver === "r2") {
    const missing = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_NAME"]
      .filter((key) => !isSet(env, key));
    storage =
      missing.length === 0
        ? configured("STORAGE_DRIVER=r2 with all R2 credentials present; bucket reachability not probed")
        : notConfigured("STORAGE_DRIVER=r2 but R2 credentials are incomplete");
  } else if (storageDriver === "supabase") {
    // Supabase Storage is the production driver (see
    // docs/SUPABASE_STORAGE.md). Presence only, never a probe: the secret
    // key is sent on the `apikey` header only, and no storage call is
    // cheap enough to belong in a health check. SUPABASE_URL and
    // SUPABASE_STORAGE_BUCKET are plain vars (not secrets); only
    // SUPABASE_SECRET_KEY is a secret (Render env var, set by the owner).
    const missing = ["SUPABASE_URL", "SUPABASE_SECRET_KEY", "SUPABASE_STORAGE_BUCKET"]
      .filter((key) => !isSet(env, key));
    storage =
      missing.length === 0
        ? configured("STORAGE_DRIVER=supabase with Supabase URL, secret key and bucket present; bucket reachability not probed")
        : notConfigured("STORAGE_DRIVER=supabase but Supabase configuration is incomplete");
  } else if (storageDriver === "local") {
    storage = isProduction
      ? error("STORAGE_DRIVER=local is refused in production (see src/lib/storage.server.ts)")
      : configured("STORAGE_DRIVER=local (development only — never production)");
  } else {
    storage = notConfigured("STORAGE_DRIVER is not set");
  }

  // --- Email: presence only, never a probe send. ---------------------------
  const emailProvider = env.EMAIL_PROVIDER?.trim();
  let email: HealthCheck;
  if (emailProvider === "resend" || emailProvider === "brevo") {
    const keyName = emailProvider === "resend" ? "RESEND_API_KEY" : "BREVO_API_KEY";
    // Decision emails are rendered at send time with a login link built
    // from the public base URL (`resolvePublicBaseUrl` in
    // `./email-outbox.server.ts`: APP_BASE_URL wins, BETTER_AUTH_URL is
    // the fallback). With NEITHER set the worker throws on every row
    // before rendering, so the provider being configured is not enough
    // to call email healthy — fail the check.
    const hasBaseUrl = isSet(env, "APP_BASE_URL") || isSet(env, "BETTER_AUTH_URL");
    email =
      !isSet(env, keyName) || !isSet(env, "EMAIL_FROM")
        ? notConfigured(`EMAIL_PROVIDER=${emailProvider} but the provider API key or EMAIL_FROM is missing`)
        : !hasBaseUrl
          ? notConfigured(`EMAIL_PROVIDER=${emailProvider} but neither APP_BASE_URL nor BETTER_AUTH_URL is set — decision emails cannot be rendered and every outbox row fails`)
          : configured(`EMAIL_PROVIDER=${emailProvider} with API key and EMAIL_FROM present; delivery not probed`);
  } else if (emailProvider === "log") {
    email = isProduction
      ? error("EMAIL_PROVIDER=log is not allowed in production — it never sends mail")
      : configured("EMAIL_PROVIDER=log (development only — mail is only logged, never sent)");
  } else {
    email = notConfigured("EMAIL_PROVIDER is not set (resend | brevo)");
  }

  // --- Gemini: intentionally disabled vs fail-closed. ----------------------
  // Production (owner decision 2026-11-29): automated Gemini verification
  // is OFF — `GEMINI_ID_VERIFICATION_ENABLED=false` and no
  // `GEMINI_API_KEY` — because Google's Free Tier terms prohibit
  // submitting personal/sensitive information to the Unpaid Services and
  // a student's consent does not waive Google's terms. Real student ID
  // verification is MANUAL university review. An intentionally disabled
  // Gemini must NOT make a valid deployment unhealthy: it reports the
  // distinct "disabled" state, which the aggregation below excludes.
  // The gate uses the SAME "exactly 'true'" semantics as
  // `isGeminiIdVerificationEnabled` in `./verification/gemini.server.ts`
  // (unset / "false" / any other value = off). When the gate is ON, the
  // old fail-closed rule applies: a missing key is "not_configured" and
  // degrades the deployment. A probe call would burn free-tier quota.
  const geminiGateOn =
    env.GEMINI_ID_VERIFICATION_ENABLED?.trim().toLowerCase() === "true";
  let gemini: HealthCheck;
  if (!geminiGateOn) {
    gemini = disabled(
      "GEMINI_ID_VERIFICATION_ENABLED is not 'true' — automated Gemini verification is intentionally disabled; real student ID verification is manual university review",
    );
  } else if (isSet(env, "GEMINI_API_KEY")) {
    gemini = configured("GEMINI_API_KEY is present; the Gemini API is not called by this check");
  } else {
    gemini = notConfigured(
      "GEMINI_ID_VERIFICATION_ENABLED is 'true' but GEMINI_API_KEY is not set — verification will fail closed (503 VERIFICATION_UNAVAILABLE)",
    );
  }

  // --- Auth: presence only. -------------------------------------------------
  // Auth is ON unless explicitly disabled: the client (`auth/client.ts`)
  // and the server (`auth/server.ts`) both treat any value other than
  // exactly "false" — including UNSET — as enabled. The health check
  // must use the same interpretation, or an unset VITE_AUTH_ENABLED
  // would report auth off while the app actually gates sign-in on.
  const authEnabled = env.VITE_AUTH_ENABLED?.trim() !== "false";
  let auth: HealthCheck;
  if (!authEnabled) {
    auth = notConfigured("VITE_AUTH_ENABLED is 'false' — sign-in gates are off");
  } else if (!isSet(env, "BETTER_AUTH_SECRET")) {
    auth = notConfigured("auth is enabled but BETTER_AUTH_SECRET is missing");
  } else if (!isSet(env, "BETTER_AUTH_URL")) {
    auth = notConfigured("auth is enabled but BETTER_AUTH_URL is missing");
  } else {
    auth = configured("auth enabled with BETTER_AUTH_SECRET and BETTER_AUTH_URL present");
  }

  // --- Overall status. ------------------------------------------------------
  let status: HealthStatus;
  if (database.state === "error") {
    status = "down";
  } else if (
    database.state !== "ok" ||
    storage.state === "error" ||
    storage.state === "not_configured" ||
    email.state === "error" ||
    email.state === "not_configured" ||
    // Gemini "disabled" (gate off) is intentionally NOT listed here: an
    // intentionally disabled Gemini does not degrade the deployment.
    // Gate-on without a key reports "not_configured" and DOES degrade.
    gemini.state === "not_configured" ||
    gemini.state === "error" ||
    auth.state === "not_configured" ||
    (dbSource === "pglite" && isProduction)
  ) {
    status = "degraded";
  } else {
    status = "ok";
  }

  return {
    status,
    checkedAt: (deps.now ?? new Date()).toISOString(),
    dbSource,
    environment,
    checks: { database, storage, email, gemini, auth },
  };
}

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkHealth, type EnvLike } from "./health.server.ts";

/** A fully configured production environment (values are synthetic). */
function fullEnv(overrides: EnvLike = {}): EnvLike {
  return {
    NODE_ENV: "production",
    DATABASE_URL: "postgres://synthetic-user:synthetic-pass@synthetic-host/db",
    STORAGE_DRIVER: "r2",
    R2_ACCOUNT_ID: "synthetic-account-id",
    R2_ACCESS_KEY_ID: "synthetic-access-key-id",
    R2_SECRET_ACCESS_KEY: "synthetic-r2-secret-do-not-use",
    R2_BUCKET_NAME: "synthetic-bucket",
    EMAIL_PROVIDER: "resend",
    RESEND_API_KEY: "re_synthetic-resend-key",
    EMAIL_FROM: "UniConnect <noreply@synthetic.example>",
    GEMINI_API_KEY: "synthetic-gemini-key",
    // Gate ON here so the "fully configured" case has Gemini configured;
    // gate-off cases override this below (2026-11-29 health fix).
    GEMINI_ID_VERIFICATION_ENABLED: "true",
    VITE_AUTH_ENABLED: "true",
    BETTER_AUTH_SECRET: "synthetic-better-auth-secret-value",
    BETTER_AUTH_URL: "https://synthetic.example",
    ...overrides,
  };
}

const okProbe = () => Promise.resolve();
const failingProbe = () => Promise.reject(new Error("connection refused (synthetic)"));
const hangingProbe = () => new Promise<void>(() => undefined);

describe("checkHealth", () => {
  it("reports ok when the DB probe succeeds and every service is configured", async () => {
    const report = await checkHealth({ env: fullEnv(), dbSource: "postgres", pingDb: okProbe });
    assert.equal(report.status, "ok");
    assert.equal(report.dbSource, "postgres");
    assert.equal(report.checks.database.state, "ok");
    assert.equal(report.checks.database.verified, true);
    // Presence-only checks are "configured", never "ok"/verified.
    for (const name of ["storage", "email", "gemini", "auth"] as const) {
      assert.equal(report.checks[name].state, "configured", name);
      assert.equal(report.checks[name].verified, false, name);
      assert.equal(report.checks[name].configured, true, name);
    }
  });

  it("never includes any secret or env value in the report", async () => {
    const env = fullEnv();
    const report = await checkHealth({ env, dbSource: "postgres", pingDb: okProbe });
    const text = JSON.stringify(report);
    // Only secret-bearing values must never appear. Non-secret config
    // names/values (NODE_ENV, STORAGE_DRIVER, EMAIL_PROVIDER,
    // VITE_AUTH_ENABLED) are intentionally named in fixed detail strings.
    const secretKeys = [
      "DATABASE_URL",
      "R2_ACCOUNT_ID",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
      "RESEND_API_KEY",
      "BREVO_API_KEY",
      "GEMINI_API_KEY",
      "BETTER_AUTH_SECRET",
    ] as const;
    for (const key of secretKeys) {
      const value = env[key];
      if (value) assert.ok(!text.includes(value), `report leaks ${key}`);
    }
    // Even the DB error path must not echo the connection string.
    const down = await checkHealth({
      env,
      dbSource: "postgres",
      pingDb: () => Promise.reject(new Error("postgres://synthetic-user:synthetic-pass@synthetic-host/db refused")),
    });
    assert.ok(!JSON.stringify(down).includes("synthetic-pass"));
  });

  it("reports down when the database probe fails", async () => {
    const report = await checkHealth({ env: fullEnv(), dbSource: "postgres", pingDb: failingProbe });
    assert.equal(report.status, "down");
    assert.equal(report.checks.database.state, "error");
    assert.match(report.checks.database.detail, /connection refused/);
  });

  it("reports down when the database probe times out", async () => {
    const report = await checkHealth({
      env: fullEnv(),
      dbSource: "postgres",
      pingDb: hangingProbe,
      probeTimeoutMs: 10,
    });
    assert.equal(report.status, "down");
    assert.equal(report.checks.database.state, "error");
    assert.match(report.checks.database.detail, /timed out/);
  });

  it("reports degraded (not ok) when the DB is unprobed but configured", async () => {
    const report = await checkHealth({ env: fullEnv(), dbSource: "postgres" });
    assert.equal(report.status, "degraded");
    assert.equal(report.checks.database.state, "configured");
    assert.equal(report.checks.database.verified, false);
  });

  it("reports degraded when the Gemini gate is ON but GEMINI_API_KEY is missing (fail-closed)", async () => {
    const { GEMINI_API_KEY: _dropped, ...env } = fullEnv();
    const report = await checkHealth({ env, dbSource: "postgres", pingDb: okProbe });
    assert.equal(report.status, "degraded");
    assert.equal(report.checks.gemini.state, "not_configured");
  });

  it("reports ok with gemini disabled when the gate is OFF and no key is set (production decision)", async () => {
    const { GEMINI_API_KEY: _dropped, ...env } = fullEnv({
      GEMINI_ID_VERIFICATION_ENABLED: "false",
    });
    const report = await checkHealth({ env, dbSource: "postgres", pingDb: okProbe });
    assert.equal(report.status, "ok");
    assert.equal(report.checks.gemini.state, "disabled");
    assert.equal(report.checks.gemini.configured, false);
    assert.equal(report.checks.gemini.verified, false);
    assert.match(report.checks.gemini.detail, /intentionally disabled/);
    assert.match(report.checks.gemini.detail, /manual university review/);
  });

  it("reports gemini disabled even when a key is set but the gate is OFF (the gate is the switch)", async () => {
    const report = await checkHealth({
      env: fullEnv({ GEMINI_ID_VERIFICATION_ENABLED: "false" }),
      dbSource: "postgres",
      pingDb: okProbe,
    });
    assert.equal(report.status, "ok");
    assert.equal(report.checks.gemini.state, "disabled");
  });

  it("reports down when the database probe fails even with Gemini disabled", async () => {
    const { GEMINI_API_KEY: _dropped, ...env } = fullEnv({
      GEMINI_ID_VERIFICATION_ENABLED: "false",
    });
    const report = await checkHealth({ env, dbSource: "postgres", pingDb: failingProbe });
    assert.equal(report.status, "down");
    assert.equal(report.checks.database.state, "error");
    assert.equal(report.checks.gemini.state, "disabled");
  });

  it("reports degraded when email is unconfigured even with Gemini disabled (disabled masks nothing)", async () => {
    const { GEMINI_API_KEY: _k, EMAIL_PROVIDER: _p, RESEND_API_KEY: _r, ...env } = fullEnv({
      GEMINI_ID_VERIFICATION_ENABLED: "false",
    });
    const report = await checkHealth({ env, dbSource: "postgres", pingDb: okProbe });
    assert.equal(report.status, "degraded");
    assert.equal(report.checks.gemini.state, "disabled");
    assert.equal(report.checks.email.state, "not_configured");
  });

  it("reports degraded when email is unconfigured", async () => {
    const { EMAIL_PROVIDER: _p, RESEND_API_KEY: _k, ...env } = fullEnv();
    const report = await checkHealth({ env, dbSource: "postgres", pingDb: okProbe });
    assert.equal(report.status, "degraded");
    assert.equal(report.checks.email.state, "not_configured");
  });

  it("flags local storage and log-only email as errors in production", async () => {
    const report = await checkHealth({
      env: fullEnv({ STORAGE_DRIVER: "local", EMAIL_PROVIDER: "log" }),
      dbSource: "postgres",
      pingDb: okProbe,
    });
    assert.equal(report.status, "degraded");
    assert.equal(report.checks.storage.state, "error");
    assert.equal(report.checks.email.state, "error");
  });

  it("flags the PGLite fallback as not-configured, and degraded in production", async () => {
    const { DATABASE_URL: _db, ...env } = fullEnv();
    const report = await checkHealth({ env, dbSource: "pglite", pingDb: okProbe });
    assert.equal(report.checks.database.state, "ok"); // probe ran against the fallback
    assert.equal(report.status, "degraded"); // fallback is never production-ready
    const unprobed = await checkHealth({ env, dbSource: "pglite" });
    assert.equal(unprobed.checks.database.state, "not_configured");
    assert.match(unprobed.checks.database.detail, /PGLite/);
  });

  it("reports email not_configured when neither APP_BASE_URL nor BETTER_AUTH_URL is set", async () => {
    const { BETTER_AUTH_URL: _dropped, ...env } = fullEnv();
    const report = await checkHealth({ env, dbSource: "postgres", pingDb: okProbe });
    assert.equal(report.status, "degraded");
    assert.equal(report.checks.email.state, "not_configured");
    assert.match(report.checks.email.detail, /neither APP_BASE_URL nor BETTER_AUTH_URL/);
  });

  it("reports email configured when APP_BASE_URL is set but BETTER_AUTH_URL is not", async () => {
    const { BETTER_AUTH_URL: _dropped, ...env } = fullEnv({
      APP_BASE_URL: "https://synthetic.example",
    });
    const report = await checkHealth({ env, dbSource: "postgres", pingDb: okProbe });
    assert.equal(report.checks.email.state, "configured");
    // Overall status is still degraded: the auth check independently
    // requires BETTER_AUTH_URL, which is absent here.
    assert.equal(report.checks.auth.state, "not_configured");
    assert.equal(report.status, "degraded");
  });

  it("reports auth not_configured when VITE_AUTH_ENABLED is 'false'", async () => {
    const report = await checkHealth({
      env: fullEnv({ VITE_AUTH_ENABLED: "false" }),
      dbSource: "postgres",
      pingDb: okProbe,
    });
    assert.equal(report.status, "degraded");
    assert.equal(report.checks.auth.state, "not_configured");
  });

  it("reports auth configured when VITE_AUTH_ENABLED is unset (auth is on unless exactly 'false')", async () => {
    const { VITE_AUTH_ENABLED: _dropped, ...env } = fullEnv();
    const report = await checkHealth({ env, dbSource: "postgres", pingDb: okProbe });
    assert.equal(report.checks.auth.state, "configured");
    assert.equal(report.status, "ok");
  });

  it("reports auth configured for any VITE_AUTH_ENABLED value other than 'false'", async () => {
    const report = await checkHealth({
      env: fullEnv({ VITE_AUTH_ENABLED: "yes" }),
      dbSource: "postgres",
      pingDb: okProbe,
    });
    assert.equal(report.checks.auth.state, "configured");
    assert.equal(report.status, "ok");
  });

  it("reports auth not_configured when BETTER_AUTH_SECRET is missing", async () => {
    const { BETTER_AUTH_SECRET: _s, ...env } = fullEnv();
    const report = await checkHealth({ env, dbSource: "postgres", pingDb: okProbe });
    assert.equal(report.status, "degraded");
    assert.equal(report.checks.auth.state, "not_configured");
  });

  it("reports storage not_configured when R2 credentials are incomplete", async () => {
    const { R2_SECRET_ACCESS_KEY: _s, ...env } = fullEnv();
    const report = await checkHealth({ env, dbSource: "postgres", pingDb: okProbe });
    assert.equal(report.status, "degraded");
    assert.equal(report.checks.storage.state, "not_configured");
  });
});

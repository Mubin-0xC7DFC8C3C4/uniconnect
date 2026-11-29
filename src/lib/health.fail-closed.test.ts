/**
 * G5: health reports the environment correctly when NODE_ENV is unset.
 *
 * - In a production build with NODE_ENV unset, `environment` must read
 *   `"production"` and the dev-only fallbacks must be flagged (local
 *   storage / log-only email as `error`, PGLite + production as
 *   `degraded`) — the same as with an explicit NODE_ENV=production.
 * - Outside a production build with NODE_ENV unset, `environment` stays
 *   `"development"` and the dev-only drivers report `configured`.
 * The explicit-NODE_ENV cases are covered by `health.test.ts`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkHealth, type EnvLike } from "./health.server.ts";

/** A fully configured environment (values are synthetic) with NO NODE_ENV. */
function fullEnvNoNodeEnv(overrides: EnvLike = {}): EnvLike {
  return {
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
    VITE_AUTH_ENABLED: "true",
    BETTER_AUTH_SECRET: "synthetic-better-auth-secret-value",
    BETTER_AUTH_URL: "https://synthetic.example",
    ...overrides,
  };
}

const okProbe = () => Promise.resolve();

describe("checkHealth production detection with unset NODE_ENV (G5)", () => {
  it("reports environment production + degraded for PGLite in a production build", async () => {
    const { DATABASE_URL: _db, ...env } = fullEnvNoNodeEnv();
    const report = await checkHealth({
      env,
      dbSource: "pglite",
      pingDb: okProbe,
      prodBuild: true,
    });
    assert.equal(report.environment, "production");
    assert.equal(report.status, "degraded"); // fallback is never production-ready
    assert.equal(report.checks.database.state, "ok"); // probe ran against the fallback
  });

  it("flags local storage and log-only email as errors in a production build", async () => {
    const report = await checkHealth({
      env: fullEnvNoNodeEnv({ STORAGE_DRIVER: "local", EMAIL_PROVIDER: "log" }),
      dbSource: "postgres",
      pingDb: okProbe,
      prodBuild: true,
    });
    assert.equal(report.environment, "production");
    assert.equal(report.status, "degraded");
    assert.equal(report.checks.storage.state, "error");
    assert.equal(report.checks.email.state, "error");
  });

  it("reports ok in a production build when everything is configured (no NODE_ENV needed)", async () => {
    const report = await checkHealth({
      env: fullEnvNoNodeEnv(),
      dbSource: "postgres",
      pingDb: okProbe,
      prodBuild: true,
    });
    assert.equal(report.environment, "production");
    assert.equal(report.status, "ok");
  });

  it("still reports development with NODE_ENV unset outside a production build", async () => {
    const { DATABASE_URL: _db, ...env } = fullEnvNoNodeEnv({
      STORAGE_DRIVER: "local",
      EMAIL_PROVIDER: "log",
    });
    const report = await checkHealth({
      env,
      dbSource: "pglite",
      prodBuild: false,
    });
    assert.equal(report.environment, "development");
    assert.equal(report.checks.storage.state, "configured");
    assert.equal(report.checks.email.state, "configured");
  });
});

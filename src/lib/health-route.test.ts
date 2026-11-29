import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  handleHealthRequest,
  healthHttpStatus,
  Route,
} from "../routes/api/health.ts";
import { checkHealth, type HealthReport } from "./health.server.ts";

/** A fully configured production environment (values are synthetic). */
function fullEnv(): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    DATABASE_URL: "postgres://synthetic-user:synthetic-db-password@synthetic-host:5432/uniconnect",
    STORAGE_DRIVER: "r2",
    R2_ACCOUNT_ID: "synthetic-account-id",
    R2_ACCESS_KEY_ID: "synthetic-access-key-id",
    R2_SECRET_ACCESS_KEY: "synthetic-r2-secret-do-not-use",
    R2_BUCKET_NAME: "synthetic-bucket",
    EMAIL_PROVIDER: "resend",
    RESEND_API_KEY: "synthetic-resend-key-do-not-use",
    EMAIL_FROM: "UniConnect <noreply@synthetic.example>",
    GEMINI_API_KEY: "synthetic-gemini-key-do-not-use",
    // Gate ON here so the "fully configured" case has Gemini configured;
    // gate-off cases override this below (2026-11-29 health fix).
    GEMINI_ID_VERIFICATION_ENABLED: "true",
    VITE_AUTH_ENABLED: "true",
    BETTER_AUTH_SECRET: "synthetic-better-auth-secret-do-not-use",
    BETTER_AUTH_URL: "https://synthetic.example",
  };
}

describe("healthHttpStatus", () => {
  it("maps ok -> 200, degraded/down -> 503", () => {
    assert.equal(healthHttpStatus("ok"), 200);
    assert.equal(healthHttpStatus("degraded"), 503);
    assert.equal(healthHttpStatus("down"), 503);
  });
});

describe("handleHealthRequest (route wiring)", () => {
  it("returns 200 + the report when the DB probe succeeds and everything is configured", async () => {
    const { httpStatus, report } = await handleHealthRequest({
      env: fullEnv(),
      dbSource: "postgres",
      pingDb: () => Promise.resolve(),
      checkHealthImpl: checkHealth,
    });
    assert.equal(httpStatus, 200);
    assert.equal(report.status, "ok");
    assert.equal(report.checks.database.state, "ok");
    assert.equal(report.checks.database.verified, true);
    // Only the DB check is ever verified — the rest report presence only.
    for (const key of ["storage", "email", "gemini", "auth"] as const) {
      assert.equal(report.checks[key].verified, false);
      assert.equal(report.checks[key].state, "configured");
    }
  });

  it("returns 503 + down when the DB probe fails", async () => {
    const { httpStatus, report } = await handleHealthRequest({
      env: fullEnv(),
      dbSource: "postgres",
      pingDb: () => Promise.reject(new Error("connection refused (synthetic)")),
      checkHealthImpl: checkHealth,
    });
    assert.equal(httpStatus, 503);
    assert.equal(report.status, "down");
    assert.equal(report.checks.database.state, "error");
  });

  it("returns 200 + ok with gemini disabled when the gate is OFF and no key is set (production decision)", async () => {
    const env = fullEnv();
    env.GEMINI_ID_VERIFICATION_ENABLED = "false";
    delete env.GEMINI_API_KEY;
    const { httpStatus, report } = await handleHealthRequest({
      env,
      dbSource: "postgres",
      pingDb: () => Promise.resolve(),
      checkHealthImpl: checkHealth,
    });
    assert.equal(httpStatus, 200);
    assert.equal(report.status, "ok");
    assert.equal(report.checks.gemini.state, "disabled");
    assert.equal(report.checks.gemini.configured, false);
    assert.equal(report.checks.gemini.verified, false);
    assert.match(report.checks.gemini.detail, /intentionally disabled/);
  });

  it("returns 503 + degraded when the Gemini gate is ON but the key is missing (fail-closed)", async () => {
    const env = fullEnv();
    delete env.GEMINI_API_KEY;
    const { httpStatus, report } = await handleHealthRequest({
      env,
      dbSource: "postgres",
      pingDb: () => Promise.resolve(),
      checkHealthImpl: checkHealth,
    });
    assert.equal(httpStatus, 503);
    assert.equal(report.status, "degraded");
    assert.equal(report.checks.gemini.state, "not_configured");
  });

  it("passes env + dbSource + probe through to checkHealth", async () => {
    let seen: unknown = null;
    const fakeCheck = async (deps: Parameters<typeof checkHealth>[0]) => {
      seen = deps;
      return {
        status: "ok",
        checkedAt: new Date().toISOString(),
        dbSource: "postgres",
        environment: "production",
        checks: {},
      } as HealthReport;
    };
    const pingDb = () => Promise.resolve();
    const env = fullEnv();
    const { httpStatus } = await handleHealthRequest({
      env,
      dbSource: "postgres",
      pingDb,
      checkHealthImpl: fakeCheck,
    });
    assert.equal(httpStatus, 200);
    const seenDeps = seen as { env: unknown; dbSource: unknown; pingDb: unknown };
    assert.equal(seenDeps.env, env);
    assert.equal(seenDeps.dbSource, "postgres");
    assert.equal(seenDeps.pingDb, pingDb);
  });

  it("leak check: no secret env value appears anywhere in the served report, even inside DB error text", async () => {
    const env = fullEnv();
    // The probe error itself echoes a secret value — the report must
    // still not contain it (checkHealth redacts known secrets).
    const probeError = new Error(
      `connect failed for ${env.DATABASE_URL} with key ${env.GEMINI_API_KEY}`,
    );
    const { report } = await handleHealthRequest({
      env,
      dbSource: "postgres",
      pingDb: () => Promise.reject(probeError),
      checkHealthImpl: checkHealth,
    });
    assert.equal(report.status, "down");
    // Only secret-bearing values must never appear. Non-secret config
    // (e.g. NODE_ENV -> `environment: "production"`) is reported by
    // design — see `src/lib/health.test.ts`.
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
    const body = JSON.stringify(report);
    for (const key of secretKeys) {
      const value = env[key];
      if (value) assert.ok(!body.includes(value), `report leaks ${key}`);
    }
    assert.ok(!body.includes("synthetic-db-password"));
    assert.ok(!body.includes("synthetic-gemini-key-do-not-use"));
  });
});

describe("Route (file route registration)", () => {
  it("exports a GET handler on /api/health", () => {
    const options = (
      Route as unknown as {
        options: { server: { handlers: { GET: unknown } } };
      }
    ).options;
    assert.equal(typeof options.server.handlers.GET, "function");
  });
});

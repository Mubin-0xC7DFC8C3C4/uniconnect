/**
 * G4: the PGLite fallback fails closed in production.
 *
 * `resolveDbSource` must THROW (never silently return "pglite") when
 * `DATABASE_URL` is blank in a production build — otherwise a deploy
 * with the variable unset would accept registrations into a throwaway
 * in-memory database. Local dev and tests (no `DATABASE_URL`, not a
 * production build) still get PGLite.
 *
 * The module-level throw is proven with a child process: importing
 * `src/lib/db.ts` with `NODE_ENV=production` and no `DATABASE_URL` must
 * fail at startup. All URLs below are synthetic (fake hosts, no real
 * credentials); nothing here ever connects.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveDbSource } from "./db.ts";

const PG_URL =
  "postgresql://postgres.abcdefghijklm:pass@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=require";

/** Repo root (this file lives at src/lib/). */
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

function runNode(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      args,
      { cwd: repoRoot, env, timeout: 60_000 },
      (err, stdout, stderr) => {
        resolvePromise({
          // execFile reports a non-zero exit as err.code.
          code: err ? ((err as { code?: number }).code ?? 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });
}

describe("resolveDbSource fail-closed (G4)", () => {
  it("production + no DATABASE_URL throws (never a silent PGLite DB)", () => {
    assert.throws(
      () => resolveDbSource(undefined, { NODE_ENV: "production" }),
      /DATABASE_URL is not set.*PGLite fallback in production/,
    );
    assert.throws(
      () => resolveDbSource("", { NODE_ENV: "production" }),
      /DATABASE_URL is not set/,
    );
    assert.throws(
      () => resolveDbSource("   ", { NODE_ENV: "production" }),
      /DATABASE_URL is not set/,
    );
  });

  it("production is also detected via the unset-NODE_ENV production-build backstop", () => {
    assert.throws(
      () => resolveDbSource(undefined, {}, { prodBuild: true }),
      /DATABASE_URL is not set/,
    );
  });

  it("dev/test + no DATABASE_URL still selects PGLite", () => {
    assert.equal(resolveDbSource(undefined, { NODE_ENV: "development" }), "pglite");
    assert.equal(resolveDbSource(undefined, {}, { prodBuild: false }), "pglite");
    assert.equal(resolveDbSource("", { NODE_ENV: "test" }), "pglite");
    // An explicit dev NODE_ENV wins even in a production build.
    assert.equal(
      resolveDbSource(undefined, { NODE_ENV: "development" }, { prodBuild: true }),
      "pglite",
    );
  });

  it("a set DATABASE_URL selects Postgres in any environment and never throws", () => {
    assert.equal(resolveDbSource(PG_URL, { NODE_ENV: "production" }), "postgres");
    assert.equal(resolveDbSource(PG_URL, {}, { prodBuild: true }), "postgres");
    assert.equal(resolveDbSource(PG_URL, { NODE_ENV: "development" }), "postgres");
  });
});

describe("db.ts module import fail-closed (G4, startup)", () => {
  it("importing db.ts with NODE_ENV=production and no DATABASE_URL throws at startup", async () => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production" };
    delete childEnv.DATABASE_URL;
    const { code, stderr } = await runNode(
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        "await import('./src/lib/db.ts'); process.exit(0)",
      ],
      childEnv,
    );
    assert.notEqual(code, 0, `expected a non-zero exit, got ${code}`);
    assert.match(stderr, /DATABASE_URL is not set/);
  });

  it("importing db.ts with no DATABASE_URL and no NODE_ENV succeeds (PGLite dev path)", async () => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.DATABASE_URL;
    delete childEnv.NODE_ENV;
    const { code, stdout, stderr } = await runNode(
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        "await import('./src/lib/db.ts'); console.log('import ok'); process.exit(0)",
      ],
      childEnv,
    );
    assert.equal(code, 0, `expected exit 0, got ${code}: ${stderr}`);
    assert.match(stdout, /import ok/);
  });
});

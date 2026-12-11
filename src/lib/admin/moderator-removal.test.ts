/**
 * Moderator removal — absence tests (Master Specification v1.1.2;
 * migration 0034).
 *
 * The `university_moderator` role no longer exists: the database
 * refuses the value (0034 CHECK), the migration guard fails loudly if
 * a moderator row is present, the role classifier rejects it, and no
 * code path can yield ADMIN for it. All fixtures are synthetic; the
 * tests run against the host PGLite DB (all migrations applied) and
 * never touch production.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { createTestPglite } from "../test-pglite.ts";
import { isAdminRole, isValidAdminScope } from "./review-decisions.ts";
import { resolveHostPrincipalRole } from "../faculty/adapters.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function read(rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

describe("migration 0034 — admin_roles holds platform_admin only", () => {
  it("refuses a university_moderator row (CHECK) and admits platform_admin", async () => {
    const { pg } = await createTestPglite();
    await pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values
        ('u-admin','Admin','admin@e2e-test.example',true),
        ('u-mod','Moderator','mod@e2e-test.example',true);`,
    );
    await pg.exec(
      `insert into admin_roles(user_id,role) values('u-admin','platform_admin');`,
    );
    await assert.rejects(
      () =>
        pg.exec(
          `insert into admin_roles(user_id,role,university) values('u-mod','university_moderator','Metropolitan University');`,
        ),
      /admin_roles_role_platform_admin_only|check constraint/i,
      "a moderator row must be refused by the 0034 CHECK",
    );
    const rows = await pg.query<{ role: string }>(
      `select role from admin_roles where user_id = 'u-admin'`,
    );
    assert.equal(rows.rows[0]?.role, "platform_admin");
  });

  it("0034 fails loudly when a moderator row already exists (guard)", async () => {
    // Apply every migration up to 0033, seed a moderator row under the
    // old CHECK, then apply 0034 and require the guard to raise.
    const pg = new PGlite();
    await pg.waitReady;
    const names = readdirSync(join(repoRoot, "migrations"))
      .filter((n) => n.endsWith(".sql"))
      .sort()
      .filter((n) => n < "0034_moderator_removal.sql");
    for (const name of names) {
      await pg.exec(readFileSync(join(repoRoot, "migrations", name), "utf8"));
    }
    await pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values('u-mod','Moderator','mod@e2e-test.example',true);
       insert into admin_roles(user_id,role,university) values('u-mod','university_moderator','Metropolitan University');`,
    );
    await assert.rejects(
      () => pg.exec(read(join("migrations", "0034_moderator_removal.sql"))),
      /university_moderator rows/,
      "the 0034 guard must raise instead of silently locking anyone out",
    );
  });

  it("0034 source pins the guard and the CHECK (no silent bypass)", () => {
    const src = read(join("migrations", "0034_moderator_removal.sql"));
    assert.ok(
      src.includes("raise exception"),
      "0034 must fail loudly on existing moderator rows",
    );
    assert.ok(
      src.includes("check (role = 'platform_admin')"),
      "0034 must add the platform_admin-only CHECK",
    );
    assert.ok(
      !src.includes("delete from admin_roles"),
      "0034 must never delete rows",
    );
  });
});

describe("moderator absence — role classification", () => {
  it("isAdminRole rejects university_moderator; isValidAdminScope rejects it for any university", () => {
    assert.equal(isAdminRole("platform_admin"), true);
    assert.equal(isAdminRole("university_moderator"), false);
    assert.equal(isValidAdminScope("platform_admin", null), true);
    assert.equal(
      isValidAdminScope("university_moderator", "Metropolitan University"),
      false,
    );
    assert.equal(isValidAdminScope("university_moderator", null), false);
  });

  it("resolveHostPrincipalRole yields ADMIN only for platform_admin", async () => {
    const { pg, sql } = await createTestPglite();
    await pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values
        ('u-admin','Admin','admin@e2e-test.example',true),
        ('u-student','Student','student@e2e-test.example',true);
       insert into admin_roles(user_id,role) values('u-admin','platform_admin');`,
    );
    assert.equal(await resolveHostPrincipalRole(sql, "u-admin"), "ADMIN");
    assert.equal(await resolveHostPrincipalRole(sql, "u-student"), "STUDENT");
    assert.equal(await resolveHostPrincipalRole(sql, "u-missing"), "STUDENT");
  });

  it("admin sign-in role lookups predicate on platform_admin (source pin)", () => {
    const src = read(join("src", "lib", "auth", "admin-sign-in.server.ts"));
    assert.ok(
      src.includes("and role = 'platform_admin'"),
      "admin sign-in must require platform_admin specifically, not any admin_roles row",
    );
    const adapters = read(join("src", "lib", "faculty", "adapters.ts"));
    assert.ok(
      adapters.includes("and role = 'platform_admin'"),
      "resolveHostPrincipalRole must require platform_admin specifically",
    );
  });
});

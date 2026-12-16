/**
 * Faculty route-gate tests (Phase 2 Stage B).
 *
 * Proves the pure `classifyFacultyGate` decision matrix (no session,
 * no database) and `resolveFacultyStatus` against a real PGLite DB
 * (both profile tables, APPROVED in either counts).
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite } from "../test-pglite.ts";
import {
  classifyFacultyGate,
  resolveFacultyStatus,
  type FacultyGateInput,
} from "./route-gate.server.ts";
import { resolveHostPrincipalRole } from "./adapters.ts";

function input(over: Partial<FacultyGateInput>): FacultyGateInput {
  return {
    devMode: false,
    signedIn: false,
    isAdmin: false,
    facultyStatus: null,
    ...over,
  };
}

describe("classifyFacultyGate", () => {
  it("dev mode allows (like the student area)", () => {
    assert.equal(classifyFacultyGate(input({ devMode: true })), "allow");
  });

  it("auth misconfigured or signed out -> login", () => {
    assert.equal(classifyFacultyGate(input({ authMisconfigured: true, signedIn: true })), "login");
    assert.equal(classifyFacultyGate(input({ signedIn: false })), "login");
  });

  it("any faculty profile state is admitted (FacultyGate shows the state)", () => {
    for (const status of ["APPROVED", "PENDING", "REJECTED", "SUSPENDED"] as const) {
      assert.equal(
        classifyFacultyGate(input({ signedIn: true, facultyStatus: status })),
        "allow",
        status,
      );
    }
  });

  it("an APPROVED faculty member who is also an admin is admitted as faculty", () => {
    assert.equal(
      classifyFacultyGate(input({ signedIn: true, isAdmin: true, facultyStatus: "APPROVED" })),
      "allow",
    );
  });

  it("a signed-in admin with no faculty profile -> admin", () => {
    assert.equal(classifyFacultyGate(input({ signedIn: true, isAdmin: true })), "admin");
  });

  it("a signed-in user with no faculty profile -> wrong-role", () => {
    assert.equal(classifyFacultyGate(input({ signedIn: true })), "wrong-role");
  });
});

describe("resolveFacultyStatus", () => {
  let pg: Awaited<ReturnType<typeof createTestPglite>>["pg"];
  let sql: Awaited<ReturnType<typeof createTestPglite>>["sql"];

  beforeEach(async () => {
    ({ pg, sql } = await createTestPglite());
    await pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values
        ('u-approved','Approved','approved@e2e-test.example',true),
        ('u-pending','Pending','pending@e2e-test.example',false),
        ('u-host','Host Only','host@e2e-test.example',true),
        ('u-none','Nobody','nobody@e2e-test.example',true);`,
    );
  });

  it("reads fac_ profiles, host profiles, and prefers APPROVED across both", async () => {
    await pg.exec(
      `insert into fac_faculty_profiles(id,user_id,designation,department,approval_status,created_at,updated_at)
         values('fp-approved','u-approved','Lecturer','CSE','APPROVED',now(),now()),
               ('fp-pending','u-pending','Lecturer','CSE','PENDING',now(),now());
       insert into departments(id,name,code) values('d1','CSE','CSE');
       insert into faculty_profiles(id,user_id,designation,department_id,approval_status)
         values('hp-host','u-host','Lecturer','d1','APPROVED');`,
    );
    const provider = () => Promise.resolve(sql);
    assert.equal(await resolveFacultyStatus("u-approved", provider), "APPROVED");
    assert.equal(await resolveFacultyStatus("u-pending", provider), "PENDING");
    assert.equal(await resolveFacultyStatus("u-host", provider), "APPROVED");
    assert.equal(await resolveFacultyStatus("u-none", provider), null);
    assert.equal(await resolveFacultyStatus("u-missing", provider), null);

    // APPROVED in the host table wins over a PENDING fac_ row.
    await pg.exec(
      `insert into faculty_profiles(id,user_id,designation,department_id,approval_status)
         values('hp-pending','u-pending','Lecturer','d1','APPROVED');`,
    );
    assert.equal(await resolveFacultyStatus("u-pending", provider), "APPROVED");
  });
});

describe("resolveHostPrincipalRole (auth adapter role lookup)", () => {
  it("ADMIN beats FACULTY beats STUDENT; the UNION ALL query parses and runs", async () => {
    const { pg, sql } = await createTestPglite();
    await pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values
        ('u-admin','Admin','admin@e2e-test.example',true),
        ('u-fac','Faculty','fac@e2e-test.example',true),
        ('u-host-fac','Host Faculty','hostfac@e2e-test.example',true),
        ('u-student','Student','student@e2e-test.example',true),
        ('u-pending','Pending','pending@e2e-test.example',false);
       insert into admin_roles(user_id,role) values('u-admin','platform_admin');
       insert into fac_faculty_profiles(id,user_id,designation,department,approval_status,created_at,updated_at)
         values('fp-fac','u-fac','Lecturer','CSE','APPROVED',now(),now()),
               ('fp-pending','u-pending','Lecturer','CSE','PENDING',now(),now());
       insert into departments(id,name,code) values('d1','CSE','CSE');
       insert into faculty_profiles(id,user_id,designation,department_id,approval_status)
         values('hp-host-fac','u-host-fac','Lecturer','d1','APPROVED');`,
    );
    // Regression: the Stage A form (`SELECT ... LIMIT 1 UNION ALL
    // SELECT ...`) is a Postgres syntax error and threw on every
    // authenticated faculty request. The parenthesised form must run.
    assert.equal(await resolveHostPrincipalRole(sql, "u-admin"), "ADMIN");
    assert.equal(await resolveHostPrincipalRole(sql, "u-fac"), "FACULTY");
    assert.equal(await resolveHostPrincipalRole(sql, "u-host-fac"), "FACULTY");
    assert.equal(await resolveHostPrincipalRole(sql, "u-student"), "STUDENT");
    assert.equal(await resolveHostPrincipalRole(sql, "u-pending"), "STUDENT");
    assert.equal(await resolveHostPrincipalRole(sql, "u-missing"), "STUDENT");
  });
});

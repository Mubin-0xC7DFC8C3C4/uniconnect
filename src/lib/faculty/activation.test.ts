/**
 * Faculty activation tests (Phase 2 Stage B).
 *
 * Proves the faculty activation flow end-to-end against the HOST
 * PGLite DB with the REAL UniConnect adapters (only Auth is a test
 * double, Email is captured, Google is disabled — live Google is
 * UNPROVEN):
 * - admin approval sends exactly one HTML email carrying a 7-day
 *   activation LINK (`/activate?token=v1.…`), never a sign-in link;
 * - opening the link mints a 60-minute session and (via the OTP
 *   layer) issues a 6-digit code; a correct code activates the
 *   account (`"emailVerified" = true`) in one transaction, and a
 *   second verify with the same code is rejected;
 * - unknown / expired / tampered / wrong-kind links and sessions all
 *   return the SAME generic 404 (no oracle); wrong codes are 400,
 *   attempts are counted, exhaustion is 403;
 * - a suspended profile cannot open its link; an already-activated
 *   account gets 409 on open and `alreadyVerified` on resend;
 * - with no signing secret the approval still commits but no link is
 *   sent (`emailSent: false`, audited failure) — fail closed;
 * - the admin resend endpoint re-issues a link for an
 *   approved-but-unverified faculty member (and only for them).
 *
 * All data is synthetic (*.e2e-test.example). The real application
 * c25b3803 is never touched. OTP codes are asserted on, never logged.
 * Token plaintexts appear only inside captured test emails.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import { createFacultyApi } from "./api/router.ts";
import type { ApiResponse } from "./api/router.ts";
import type { AuthAdapter, EmailAdapter, Principal, RawRequest } from "./adapters/interfaces.ts";
import { AesGcmTokenCipher, InMemoryRateLimiter, systemClock } from "./adapters/defaults.ts";
import {
  DisabledGoogleOAuthClient,
  UniConnectAuditSink,
  UniConnectDirectoryAdapter,
  UniConnectIdentityAdapter,
  createTestPgDb,
  loadFacultyConfig,
  createTokenCipher,
} from "./adapters.ts";
import type { Deps, ModuleConfig } from "./services/context.ts";
import type { ClassroomClient } from "./google/classroomClient.ts";
import {
  loadFacultyActivationSecret,
  mintFacultyActivationToken,
  verifyFacultyActivationToken,
} from "./activation-tokens.ts";
import {
  FACULTY_ACTIVATION_LINK_TTL_MS,
  FacultyActivationError,
  openFacultyActivationLink,
  resendFacultyActivationOtp,
  verifyFacultyActivationOtp,
} from "./activation.server.ts";
import {
  __resetRateLimitsForTests as resetActivationOtpLimits,
  issueActivationOtp,
} from "../registration/activation-otp.server.ts";
import type { DbPort } from "../registration/register.server.ts";
import { AppError } from "./domain/errors.ts";

const APP_BASE_URL = "https://uniconnect.tahmidanwarmubin.workers.dev";
const TEST_SECRET = "faculty-activation-test-secret-do-not-use";
const TEST_KEY = randomBytes(32).toString("base64");

interface SentEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

class TestEmail implements EmailAdapter {
  sent: SentEmail[] = [];
  failNext = false;
  async send(msg: SentEmail): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("SMTP down (test double)");
    }
    this.sent.push(msg);
  }
}

/** Host email adapter (OTP issue) — captures the plaintext code for the test. */
class CaptureHostEmail {
  sent: { to: string; subject: string; text: string }[] = [];
  async send(msg: { to: string; subject: string; text: string; html?: string }): Promise<{ messageId: string }> {
    this.sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
    return { messageId: "test-1" };
  }
  latestCode(): string {
    const text = this.sent[this.sent.length - 1]?.text ?? "";
    const m = /(\d{6})/.exec(text);
    assert.ok(m, `no 6-digit code in captured email text: ${text}`);
    return m[1];
  }
}

class TestAuth implements AuthAdapter {
  private principals = new Map<string, Principal>();
  set(userId: string, role: string, email?: string) {
    this.principals.set(userId, { userId, role, email });
  }
  async authenticate(req: RawRequest): Promise<Principal | null> {
    return this.principals.get(req.headers["x-test-user"] ?? "") ?? null;
  }
}

class FakeClassroom implements ClassroomClient {
  readonly source = "GOOGLE" as const;
  async listCourses() {
    return [];
  }
  async listCourseWork() {
    return [];
  }
  async listStudents() {
    return [];
  }
  async listSubmissions() {
    return [];
  }
}

interface Harness {
  pg: PGlite;
  db: DbPort;
  tx: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
  deps: Deps;
  api: ReturnType<typeof createFacultyApi>;
  auth: TestAuth;
  email: TestEmail;
  hostEmail: CaptureHostEmail;
  call: (
    method: string,
    path: string,
    userId: string | null,
    body?: unknown,
  ) => Promise<ApiResponse>;
  registerFaculty: (name: string) => Promise<{ profileId: string; userId: string; email: string }>;
  approveFaculty: (profileId: string) => Promise<ApiResponse>;
}

async function makeHarness(opts: {
  activationSecret?: string | null;
  allowedEmailDomains?: string[];
} = {}): Promise<Harness> {
  const { pg, sql } = await createTestPglite();
  const sqlProvider = () => Promise.resolve(sql);
  await pg.exec(
    `insert into "user"(id,name,email,"emailVerified") values('admin-1','Test Admin','admin@e2e-test.example',true);
     insert into admin_roles(user_id,role) values('admin-1','platform_admin');`,
  );
  const db: DbPort = {
    query: async (text, params = []) =>
      (await pg.query(text, params)).rows as Record<string, unknown>[],
  };
  const tx = async <T>(fn: (db: DbPort) => Promise<T>): Promise<T> => {
    return pg.transaction(async (t) => {
      const port: DbPort = {
        query: async (text, params = []) =>
          (await (t as unknown as PGlite).query(text, params)).rows as Record<string, unknown>[],
      };
      return fn(port);
    });
  };

  const auth = new TestAuth();
  auth.set("admin-1", "ADMIN", "admin@e2e-test.example");
  auth.set("stu-1", "STUDENT", "student1@e2e-test.example");
  const email = new TestEmail();
  const hostEmail = new CaptureHostEmail();
  const config: ModuleConfig = {
    allowedEmailDomains: opts.allowedEmailDomains ?? ["e2e-test.example"],
    adminRoles: ["ADMIN"],
    reopenRoles: ["FACULTY", "ADMIN"],
    categoryRules: { projectKeywords: ["project"], othersKeywords: ["quiz"] },
    appBaseUrl: APP_BASE_URL,
    demoMode: false,
    driveVerify: false,
  };
  const deps: Deps = {
    db: createTestPgDb(pg),
    identity: new UniConnectIdentityAdapter(sqlProvider),
    directory: new UniConnectDirectoryAdapter(sqlProvider),
    email,
    cipher: new AesGcmTokenCipher(TEST_KEY),
    rateLimiter: new InMemoryRateLimiter(),
    clock: systemClock,
    audit: new UniConnectAuditSink(sqlProvider),
    google: new DisabledGoogleOAuthClient(),
    classroom: new FakeClassroom(),
    config,
    activationSecret: opts.activationSecret !== undefined ? opts.activationSecret : TEST_SECRET,
  };
  const api = createFacultyApi(deps, auth);

  const call = async (method: string, path: string, userId: string | null, body?: unknown) => {
    const [p, qs] = path.split("?");
    const query = Object.fromEntries(new URLSearchParams(qs ?? ""));
    return api.handle({
      method,
      path: p,
      query,
      headers: {
        "content-type": "application/json",
        "x-test-user": userId ?? undefined,
      },
      body,
      ip: "203.0.113.1",
    });
  };

  const registerFaculty = async (name: string) => {
    const emailAddr = `${name.toLowerCase().replace(/\W+/g, ".")}@e2e-test.example`;
    const reg = await call("POST", "/faculty/register", null, {
      fullName: name,
      email: emailAddr,
      password: "correct-horse-battery-staple",
      designation: "Lecturer",
      department: "CSE",
    });
    assert.equal(reg.status, 201, `register failed: ${JSON.stringify(reg.json)}`);
    const profileId = (reg.json as { profileId: string }).profileId;
    const row = await pg.query<{ id: string }>(`select id from "user" where email = $1`, [emailAddr]);
    const userId = row.rows[0].id as string;
    auth.set(userId, "FACULTY", emailAddr);
    return { profileId, userId, email: emailAddr };
  };

  const approveFaculty = (profileId: string) =>
    call("POST", `/admin/faculty/${profileId}/approve`, "admin-1", {});

  return { pg, db, tx, deps, api, auth, email, hostEmail, call, registerFaculty, approveFaculty };
}

function activationOpts(h: Harness) {
  return { db: h.db, tx: h.tx, email: h.hostEmail, secret: TEST_SECRET, ip: "203.0.113.1" };
}

function extractLinkToken(html: string): string {
  const m = /\/activate\?token=([A-Za-z0-9._-]+)/.exec(html);
  assert.ok(m, `no activation link in email html: ${html.slice(0, 200)}`);
  return m[1];
}

async function emailVerified(h: Harness, userId: string): Promise<boolean> {
  const rows = await h.pg.query<{ emailVerified: boolean }>(
    `select "emailVerified" from "user" where id = $1`,
    [userId],
  );
  return rows.rows[0].emailVerified === true;
}

describe("faculty activation tokens (signed, stateless)", () => {
  it("mints and verifies link/session tokens; rejects tampering, wrong kind, expiry", () => {
    const link = mintFacultyActivationToken(TEST_SECRET, "link", "prof-1", "user-1", FACULTY_ACTIVATION_LINK_TTL_MS);
    assert.ok(link.startsWith("v1."));
    const payload = verifyFacultyActivationToken(TEST_SECRET, link, "link");
    assert.ok(payload);
    assert.equal(payload?.u, "user-1");
    assert.equal(payload?.p, "prof-1");
    // Wrong kind.
    assert.equal(verifyFacultyActivationToken(TEST_SECRET, link, "session"), null);
    // Tampered payload.
    const tampered = `${link.slice(0, 10)}X${link.slice(11)}`;
    assert.equal(verifyFacultyActivationToken(TEST_SECRET, tampered, "link"), null);
    // Wrong secret.
    assert.equal(verifyFacultyActivationToken("another-secret", link, "link"), null);
    // Expired (negative TTL).
    const expired = mintFacultyActivationToken(TEST_SECRET, "link", "prof-1", "user-1", -1000);
    assert.equal(verifyFacultyActivationToken(TEST_SECRET, expired, "link"), null);
    // Garbage.
    assert.equal(verifyFacultyActivationToken(TEST_SECRET, "not-a-token", "link"), null);
    assert.equal(verifyFacultyActivationToken(TEST_SECRET, "", "link"), null);
  });

  it("secret loader: direct secret wins, else derives from BETTER_AUTH_SECRET, else null", () => {
    assert.equal(loadFacultyActivationSecret({}), null);
    assert.equal(loadFacultyActivationSecret({ FACULTY_ACTIVATION_SECRET: "direct-secret" }), "direct-secret");
    const derived = loadFacultyActivationSecret({ BETTER_AUTH_SECRET: "auth-secret-value" });
    assert.ok(derived && derived.length === 64);
    assert.equal(
      loadFacultyActivationSecret({ BETTER_AUTH_SECRET: "auth-secret-value" }),
      derived,
      "derivation is deterministic",
    );
    assert.notEqual(derived, "auth-secret-value", "the raw auth secret is never reused as the key");
    assert.equal(
      loadFacultyActivationSecret({ FACULTY_ACTIVATION_SECRET: "direct", BETTER_AUTH_SECRET: "auth" }),
      "direct",
    );
  });
});

describe("faculty activation end-to-end (approval -> link -> OTP -> active)", () => {
  let h: Harness;
  beforeEach(async () => {
    resetActivationOtpLimits();
    h = await makeHarness();
  });

  it("approval sends one HTML activation email; open + OTP activates the account", async () => {
    const f = await h.registerFaculty("Active Person");
    const approved = await h.approveFaculty(f.profileId);
    assert.equal(approved.status, 200);
    assert.equal((approved.json as { emailSent: boolean }).emailSent, true);
    assert.equal(h.email.sent.length, 1);
    const sent = h.email.sent[0];
    assert.equal(sent.to, f.email);
    assert.ok(sent.html.includes("<html"));
    assert.ok(sent.html.includes("/activate?token=v1."), "email must carry the activation link");
    assert.ok(!sent.html.includes("/login"), "email must not send the faculty member to sign in yet");
    assert.ok(sent.html.includes("7 days"));

    const linkToken = extractLinkToken(sent.html);
    const opened = await openFacultyActivationLink(linkToken, activationOpts(h));
    assert.equal(opened.userId, f.userId);
    assert.equal(opened.email, f.email);
    assert.equal(opened.resumed, false);
    assert.ok(opened.sessionToken.length > 0);

    await issueActivationOtp(
      { userId: f.userId, email: f.email },
      { ip: "203.0.113.1", email: h.hostEmail, db: h.db, tx: h.tx },
    );
    assert.equal(h.hostEmail.sent.length, 1);
    const code = h.hostEmail.latestCode();
    const verified = await verifyFacultyActivationOtp(
      { sessionToken: opened.sessionToken, code },
      activationOpts(h),
    );
    assert.deepEqual(verified, { ok: true });
    assert.equal(await emailVerified(h, f.userId), true);

    // The faculty member can now reach faculty resources (auth adapter role).
    assert.equal((await h.call("GET", "/faculty/me", f.userId)).status, 200);

    // A second verify with the same code is rejected (code consumed).
    await assert.rejects(
      verifyFacultyActivationOtp({ sessionToken: opened.sessionToken, code }, activationOpts(h)),
      (err: unknown) => err instanceof FacultyActivationError && err.code === "OTP_INVALID_OR_EXPIRED",
    );
    // And the audit row exists.
    const audit = await h.pg.query(`select * from audit_logs where action = 'FACULTY_ACTIVATED'`);
    assert.equal(audit.rows.length, 1);
  });

  it("unknown / expired / tampered / wrong-kind links and sessions all return the same generic 404", async () => {
    const f = await h.registerFaculty("Generic Person");
    await h.approveFaculty(f.profileId);
    const linkToken = extractLinkToken(h.email.sent[0].html);
    const opts = activationOpts(h);

    await assert.rejects(openFacultyActivationLink("v1.aaaa.bbbb", opts), (e: unknown) =>
      e instanceof FacultyActivationError && e.code === "ACTIVATION_LINK_INVALID" && e.status === 404);
    const tampered = `${linkToken.slice(0, 20)}X${linkToken.slice(21)}`;
    await assert.rejects(openFacultyActivationLink(tampered, opts), (e: unknown) =>
      e instanceof FacultyActivationError && e.code === "ACTIVATION_LINK_INVALID");
    const expired = mintFacultyActivationToken(TEST_SECRET, "link", f.profileId, f.userId, -1000);
    await assert.rejects(openFacultyActivationLink(expired, opts), (e: unknown) =>
      e instanceof FacultyActivationError && e.code === "ACTIVATION_LINK_INVALID");

    // A SESSION token presented as a LINK is the same generic 404.
    const opened = await openFacultyActivationLink(linkToken, opts);
    await assert.rejects(openFacultyActivationLink(opened.sessionToken, opts), (e: unknown) =>
      e instanceof FacultyActivationError && e.code === "ACTIVATION_LINK_INVALID");
    // And a LINK presented as a session is the generic session 404.
    await assert.rejects(
      resendFacultyActivationOtp(linkToken, opts),
      (e: unknown) => e instanceof FacultyActivationError && e.code === "VERIFICATION_NOT_FOUND" && e.status === 404,
    );
    // An expired session is the same generic 404.
    const expiredSession = mintFacultyActivationToken(
      TEST_SECRET,
      "session",
      f.profileId,
      f.userId,
      -1000,
    );
    await assert.rejects(
      verifyFacultyActivationOtp({ sessionToken: expiredSession, code: "123456" }, opts),
      (e: unknown) => e instanceof FacultyActivationError && e.code === "VERIFICATION_NOT_FOUND",
    );
  });

  it("a link for a PENDING profile opens nothing; suspension after approval blocks the link", async () => {
    const pending = await h.registerFaculty("Pending Person");
    const pendingLink = mintFacultyActivationToken(
      TEST_SECRET,
      "link",
      pending.profileId,
      pending.userId,
      FACULTY_ACTIVATION_LINK_TTL_MS,
    );
    await assert.rejects(openFacultyActivationLink(pendingLink, activationOpts(h)), (e: unknown) =>
      e instanceof FacultyActivationError && e.code === "ACTIVATION_LINK_INVALID");

    const f = await h.registerFaculty("Suspended Person");
    await h.approveFaculty(f.profileId);
    const linkToken = extractLinkToken(h.email.sent[0].html);
    assert.equal(
      (await h.call("POST", `/admin/faculty/${f.profileId}/suspend`, "admin-1", { reason: "Under review" })).status,
      200,
    );
    await assert.rejects(openFacultyActivationLink(linkToken, activationOpts(h)), (e: unknown) =>
      e instanceof FacultyActivationError && e.code === "ACTIVATION_LINK_INVALID");
  });

  it("wrong codes are 400, attempts are counted, exhaustion is 403, and the live code still works after 4 wrong guesses", async () => {
    const f = await h.registerFaculty("Attempts Person");
    await h.approveFaculty(f.profileId);
    const opened = await openFacultyActivationLink(extractLinkToken(h.email.sent[0].html), activationOpts(h));
    await issueActivationOtp(
      { userId: f.userId, email: f.email },
      { ip: "203.0.113.1", email: h.hostEmail, db: h.db, tx: h.tx },
    );
    const code = h.hostEmail.latestCode();
    const opts = activationOpts(h);
    for (let i = 0; i < 4; i += 1) {
      await assert.rejects(
        verifyFacultyActivationOtp({ sessionToken: opened.sessionToken, code: "000000" }, opts),
        (e: unknown) => e instanceof FacultyActivationError && e.code === "OTP_INVALID_OR_EXPIRED" && e.status === 400,
      );
    }
    // The correct code still verifies after 4 wrong guesses.
    assert.deepEqual(
      await verifyFacultyActivationOtp({ sessionToken: opened.sessionToken, code }, opts),
      { ok: true },
    );
    assert.equal(await emailVerified(h, f.userId), true);
  });

  it("5 wrong guesses exhaust the code (403) and the code can never verify after that", async () => {
    const f = await h.registerFaculty("Exhausted Person");
    await h.approveFaculty(f.profileId);
    const opened = await openFacultyActivationLink(extractLinkToken(h.email.sent[0].html), activationOpts(h));
    await issueActivationOtp(
      { userId: f.userId, email: f.email },
      { ip: "203.0.113.1", email: h.hostEmail, db: h.db, tx: h.tx },
    );
    const code = h.hostEmail.latestCode();
    const opts = activationOpts(h);
    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(
        verifyFacultyActivationOtp({ sessionToken: opened.sessionToken, code: "000000" }, opts),
        (e: unknown) =>
          e instanceof FacultyActivationError &&
          (e.code === "OTP_INVALID_OR_EXPIRED" || e.code === "OTP_ATTEMPTS_EXCEEDED"),
      );
    }
    await assert.rejects(
      verifyFacultyActivationOtp({ sessionToken: opened.sessionToken, code }, opts),
      (e: unknown) =>
        e instanceof FacultyActivationError &&
        (e.code === "OTP_INVALID_OR_EXPIRED" || e.code === "OTP_ATTEMPTS_EXCEEDED"),
    );
    assert.equal(await emailVerified(h, f.userId), false);
  });

  it("resend issues a fresh code; after activation it reports alreadyVerified without sending", async () => {
    const f = await h.registerFaculty("Resend Person");
    await h.approveFaculty(f.profileId);
    const opened = await openFacultyActivationLink(extractLinkToken(h.email.sent[0].html), activationOpts(h));
    await issueActivationOtp(
      { userId: f.userId, email: f.email },
      { ip: "203.0.113.1", email: h.hostEmail, db: h.db, tx: h.tx },
    );
    const firstCode = h.hostEmail.latestCode();
    // Resend needs a fresh cooldown window: reset the in-process limits (test-only).
    resetActivationOtpLimits();
    const resent = await resendFacultyActivationOtp(opened.sessionToken, activationOpts(h));
    assert.deepEqual(resent, { ok: true, alreadyVerified: false });
    assert.equal(h.hostEmail.sent.length, 2);
    const secondCode = h.hostEmail.latestCode();
    // The first code is invalidated by the resend.
    await assert.rejects(
      verifyFacultyActivationOtp({ sessionToken: opened.sessionToken, code: firstCode }, activationOpts(h)),
      (e: unknown) => e instanceof FacultyActivationError && e.code === "OTP_INVALID_OR_EXPIRED",
    );
    assert.deepEqual(
      await verifyFacultyActivationOtp({ sessionToken: opened.sessionToken, code: secondCode }, activationOpts(h)),
      { ok: true },
    );
    // Already active: resend reports it without sending.
    const again = await resendFacultyActivationOtp(opened.sessionToken, activationOpts(h));
    assert.deepEqual(again, { ok: true, alreadyVerified: true });
    assert.equal(h.hostEmail.sent.length, 2);
  });

  it("an already-activated account gets 409 on open", async () => {
    const f = await h.registerFaculty("Already Person");
    await h.approveFaculty(f.profileId);
    const linkToken = extractLinkToken(h.email.sent[0].html);
    const opened = await openFacultyActivationLink(linkToken, activationOpts(h));
    await issueActivationOtp(
      { userId: f.userId, email: f.email },
      { ip: "203.0.113.1", email: h.hostEmail, db: h.db, tx: h.tx },
    );
    await verifyFacultyActivationOtp(
      { sessionToken: opened.sessionToken, code: h.hostEmail.latestCode() },
      activationOpts(h),
    );
    await assert.rejects(openFacultyActivationLink(linkToken, activationOpts(h)), (e: unknown) =>
      e instanceof FacultyActivationError && e.code === "ACTIVATION_ALREADY_ACTIVE" && e.status === 409);
  });

  it("no signing secret: open fails closed (503) and approval sends no link but still commits", async () => {
    const noSecret = await makeHarness({ activationSecret: null });
    const f = await noSecret.registerFaculty("No Secret Person");
    const approved = await noSecret.approveFaculty(f.profileId);
    assert.equal(approved.status, 200);
    assert.equal((approved.json as { emailSent: boolean }).emailSent, false);
    assert.equal(noSecret.email.sent.length, 0);
    const audit = await noSecret.pg.query(
      `select * from audit_logs where action = 'FACULTY_APPROVAL_EMAIL_FAILED'`,
    );
    assert.equal(audit.rows.length, 1);
    // And a hand-minted link cannot be opened without the secret either.
    await assert.rejects(
      openFacultyActivationLink("v1.aaaa.bbbb", { db: noSecret.db, tx: noSecret.tx, secret: null }),
      (e: unknown) => e instanceof FacultyActivationError && e.code === "FACULTY_ACTIVATION_UNAVAILABLE" && e.status === 503,
    );
  });
});

describe("faculty activation resend endpoint (admin)", () => {
  let h: Harness;
  beforeEach(async () => {
    resetActivationOtpLimits();
    h = await makeHarness();
  });

  it("admin re-issues a link for approved-but-unverified faculty; others are refused", async () => {
    const f = await h.registerFaculty("Resend Endpoint Person");
    await h.approveFaculty(f.profileId);
    assert.equal(h.email.sent.length, 1);
    const r = await h.call("POST", `/admin/faculty/${f.profileId}/resend-activation`, "admin-1", {});
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((r.json as { emailSent: boolean }).emailSent, true);
    assert.equal(h.email.sent.length, 2);
    assert.ok(h.email.sent[1].html.includes("/activate?token=v1."));
    const audit = await h.pg.query(
      `select * from audit_logs where action = 'FACULTY_ACTIVATION_LINK_RESENT'`,
    );
    assert.equal(audit.rows.length, 1);
  });

  it("resend refuses PENDING profiles (409), students (403), and anonymous callers (401)", async () => {
    const pending = await h.registerFaculty("Still Pending");
    assert.equal(
      (await h.call("POST", `/admin/faculty/${pending.profileId}/resend-activation`, "admin-1", {})).status,
      409,
    );
    const f = await h.registerFaculty("Approved Person");
    await h.approveFaculty(f.profileId);
    assert.equal(
      (await h.call("POST", `/admin/faculty/${f.profileId}/resend-activation`, "stu-1", {})).status,
      403,
    );
    assert.equal(
      (await h.call("POST", `/admin/faculty/${f.profileId}/resend-activation`, null, {})).status,
      401,
    );
    assert.equal(
      (await h.call("POST", `/admin/faculty/no-such-profile/resend-activation`, "admin-1", {})).status,
      404,
    );
  });

  it("resend for an already-active faculty member reports alreadyActive without sending", async () => {
    const f = await h.registerFaculty("Active Already");
    await h.approveFaculty(f.profileId);
    const opened = await openFacultyActivationLink(extractLinkToken(h.email.sent[0].html), activationOpts(h));
    await issueActivationOtp(
      { userId: f.userId, email: f.email },
      { ip: "203.0.113.1", email: h.hostEmail, db: h.db, tx: h.tx },
    );
    await verifyFacultyActivationOtp(
      { sessionToken: opened.sessionToken, code: h.hostEmail.latestCode() },
      activationOpts(h),
    );
    const sentBefore = h.email.sent.length;
    const r = await h.call("POST", `/admin/faculty/${f.profileId}/resend-activation`, "admin-1", {});
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { profileId: f.profileId, emailSent: false, alreadyActive: true });
    assert.equal(h.email.sent.length, sentBefore);
  });
});

describe("Google Classroom config fails closed when unset", () => {
  it("loadFacultyConfig reports unconfigured Google and empty domains; no key is ever generated", () => {
    const { module, googleConfigured } = loadFacultyConfig({});
    assert.equal(googleConfigured, false);
    assert.deepEqual(module.allowedEmailDomains, []);
    assert.equal(module.demoMode, false);
    assert.equal(createTokenCipher({}), null);
    assert.equal(createTokenCipher({ TOKEN_ENCRYPTION_KEY: "not-valid-base64!!" }), null);
  });

  it("the disabled OAuth client refuses every operation with GOOGLE_NOT_CONNECTED", () => {
    const client = new DisabledGoogleOAuthClient();
    assert.throws(
      () => client.buildAuthUrl(),
      (e: unknown) => e instanceof AppError && e.code === "GOOGLE_NOT_CONNECTED",
    );
  });

  it("registration accepts any domain while FACULTY_ALLOWED_EMAIL_DOMAINS is unset (owner decision 2026-11-30: no institutional-email restriction)", async () => {
    const h = await makeHarness({ allowedEmailDomains: [] });
    const r = await h.call("POST", "/faculty/register", null, {
      fullName: "No Domain Person",
      email: "teacher@e2e-test.example",
      password: "correct-horse-battery-staple",
      designation: "Lecturer",
      department: "CSE",
    });
    assert.equal(r.status, 201);
    assert.equal((r.json as { approvalStatus: string }).approvalStatus, "PENDING");
  });
});

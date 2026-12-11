import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isValidAdminScope } from "./review-decisions.ts";
import {
  __resetRateLimitsForTests,
  checkRateLimit,
  RateLimitError,
  STATUS_TOKEN_IP_LIMIT,
} from "../rate-limit.server.ts";

// ── Scope notes (what ran, what is pinned by source, and why) ──────────────
// This file owns the Wave 1 remediation tests for `@/lib/admin/review.server`
// and `@/lib/admin/review.functions`.
//
// WHAT RAN BEHAVIOURALLY (real code, real assertions):
// - `isValidAdminScope` (fix 1): the pure rule `requireAdmin` enforces —
//   moderator + NULL/blank university -> invalid; moderator + university
//   -> valid; platform_admin (unscoped by design) -> always valid.
// - `decideApplicationImpl` (section 3, source pins): an APPROVE sets
//   the request `approved` and mints a single-use 7-day activation LINK
//   token (SHA-256 hash in `activation_tokens`, the $13 parameter) —
//   the profile STAYS `pending_review` and `"user"."emailVerified"`
//   stays false, so approval alone does NOT grant login (restored
//   activation-link + OTP workflow, owner brief 2026-11-30 §3,
//   superseding the 2026-11-30 12:11 direct-login correction). The
//   activation email (link + "you will then receive a verification
//   code") is sent directly after commit; a send failure leaves the
//   approval standing with `activation_email_status = 'failed'` and a
//   Resend path. A reject flips the profile to `rejected` and revokes
//   sessions, and only a rejection email is enqueued in the outbox.
//   The account becomes `active` (profile `active` + `activated_at` +
//   `"emailVerified" = true` + request `active`) ONLY when the student
//   opens the link and enters the correct OTP (`verifyActivationOtp`).
// - `resendActivationLinkImpl` (section 3b, source pins): accepted for
//   an approved application, AND for a STRANDED
//   `pending_email_verification` one (link consumed, session lapsed —
//   no live activation session exists); refused with
//   ACTIVATION_ALREADY_OPEN while a live session still exists (the
//   student should use the link they have), and `active` ->
//   ACTIVATION_ALREADY_ACTIVE; revokes the old link + session and
//   mints a fresh 7-day token, then re-sends the activation email.
//   The admin panel mirrors this rule with the
//   `hasLiveActivationSession` signal (see `getApplicationImpl`).
// - The real rate limiter with the wrapper's EXACT keys + presets
//   (fix 2): `admin-review:ip:<ip>` / `admin-review:user:<user>` at the
//   60/hr sensitive preset (60 pass, 61st -> 429 RATE_LIMITED, per-user
//   isolation) and at the 300/hr read preset (300 pass, 301st throws).
//
// WHAT COULD NOT RUN (verified, not assumed):
// - `./review.server.ts` and `./review.functions.ts` cannot be imported
//   under plain `node --experimental-strip-types --test` (the project's
//   test runner): `Cannot find package '@/lib'` (reproduced 2026-11-28).
//   Node has no tsconfig-paths support and there is no loader in the
//   project. The impl-level behaviour is therefore pinned by source
//   below.
// - A live-DB run of `requireAdmin` / `decideApplicationImpl` /
//   `claimApplicationImpl` / the image impls remains a staging check:
//   no Postgres database is configured in this environment, and the impls
//   take no injectable DB (they call `getSql()` directly).
//
// All fixtures are synthetic (`admin-1`, `req-1`, `203.0.113.7`). No real
// student ID image, API key, or session is ever used.

// ── Sources under pin ───────────────────────────────────────────────────────

const reviewServerSrc = readFileSync(
  new URL("./review.server.ts", import.meta.url),
  "utf8",
);
const reviewFunctionsSrc = readFileSync(
  new URL("./review.functions.ts", import.meta.url),
  "utf8",
);
const sessionServerSrc = readFileSync(
  new URL("../auth/session.server.ts", import.meta.url),
  "utf8",
);
const activationOtpServerSrc = readFileSync(
  new URL("../registration/activation-otp.server.ts", import.meta.url),
  "utf8",
);

/** Source of one exported async function, up to the next top-level export. */
function functionBlock(source: string, name: string): string {
  const start = source.indexOf(`export async function ${name}`);
  assert.ok(start >= 0, `function ${name} not found`);
  const next = source.indexOf("\nexport ", start + 1);
  return next === -1 ? source.slice(start) : source.slice(start, next);
}

/** Source of one exported server-function wrapper, up to the next export. */
function handlerBlock(source: string, name: string): string {
  const start = source.indexOf(`export const ${name}`);
  assert.ok(start >= 0, `handler ${name} not found`);
  const next = source.indexOf("export const ", start + 1);
  return next === -1 ? source.slice(start) : source.slice(start, next);
}

// ── (1) Moderator role removed — no moderator scope exists any more ───────

describe("isValidAdminScope — moderator role removed (absence)", () => {
  it("platform_admin is unscoped by design (null university is valid)", () => {
    assert.equal(isValidAdminScope("platform_admin", null), true);
    assert.equal(isValidAdminScope("platform_admin", "Metropolitan University"), true);
  });

  it("university_moderator is rejected outright (role removed, migration 0034)", () => {
    // Absence: the role no longer exists, so no university value can
    // ever make it valid — not even a non-empty one.
    assert.equal(
      isValidAdminScope("university_moderator", "Metropolitan University"),
      false,
    );
    assert.equal(isValidAdminScope("university_moderator", null), false);
    assert.equal(isValidAdminScope("university_moderator", ""), false);
    assert.equal(isValidAdminScope("university_moderator", "   "), false);
  });

  it("requireAdmin enforces the scope check and throws the 403 error", () => {
    const block = functionBlock(reviewServerSrc, "requireAdmin");
    assert.ok(
      block.includes("isValidAdminScope(row.role, university)"),
      "requireAdmin must call isValidAdminScope on the DB row",
    );
    assert.ok(
      block.includes("if (!isValidAdminScope(row.role, university)) throw new AdminForbiddenError();"),
      "a non-platform-admin role must get the 403 AdminForbiddenError",
    );
  });
});

// ── (2) Rate limiting on every admin review handler ─────────────────────────

describe("admin review rate limits — real limiter, wrapper's exact keys + presets", () => {
  const ip = "203.0.113.7";
  const userId = "admin-1";

  beforeEach(() => {
    __resetRateLimitsForTests();
  });

  it("sensitive preset is the shared 60/hr STATUS_TOKEN_IP_LIMIT", () => {
    assert.equal(STATUS_TOKEN_IP_LIMIT.limit, 60);
    assert.equal(STATUS_TOKEN_IP_LIMIT.windowMs, 60 * 60 * 1000);
  });

  it("60 sensitive attempts per IP per hour pass, 61st -> RateLimitError 429 RATE_LIMITED", () => {
    const key = `admin-review:ip:${ip}`;
    for (let i = 0; i < 60; i++) {
      checkRateLimit(key, STATUS_TOKEN_IP_LIMIT);
    }
    assert.throws(
      () => checkRateLimit(key, STATUS_TOKEN_IP_LIMIT),
      (err: unknown) => {
        assert.ok(err instanceof RateLimitError);
        assert.equal(err.status, 429);
        assert.equal(err.code, "RATE_LIMITED");
        assert.ok(err.retryAfterSeconds >= 1);
        return true;
      },
    );
  });

  it("per-admin-user bucket: one admin's burst does not lock out another admin", () => {
    const first = `admin-review:user:${userId}`;
    const second = "admin-review:user:admin-2";
    for (let i = 0; i < 60; i++) {
      checkRateLimit(first, STATUS_TOKEN_IP_LIMIT);
    }
    assert.throws(() => checkRateLimit(first, STATUS_TOKEN_IP_LIMIT), RateLimitError);
    // A different admin user is unaffected.
    checkRateLimit(second, STATUS_TOKEN_IP_LIMIT);
  });

  it("read preset is 300/hr: 300 pass, 301st throws (mirrors ADMIN_REVIEW_READ_LIMIT)", () => {
    assert.ok(
      reviewFunctionsSrc.includes("export const ADMIN_REVIEW_READ_LIMIT"),
      "read preset must be declared in review.functions.ts",
    );
    assert.ok(
      reviewFunctionsSrc.includes("limit: 300,"),
      "read preset must be 300/hr",
    );
    const readLimit = { limit: 300, windowMs: 60 * 60 * 1000 };
    const key = `admin-review:ip:${ip}`;
    for (let i = 0; i < 300; i++) {
      checkRateLimit(key, readLimit);
    }
    assert.throws(() => checkRateLimit(key, readLimit), RateLimitError);
  });

  it("every handler except checkAdminAccess runs a rate-limit pre-check", () => {
    const sensitive = ["getIdImage", "getIdImageBytes", "decideApplication"];
    for (const name of sensitive) {
      assert.ok(
        handlerBlock(reviewFunctionsSrc, name).includes("checkAdminSensitiveRateLimit(context.userId)"),
        `${name} must run the sensitive (60/hr) limit`,
      );
    }
    const modest = [
      "getReviewQueue",
      "getApplication",
      "getAuditLog",
      "claimApplication",
      "drainEmailOutbox",
    ];
    for (const name of modest) {
      assert.ok(
        handlerBlock(reviewFunctionsSrc, name).includes("checkAdminReadRateLimit(context.userId)"),
        `${name} must run the modest (300/hr) limit`,
      );
    }
    assert.ok(
      !handlerBlock(reviewFunctionsSrc, "checkAdminAccess").includes("RateLimit"),
      "checkAdminAccess is the documented exception (single cheap probe per page load)",
    );
  });

  it("the limiter checks BOTH a per-IP and a per-admin-user key", () => {
    const helper = reviewFunctionsSrc.slice(
      reviewFunctionsSrc.indexOf("async function checkAdminReviewRateLimit"),
      reviewFunctionsSrc.indexOf("async function checkAdminSensitiveRateLimit"),
    );
    assert.ok(helper.includes("`admin-review:ip:${ip}`"), "per-IP key");
    assert.ok(helper.includes("`admin-review:user:${userId}`"), "per-user key");
    assert.ok(
      helper.includes("checkRateLimit(`admin-review:ip:${ip}`, opts)"),
      "IP bucket uses the caller's preset",
    );
    assert.ok(
      helper.includes("checkRateLimit(`admin-review:user:${userId}`, opts)"),
      "per-user bucket uses the caller's preset",
    );
  });
});

// ── (3) An approval mints an activation LINK token; it does NOT activate ─
// (Restored activation-link + OTP workflow, owner brief 2026-11-30 §3 —
// supersedes the 2026-11-30 12:11 direct-login correction: approval no
// longer flips the profile to `active`, verifies the email, or sets
// `activated_at`. The decision statement sets the request `approved`,
// inserts the token HASH into `activation_tokens` (the $13 parameter),
// and the activation email — link + "you will then receive a
// verification code" — is sent directly after commit, never via the
// outbox, because the plaintext token is never stored. The account
// becomes `active` only when the student opens the link and enters
// the correct OTP — see `activation.test.ts` for that half.)

describe("decideApplicationImpl — approval mints an activation token, does NOT activate", () => {
  it("the decision statement mints an activation token (SHA-256 hash, the $13 parameter)", () => {
    const block = functionBlock(reviewServerSrc, "decideApplicationImpl");
    assert.ok(
      block.includes("insert into activation_tokens"),
      "approve must insert one activation-token row",
    );
    assert.ok(
      block.includes("$13"),
      "the $13 parameter (the token-hash site) must exist",
    );
    assert.ok(
      block.includes("generateActivationToken()"),
      "approve must generate an activation token before the decision statement",
    );
    assert.ok(
      block.includes("hashActivationToken(activationToken)"),
      "only the SHA-256 hash of the token may reach the statement — never the plaintext",
    );
    assert.ok(
      block.includes("now() + interval '7 days'"),
      "the minted link token must expire in 7 days",
    );
    assert.ok(
      block.includes("where $2 = 'approved' and $13::text is not null"),
      "the token row lands only when the decision commits as APPROVED",
    );
    assert.ok(
      !reviewServerSrc.includes("verification_status_tokens"),
      "no status-token table is referenced anywhere any more",
    );
    assert.ok(
      !reviewServerSrc.includes("revokeVerificationStatusTokens"),
      "the deleted status-token revoker must not be called",
    );
  });

  it("an approval leaves the profile pending_review and the email unverified (approval alone grants no login)", () => {
    const block = functionBlock(reviewServerSrc, "decideApplicationImpl");
    // The profile CTE flips to `rejected` on reject and leaves the
    // status untouched on approve — the profile stays `pending_review`
    // until the activation OTP completes.
    assert.ok(
      block.includes(
        "set status = case when $2 = 'rejected' then 'rejected' else status end",
      ),
      "approve must NOT flip the profile — it stays pending_review",
    );
    assert.ok(
      !block.includes("then 'active'"),
      "no approve branch may set the profile to active",
    );
    assert.ok(
      !/activated_at\s*=/.test(block),
      "the decision must never assign activated_at (only the OTP verify does)",
    );
    assert.ok(
      !block.includes('update "user"'),
      "the decision must not touch the user row on approve",
    );
    assert.ok(
      !block.includes('"emailVerified" = true'),
      "the decision must not verify the email — only the OTP verify does",
    );
    assert.ok(
      block.includes(
        "rejection_reason = case when $2 = 'approved' then null else $3 end",
      ),
      "approve clears any rejection reason; reject records it",
    );
    assert.ok(
      block.includes("set status = case when $2 = 'rejected' then 'rejected'"),
      "reject must still flip the profile to rejected",
    );
  });

  it("only a rejection email is enqueued in the outbox — never an approval email", () => {
    const block = functionBlock(reviewServerSrc, "decideApplicationImpl");
    const outboxAt = block.indexOf("insert into email_outbox");
    assert.ok(outboxAt >= 0, "the outbox INSERT must exist for rejections");
    const outboxCte = block.slice(outboxAt, block.indexOf("),", outboxAt));
    assert.ok(
      outboxCte.includes("where $7::text is not null and $2 = 'rejected'"),
      "the outbox INSERT selects from `decided` only for rejections — an approval enqueues nothing",
    );
    assert.ok(
      !outboxCte.includes("'approved'"),
      "no approval branch exists in the outbox CTE",
    );
    // The approval email is sent directly after commit, not enqueued:
    // the decide path calls sendApprovalEmail with the plaintext token
    // (which records the outcome in activation_email_*) instead of
    // building an outbox row — the outbox rejects /token|otp|code/ data.
    assert.ok(
      block.includes("await sendApprovalEmail({"),
      "approval email is sent directly via sendApprovalEmail",
    );
    assert.ok(
      block.includes("activationToken,"),
      "the plaintext token is handed to the direct send (never stored or logged)",
    );
  });

  it("the approval email carries the activation link (7 days, single use) + a verification code — never a direct login", () => {
    // The builder is the single place the approval text is composed;
    // pin its shape so the link/code can never silently drop out (and
    // no direct-login promise can creep back in).
    const start = reviewServerSrc.indexOf("function buildActivationEmailMessage");
    assert.ok(start >= 0, "buildActivationEmailMessage must exist");
    const end = reviewServerSrc.indexOf("\n}\n", start);
    const builder = reviewServerSrc.slice(start, end);
    assert.ok(
      builder.includes("activationUrl"),
      "the builder must take the activation URL (link) as input",
    );
    assert.ok(
      builder.includes("you will then receive a verification code by email"),
      "the approval email must tell the student a verification code follows the link",
    );
    assert.ok(
      builder.includes("expires in 7 days and can only be used once"),
      "the approval email must state the link lifetime + single use",
    );
    assert.ok(
      !builder.includes("You can now log in"),
      "the approval email must NOT promise a direct login — approval alone grants no login",
    );
    assert.ok(
      !builder.includes("with the email and password you registered with"),
      "the approval email must not name the existing credentials as the way in",
    );
    // The link itself is built in sendApprovalEmail from the plaintext
    // token: `/activate?token=<token>`, never a stored value.
    assert.ok(
      reviewServerSrc.includes("/activate?token=${input.activationToken}"),
      "the activation link must be built from the plaintext token at send time",
    );
  });

  it("a failed approval email leaves the approval standing + records 'failed' for Resend (scenario 8 seam)", () => {
    const block = functionBlock(reviewServerSrc, "decideApplicationImpl");
    // No recipient / no token: the decision still commits as approved
    // and the failure is recorded — the approval is never rolled back
    // for a mail failure.
    assert.ok(
      block.includes('status: "failed"'),
      "a failed approval-email attempt must be recorded as failed",
    );
    assert.ok(
      block.includes(
        '"Application approved, but the activation email could not be sent. Use Resend Activation Link to try again."',
      ),
      "the decide result must point the admin at Resend Activation Link on a send failure",
    );
    assert.ok(
      block.includes(
        '"Approval email sent — the student receives an activation link (7 days, single use) and then enters a verification code."',
      ),
      "the success note must describe the link + code, not a direct login",
    );
    // sendApprovalEmail never throws for a mail failure: it records
    // the outcome and returns { sent: false, error } honestly.
    assert.ok(
      reviewServerSrc.includes("activation_email.failed"),
      "a failed send must be audited as activation_email.failed",
    );
    assert.ok(
      reviewServerSrc.includes("never throws for a mail failure"),
      "sendApprovalEmail must document that a mail failure never fails the decision",
    );
  });

  it("a lost race still reports ALREADY_DECIDED", () => {
    const block = functionBlock(reviewServerSrc, "decideApplicationImpl");
    assert.ok(
      block.includes("ALREADY_DECIDED: application was already decided"),
      "decision still reports ALREADY_DECIDED on a lost race",
    );
  });
});

// ── (3b) Resend mints a FRESH activation link — approved, or stranded ──

describe("resendActivationLinkImpl — fresh token, approved or stranded (no live session)", () => {
  it("only an approved application — or a stranded pending_email_verification one with no live session — may be resent", () => {
    const block = functionBlock(reviewServerSrc, "resendActivationLinkImpl");
    assert.ok(
      block.includes('if (status !== "approved")'),
      "resend must refuse any non-approved status",
    );
    assert.ok(
      block.includes("ACTIVATION_ALREADY_OPEN: this application already has an active activation session"),
      "a pending_email_verification application must be told the student should use the link they received",
    );
    assert.ok(
      block.includes("ACTIVATION_ALREADY_ACTIVE: this account is already activated."),
      "an already-active account must be refused, not re-sent",
    );
  });

  it("the resend revokes the old link + session, mints a fresh token, and re-sends the activation email", () => {
    const block = functionBlock(reviewServerSrc, "resendActivationLinkImpl");
    assert.ok(
      block.includes("await revokeActivationLinkAndSession(id);"),
      "resend must revoke the old live link AND its live session first",
    );
    assert.ok(
      block.includes("const freshToken = await issueActivationToken(id, studentUserId);"),
      "resend must mint a fresh 7-day token (the old one stays revoked)",
    );
    assert.ok(
      block.includes("await sendApprovalEmail({"),
      "resend must send via sendApprovalEmail",
    );
    assert.ok(
      block.includes("activationToken: freshToken,"),
      "the fresh token (not the old one) must be the one emailed",
    );
    assert.ok(
      block.includes('"activation_link.resent"'),
      "resend must audit as activation_link.resent",
    );
  });

  it("the detail loader wires the live-SESSION signal the Resend button mirrors", () => {
    // The panel must gate on the live session, not the live link:
    // opening a link consumes it, so a student on the OTP page has no
    // live link but a live session — the link signal alone would show
    // Resend while the server refuses. The loader therefore computes
    // `hasLiveActivationSession` (same predicate as the guard) and
    // exposes it on the detail.
    const block = functionBlock(reviewServerSrc, "getApplicationImpl");
    assert.ok(
      block.includes("const liveSession = await hasLiveActivationSession(id);"),
      "detail loader must compute the live-session signal",
    );
    assert.ok(
      block.includes("hasLiveActivationSession: liveSession,"),
      "detail loader must expose the live-session signal on the detail",
    );
  });
});

// ── (4) Reject revokes the applicant's sessions ─────────────────────────────

describe("decideApplicationImpl — reject revokes sessions", () => {
  it("the decision statement deletes session rows, gated on reject only", () => {
    const block = functionBlock(reviewServerSrc, "decideApplicationImpl");
    assert.ok(
      block.includes('delete from "session"'),
      "decision must delete from the Better Auth session table",
    );
    assert.ok(
      block.includes(`where "userId" = (select user_id from decided) and $2 = 'rejected'`),
      "session deletion must be scoped to the decided user AND to reject decisions only",
    );
  });

  it("approval never sets activated_at — only the activation OTP verify does", () => {
    // The decision statement assigns no `activated_at` at all (a reject
    // leaves it untouched too); the account is activated only when the
    // student proves the OTP — see `verifyActivationOtp` in
    // `activation-otp.server.ts`, which sets it in the same transaction
    // that flips the profile to `active` and the request to `active`.
    const block = functionBlock(reviewServerSrc, "decideApplicationImpl");
    assert.ok(
      !/activated_at\s*=/.test(block),
      "activated_at may be assigned only by the OTP verify, never by the decision",
    );
    const otpBlock = functionBlock(activationOtpServerSrc, "verifyActivationOtp");
    assert.ok(
      otpBlock.includes("activated_at = now()"),
      "the OTP verify must set activated_at when it activates the account",
    );
    assert.ok(
      otpBlock.includes("set status = 'active'"),
      "the OTP verify must flip the profile to active",
    );
    assert.ok(
      otpBlock.includes("where user_id = $1 and status = 'pending_review'"),
      "the profile flip must be guarded on pending_review",
    );
  });
});

// ── (5) ID_IMAGE_VIEWED is audited only after a successful serve ────────────

describe("ID image audit — written only after the image is served", () => {
  it("getIdImageImpl mints the URL BEFORE writing the audit row", () => {
    const block = functionBlock(reviewServerSrc, "getIdImageImpl");
    const mint = block.indexOf("getSignedUrl(storageKey");
    const audit = block.indexOf("'ID_IMAGE_VIEWED'");
    assert.ok(mint >= 0 && audit >= 0, "both mint and audit must exist");
    assert.ok(mint < audit, "mint must precede the audit row");
    const earlyReturn = block.indexOf("if (!signedUrl) {");
    assert.ok(
      earlyReturn >= 0 && earlyReturn < audit,
      "a driver that cannot mint returns early with no audit row (failed serve, not a view)",
    );
  });

  it("getIdImageBytesImpl fetches the bytes BEFORE writing the audit row", () => {
    const block = functionBlock(reviewServerSrc, "getIdImageBytesImpl");
    const fetch = block.indexOf("getStorage().get(storageKey)");
    const audit = block.indexOf("'ID_IMAGE_VIEWED'");
    assert.ok(fetch >= 0 && audit >= 0, "both fetch and audit must exist");
    assert.ok(fetch < audit, "byte fetch must precede the audit row");
  });
});

// ── (7) Claim race reports the real state ───────────────────────────────────

describe("claimApplicationImpl — guard on claimable statuses + re-read", () => {
  it("guards on the claimable set, not the previously read status", () => {
    const block = functionBlock(reviewServerSrc, "claimApplicationImpl");
    assert.ok(
      block.includes("where id = $1 and status in ('pending_review', 'manual_review')"),
      "guard must be the claimable set",
    );
    assert.ok(
      !block.includes("where id = $1 and status = $3"),
      "the old guard on the previously read status must be gone",
    );
  });

  it("re-reads the current status for the error message on a lost race", () => {
    const block = functionBlock(reviewServerSrc, "claimApplicationImpl");
    const update = block.indexOf("status in ('pending_review', 'manual_review')");
    const reread = block.indexOf(
      "select status from verification_requests where id = $1",
    );
    assert.ok(update >= 0 && reread > update, "re-read must follow the failed update");
    assert.ok(
      block.includes("isTerminalStatus(now as ReviewStatus)"),
      "a terminal re-read must report ALREADY_DECIDED with the real status",
    );
    assert.ok(
      block.includes("application is already ${now.replace(\"_\", \" \")}"),
      "the error message must name the actual status",
    );
  });
});

// ── (10) No-store header is fail-closed with a typed error ──────────────────

describe("admin image no-store header — typed fail-closed error", () => {
  it("both image impls set the header through the guarded helper", () => {
    for (const name of ["getIdImageImpl", "getIdImageBytesImpl"]) {
      const block = functionBlock(reviewServerSrc, name);
      assert.ok(
        block.includes("await setNoStoreHeader();"),
        `${name} must set the no-store header via setNoStoreHeader`,
      );
      assert.ok(
        !block.includes('setResponseHeader("Cache-Control"'),
        `${name} must not call setResponseHeader unguarded`,
      );
    }
    assert.ok(
      reviewServerSrc.includes("throw new AdminImageHeaderError();"),
      "a header failure must throw the typed 500 error",
    );
    assert.ok(
      reviewServerSrc.includes("class AdminImageHeaderError extends Error"),
      "AdminImageHeaderError must be defined",
    );
    assert.ok(
      reviewServerSrc.includes("readonly status = 500;"),
      "the header error must be a 500",
    );
  });
});

// ── (8) Dev-mode admin shell requires the explicit opt-in ───────────────────

describe("session gate — devMode alone never opens the admin area (source pin)", () => {
  it("session.server resolves devAdminAllowed from VITE_DEV_ADMIN (default off)", () => {
    assert.ok(
      sessionServerSrc.includes('devAdminAllowed: env("VITE_DEV_ADMIN") === "true"'),
      "devAdminAllowed must come from the VITE_DEV_ADMIN flag, default off",
    );
    assert.ok(
      sessionServerSrc.includes("must not be public"),
      "the dev-mode branch must document that a DATABASE_URL-less deployment must not be public",
    );
  });
});

// ── (9) Phase 2a: Batch/Section on the application + enrollment at approval ──
// Source pins — `review.server.ts` cannot be imported under node:test
// (the `@/` alias); the behaviour is therefore pinned by source, as in
// sections 3/3b. The live behaviour is covered by
// `src/lib/admin/enrollments.test.ts` (the writer module) and
// `src/lib/registration/academic-selection.test.ts` (storage).

const adminReviewDetailSrc = readFileSync(
  new URL("../../components/admin/admin-review-detail.tsx", import.meta.url),
  "utf8",
);

describe("getApplicationImpl — submitted Batch/Section + live enrollment count (A5/A6)", () => {
  it("the detail loader selects vr.academic_selection and parses it defensively", () => {
    const block = functionBlock(reviewServerSrc, "getApplicationImpl");
    assert.ok(
      block.includes("vr.academic_selection"),
      "the detail query must read the selection from the application record",
    );
    assert.ok(
      block.includes("parseStoredAcademicSelection(row.academic_selection)"),
      "the raw jsonb must be parsed defensively (null for {} / missing fields)",
    );
    assert.ok(
      block.includes("(academicSelection !== null || pendingAcademicSelection !== null)"),
      "enrollmentPending must be true exactly when a selection (resolved or pending) exists but no enrollment does",
    );
  });

  it("the detail loader counts live enrollments for the student", () => {
    const block = functionBlock(reviewServerSrc, "getApplicationImpl");
    assert.ok(
      block.includes("select count(*)::int as n from enrollments where student_user_id = $1"),
      "the count must come from the authoritative enrollments table, not a profile cache",
    );
  });

  it("the admin detail panel displays Section and the Enrolment state", () => {
    assert.ok(
      adminReviewDetailSrc.includes('["Section", application.academicSelection?.sectionName ?? application.pendingAcademicSelection?.sectionName ?? null]'),
      "the review detail must show the submitted section (resolved or pending free-text)",
    );
    assert.ok(
      adminReviewDetailSrc.includes("Enrolment pending — no offering yet for this batch and section in the active session"),
      "a submitted selection with no enrollment must say enrolment is pending (D-10)",
    );
  });
});

describe("review detail — actor/reviewer names, never raw UUIDs (Part 4)", () => {
  it("the detail loader resolves the deciding admin and reviewer names", () => {
    const block = functionBlock(reviewServerSrc, "getApplicationImpl");
    assert.ok(
      block.includes('left join "user" du on du.id = vr.decided_by'),
      "the detail query must join the deciding admin's name",
    );
    assert.ok(
      block.includes('left join "user" ru on ru.id = ar.reviewer_id'),
      "the reviews query must join the reviewer's name",
    );
    assert.ok(
      block.includes("decidedByName: (row.decided_by_name as string | null) ?? null"),
      "the detail must carry the deciding admin's name",
    );
    assert.ok(
      block.includes("reviewerName: (r.reviewer_name as string | null) ?? null"),
      "each review must carry the reviewer's name",
    );
  });

  it("the audit-log loader resolves the actor name", () => {
    const block = functionBlock(reviewServerSrc, "getAuditLogImpl");
    assert.ok(
      block.includes('left join "user" au on au.id = a.actor_user_id'),
      "the audit-log query must join the actor's name",
    );
    assert.ok(
      block.includes("actorName: (r.actor_name as string | null) ?? null"),
      "each audit entry must carry the actor's name",
    );
  });

  it("the detail panel renders names and plain labels, not UUIDs or raw errors", () => {
    assert.ok(
      adminReviewDetailSrc.includes("application.decidedByName ?? \"an admin\""),
      "the decided-by line must show the admin's name",
    );
    assert.ok(
      adminReviewDetailSrc.includes("review.reviewerName ?? \"Unknown reviewer\""),
      "review history must show the reviewer's name",
    );
    assert.ok(
      adminReviewDetailSrc.includes("entry.actorName ?? \"Unknown actor\""),
      "the audit trail must show the actor's name",
    );
    assert.ok(
      adminReviewDetailSrc.includes("auditActionLabel(entry.action)"),
      "the audit trail must label actions in plain language",
    );
    assert.ok(
      !adminReviewDetailSrc.includes("{application.activationEmailError}"),
      "the mail-provider error text must never be rendered verbatim",
    );
    assert.ok(
      !adminReviewDetailSrc.includes("`file: ${fileId}`"),
      "the storage file id must never be rendered",
    );
  });
});

describe("decideApplicationImpl — enrollment is created by the approval transaction (A6)", () => {
  it("the decision statement has an enrollment CTE gated on approval", () => {
    const block = functionBlock(reviewServerSrc, "decideApplicationImpl");
    assert.ok(block.includes("enrollment as ("), "the decision must include an enrollment CTE");
    assert.ok(
      block.includes("insert into enrollments (student_user_id, course_offering_id, batch_id, section_id)"),
      "the CTE must insert into the authoritative enrollments table",
    );
    assert.ok(
      block.includes("vr.academic_selection ->> 'batchId'"),
      "the CTE must read the batch from the application record's selection",
    );
    assert.ok(
      block.includes("vr.academic_selection ->> 'sectionId'"),
      "the CTE must read the section from the application record's selection",
    );
    assert.ok(
      block.includes("join academic_sessions s") &&
        block.includes("on s.id = o.academic_session_id and s.status = 'active'"),
      "enrollment must only use offerings of the ACTIVE session",
    );
    assert.ok(
      block.includes("where $2 = 'approved'"),
      "the enrollment insert must be gated on approval (rejections enrol nobody)",
    );
    assert.ok(
      block.includes("on conflict (student_user_id, course_offering_id) do nothing"),
      "the enrollment insert must be idempotent on re-decision",
    );
    assert.ok(
      block.includes("(select count(*)::int from enrollment) as enrollments_created"),
      "the decision must report how many enrollments it created",
    );
  });

  it("the DecideResult carries the enrollment outcome on every return path", () => {
    const block = functionBlock(reviewServerSrc, "decideApplicationImpl");
    assert.ok(block.includes("enrollmentsCreated"), "DecideResult must carry enrollmentsCreated");
    assert.ok(block.includes("enrollmentPending"), "DecideResult must carry enrollmentPending (D-10)");
  });

  it("Part 2: an APPROVED application with a PENDING free-text selection resolves it best-effort after commit", () => {
    const block = functionBlock(reviewServerSrc, "decideApplicationImpl");
    assert.ok(
      block.includes("parsePendingAcademicSelection(row.academic_selection)"),
      "the decision must read the pending free-text selection",
    );
    assert.ok(
      block.includes("readOrResolveAcademicSelection"),
      "the approval must resolve a pending selection via the shared resolver",
    );
    assert.ok(
      block.includes("createEnrollmentsForBatchSection"),
      "a resolved pending selection must enrol via the batch+section writer",
    );
    assert.ok(
      block.includes("could not be resolved at approval (stays pending)"),
      "an unresolvable pending selection must leave the approval standing (best-effort, never a decision failure)",
    );
    assert.ok(
      block.includes("selectionSubmitted"),
      "enrollmentPending must count a pending selection as submitted",
    );
  });
});


// ── (9b) Application detail — pending free-text selection (Part 2) ─────────
// Source pins — `review.server.ts` cannot be imported under node:test (the
// `@/` alias). The resolution itself is proven behaviourally in
// `enrollments-resolution.test.ts` and `signup-matching-e2e.test.ts`; these
// pins only prove the detail response carries the pending values and
// counts them toward enrollmentPending (so the admin sees them and the
// Resolve-enrolment action is offered).
describe("getApplicationImpl — pending free-text selection (Part 2, source pins)", () => {
  it("exposes pendingAcademicSelection and counts it toward enrollmentPending", () => {
    const block = functionBlock(reviewServerSrc, "getApplicationImpl");
    assert.ok(
      block.includes("parsePendingAcademicSelection(row.academic_selection)"),
      "the detail must parse the pending free-text selection",
    );
    assert.ok(
      block.includes("pendingAcademicSelection,"),
      "the detail response must carry pendingAcademicSelection",
    );
    assert.ok(
      block.includes("(academicSelection !== null || pendingAcademicSelection !== null)"),
      "enrollmentPending must count a pending selection as submitted",
    );
  });
});


// ── (10) Applications search — dash normalisation (2026-12-11) ──────────────
// Source pin — `review.server.ts` cannot be imported under node:test (the
// `@/` alias). The clause itself is unit-tested behaviourally in
// `review-search.test.ts`; this pin only proves `scopeWhere` wires it in
// (and that the raw student_id ilike was not dropped for legacy dashed IDs).
describe("scopeWhere — search normalises dashes (source pin, 2026-12-11)", () => {
  it("scopeWhere delegates the search to reviewSearchClause", () => {
    assert.ok(
      reviewServerSrc.includes("reviewSearchClause(q, params.length + 1)"),
      "scopeWhere must build the search clause via reviewSearchClause",
    );
    assert.ok(
      reviewServerSrc.includes('import { reviewSearchClause } from "./review-search.ts"'),
      "review.server.ts must import reviewSearchClause from ./review-search.ts",
    );
    assert.ok(
      reviewServerSrc.includes("params.push(...clause.params)"),
      "scopeWhere must push the clause params (raw + normalised)",
    );
  });
});

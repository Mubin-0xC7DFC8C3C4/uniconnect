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
import { revokeVerificationStatusTokens } from "../registration/verification-status.server.ts";

// ── Scope notes (what ran, what is pinned by source, and why) ──────────────
// This file owns the Wave 1 remediation tests for `@/lib/admin/review.server`
// and `@/lib/admin/review.functions`.
//
// WHAT RAN BEHAVIOURALLY (real code, real assertions):
// - `isValidAdminScope` (fix 1): the pure rule `requireAdmin` enforces —
//   moderator + NULL/blank university -> invalid; moderator + university
//   -> valid; platform_admin (unscoped by design) -> always valid.
// - `revokeVerificationStatusTokens` (fix 3): the shared function the
//   decision path now calls — the exact UPDATE text + params against a
//   fake DbPort, and its best-effort contract (a throwing DB never fails
//   the caller).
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
//   below, following the precedent in
//   `./registration/student-images.functions.test.ts` (which pins the
//   student-image wrapper the same way) and
//   `./registration/document-recovery-guards.test.ts`.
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

// ── (1) Moderator with NULL university is rejected, not unscoped ───────────

describe("isValidAdminScope — moderator NULL university is fail-closed", () => {
  it("platform_admin is unscoped by design (null university is valid)", () => {
    assert.equal(isValidAdminScope("platform_admin", null), true);
    assert.equal(isValidAdminScope("platform_admin", "Metropolitan University"), true);
  });

  it("university_moderator with a university is valid", () => {
    assert.equal(
      isValidAdminScope("university_moderator", "Metropolitan University"),
      true,
    );
  });

  it("university_moderator with NULL university is invalid (fail-open prevented)", () => {
    assert.equal(isValidAdminScope("university_moderator", null), false);
  });

  it("university_moderator with a blank university is invalid", () => {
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
      "a moderator with NULL university must get the 403 AdminForbiddenError",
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

// ── (3) Status tokens are revoked by an admin decision ──────────────────────

describe("revokeVerificationStatusTokens — called by the decision path", () => {
  it("marks every live token for the request consumed (exact UPDATE + params)", async () => {
    const calls: { text: string; params: unknown[] }[] = [];
    const fakeDb = {
      query: async (text: string, params: unknown[] = []) => {
        calls.push({ text, params });
        return [];
      },
    };
    await revokeVerificationStatusTokens("req-1", { db: fakeDb });
    assert.equal(calls.length, 1);
    assert.ok(
      calls[0].text.includes("update verification_status_tokens set consumed_at = now()"),
      "must consume tokens, not delete them",
    );
    assert.ok(
      calls[0].text.includes("where verification_request_id = $1 and consumed_at is null"),
      "must scope to the decided request and only live tokens",
    );
    assert.deepEqual(calls[0].params, ["req-1"]);
  });

  it("never throws: a missing token table cannot fail a committed decision", async () => {
    const throwingDb = {
      query: async () => {
        throw new Error('relation "verification_status_tokens" does not exist');
      },
    };
    const logged: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      await revokeVerificationStatusTokens("req-1", { db: throwingDb });
    } finally {
      console.error = originalError;
    }
    assert.ok(logged.length >= 1, "the failure is logged, not thrown");
  });

  it("decideApplicationImpl calls the revoker after a successful decision", () => {
    const block = functionBlock(reviewServerSrc, "decideApplicationImpl");
    const decidedThrow = block.indexOf("ALREADY_DECIDED: application was already decided");
    const revokeCall = block.indexOf("await revokeVerificationStatusTokens(id);");
    assert.ok(decidedThrow >= 0, "decision still reports ALREADY_DECIDED on a lost race");
    assert.ok(revokeCall >= 0, "decision must call revokeVerificationStatusTokens");
    assert.ok(
      revokeCall > decidedThrow,
      "revocation runs only after the decision is known to have committed",
    );
    assert.ok(
      reviewServerSrc.includes(
        'import { revokeVerificationStatusTokens } from "@/lib/registration/verification-status.server"',
      ),
      "revoker is imported from the registration module (no import cycle: that module has no runtime path back to review.server)",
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

  it("activated_at is NOT cleared on reject (owner decision pending — left as-is)", () => {
    const block = functionBlock(reviewServerSrc, "decideApplicationImpl");
    assert.ok(
      block.includes("activated_at = case when $2 = 'approved' then now() else activated_at end"),
      "reject must leave activated_at untouched",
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

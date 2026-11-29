import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  __resetRateLimitsForTests,
  checkRateLimit,
  OTP_VERIFY_IP_LIMIT,
  RateLimitError,
  REGISTRATION_IP_LIMIT,
  STATUS_TOKEN_IP_LIMIT,
} from "../rate-limit.server.ts";

const here = dirname(fileURLToPath(import.meta.url));
const functionsSource = readFileSync(
  join(here, "document-recovery.functions.ts"),
  "utf8",
);
const isolationSource = readFileSync(
  join(here, "..", "auth", "isolation.server.ts"),
  "utf8",
);

/** Source of one exported handler, up to the next export. */
function handlerBlock(source: string, name: string): string {
  const start = source.indexOf(`export const ${name}`);
  assert.ok(start >= 0, `handler ${name} not found`);
  const next = source.indexOf("export const ", start + 1);
  return next === -1 ? source.slice(start) : source.slice(start, next);
}

function assertGuardBefore(
  block: string,
  guardCall: string,
  later: string,
  what: string,
): void {
  const guardAt = block.indexOf(guardCall);
  assert.ok(guardAt >= 0, `${what}: ${guardCall} missing`);
  const laterAt = block.indexOf(later);
  assert.ok(laterAt >= 0, `${what}: ${later} missing`);
  assert.ok(
    guardAt < laterAt,
    `${what}: guard must run before ${later}`,
  );
}

/**
 * G8 — CSRF + per-IP rate limiting on the document-recovery handlers.
 *
 * Handler-level behavioural tests are not possible in node --test: the
 * handlers need a TanStack Start request context (`getRequest()` throws
 * outside one — see the S-14 note in `src/lib/security.test.ts`), and
 * the `.functions.ts` module cannot even be imported here (it uses the
 * `@/` alias). So, following that established precedent, the wiring is
 * pinned by source (the guard exists, runs first, with the right
 * keys/limits), and the behaviour the guard relies on is tested
 * directly against the real limiter with the exact keys and limit
 * presets the handlers use. A live-browser pass (same-origin succeeds,
 * cross-site POST fails 403) is still a staging check.
 */
describe("G8 wiring pins (document-recovery.functions.ts)", () => {
  it("the shared guard runs the same-site check before the rate limit", () => {
    const start = functionsSource.indexOf(
      "async function guardRecoveryRequest(",
    );
    assert.ok(start >= 0, "guardRecoveryRequest missing");
    const guard = functionsSource.slice(start, start + 3000);
    const csrfAt = guard.indexOf("assertSameSiteRequest()");
    const limitAt = guard.indexOf("checkRateLimit(");
    assert.ok(csrfAt >= 0, "guard must call assertSameSiteRequest()");
    assert.ok(limitAt >= 0, "guard must call checkRateLimit()");
    assert.ok(
      csrfAt < limitAt,
      "same-site check must run before the rate limit",
    );
    assert.match(
      guard,
      /instanceof rateLimit\.RateLimitError\) return toFailure\(err\)/,
      "a limiter rejection must map to the 429 failure union via toFailure",
    );
  });

  it("the guard uses the registration/resubmit limit presets and recovery key prefixes", () => {
    const start = functionsSource.indexOf(
      "async function guardRecoveryRequest(",
    );
    const guard = functionsSource.slice(start, start + 3000);
    assert.match(guard, /REGISTRATION_IP_LIMIT/, "upload kind");
    assert.match(guard, /OTP_VERIFY_IP_LIMIT/, "retry kind");
    assert.match(guard, /STATUS_TOKEN_IP_LIMIT/, "state kind");
    assert.match(guard, /recovery-upload/, "upload key prefix");
    assert.match(guard, /recovery-retry/, "retry key prefix");
    assert.match(guard, /recovery-state/, "state key prefix");
  });

  it("recoverDocumentsByToken: CSRF + upload limit before storage/verification", () => {
    const block = handlerBlock(functionsSource, "recoverDocumentsByToken");
    assertGuardBefore(
      block,
      'guardRecoveryRequest("upload", { sameSite: true })',
      "resolveRecoveryStorageAndVerification()",
      "recoverDocumentsByToken",
    );
    assert.ok(
      block.indexOf("recoverDocuments(") >
        block.indexOf('guardRecoveryRequest("upload"'),
      "guard must run before recoverDocuments",
    );
  });

  it("retryVerificationByToken: CSRF + retry limit before storage/verification", () => {
    const block = handlerBlock(functionsSource, "retryVerificationByToken");
    assertGuardBefore(
      block,
      'guardRecoveryRequest("retry", { sameSite: true })',
      "resolveRecoveryStorageAndVerification()",
      "retryVerificationByToken",
    );
    assert.ok(
      block.indexOf("retryVerification(") >
        block.indexOf('guardRecoveryRequest("retry"'),
      "guard must run before retryVerification",
    );
  });

  it("getRecoveryStateByToken: rate limit only (read-only GET, mirrors getVerificationStatusByToken)", () => {
    const block = handlerBlock(functionsSource, "getRecoveryStateByToken");
    assertGuardBefore(
      block,
      'guardRecoveryRequest("state", { sameSite: false })',
      "getRecoveryState(",
      "getRecoveryStateByToken",
    );
    assert.ok(
      !block.includes("assertSameSiteRequest"),
      "the GET-by-token read must not add its own same-site check",
    );
  });

  it("session handlers: rate limit, CSRF via authMiddleware (not repeated)", () => {
    for (const [name, kind] of [
      ["getMyRecoveryState", "state"],
      ["recoverMyDocuments", "upload"],
      ["retryMyVerification", "retry"],
    ] as const) {
      const block = handlerBlock(functionsSource, name);
      assert.ok(
        block.includes(".middleware([authMiddleware])"),
        `${name} must keep authMiddleware`,
      );
      assert.ok(
        block.includes(
          `guardRecoveryRequest("${kind}", { sameSite: false })`,
        ),
        `${name} must run the ${kind} rate-limit guard`,
      );
      assert.ok(
        !block.includes("assertSameSiteRequest"),
        `${name} must not repeat the same-site check authMiddleware already ran`,
      );
    }
  });
});

describe("G8 CSRF allow-list (isolation.server.ts)", () => {
  it("same-origin and non-browser callers pass the check the handlers now run", () => {
    // The token-based flow must keep working for the app's own client
    // and for server-to-server callers: only scripted cross-site
    // requests are rejected. Pins the allow-list, not the wiring.
    assert.match(
      isolationSource,
      /if \(!site \|\| site === "same-origin" \|\| site === "none"\) return;/,
      "no Sec-Fetch-Site header, same-origin, or none must pass",
    );
    assert.match(
      isolationSource,
      /throw new CrossSiteRequestError\(\);/,
      "anything else must throw",
    );
    assert.match(
      isolationSource,
      /readonly status = 403;/,
      "a cross-site rejection is a 403",
    );
  });

  it("a present Origin/Referer must match the app origin (Wave 1, fix 9)", () => {
    // Defence in depth: Sec-Fetch-Site is absent on non-browser requests,
    // so a request that omits it but carries a foreign Origin/Referer
    // must still be rejected — while callers that omit BOTH headers
    // (tests, server-to-server) keep passing.
    // (2026-11-29: the check moved into the pure `checkSameSiteRequest`
    // and the accepted set became `ownOrigins` — request.url's origin
    // PLUS the deployer-configured public origin, for reverse-proxy
    // deployments. The pins below match the new shape, same intent.)
    assert.match(
      isolationSource,
      /origin: h\.get\("origin"\),/,
      "the Origin header must be read from the request",
    );
    assert.match(
      isolationSource,
      /if \(origin && ownOrigins\.size > 0 && !ownOrigins\.has\(originOf\(origin\) \?\? ""\)\)/,
      "a present Origin matching neither own origin must reject",
    );
    assert.match(
      isolationSource,
      /referer: h\.get\("referer"\),/,
      "the Referer header must be read from the request",
    );
    assert.match(
      isolationSource,
      /!isTopLevelGet &&\s+!ownOrigins\.has\(originOf\(referer\) \?\? ""\)/,
      "a present Referer matching neither own origin must reject except on a top-level GET navigation",
    );
    // Enforcement is conditional on the header being present — the
    // checks must not reject header-less callers.
    assert.match(
      isolationSource,
      /function originOf\(value: string\): string \| null/,
      "origin parsing must be a helper that fails closed on garbage",
    );
  });
});

describe("G8 rate-limit behaviour (real limiter, handlers' exact keys/limits)", () => {
  const ip = "203.0.113.7";

  beforeEach(() => {
    __resetRateLimitsForTests();
  });

  it("recovery upload: 5 attempts per IP per hour, 6th -> 429 RATE_LIMITED", () => {
    const key = `recovery-upload:ip:${ip}`;
    for (let n = 0; n < REGISTRATION_IP_LIMIT.limit; n++) {
      assert.doesNotThrow(
        () => checkRateLimit(key, REGISTRATION_IP_LIMIT),
        `attempt ${n + 1} (legitimate re-upload) must pass`,
      );
    }
    assert.throws(
      () => checkRateLimit(key, REGISTRATION_IP_LIMIT),
      (err: unknown) => {
        assert.ok(err instanceof RateLimitError);
        assert.equal(err.status, 429);
        assert.equal(err.code, "RATE_LIMITED");
        assert.ok(err.retryAfterSeconds >= 1);
        // toFailure only forwards errors carrying both a string code
        // and a numeric status — this shape is what surfaces the
        // rejection as `{ ok: false, code, status }` in the handler.
        const record = err as unknown as { code?: unknown; status?: unknown };
        assert.equal(typeof record.code, "string");
        assert.equal(typeof record.status, "number");
        return true;
      },
    );
  });

  it("verification retry: 20 attempts per IP per hour, 21st -> 429", () => {
    const key = `recovery-retry:ip:${ip}`;
    for (let n = 0; n < OTP_VERIFY_IP_LIMIT.limit; n++) {
      assert.doesNotThrow(() => checkRateLimit(key, OTP_VERIFY_IP_LIMIT));
    }
    assert.throws(
      () => checkRateLimit(key, OTP_VERIFY_IP_LIMIT),
      (err: unknown) => err instanceof RateLimitError && err.status === 429,
    );
  });

  it("state read: 60 attempts per IP per hour, 61st -> 429", () => {
    const key = `recovery-state:ip:${ip}`;
    for (let n = 0; n < STATUS_TOKEN_IP_LIMIT.limit; n++) {
      assert.doesNotThrow(() => checkRateLimit(key, STATUS_TOKEN_IP_LIMIT));
    }
    assert.throws(
      () => checkRateLimit(key, STATUS_TOKEN_IP_LIMIT),
      (err: unknown) => err instanceof RateLimitError && err.status === 429,
    );
  });

  it("limits are per IP: exhausting one IP does not block another", () => {
    const keyA = "recovery-upload:ip:203.0.113.7";
    const keyB = "recovery-upload:ip:198.51.100.9";
    for (let n = 0; n < REGISTRATION_IP_LIMIT.limit; n++) {
      checkRateLimit(keyA, REGISTRATION_IP_LIMIT);
    }
    assert.throws(() => checkRateLimit(keyA, REGISTRATION_IP_LIMIT));
    assert.doesNotThrow(() => checkRateLimit(keyB, REGISTRATION_IP_LIMIT));
  });

  it("the upload, retry and state buckets are independent", () => {
    for (let n = 0; n < REGISTRATION_IP_LIMIT.limit; n++) {
      checkRateLimit(`recovery-upload:ip:${ip}`, REGISTRATION_IP_LIMIT);
    }
    assert.throws(() =>
      checkRateLimit(`recovery-upload:ip:${ip}`, REGISTRATION_IP_LIMIT),
    );
    assert.doesNotThrow(() =>
      checkRateLimit(`recovery-retry:ip:${ip}`, OTP_VERIFY_IP_LIMIT),
    );
    assert.doesNotThrow(() =>
      checkRateLimit(`recovery-state:ip:${ip}`, STATUS_TOKEN_IP_LIMIT),
    );
  });

  it("the window expires: attempts older than the window do not count", () => {
    const key = `recovery-upload:ip:${ip}`;
    const t0 = 1_000_000;
    for (let n = 0; n < REGISTRATION_IP_LIMIT.limit; n++) {
      checkRateLimit(key, REGISTRATION_IP_LIMIT, t0);
    }
    assert.throws(() =>
      checkRateLimit(key, REGISTRATION_IP_LIMIT, t0 + 1000),
    );
    assert.doesNotThrow(() =>
      checkRateLimit(
        key,
        REGISTRATION_IP_LIMIT,
        t0 + REGISTRATION_IP_LIMIT.windowMs + 1,
      ),
    );
  });

  it("header-less clients share the 'unknown' bucket (fail closed, like registration)", () => {
    const key = "recovery-upload:ip:unknown";
    for (let n = 0; n < REGISTRATION_IP_LIMIT.limit; n++) {
      assert.doesNotThrow(() => checkRateLimit(key, REGISTRATION_IP_LIMIT));
    }
    assert.throws(
      () => checkRateLimit(key, REGISTRATION_IP_LIMIT),
      (err: unknown) => err instanceof RateLimitError && err.status === 429,
    );
  });
});

describe("parseRecoveryFormData pre-buffering size gate (Wave 1 fix 17)", () => {
  it("imports assertIdImageFileSize and calls it for BOTH files before returning", () => {
    assert.match(
      functionsSource,
      /import \{ assertIdImageFileSize \} from "\.\.\/workers-compat"/,
    );
    const start = functionsSource.indexOf("export function parseRecoveryFormData");
    assert.ok(start >= 0, "parseRecoveryFormData not found");
    const end = functionsSource.indexOf("export type RecoveryStateFnResult", start);
    const block = end === -1 ? functionsSource.slice(start) : functionsSource.slice(start, end);
    const frontGate = block.indexOf("assertIdImageFileSize(front)");
    const backGate = block.indexOf("assertIdImageFileSize(back)");
    assert.ok(frontGate >= 0, "front size gate missing");
    assert.ok(backGate >= 0, "back size gate missing");
    // Both gates run before the function returns the parsed form.
    const ret = block.indexOf("return { token, front, back }");
    assert.ok(ret > frontGate && ret > backGate, "gates must run before the return");
  });
});

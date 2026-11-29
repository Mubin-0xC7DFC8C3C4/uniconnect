import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  __resetRateLimitsForTests,
  checkRateLimit,
  RateLimitError,
  STATUS_TOKEN_IP_LIMIT,
} from "../rate-limit.server.ts";

// ── Scope notes (what ran, what is pinned by source, and why) ──────────────
// This file owns correction 4: the `createServerFn` wrapper + authentication
// boundary for the student image endpoint (`./student-images.functions.ts`).
//
// WHAT RAN BEHAVIOURALLY (real code, real assertions):
// - The rate limiter the wrapper calls, with the wrapper's EXACT key
//   (`student-image:ip:<ip>`) and preset (`STATUS_TOKEN_IP_LIMIT`, 60/hr):
//   60 pass, 61st -> 429 RATE_LIMITED, per-IP isolation, window expiry,
//   the header-less "unknown" bucket, and the code+status shape `toFailure`
//   needs to surface the rejection as the failure union.
// - The impl-level behaviour the wrapper delegates to (own image ->
//   signed URL; cross-student -> generic 404 identical to nonexistent;
//   invalid input -> 400 INVALID_INPUT with zero DB calls; audit row
//   before the URL mint) is behaviourally covered in
//   `./student-images.test.ts` — NOT duplicated here.
//
// WHAT COULD NOT RUN (verified, not assumed):
// - `./student-images.functions.ts` cannot be imported under plain
//   `node --experimental-strip-types --test` (the project's test runner):
//   `Cannot find package '@/lib' imported from .../student-images.functions.ts`
//   (reproduced 2026-11-28). Node has no tsconfig-paths support and there is
//   no loader in the project; adding one would be new harness machinery,
//   out of scope for this correction. The wrapper is therefore pinned by
//   source below, following the precedent in
//   `./document-recovery-guards.test.ts` (G8) and `../security.test.ts` (S-14).
// - Even with the alias resolved, the handler could not be invoked: it runs
//   behind `authMiddleware`, whose server section calls `getRequest()` —
//   outside a TanStack Start request context that throws
//   "No StartEvent found in AsyncLocalStorage" (reproduced 2026-11-28 via
//   `assertSameSiteRequest()`). There is no existing helper that fabricates
//   a request context, and `verify.server.ts` is itself un-importable under
//   this runner (extensionless `./gate-identity.server` import). So the
//   auth boundary is pinned by source, and the live-browser pass
//   (signed-out -> 401, cross-site POST -> 403) remains a staging check.
// - One consequence the source pins cannot prove: a validator throw in
//   TanStack Start surfaces as a thrown server-function error, NOT through
//   the handler's `toFailure` (which only wraps handler errors). The exact
//   HTTP status the client sees for bad wrapper input is framework
//   behaviour that needs a live check; what IS proven is that bad input is
//   rejected in the validator before any DB/storage work, and that the impl
//   independently enforces 400 INVALID_INPUT with zero DB calls
//   (`student-images.test.ts`).
//
// All fixtures are synthetic (`user-1`, `req-1`, `203.0.113.7`). No real
// student ID image, API key, or session is ever used.

// ── Sources under pin ───────────────────────────────────────────────────────

const functionsSrc = readFileSync(
  new URL("./student-images.functions.ts", import.meta.url),
  "utf8",
);
const middlewareSrc = readFileSync(
  new URL("../auth/middleware.ts", import.meta.url),
  "utf8",
);
const verifySrc = readFileSync(
  new URL("../auth/verify.server.ts", import.meta.url),
  "utf8",
);
const isolationSrc = readFileSync(
  new URL("../auth/isolation.server.ts", import.meta.url),
  "utf8",
);
const reviewFunctionsSrc = readFileSync(
  new URL("../admin/review.functions.ts", import.meta.url),
  "utf8",
);
const reviewServerSrc = readFileSync(
  new URL("../admin/review.server.ts", import.meta.url),
  "utf8",
);

/** Source of one exported handler, up to the next export (or EOF). */
function handlerBlock(source: string, name: string): string {
  const start = source.indexOf(`export const ${name}`);
  assert.ok(start >= 0, `handler ${name} not found`);
  const next = source.indexOf("export const ", start + 1);
  return next === -1 ? source.slice(start) : source.slice(start, next);
}

/** Source of one function (exported or module-private), up to the next top-level export. */
function functionBlock(source: string, name: string): string {
  const candidates = [
    source.indexOf(`export async function ${name}`),
    source.indexOf(`export function ${name}`),
    source.indexOf(`\nfunction ${name}(`),
  ].filter((i) => i >= 0);
  assert.ok(candidates.length > 0, `function ${name} not found`);
  const at = Math.min(...candidates);
  const next = source.indexOf("\nexport ", at + 1);
  return next === -1 ? source.slice(at) : source.slice(at, next);
}

// ── (4) Rate limiting — REAL limiter, wrapper's exact key + preset ──────────

describe("getMyIdImage rate limit — real limiter, wrapper's exact key + preset", () => {
  const ip = "203.0.113.7";
  const key = `student-image:ip:${ip}`;

  beforeEach(() => {
    __resetRateLimitsForTests();
  });

  it("STATUS_TOKEN_IP_LIMIT is 60/hr — the preset the wrapper uses", () => {
    assert.equal(STATUS_TOKEN_IP_LIMIT.limit, 60);
    assert.equal(STATUS_TOKEN_IP_LIMIT.windowMs, 60 * 60 * 1000);
  });

  it("60 attempts per IP per hour pass, 61st -> RateLimitError 429 RATE_LIMITED", () => {
    for (let n = 0; n < 60; n++) {
      assert.doesNotThrow(
        () => checkRateLimit(key, STATUS_TOKEN_IP_LIMIT),
        `attempt ${n + 1} must pass`,
      );
    }
    assert.throws(
      () => checkRateLimit(key, STATUS_TOKEN_IP_LIMIT),
      (err: unknown) => {
        assert.ok(err instanceof RateLimitError);
        assert.equal(err.status, 429);
        assert.equal(err.code, "RATE_LIMITED");
        assert.ok(err.retryAfterSeconds >= 1);
        // toFailure only forwards errors carrying both a string code and a
        // numeric status — this shape is what surfaces the rejection as
        // `{ ok: false, code: "RATE_LIMITED", status: 429 }` in the wrapper.
        const record = err as unknown as { code?: unknown; status?: unknown };
        assert.equal(typeof record.code, "string");
        assert.equal(typeof record.status, "number");
        return true;
      },
    );
  });

  it("limits are per IP: exhausting one IP does not block another", () => {
    const otherKey = "student-image:ip:198.51.100.9";
    for (let n = 0; n < 60; n++) checkRateLimit(key, STATUS_TOKEN_IP_LIMIT);
    assert.throws(() => checkRateLimit(key, STATUS_TOKEN_IP_LIMIT));
    assert.doesNotThrow(() => checkRateLimit(otherKey, STATUS_TOKEN_IP_LIMIT));
  });

  it("the window expires: attempts older than the hour do not count", () => {
    const t0 = 1_000_000;
    for (let n = 0; n < 60; n++) {
      checkRateLimit(key, STATUS_TOKEN_IP_LIMIT, t0);
    }
    assert.throws(() =>
      checkRateLimit(key, STATUS_TOKEN_IP_LIMIT, t0 + 1000),
    );
    assert.doesNotThrow(() =>
      checkRateLimit(
        key,
        STATUS_TOKEN_IP_LIMIT,
        t0 + STATUS_TOKEN_IP_LIMIT.windowMs + 1,
      ),
    );
  });

  it("header-less clients share the 'unknown' bucket (fail closed, like registration)", () => {
    const unknownKey = "student-image:ip:unknown";
    for (let n = 0; n < 60; n++) {
      assert.doesNotThrow(() => checkRateLimit(unknownKey, STATUS_TOKEN_IP_LIMIT));
    }
    assert.throws(
      () => checkRateLimit(unknownKey, STATUS_TOKEN_IP_LIMIT),
      (err: unknown) => err instanceof RateLimitError && err.status === 429,
    );
  });

  it("the student-image bucket is independent of other endpoints sharing the preset", () => {
    // The status-token read path uses the same 60/hr preset with a
    // different key prefix — exhausting one must not block the other.
    const stateKey = `recovery-state:ip:${ip}`;
    for (let n = 0; n < 60; n++) checkRateLimit(key, STATUS_TOKEN_IP_LIMIT);
    assert.throws(() => checkRateLimit(key, STATUS_TOKEN_IP_LIMIT));
    assert.doesNotThrow(() => checkRateLimit(stateKey, STATUS_TOKEN_IP_LIMIT));
  });
});

// ── (1)(2)(3) Wrapper wiring pins ───────────────────────────────────────────

describe("getMyIdImage wrapper — wiring pins (student-images.functions.ts)", () => {
  it("is a POST server function behind authMiddleware, validated, then handled — in that order", () => {
    const block = handlerBlock(functionsSrc, "getMyIdImage");
    assert.match(block, /createServerFn\(\{ method: "POST" \}\)/);
    const middlewareAt = block.indexOf(".middleware([authMiddleware])");
    const validatorAt = block.indexOf(
      ".validator((data: unknown) => normalizeStudentImageInput(data))",
    );
    const handlerAt = block.indexOf(".handler(async ({ data, context })");
    assert.ok(middlewareAt >= 0, "must sit behind authMiddleware");
    assert.ok(validatorAt >= 0, "must validate with normalizeStudentImageInput");
    assert.ok(handlerAt >= 0, "must have a handler");
    assert.ok(
      middlewareAt < validatorAt && validatorAt < handlerAt,
      "auth runs before validation, validation before the handler",
    );
  });

  it("rate-limits with STATUS_TOKEN_IP_LIMIT on `student-image:ip:<ip>` BEFORE the impl runs", () => {
    const block = handlerBlock(functionsSrc, "getMyIdImage");
    assert.match(block, /rateLimit\.checkRateLimit\(/);
    assert.match(block, /`student-image:ip:\$\{ip\}`/);
    assert.match(block, /rateLimit\.STATUS_TOKEN_IP_LIMIT/);
    // The IP falls back to the shared "unknown" bucket when no header is present.
    assert.match(block, /\(await rateLimit\.getClientIp\(\)\) \?\? "unknown"/);
    const limitAt = block.indexOf("checkRateLimit(");
    const implAt = block.indexOf('await import("./student-images.server")');
    assert.ok(limitAt >= 0 && implAt >= 0);
    assert.ok(
      limitAt < implAt,
      "the rate limit must run before the server impl is even imported",
    );
    // A limiter rejection maps to the 429 failure union; anything else
    // the limiter throws escapes (fail closed, never silently allowed).
    assert.match(
      block,
      /if \(err instanceof rateLimit\.RateLimitError\) return toFailure\(err\)/,
    );
    assert.match(block, /throw err;/);
  });

  it("delegates to the server impl with the SESSION user id — never a client-supplied one", () => {
    const block = handlerBlock(functionsSrc, "getMyIdImage");
    assert.match(block, /await import\("\.\/student-images\.server"\)/);
    assert.match(block, /getMyIdImageImpl\(data, context\.userId\)/);
    // The handler touches no DB or storage directly: the only access is
    // through the impl (which enforces ownership in SQL).
    assert.doesNotMatch(block, /getStorage\(/);
    assert.doesNotMatch(block, /\.query\(/);
    assert.doesNotMatch(block, /getSignedUrl\(/);
    // Impl failures surface through the same failure union.
    assert.match(block, /catch \(err\) \{\s*return toFailure\(err\);\s*\}/);
  });

  it("toFailure maps domain errors (string code + numeric status) to the failure union", () => {
    const fn = functionBlock(functionsSrc, "toFailure");
    assert.match(
      fn,
      /if \(typeof record\.code === "string" && typeof record\.status === "number"\)/,
    );
    assert.match(fn, /ok: false,/);
    assert.match(fn, /code: record\.code,/);
    assert.match(fn, /status: record\.status,/);
    // A ZodError becomes 400 INVALID_INPUT; anything else is rethrown
    // (framework 500) rather than disguised as a domain failure.
    assert.match(fn, /err\.name === "ZodError"/);
    assert.match(fn, /code: "INVALID_INPUT", status: 400/);
  });

  it("input type has ONLY id + side — no storage key, no user id", () => {
    const typeBlock = functionsSrc.match(
      /export type GetMyIdImageInput = \{[^}]*\}/,
    )?.[0];
    assert.ok(typeBlock, "GetMyIdImageInput type not found");
    assert.match(typeBlock, /\bid:\s*string/);
    assert.match(typeBlock, /side:\s*"front" \| "back"/);
    assert.doesNotMatch(typeBlock, /storage/i);
    assert.doesNotMatch(typeBlock, /userId/i);
  });
});

describe("getMyIdImage validator — normalizeStudentImageInput (source pins)", () => {
  const fn = functionBlock(functionsSrc, "normalizeStudentImageInput");

  it("rejects an empty / missing application id", () => {
    assert.match(fn, /typeof input\.id === "string" \? input\.id\.trim\(\) : ""/);
    assert.match(fn, /if \(!id\) throw new Error\("INVALID_INPUT: application id is required\."\)/);
  });

  it("rejects any side other than front/back", () => {
    assert.match(
      fn,
      /input\.side === "front" \|\| input\.side === "back" \? input\.side : null/,
    );
    assert.match(fn, /if \(!side\) throw new Error\("INVALID_INPUT: side must be 'front' or 'back'\."\)/);
  });

  it("returns ONLY { id, side } — extra fields (notably a storage key) are dropped", () => {
    assert.match(fn, /return \{ id, side \};/);
    // The id is trimmed before it is used, so whitespace-only ids are empty.
    assert.match(fn, /input\.id\.trim\(\)/);
  });
});

// ── (1) The auth boundary the wrapper sits behind ───────────────────────────

describe("authMiddleware — the boundary in front of getMyIdImage", () => {
  it("server section runs the same-site check, then requireUserId, then next() with ONLY userId", () => {
    const serverAt = middlewareSrc.indexOf(".server(async ({ next, context })");
    assert.ok(serverAt >= 0, "authMiddleware server section not found");
    const server = middlewareSrc.slice(serverAt);
    const csrfAt = server.indexOf("assertSameSiteRequest()");
    const userAt = server.indexOf("requireUserId(context.bearerToken)");
    const nextAt = server.indexOf("next({ context: { userId } })");
    assert.ok(csrfAt >= 0, "must run the CSRF check");
    assert.ok(userAt >= 0, "must resolve the session user id");
    assert.ok(nextAt >= 0, "must put the verified userId into context");
    assert.ok(csrfAt < userAt, "CSRF check must run before session resolution");
    assert.ok(userAt < nextAt, "session must resolve before the handler runs");
    // The context carries exactly the verified session user id — nothing
    // else is forwarded to the handler.
    assert.match(server, /return next\(\{ context: \{ userId \} \}\);/);
  });

  it("requireUserId throws UnauthorizedError (401) when there is no valid session", () => {
    // verify.server.ts is un-importable under this runner (extensionless
    // `./gate-identity.server` import), so the fail-closed contract is
    // pinned here; the live-browser pass (signed-out -> 401) is a staging
    // check. See the file header.
    assert.match(
      verifySrc,
      /export class UnauthorizedError extends Error \{\s*readonly status = 401;/,
    );
    assert.match(verifySrc, /super\("Unauthorized"\)/);
    const fn = functionBlock(verifySrc, "requireUserId");
    assert.match(fn, /const user = await getSessionUser\(bearerToken\);/);
    assert.match(fn, /if \(!user\) throw new UnauthorizedError\(\);/);
    assert.match(fn, /return user\.id;/);
    // The session user comes from Better Auth (`auth.api.getSession`),
    // never from a client-supplied id.
    assert.match(verifySrc, /auth\.api\.getSession\(\{ headers \}\)/);
  });

  it("requireUserId fails closed when auth is off against a real database", () => {
    const fn = functionBlock(verifySrc, "requireUserId");
    assert.match(
      fn,
      /if \(databaseConfigured\) \{\s*throw new Error\(\s*"Auth is disabled/,
    );
    // Auth off + no database -> the shared dev user only (dev/preview).
    assert.match(fn, /return DEV_USER_ID;/);
    assert.match(verifySrc, /export const DEV_USER_ID = "dev-user";/);
  });

  it("cross-site scripted requests are rejected 403 by the same-site check", () => {
    assert.match(
      isolationSrc,
      /export class CrossSiteRequestError extends Error \{\s*readonly status = 403;/,
    );
    assert.match(
      isolationSrc,
      /if \(!site \|\| site === "same-origin" \|\| site === "none"\) return;/,
    );
    assert.match(isolationSrc, /throw new CrossSiteRequestError\(\);/);
  });
});

// ── (5) Admin-only functionality stays protected ────────────────────────────

describe("admin image path — still admin-only, untouched by the student wrapper", () => {
  it("admin getIdImage / getIdImageBytes sit behind authMiddleware and delegate with the session user id", () => {
    for (const name of ["getIdImage", "getIdImageBytes"] as const) {
      const block = handlerBlock(reviewFunctionsSrc, name);
      assert.ok(
        block.includes(".middleware([authMiddleware])"),
        `${name} must keep authMiddleware`,
      );
      assert.ok(
        block.includes("getIdImageImpl(data, context.userId)") ||
          block.includes("getIdImageBytesImpl(data, context.userId)"),
        `${name} must pass the session userId to its impl`,
      );
    }
  });

  it("admin getIdImageImpl requires admin FIRST, before any document lookup", () => {
    const start = reviewServerSrc.indexOf("export async function getIdImageImpl");
    assert.ok(start >= 0, "getIdImageImpl not found");
    const impl = reviewServerSrc.slice(start, start + 4000);
    const adminAt = impl.indexOf("requireAdmin(userId)");
    const lookupAt = impl.indexOf("from id_documents");
    assert.ok(adminAt >= 0, "requireAdmin must be called");
    assert.ok(lookupAt >= 0, "document lookup must exist");
    assert.ok(adminAt < lookupAt, "requireAdmin must run before the lookup");
    // requireAdmin throws unless the caller has an admin_roles row with an
    // admin role — a plain student never reaches the lookup.
    const reqFn = reviewServerSrc.slice(
      reviewServerSrc.indexOf("export async function requireAdmin"),
    );
    assert.match(reqFn, /select role, university from admin_roles where user_id/);
    assert.match(reqFn, /if \(!row \|\| !isAdminRole\(row\.role\)\) throw new AdminForbiddenError\(\);/);
  });

  it("the student wrapper has no path to the admin impl (no requireAdmin, no review.server import)", () => {
    assert.doesNotMatch(functionsSrc, /requireAdmin/);
    assert.doesNotMatch(functionsSrc, /review\.server/);
    // The student wrapper's ONLY impl import is its own server module.
    const imports = [...functionsSrc.matchAll(/await import\("([^"]+)"\)/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(imports, [
      "../rate-limit.server.ts",
      "./student-images.server",
    ]);
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  __resetRateLimitsForTests,
  checkLoginRateLimit,
  checkRateLimit,
  extractLoginEmail,
  getClientIp,
  isAdminSignInPath,
  isSensitiveAuthWritePath,
  isSignInEmailPath,
  isSignUpPath,
  LOGIN_EMAIL_LIMIT,
  LOGIN_IP_LIMIT,
  parseClientIp,
  RateLimitError,
  REGISTRATION_IP_LIMIT,
} from "./rate-limit.server.ts";

function headers(entries: Record<string, string>): Headers {
  return new Headers(entries);
}

describe("rate limiter (in-process sliding window)", () => {
  it("allows `limit` hits, then throws RateLimitError 429", () => {
    __resetRateLimitsForTests();
    const now = 1_000_000;
    for (let i = 0; i < REGISTRATION_IP_LIMIT.limit; i += 1) {
      checkRateLimit("registration:ip:203.0.113.1", REGISTRATION_IP_LIMIT, now);
    }
    assert.throws(
      () =>
        checkRateLimit(
          "registration:ip:203.0.113.1",
          REGISTRATION_IP_LIMIT,
          now,
        ),
      (err: unknown) => {
        assert.ok(err instanceof RateLimitError);
        assert.equal(err.status, 429);
        assert.equal(err.code, "RATE_LIMITED");
        assert.ok(err.retryAfterSeconds >= 1);
        assert.match(err.message, /Too many requests/);
        return true;
      },
    );
  });

  it("allows again once the window has passed", () => {
    __resetRateLimitsForTests();
    const opts = { limit: 2, windowMs: 60_000 };
    checkRateLimit("k", opts, 0);
    checkRateLimit("k", opts, 1_000);
    assert.throws(() => checkRateLimit("k", opts, 2_000), RateLimitError);
    // Window started at 0, so a hit at 60_001 sees only the 1_000 hit — allowed.
    checkRateLimit("k", opts, 60_001);
    // And after the whole window slides past, the counter is fresh.
    checkRateLimit("k", opts, 121_000);
    checkRateLimit("k", opts, 121_001);
    assert.throws(() => checkRateLimit("k", opts, 121_002), RateLimitError);
  });

  it("tracks keys independently", () => {
    __resetRateLimitsForTests();
    const opts = { limit: 1, windowMs: 60_000 };
    checkRateLimit("a", opts, 0);
    checkRateLimit("b", opts, 0);
    assert.throws(() => checkRateLimit("a", opts, 1), RateLimitError);
    assert.throws(() => checkRateLimit("b", opts, 1), RateLimitError);
    checkRateLimit("c", opts, 1);
  });

  it("retryAfterSeconds counts down to the oldest hit expiring", () => {
    __resetRateLimitsForTests();
    const opts = { limit: 1, windowMs: 60_000 };
    checkRateLimit("k", opts, 10_000);
    assert.throws(
      () => checkRateLimit("k", opts, 20_000),
      (err: unknown) => {
        assert.ok(err instanceof RateLimitError);
        // Oldest hit at 10_000 expires at 70_000; now is 20_000 → 50 s left.
        assert.equal(err.retryAfterSeconds, 50);
        return true;
      },
    );
  });
});

describe("client IP parsing", () => {
  it("prefers cf-connecting-ip, then x-real-ip, then x-forwarded-for", () => {
    assert.equal(
      parseClientIp(
        headers({
          "cf-connecting-ip": "203.0.113.1",
          "x-real-ip": "198.51.100.2",
          "x-forwarded-for": "192.0.2.3, 10.0.0.1",
        }),
      ),
      "203.0.113.1",
    );
    assert.equal(
      parseClientIp(
        headers({
          "x-real-ip": "198.51.100.2",
          "x-forwarded-for": "192.0.2.3, 10.0.0.1",
        }),
      ),
      "198.51.100.2",
    );
    assert.equal(
      parseClientIp(headers({ "x-forwarded-for": "192.0.2.3, 10.0.0.1" })),
      "192.0.2.3",
    );
  });

  it("strips an IPv4 port and accepts IPv6", () => {
    assert.equal(
      parseClientIp(headers({ "x-forwarded-for": "192.0.2.3:52341" })),
      "192.0.2.3",
    );
    assert.equal(
      parseClientIp(headers({ "x-forwarded-for": "2001:db8::1" })),
      "2001:db8::1",
    );
  });

  it("returns null for missing, empty, or unparseable headers", () => {
    assert.equal(parseClientIp(headers({})), null);
    assert.equal(parseClientIp(headers({ "x-forwarded-for": "" })), null);
    assert.equal(
      parseClientIp(headers({ "x-forwarded-for": "not-an-ip" })),
      null,
    );
    assert.equal(
      parseClientIp(headers({ "x-forwarded-for": "999.999.999.999" })),
      null,
    );
  });

  it("in production ignores x-forwarded-for/x-real-ip and trusts only cf-connecting-ip (Wave 1, fix 10)", () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      // Spoofable headers alone resolve to nothing in production.
      assert.equal(
        parseClientIp(headers({ "x-forwarded-for": "192.0.2.3, 10.0.0.1" })),
        null,
      );
      assert.equal(
        parseClientIp(headers({ "x-real-ip": "198.51.100.2" })),
        null,
      );
      assert.equal(
        parseClientIp(
          headers({
            "x-real-ip": "198.51.100.2",
            "x-forwarded-for": "192.0.2.3",
          }),
        ),
        null,
      );
      // cf-connecting-ip still works, and wins over spoofed values.
      assert.equal(
        parseClientIp(headers({ "cf-connecting-ip": "203.0.113.1" })),
        "203.0.113.1",
      );
      assert.equal(
        parseClientIp(
          headers({
            "cf-connecting-ip": "203.0.113.1",
            "x-real-ip": "198.51.100.2",
            "x-forwarded-for": "192.0.2.3",
          }),
        ),
        "203.0.113.1",
      );
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
  });

  it("the forwarded-headers switch is overridable per call (Wave 1, fix 10)", () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      // Explicit opt-in honours forwarded headers even in production
      // (lets a test / a trusted-proxy deployment say so deliberately).
      assert.equal(
        parseClientIp(headers({ "x-forwarded-for": "192.0.2.3" }), {
          allowForwardedHeaders: true,
        }),
        "192.0.2.3",
      );
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
    process.env.NODE_ENV = "development";
    try {
      // Explicit opt-out ignores them even outside production.
      assert.equal(
        parseClientIp(headers({ "x-forwarded-for": "192.0.2.3" }), {
          allowForwardedHeaders: false,
        }),
        null,
      );
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
  });
});

describe("getClientIp outside a request", () => {
  it("returns null when there is no request context", async () => {
    assert.equal(await getClientIp(), null);
  });
});

// ── Login rate limiting (Stream D, S-02) ────────────────────────────────────

describe("login rate limiting (S-02)", () => {
  const now = 2_000_000;
  const ip = "203.0.113.9";
  const email = "student@example.com";

  it("allows a legitimate sign-in under the limits", () => {
    __resetRateLimitsForTests();
    // One normal sign-in: both buckets record a hit, no throw.
    checkLoginRateLimit(ip, email, now);
    checkLoginRateLimit(ip, email, now + 1_000);
    checkLoginRateLimit(ip, email, now + 2_000);
  });

  it("limits repeated failed logins against one email (5 per 15 min)", () => {
    __resetRateLimitsForTests();
    assert.equal(LOGIN_EMAIL_LIMIT.limit, 5);
    for (let i = 0; i < LOGIN_EMAIL_LIMIT.limit; i += 1) {
      // Different IPs each time — the per-email bucket still catches it.
      checkLoginRateLimit(`198.51.100.${i + 1}`, email, now);
    }
    assert.throws(
      () => checkLoginRateLimit("192.0.2.99", email, now),
      (err: unknown) => {
        assert.ok(err instanceof RateLimitError);
        assert.equal(err.status, 429);
        assert.equal(err.code, "RATE_LIMITED");
        return true;
      },
    );
  });

  it("limits repeated failed logins from one IP (10 per 15 min, spray)", () => {
    __resetRateLimitsForTests();
    assert.equal(LOGIN_IP_LIMIT.limit, 10);
    for (let i = 0; i < LOGIN_IP_LIMIT.limit; i += 1) {
      // Different email each time — the per-IP bucket still catches it.
      checkLoginRateLimit(ip, `victim${i}@example.com`, now);
    }
    assert.throws(
      () => checkLoginRateLimit(ip, "another@example.com", now),
      (err: unknown) => {
        assert.ok(err instanceof RateLimitError);
        assert.equal(err.status, 429);
        assert.equal(err.code, "RATE_LIMITED");
        return true;
      },
    );
  });

  it("the per-email bucket is case- and whitespace-insensitive", () => {
    __resetRateLimitsForTests();
    for (let i = 0; i < LOGIN_EMAIL_LIMIT.limit; i += 1) {
      checkLoginRateLimit(`198.51.100.${i + 1}`, "  Student@Example.COM ", now);
    }
    assert.throws(
      () => checkLoginRateLimit("192.0.2.99", "student@example.com", now),
      RateLimitError,
    );
  });

  it("allows again once the 15-minute window has passed", () => {
    __resetRateLimitsForTests();
    for (let i = 0; i < LOGIN_EMAIL_LIMIT.limit; i += 1) {
      checkLoginRateLimit(`198.51.100.${i + 1}`, email, now);
    }
    assert.throws(() => checkLoginRateLimit("192.0.2.99", email, now), RateLimitError);
    checkLoginRateLimit("192.0.2.99", email, now + LOGIN_EMAIL_LIMIT.windowMs + 1);
  });

  it("a missing IP still enforces the per-email bucket", () => {
    __resetRateLimitsForTests();
    for (let i = 0; i < LOGIN_EMAIL_LIMIT.limit; i += 1) {
      checkLoginRateLimit(null, email, now);
    }
    assert.throws(() => checkLoginRateLimit(null, email, now), RateLimitError);
  });

  it("isSignInEmailPath matches only the email sign-in endpoint", () => {
    assert.equal(isSignInEmailPath("/api/auth/sign-in/email"), true);
    assert.equal(isSignInEmailPath("/api/auth/sign-in/email/"), true);
    assert.equal(isSignInEmailPath("/api/auth/sign-in/social"), false);
    assert.equal(isSignInEmailPath("/api/auth/sign-up/email"), false);
    assert.equal(isSignInEmailPath("/api/auth/sign-out"), false);
    assert.equal(isSignInEmailPath("/api/auth/get-session"), false);
    assert.equal(isSignInEmailPath("/api/auth/sign-in/email/extra"), false);
    assert.equal(isSignInEmailPath("/api/auth/sign-in/email?x=1"), false);
  });

  it("isAdminSignInPath matches only the dedicated admin sign-in endpoint (G4, 2026-12-02)", () => {
    assert.equal(isAdminSignInPath("/api/auth/admin/sign-in"), true);
    assert.equal(isAdminSignInPath("/api/auth/admin/sign-in/"), true);
    assert.equal(isAdminSignInPath("/api/auth/sign-in/email"), false);
    assert.equal(isAdminSignInPath("/api/auth/admin/sign-in/extra"), false);
    assert.equal(isAdminSignInPath("/api/auth/admin/login"), false);
    assert.equal(isAdminSignInPath("/api/auth/admin/set-role"), false);
  });

  it("extractLoginEmail reads the email, or null for anything else", () => {
    assert.equal(extractLoginEmail({ email: "a@b.co" }), "a@b.co");
    assert.equal(extractLoginEmail({ email: "  " }), null);
    assert.equal(extractLoginEmail({ email: 42 }), null);
    assert.equal(extractLoginEmail({}), null);
    assert.equal(extractLoginEmail(null), null);
    assert.equal(extractLoginEmail("a@b.co"), null);
  });

  it("isSignUpPath matches every native sign-up path (Wave 1, fix 1)", () => {
    assert.equal(isSignUpPath("/api/auth/sign-up"), true);
    assert.equal(isSignUpPath("/api/auth/sign-up/"), true);
    assert.equal(isSignUpPath("/api/auth/sign-up/email"), true);
    assert.equal(isSignUpPath("/api/auth/sign-up/email/"), true);
    assert.equal(isSignUpPath("/api/auth/sign-in/email"), false);
    assert.equal(isSignUpPath("/api/auth/sign-out"), false);
    assert.equal(isSignUpPath("/api/auth/get-session"), false);
    assert.equal(isSignUpPath("/api/auth/sign-upx/email"), false);
    assert.equal(isSignUpPath("/api/auth/xsign-up/email"), false);
  });

  it("isSensitiveAuthWritePath matches only change-password / update-user (Wave 1, fix 6)", () => {
    assert.equal(
      isSensitiveAuthWritePath("/api/auth/change-password"),
      true,
    );
    assert.equal(
      isSensitiveAuthWritePath("/api/auth/change-password/"),
      true,
    );
    assert.equal(isSensitiveAuthWritePath("/api/auth/update-user"), true);
    assert.equal(isSensitiveAuthWritePath("/api/auth/update-user/"), true);
    assert.equal(isSensitiveAuthWritePath("/api/auth/sign-in/email"), false);
    assert.equal(isSensitiveAuthWritePath("/api/auth/sign-up/email"), false);
    assert.equal(isSensitiveAuthWritePath("/api/auth/get-session"), false);
    assert.equal(
      isSensitiveAuthWritePath("/api/auth/change-password/extra"),
      false,
    );
    assert.equal(
      isSensitiveAuthWritePath("/api/auth/update-user/extra"),
      false,
    );
    assert.equal(
      isSensitiveAuthWritePath("/api/auth/change-email"),
      false,
    );
  });
});

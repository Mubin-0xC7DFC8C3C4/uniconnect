import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BrevoEmailAdapter,
  EmailRateLimitedError,
  LogEmailAdapter,
  ResendEmailAdapter,
  getEmail,
  parseEmailFrom,
  parseRetryAfterSeconds,
} from "./email.server.ts";

const MSG = {
  to: "student@example.com",
  subject: "Your UniConnect verification code",
  text: "Your code is 123456.",
  html: "<p>Your code is 123456.</p>",
};

describe("parseEmailFrom", () => {
  it("parses plain and display-name forms", () => {
    assert.deepEqual(parseEmailFrom("noreply@example.com"), {
      email: "noreply@example.com",
    });
    assert.deepEqual(parseEmailFrom("UniConnect <noreply@example.com>"), {
      email: "noreply@example.com",
      name: "UniConnect",
    });
  });
});

describe("getEmail factory gating", () => {
  it("throws when the provider is unset or unknown", () => {
    assert.throws(() => getEmail({ NODE_ENV: "development" }), /not configured/);
    assert.throws(
      () => getEmail({ EMAIL_PROVIDER: "smtp", NODE_ENV: "development" }),
      /not configured/,
    );
  });

  it("returns the log-only adapter in development and refuses it in production", () => {
    assert.ok(
      getEmail({ EMAIL_PROVIDER: "log", NODE_ENV: "development" }) instanceof LogEmailAdapter,
    );
    assert.throws(
      () => getEmail({ EMAIL_PROVIDER: "log", NODE_ENV: "production" }),
      /not allowed in production/,
    );
  });

  it("requires provider credentials for resend and brevo", () => {
    assert.throws(
      () =>
        getEmail({
          EMAIL_PROVIDER: "resend",
          EMAIL_FROM: "UniConnect <noreply@example.com>",
          NODE_ENV: "production",
        }),
      /RESEND_API_KEY/,
    );
    assert.throws(
      () =>
        getEmail({
          EMAIL_PROVIDER: "brevo",
          EMAIL_FROM: "noreply@example.com",
          NODE_ENV: "production",
        }),
      /BREVO_API_KEY/,
    );
    assert.ok(
      getEmail({
        EMAIL_PROVIDER: "resend",
        RESEND_API_KEY: "re_test",
        EMAIL_FROM: "noreply@example.com",
        NODE_ENV: "production",
      }) instanceof ResendEmailAdapter,
    );
    assert.ok(
      getEmail({
        EMAIL_PROVIDER: "brevo",
        BREVO_API_KEY: "xkeysib-test",
        EMAIL_FROM: "UniConnect <noreply@example.com>",
        NODE_ENV: "production",
      }) instanceof BrevoEmailAdapter,
    );
  });
});

describe("provider adapters (fetch stubbed — no network)", () => {
  it("Resend posts the HTTPS API shape and returns the message id", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
      url: string,
      init?: RequestInit,
    ) => {
      seen.push({ url, init: init ?? {} });
      return new Response(JSON.stringify({ id: "resend-msg-1" }), { status: 200 });
    }) as typeof fetch;
    try {
      const adapter = new ResendEmailAdapter("re_test", "noreply@example.com");
      assert.deepEqual(await adapter.send(MSG), { messageId: "resend-msg-1" });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].url, "https://api.resend.com/emails");
      const headers = seen[0].init.headers as Record<string, string>;
      assert.equal(headers.authorization, "Bearer re_test");
      const body = JSON.parse(String(seen[0].init.body));
      assert.equal(body.from, "noreply@example.com");
      assert.deepEqual(body.to, ["student@example.com"]);
      assert.equal(body.subject, MSG.subject);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("Brevo posts the HTTPS API shape and returns the message id", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
      url: string,
      init?: RequestInit,
    ) => {
      seen.push({ url, init: init ?? {} });
      return new Response(JSON.stringify({ messageId: "<brevo-msg-1>" }), {
        status: 201,
      });
    }) as typeof fetch;
    try {
      const adapter = new BrevoEmailAdapter(
        "xkeysib-test",
        "UniConnect <noreply@example.com>",
      );
      assert.deepEqual(await adapter.send(MSG), { messageId: "<brevo-msg-1>" });
      assert.equal(seen[0].url, "https://api.brevo.com/v3/smtp/email");
      const headers = seen[0].init.headers as Record<string, string>;
      assert.equal(headers["api-key"], "xkeysib-test");
      const body = JSON.parse(String(seen[0].init.body));
      assert.equal(body.sender.email, "noreply@example.com");
      assert.equal(body.sender.name, "UniConnect");
      assert.deepEqual(body.to, [{ email: "student@example.com" }]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("a non-2xx provider response throws with the sanitized provider error, never the request body or credentials", async () => {
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(JSON.stringify({ message: "bad key" }), {
        status: 401,
      })) as typeof fetch;
    try {
      await assert.rejects(
        new ResendEmailAdapter("re_bad", "noreply@example.com").send(MSG),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          // The provider's own error message is carried for diagnosis.
          assert.match(err.message, /HTTP 401/);
          assert.match(err.message, /bad key/);
          // The request body (which holds the OTP code) and the API key
          // must never appear in the error.
          assert.doesNotMatch(err.message, /123456/);
          assert.doesNotMatch(err.message, /re_bad/);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("a Brevo-style 401 carries the provider error code and message", async () => {
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        JSON.stringify({ code: "unauthorized", message: "Key not found" }),
        { status: 401 },
      )) as typeof fetch;
    try {
      await assert.rejects(
        new BrevoEmailAdapter("xkeysib-bad", "noreply@example.com").send(MSG),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /HTTP 401/);
          assert.match(err.message, /unauthorized/);
          assert.match(err.message, /Key not found/);
          assert.doesNotMatch(err.message, /123456/);
          assert.doesNotMatch(err.message, /xkeysib-bad/);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("a Brevo-style 400 carries the provider error code (e.g. unverified sender)", async () => {
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        JSON.stringify({
          code: "invalid_parameter",
          message: "sender not verified",
        }),
        { status: 400 },
      )) as typeof fetch;
    try {
      await assert.rejects(
        new BrevoEmailAdapter("xkeysib-test", "noreply@example.com").send(MSG),
        /HTTP 400.*invalid_parameter/,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("a non-JSON error body falls back to a short plain-text excerpt", async () => {
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response("Service temporarily unavailable", {
        status: 503,
      })) as typeof fetch;
    try {
      await assert.rejects(
        new BrevoEmailAdapter("xkeysib-test", "noreply@example.com").send(MSG),
        /HTTP 503.*Service temporarily unavailable/,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("an empty error body leaves just the bare HTTP status", async () => {
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response("", { status: 502 })) as typeof fetch;
    try {
      await assert.rejects(
        new BrevoEmailAdapter("xkeysib-test", "noreply@example.com").send(MSG),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /HTTP 502/);
          assert.doesNotMatch(err.message, /: $/);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("a 429 with Retry-After throws EmailRateLimitedError carrying the delay", async () => {
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(JSON.stringify({ message: "rate limited" }), {
        status: 429,
        headers: { "retry-after": "120" },
      })) as typeof fetch;
    try {
      await assert.rejects(
        new ResendEmailAdapter("re_test", "noreply@example.com").send(MSG),
        (err: unknown) => {
          assert.ok(err instanceof EmailRateLimitedError);
          assert.equal(err.retryAfterSeconds, 120);
          assert.match(err.message, /retry after 120s/);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("a 429 without Retry-After throws EmailRateLimitedError with no delay", async () => {
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response("slow down", { status: 429 })) as typeof fetch;
    try {
      await assert.rejects(
        new BrevoEmailAdapter("xkeysib-test", "noreply@example.com").send(MSG),
        (err: unknown) => {
          assert.ok(err instanceof EmailRateLimitedError);
          assert.equal(err.retryAfterSeconds, undefined);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("parseRetryAfterSeconds", () => {
  it("parses delay-seconds and clamps negatives / huge values", () => {
    assert.equal(parseRetryAfterSeconds("120"), 120);
    assert.equal(parseRetryAfterSeconds("0"), 0);
    assert.equal(parseRetryAfterSeconds("-5"), 0);
    assert.equal(parseRetryAfterSeconds("99999"), 3600);
    assert.equal(parseRetryAfterSeconds(null), undefined);
    assert.equal(parseRetryAfterSeconds(""), undefined);
    assert.equal(parseRetryAfterSeconds("not-a-date"), undefined);
  });

  it("parses an HTTP-date to the seconds until then", () => {
    const in90s = new Date(Date.now() + 90_000).toUTCString();
    const seconds = parseRetryAfterSeconds(in90s);
    assert.ok(
      typeof seconds === "number" && seconds >= 85 && seconds <= 90,
      `expected ~90s, got ${seconds}`,
    );
  });
});

describe("LogEmailAdapter", () => {
  it("returns a placeholder id and logs only to + subject, never the body", async () => {
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      assert.deepEqual(await new LogEmailAdapter().send(MSG), {
        messageId: "log-only-dev",
      });
    } finally {
      console.log = originalLog;
    }
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\[email:log-only-dev\] NOT SENT/);
    assert.match(lines[0], /student@example\.com/);
    assert.doesNotMatch(lines[0], /123456/);
  });
});

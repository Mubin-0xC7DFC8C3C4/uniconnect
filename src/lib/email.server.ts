/**
 * Outbound email for registration flows (OTP codes, verification outcomes)
 * — server-only.
 *
 * Contract (shared with the other registration streams):
 * - Real delivery goes through an HTTPS email API: Resend first, Brevo as
 *   the second provider, selected by EMAIL_PROVIDER=resend|brevo.
 * - The log-only adapter exists for development only (EMAIL_PROVIDER=log and
 *   NODE_ENV != production). It logs only the recipient and subject — never
 *   the message body, which may contain a one-time code. Plaintext codes are
 *   never stored or logged anywhere in this module.
 * - No SMTP: the deployment environment blocks outbound SMTP ports.
 */
import { EMAIL_FETCH_TIMEOUT_MS, fetchWithTimeout } from "./workers-compat.ts";
import {
  isProductionEnvironment,
  type ProductionDetectionOptions,
} from "./health.server.ts";

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailAdapter {
  send(msg: EmailMessage): Promise<{ messageId: string }>;
}

export type EmailProvider = "resend" | "brevo" | "log";

export type EnvLike = Record<string, string | undefined>;

function requireEnv(env: EnvLike, key: string): string {
  const value = env[key]?.trim();
  if (!value) {
    throw new Error(`Email is not configured: ${key} is missing`);
  }
  return value;
}

interface ParsedFrom {
  email: string;
  name?: string;
}

/** Parse EMAIL_FROM, accepting either `user@example.com` or `Name <user@example.com>`. */
export function parseEmailFrom(raw: string): ParsedFrom {
  const match = raw.trim().match(/^(.*)<([^<>]+)>$/);
  if (match) {
    const name = match[1].trim().replace(/^"(.*)"$/, "$1");
    return { email: match[2].trim(), name: name || undefined };
  }
  return { email: raw.trim() };
}

/**
 * Extract a short, safe summary of a provider error response for the
 * server logs. Only the provider's own `code`/`message` (or a short
 * plain-text excerpt when the body is not JSON) is kept, capped in
 * length, with any 6-digit run redacted — so an OTP code can never leak
 * through a provider error that echoes the request. The API key and
 * the request body are never in a provider error response and are
 * never read here. Returns `undefined` when the body carries nothing
 * usable, so the caller falls back to the bare HTTP status.
 */
function sanitizeProviderErrorDetail(bodyText: string): string | undefined {
  const text = bodyText.slice(0, 1000);
  let code: string | undefined;
  let message: string | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      if (typeof record.code === "string") code = record.code;
      if (typeof record.message === "string") message = record.message;
    }
  } catch {
    // Not JSON — fall through to a plain-text excerpt.
  }
  let detail: string;
  if (code || message) {
    detail = [code, message].filter(Boolean).join(": ");
  } else {
    detail = text.replace(/[^\x20-\x7E]+/g, " ").trim();
  }
  if (!detail) return undefined;
  detail = detail
    .replace(/\b\d{6}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return detail || undefined;
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  provider: string,
): Promise<Record<string, unknown>> {
  // Hard timeout (Stream B): without one a hung provider hangs the
  // invocation — Workers HTTP invocations have no wall-clock limit —
  // and an outbox row claimed for sending would stay stuck in `sending`.
  const res = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    },
    EMAIL_FETCH_TIMEOUT_MS,
  );
  if (!res.ok) {
    // A 429 is a quota signal, not a generic failure: carry the
    // provider's Retry-After through so the outbox worker re-queues the
    // row for after the quota reset instead of the exponential backoff.
    if (res.status === 429) {
      throw new EmailRateLimitedError(
        parseRetryAfterSeconds(res.headers.get("retry-after")),
      );
    }
    // Capture the provider's own error code/message (sanitized) so a
    // failed send is diagnosable from the server logs — previously the
    // body was discarded here and the caller swallowed the error, so a
    // live Brevo rejection surfaced only as a bare HTTP status, or not
    // at all. The detail never contains the request body or credentials.
    let detail: string | undefined;
    try {
      detail = sanitizeProviderErrorDetail(await res.text());
    } catch {
      detail = undefined;
    }
    throw new Error(
      `${provider} email send failed (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return data;
}

/**
 * Thrown when the email provider answers 429 (rate-limited). Carries the
 * provider's `Retry-After` delay in seconds when one was present, so the
 * outbox worker can schedule the next retry after the quota reset
 * instead of the exponential backoff. Never includes the response body.
 */
export class EmailRateLimitedError extends Error {
  /** Seconds to wait before retrying, from the provider's Retry-After header (if any). */
  readonly retryAfterSeconds?: number;
  constructor(retryAfterSeconds?: number) {
    super(
      retryAfterSeconds !== undefined
        ? `Email provider rate-limited (HTTP 429); retry after ${retryAfterSeconds}s`
        : "Email provider rate-limited (HTTP 429)",
    );
    this.name = "EmailRateLimitedError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Parse a `Retry-After` header value to seconds: a plain delay-seconds
 * number, or an HTTP-date (seconds until that time). Unparseable or
 * absent -> `undefined` (caller falls back to exponential backoff).
 * Capped at 3600 s: a provider asking for longer than an hour is
 * treated as "retry in an hour", not "retry next week".
 */
export function parseRetryAfterSeconds(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.min(3600, Math.floor(seconds)));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(
      0,
      Math.min(3600, Math.floor((dateMs - Date.now()) / 1000)),
    );
  }
  return undefined;
}

/** Resend HTTPS API: POST https://api.resend.com/emails */
export class ResendEmailAdapter implements EmailAdapter {
  private readonly apiKey: string;
  private readonly from: string;

  constructor(apiKey: string, from: string) {
    if (!apiKey.trim()) throw new Error("Email is not configured: RESEND_API_KEY is missing");
    if (!from.trim()) throw new Error("Email is not configured: EMAIL_FROM is missing");
    this.apiKey = apiKey;
    this.from = from;
  }

  async send(msg: EmailMessage): Promise<{ messageId: string }> {
    const data = await postJson(
      "https://api.resend.com/emails",
      { authorization: `Bearer ${this.apiKey}` },
      { from: this.from, to: [msg.to], subject: msg.subject, text: msg.text, html: msg.html },
      "Resend",
    );
    const messageId = data.id;
    if (typeof messageId !== "string" || !messageId) {
      throw new Error("Resend email send failed: no message id returned");
    }
    return { messageId };
  }
}

/** Brevo HTTPS API: POST https://api.brevo.com/v3/smtp/email */
export class BrevoEmailAdapter implements EmailAdapter {
  private readonly apiKey: string;
  private readonly from: ParsedFrom;

  constructor(apiKey: string, from: string) {
    if (!apiKey.trim()) throw new Error("Email is not configured: BREVO_API_KEY is missing");
    if (!from.trim()) throw new Error("Email is not configured: EMAIL_FROM is missing");
    this.apiKey = apiKey;
    this.from = parseEmailFrom(from);
  }

  async send(msg: EmailMessage): Promise<{ messageId: string }> {
    const data = await postJson(
      "https://api.brevo.com/v3/smtp/email",
      { "api-key": this.apiKey },
      {
        sender: { email: this.from.email, ...(this.from.name ? { name: this.from.name } : {}) },
        to: [{ email: msg.to }],
        subject: msg.subject,
        textContent: msg.text,
        ...(msg.html ? { htmlContent: msg.html } : {}),
      },
      "Brevo",
    );
    const messageId = data.messageId;
    if (typeof messageId !== "string" || !messageId) {
      throw new Error("Brevo email send failed: no message id returned");
    }
    return { messageId };
  }
}

/**
 * Development-only adapter. Clearly labelled in every log line; logs the
 * recipient and subject only — never the body (it may contain an OTP code).
 */
export class LogEmailAdapter implements EmailAdapter {
  async send(msg: EmailMessage): Promise<{ messageId: string }> {
    console.log(
      `[email:log-only-dev] NOT SENT — no email provider configured. to=${msg.to} subject=${msg.subject}`,
    );
    return { messageId: "log-only-dev" };
  }
}

/**
 * Resolve the email adapter from the environment. Throws when unconfigured
 * so a missing provider can never silently swallow registration mail.
 *
 * - `EMAIL_PROVIDER=resend` → Resend; requires RESEND_API_KEY + EMAIL_FROM.
 * - `EMAIL_PROVIDER=brevo` → Brevo; requires BREVO_API_KEY + EMAIL_FROM.
 * - `EMAIL_PROVIDER=log` → log-only dev adapter, only when NOT production.
 *   "Production" is the shared `isProductionEnvironment` predicate:
 *   `NODE_ENV=production` (set by `wrangler.jsonc` `[vars]` on deploy),
 *   or an unset `NODE_ENV` in a production build — so log-only mail stays
 *   refused even if the deploy var is ever dropped.
 * - Anything else (including unset) → throws.
 */
export function getEmail(
  env: EnvLike = process.env,
  opts: ProductionDetectionOptions = {},
): EmailAdapter {
  const provider = env.EMAIL_PROVIDER?.trim() as EmailProvider | undefined;
  if (provider === "resend") {
    return new ResendEmailAdapter(
      requireEnv(env, "RESEND_API_KEY"),
      requireEnv(env, "EMAIL_FROM"),
    );
  }
  if (provider === "brevo") {
    return new BrevoEmailAdapter(
      requireEnv(env, "BREVO_API_KEY"),
      requireEnv(env, "EMAIL_FROM"),
    );
  }
  if (provider === "log") {
    if (isProductionEnvironment(env, opts)) {
      throw new Error(
        "Log-only email is not allowed in production: set EMAIL_PROVIDER=resend or brevo with credentials",
      );
    }
    return new LogEmailAdapter();
  }
  throw new Error(
    "Email is not configured: set EMAIL_PROVIDER=resend or brevo (EMAIL_PROVIDER=log for development only)",
  );
}

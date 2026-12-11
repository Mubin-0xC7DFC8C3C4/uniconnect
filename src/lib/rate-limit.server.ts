/**
 * In-process sliding-window rate limiter — server-only (Stream C).
 *
 * Why this exists: the public, unauthenticated endpoints (registration,
 * verification-status lookup, password-reset OTP request/verify) had no
 * rate limiting at all, except for the password-reset request path — and
 * even there the per-IP limit was dead code, because no caller ever passed
 * an IP (see `src/lib/auth/password-reset.functions.ts`, fixed alongside
 * this module). Without a limit, one client could mass-create accounts
 * (each one burns a scrypt password hash + up to 10 MB of ID-image
 * storage), brute-force OTP verification (each attempt burns a scrypt
 * verification), or hammer the status-token lookup.
 *
 * SCOPE — deliberately small:
 * - In-process `Map` only. Counters reset on process restart and are NOT
 *   shared across instances. That matches the deployment (single
 *   Cloudflare Workers / Render instance, no Redis/KV available) and the
 *   precedent already in `password-reset.server.ts` (`RATE_LIMIT_NOTE`).
 *   The per-email hourly OTP cap stays DB-backed there; this limiter adds
 *   the per-IP layer that was missing.
 * - Counts ATTEMPTS, not successes: the check runs before the expensive
 *   work (scrypt, image buffering, storage writes) in each handler.
 * - `X-Forwarded-For` / `X-Real-IP` are spoofable by a direct client, so
 *   in production they are ignored entirely (`parseClientIp` trusts only
 *   `cf-connecting-ip` there) — an attacker cannot rotate apparent IPs
 *   past the limiter. In development they are honoured (no edge). The
 *   limit bounds casual abuse and accidents; it is not a substitute for
 *   platform-level (Cloudflare/WAF) limiting on the login endpoint, which
 *   Better Auth does not rate-limit itself (see `docs/SECURITY.md` S-02).
 *
 * Client-IP resolution order: `cf-connecting-ip` (authoritative behind
 * Cloudflare) → `x-real-ip` → first entry of `x-forwarded-for`.
 * Unparseable / absent headers resolve to `null`; callers that need a
 * limiter key fall back to the shared `"unknown"` bucket (fail closed for
 * abuse, at the cost of sharing one bucket for header-less clients).
 *
 * Wave 1: `x-forwarded-for` / `x-real-ip` are client-controlled and
 * spoofable by anyone reaching the app directly, so outside development
 * (production, via the shared `isProductionEnvironment` predicate) they
 * are IGNORED — only `cf-connecting-ip`, which Cloudflare sets from the
 * real TCP peer, is trusted. In development the forwarded headers are
 * still honoured (local dev / tests sit behind no Cloudflare edge).
 */

import { isProductionEnvironment } from "./health.server.ts";

export class RateLimitError extends Error {
  /** HTTP status to surface (429). */
  readonly status = 429;
  /** Machine-readable code, surfaced in the server-function failure union. */
  readonly code = "RATE_LIMITED";
  /** Seconds until the oldest hit in the window expires. */
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super("Too many requests — please try again later");
    this.name = "RateLimitError";
    this.retryAfterSeconds = Math.max(1, retryAfterSeconds);
  }
}

export type RateLimitOptions = {
  /** Max hits allowed inside the window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
};

/** Presets — one per protected endpoint (limits are per key, per window). */
export const REGISTRATION_IP_LIMIT: RateLimitOptions = {
  limit: 5,
  windowMs: 60 * 60 * 1000,
};
/** Same endpoint, keyed by the (lowercased) account email. */
export const REGISTRATION_EMAIL_LIMIT: RateLimitOptions = {
  limit: 3,
  windowMs: 60 * 60 * 1000,
};
/** Status-token lookup: the token itself is 256-bit, so this bounds DB load, not guessing. */
export const STATUS_TOKEN_IP_LIMIT: RateLimitOptions = {
  limit: 60,
  windowMs: 60 * 60 * 1000,
};
/** OTP verify: each attempt burns a scrypt verification; the per-code 5-attempt cap still applies. */
export const OTP_VERIFY_IP_LIMIT: RateLimitOptions = {
  limit: 20,
  windowMs: 60 * 60 * 1000,
};
/** Student self-deletion: each attempt burns a scrypt verification; same shape as the faculty deletion-request limit (5/hr per user). */
export const SELF_DELETION_USER_LIMIT: RateLimitOptions = {
  limit: 5,
  windowMs: 60 * 60 * 1000,
};

// ── Login rate limiting (Stream D, S-02) ────────────────────────────────────
//
// Better Auth 1.6.30 core has NO rate-limit option and NO in-app hook for its
// own routes (verified against the installed `node_modules/better-auth/dist`
// — see `docs/SECURITY.md` S-02). The app's sign-in entrypoint is therefore
// the TanStack Start file route `src/routes/api/auth/$.ts`, which mounts
// `auth.handler` and runs this pre-check for POST `/sign-in/email` BEFORE
// delegating to Better Auth — so a brute-force / credential-stuffing run
// never reaches the scrypt password verification, and a legitimate sign-in
// (under the limits) passes straight through.
//
// Limits count ALL sign-in attempts (success is unknowable before
// delegating), per key, per 15-minute window:
// - per IP: 10 — bounds one source hammering many accounts (password spray);
// - per email: 5 — bounds guessing against one account from many sources.
// A legitimate user mistyping a few times stays under both; the window is
// short (15 min) so a lockout is brief. The per-email key is the lowercased,
// trimmed address from the request body — an attacker who rotates IPs still
// hits the per-email bucket, and one who rotates emails still hits the
// per-IP bucket. The Cloudflare WAF / Rate Limiting rule documented in
// `docs/SECURITY_FIXES_ROUND2.md` is the platform-level backstop for the
// same endpoint (the in-process map resets on restart and is not shared
// across isolates — the same single-instance caveat as every other limiter
// in this file).
/** Sign-in attempts from one IP (any account) per 15 minutes. */
export const LOGIN_IP_LIMIT: RateLimitOptions = {
  limit: 10,
  windowMs: 15 * 60 * 1000,
};
/** Sign-in attempts against one email (any IP) per 15 minutes. */
export const LOGIN_EMAIL_LIMIT: RateLimitOptions = {
  limit: 5,
  windowMs: 15 * 60 * 1000,
};

/**
 * Pre-check for one email/password sign-in attempt. Throws `RateLimitError`
 * (429 `RATE_LIMITED`) when the IP or the email is over its limit; otherwise
 * records both hits and returns. `nowMs` is injectable so tests can advance
 * time deterministically. A missing IP (`null`) still checks the per-email
 * bucket — the email key is the one that cannot be rotated away from the
 * account being attacked.
 */
export function checkLoginRateLimit(
  ip: string | null,
  email: string,
  nowMs: number = Date.now(),
): void {
  const normalizedEmail = email.trim().toLowerCase();
  if (ip) checkRateLimit(`login:ip:${ip}`, LOGIN_IP_LIMIT, nowMs);
  if (normalizedEmail) {
    checkRateLimit(`login:email:${normalizedEmail}`, LOGIN_EMAIL_LIMIT, nowMs);
  }
}

/**
 * True when a request path is the Better Auth email sign-in endpoint
 * (`/api/auth/sign-in/email`, with or without a trailing slash). The auth
 * mount route only rate-limits this one path — every other Better Auth
 * endpoint (sign-out, get-session, OAuth callbacks) delegates untouched,
 * except the native sign-up paths (rejected outright, see `isSignUpPath`)
 * and the session-bound write paths (IP-metered, see
 * `isSensitiveAuthWritePath`).
 */
export function isSignInEmailPath(pathname: string): boolean {
  return /^\/api\/auth\/sign-in\/email\/?$/.test(pathname);
}

/**
 * True when a request path is the dedicated admin sign-in endpoint
 * (`/api/auth/admin/sign-in`, with or without a trailing slash). The
 * admin endpoint burns one scrypt verification per attempt exactly
 * like the shared sign-in, so the auth mount rate-limits it with the
 * same per-IP + per-email login limiter (G4 fix, 2026-12-02).
 */
export function isAdminSignInPath(pathname: string): boolean {
  return /^\/api\/auth\/admin\/sign-in\/?$/.test(pathname);
}

/**
 * True when a request path is a native Better Auth sign-up endpoint
 * (`/api/auth/sign-up`, `/api/auth/sign-up/email`, …). Native sign-up
 * does not exist in this app (accounts come only from the registration
 * flow; `disableSignUp: true` in `src/lib/auth/server.ts`) — the auth
 * mount (`src/routes/api/auth/$.ts`) 404s these paths before delegating
 * to Better Auth. Lives here, next to `isSignInEmailPath`, so the
 * mount's path classification stays unit-testable under plain
 * `node --test` (the route file itself cannot be imported there).
 */
export function isSignUpPath(pathname: string): boolean {
  return /^\/api\/auth\/sign-up(\/.*)?$/.test(pathname);
}

/**
 * True when a request path is a session-bound Better Auth write endpoint
 * whose handler burns a scrypt verification per call
 * (`/api/auth/change-password`, `/api/auth/update-user`, with or without
 * a trailing slash). These are authenticated, but an attacker with a
 * stolen session (or a logged-in user) could otherwise hammer them
 * unmetered. The auth mount IP-meters them (`LOGIN_IP_LIMIT`, 10 per
 * 15 min); there is no per-email bucket (neither body reliably carries
 * the account email).
 */
export function isSensitiveAuthWritePath(pathname: string): boolean {
  return /^\/api\/auth\/(change-password|update-user)\/?$/.test(pathname);
}

/**
 * Extract the sign-in email from a decoded JSON request body, or `null`
 * when the body is not an object with a string `email`. The caller treats
 * `null` as "no per-email bucket" (the per-IP bucket still applies) — a
 * malformed body is Better Auth's problem to reject with a 400, not a
 * reason to skip the IP limit.
 */
export function extractLoginEmail(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const email = (body as Record<string, unknown>).email;
  return typeof email === "string" && email.trim() !== "" ? email : null;
}

const hits = new Map<string, number[]>();

/** For tests: clear all in-process rate-limit state. */
export function __resetRateLimitsForTests(): void {
  hits.clear();
}

/**
 * Record one hit against `key` and throw `RateLimitError` (429) when the
 * key already has `limit` hits inside the window. `nowMs` is injectable so
 * tests can advance time deterministically.
 */
export function checkRateLimit(
  key: string,
  opts: RateLimitOptions,
  nowMs: number = Date.now(),
): void {
  const windowStart = nowMs - opts.windowMs;
  const prior = (hits.get(key) ?? []).filter((t) => t > windowStart);
  if (prior.length >= opts.limit) {
    const oldest = prior[0];
    const retryAfterSeconds = Math.ceil(
      (oldest + opts.windowMs - nowMs) / 1000,
    );
    throw new RateLimitError(retryAfterSeconds);
  }
  prior.push(nowMs);
  hits.set(key, prior);
  // Opportunistic prune so a large key space cannot grow the map without bound.
  if (hits.size > 10_000) {
    for (const [k, timestamps] of hits) {
      if (
        timestamps.length === 0 ||
        timestamps[timestamps.length - 1] <= windowStart
      ) {
        hits.delete(k);
      }
    }
  }
}

// ── Client IP ───────────────────────────────────────────────────────────────

const IPV4_RE =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
/** Loose IPv6 check: hex digits + colons only, at least one colon, sane length. */
const IPV6_RE = /^[0-9a-fA-F:]+$/;

function normaliseCandidate(raw: string): string | null {
  const candidate = raw.trim();
  if (!candidate) return null;
  // Strip a trailing :port on an IPv4 address (IPv6 literals keep their colons).
  const v4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(candidate);
  const bare = v4WithPort ? v4WithPort[1] : candidate;
  if (IPV4_RE.test(bare)) return bare;
  if (bare.includes(":") && bare.length <= 45 && IPV6_RE.test(bare)) return bare;
  return null;
}

/**
 * Pure client-IP extraction from request headers (unit-testable without a
 * request context). Returns `null` when no usable IP is present.
 *
 * `cf-connecting-ip` is always trusted (Cloudflare sets it from the real
 * TCP peer). `x-real-ip` / `x-forwarded-for` are honoured only outside
 * production (development / tests), where there is no Cloudflare edge —
 * in production they are client-spoofable and ignored. `opts` is the
 * test override for that switch; production callers never pass it.
 */
export function parseClientIp(
  headers: Headers,
  opts: { allowForwardedHeaders?: boolean } = {},
): string | null {
  const allowForwardedHeaders =
    opts.allowForwardedHeaders ?? !isProductionEnvironment(process.env);
  const candidates = allowForwardedHeaders
    ? [
        headers.get("cf-connecting-ip"),
        headers.get("x-real-ip"),
        headers.get("x-forwarded-for")?.split(",")[0]?.trim(),
      ]
    : [headers.get("cf-connecting-ip")];
  for (const raw of candidates) {
    if (!raw) continue;
    const ip = normaliseCandidate(raw);
    if (ip) return ip;
  }
  return null;
}

/**
 * Resolve the current request's client IP, or `null` outside a request
 * context (build, tests) or when no IP header is present. The framework
 * import is dynamic so this module stays importable (and unit-testable)
 * without TanStack Start request state.
 */
export async function getClientIp(): Promise<string | null> {
  try {
    const { getRequest } = await import("@tanstack/react-start/server");
    const request = getRequest();
    if (!request) return null;
    return parseClientIp(request.headers);
  } catch {
    return null;
  }
}

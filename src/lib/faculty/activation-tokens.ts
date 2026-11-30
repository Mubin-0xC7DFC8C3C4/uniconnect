/**
 * Faculty activation tokens — signed, stateless (Phase 2 Stage B).
 *
 * WHY STATELESS (read before "fixing" this to use `activation_tokens`):
 * the Phase 1 student activation stores its LINK + SESSION tokens in
 * `activation_tokens` / `activation_sessions`, whose
 * `verification_request_id` column has a FOREIGN KEY to
 * `verification_requests(id)`. A faculty activation has no verification
 * request — and creating one for a faculty member would pollute the
 * student Applications queue: the admin review list defaults to the
 * "all" filter and its counts include `approved`, so a faculty row
 * would show up as a nameless application and inflate the approved
 * count (see `src/lib/admin/review.server.ts`). No new migration may
 * be added in this pass, so there is no faculty token table to store
 * rows in.
 *
 * The faculty link/session tokens are therefore HMAC-SHA256-signed
 * payloads (same two-token shape and lifetimes as the student flow:
 * 7-day LINK, 60-minute SESSION), verified cryptographically instead
 * of by a database lookup. The security-critical part — the 6-digit
 * OTP — is NOT stateless: it reuses the Phase 1 OTP machinery exactly
 * (`otp_codes`, purpose `'activation'`, scrypt hash, 5 attempts,
 * 10-minute TTL, consume-on-success; see `./activation.server.ts`).
 *
 * Differences from the student flow, stated plainly:
 * - A faculty LINK is not consumed on open (there is no row to mark
 *   consumed). Re-opening a live link mints a fresh 60-minute session
 *   and issues a fresh OTP (which invalidates the previous code, as
 *   `issueActivationOtp` always does). The OTP rate limits (60 s
 *   cooldown, 5/email/hour, 20/IP/hour) are the binding control on
 *   re-opens, and a link is useless without the OTP code.
 * - There is no server-side "one live session" guarantee: two session
 *   tokens minted from the same link are both usable until they
 *   expire. Either one still needs the (single-use) OTP code, so the
 *   second session grants nothing the first does not.
 * - If the owner later authorises a migration, the proper DB-backed
 *   design is a `faculty_activation_tokens` table mirroring
 *   `activation_tokens` (hashed, consumed on open); the OTP part and
 *   the `/activate` page need no change for that swap.
 *
 * SIGNING KEY: never generated in code. `FACULTY_ACTIVATION_SECRET`,
 * when set, is used directly; otherwise the key is derived from the
 * deployer-supplied `BETTER_AUTH_SECRET` (SHA-256 with a
 * domain-separation label — learning a faculty token reveals nothing
 * about the Better Auth secret, and rotating `BETTER_AUTH_SECRET`
 * invalidates outstanding faculty links, which the admin resend
 * endpoint re-issues). When neither is set, minting/verifying fails
 * closed (`null` secret) and the approval email is recorded as failed
 * instead of sending a link that cannot work.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export type FacultyTokenKind = "link" | "session";

/** Payload carried in a signed faculty token (JSON, base64url). */
export type FacultyTokenPayload = {
  /** Token kind: 'link' (7-day, from the approval email) or 'session' (60-minute, the OTP page's credential). */
  k: FacultyTokenKind;
  /** Better Auth user id of the faculty member. */
  u: string;
  /** `fac_faculty_profiles.id`. */
  p: string;
  /** Expiry, unix seconds. */
  e: number;
};

const TOKEN_VERSION = "v1";
/** `v1.<base64url payload>.<base64url 32-byte HMAC>` — the signature is always 43 chars. */
const TOKEN_RE = /^v1\.[A-Za-z0-9_-]{1,512}\.[A-Za-z0-9_-]{43}$/;

/**
 * Load the faculty activation signing secret. `FACULTY_ACTIVATION_SECRET`
 * (raw secret, used directly) wins; otherwise derive from
 * `BETTER_AUTH_SECRET`. Returns `null` when neither is set — callers
 * must fail closed, never mint a token with a fallback key.
 */
export function loadFacultyActivationSecret(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const direct = env.FACULTY_ACTIVATION_SECRET?.trim();
  if (direct) return direct;
  const authSecret = env.BETTER_AUTH_SECRET?.trim();
  if (!authSecret) return null;
  return createHash("sha256")
    .update(`uniconnect:faculty-activation:v1:${authSecret}`, "utf8")
    .digest("hex");
}

/** Mint a signed faculty token. `ttlMs` is the lifetime from now (link: 7 days, session: 60 minutes). */
export function mintFacultyActivationToken(
  secret: string,
  kind: FacultyTokenKind,
  profileId: string,
  userId: string,
  ttlMs: number,
  nowMs: number = Date.now(),
): string {
  const payload: FacultyTokenPayload = {
    k: kind,
    u: userId,
    p: profileId,
    e: Math.floor((nowMs + ttlMs) / 1000),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret)
    .update(`${TOKEN_VERSION}.${payloadB64}`, "utf8")
    .digest("base64url");
  return `${TOKEN_VERSION}.${payloadB64}.${sig}`;
}

/**
 * Verify a signed faculty token. Returns the payload on success, or
 * `null` for a malformed, tampered, wrong-kind, or expired token — the
 * caller must return the same generic 404 for every `null` (no oracle).
 */
export function verifyFacultyActivationToken(
  secret: string,
  token: string,
  expectedKind: FacultyTokenKind,
  nowMs: number = Date.now(),
): FacultyTokenPayload | null {
  if (!TOKEN_RE.test(token)) return null;
  const [, payloadB64, sigB64] = token.split(".");
  const expectedSig = createHmac("sha256", secret)
    .update(`${TOKEN_VERSION}.${payloadB64}`, "utf8")
    .digest();
  let sig: Buffer;
  try {
    sig = Buffer.from(sigB64, "base64url");
  } catch {
    return null;
  }
  if (sig.length !== expectedSig.length) return null;
  if (!timingSafeEqual(sig, expectedSig)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as unknown;
  } catch {
    return null;
  }
  const p = payload as Partial<FacultyTokenPayload>;
  if (p.k !== expectedKind) return null;
  if (typeof p.u !== "string" || p.u.length === 0) return null;
  if (typeof p.p !== "string" || p.p.length === 0) return null;
  if (typeof p.e !== "number" || !Number.isFinite(p.e)) return null;
  if (p.e * 1000 <= nowMs) return null;
  return { k: p.k, u: p.u, p: p.p, e: p.e };
}

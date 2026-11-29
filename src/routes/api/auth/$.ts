/**
 * Better Auth HTTP mount (`/api/auth/*`) WITH the login rate-limit pre-check
 * (Stream D, S-02).
 *
 * This file did NOT exist before Stream D: the client (`authClient`, see
 * `src/lib/auth/client.ts`) already posted to same-origin `/api/auth/*`,
 * but no route file mounted `auth.handler`, so there was no app-controlled
 * entrypoint for sign-in at all — and Better Auth 1.6.30 core has no
 * rate-limit option and no in-app hook for its own routes (see
 * `docs/SECURITY.md` S-02). This mount is the entrypoint: every request
 * delegates to `auth.handler` unchanged, EXCEPT:
 * - any `/api/auth/sign-up/*` request, which gets a 404 before Better Auth
 *   sees it (native sign-up does not exist — Wave 1; accounts come only
 *   from the registration flow);
 * - `POST /api/auth/sign-in/email`, which runs the per-IP + per-email
 *   limiter in `src/lib/rate-limit.server.ts` BEFORE Better Auth sees it.
 *   A limited attempt gets a 429 `RATE_LIMITED` (with `Retry-After`) and
 *   never reaches the scrypt password verification; a legitimate sign-in
 *   passes through untouched;
 * - `POST /api/auth/change-password` and `/api/auth/update-user`, which
 *   are IP-metered (10 per 15 min) because each burns a scrypt
 *   verification (Wave 1).
 *
 * Server-only modules (`@/lib/auth/server`, `@/lib/rate-limit.server`) are
 * dynamically imported INSIDE the handlers — a top-level import would ship
 * them (pg, the preview secret) into the client bundle. The request body
 * is read from `request.clone()` so the original body stays intact for
 * Better Auth. A body that is not JSON, or has no usable email, still gets
 * the per-IP bucket — Better Auth rejects the malformed body with a 400.
 *
 * The Cloudflare WAF / Rate Limiting rule for this same endpoint (the
 * platform-level backstop — the in-process map resets on restart and is
 * not shared across isolates) is documented in
 * `docs/SECURITY_FIXES_ROUND2.md`.
 */
import { createFileRoute } from "@tanstack/react-router";

const RATE_LIMITED_BODY = JSON.stringify({
  error: "Too many sign-in attempts — please try again later",
  code: "RATE_LIMITED",
});

async function handleAuthRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const {
    checkLoginRateLimit,
    checkRateLimit,
    extractLoginEmail,
    isSensitiveAuthWritePath,
    isSignInEmailPath,
    isSignUpPath,
    LOGIN_IP_LIMIT,
    parseClientIp,
    RateLimitError,
  } = await import("@/lib/rate-limit.server");

  // Native sign-up does not exist (Wave 1): accounts are created only by
  // the registration flow, and `disableSignUp: true` in
  // `src/lib/auth/server.ts` makes Better Auth reject the endpoint too.
  // Reject here FIRST, before any rate-limit or handler work, so
  // POST /api/auth/sign-up/* can never create a user + session.
  if (isSignUpPath(url.pathname)) {
    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  const ip = parseClientIp(request.headers);
  try {
    if (request.method === "POST" && isSignInEmailPath(url.pathname)) {
      let email: string | null = null;
      try {
        email = extractLoginEmail(await request.clone().json());
      } catch {
        email = null; // not JSON — Better Auth will reject it; IP bucket still applies
      }
      checkLoginRateLimit(ip, email ?? "");
    } else if (
      request.method === "POST" &&
      isSensitiveAuthWritePath(url.pathname)
    ) {
      // Session-bound writes that each burn a scrypt verification
      // (change-password / update-user): IP-metered, 10 per 15 min.
      // A missing IP still counts against the shared "unknown" bucket
      // (there is no per-email bucket for these endpoints).
      checkRateLimit(`auth-sensitive:ip:${ip ?? "unknown"}`, LOGIN_IP_LIMIT);
    }
  } catch (err) {
    if (err instanceof RateLimitError) {
      return new Response(RATE_LIMITED_BODY, {
        status: 429,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "retry-after": String(err.retryAfterSeconds),
        },
      });
    }
    throw err;
  }

  const { auth } = await import("@/lib/auth/server");
  return auth.handler(request);
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }: { request: Request }) => handleAuthRequest(request),
      POST: ({ request }: { request: Request }) => handleAuthRequest(request),
    },
  },
});

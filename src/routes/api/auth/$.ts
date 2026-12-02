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
 * - `POST /api/auth/admin/sign-in`, the dedicated admin entry point
 *   (G4 fix, 2026-12-02): same login limiter, for the same reason —
 *   it burns one scrypt verification per attempt;
 * - a shared-endpoint sign-in that Better Auth refuses with
 *   `FAILED_TO_CREATE_SESSION` (the admin session-block hook in
 *   `src/lib/auth/admin-sign-in.server.ts` returning `false`): the
 *   mount re-confirms the admin role by email and translates the 401
 *   into a clear 403 `ADMIN_SIGN_IN_NOT_ALLOWED` ("Admin accounts
 *   must sign in at /admin/login"). The translation is safe because
 *   reaching session creation already proved the credentials valid
 *   (a wrong password is rejected before the hook runs), and a
 *   role-lookup error passes the original 401 through unchanged.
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
    isAdminSignInPath,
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
  // Email of THIS sign-in attempt (shared or admin endpoint), captured
  // before delegating: the request body is consumed by `auth.handler`,
  // so the post-handler translation below cannot re-read it.
  let signInEmail: string | null = null;
  const isSharedSignIn =
    request.method === "POST" && isSignInEmailPath(url.pathname);
  try {
    if (isSharedSignIn || (request.method === "POST" && isAdminSignInPath(url.pathname))) {
      let email: string | null = null;
      try {
        email = extractLoginEmail(await request.clone().json());
      } catch {
        email = null; // not JSON — Better Auth will reject it; IP bucket still applies
      }
      signInEmail = email;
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
  const response = await auth.handler(request);

  // G4 fix (2026-12-02): translate a hook-blocked admin sign-in into
  // the clear 403. Better Auth refused the session BEFORE creating it
  // (`FAILED_TO_CREATE_SESSION` — the `session.create.before` hook
  // returned `false`), which only happens after the password and the
  // email-verification checks passed, so the credentials are proven
  // valid at this point and a role lookup cannot leak anything a
  // wrong-password probe could learn. Confirm the admin role by email;
  // anything else (non-admin, lookup error, unparseable body) passes
  // the original response through untouched.
  if (isSharedSignIn && signInEmail && response.status === 401) {
    let code: unknown = null;
    try {
      const data = (await response.clone().json()) as Record<string, unknown>;
      code = data?.code ?? null;
    } catch {
      return response;
    }
    if (code === "FAILED_TO_CREATE_SESSION") {
      try {
        const { isAdminByEmail, translateBlockedSignInResponse } =
          await import("@/lib/auth/admin-sign-in.server");
        const translated = translateBlockedSignInResponse({
          status: response.status,
          code: typeof code === "string" ? code : null,
          isAdmin: await isAdminByEmail(signInEmail),
        });
        if (translated) {
          return new Response(JSON.stringify(translated.body), {
            status: translated.status,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      } catch {
        // Role lookup failed: fail closed by keeping the original 401
        // (no session was created either way) and leaking nothing.
        return response;
      }
    }
  }

  return response;
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }: { request: Request }) => handleAuthRequest(request),
      POST: ({ request }: { request: Request }) => handleAuthRequest(request),
    },
  },
});

/**
 * Server-side admin sign-in separation (direct-API bypass G4 fix,
 * 2026-12-02).
 *
 * PROBLEM (was): the shared `POST /api/auth/sign-in/email` endpoint
 * minted a valid 7-day session for ANY credentialed user, including
 * admins. The `/login` and `/admin/login` pages only revoked such a
 * session AFTER it existed (post-sign-in revocation), so a direct API
 * call with admin credentials still obtained a usable session; the
 * `/admin` route guard + `requireAdmin` were the only server-side
 * backstop.
 *
 * MECHANISM (two layers, both server-side):
 *
 * 1. `databaseHooks.session.create.before` (registered in
 *    `src/lib/auth/server.ts` via `createAdminSessionBlockHook()`):
 *    Better Auth 1.7.7 calls this hook from
 *    `internalAdapter.createSession` — which the email sign-in route
 *    calls ONLY AFTER the password has been verified AND the
 *    `requireEmailVerification` check has passed (see
 *    `node_modules/better-auth/dist/api/routes/sign-in.mjs`: password
 *    verify -> emailVerified check -> `createSession`). Returning
 *    `false` makes `createSession` return `null`, so the sign-in route
 *    throws `FAILED_TO_CREATE_SESSION` and NO session row, NO session
 *    cookie and NO bearer token are ever produced. The hook acts ONLY
 *    when the endpoint context path is `/sign-in/email` (the shared
 *    endpoint — `auth.api.signInEmail` server-side calls carry the same
 *    path through `dispatchAuthEndpoint`, so there is no server-side
 *    bypass either: every `auth.api.*` call is routed through that
 *    dispatch with the path set, so all of them are hooked). Every
 *    other session creation is untouched: gate sessions
 *    (`/get-session`) and the admin endpoint below (`/admin/sign-in`).
 *
 *    ORDERING vs the credential check is what makes this safe against
 *    user enumeration: a wrong password (or an unverified email) NEVER
 *    reaches the hook — Better Auth rejects it first with the generic
 *    `INVALID_EMAIL_OR_PASSWORD` / `EMAIL_NOT_VERIFIED`. The admin-role
 *    lookup therefore only ever runs for credentials already proven
 *    valid, so a wrong-password probe learns nothing about admin
 *    status. The clear 403 ("Admin accounts must sign in at
 *    /admin/login") is only produced for a proven-valid admin
 *    credential, which the owner explicitly wants stated.
 *
 *    FAIL CLOSED: a role-lookup error (DB down, table missing) returns
 *    `false` — the session is refused rather than minted on an
 *    unverified role. That can lock out legitimate sign-ins while the
 *    DB is unhealthy, which is the correct side to fail on: the same
 *    outage already breaks password verification itself.
 *
 * 2. Dedicated admin entry point `POST /api/auth/admin/sign-in`
 *    (`adminSignInPlugin()`, registered in `src/lib/auth/server.ts`):
 *    a Better Auth plugin endpoint with its OWN path, so the hook
 *    above does not apply to it. It verifies the credential FIRST
 *    (same user lookup + scrypt verify + emailVerified check as the
 *    stock sign-in route, including the dummy-hash step for unknown
 *    users so timing does not leak existence), and ONLY THEN checks
 *    `admin_roles`. A non-admin with valid credentials gets the SAME
 *    generic `INVALID_EMAIL_OR_PASSWORD` as a wrong password — no
 *    admin-status oracle on this endpoint either. An admin gets a
 *    session via `internalAdapter.createSession` + `setSessionCookie`,
 *    exactly like the stock route, and the same response shape
 *    (`{ redirect, token, url, user }`) so the live-preview bearer
 *    flow keeps working.
 *
 * The auth mount (`src/routes/api/auth/$.ts`) translates the hook's
 * `FAILED_TO_CREATE_SESSION` (401) into the clear 403, but ONLY after
 * re-confirming the admin role by email — which is safe there because
 * reaching session creation already proved the credentials valid (see
 * `translateBlockedSignInResponse`). The `/login` page's post-sign-in
 * revocation and all `/admin` guards + `requireAdmin` stay in place as
 * defence-in-depth.
 *
 * 3. TOTP second step (Q-006, 2026-12-11): after the role check, an
 * admin with an ENROLLED TOTP secret must also pass the second
 * factor (`verifyAdminSecondFactor` — RFC 6238 code or a single-use
 * recovery code) before any session is created. An unenrolled admin
 * is unaffected (password-only). A wrong code returns the generic
 * invalid-credentials error; a missing code returns `TOTP_REQUIRED`
 * so `/admin/login` can prompt for it; a lockout returns
 * `TOTP_LOCKED`. No session, cookie, or token is ever produced
 * before the second factor passes.
 *
 * IMPORTABILITY: this module is written so plain `node --test` can
 * import it (explicit `.ts` extensions, no `@/` alias, no extensionless
 * relative imports) — the behaviour is proven for real in
 * `src/lib/e2e/admin-sign-in.e2e.test.ts` against a real Better Auth
 * instance over real PGLite. `server.ts` imports it with its usual
 * extensionless Vite-style specifier.
 */
import { APIError, createAuthEndpoint, formCsrfMiddleware } from "better-auth/api";
import { BASE_ERROR_CODES } from "better-auth";
import type { BetterAuthPlugin } from "better-auth";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import { getSql } from "../db.ts";
import {
  TotpError,
  verifyAdminSecondFactor,
} from "./totp.server.ts";

/** Error code the admin login page uses to prompt for the TOTP code. */
export const ADMIN_TOTP_REQUIRED_CODE = "TOTP_REQUIRED";
/** Error code while the TOTP step is locked after 5 failed codes. */
export const ADMIN_TOTP_LOCKED_CODE = "TOTP_LOCKED";

/** Better Auth endpoint path of the shared email sign-in (hook scope). */
export const SHARED_SIGN_IN_PATH = "/sign-in/email";

/** Better Auth endpoint path of the dedicated admin sign-in. HTTP: `/api/auth/admin/sign-in`. */
export const ADMIN_SIGN_IN_PATH = "/admin/sign-in";

/** Audit action: an admin credential was refused a session on the shared endpoint. */
export const ADMIN_SIGN_IN_BLOCKED_ACTION = "ADMIN_SIGN_IN_BLOCKED";

/** Audit action: a valid non-admin credential was refused on the admin endpoint. */
export const ADMIN_SIGN_IN_DENIED_ACTION = "ADMIN_SIGN_IN_DENIED";

/** Error code the mount translates into the clear admin entry-point 403. */
export const ADMIN_SIGN_IN_NOT_ALLOWED_CODE = "ADMIN_SIGN_IN_NOT_ALLOWED";

/** Clear error shown when an admin uses the shared (student/faculty) endpoint. */
export const ADMIN_ENTRY_POINT_MESSAGE =
  "Admin accounts must sign in at /admin/login";

/** The role-lookup dependencies, injectable so tests can fake the DB. */
export type AdminSignInDeps = {
  /** True when `userId` holds a `platform_admin` row. Throws on lookup error. */
  isAdminByUserId?: (userId: string) => Promise<boolean>;
  /** True when the user with this email holds a `platform_admin` row. Throws on lookup error. */
  isAdminByEmail?: (email: string) => Promise<boolean>;
  /** Append-only audit write. Must throw on failure (callers catch + log). */
  audit?: (action: string, userId: string, metadata: Record<string, unknown>) => Promise<void>;
  /**
   * Second-factor check (Q-006 TOTP). Defaults to
   * `verifyAdminSecondFactor` (real DB + env cipher). Returns
   * `{ required: false }` for an unenrolled admin (password-only,
   * unchanged); throws `TotpError` (`TOTP_REQUIRED` / `TOTP_LOCKED` /
   * `TOTP_INVALID_CODE`) when enrolled. Injectable so tests can fake
   * the TOTP layer without a key or a secret row.
   */
  verifySecondFactor?: (
    userId: string,
    input: { totpCode?: string | null; recoveryCode?: string | null },
  ) => Promise<{ required: boolean }>;
};

/** True when `userId` holds a `platform_admin` row (real DB lookup). */
export async function isAdminByUserId(userId: string): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql.query<{ user_id: string }>(
    `select user_id from admin_roles where user_id = $1 and role = 'platform_admin' limit 1`,
    [userId],
  );
  return rows.length > 0;
}

/** True when the user with this email holds a `platform_admin` row (real DB lookup). */
export async function isAdminByEmail(email: string): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql.query<{ user_id: string }>(
    `select a.user_id from admin_roles a
        join "user" u on u.id = a.user_id
       where lower(u.email) = lower($1) and a.role = 'platform_admin' limit 1`,
    [email.trim()],
  );
  return rows.length > 0;
}

/**
 * Append-only audit row for an admin sign-in refusal. Same column shape
 * as `src/lib/admin/review.server.ts` (`actor_user_id` = the account
 * that attempted sign-in, `target_type` `'user'`). Never logs a
 * password, a token, or anything but the attempt metadata.
 */
export async function auditAdminSignInEvent(
  action: string,
  userId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  const sql = await getSql();
  await sql.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, $2, $3, 'user', $4, $5::jsonb, now())`,
    [userId, action, userId, userId, JSON.stringify(metadata)],
  );
}

/**
 * Pure decision for the session-creation hook: block ONLY a shared-
 * endpoint sign-in by an admin. Every other path (gate sessions,
 * the admin endpoint, direct `auth.api` calls outside an endpoint
 * context) is allowed — the hook must never become a global admin
 * sign-in ban, or the admin endpoint itself could not mint sessions.
 */
export function shouldBlockSharedSignInSession(
  endpointPath: string | null | undefined,
  isAdmin: boolean,
): boolean {
  return endpointPath === SHARED_SIGN_IN_PATH && isAdmin;
}

/**
 * The `databaseHooks` value for `betterAuth()` in `server.ts`.
 *
 * Runs AFTER credential verification (see the module header), so a
 * wrong password never reaches it. Returns `false` (refuse the
 * session) for an admin on the shared endpoint, and `false` on any
 * role-lookup error (fail closed). The refusal is audited best-effort:
 * an audit failure is logged but never un-blocks the refusal.
 */
export function createAdminSessionBlockHook(deps: AdminSignInDeps = {}): {
  session: {
    create: {
      before: (
        session: { userId: string } & Record<string, unknown>,
        context: { path?: string } | null | undefined,
      ) => Promise<boolean | void>;
    };
  };
} {
  const lookup = deps.isAdminByUserId ?? isAdminByUserId;
  const audit = deps.audit ?? auditAdminSignInEvent;
  return {
    session: {
      create: {
        before: async (session, context) => {
          const endpointPath = context?.path ?? null;
          // Fast path: only the shared endpoint is restricted. Do NOT
          // look the role up for other session creations (gate
          // sessions, the admin endpoint) — that would add a DB hit to
          // every session creation and risks blocking legitimate ones.
          if (endpointPath !== SHARED_SIGN_IN_PATH) return;
          let admin: boolean;
          try {
            admin = await lookup(session.userId);
          } catch (err) {
            // Fail closed: an unverifiable role must not mint a session.
            console.error(
              "[auth] admin role lookup failed during shared sign-in — refusing session",
              err,
            );
            return false;
          }
          if (!admin) return;
          try {
            await audit(ADMIN_SIGN_IN_BLOCKED_ACTION, session.userId, {
              endpoint: SHARED_SIGN_IN_PATH,
            });
          } catch (err) {
            // The refusal stands even when the audit write fails; log it.
            console.error("[auth] failed to audit blocked admin sign-in", err);
          }
          return false;
        },
      },
    },
  };
}

/**
 * Pure translation the auth mount applies to a sign-in response: a
 * `FAILED_TO_CREATE_SESSION` 401 becomes the clear admin 403 ONLY
 * when the role lookup (run by the mount, after credentials were
 * already proven valid by reaching session creation) confirms an
 * admin. Anything else returns `null` — the original response is
 * passed through untouched, so a genuine session-creation failure for
 * a non-admin, or a lookup error, never leaks admin status and never
 * changes the error the client sees.
 */
export function translateBlockedSignInResponse(input: {
  status: number;
  code: string | null | undefined;
  isAdmin: boolean;
}): { status: number; body: { error: string; code: string } } | null {
  if (
    input.status === 401 &&
    input.code === BASE_ERROR_CODES.FAILED_TO_CREATE_SESSION.code &&
    input.isAdmin
  ) {
    return {
      status: 403,
      body: {
        error: ADMIN_ENTRY_POINT_MESSAGE,
        code: ADMIN_SIGN_IN_NOT_ALLOWED_CODE,
      },
    };
  }
  return null;
}

const adminSignInBodySchema = z.object({
  email: z.email(),
  password: z.string().min(1),
  rememberMe: z.boolean().optional(),
  /** 6-digit TOTP code (second step, only when the admin enrolled TOTP). */
  totpCode: z.string().optional(),
  /** Single-use recovery code (fallback when the authenticator is lost). */
  recoveryCode: z.string().optional(),
});

/**
 * Dedicated admin sign-in plugin (`POST /api/auth/admin/sign-in`).
 *
 * Order inside the handler is the whole security argument — credential
 * verification FIRST (identical steps to the stock sign-in route, so
 * wrong-password and unknown-user behaviour is indistinguishable from
 * it), admin-role check SECOND (only for proven-valid credentials),
 * session creation LAST (via `internalAdapter.createSession`, whose
 * endpoint context path is `/admin/sign-in`, so the shared-endpoint
 * hook above does not apply). A non-admin with valid credentials gets
 * the generic invalid-credentials error, never a role hint.
 */
export function adminSignInPlugin(deps: AdminSignInDeps = {}): BetterAuthPlugin {
  const lookup = deps.isAdminByUserId ?? isAdminByUserId;
  const audit = deps.audit ?? auditAdminSignInEvent;
  return {
    id: "uniconnect-admin-sign-in",
    endpoints: {
      adminSignIn: createAuthEndpoint(
        ADMIN_SIGN_IN_PATH,
        {
          method: "POST",
          // CSRF parity with the stock sign-in endpoint (2026-12-02 final
          // verification pass): without this, a cookieless cross-site
          // navigation POST was not force-validated. Same middleware the
          // stock `/sign-in/email` route uses (`use: [formCsrfMiddleware]`
          // in better-auth's sign-in.mjs); requests without Origin /
          // Sec-Fetch / cookie headers pass through, so server-side and
          // test callers are unaffected.
          use: [formCsrfMiddleware],
          body: adminSignInBodySchema,
          metadata: {
            openapi: {
              operationId: "adminSignIn",
              summary: "Admin-only email/password sign-in",
              description:
                "Verifies the credential, then requires an admin_roles row before minting a session. Non-admins get the generic invalid-credentials error.",
            },
          },
        },
        async (ctx) => {
          const { email, password } = ctx.body;
          // Parity with the stock sign-in route
          // (`assertPasswordNotTooLong` in better-auth's
          // `dist/utils/password.mjs`): refuse an absurdly long
          // password before any scrypt work. Default 128 matches
          // Better Auth's default `maxPasswordLength`.
          const maxPasswordLength =
            ctx.context.password.config?.maxPasswordLength ?? 128;
          if (password.length > maxPasswordLength) {
            ctx.context.logger.warn("Password is too long");
            throw APIError.from(
              "BAD_REQUEST",
              BASE_ERROR_CODES.PASSWORD_TOO_LONG,
            );
          }
          const normalizedEmail = email.toLowerCase();
          const userRecord =
            await ctx.context.internalAdapter.findUserByEmail(
              normalizedEmail,
              { includeAccounts: true },
            );
          const credentialAccount = userRecord?.accounts.find(
            (account) =>
              account.providerId === "credential" &&
              account.accountId === userRecord.user.id,
          );
          if (!userRecord || !credentialAccount) {
            // Unknown user (or no credential account): burn the same
            // scrypt cost as a real check, then the generic error —
            // identical to the stock sign-in route.
            await ctx.context.password.hash(password);
            throw APIError.from(
              "UNAUTHORIZED",
              BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD,
            );
          }
          const user = userRecord.user;
          const currentPassword = credentialAccount.password;
          if (!currentPassword) {
            await ctx.context.password.hash(password);
            throw APIError.from(
              "UNAUTHORIZED",
              BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD,
            );
          }
          if (
            !(await ctx.context.password.verify({
              hash: currentPassword,
              password,
            }))
          ) {
            throw APIError.from(
              "UNAUTHORIZED",
              BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD,
            );
          }
          if (
            ctx.context.options?.emailAndPassword?.requireEmailVerification &&
            !user.emailVerified
          ) {
            // Same as the stock route when no verification-email sender
            // is configured: forbidden, no session.
            throw APIError.from(
              "FORBIDDEN",
              BASE_ERROR_CODES.EMAIL_NOT_VERIFIED,
            );
          }
          // Credentials are proven valid — only now check the admin role.
          let admin: boolean;
          try {
            admin = await lookup(user.id);
          } catch (err) {
            console.error(
              "[auth] admin role lookup failed during admin sign-in — refusing session",
              err,
            );
            throw APIError.from("INTERNAL_SERVER_ERROR", {
              message: "Could not verify admin access. Please try again.",
              code: "ADMIN_ACCESS_CHECK_FAILED",
            });
          }
          if (!admin) {
            try {
              await audit(ADMIN_SIGN_IN_DENIED_ACTION, user.id, {
                endpoint: ADMIN_SIGN_IN_PATH,
              });
            } catch (err) {
              console.error(
                "[auth] failed to audit denied admin sign-in",
                err,
              );
            }
            // Generic error on purpose: a valid non-admin credential
            // must be indistinguishable from a wrong password here.
            throw APIError.from(
              "UNAUTHORIZED",
              BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD,
            );
          }
          // Second step (Q-006 TOTP): required on every NEW admin
          // login once the admin enrolled TOTP; an unenrolled admin
          // signs in password-only, unchanged. The check runs AFTER
          // the password + role checks, so a TOTP error is only ever
          // reachable with proven-valid admin credentials. A wrong
          // code maps to the SAME generic invalid-credentials error
          // as a wrong password (never revealing which step failed);
          // a missing code returns TOTP_REQUIRED so the login page
          // can prompt for it, and a lockout returns TOTP_LOCKED.
          // A missing TOTP_ENCRYPTION_KEY with an enrolled admin
          // fails CLOSED (500) — sign-in must not silently drop to
          // password-only.
          const verifySecondFactor =
            deps.verifySecondFactor ??
            ((id: string, input: { totpCode?: string | null; recoveryCode?: string | null }) =>
              verifyAdminSecondFactor(id, input));
          try {
            await verifySecondFactor(user.id, {
              totpCode: ctx.body.totpCode ?? null,
              recoveryCode: ctx.body.recoveryCode ?? null,
            });
          } catch (err) {
            if (err instanceof TotpError && err.code === "TOTP_REQUIRED") {
              throw APIError.from("UNAUTHORIZED", {
                message: "Enter the 6-digit code from your authenticator app.",
                code: ADMIN_TOTP_REQUIRED_CODE,
              });
            }
            if (err instanceof TotpError && err.code === "TOTP_LOCKED") {
              throw APIError.from("FORBIDDEN", {
                message:
                  "Too many incorrect codes — TOTP is locked for 15 minutes. Use a recovery code or wait.",
                code: ADMIN_TOTP_LOCKED_CODE,
              });
            }
            if (err instanceof TotpError) {
              // TOTP_INVALID_CODE / TOTP_REPLAY: generic, same as a
              // wrong password — never distinguishing the steps.
              throw APIError.from(
                "UNAUTHORIZED",
                BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD,
              );
            }
            console.error(
              "[auth] admin TOTP check failed during admin sign-in — refusing session",
              err,
            );
            throw APIError.from("INTERNAL_SERVER_ERROR", {
              message: "Could not verify the second factor. Please try again.",
              code: "ADMIN_TOTP_UNAVAILABLE",
            });
          }
          const session = await ctx.context.internalAdapter.createSession(
            user.id,
            ctx.body.rememberMe === false,
          );
          if (!session) {
            throw APIError.from(
              "UNAUTHORIZED",
              BASE_ERROR_CODES.FAILED_TO_CREATE_SESSION,
            );
          }
          await setSessionCookie(
            ctx,
            { session, user },
            ctx.body.rememberMe === false,
          );
          return ctx.json({
            redirect: false,
            token: session.token,
            url: null,
            user: {
              id: user.id,
              name: user.name,
              email: user.email,
              emailVerified: user.emailVerified,
              image: user.image ?? null,
              createdAt: user.createdAt,
              updatedAt: user.updatedAt,
            },
          });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}

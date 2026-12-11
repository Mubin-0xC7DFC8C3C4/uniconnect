import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { authClient } from "@/lib/auth/client";
import { resolvePostLoginDecision } from "@/lib/auth/login-destination";
import { getSessionGate } from "@/lib/auth/session.functions";
import {
  ACCOUNT_DELETED_MESSAGE,
  SESSION_EXPIRED_MESSAGE,
  hasAccountDeletedNotice,
  hasSessionExpiredNotice,
} from "@/lib/auth/session-expired";
import { getFacultyGate } from "@/lib/faculty/route-gate.functions";
import { isEmail } from "@/lib/format";
import { useAppStore } from "@/lib/store";
import { BootScreen } from "@/components/shell/boot-screen";
import { Button } from "@/components/ui/button";
import { Field, TextInput } from "@/components/ui/field";

/**
 * Sign-in only. Registration lives at /register and password reset at
 * /forgot-password — this page has no signup tab and no fake forgot mode.
 *
 * Sign-in is real Better Auth email/password (`authClient.signIn.email`),
 * NOT the old hardcoded demo check. The demo credentials are gone from this
 * page (they still exist in `src/data/demo.ts` as seed data — see the
 * remaining-cleanup note in the handoff).
 *
 * NOTE: `emailAndPasswordEnabled` in `src/lib/auth/email-password.ts` was
 * flipped to `true` by the auth stream while this page was being built. It
 * is still gated by `VITE_AUTH_ENABLED` and needs `DATABASE_URL` plus the
 * applied auth/registration migrations — none of which exist in this working
 * copy — so no live sign-in could be verified here.
 *
 * The Zustand `signedIn` flag is kept ONLY as an in-memory cache for the
 * existing `_app` layout gate, which still reads it. It is set only after
 * the backend confirms the sign-in AND the session gate confirms the
 * account's standing; it is never persisted (see `src/lib/store.ts`) and
 * never grants access on its own — the route-level gate in
 * `src/routes/_app.tsx` re-checks the verified backend session on every
 * navigation. Remember-me is passed through to Better Auth (`rememberMe`),
 * which controls real session persistence server-side.
 *
 * After sign-in the destination depends on the account's standing
 * (`resolvePostLoginDecision` in `@/lib/auth/login-destination`):
 * active student -> /dashboard; activated faculty -> /faculty/dashboard;
 * signed in but no student or faculty profile -> /register.
 * An ADMIN is never admitted here: an admin account signing in on
 * this page (the shared student + faculty entry point — there is no
 * separate faculty login page by design) is signed OUT again and shown
 * an error ("Admin accounts must sign in at /admin/login"). The admin
 * area is reached only via the dedicated /admin/login page.
 *
 * Honest limit (CLOSED server-side 2026-12-02, G4 fix — this
 * revocation stays as defence-in-depth): the shared endpoint now
 * refuses admins BEFORE any session is created
 * (`databaseHooks.session.create.before` in
 * `src/lib/auth/admin-sign-in.server.ts` + the mount's 403
 * translation in `src/routes/api/auth/$.ts`), so a direct API call
 * with admin credentials no longer obtains a session. This page's
 * post-sign-in revocation below still runs for any admin session
 * that reaches it another way (e.g. minted before the fix, or via a
 * stale session); the /admin route guard and `requireAdmin` remain
 * the server-side backstop.
 * Dual-role edge (unchanged): an admin who is ALSO an active student
 * is admitted to the student area, exactly as `classifyGate` in
 * `src/lib/auth/session-gate.ts` decides — that combination cannot
 * arise through registration (no role field) or bootstrap, and no DB
 * constraint was added for it (audit G6).
 * A pending / rejected student can never reach sign-in success at all:
 * Better Auth denies sign-in for any user whose email is not verified
 * (`requireEmailVerification: true`) and no session is created, so the
 * sign-in error is mapped to the generic denial below (never the specific
 * state — a status oracle, SEC-29). An APPROVED student is likewise
 * denied until they complete activation: approval mints the activation
 * link (restored 2026-11-30, superseding the 12:11 direct-login
 * correction), and only the OTP on /activate sets `emailVerified`.
 * The ONLY way to arrive here already signed in but non-active is a
 * stale session (created before the account left `active`, or a session
 * that survived a rejection); the mount effect signs that session out
 * and shows the SPECIFIC denial (the visitor is authenticated, so the
 * specific status may be shown — it comes from `getSessionGate`, which
 * also returns the latest request status).
 */
/**
 * Specific denial for an AUTHENTICATED (stale-session) user, from the
 * session gate. The request status is the precise source (it is the
 * application lifecycle); the profile status is the fallback. This is
 * only ever shown to a user who is signed in — a failed sign-in never
 * reveals the specific state (see the generic message in `onSubmit`,
 * SEC-29).
 */
function denialMessageForGate(gate: {
  requestStatus?: string | null;
  studentStatus: string | null;
}): string {
  const request = gate.requestStatus ?? "";
  const profile = gate.studentStatus ?? "";
  if (request === "rejected" || profile === "rejected") {
    return "Your application was not approved. You can register again with updated information, or contact the university administration.";
  }
  if (request === "approved" || request === "pending_email_verification") {
    // RESTORED 2026-11-30 (owner brief — supersedes the 12:11 direct-login
    // correction): approval does NOT grant login. The student must open
    // the activation link emailed on approval and enter the OTP first.
    return "Your application was approved. Open the activation link sent to your email and enter the verification code to activate your account, then log in.";
  }
  if (request === "pending_review" || profile === "pending_review") {
    return "Your application is still awaiting admin review. You will receive an email once it has been reviewed.";
  }
  if (profile === "suspended") {
    return "Your account is suspended. Contact the university administration.";
  }
  return "Your account is not active yet. If your application is awaiting admin review, you will receive an email once it is reviewed. If it was approved, open the activation link sent to your email and enter the verification code to activate your account.";
}

/** Generic denial for a FAILED sign-in — never reveals the specific state (SEC-29). */
const NOT_ACTIVE_MESSAGE =
  "Your account is not active yet. If your application is awaiting admin review, you will receive an email once it is reviewed. If it was approved, open the activation link sent to your email and enter the verification code to activate your account.";

/** Shown when the session-gate lookup fails: fail closed, never navigate on an unverified gate (security review 2026-11-30, M1). */
const GATE_CHECK_FAILED_MESSAGE =
  "We could not verify your account just now. You have been signed out — please sign in again.";

/** Shown when an admin account signs in on the student/faculty entry point. */
const ADMIN_ENTRY_POINT_MESSAGE = "Admin accounts must sign in at /admin/login";

export function LoginPage() {
  const hydrated = useAppStore((state) => state.hydrated);
  const signedIn = useAppStore((state) => state.signedIn);
  const signIn = useAppStore((state) => state.signIn);
  const storeSignOut = useAppStore((state) => state.signOut);
  const navigate = useNavigate();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [rememberMe, setRememberMe] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<{
    email?: string;
    password?: string;
    form?: string;
  }>({});

  // Already signed in (e.g. a return visit): check the gate. Active ->
  // /dashboard. An admin landing here with a live session is signed
  // OUT and shown the admin entry-point error — never navigated to
  // /admin from this page. Signed in but NOT active (a stale session —
  // a fresh sign-in is denied for unverified users) -> sign the stale
  // session out and show the SPECIFIC denial. This visitor IS
  // authenticated, so the specific status may be shown (unlike a failed
  // sign-in, where the state is never revealed — SEC-29). The raw
  // `authClient.signOut` is used here deliberately instead of the
  // `signOut()` helper in `@/lib/auth/client`: that helper redirects
  // away, which would lose the denial message; here the session is
  // revoked server-side and the page stays put to show it.
  // Session-expired notice (BUG 2, 2026-12-07; scope narrowed
  // 2026-12-12): ONLY when the visitor's session genuinely expired
  // does the URL carry `?session=expired` — show the message. A
  // deliberate logout goes to the plain login page (no flag, no
  // notice), and a plain visit to /login shows nothing. Runs as an
  // effect (not a state initializer) so the server render stays
  // identical and hydration never mismatches.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (hasSessionExpiredNotice(window.location.search)) {
      setErrors((prev) =>
        prev.form ? prev : { ...prev, form: SESSION_EXPIRED_MESSAGE },
      );
    } else if (hasAccountDeletedNotice(window.location.search)) {
      // Self-deletion (Part 2, 2026-12-12): after deleting their own
      // account the student lands here with `?deleted=1` — show the
      // deletion notice (and the re-registration path) instead of
      // the expired-session text.
      setErrors((prev) =>
        prev.form ? prev : { ...prev, form: ACCOUNT_DELETED_MESSAGE },
      );
    }
  }, []);

  useEffect(() => {
    if (!hydrated || !signedIn) return;
    let cancelled = false;
    void (async () => {
      try {
        const gate = await getSessionGate();
        if (cancelled) return;
        if (!gate.signedIn) {
          storeSignOut();
          return;
        }
        // The faculty gate is consulted only for a live, non-dev session:
        // in dev mode the decision is /dashboard regardless (see
        // resolvePostLoginDecision), and there is no session to resolve
        // a faculty profile from when signed out.
        const facultyGate = gate.devMode ? null : await getFacultyGate();
        if (cancelled) return;
        const decision = resolvePostLoginDecision({
          signedIn: gate.signedIn,
          devMode: gate.devMode,
          studentStatus: gate.studentStatus,
          isAdmin: gate.isAdmin,
          facultyStatus: facultyGate?.facultyStatus ?? null,
        });
        if (decision === "faculty-dashboard") {
          void navigate({ to: "/faculty/dashboard", replace: true });
          return;
        }
        if (decision === "dashboard") {
          void navigate({ to: "/dashboard", replace: true });
          return;
        }
        if (decision === "sign-out-admin") {
          // An admin who landed here with a live session (e.g. signed
          // in on this page before the separation, or via a stale
          // session): revoke it and explain where admins sign in.
          // Never navigate to /admin from this page.
          try {
            await authClient.signOut();
          } catch {
            /* best-effort — the store flag is cleared below regardless */
          }
          if (cancelled) return;
          storeSignOut();
          setErrors({ form: ADMIN_ENTRY_POINT_MESSAGE });
          return;
        }
        // "register" and "sign-out-denial" both revoke here: a signed-in
        // visitor on /login with no student profile is a stale session
        // (the post-sign-in flow sends such a visitor to /register
        // instead — see onSubmit), so revoke it and explain why.
        try {
          await authClient.signOut();
        } catch {
          /* best-effort — the store flag is cleared below regardless */
        }
        if (cancelled) return;
        storeSignOut();
        setErrors({ form: denialMessageForGate(gate) });
      } catch {
        // Gate lookup failed (network): FAIL CLOSED (security review
        // 2026-11-30, M1). The session's standing is unverified, so do
        // NOT navigate to /dashboard — that would let an admin reach
        // /admin via this page. Revoke the session best-effort, clear
        // the store flag, stay on /login and explain.
        try {
          await authClient.signOut();
        } catch {
          /* best-effort — the store flag is cleared below regardless */
        }
        if (!cancelled) {
          storeSignOut();
          setErrors({ form: GATE_CHECK_FAILED_MESSAGE });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hydrated, signedIn, navigate, storeSignOut]);

  if (!hydrated || signedIn) return <BootScreen />;

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const next: { email?: string; password?: string; form?: string } = {};
    const trimmedEmail = email.trim();

    if (!trimmedEmail) {
      next.email = "Enter your email address.";
    } else if (!isEmail(trimmedEmail)) {
      next.email = "Enter a valid email address.";
    }
    if (!password) {
      next.password = "Enter your password.";
    }

    setErrors(next);
    if (Object.keys(next).length > 0) return;

    setSubmitting(true);
    try {
      const { error } = await authClient.signIn.email({
        email: trimmedEmail.toLowerCase(),
        password,
        rememberMe,
      });
      if (error) {
        const message = error.message ?? "Sign-in failed.";
        // Better Auth denies sign-in for an unverified email
        // (`requireEmailVerification: true`): the account is pending
        // or rejected. The specific state is NEVER revealed for a
        // failed sign-in (a status oracle — SEC-29), so every
        // unverified case gets the one generic denial.
        // A wrong password stays "Incorrect email or password." (The old
        // regex turned Better Auth's "Invalid email or password" into
        // the misleading "Email sign-in is not available yet" — fixed
        // here: a wrong password is a wrong password, not a disabled
        // feature.)
        if (/not verified|email.*verif/i.test(message)) {
          setErrors({ form: NOT_ACTIVE_MESSAGE });
        } else if (/invalid email or password|incorrect/i.test(message)) {
          setErrors({
            form: "Incorrect email or password. Please check your credentials and try again.",
          });
        } else {
          setErrors({ form: message });
        }
        return;
      }
      // Backend confirmed the session. Check the account's standing
      // server-side before choosing the destination — the decision
      // (including the faculty branch: an activated faculty member has
      // no student profile, so without it they landed on /register —
      // BUG 1) lives in `resolvePostLoginDecision`, shared with the
      // mount effect so the two sites cannot diverge again. A pending /
      // rejected student can never reach sign-in success at all, so any
      // non-active gate here is a stale session.
      let destination: "/dashboard" | "/faculty/dashboard" | "/register" = "/dashboard";
      try {
        const gate = await getSessionGate();
        const facultyGate = gate.signedIn && !gate.devMode ? await getFacultyGate() : null;
        const decision = resolvePostLoginDecision({
          signedIn: gate.signedIn,
          devMode: gate.devMode,
          studentStatus: gate.studentStatus,
          isAdmin: gate.isAdmin,
          facultyStatus: facultyGate?.facultyStatus ?? null,
        });
        if (decision === "sign-out-admin") {
          // An admin signing in through the student/faculty login page
          // is NOT sent to the admin area: the session just minted is
          // revoked server-side and the visitor is told to use
          // /admin/login. (Since the G4 fix, 2026-12-02, the shared
          // endpoint refuses admins BEFORE minting a session, so this
          // branch is now defence-in-depth for sessions minted another
          // way — e.g. before the fix, or a stale session — not the
          // primary protection; see the header note.)
          // Dual-role edge, unchanged: an admin who is ALSO an active
          // student is admitted to /dashboard, exactly as `classifyGate`
          // decides (audit G6) — see `resolvePostLoginDecision`.
          try {
            await authClient.signOut();
          } catch {
            /* best-effort — the store flag is cleared below regardless */
          }
          storeSignOut();
          setErrors({ form: ADMIN_ENTRY_POINT_MESSAGE });
          return;
        }
        if (decision === "sign-out-denial") {
          // Stale session, non-active student: sign it out and show the
          // specific denial (authenticated, so the specific status may
          // be shown — see the mount effect).
          try {
            await authClient.signOut();
          } catch {
            /* best-effort — the store flag is cleared below regardless */
          }
          storeSignOut();
          setErrors({ form: denialMessageForGate(gate) });
          return;
        }
        destination =
          decision === "faculty-dashboard"
            ? "/faculty/dashboard"
            : decision === "register"
              ? "/register"
              : "/dashboard";
      } catch {
        // Gate lookup failed (network): FAIL CLOSED (security review
        // 2026-11-30, M1). The session's standing is unverified, so do
        // NOT fall through to /dashboard — that would let an admin reach
        // /admin via this page. Revoke the session best-effort, clear
        // the store flag, stay on /login and explain.
        try {
          await authClient.signOut();
        } catch {
          /* best-effort — the store flag is cleared below regardless */
        }
        storeSignOut();
        setErrors({ form: GATE_CHECK_FAILED_MESSAGE });
        return;
      }
      // Cache the backend-confirmed session for the layout gate, then go.
      signIn();
      void navigate({ to: destination, replace: true });
    } catch {
      setErrors({
        form: "Could not reach the server. Check your connection and try again.",
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="grid min-h-dvh bg-bg text-fg lg:grid-cols-2">
      {/* Subtle slow motion zoom animation for the full-bleed campus photo */}
      <style>{`
        @keyframes authSlowZoom {
          0% {
            opacity: 0.7;
            transform: scale(1.07);
          }
          100% {
            opacity: 1;
            transform: scale(1);
          }
        }
        .animate-auth-bg {
          animation: authSlowZoom 1.4s cubic-bezier(0.22, 1, 0.36, 1) forwards;
        }
      `}</style>

      {/* Left Half: Clean Form Column */}
      <div className="flex flex-col justify-between px-6 py-6 md:px-12 md:py-8">
        {/* Top Brand & Back Navigation */}
        <div className="flex items-center justify-between">
          <Link to="/" className="flex items-center gap-3">
            <span className="inline-flex size-9 items-center justify-center border border-line bg-surface font-semibold tracking-tight text-fg r-sm">
              U
            </span>
            <span className="type-sm font-medium text-fg">UniConnect</span>
          </Link>

          <Link
            to="/"
            className="inline-flex items-center gap-2 type-sm text-muted transition-ui hover:text-fg"
          >
            <ArrowLeft size={16} />
            <span>Back to home</span>
          </Link>
        </div>

        {/* Centered Auth Form */}
        <div className="mx-auto my-auto w-full max-w-md py-10">
          <form onSubmit={onSubmit} noValidate>
            <h1 className="type-2xl font-semibold text-fg">Welcome back</h1>
            <p className="mt-2 type-sm text-muted">
              Sign in with your email and password to access your portal.
            </p>

            <div className="mt-6 flex flex-col gap-4">
              <Field label="Email" htmlFor="email" error={errors.email}>
                <TextInput
                  id="email"
                  name="email"
                  type="email"
                  autoComplete="username"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  aria-invalid={Boolean(errors.email)}
                  aria-describedby={errors.email ? "email-error" : undefined}
                />
              </Field>

              <div>
                <Field label="Password" htmlFor="password" error={errors.password}>
                  <div className="flex gap-2">
                    <TextInput
                      id="password"
                      name="password"
                      type={showPassword ? "text" : "password"}
                      autoComplete="current-password"
                      placeholder="••••••••"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      aria-invalid={Boolean(errors.password)}
                      aria-describedby={errors.password ? "password-error" : undefined}
                    />
                    <button
                      type="button"
                      className="min-h-11 shrink-0 border border-line px-3 type-sm r-md hover:bg-sunken"
                      aria-pressed={showPassword}
                      onClick={() => setShowPassword((value) => !value)}
                    >
                      {showPassword ? "Hide" : "Show"}
                    </button>
                  </div>
                </Field>

                <div className="mt-3 flex items-center justify-between gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-2 type-xs text-muted select-none">
                    <input
                      type="checkbox"
                      checked={rememberMe}
                      onChange={(e) => setRememberMe(e.target.checked)}
                      className="size-3.5 rounded border-line accent-fg"
                    />
                    <span>Remember me</span>
                  </label>

                  <Link
                    to="/forgot-password"
                    className="type-xs font-medium text-fg underline-offset-4 hover:underline"
                  >
                    Forgot password?
                  </Link>
                </div>
              </div>
            </div>

            {errors.form ? (
              <p role="alert" className="mt-4 type-sm text-danger">
                {errors.form}
              </p>
            ) : null}

            <Button type="submit" className="mt-6 w-full" disabled={submitting}>
              {submitting ? "Signing in…" : "Log in"}
            </Button>

            <p className="mt-4 text-center type-sm text-muted">
              Don&apos;t have an account?{" "}
              <Link to="/register" className="font-medium text-fg underline-offset-4 hover:underline">
                Sign up
              </Link>
            </p>
          </form>
        </div>

        <p className="type-xs text-faint">© 2026 UniConnect · Metropolitan University</p>
      </div>

      {/* Right Half: Full-Bleed Borderless Campus Image */}
      <div className="relative hidden overflow-hidden border-l border-line bg-sunken lg:block">
        <img
          src="/dashboard-hero.jpg"
          alt="Metropolitan University Campus"
          className="animate-auth-bg absolute inset-0 h-full w-full object-cover object-center transition-transform duration-1000 hover:scale-105"
        />
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/75 via-black/20 to-black/10" />
        <div className="absolute right-10 bottom-10 left-10 text-white">
          <p className="type-label text-white/80">Metropolitan University</p>
          <h2 className="mt-2 type-2xl font-medium text-white">
            Classes, notices, and academic schedules in one place.
          </h2>
          <p className="mt-2 max-w-md type-sm text-white/80">
            Sign in with your email and password to access your weekly routine, courses, and semester results.
          </p>
        </div>
      </div>
    </div>
  );
}

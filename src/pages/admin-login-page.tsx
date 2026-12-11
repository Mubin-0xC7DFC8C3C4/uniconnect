import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { authClient, signOut, storePreviewSessionToken } from "@/lib/auth/client";
import { getSessionGate } from "@/lib/auth/session.functions";
import {
  SESSION_EXPIRED_MESSAGE,
  hasSessionExpiredNotice,
} from "@/lib/auth/session-expired";
import { isEmail } from "@/lib/format";
import { useAppStore } from "@/lib/store";
import { BootScreen } from "@/components/shell/boot-screen";
import { Button } from "@/components/ui/button";
import { Field, TextInput } from "@/components/ui/field";

/**
 * Dedicated admin sign-in (`/admin/login`). Same visual design as the
 * student sign-in page (`@/pages/login-page`) — same split layout, brand,
 * campus image, form components — only the copy differs.
 *
 * Admin sign-in uses the DEDICATED server-side endpoint
 * `POST /api/auth/admin/sign-in` (Better Auth plugin endpoint, see
 * `src/lib/auth/admin-sign-in.server.ts`) — NOT the shared
 * `/api/auth/sign-in/email`. The server verifies the credential first
 * and only then requires an `admin_roles` row before minting a session;
 * a non-admin gets the generic invalid-credentials error, and an admin
 * credential on the shared endpoint is refused BEFORE any session is
 * created (databaseHooks `session.create.before`, G4 fix 2026-12-02).
 * The post-sign-in gate check below stays as defence-in-depth: the
 * session gate's `isAdmin` must be true before navigating to `/admin`,
 * and a signed-in non-admin is signed out again.
 *
 * Admins are provisioned, never self-registered: this page has no
 * sign-up link and no registration path. The `ADMIN_*` bootstrap was
 * removed (Q-009, 2026-12-10): `scripts/bootstrap-admin.mjs` now only
 * guards — it fails the build when no `platform_admin` exists and
 * creates no admin — so the first admin is provisioned only through
 * an owner-authorized out-of-band procedure; see
 * `docs/BACKUP_RECOVERY.md`.
 *
 * Already signed in as an admin -> `/admin`. Already signed in as a
 * student -> a notice + a Sign out button; the form is hidden until the
 * student session is gone, so a student can never submit admin
 * credentials while signed in as themselves.
 *
 * TOTP second step (Q-006, 2026-12-11): an admin with an enrolled
 * TOTP secret gets `TOTP_REQUIRED` on the first submit; the page
 * then reveals the 6-digit code field (or the recovery-code
 * fallback) and resubmits with the code. A wrong code returns the
 * generic invalid-credentials error, exactly like a wrong password.
 * An unenrolled admin never sees the code field.
 */
export function AdminLoginPage() {
  const hydrated = useAppStore((state) => state.hydrated);
  const signedIn = useAppStore((state) => state.signedIn);
  const signIn = useAppStore((state) => state.signIn);
  const signOutStore = useAppStore((state) => state.signOut);
  const navigate = useNavigate();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [rememberMe, setRememberMe] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [alreadyStudent, setAlreadyStudent] = useState(false);
  const [gateChecked, setGateChecked] = useState(false);
  // TOTP second step (Q-006): revealed only after the server
  // answers TOTP_REQUIRED to a valid password — an unenrolled admin
  // never sees these fields.
  const [totpRequired, setTotpRequired] = useState(false);
  const [totpCode, setTotpCode] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  const [errors, setErrors] = useState<{
    email?: string;
    password?: string;
    totpCode?: string;
    recoveryCode?: string;
    form?: string;
  }>({});

  useEffect(() => {
    if (!hydrated || gateChecked) return;
    let cancelled = false;
    (async () => {
      try {
        const gate = await getSessionGate();
        if (cancelled) return;
        if (gate.signedIn && gate.isAdmin) {
          void navigate({ to: "/admin", replace: true });
          return;
        }
        if (gate.signedIn && !gate.isAdmin) setAlreadyStudent(true);
      } catch {
        // Gate lookup failed (network): show the form; the submit flow
        // re-checks the gate before navigating anywhere.
      } finally {
        if (!cancelled) setGateChecked(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hydrated, gateChecked, navigate]);

  // Session-expired notice (BUG 2, 2026-12-07; scope narrowed
  // 2026-12-12): ONLY when the visitor's session genuinely expired
  // does the URL carry `?session=expired` — show the message. A
  // deliberate logout goes to the plain login page (no flag, no
  // notice), and a plain visit to /admin/login shows nothing. Runs as
  // an effect (not a state initializer) so the server render stays
  // identical and hydration never mismatches.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (hasSessionExpiredNotice(window.location.search)) {
      setErrors((prev) =>
        prev.form ? prev : { ...prev, form: SESSION_EXPIRED_MESSAGE },
      );
    }
  }, []);

  if (!hydrated || !gateChecked) return <BootScreen />;

  async function onSignOutClick() {
    setSigningOut(true);
    try {
      await signOut("/admin/login");
      signOutStore();
      setAlreadyStudent(false);
    } catch {
      setErrors({
        form: "Could not sign out. Please try again.",
      });
    } finally {
      setSigningOut(false);
    }
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const next: { email?: string; password?: string; totpCode?: string; recoveryCode?: string; form?: string } = {};
    const trimmedEmail = email.trim();

    if (!trimmedEmail) {
      next.email = "Enter your email address.";
    } else if (!isEmail(trimmedEmail)) {
      next.email = "Enter a valid email address.";
    }
    if (!password) {
      next.password = "Enter your password.";
    }
    // TOTP second step: the code (or a recovery code) is required
    // only once the server has asked for it.
    if (totpRequired) {
      if (useRecoveryCode) {
        if (!recoveryCode.trim()) next.recoveryCode = "Enter a recovery code.";
      } else if (!/^\d{6}$/.test(totpCode.trim())) {
        next.totpCode = "Enter the 6-digit code from your authenticator app.";
      }
    }

    setErrors(next);
    if (Object.keys(next).length > 0) return;

    setSubmitting(true);
    try {
      // Dedicated admin endpoint (NOT the shared sign-in): the server
      // verifies the credential, then the admin role, and only then
      // mints a session. A non-admin (or a wrong password) gets the
      // same generic 401 — the page cannot tell them apart, by design.
      // A 403 means the credential was valid but the admin account is
      // not email-verified / not active (the admin endpoint is the only
      // caller that can produce it for a real admin credential).
      const res = await fetch("/api/auth/admin/sign-in", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          email: trimmedEmail.toLowerCase(),
          password,
          rememberMe,
          ...(totpRequired
            ? useRecoveryCode
              ? { recoveryCode: recoveryCode.trim() }
              : { totpCode: totpCode.trim() }
            : {}),
        }),
      });
      if (!res.ok) {
        // The error body carries a machine-readable code: TOTP_REQUIRED
        // (reveal the code field), TOTP_LOCKED (15-minute lockout).
        let code: string | undefined;
        try {
          const errBody = (await res.clone().json()) as { code?: unknown };
          if (typeof errBody.code === "string") code = errBody.code;
        } catch {
          // Unreadable error body: fall through to the generic errors.
        }
        if (code === "TOTP_REQUIRED") {
          setTotpRequired(true);
          setErrors({
            form: "Enter the 6-digit code from your authenticator app to finish signing in.",
          });
          return;
        }
        if (code === "TOTP_LOCKED") {
          setErrors({
            form: "Too many incorrect codes — sign-in is locked for 15 minutes. Use a recovery code or wait.",
          });
          return;
        }
        if (res.status === 403) {
          setErrors({
            form: "This admin account is not active yet. Contact the university administration.",
          });
        } else {
          setErrors({
            form: "Incorrect email or password. Please check your credentials and try again.",
          });
        }
        return;
      }
      // Success: capture the session token for the live preview only
      // (partitioned iframe cookies); deployed, the HttpOnly session
      // cookie carries the session and this is a no-op.
      try {
        const data = (await res.json()) as { token?: unknown };
        if (typeof data.token === "string") {
          storePreviewSessionToken(data.token);
        }
      } catch {
        // Body unreadable after a 2xx: the cookie session is still
        // valid; the gate check below confirms it before navigating.
      }
      // Backend confirmed the session. The ADMIN role is verified
      // server-side (admin_roles row) before any navigation — a
      // student account must never reach /admin.
      let isAdmin = false;
      try {
        const gate = await getSessionGate();
        isAdmin = gate.signedIn && gate.isAdmin;
      } catch {
        // Gate lookup failed: do NOT assume admin. Leave the session
        // in place but refuse to navigate; the visitor can retry, and
        // the /admin route guard re-checks before rendering anything.
        setErrors({
          form: "Could not verify your admin access. Please try again.",
        });
        return;
      }
      if (!isAdmin) {
        // Signed in, but not an admin: revoke the session server-side
        // and clear the local cache, so no student session stays active
        // on the admin sign-in page.
        try {
          await authClient.signOut();
        } catch {
          // Best-effort: the error below is shown either way, and the
          // /admin guard would refuse this session anyway.
        }
        signOutStore();
        setErrors({
          form: "This account does not have admin access. You have been signed out.",
        });
        return;
      }
      // Cache the backend-confirmed admin session, then go.
      signIn();
      void navigate({ to: "/admin", replace: true });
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
            to="/login"
            className="inline-flex items-center gap-2 type-sm text-muted transition-ui hover:text-fg"
          >
            <ArrowLeft size={16} />
            <span>Back to student sign-in</span>
          </Link>
        </div>

        {/* Centered Auth Form */}
        <div className="mx-auto my-auto w-full max-w-md py-10">
          {alreadyStudent ? (
            <>
              <h1 className="type-2xl font-semibold text-fg">Admin sign-in</h1>
              <p className="mt-2 type-sm text-muted">
                You are signed in with an account that does not have admin access.
                Sign out first, then sign in with your admin account.
              </p>
              <Button
                type="button"
                className="mt-6 w-full"
                disabled={signingOut}
                onClick={() => void onSignOutClick()}
              >
                {signingOut ? "Signing out…" : "Sign out"}
              </Button>
              {errors.form ? (
                <p role="alert" className="mt-4 type-sm text-danger">
                  {errors.form}
                </p>
              ) : null}
            </>
          ) : (
            <form onSubmit={onSubmit} noValidate>
              <h1 className="type-2xl font-semibold text-fg">Admin sign-in</h1>
              <p className="mt-2 type-sm text-muted">
                Sign in with your admin email and password to access the Registrar control
                center. Admin accounts are created by the university — there is no
                self-registration for admins.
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

                {totpRequired ? (
                  useRecoveryCode ? (
                    <Field label="Recovery code" htmlFor="recovery-code" error={errors.recoveryCode}>
                      <TextInput
                        id="recovery-code"
                        name="recovery-code"
                        type="text"
                        autoComplete="one-time-code"
                        placeholder="XXXX-XXXX-XXXX"
                        value={recoveryCode}
                        onChange={(event) => setRecoveryCode(event.target.value)}
                        aria-invalid={Boolean(errors.recoveryCode)}
                        aria-describedby={errors.recoveryCode ? "recovery-code-error" : undefined}
                      />
                      <p className="mt-2 type-xs text-muted">
                        A recovery code works once. After signing in, re-enroll your authenticator.
                      </p>
                      <button
                        type="button"
                        className="mt-2 type-xs font-medium text-fg underline-offset-4 hover:underline"
                        onClick={() => {
                          setUseRecoveryCode(false);
                          setRecoveryCode("");
                        }}
                      >
                        Use the authenticator code instead
                      </button>
                    </Field>
                  ) : (
                    <Field label="Authenticator code" htmlFor="totp-code" error={errors.totpCode}>
                      <TextInput
                        id="totp-code"
                        name="totp-code"
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        placeholder="123456"
                        maxLength={6}
                        value={totpCode}
                        onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                        aria-invalid={Boolean(errors.totpCode)}
                        aria-describedby={errors.totpCode ? "totp-code-error" : undefined}
                      />
                      <button
                        type="button"
                        className="mt-2 type-xs font-medium text-fg underline-offset-4 hover:underline"
                        onClick={() => {
                          setUseRecoveryCode(true);
                          setTotpCode("");
                        }}
                      >
                        Lost your authenticator? Use a recovery code
                      </button>
                    </Field>
                  )
                ) : null}
              </div>

              {errors.form ? (
                <p role="alert" className="mt-4 type-sm text-danger">
                  {errors.form}
                </p>
              ) : null}

              <Button type="submit" className="mt-6 w-full" disabled={submitting}>
                {submitting ? "Signing in…" : "Log in as admin"}
              </Button>
            </form>
          )}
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
            Registrar &amp; Academic Administration
          </h2>
          <p className="mt-2 max-w-md type-sm text-white/80">
            Review student ID applications, approve or reject verifications, and manage
            the verification queue.
          </p>
        </div>
      </div>
    </div>
  );
}

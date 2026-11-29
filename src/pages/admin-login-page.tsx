import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { authClient, signOut } from "@/lib/auth/client";
import { getSessionGate } from "@/lib/auth/session.functions";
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
 * Admin sign-in is the SAME backend session as student sign-in (real
 * Better Auth email/password via `authClient.signIn.email`); the page
 * differs in what it does AFTER the backend confirms the session:
 * - the session gate's `isAdmin` (an `admin_roles` row, read server-side
 *   from the database) must be true, otherwise the visitor is NOT let
 *   into `/admin`;
 * - a signed-in NON-admin is signed OUT again (`authClient.signOut()`,
 *   which deletes the session row server-side) and shown an error —
 *   a student account must never stay signed in on the admin page, and
 *   must never reach `/admin` through this flow, the student login flow,
 *   frontend state, or a direct URL (the `/admin` route guard re-checks
 *   the gate server-side on every navigation).
 *
 * Admins are provisioned, never self-registered: this page has no
 * sign-up link and no registration path. The first admin is created by
 * the owner-run bootstrap (`scripts/bootstrap-admin.mjs`, run by the
 * deploy build when `ADMIN_EMAIL`/`ADMIN_PASSWORD` are set) — see
 * `docs/BACKUP_RECOVERY.md`.
 *
 * Already signed in as an admin -> `/admin`. Already signed in as a
 * student -> a notice + a Sign out button; the form is hidden until the
 * student session is gone, so a student can never submit admin
 * credentials while signed in as themselves.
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
  const [errors, setErrors] = useState<{
    email?: string;
    password?: string;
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
        setErrors({
          form: /email.*password|not enabled|disabled/i.test(message)
            ? "Email sign-in is not available yet. Please try again later."
            : "Incorrect email or password. Please check your credentials and try again.",
        });
        return;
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
                You are signed in with a student account, which does not have admin access.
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
                center. Admin accounts are provisioned by the university — there is no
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

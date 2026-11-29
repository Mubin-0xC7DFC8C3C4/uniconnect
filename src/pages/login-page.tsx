import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { authClient } from "@/lib/auth/client";
import { getSessionGate } from "@/lib/auth/session.functions";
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
 * After sign-in the destination depends on the account's standing:
 * active -> /dashboard; admin -> /admin (an admin is never sent to a
 * student dashboard); pending / rejected / suspended -> /verification;
 * signed in but no student profile -> /register.
 */
export function LoginPage() {
  const hydrated = useAppStore((state) => state.hydrated);
  const signedIn = useAppStore((state) => state.signedIn);
  const signIn = useAppStore((state) => state.signIn);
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

  useEffect(() => {
    if (hydrated && signedIn) void navigate({ to: "/dashboard", replace: true });
  }, [hydrated, signedIn, navigate]);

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
        // No pending/unverified branch here: Better Auth never emits
        // such a sign-in error in this setup (no
        // `requireEmailVerification` is configured), so a regex on the
        // message could never fire — the pending / rejected / suspended
        // redirect happens below, via the session gate after a
        // successful sign-in, and via the `_app` route gate.
        setErrors({
          form: /email.*password|not enabled|disabled/i.test(message)
            ? "Email sign-in is not available yet. Please try again later."
            : "Incorrect email or password. Please check your credentials and try again.",
        });
        return;
      }
      // Backend confirmed the session. Check the account's standing
      // server-side before choosing the destination — a pending / rejected
      // / suspended student must never land on the dashboard.
      let destination: "/dashboard" | "/verification" | "/register" | "/admin" = "/dashboard";
      try {
        const gate = await getSessionGate();
        if (!gate.signedIn) {
          destination = "/dashboard";
        } else if (gate.isAdmin && gate.studentStatus !== "active") {
          // An admin signing in through the student login page goes to
          // the admin area, never to a student dashboard (see
          // `src/lib/auth/session-gate.ts`).
          destination = "/admin";
        } else if (gate.devMode || gate.studentStatus === "active") {
          destination = "/dashboard";
        } else if (gate.studentStatus === null) {
          destination = "/register";
        } else {
          destination = "/verification";
        }
      } catch {
        // Gate lookup failed (network): the _app route gate re-checks the
        // session before rendering anything, so fall through to /dashboard
        // and let it bounce the visitor if the session is not usable.
        destination = "/dashboard";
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

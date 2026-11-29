import { Link } from "@tanstack/react-router";
import { ArrowLeft, CheckCircle2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import {
  ApiError,
  requestPasswordReset,
  verifyAndResetPassword,
} from "@/lib/registration-api";
import { isEmail } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Field, TextInput } from "@/components/ui/field";
import { OtpInput } from "@/components/ui/otp-input";

/**
 * Forgot password in three stages, one page:
 *  1. Enter email -> request OTP (generic reply — never reveals whether the
 *     email exists).
 *  2. Enter the 6-digit OTP.
 *  3. New password + confirm -> success screen linking to /login.
 *
 * Backend contract: requestReset always returns generic 200; verifyAndReset
 * returns 200 on success, 400 OTP_INVALID_OR_EXPIRED, 403
 * OTP_ATTEMPTS_EXCEEDED, 503 EMAIL_NOT_CONFIGURED. Those codes are surfaced
 * as honest, specific copy — never as a claim that an email was sent when it
 * was not.
 */

type Stage = 1 | 2 | 3 | "done";

export function ForgotPasswordPage() {
  const [stage, setStage] = useState<Stage>(1);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  async function onRequestOtp(event: FormEvent) {
    event.preventDefault();
    const trimmedEmail = email.trim();
    const next: Record<string, string> = {};
    if (!trimmedEmail) next.email = "Enter your email address.";
    else if (!isEmail(trimmedEmail)) next.email = "Enter a valid email address.";
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    setSubmitting(true);
    try {
      await requestPasswordReset(trimmedEmail.toLowerCase());
      // Generic by design: the same screen shows whether or not the account
      // exists, so the reply leaks nothing.
      setStage(2);
    } catch (err) {
      if (err instanceof ApiError && err.status === 503) {
        setErrors({
          form: "Password reset by email is not set up yet. Please contact the university admin for help.",
        });
      } else {
        setErrors({
          form: "Could not reach the server. Check your connection and try again.",
        });
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function onResetPassword(event: FormEvent) {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (code.length !== 6) next.code = "Enter the 6-digit code from your email.";
    if (!newPassword) next.newPassword = "Enter a new password.";
    else if (newPassword.length < 8) next.newPassword = "Password must be at least 8 characters.";
    if (confirmPassword !== newPassword) next.confirmPassword = "Passwords do not match.";
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    setSubmitting(true);
    try {
      await verifyAndResetPassword({
        email: email.trim().toLowerCase(),
        code,
        newPassword,
      });
      setStage("done");
    } catch (err) {
      if (err instanceof ApiError && err.status === 400) {
        setErrors({
          code: "That code is invalid or has expired. Request a new code and try again.",
        });
      } else if (err instanceof ApiError && err.status === 403) {
        setErrors({
          code: "Too many wrong attempts. Request a new code and try again.",
        });
      } else if (err instanceof ApiError && err.status === 503) {
        setErrors({
          form: "Password reset by email is not set up yet. Please contact the university admin for help.",
        });
      } else {
        setErrors({
          form: "Could not reach the server. Check your connection and try again.",
        });
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-dvh flex-col bg-bg text-fg">
      <header className="flex items-center justify-between px-6 py-6 md:px-12 md:py-8">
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
          <span>Back to log in</span>
        </Link>
      </header>

      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-6 py-10">
        {stage === "done" ? (
          <div className="border border-line bg-surface p-6 r-md">
            <div className="flex items-start gap-3">
              <CheckCircle2 size={22} className="mt-0.5 shrink-0 text-fg" />
              <div>
                <h1 className="type-lg font-semibold text-fg">Password reset</h1>
                <p className="mt-2 type-sm leading-relaxed text-muted">
                  Your password has been changed. You can now sign in with your new password.
                </p>
              </div>
            </div>
            <Button asChild className="mt-5 w-full">
              <Link to="/login">Sign in</Link>
            </Button>
          </div>
        ) : (
          <>
            <p className="type-label text-muted">
              Step {stage} of 3 ·{" "}
              {stage === 1 ? "Your email" : stage === 2 ? "Verification code" : "New password"}
            </p>
            <h1 className="mt-2 type-2xl font-semibold text-fg">Reset your password</h1>
            <p className="mt-2 type-sm text-muted">
              {stage === 1
                ? "Enter the email address for your account and we will send you a 6-digit verification code."
                : stage === 2
                  ? `Enter the 6-digit code we sent to ${email.trim()}. It expires soon — check your inbox and spam folder.`
                  : "Choose a new password for your account."}
            </p>

            {stage === 1 ? (
              <form onSubmit={onRequestOtp} noValidate className="mt-6 flex flex-col gap-4">
                <Field label="Email" htmlFor="email" error={errors.email}>
                  <TextInput
                    id="email"
                    name="email"
                    type="email"
                    autoComplete="email"
                    placeholder="you@example.com"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    aria-invalid={Boolean(errors.email)}
                  />
                </Field>
                {errors.form ? (
                  <p role="alert" className="type-sm text-danger">
                    {errors.form}
                  </p>
                ) : null}
                <Button type="submit" className="mt-2 w-full" disabled={submitting}>
                  {submitting ? "Sending…" : "Send verification code"}
                </Button>
              </form>
            ) : (
              <form onSubmit={onResetPassword} noValidate className="mt-6 flex flex-col gap-4">
                {stage === 2 ? (
                  <Field label="Verification code" htmlFor="otp" error={errors.code}>
                    <OtpInput
                      id="otp"
                      value={code}
                      onChange={(value) => setCode(value)}
                      disabled={submitting}
                    />
                  </Field>
                ) : null}

                {stage === 3 ? (
                  <>
                    <p className="type-sm text-muted">
                      Code entered: <span className="font-mono font-medium text-fg">{code}</span>{" "}
                      <button
                        type="button"
                        className="font-medium text-fg underline-offset-4 hover:underline"
                        onClick={() => setStage(2)}
                      >
                        Change
                      </button>
                    </p>
                    <Field label="New password" htmlFor="newPassword" error={errors.newPassword}>
                      <div className="flex gap-2">
                        <TextInput
                          id="newPassword"
                          name="newPassword"
                          type={showPassword ? "text" : "password"}
                          autoComplete="new-password"
                          placeholder="At least 8 characters"
                          value={newPassword}
                          onChange={(event) => setNewPassword(event.target.value)}
                          aria-invalid={Boolean(errors.newPassword)}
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
                    <Field
                      label="Confirm new password"
                      htmlFor="confirmNewPassword"
                      error={errors.confirmPassword}
                    >
                      <TextInput
                        id="confirmNewPassword"
                        name="confirmNewPassword"
                        type={showPassword ? "text" : "password"}
                        autoComplete="new-password"
                        placeholder="Repeat your new password"
                        value={confirmPassword}
                        onChange={(event) => setConfirmPassword(event.target.value)}
                        aria-invalid={Boolean(errors.confirmPassword)}
                      />
                    </Field>
                  </>
                ) : null}

                {errors.form ? (
                  <p role="alert" className="type-sm text-danger">
                    {errors.form}
                  </p>
                ) : null}

                {stage === 2 ? (
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      className="shrink-0"
                      disabled={submitting}
                      onClick={() => {
                        if (code.length !== 6) {
                          setErrors({
                            code: "Enter the 6-digit code from your email.",
                          });
                          return;
                        }
                        setErrors({});
                        setStage(3);
                      }}
                    >
                      I have the code
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      className="flex-1"
                      disabled={submitting}
                      onClick={() => {
                        setCode("");
                        setErrors({});
                        setStage(1);
                      }}
                    >
                      Resend code
                    </Button>
                  </div>
                ) : (
                  <Button type="submit" className="mt-2 w-full" disabled={submitting}>
                    {submitting ? "Resetting…" : "Reset password"}
                  </Button>
                )}

                {stage === 2 ? (
                  <p className="text-center type-xs text-muted">
                    The code goes to the email you entered — the same message shows whether or not
                    an account uses that email.
                  </p>
                ) : null}
              </form>
            )}

            <p className="mt-4 text-center type-sm text-muted">
              Remembered your password?{" "}
              <Link to="/login" className="font-medium text-fg underline-offset-4 hover:underline">
                Log in
              </Link>
            </p>
          </>
        )}
      </main>

      <footer className="px-6 py-6 md:px-12">
        <p className="type-xs text-faint">© 2026 UniConnect · Metropolitan University</p>
      </footer>
    </div>
  );
}

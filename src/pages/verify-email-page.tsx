import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  ApiError,
  STATUS_TOKEN_STORAGE_KEY,
  resendSignupOtpBySession,
  resendSignupOtpByToken,
  verifySignupOtpBySession,
  verifySignupOtpByToken,
} from "@/lib/registration-api";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { OtpInput } from "@/components/ui/otp-input";

/**
 * Email verification — a SEPARATE page for the OTP step (2026-11-29
 * registration-flow fix).
 *
 * The OTP input lives ONLY here — never on the sign-up page and never
 * on the Verification in Progress page. A 6-digit code was sent to the
 * applicant's email when they registered (the backend issues it only
 * after the account AND both ID images exist). Entering it here marks
 * the email verified; on success the student leaves for the standalone
 * /verification-success page.
 *
 * The status token (saved to sessionStorage at registration) is the
 * credential for a signed-out applicant; a signed-in applicant uses
 * the session instead. A 401 from the session path means the visitor
 * is neither — they get a sign-in link, not a bare error.
 */
export function VerifyEmailPage() {
  const navigate = useNavigate();
  const [statusToken, setStatusToken] = useState<string | null>(null);
  const [tokenReady, setTokenReady] = useState(false);
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Seconds left on the 60 s resend cooldown (server-enforced; this is
  // display only — a resend inside the window still gets a 429).
  const [cooldownLeft, setCooldownLeft] = useState(0);

  useEffect(() => {
    try {
      setStatusToken(window.sessionStorage.getItem(STATUS_TOKEN_STORAGE_KEY));
    } catch {
      setStatusToken(null);
    }
    setTokenReady(true);
  }, []);

  useEffect(() => {
    if (cooldownLeft <= 0) return;
    const timer = window.setInterval(
      () => setCooldownLeft((left) => Math.max(0, left - 1)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [cooldownLeft]);

  function messageForFailure(err: unknown, fallback: string): string | null {
    if (err instanceof ApiError) {
      if (err.code === "OTP_INVALID_OR_EXPIRED") {
        return "That code is incorrect or has expired. Check the latest code we sent and try again.";
      }
      if (err.code === "OTP_ATTEMPTS_EXCEEDED") {
        return "Too many incorrect attempts — request a new code below.";
      }
      if (err.code === "OTP_COOLDOWN" || err.code === "RATE_LIMITED") {
        return "A code was just sent — please wait a minute before requesting another.";
      }
      if (err.code === "EMAIL_NOT_CONFIGURED" || err.code === "EMAIL_SEND_FAILED") {
        return "The verification code could not be sent right now. Please try again in a little while.";
      }
      if (err.code === "VERIFICATION_NOT_FOUND") {
        return "This application could not be found. Check your application status to continue.";
      }
      if (err.status === 401) {
        // Signed-in session path with no session — the visitor needs to
        // sign in (or come back with the status token from registration).
        return null;
      }
      return err.message;
    }
    return fallback;
  }

  async function onVerify(event: React.FormEvent) {
    event.preventDefault();
    if (code.length !== 6 || submitting) return;
    setSubmitting(true);
    setNotice(null);
    setError(null);
    try {
      if (statusToken) {
        await verifySignupOtpByToken({ token: statusToken, code });
      } else {
        await verifySignupOtpBySession(code);
      }
      setCode("");
      void navigate({ to: "/verification-success" });
    } catch (err) {
      const message = messageForFailure(err, "Could not verify that code. Please try again.");
      if (message === null) {
        setError("Sign in to verify your email, or return to your application status page.");
      } else {
        setError(message);
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function onResend() {
    if (resending || cooldownLeft > 0) return;
    setResending(true);
    setNotice(null);
    setError(null);
    try {
      const result = statusToken
        ? await resendSignupOtpByToken(statusToken)
        : await resendSignupOtpBySession();
      if (result.alreadyVerified) {
        setNotice("Your email is already verified.");
        void navigate({ to: "/verification-success" });
      } else {
        setNotice("A new code was sent to your email. It expires in 10 minutes.");
        setCooldownLeft(60);
      }
    } catch (err) {
      const message = messageForFailure(err, "Could not send a new code. Please try again.");
      if (message === null) {
        setError("Sign in to request a new code, or return to your application status page.");
      } else {
        setError(message);
      }
    } finally {
      setResending(false);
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
      </header>

      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-6 py-10">
        <div className="border border-line bg-surface p-6 r-md">
          <h1 className="type-lg font-semibold text-fg">Verify your email</h1>
          <p className="mt-2 type-sm leading-relaxed text-muted">
            We sent a 6-digit code to your email when you registered. Enter it
            below to verify your email. Your student ID card is reviewed
            separately by the university — verifying your email does not
            approve your application.
          </p>
          {notice ? (
            <p role="status" className="mt-4 type-sm text-fg">
              {notice}
            </p>
          ) : null}
          <form onSubmit={onVerify} noValidate className="mt-4 flex flex-col gap-4">
            <Field label="Verification code" htmlFor="signup-otp-code">
              <OtpInput
                id="signup-otp-code"
                value={code}
                onChange={(next) => setCode(next)}
                disabled={submitting || !tokenReady}
              />
            </Field>
            {error ? (
              <p role="alert" className="type-sm text-danger">
                {error}
              </p>
            ) : null}
            <Button type="submit" className="w-full" disabled={code.length !== 6 || submitting || !tokenReady}>
              {submitting ? "Verifying…" : "Verify email"}
            </Button>
          </form>
          <div className="mt-4 text-center">
            <button
              type="button"
              className="type-sm text-fg underline underline-offset-2 disabled:text-muted disabled:no-underline"
              disabled={resending || cooldownLeft > 0 || !tokenReady}
              onClick={() => void onResend()}
            >
              {resending
                ? "Sending…"
                : cooldownLeft > 0
                  ? `Resend code in ${cooldownLeft}s`
                  : "Resend code"}
            </button>
          </div>
          <div className="mt-5 flex flex-col gap-3 border-t border-line pt-5">
            <Button asChild variant="secondary" className="w-full">
              <Link to="/verification">Back to application status</Link>
            </Button>
            <p className="text-center type-sm text-muted">
              Already verified?{" "}
              <Link to="/login" className="font-medium text-fg underline-offset-4 hover:underline">
                Sign in
              </Link>
            </p>
          </div>
        </div>
      </main>

      <footer className="px-6 py-6 md:px-12">
        <p className="type-xs text-faint">© 2026 UniConnect · Metropolitan University</p>
      </footer>
    </div>
  );
}

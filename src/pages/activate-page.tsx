import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import {
  ACTIVATION_SESSION_STORAGE_KEY,
  ApiError,
  openActivationLink,
  resendActivationOtp,
  verifyActivationOtp,
} from "@/lib/registration-api";
import { activationLinkKind } from "@/lib/registration/activation.functions";
import {
  ACTIVATION_KIND_STORAGE_KEY,
  openFacultyActivationLink,
  resendFacultyActivationOtp,
  verifyFacultyActivationOtp,
} from "@/lib/faculty/activation-api";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { OtpInput } from "@/components/ui/otp-input";

/**
 * Activation — the OTP page for an admin-approved application
 * (registration-workflow redesign, owner brief 2026-11-29; faculty
 * flow added Phase 2 Stage B).
 *
 * RESTORED 2026-11-30 (owner brief): the student half of this page was
 * restored, superseding the 2026-11-30 12:11 owner correction that made
 * it faculty-only.
 *
 * The applicant arrives here from the activation LINK in the approval
 * email (`/activate?token=…`). Opening the link creates a 60-minute
 * activation SESSION, and issues the OTP. The OTP form uses the
 * SESSION token — kept in the browser's localStorage so a refresh,
 * tab close, or network failure does not strand the applicant (the
 * page resumes from the stored session token and never re-opens the
 * link). Student and faculty links share this page: the link is
 * routed by token SHAPE (`activationLinkKind` — a `v1.…` token is a
 * faculty link, anything else is tried as a student link first) and
 * a 404 falls through to the other flow; the flow kind is stored
 * next to the session token so verify/resend use the right endpoints.
 * The copy is generic for both flows.
 *
 * On mount:
 * - a `?token=` link token is present -> open it (it takes precedence
 *   over any stored session: the admin may have re-issued a fresh
 *   link after the stored session lapsed, and a dead stored session
 *   must not swallow the fresh link);
 * - otherwise a stored session token exists -> resume directly (show
 *   the OTP form);
 * - otherwise (no link, no stored session) -> invalid.
 * - an invalid / expired / fully-used link -> "This activation link is
 *   invalid or has expired." + "Contact the university administration."
 *   (no OTP input — the caller cannot tell whether the token ever
 *   existed).
 * - an already-activated account -> "Your account is already activated."
 *   + a link to log in.
 *
 * Verify success -> `/verification-success`. Resend with
 * `alreadyVerified` -> the same. The student cannot sign in until the
 * OTP activates the account, so there is no session credential here.
 */
export function ActivatePage({ linkToken }: { linkToken?: string }) {
  const navigate = useNavigate();
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  // Which activation flow this session belongs to: the student flow
  // (Phase 1) or the faculty flow (Phase 2 Stage B). The two flows
  // share this page and the OTP copy is generic; only the open /
  // verify / resend endpoints differ. Stored in localStorage next to
  // the session token so a refresh resumes with the right endpoints.
  const [kind, setKind] = useState<"student" | "faculty">("student");
  const [phase, setPhase] = useState<"loading" | "otp" | "invalid" | "active">(
    "loading",
  );
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Seconds left on the 60 s resend cooldown (server-enforced; this is
  // display only — a resend inside the window still gets a 429).
  const [cooldownLeft, setCooldownLeft] = useState(0);
  const openedRef = useRef(false);

  useEffect(() => {
    if (cooldownLeft <= 0) return;
    const timer = window.setInterval(
      () => setCooldownLeft((left) => Math.max(0, left - 1)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [cooldownLeft]);

  useEffect(() => {
    if (openedRef.current) return;
    openedRef.current = true;
    // A link token in the URL wins over any stored session: the admin
    // may have re-issued a fresh link after the stored session lapsed,
    // and a dead stored session must not swallow the fresh link. Only
    // when there is NO link token do we resume the stored session
    // (refresh / tab close on the OTP page).
    if (!linkToken) {
      let stored: string | null = null;
      try {
        stored = window.localStorage.getItem(ACTIVATION_SESSION_STORAGE_KEY);
      } catch {
        stored = null;
      }
      if (stored) {
        // Resume with the stored kind (default `student` for sessions
        // stored before faculty activation existed).
        try {
          if (window.localStorage.getItem(ACTIVATION_KIND_STORAGE_KEY) === "faculty") {
            setKind("faculty");
          }
        } catch {
          /* storage unavailable — student is the safe default */
        }
        setSessionToken(stored);
        setPhase("otp");
        return;
      }
      setPhase("invalid");
      return;
    }
    const token = linkToken;
    // Route the link by token SHAPE: a `v1.…` token is a faculty link
    // (a student token is 43 dot-free chars and can never look like
    // that), anything else is tried as a student link first. Only a
    // 404 falls through to the other flow — a 429, 503 or network
    // error stays "invalid" rather than burning the other bucket.
    type OpenOutcome = "opened" | "invalid-link" | "active" | "failed";
    async function tryOpen(kind: "student" | "faculty"): Promise<OpenOutcome> {
      try {
        const opened =
          kind === "faculty"
            ? await openFacultyActivationLink(token)
            : await openActivationLink(token);
        try {
          window.localStorage.setItem(
            ACTIVATION_SESSION_STORAGE_KEY,
            opened.sessionToken,
          );
          window.localStorage.setItem(ACTIVATION_KIND_STORAGE_KEY, kind);
        } catch {
          // Storage unavailable — the session token is still usable for
          // this page load; a refresh would need the link again.
        }
        setKind(kind);
        setSessionToken(opened.sessionToken);
        setPhase("otp");
        if (!opened.otpSent && !opened.resumed) {
          setNotice(
            "We could not send the code just now — use Resend below to request a new one.",
          );
        }
        return "opened";
      } catch (err) {
        if (err instanceof ApiError && err.code === "ACTIVATION_ALREADY_ACTIVE") {
          return "active";
        }
        if (err instanceof ApiError && err.code === "ACTIVATION_LINK_INVALID") {
          return "invalid-link";
        }
        return "failed";
      }
    }
    void (async () => {
      const firstKind = activationLinkKind(token);
      const secondKind = firstKind === "student" ? "faculty" : "student";
      const first = await tryOpen(firstKind);
      if (first === "opened") return;
      if (first === "active") {
        setPhase("active");
        return;
      }
      if (first === "failed") {
        setPhase("invalid");
        return;
      }
      // Not a link of the first kind (only a 404 falls through):
      // try the other flow before giving up.
      const second = await tryOpen(secondKind);
      if (second === "opened") return;
      if (second === "active") {
        setPhase("active");
        return;
      }
      setPhase("invalid");
    })();
  }, [linkToken]);

  function messageForFailure(err: unknown, fallback: string): string {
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
        return "The activation code could not be sent right now. Please try again in a little while.";
      }
      if (
        err.code === "VERIFICATION_NOT_FOUND" ||
        err.code === "ACTIVATION_SESSION_INVALID"
      ) {
        return "This activation session is invalid or has expired. Open the activation link in your approval email again.";
      }
      return err.message;
    }
    return fallback;
  }

  async function onVerify(event: React.FormEvent) {
    event.preventDefault();
    if (code.length !== 6 || submitting || !sessionToken) return;
    setSubmitting(true);
    setNotice(null);
    setError(null);
    try {
      if (kind === "faculty") {
        await verifyFacultyActivationOtp({ sessionToken, code });
      } else {
        await verifyActivationOtp({ sessionToken, code });
      }
      try {
        window.localStorage.removeItem(ACTIVATION_SESSION_STORAGE_KEY);
        window.localStorage.removeItem(ACTIVATION_KIND_STORAGE_KEY);
      } catch {
        /* storage unavailable — the session is consumed server-side */
      }
      setCode("");
      void navigate({ to: "/verification-success" });
    } catch (err) {
      setError(messageForFailure(err, "Could not verify that code. Please try again."));
    } finally {
      setSubmitting(false);
    }
  }

  async function onResend() {
    if (resending || cooldownLeft > 0 || !sessionToken) return;
    setResending(true);
    setNotice(null);
    setError(null);
    try {
      const result =
        kind === "faculty"
          ? await resendFacultyActivationOtp(sessionToken)
          : await resendActivationOtp(sessionToken);
      if (result.alreadyVerified) {
        setNotice("Your account is already activated.");
        void navigate({ to: "/verification-success" });
      } else {
        setNotice("A new code was sent to your email. It expires in 10 minutes.");
        setCooldownLeft(60);
      }
    } catch (err) {
      setError(messageForFailure(err, "Could not send a new code. Please try again."));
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
          {phase === "loading" ? (
            <>
              <h1 className="type-lg font-semibold text-fg">Activating your account…</h1>
              <p className="mt-2 type-sm leading-relaxed text-muted">
                Please wait while we check your activation link.
              </p>
            </>
          ) : phase === "invalid" ? (
            <>
              <h1 className="type-lg font-semibold text-fg">
                This activation link is invalid or has expired.
              </h1>
              <p className="mt-2 type-sm leading-relaxed text-muted">
                Contact the university administration.
              </p>
              <div className="mt-5 flex flex-col gap-3">
                <Button asChild className="w-full">
                  <Link to="/login">Back to Login</Link>
                </Button>
              </div>
            </>
          ) : phase === "active" ? (
            <>
              <h1 className="type-lg font-semibold text-fg">
                Your account is already activated.
              </h1>
              <p className="mt-2 type-sm leading-relaxed text-muted">
                You can log in to UniConnect.
              </p>
              <div className="mt-5 flex flex-col gap-3">
                <Button asChild className="w-full">
                  <Link to="/login">Return to Login</Link>
                </Button>
              </div>
            </>
          ) : (
            <>
              <h1 className="type-lg font-semibold text-fg">Activate your account</h1>
              <p className="mt-2 type-sm leading-relaxed text-muted">
                Enter the OTP sent to your registered email. It expires in 10
                minutes.
              </p>
              {notice ? (
                <p role="status" className="mt-4 type-sm text-fg">
                  {notice}
                </p>
              ) : null}
              <form onSubmit={onVerify} noValidate className="mt-4 flex flex-col gap-4">
                <Field label="Activation code" htmlFor="activation-otp-code">
                  <OtpInput
                    id="activation-otp-code"
                    value={code}
                    onChange={(next) => setCode(next)}
                    disabled={submitting}
                  />
                </Field>
                {error ? (
                  <p role="alert" className="type-sm text-danger">
                    {error}
                  </p>
                ) : null}
                <Button
                  type="submit"
                  className="w-full"
                  disabled={code.length !== 6 || submitting}
                >
                  {submitting ? "Verifying…" : "Verify"}
                </Button>
              </form>
              <div className="mt-4 text-center">
                <button
                  type="button"
                  className="type-sm text-fg underline underline-offset-2 disabled:text-muted disabled:no-underline"
                  disabled={resending || cooldownLeft > 0}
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
                  <Link to="/login">Back to Login</Link>
                </Button>
              </div>
            </>
          )}
        </div>
      </main>

      <footer className="px-6 py-6 md:px-12">
        <p className="type-xs text-faint">© 2026 UniConnect · Metropolitan University</p>
      </footer>
    </div>
  );
}

import { Link } from "@tanstack/react-router";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Registration Successful.
 *
 * A standalone page reached only after the activation OTP check
 * succeeds (see `src/pages/activate-page.tsx`): the email is verified
 * and the account is fully activated, so the student can now log in
 * and reach the Student Dashboard. The page sends them back to sign in.
 *
 * The heading is "Registration Successful" by owner decision
 * (2026-12-11): only at this point — after the correct activation
 * OTP — is the registration complete. The post-submit page says
 * "Registration Pending" instead (see
 * `registration-submitted-page.tsx`).
 *
 * RESTORED 2026-11-30 (owner brief): the student activation copy above
 * was restored, superseding the 2026-11-30 12:11 owner correction that
 * made this page faculty-only.
 */
export function VerificationSuccessPage() {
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
          <div className="flex items-start gap-3">
            <span className="mt-0.5 shrink-0">
              <CheckCircle2 size={22} className="text-fg" />
            </span>
            <div>
              <h1 className="type-lg font-semibold text-fg">Registration Successful</h1>
              <p className="mt-2 type-sm leading-relaxed text-muted">
                Your registration is complete and your account is now activated. You can log in to UniConnect.
              </p>
            </div>
          </div>
          <div className="mt-5 flex flex-col gap-3">
            <Button asChild className="w-full">
              <Link to="/login">Return to Login</Link>
            </Button>
          </div>
        </div>
      </main>
    </div>
  );
}

import { Link } from "@tanstack/react-router";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Sign Up Successful.
 *
 * A standalone page reached only after the OTP check succeeds (see
 * `src/pages/verify-email-page.tsx`): it confirms the sign-up is
 * complete and sends the student back to sign in. Email verification
 * and admin approval are separate stages — a verified email does not
 * mean the application is approved; the student still waits for the
 * university to review their student ID card, and the verification
 * page explains that state when they sign in.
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
              <h1 className="type-lg font-semibold text-fg">Sign Up Successful</h1>
              <p className="mt-2 type-sm leading-relaxed text-muted">
                Your email is verified and your sign-up is complete. Your
                application is still waiting for the university to review
                your student ID card — you will be able to sign in once it
                is approved.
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

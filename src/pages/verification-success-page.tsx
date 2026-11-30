import { Link } from "@tanstack/react-router";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Verification Successful!
 *
 * A standalone page reached only after the FACULTY activation OTP
 * check succeeds (see `src/pages/activate-page.tsx`, faculty-only
 * since the 2026-11-30 owner correction removed student activation):
 * the email is verified and the account is fully activated, so the
 * faculty member can now log in. The page sends them back to sign in.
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
              <h1 className="type-lg font-semibold text-fg">Verification Successful!</h1>
              <p className="mt-2 type-sm leading-relaxed text-muted">
                Your account is now activated. You can log in to UniConnect.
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

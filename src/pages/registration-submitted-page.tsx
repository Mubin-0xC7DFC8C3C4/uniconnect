import { Link } from "@tanstack/react-router";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Registration Pending.
 *
 * A static confirmation page reached only after a successful
 * registration submit (see `src/pages/register-page.tsx`). The
 * application is `pending_review` and awaits manual admin review —
 * there is no OTP at registration and nothing more for the student to
 * do here. They will receive an email once the application has been
 * reviewed (an activation link, if approved).
 *
 * The heading is "Registration Pending" by owner decision
 * (2026-12-11): at this stage the registration is NOT successful
 * yet — "Registration Successful" is shown only after the
 * post-approval activation OTP (see `verification-success-page.tsx`).
 *
 * RESTORED 2026-11-30 (owner brief): the activation-link copy above was
 * restored, superseding the 2026-11-30 12:11 owner correction that
 * replaced it with direct-login copy.
 */
export function RegistrationSubmittedPage() {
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
              <h1 className="type-lg font-semibold text-fg">
                Registration Pending
              </h1>
              <p className="mt-2 type-sm leading-relaxed text-muted">
                Your registration is pending review. The Admin will
                review your application and you will receive an email
                once it has been reviewed.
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

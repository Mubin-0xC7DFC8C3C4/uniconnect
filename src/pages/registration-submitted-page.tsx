import { Link } from "@tanstack/react-router";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Registration Submitted Successfully.
 *
 * A static confirmation page reached only after a successful
 * registration submit (see `src/pages/register-page.tsx`). The
 * application is `pending_review` and awaits manual admin review —
 * there is no OTP at registration and nothing more for the student to
 * do here. They will receive an email once the application has been
 * reviewed; if approved, they log in directly with the email and
 * password they registered with — no activation link, no code.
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
                Registration Submitted Successfully
              </h1>
              <p className="mt-2 type-sm leading-relaxed text-muted">
                Your registration has been submitted and is awaiting Admin
                approval. You will receive an email once your application
                has been reviewed. If it is approved, you can log in
                directly with the email and password you registered with.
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

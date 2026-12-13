import { createFileRoute } from "@tanstack/react-router";
import { FacultyRegisterPage } from "@/pages/faculty/faculty-register-page";
import { FacultyShell } from "@/components/faculty/faculty-shell";

// Public: faculty registration creates the account (the applicant
// cannot sign in until an admin approves and the activation OTP
// verifies their email), so no session guard here — like `/register`.
export const Route = createFileRoute("/faculty/register")({
  head: () => ({ meta: [{ title: "Faculty sign-up · UniConnect" }] }),
  component: FacultyRegisterRoutePage,
});

function FacultyRegisterRoutePage() {
  return (
    <FacultyShell nav={false}>
      <FacultyRegisterPage />
    </FacultyShell>
  );
}

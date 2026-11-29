import { createFileRoute } from "@tanstack/react-router";
import { VerificationSuccessPage } from "@/pages/verification-success-page";

export const Route = createFileRoute("/verification-success")({
  head: () => ({ meta: [{ title: "Email Verification Successful · UniConnect" }] }),
  component: VerificationSuccessRoute,
});

function VerificationSuccessRoute() {
  return <VerificationSuccessPage />;
}

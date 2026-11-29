import { createFileRoute } from "@tanstack/react-router";
import { VerifyEmailPage } from "@/pages/verify-email-page";

export const Route = createFileRoute("/verify-email")({
  head: () => ({ meta: [{ title: "Verify your email · UniConnect" }] }),
  component: VerifyEmailRoute,
});

function VerifyEmailRoute() {
  return <VerifyEmailPage />;
}

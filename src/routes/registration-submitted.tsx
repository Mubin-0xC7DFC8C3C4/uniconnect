import { createFileRoute } from "@tanstack/react-router";
import { RegistrationSubmittedPage } from "@/pages/registration-submitted-page";

export const Route = createFileRoute("/registration-submitted")({
  head: () => ({ meta: [{ title: "Registration Submitted · UniConnect" }] }),
  component: RegistrationSubmittedRoute,
});

function RegistrationSubmittedRoute() {
  return <RegistrationSubmittedPage />;
}

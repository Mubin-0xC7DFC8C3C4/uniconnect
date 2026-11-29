import { createFileRoute } from "@tanstack/react-router";
import { RegisterPage } from "@/pages/register-page";

export const Route = createFileRoute("/register")({
  head: () => ({ meta: [{ title: "Create account · UniConnect" }] }),
  component: RegisterRoute,
});

function RegisterRoute() {
  return <RegisterPage />;
}

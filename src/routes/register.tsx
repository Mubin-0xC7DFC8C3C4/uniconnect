import { createFileRoute } from "@tanstack/react-router";
import { RegisterPage } from "@/pages/register-page";

// `reregister=1` opens the OTP-first re-registration step (0021, H1):
// a rejected applicant verifies their email with a code before the
// full form is shown. The rejection email links here.
type RegisterSearch = { reregister?: string };

export const Route = createFileRoute("/register")({
  validateSearch: (search: Record<string, unknown>): RegisterSearch => ({
    reregister: typeof search.reregister === "string" ? search.reregister : undefined,
  }),
  head: () => ({ meta: [{ title: "Create account · UniConnect" }] }),
  component: RegisterRoute,
});

function RegisterRoute() {
  const { reregister } = Route.useSearch();
  return <RegisterPage reregister={reregister === "1"} />;
}

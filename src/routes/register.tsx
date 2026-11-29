import { createFileRoute } from "@tanstack/react-router";
import { RegisterPage } from "@/pages/register-page";

// `resubmit` carries the previous (rejected) verification request id, linked
// from the /verification rejected state (Stream C). When present the page
// runs in resubmit mode: corrected identity + new ID images only, no step 2.
type RegisterSearch = { resubmit?: string };

export const Route = createFileRoute("/register")({
  validateSearch: (search: Record<string, unknown>): RegisterSearch => ({
    resubmit: typeof search.resubmit === "string" ? search.resubmit : undefined,
  }),
  head: () => ({ meta: [{ title: "Create account · UniConnect" }] }),
  component: RegisterRoute,
});

function RegisterRoute() {
  const { resubmit } = Route.useSearch();
  return <RegisterPage resubmitApplicationId={resubmit} />;
}

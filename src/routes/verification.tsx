import { createFileRoute } from "@tanstack/react-router";
import { VerificationPage } from "@/pages/verification-page";

type VerificationSearch = { applicationId?: string };

export const Route = createFileRoute("/verification")({
  validateSearch: (search: Record<string, unknown>): VerificationSearch => ({
    applicationId:
      typeof search.applicationId === "string" ? search.applicationId : undefined,
  }),
  head: () => ({ meta: [{ title: "Verification status · UniConnect" }] }),
  component: VerificationRoute,
});

function VerificationRoute() {
  const { applicationId } = Route.useSearch();
  return <VerificationPage applicationId={applicationId} />;
}

import { createFileRoute } from "@tanstack/react-router";
import { ActivatePage } from "@/pages/activate-page";

// `token` is the FACULTY activation LINK token from the approval email
// (`/activate?token=…`). It is consumed on first open; the OTP page
// then uses the session token stored in localStorage. This page is
// faculty-only since the 2026-11-30 owner correction removed the
// student activation workflow — an approved student logs in directly.
type ActivateSearch = { token?: string };

export const Route = createFileRoute("/activate")({
  validateSearch: (search: Record<string, unknown>): ActivateSearch => ({
    token: typeof search.token === "string" ? search.token : undefined,
  }),
  head: () => ({ meta: [{ title: "Activate your account · UniConnect" }] }),
  component: ActivateRoute,
});

function ActivateRoute() {
  const { token } = Route.useSearch();
  return <ActivatePage linkToken={token} />;
}

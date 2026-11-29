import { createFileRoute } from "@tanstack/react-router";
import { AdminLoginPage } from "@/pages/admin-login-page";

export const Route = createFileRoute("/admin/login")({
  head: () => ({ meta: [{ title: "Admin sign-in · UniConnect" }] }),
  component: AdminLoginPage,
});

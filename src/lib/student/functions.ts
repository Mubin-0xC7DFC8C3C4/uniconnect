/**
 * Client-safe `createServerFn` wrappers for the student's own profile
 * and dashboard. Handlers dynamically import the server-only
 * implementations. Both require a session (`authMiddleware`); the
 * dashboard additionally requires an `active` student profile
 * (checked inside the impl via `requireActiveStudent`).
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type { MyDashboard } from "./dashboard.server";
import type { MyProfile } from "./profile.server";

export type { MyDashboard } from "./dashboard.server";
export type { MyProfile } from "./profile.server";

export const getMyProfile = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<MyProfile> => {
    const { getMyProfileImpl } = await import("./profile.server");
    return getMyProfileImpl(context.userId);
  });

export const getMyDashboard = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<MyDashboard> => {
    const { getMyDashboardImpl } = await import("./dashboard.server");
    return getMyDashboardImpl(context.userId);
  });

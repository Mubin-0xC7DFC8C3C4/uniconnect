/**
 * Client-safe `createServerFn` wrappers for the server-side
 * notifications inbox (Notification Gap Fix, migration 0018).
 * Handlers dynamically import the server-only implementations.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type { NotificationRow } from "./notifications.server";

export type { NotificationRow } from "./notifications.server";

function asRecord(data: unknown): Record<string, unknown> {
  return (data ?? {}) as Record<string, unknown>;
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

async function notificationsDb(): Promise<{
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
}> {
  const { getSql } = await import("./db");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

export const listMyNotifications = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<{ notifications: NotificationRow[]; unreadCount: number }> => {
    const { listNotifications } = await import("./notifications.server");
    return listNotifications(await notificationsDb(), context.userId);
  });

export const markNotificationRead = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const id = asString(asRecord(data).id).trim();
    if (!id) throw new Error("INVALID_INPUT: a notification id is required.");
    return { id };
  })
  .handler(async ({ data, context }) => {
    const { markNotificationRead: markRead } = await import("./notifications.server");
    return markRead(await notificationsDb(), context.userId, data.id);
  });

export const markAllNotificationsRead = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { markAllNotificationsRead: markAll } = await import("./notifications.server");
    return markAll(await notificationsDb(), context.userId);
  });

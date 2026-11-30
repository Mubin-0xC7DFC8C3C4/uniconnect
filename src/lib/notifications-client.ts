/** Thin typed client for the notifications inbox endpoints. */
import {
  listMyNotifications as listMyNotificationsFn,
  markAllNotificationsRead as markAllNotificationsReadFn,
  markNotificationRead as markNotificationReadFn,
  type NotificationRow,
} from "@/lib/notifications.functions";

export type { NotificationRow };

export function fetchMyNotifications(): Promise<{
  notifications: NotificationRow[];
  unreadCount: number;
}> {
  return listMyNotificationsFn();
}

export function markMyNotificationRead(
  id: string,
): Promise<{ updated: boolean }> {
  return markNotificationReadFn({ data: { id } });
}

export function markAllMyNotificationsRead(): Promise<{ updated: number }> {
  return markAllNotificationsReadFn();
}

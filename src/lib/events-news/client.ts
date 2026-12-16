/** Thin typed client for Events & news endpoints. */
import {
  createEventsNews as createEventsNewsFn,
  deleteEventsNews as deleteEventsNewsFn,
  getPublishedEventsNews as getPublishedEventsNewsFn,
  listAdminEventsNews as listAdminEventsNewsFn,
  listPublishedEventsNews as listPublishedEventsNewsFn,
  setEventsNewsStatus as setEventsNewsStatusFn,
  updateEventsNews as updateEventsNewsFn,
  type AdminEventNewsRow,
  type EventNewsInput,
  type EventNewsKind,
  type EventNewsStatus,
  type PublicEventNews,
  type PublishedFeedKind,
} from "@/lib/events-news/functions";

export type { AdminEventNewsRow, EventNewsInput, EventNewsKind, EventNewsStatus, PublicEventNews, PublishedFeedKind };

export function fetchPublishedEventsNews(
  kind: PublishedFeedKind,
  limit = 50,
): Promise<{ items: PublicEventNews[] }> {
  return listPublishedEventsNewsFn({ data: { kind, limit } });
}

export function fetchPublishedEventsNewsItem(id: string): Promise<PublicEventNews> {
  return getPublishedEventsNewsFn({ data: { id } });
}

export function fetchAdminEventsNews(
  kind: EventNewsKind | null = null,
): Promise<{ items: AdminEventNewsRow[] }> {
  return listAdminEventsNewsFn({ data: { kind } });
}

export function createAdminEventsNews(input: EventNewsInput): Promise<{ item: AdminEventNewsRow }> {
  return createEventsNewsFn({ data: input });
}

export function updateAdminEventsNews(
  id: string,
  input: EventNewsInput,
): Promise<{ item: AdminEventNewsRow }> {
  return updateEventsNewsFn({ data: { id, ...input } });
}

export function setAdminEventsNewsStatus(
  id: string,
  status: EventNewsStatus,
): Promise<{ item: AdminEventNewsRow }> {
  return setEventsNewsStatusFn({ data: { id, status } });
}

export function deleteAdminEventsNews(id: string): Promise<{ deleted: boolean }> {
  return deleteEventsNewsFn({ data: { id } });
}

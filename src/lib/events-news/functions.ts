/**
 * Client-safe `createServerFn` wrappers for Events & news.
 * Handlers dynamically import the server-only implementations.
 * Public reads carry no auth middleware (the landing page is public);
 * Admin reads/mutations require a session (`authMiddleware`) AND an
 * `admin_roles` row (checked inside each impl via `requireAdmin`).
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type {
  AdminEventNewsRow,
  EventNewsInput,
  EventNewsKind,
  EventNewsStatus,
  PublicEventNews,
  PublishedFeedKind,
} from "./server";

export type {
  AdminEventNewsRow,
  EventNewsInput,
  EventNewsKind,
  EventNewsStatus,
  PublicEventNews,
  PublishedFeedKind,
} from "./server";

function asRecord(data: unknown): Record<string, unknown> {
  return (data ?? {}) as Record<string, unknown>;
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asNullableString(v: unknown): string | null {
  if (v == null) return null;
  return typeof v === "string" ? v : String(v);
}

function checkKind(v: unknown): EventNewsKind {
  if (v === "event" || v === "notice") return v;
  throw new Error("INVALID_INPUT: kind must be 'event' or 'notice'.");
}

/** Public feed kinds include 'routine' (routine publications); admin input does not. */
function checkFeedKind(v: unknown): PublishedFeedKind {
  if (v === "event" || v === "notice" || v === "routine") return v;
  throw new Error("INVALID_INPUT: kind must be 'event', 'notice' or 'routine'.");
}

function checkStatus(v: unknown): EventNewsStatus {
  if (v === "draft" || v === "published" || v === "archived") return v;
  throw new Error("INVALID_INPUT: status must be 'draft', 'published' or 'archived'.");
}

function checkInput(data: unknown): EventNewsInput {
  const d = asRecord(data);
  return {
    kind: checkKind(d.kind),
    title: asString(d.title),
    body: asString(d.body),
    category: asNullableString(d.category),
    venue: asNullableString(d.venue),
    startsAt: asNullableString(d.startsAt),
    endsAt: asNullableString(d.endsAt),
  };
}

function asId(v: unknown, what: string): string {
  const id = asString(v).trim();
  if (!id) throw new Error(`INVALID_INPUT: ${what} is required.`);
  return id;
}

async function eventsDb(): Promise<{
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
}> {
  const { getSql } = await import("../db");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

export const listPublishedEventsNews = createServerFn({ method: "GET" })
  .validator((data: unknown) => {
    const d = asRecord(data);
    const kind = checkFeedKind(d.kind);
    const rawLimit = typeof d.limit === "number" ? d.limit : 50;
    const limit = Math.max(1, Math.min(Math.floor(rawLimit), 100));
    return { kind, limit };
  })
  .handler(async ({ data }): Promise<{ items: PublicEventNews[] }> => {
    const { listPublishedImpl } = await import("./server");
    return listPublishedImpl(data.kind, { db: await eventsDb() }, data.limit);
  });

export const getPublishedEventsNews = createServerFn({ method: "GET" })
  .validator((data: unknown) => ({ id: asId(asRecord(data).id, "id") }))
  .handler(async ({ data }): Promise<PublicEventNews> => {
    const { getPublishedImpl } = await import("./server");
    return getPublishedImpl(data.id, { db: await eventsDb() });
  });

export const listAdminEventsNews = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    const kind = d.kind == null ? null : checkKind(d.kind);
    return { kind };
  })
  .handler(async ({ data, context }): Promise<{ items: AdminEventNewsRow[] }> => {
    const { listAdminImpl } = await import("./server");
    return listAdminImpl(context.userId, { db: await eventsDb() }, data.kind);
  });

export const createEventsNews = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => checkInput(data))
  .handler(async ({ data, context }): Promise<{ item: AdminEventNewsRow }> => {
    const { createImpl } = await import("./server");
    return createImpl(context.userId, data, { db: await eventsDb() });
  });

export const updateEventsNews = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return { id: asId(d.id, "id"), input: checkInput(d) };
  })
  .handler(async ({ data, context }): Promise<{ item: AdminEventNewsRow }> => {
    const { updateImpl } = await import("./server");
    return updateImpl(context.userId, data.id, data.input, { db: await eventsDb() });
  });

export const setEventsNewsStatus = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return { id: asId(d.id, "id"), status: checkStatus(d.status) };
  })
  .handler(async ({ data, context }): Promise<{ item: AdminEventNewsRow }> => {
    const { setStatusImpl } = await import("./server");
    return setStatusImpl(context.userId, data.id, data.status, { db: await eventsDb() });
  });

export const deleteEventsNews = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => ({ id: asId(asRecord(data).id, "id") }))
  .handler(async ({ data, context }): Promise<{ deleted: boolean }> => {
    const { deleteImpl } = await import("./server");
    return deleteImpl(context.userId, data.id, { db: await eventsDb() });
  });

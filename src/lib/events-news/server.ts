/**
 * Events & news — server implementation (migration 0033).
 *
 * Admin-published campus events and notices. One table (`events_news`)
 * with a `kind` discriminator is the single source of truth for the
 * public landing page and the student Events / Notices pages (and the
 * dashboard sections that link to them). There was no events/news
 * system before this module: those pages rendered hardcoded demo
 * records from `src/data/demo.ts`.
 *
 * Publication is enforced server-side: every public/student read
 * filters `status = 'published'`. Draft, archived and unpublished
 * records are visible only through the Admin list, which requires an
 * `admin_roles` row (`requireAdmin`). The public shape exposes no
 * `created_by` and no internal ids beyond the record id itself.
 *
 * `body` is plain text and is rendered as text by React (never as
 * HTML), so no HTML sanitisation is needed. Admin mutations write an
 * `audit_logs` row after the mutation, following the established
 * routine-admin pattern (best-effort: an audit failure is logged and
 * never rolls back the mutation).
 */
import type { DbPort } from "../registration/register.server.ts";
import { requireAdmin } from "../admin/control-center.server.ts";
import {
  notifyEventsNewsPublished,
  runNotificationBestEffort,
  type DispatchResult,
  type EventsNewsPublishedInput,
  type NotifyDb,
} from "../notifications.server.ts";

export type { DbPort };

async function resolveDb(deps: { db?: DbPort }): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

export type EventNewsKind = "event" | "notice";
export type EventNewsStatus = "draft" | "published" | "archived";

/** Public-safe shape: what the landing page and student portal see. */
export interface PublicEventNews {
  id: string;
  kind: EventNewsKind;
  title: string;
  body: string;
  category: string | null;
  venue: string | null;
  startsAt: string | null;
  endsAt: string | null;
  publishedAt: string | null;
}

/** Admin shape: everything, including status and audit fields. */
export interface AdminEventNewsRow extends PublicEventNews {
  status: EventNewsStatus;
  createdBy: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface EventNewsInput {
  kind: EventNewsKind;
  title: string;
  body?: string;
  category?: string | null;
  venue?: string | null;
  startsAt?: string | null;
  endsAt?: string | null;
}

export const EVENT_NEWS_ACTIONS = {
  created: "EVENT_NEWS_CREATED",
  updated: "EVENT_NEWS_UPDATED",
  published: "EVENT_NEWS_PUBLISHED",
  unpublished: "EVENT_NEWS_UNPUBLISHED",
  archived: "EVENT_NEWS_ARCHIVED",
  deleted: "EVENT_NEWS_DELETED",
} as const;

const MAX_TITLE = 200;
const MAX_BODY = 20000;
const MAX_CATEGORY = 80;
const MAX_VENUE = 200;
const MAX_LIST = 100;

function asStr(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  return String(value);
}

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return String(value);
}

function fail(message: string): never {
  throw new Error(message);
}

function checkKind(kind: unknown): EventNewsKind {
  if (kind === "event" || kind === "notice") return kind;
  fail("INVALID_INPUT: kind must be 'event' or 'notice'.");
}

function checkStatus(status: unknown): EventNewsStatus {
  if (status === "draft" || status === "published" || status === "archived") return status;
  fail("INVALID_INPUT: status must be 'draft', 'published' or 'archived'.");
}

/** Parse an optional ISO date-time; empty string counts as absent. */
function checkDate(value: unknown, what: string): string | null {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) fail(`INVALID_INPUT: ${what} is not a valid date.`);
  return parsed.toISOString();
}

function checkInput(input: EventNewsInput): {
  kind: EventNewsKind;
  title: string;
  body: string;
  category: string | null;
  venue: string | null;
  startsAt: string | null;
  endsAt: string | null;
} {
  const kind = checkKind(input.kind);
  const title = String(input.title ?? "").trim();
  if (!title) fail("INVALID_INPUT: title is required.");
  if (title.length > MAX_TITLE) fail(`INVALID_INPUT: title must be at most ${MAX_TITLE} characters.`);
  const body = String(input.body ?? "");
  if (body.length > MAX_BODY) fail(`INVALID_INPUT: body must be at most ${MAX_BODY} characters.`);
  const categoryRaw = input.category == null ? null : String(input.category).trim();
  const category = categoryRaw === "" ? null : categoryRaw;
  if (category !== null && category.length > MAX_CATEGORY) {
    fail(`INVALID_INPUT: category must be at most ${MAX_CATEGORY} characters.`);
  }
  const venueRaw = input.venue == null ? null : String(input.venue).trim();
  const venue = venueRaw === "" ? null : venueRaw;
  if (venue !== null && venue.length > MAX_VENUE) {
    fail(`INVALID_INPUT: venue must be at most ${MAX_VENUE} characters.`);
  }
  const startsAt = checkDate(input.startsAt, "startsAt");
  const endsAt = checkDate(input.endsAt, "endsAt");
  if (startsAt && endsAt && new Date(endsAt) < new Date(startsAt)) {
    fail("INVALID_INPUT: endsAt must not be before startsAt.");
  }
  return { kind, title, body, category, venue, startsAt, endsAt };
}

const PUBLIC_COLUMNS =
  `id, kind, title, body, category, venue, starts_at, ends_at, published_at`;

function toPublic(row: Record<string, unknown>): PublicEventNews {
  return {
    id: String(row.id),
    kind: checkKind(row.kind),
    title: asStr(row.title) ?? "",
    body: asStr(row.body) ?? "",
    category: asStr(row.category),
    venue: asStr(row.venue),
    startsAt: toIso(row.starts_at),
    endsAt: toIso(row.ends_at),
    publishedAt: toIso(row.published_at),
  };
}

function toAdmin(row: Record<string, unknown>): AdminEventNewsRow {
  return {
    ...toPublic(row),
    status: checkStatus(row.status),
    createdBy: asStr(row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function writeAudit(
  db: DbPort,
  adminUserId: string,
  action: string,
  targetId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  try {
    await db.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, $2, null, 'events_news', $3, $4::jsonb, now())`,
      [adminUserId, action, targetId, JSON.stringify(metadata)],
    );
  } catch (err) {
    // Audit is best-effort (routine-admin pattern): a failed audit
    // write is logged and never rolls back the mutation.
    console.error("[events-news] audit write failed:", err);
  }
}

/**
 * Public/student read: published items of one kind, newest first.
 * Events order by start date (upcoming first is the caller's job —
 * this returns newest-first by start, with undated items last);
 * notices order by publish date. Drafts and archived records are
 * never returned here.
 */
export async function listPublishedImpl(
  kind: EventNewsKind,
  deps: { db?: DbPort } = {},
  limit = MAX_LIST,
): Promise<{ items: PublicEventNews[] }> {
  const db = await resolveDb(deps);
  const checkedKind = checkKind(kind);
  const safeLimit = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : MAX_LIST, MAX_LIST));
  const orderBy =
    checkedKind === "event"
      ? `starts_at desc nulls last, published_at desc`
      : `published_at desc`;
  const rows = await db.query(
    `select ${PUBLIC_COLUMNS} from events_news
     where kind = $1 and status = 'published'
     order by ${orderBy} limit $2`,
    [checkedKind, safeLimit],
  );
  return { items: rows.map(toPublic) };
}

/** Public/student single-record read: published only, else NOT_FOUND. */
export async function getPublishedImpl(
  id: string,
  deps: { db?: DbPort } = {},
): Promise<PublicEventNews> {
  const db = await resolveDb(deps);
  if (!id.trim()) fail("INVALID_INPUT: id is required.");
  const rows = await db.query(
    `select ${PUBLIC_COLUMNS} from events_news
     where id = $1 and status = 'published' limit 1`,
    [id.trim()],
  );
  const row = rows[0];
  if (!row) fail("NOT_FOUND: no published event or notice with that id.");
  return toPublic(row);
}

/** Admin list: every status, newest first. Requires an admin role. */
export async function listAdminImpl(
  adminUserId: string,
  deps: { db?: DbPort } = {},
  kind?: EventNewsKind | null,
): Promise<{ items: AdminEventNewsRow[] }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const checkedKind = kind == null ? null : checkKind(kind);
  const rows = checkedKind
    ? await db.query(
        `select ${PUBLIC_COLUMNS}, status, created_by, created_at, updated_at
         from events_news where kind = $1 order by created_at desc limit $2`,
        [checkedKind, MAX_LIST],
      )
    : await db.query(
        `select ${PUBLIC_COLUMNS}, status, created_by, created_at, updated_at
         from events_news order by created_at desc limit $1`,
        [MAX_LIST],
      );
  return { items: rows.map(toAdmin) };
}

/** Admin create: always starts as a draft; publishing is explicit. */
export async function createImpl(
  adminUserId: string,
  input: EventNewsInput,
  deps: { db?: DbPort } = {},
): Promise<{ item: AdminEventNewsRow }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const checked = checkInput(input);
  const rows = await db.query(
    `insert into events_news (kind, title, body, category, venue, starts_at, ends_at, status, created_by)
     values ($1, $2, $3, $4, $5, $6, $7, 'draft', $8)
     returning ${PUBLIC_COLUMNS}, status, created_by, created_at, updated_at`,
    [
      checked.kind,
      checked.title,
      checked.body,
      checked.category,
      checked.venue,
      checked.startsAt,
      checked.endsAt,
      adminUserId,
    ],
  );
  const item = toAdmin(rows[0]);
  await writeAudit(db, adminUserId, EVENT_NEWS_ACTIONS.created, item.id, {
    kind: item.kind,
    title: item.title,
  });
  return { item };
}

/** Admin update: title/body/category/venue/dates. Status is unchanged. */
export async function updateImpl(
  adminUserId: string,
  id: string,
  input: EventNewsInput,
  deps: { db?: DbPort } = {},
): Promise<{ item: AdminEventNewsRow }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  if (!id.trim()) fail("INVALID_INPUT: id is required.");
  const checked = checkInput(input);
  const rows = await db.query(
    `update events_news
     set kind = $2, title = $3, body = $4, category = $5, venue = $6,
         starts_at = $7, ends_at = $8, updated_at = now()
     where id = $1
     returning ${PUBLIC_COLUMNS}, status, created_by, created_at, updated_at`,
    [
      id.trim(),
      checked.kind,
      checked.title,
      checked.body,
      checked.category,
      checked.venue,
      checked.startsAt,
      checked.endsAt,
    ],
  );
  const row = rows[0];
  if (!row) fail("NOT_FOUND: no event or notice with that id.");
  const item = toAdmin(row);
  await writeAudit(db, adminUserId, EVENT_NEWS_ACTIONS.updated, item.id, {
    kind: item.kind,
    title: item.title,
    status: item.status,
  });
  return { item };
}

const TRANSITIONS: Record<EventNewsStatus, EventNewsStatus[]> = {
  draft: ["published", "archived"],
  published: ["draft", "archived"],
  archived: ["draft", "published"],
};

/**
 * Admin publish / unpublish / archive. Publishing stamps
 * `published_at`; unpublishing keeps the stamp (it records when the
 * item was last published). The transition table above is the whole
 * state machine — any other move is refused.
 *
 * Publishing notifies every ACTIVE student (in-app + email), via the
 * same `runNotificationBestEffort` pattern as routine/result publish:
 * the notification runs AFTER the status update + audit have
 * committed, and a dispatcher failure is audited as
 * `notification.failed` and swallowed — it can never roll back or
 * report this publish as failed. Draft-create, update, archive,
 * unpublish and delete notify nobody.
 */
export async function setStatusImpl(
  adminUserId: string,
  id: string,
  status: EventNewsStatus,
  deps: {
    db?: DbPort;
    notifyPublished?: (
      db: NotifyDb,
      input: EventsNewsPublishedInput,
    ) => Promise<DispatchResult>;
  } = {},
): Promise<{ item: AdminEventNewsRow }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  if (!id.trim()) fail("INVALID_INPUT: id is required.");
  const next = checkStatus(status);
  const currentRows = await db.query(`select status from events_news where id = $1 limit 1`, [id.trim()]);
  const current = currentRows[0];
  if (!current) fail("NOT_FOUND: no event or notice with that id.");
  const from = checkStatus(current.status);
  if (from === next) fail(`INVALID_INPUT: item is already ${next}.`);
  if (!TRANSITIONS[from].includes(next)) {
    fail(`INVALID_INPUT: cannot move an item from ${from} to ${next}.`);
  }
  const rows = await db.query(
    next === "published"
      ? `update events_news set status = $2, published_at = now(), updated_at = now()
         where id = $1
         returning ${PUBLIC_COLUMNS}, status, created_by, created_at, updated_at`
      : `update events_news set status = $2, updated_at = now()
         where id = $1
         returning ${PUBLIC_COLUMNS}, status, created_by, created_at, updated_at`,
    [id.trim(), next],
  );
  const item = toAdmin(rows[0]);
  const action =
    next === "published"
      ? EVENT_NEWS_ACTIONS.published
      : next === "archived"
        ? EVENT_NEWS_ACTIONS.archived
        : EVENT_NEWS_ACTIONS.unpublished;
  await writeAudit(db, adminUserId, action, item.id, {
    kind: item.kind,
    title: item.title,
    from,
    to: next,
  });
  // Notification AFTER the publish committed (status + audit above).
  // Best effort only: a dispatcher failure is audited as
  // `notification.failed` and swallowed — it can never roll back or
  // report this publish as failed. Only a publish notifies; draft,
  // archive and unpublish are silent.
  if (next === "published") {
    const notify = deps.notifyPublished ?? notifyEventsNewsPublished;
    await runNotificationBestEffort(
      db,
      () =>
        notify(db, {
          itemId: item.id,
          kind: item.kind,
          title: item.title,
          body: item.body,
          category: item.category,
          publishedAt: item.publishedAt,
        }),
      {
        actorUserId: adminUserId,
        targetType: "events_news",
        targetId: item.id,
        detail: `events_news_published ${item.kind}`,
      },
    );
  }
  return { item };
}

/** Admin delete: hard delete, audit-logged (the audit row preserves the fact). */
export async function deleteImpl(
  adminUserId: string,
  id: string,
  deps: { db?: DbPort } = {},
): Promise<{ deleted: boolean }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  if (!id.trim()) fail("INVALID_INPUT: id is required.");
  const rows = await db.query(
    `delete from events_news where id = $1 returning kind, title`,
    [id.trim()],
  );
  const row = rows[0];
  if (!row) fail("NOT_FOUND: no event or notice with that id.");
  await writeAudit(db, adminUserId, EVENT_NEWS_ACTIONS.deleted, id.trim(), {
    kind: asStr(row.kind),
    title: asStr(row.title),
  });
  return { deleted: true };
}

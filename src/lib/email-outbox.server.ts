/**
 * Durable email outbox (server-only).
 *
 * The outbox table (`migrations/0003_email_outbox.sql`) is the ONLY place a
 * "send this email" intent lives. The admin decision transaction INSERTs
 * the row (see `src/lib/admin/review.server.ts` — one statement, so the
 * decision and the enqueue commit or roll back together); the worker in
 * `./email-worker.server.ts` drains it. Delivery is NEVER claimed from an
 * audit row, a log line, or a successful enqueue — a row becomes `sent`
 * only when the email provider returns success with a provider message id.
 *
 * SECRETS — template_data must NEVER hold a one-time code, password, reset
 * token, or any other secret. `enqueueOutboxEmail` rejects secret-looking
 * keys, and the rendered body is built at SEND time from the template +
 * data, so no code/token is ever persisted. OTP mail keeps using the
 * hashed `otp_codes` table and the direct adapter send (see
 * `src/lib/otp.server.ts` / `src/lib/auth/password-reset.server.ts`);
 * the `password_reset` / `signup` purposes exist in the schema for future
 * wiring, but the worker refuses to render them until a code-delivery path
 * that never persists the code exists.
 *
 * DB PORT — like `src/lib/verification/verify-id.server.ts`, functions here
 * take a minimal `{ query }` client so tests can use a fake and production
 * passes the shared `getSql()` client. The worker's claim is a SINGLE
 * statement (`WITH claimed AS (SELECT ... FOR UPDATE SKIP LOCKED) UPDATE
 * ... RETURNING`), so two concurrent workers can never send the same row
 * twice.
 */
import type { EmailMessage } from "./email.server.ts";

/**
 * Notification purposes (migration 0018): one per academic event that
 * now notifies — routine publish, result publish, marks submission,
 * and the three marks decisions (approve / return / reopen). The
 * in-app `notifications.type` values are the same six strings (see
 * `./notifications.server.ts`). Template data for these is
 * `{ name, title, body, detail }` — all plain, secret-free strings —
 * rendered by the generic branch in `renderOutboxEmail`.
 */
export type OutboxPurpose =
  | "approval"
  | "rejection"
  | "password_reset"
  | "signup"
  | "routine_published"
  | "result_published"
  | "marks_submitted"
  | "marks_approved"
  | "marks_returned"
  | "marks_reopened";
export type OutboxTemplate = OutboxPurpose;
export type OutboxStatus = "queued" | "sending" | "sent" | "failed";

export interface OutboxRow {
  id: string;
  recipient: string;
  subject: string;
  purpose: OutboxPurpose;
  template: OutboxTemplate;
  templateData: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  nextRetryAt: string | null;
  providerMessageId: string | null;
  lastError: string | null;
  verificationRequestId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  sentAt: string | null;
}

export type OutboxDb = {
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

export type EnvLike = Record<string, string | undefined>;

/** Purposes the outbox may hold (matches the 0003 CHECK constraint, widened by 0018). */
export const OUTBOX_PURPOSES: readonly OutboxPurpose[] = [
  "approval",
  "rejection",
  "password_reset",
  "signup",
  "routine_published",
  "result_published",
  "marks_submitted",
  "marks_approved",
  "marks_returned",
  "marks_reopened",
];

export function isOutboxPurpose(value: unknown): value is OutboxPurpose {
  return (
    typeof value === "string" &&
    (OUTBOX_PURPOSES as readonly string[]).includes(value)
  );
}

/**
 * Keys that must never appear in template_data: anything that could carry a
 * secret. The check is deliberately broad — a false positive (a rejected
 * enqueue) is far cheaper than a persisted OTP or token.
 */
const SECRET_TEMPLATE_DATA_KEY = /otp|one[-_ ]?time|code|password|token|secret|pin/i;

/** Reject secret-looking keys and non-JSON-safe values in template data. */
export function assertSafeTemplateData(
  data: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(data)) {
    if (SECRET_TEMPLATE_DATA_KEY.test(key)) {
      throw new Error(
        `Outbox template data must never hold secrets: key "${key}" looks like a code, token, or password.`,
      );
    }
    if (value !== null && typeof value === "object") {
      throw new Error(
        `Outbox template data must be flat JSON values: key "${key}" is an object.`,
      );
    }
    if (typeof value === "function" || typeof value === "undefined") {
      throw new Error(
        `Outbox template data must be JSON-safe: key "${key}" is not a JSON value.`,
      );
    }
  }
}

/** Parse one `email_outbox` row (template_data may arrive as text or object). */
export function parseOutboxRow(row: Record<string, unknown>): OutboxRow {
  const rawData = row.template_data;
  let templateData: Record<string, unknown> = {};
  if (typeof rawData === "string") {
    try {
      const parsed: unknown = JSON.parse(rawData);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        templateData = parsed as Record<string, unknown>;
      }
    } catch {
      templateData = {};
    }
  } else if (rawData && typeof rawData === "object" && !Array.isArray(rawData)) {
    templateData = rawData as Record<string, unknown>;
  }
  const toIso = (v: unknown): string | null =>
    v == null ? null : v instanceof Date ? v.toISOString() : String(v);
  const toNum = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) ? v : Number(v ?? fallback) || fallback;
  return {
    id: String(row.id),
    recipient: String(row.recipient),
    subject: String(row.subject),
    purpose: (isOutboxPurpose(row.purpose) ? row.purpose : "approval") as OutboxPurpose,
    template: (isOutboxPurpose(row.template) ? row.template : "approval") as OutboxTemplate,
    templateData,
    status: String(row.status ?? "queued") as OutboxStatus,
    attempts: toNum(row.attempts, 0),
    maxAttempts: toNum(row.max_attempts, 5),
    nextRetryAt: toIso(row.next_retry_at),
    providerMessageId: (row.provider_message_id as string | null) ?? null,
    lastError: (row.last_error as string | null) ?? null,
    verificationRequestId:
      (row.verification_request_id as string | null) ?? null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    sentAt: toIso(row.sent_at),
  };
}

export type EnqueueOutboxEmailInput = {
  recipient: string;
  subject: string;
  purpose: OutboxPurpose;
  /** Defaults to `purpose` when omitted. */
  template?: OutboxTemplate;
  templateData?: Record<string, unknown>;
  verificationRequestId?: string | null;
  maxAttempts?: number;
};

/**
 * Insert one outbox row. The caller owns the transaction: when called from
 * the admin decision path the INSERT is part of the decision's single
 * statement (see `review.server.ts`), so it only lands if the decision
 * commits. Returns the new row id.
 */
export async function enqueueOutboxEmail(
  db: OutboxDb,
  input: EnqueueOutboxEmailInput,
): Promise<{ id: string }> {
  if (!isOutboxPurpose(input.purpose)) {
    throw new Error(`Invalid outbox purpose: ${String(input.purpose)}.`);
  }
  const recipient = input.recipient.trim();
  if (!recipient || !recipient.includes("@")) {
    throw new Error("Outbox recipient must be an email address.");
  }
  if (!input.subject.trim()) {
    throw new Error("Outbox subject is required.");
  }
  const templateData = input.templateData ?? {};
  assertSafeTemplateData(templateData);
  const rows = await db.query(
    `insert into email_outbox
       (recipient, subject, purpose, template, template_data,
        verification_request_id, max_attempts)
     values ($1, $2, $3, $4, $5::jsonb, $6, $7)
     returning id`,
    [
      recipient,
      input.subject.trim(),
      input.purpose,
      input.template ?? input.purpose,
      JSON.stringify(templateData),
      input.verificationRequestId ?? null,
      input.maxAttempts ?? 5,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("Outbox enqueue failed: no row returned.");
  return { id: String(row.id) };
}

export type DecisionEmailInput = {
  verificationRequestId: string;
  /** Student's name as registered (rendered into the greeting only). */
  name: string | null;
  decision: "APPROVED" | "REJECTED";
  /** Admin's reason — required for rejection, optional note for approval. */
  reason: string;
};

/**
 * The single source of truth for decision-email content, shared by the
 * transactional CTE in `review.server.ts` and by `enqueueOutboxEmail`.
 * - Approval: confirms the approval and gives a plain login link
 *   (`{baseUrl}/login` — rendered at send time, so no link is stored).
 *   No token, no reusable credential, nothing that grants access by itself.
 *   (Agent A is restoring the post-approval activation link + OTP flow;
 *   the approval text here is that agent's to update.)
 * - Rejection: communicates the decision with the admin's reason and a
 *   plain re-registration link (`{baseUrl}/register?reregister=1` —
 *   rendered at send time, no token: the link opens the OTP-first
 *   re-registration step, and the backend enforces the state rules +
 *   the OTP gate (only a rejected application may re-register, and only
 *   with a valid token; any other taken email still gets the generic
 *   duplicate response). No unnecessary internal data (no OCR scores,
 *   no reviewer identity, no internal codes).
 */
export function buildDecisionEmailInput(
  input: DecisionEmailInput,
): {
  subject: string;
  purpose: OutboxPurpose;
  template: OutboxTemplate;
  templateData: Record<string, unknown>;
} {
  const purpose: OutboxPurpose =
    input.decision === "APPROVED" ? "approval" : "rejection";
  const templateData: Record<string, unknown> = {
    name: input.name ?? "",
    reason: input.reason.trim(),
    verificationRequestId: input.verificationRequestId,
  };
  return {
    subject:
      input.decision === "APPROVED"
        ? "Your UniConnect registration was approved"
        : "Your UniConnect registration decision",
    purpose,
    template: purpose,
    templateData,
  };
}

/**
 * Resolve the public base URL used for the login link in decision emails.
 * `APP_BASE_URL` wins; `BETTER_AUTH_URL` is the fallback (same public
 * origin). Returns null when neither is set — the worker then fails the
 * row with backoff instead of sending an email with a useless link.
 */
export function resolvePublicBaseUrl(env: EnvLike = process.env): string | null {
  const raw = env.APP_BASE_URL?.trim() || env.BETTER_AUTH_URL?.trim() || "";
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

/**
 * Backoff between send attempts, in minutes: 5, 10, 20, 40, 80, capped at
 * 120. `attempts` is the count AFTER the failed attempt (1-based).
 */
export function backoffMinutes(attempts: number): number {
  if (attempts < 1) return 5;
  return Math.min(120, 5 * 2 ** (attempts - 1));
}

/**
 * Atomically claim up to `batchSize` due rows for sending. One statement:
 * the `FOR UPDATE SKIP LOCKED` select inside the CTE locks exactly the rows
 * this worker will send, so concurrent workers never claim the same row.
 * Claimed rows move to `sending` with `attempts` incremented; the worker
 * must settle each one (sent / failed) before it can be picked up again.
 */
export async function claimDueEmails(
  db: OutboxDb,
  options: { batchSize?: number } = {},
): Promise<OutboxRow[]> {
  const batchSize = options.batchSize ?? 10;
  const rows = await db.query(
    `with claimed as (
       select id from email_outbox
       where status = 'queued' and next_retry_at <= now()
       order by created_at asc
       limit $1
       for update skip locked
     )
     update email_outbox o
     set status = 'sending', attempts = o.attempts + 1, updated_at = now()
     from claimed c
     where o.id = c.id
     returning o.*`,
    [batchSize],
  );
  return rows.map(parseOutboxRow);
}

/**
 * Age after which a row stuck in `sending` is treated as abandoned by
 * the worker that claimed it (crashed isolate, CPU-limit kill, client
 * disconnect without `waitUntil`, provider hang). 30 minutes is far
 * beyond any legitimate send: the provider fetch is bounded by a 30 s
 * timeout, so a row older than this was never settled and never will
 * be by its original worker.
 */
export const STALE_SENDING_AFTER_MINUTES = 30;

/**
 * Re-queue rows stuck in `sending` beyond `ageMinutes` (default
 * `STALE_SENDING_AFTER_MINUTES`). One statement, same pattern as
 * `claimDueEmails`: the `FOR UPDATE SKIP LOCKED` select locks exactly
 * the rows this reaper will move, so two concurrent reapers — or a
 * reaper racing a drain — can never move the same row twice.
 *
 * A reaped row counts as a failed attempt: `attempts` is incremented
 * and `next_retry_at` advances by the normal exponential backoff, so a
 * row that keeps dying in `sending` eventually reaches `maxAttempts`
 * and becomes terminally `failed` instead of looping forever. A row
 * already at `maxAttempts - 1` goes straight to `failed`.
 *
 * Runs only when invoked — the drain (`sendDueEmails`) calls it at the
 * start of every pass, and the manual "Send queued emails" action
 * reaches it through the same drain. There is no cron and no automatic
 * purge: nothing here deletes rows.
 */
export async function requeueStaleSendingEmails(
  db: OutboxDb,
  options: { ageMinutes?: number; batchSize?: number } = {},
): Promise<OutboxRow[]> {
  const ageMinutes = options.ageMinutes ?? STALE_SENDING_AFTER_MINUTES;
  const batchSize = options.batchSize ?? 10;
  const rows = await db.query(
    `-- stale-sending reaper: rows claimed but never settled
     with stale as (
       select id, attempts, max_attempts from email_outbox
       where status = 'sending'
         and updated_at < now() - ($1 || ' minutes')::interval
       order by updated_at asc
       limit $2
       for update skip locked
     )
     update email_outbox o
     set status = case when s.attempts + 1 >= s.max_attempts then 'failed' else 'queued' end,
         attempts = s.attempts + 1,
         next_retry_at = case when s.attempts + 1 >= s.max_attempts then o.next_retry_at
                              else now() + (least(120, 5 * power(2, s.attempts))::text || ' minutes')::interval end,
         last_error = $3,
         updated_at = now()
     from stale s
     where o.id = s.id
     returning o.*`,
    [
      String(ageMinutes),
      batchSize,
      `stale sending: worker never settled this row within ${ageMinutes} min`,
    ],
  );
  return rows.map(parseOutboxRow);
}

/** Mark a row sent — ONLY after the provider returned success.
 *
 * The `and status = 'sending'` guard is the second half of the
 * double-send protection (the first half is the `SKIP LOCKED` claim):
 * if the stale-sending reaper re-queued this row and another drain
 * already claimed + sent it, this settle is a no-op instead of a
 * second delivery. A row is only ever settled while it is still held
 * in `sending` by the worker that claimed it.
 */
export async function markOutboxSent(
  db: OutboxDb,
  id: string,
  providerMessageId: string,
): Promise<void> {
  await db.query(
    `update email_outbox
     set status = 'sent', provider_message_id = $2, sent_at = now(),
         updated_at = now(), last_error = null
     where id = $1 and status = 'sending'`,
    [id, providerMessageId],
  );
}

/**
 * Mark a row failed. `retry=true` (default while attempts remain) re-queues
 * it with exponential backoff; `retry=false` (or attempts exhausted) makes
 * the failure terminal — an operator can re-queue it with
 * `requeueOutboxEmail`. The caller passes the row's CURRENT attempt count
 * (already incremented by the claim).
 *
 * `retryAfterSeconds` (from a provider 429 `Retry-After`, see
 * `EmailRateLimitedError` in `./email.server.ts`) overrides the backoff:
 * the row is re-queued for that many SECONDS from now, so the next attempt
 * lands after the quota reset instead of before it. Ignored when the
 * failure is terminal.
 */
export async function markOutboxFailed(
  db: OutboxDb,
  row: Pick<OutboxRow, "id" | "attempts" | "maxAttempts">,
  error: string,
  options: { retry?: boolean; retryAfterSeconds?: number } = {},
): Promise<void> {
  const retry = options.retry ?? row.attempts < row.maxAttempts;
  if (!retry) {
    await db.query(
      `update email_outbox
         set status = 'failed', last_error = $2, updated_at = now()
         where id = $1 and status = 'sending'`,
      [row.id, error.slice(0, 1000)],
    );
    return;
  }
  // Seconds, not minutes — the backoff path below uses minutes, so the
  // interval unit switches with the source. `retryAfterSeconds` comes
  // from a parsed header (a number), never from row data, so the
  // interpolated unit is one of two fixed literals, never user input.
  const retryAfterSeconds =
    options.retryAfterSeconds !== undefined
      ? Math.max(0, Math.floor(options.retryAfterSeconds))
      : undefined;
  const intervalUnit = retryAfterSeconds !== undefined ? "seconds" : "minutes";
  const intervalValue = String(
    retryAfterSeconds ?? backoffMinutes(row.attempts),
  );
  await db.query(
    `update email_outbox
       set status = 'queued', last_error = $2,
           next_retry_at = now() + ($3 || ' ${intervalUnit}')::interval,
           updated_at = now()
       where id = $1 and status = 'sending'`,
    [row.id, error.slice(0, 1000), intervalValue],
  );
}

/** Re-queue a terminally failed row for another attempt (operator action). */
export async function requeueOutboxEmail(db: OutboxDb, id: string): Promise<void> {
  await db.query(
    `update email_outbox
     set status = 'queued', attempts = 0, next_retry_at = now(),
         last_error = null, updated_at = now()
     where id = $1 and status = 'failed'`,
    [id],
  );
}

/**
 * Render a queued row into a sendable message. Pure — no I/O, no secrets.
 * Renderable templates: approval (decision mail with a plain login link)
 * and rejection (decision mail with the admin's reason and a plain
 * re-registration link to `/register?reregister=1` — see 0021: the link
 * opens the OTP-first re-registration step, so the applicant proves
 * inbox ownership before submitting a new application) and the six
 * notification templates (migration 0018 — a generic title/body/detail
 * render, no link that grants access).
 * Password-reset / signup templates throw: their mail carries a
 * one-time code that must never be persisted in the outbox, so no
 * render path exists for them yet.
 */
export function renderOutboxEmail(
  row: OutboxRow,
  options: { baseUrl: string },
): EmailMessage {
  const name = typeof row.templateData.name === "string" ? row.templateData.name : "";
  const reason =
    typeof row.templateData.reason === "string" ? row.templateData.reason : "";
  const greeting = name ? `Hi ${name},\n\n` : "Hi,\n\n";
  const loginUrl = `${options.baseUrl}/login`;
  if (row.template === "approval") {
    // STALE-PATH NOTE (security review 2026-11-30, L5): the decide path
    // no longer enqueues approvals via the outbox — the activation-link
    // email is sent directly after the decision commits (a token must
    // never persist in email_outbox). This branch exists only so a
    // queued 0019-era approval row renders truthfully under the restored
    // flow: approved, but login needs the activation link + OTP first.
    // There is no token in the outbox data, so no link can be rendered
    // here — the student must use the activation email sent at decision
    // time, or ask an admin to resend it.
    const text =
      `${greeting}Good news — your UniConnect registration for Metropolitan ` +
      `University has been approved.\n\n` +
      `To activate your account, open the activation link sent to this ` +
      `email address and enter the verification code on that page. ` +
      `Once activated you can sign in to UniConnect here:\n${loginUrl}\n\n` +
      `If you did not receive the activation email, or the link has ` +
      `expired, please contact the university administration — an admin ` +
      `can resend it.\n\n` +
      `If you did not register for UniConnect, you can ignore this email.\n\n` +
      `— The UniConnect team`;
    return {
      to: row.recipient,
      subject: row.subject,
      text,
      html:
        `<p>${name ? `Hi ${escapeHtml(name)},` : "Hi,"}</p>` +
        `<p>Good news — your UniConnect registration for Metropolitan University has been approved.</p>` +
        `<p>To activate your account, open the activation link sent to this email address and enter the verification code on that page. Once activated you can <a href="${escapeHtml(loginUrl)}">sign in to UniConnect</a>.</p>` +
        `<p>If you did not receive the activation email, or the link has expired, please contact the university administration — an admin can resend it.</p>` +
        `<p>If you did not register for UniConnect, you can ignore this email.</p>` +
        `<p>— The UniConnect team</p>`,
    };
  }
  if (row.template === "rejection") {
    // Re-registration (0020, owner brief 2026-11-30 §3 — D1 superseded
    // in part; OTP-GATED by 0021, owner decision H1, 2026-12-02): a
    // rejected applicant may submit a NEW registration with the same
    // email and student ID, but only after proving inbox ownership —
    // the link opens the OTP-first re-registration step
    // (`/register?reregister=1`), which sends a verification code to
    // this address and issues a single-use token on success. The link
    // carries no token — the backend enforces the state rules and the
    // OTP gate (only a rejected application may re-register, and only
    // with a valid token; any other taken email still gets the generic
    // duplicate response).
    const registerUrl = `${options.baseUrl}/register?reregister=1`;
    const text =
      `${greeting}Thank you for registering for UniConnect. After review, ` +
      `your registration was not approved.\n\n` +
      (reason ? `Reason given by the reviewer:\n${reason}\n\n` : "") +
      `You can submit a new registration with a clear photo of ` +
      `your student ID card. First we will send a verification code to ` +
      `this email address to confirm it is yours:\n${registerUrl}\n\n` +
      `If you believe this is a mistake, please contact the university ` +
      `administration.\n\n` +
      `— The UniConnect team`;
    return {
      to: row.recipient,
      subject: row.subject,
      text,
      html:
        `<p>${name ? `Hi ${escapeHtml(name)},` : "Hi,"}</p>` +
        `<p>Thank you for registering for UniConnect. After review, your registration was not approved.</p>` +
        (reason
          ? `<p>Reason given by the reviewer:<br>${escapeHtml(reason)}</p>`
          : "") +
        `<p>You can <a href="${escapeHtml(registerUrl)}">submit a new registration</a> with a clear photo of your student ID card. First we will send a verification code to this email address to confirm it is yours.</p>` +
        `<p>If you believe this is a mistake, please contact the university administration.</p>` +
        `<p>— The UniConnect team</p>`,
    };
  }
  if (isNotificationTemplate(row.template)) {
    // Generic academic-notification render (migration 0018 purposes).
    // template_data is { name, title, body, detail } — plain strings
    // only, never secrets (assertSafeTemplateData enforces this at
    // enqueue time). The title is the headline, the body the
    // explanation, the detail one factual line (course / session /
    // reason) — no link grants access by itself.
    const title =
      typeof row.templateData.title === "string" ? row.templateData.title : "";
    const body =
      typeof row.templateData.body === "string" ? row.templateData.body : "";
    const detail =
      typeof row.templateData.detail === "string" ? row.templateData.detail : "";
    const text =
      `${greeting}${title ? `${title}\n\n` : ""}` +
      `${body ? `${body}\n\n` : ""}` +
      `${detail ? `${detail}\n\n` : ""}` +
      `— The UniConnect team`;
    return {
      to: row.recipient,
      subject: row.subject,
      text,
      html:
        `<p>${name ? `Hi ${escapeHtml(name)},` : "Hi,"}</p>` +
        (title ? `<p><strong>${escapeHtml(title)}</strong></p>` : "") +
        (body ? `<p>${escapeHtml(body)}</p>` : "") +
        (detail ? `<p>${escapeHtml(detail)}</p>` : "") +
        `<p>— The UniConnect team</p>`,
    };
  }
  throw new Error(
    `Outbox template "${row.template}" cannot be rendered: one-time-code mail must never be persisted in the outbox.`,
  );
}

/** The six notification templates (migration 0018) share one generic render. */
export const NOTIFICATION_TEMPLATES: readonly OutboxPurpose[] = [
  "routine_published",
  "result_published",
  "marks_submitted",
  "marks_approved",
  "marks_returned",
  "marks_reopened",
];

export function isNotificationTemplate(value: unknown): value is OutboxPurpose {
  return (
    typeof value === "string" &&
    (NOTIFICATION_TEMPLATES as readonly string[]).includes(value)
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

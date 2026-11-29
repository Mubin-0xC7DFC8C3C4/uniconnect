/**
 * Email outbox worker (server-only).
 *
 * Drains `email_outbox` (see `./email-outbox.server.ts` and
 * `migrations/0003_email_outbox.sql`): claims due rows with row-level
 * locking, renders them, sends via the existing email adapter
 * (`./email.server.ts` — Resend first, Brevo second, log-only in dev),
 * and settles each row as `sent` ONLY on provider success, or `failed`
 * with exponential backoff on provider failure.
 *
 * HONESTY RULE — "sent" means the provider accepted the message. The
 * log-only dev adapter returns a placeholder id (`log-only-dev`) without
 * sending anything, so a row "sent" through it is marked FAILED (terminal,
 * with an explicit `last_error`), never `sent`. In development that is the
 * correct outcome: nothing was delivered, and the row must not pretend
 * otherwise. Re-queue it with `requeueOutboxEmail` once a real provider
 * is configured.
 *
 * HOW IT IS TRIGGERED — Cloudflare Workers on the free tier has no cron
 * that this project may rely on, and no paid worker/scheduler is wired:
 *  1. Fire-and-forget after an admin decision commits: `decideApplicationImpl`
 *     (review.server.ts) calls `drainOutboxInBackground` (below) without
 *     awaiting it, so a decision never waits on, or fails because of, mail
 *     delivery — and the drain is attached to the Worker `waitUntil`
 *     plumbed from the incoming Request by `waitUntilMiddleware` (see
 *     `docs/OUTBOX_LIFECYCLE.md` §1), so the runtime keeps the invocation
 *     alive until the drain finishes instead of possibly cancelling it
 *     when the response completes. The bare `runOutboxWorker()` call this
 *     item used to describe is gone from that call site.
 *  2. Manual trigger: the admin-only `drainEmailOutbox` server function
 *     (review.functions.ts), exposed in the review queue UI as
 *     "Send queued emails". An operator can also invoke `runOutboxWorker`
 *     from any server context (a route, a script, a future scheduler).
 *  3. Opportunistic trigger (G9, 2026-11-28): `GET /api/health`
 *     (`src/routes/api/health.ts`) starts one drain via
 *     `maybeDrainOutboxOpportunistically` — at most one attempt per
 *     `OPPORTUNISTIC_DRAIN_MIN_INTERVAL_MS`, non-blocking, best-effort,
 *     never delaying the health response. The keep-warm cron hits
 *     `/api/health` every 10 minutes, so a decision email whose
 *     decision-time drain died is picked up within ~10 minutes with no
 *     admin action. This is a safety net, not a schedule: a real
 *     scheduled drain still needs the deploy-time Cron Trigger
 *     documented in `docs/OUTBOX_LIFECYCLE.md` §7.
 * Nothing in this module runs on import and nothing schedules itself.
 *
 * STALE `sending` ROWS — every drain starts by reaping rows stuck in
 * `sending` beyond `STALE_SENDING_AFTER_MINUTES` (30 min) back to
 * `queued` with backoff (see `requeueStaleSendingEmails` in
 * `./email-outbox.server.ts`). A row claimed by a worker that died
 * mid-send is therefore retried by the next drain instead of sitting
 * in `sending` forever. The reaper runs only as part of a drain —
 * never on a schedule, never automatically.
 *
 * DOUBLE-SEND PROTECTION — two layers: the claim is one statement
 * (`FOR UPDATE SKIP LOCKED`, so concurrent drains never claim the same
 * row), and the settle updates (`markOutboxSent` / `markOutboxFailed`)
 * only touch rows still in `sending`, so a stale worker settling late
 * cannot re-deliver a row the reaper already handed to another drain.
 */
import {
  backoffMinutes,
  claimDueEmails,
  markOutboxFailed,
  markOutboxSent,
  renderOutboxEmail,
  requeueStaleSendingEmails,
  resolvePublicBaseUrl,
  STALE_SENDING_AFTER_MINUTES,
  type OutboxDb,
  type OutboxRow,
} from "./email-outbox.server.ts";
import { getEmail, EmailRateLimitedError, type EmailAdapter } from "./email.server.ts";

/** Placeholder id returned by the log-only dev adapter — NOT a delivery. */
export const LOG_ONLY_MESSAGE_ID = "log-only-dev";

export type SendDueEmailsResult = {
  /** Rows moved out of `sending` by the stale-sending reaper this pass. */
  reapedStale: number;
  claimed: number;
  sent: number;
  /** Failed (re-queued with backoff, or terminal after max attempts). */
  failed: number;
  /** Rows that reached the log-only dev adapter: recorded, never delivered. */
  logOnlyNotDelivered: number;
};

/**
 * Claim due rows and send them. Each drain starts by reaping rows stuck
 * in `sending` beyond `STALE_SENDING_AFTER_MINUTES` (a worker that died
 * mid-send), so they are retried instead of sitting there forever.
 * Each row is settled exactly once per claim: provider success -> `sent`
 * (with the provider message id); provider or render failure -> `failed`
 * with backoff (terminal after `maxAttempts`); log-only adapter ->
 * terminal `failed` with an explicit reason (see above). Never throws
 * for a single row's failure — one bad row must not block the rest of
 * the batch. Throws only when the claim itself fails (DB down).
 */
export async function sendDueEmails(
  db: OutboxDb,
  deps: {
    adapter: EmailAdapter;
    baseUrl?: string | null;
    batchSize?: number;
    env?: Record<string, string | undefined>;
  },
): Promise<SendDueEmailsResult> {
  const baseUrl = deps.baseUrl ?? resolvePublicBaseUrl(deps.env ?? process.env);
  const reaped = await requeueStaleSendingEmails(db, {
    ageMinutes: STALE_SENDING_AFTER_MINUTES,
    batchSize: deps.batchSize,
  });
  if (reaped.length > 0) {
    console.warn(
      `[email-worker] reaped ${reaped.length} stale sending row(s) back to queued/failed: ${reaped.map((r) => r.id).join(",")}`,
    );
  }
  const rows = await claimDueEmails(db, { batchSize: deps.batchSize });
  const result: SendDueEmailsResult = {
    reapedStale: reaped.length,
    claimed: rows.length,
    sent: 0,
    failed: 0,
    logOnlyNotDelivered: 0,
  };
  for (const row of rows) {
    try {
      if (!baseUrl) {
        throw new Error(
          "No public base URL configured: set APP_BASE_URL (or BETTER_AUTH_URL) so decision emails can link to /login.",
        );
      }
      const message = renderOutboxEmail(row, { baseUrl });
      const { messageId } = await deps.adapter.send(message);
      if (messageId === LOG_ONLY_MESSAGE_ID) {
        // The dev adapter "succeeded" without sending anything. Honest
        // outcome: terminal failure, not a delivery.
        await markOutboxFailed(
          db,
          row,
          "Log-only email adapter: the email was only logged, never delivered (development only — configure a real provider).",
          { retry: false },
        );
        result.failed += 1;
        result.logOnlyNotDelivered += 1;
        continue;
      }
      await markOutboxSent(db, row.id, messageId);
      result.sent += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // The claim already incremented attempts; backoff uses that count.
      const terminal = row.attempts >= row.maxAttempts;
      console.error(
        `[email-worker] outbox ${row.id} (${row.purpose}) failed attempt ${row.attempts}/${row.maxAttempts}: ${message.slice(0, 200)}`,
      );
      // A provider 429 carries its Retry-After: re-queue for after the
      // quota reset instead of the exponential backoff (see
      // `markOutboxFailed` — ignored when the failure is terminal).
      const retryAfterSeconds =
        err instanceof EmailRateLimitedError ? err.retryAfterSeconds : undefined;
      await markOutboxFailed(db, row, message, {
        retry: !terminal,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      });
      result.failed += 1;
    }
  }
  return result;
}

/**
 * Production entry point: resolve the DB + email adapter from the
 * environment and drain due rows once. Intended to be called (never
 * awaited by the caller when fired from a decision) from the triggers
 * listed in the header. Throws when email or the DB is unconfigured —
 * callers that fire-and-forget MUST catch and log.
 */
export async function runOutboxWorker(
  deps: { batchSize?: number } = {},
): Promise<SendDueEmailsResult> {
  // Dynamic imports: this module must stay importable by node:test without
  // the `@/` alias or a live database (see review.server.ts pattern).
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const db: OutboxDb = { query: (text, params) => sql.query(text, params) };
  const adapter = getEmail();
  return sendDueEmails(db, { adapter, batchSize: deps.batchSize });
}

/**
 * A Worker `ExecutionContext.waitUntil` — the function the runtime
 * uses to keep an invocation alive for background work after the
 * response is sent (up to 30 s on Workers).
 */
export type WaitUntilFn = (promise: Promise<unknown>) => void;

/**
 * Extract `waitUntil` from a Nitro-augmented incoming `Request`.
 *
 * FINDING (verified 2026-11-28, Stream C — see
 * `docs/OUTBOX_LIFECYCLE.md` for the full evidence): in this stack
 * (TanStack Start on Nitro `cloudflare_module`) `waitUntil` EXISTS,
 * but only on the incoming web `Request` object. Nitro's Cloudflare
 * module handler attaches it before the request reaches the app
 * (`req.waitUntil = ctx.context?.waitUntil.bind(ctx.context)` in
 * `node_modules/nitro/dist/presets/cloudflare/runtime/_module-handler.mjs`,
 * `augmentReq`). Code that can see that Request — a file-route handler
 * (`server.handlers`, which receives `{ request, ... }`) or a
 * `type: 'request'` middleware (whose server fn receives `request`) —
 * can read it with this helper. Code on the `createServerFn` path
 * CANNOT: `type: 'function'` middleware and server-function handlers
 * receive `{ data, context, ... }` with no `request`, so the
 * post-decision drain in `review.server.ts` cannot reach `waitUntil`
 * today. Returns `null` when there is no `waitUntil` (dev server,
 * Node, or a caller that never had the Request) — callers must treat
 * that as "fire-and-forget, best effort", never as an error.
 */
export function getRequestWaitUntil(request: unknown): WaitUntilFn | null {
  const candidate = (request as { waitUntil?: unknown } | null | undefined)
    ?.waitUntil;
  return typeof candidate === "function" ? (candidate as WaitUntilFn) : null;
}

/**
 * Start one outbox drain in the background, after a response that must
 * not wait for mail delivery (e.g. the admin decision response).
 *
 * When the caller can supply a `waitUntil` (see `getRequestWaitUntil` —
 * reachable today only from a file-route handler or a `type: 'request'`
 * middleware, NOT from a server function), the drain is attached to it,
 * so the Worker runtime keeps the invocation alive until the drain
 * finishes (up to 30 s) instead of possibly cancelling it when the
 * response completes. Without one, the drain is plain fire-and-forget:
 * it still runs, but the runtime may cut it short — the row stays
 * `queued` and the next drain (manual "Send queued emails", or the
 * reaper on any later drain) retries it, so delivery is delayed, never
 * lost.
 *
 * The returned promise NEVER rejects: a failed drain resolves to
 * `null` (the failure is logged, and `onError` is called when given),
 * so a fire-and-forget caller cannot leak an unhandled rejection.
 * Callers that need the counts should `await` the promise; callers
 * that do not await it still get the `waitUntil` guarantee when one
 * was supplied.
 *
 * The call site in `review.server.ts` (`decideApplicationImpl`) uses this
 * helper: it passes the `waitUntil` plumbed from the incoming Request by
 * `waitUntilMiddleware` (see `docs/OUTBOX_LIFECYCLE.md` §1), so the
 * post-decision drain is attached to the Worker execution context.
 */
export function drainOutboxInBackground(
  deps: {
    batchSize?: number;
    /** Override for tests: replaces the real `runOutboxWorker`. */
    drain?: () => Promise<SendDueEmailsResult>;
  } = {},
  opts: { waitUntil?: WaitUntilFn | null; onError?: (err: unknown) => void } = {},
): Promise<SendDueEmailsResult | null> {
  const started = (deps.drain ?? (() => runOutboxWorker({ batchSize: deps.batchSize })))();
  const settled: Promise<SendDueEmailsResult | null> = started
    .then((result) => result)
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[email-worker] background outbox drain failed (rows stay queued): ${message.slice(0, 200)}`,
      );
      opts.onError?.(err);
      return null;
    });
  if (opts.waitUntil) {
    opts.waitUntil(settled);
  }
  return settled;
}

// ── Opportunistic drain trigger (G9) ────────────────────────────────────────
//
// The gap this closes: delivery depends on the post-decision
// fire-and-forget drain (with `waitUntil` plumbing, unverified live) or
// on an admin pressing "Send queued emails". If the decision-time drain
// dies and no admin drains manually, mail waits indefinitely — there is
// no schedule. A Cron Trigger would close it properly (see
// `docs/OUTBOX_LIFECYCLE.md` §7), but creating one is a deploy-time
// step the owner has not approved, and no paid scheduler may be added
// as a mandatory dependency. Until then, the best available in-app
// mechanism is an opportunistic drain: a cheap, already-frequent
// request (`GET /api/health`, hit every 10 minutes by the keep-warm
// cron and by uptime monitors) starts one drain when one is due.
//
// BOUNDS — so the trigger cannot be abused into a drain flood:
// - At most one opportunistic drain ATTEMPT per
//   `OPPORTUNISTIC_DRAIN_MIN_INTERVAL_MS` (5 minutes) per process.
//   Hammering `/api/health` only re-checks the timestamp; the drain
//   itself runs at most ~12 times an hour. A drain with nothing queued
//   is two cheap DB queries (reaper + claim, both returning empty).
// - Non-blocking: the drain starts via `drainOutboxInBackground`
//   (never rejects) and is NOT awaited — the triggering request's
//   response is never delayed by mail delivery.
// - Best-effort: a failed drain resolves to `null`, is logged, and the
//   rows stay `queued` for the next trigger. Nothing here throws.
// - No double-send: the drain itself claims rows with
//   `FOR UPDATE SKIP LOCKED` and settles only rows still in `sending`,
//   so overlapping drains (two isolates triggering at once) can never
//   send the same row twice — the same two layers as every other drain.
//
// The throttle is in-process only and resets on isolate restart: the
// worst case after a restart is one extra drain attempt, which is
// harmless (an empty drain sends nothing). `nowMs` is injectable so
// tests can advance time deterministically.

/** Minimum gap between opportunistic drain attempts. */
export const OPPORTUNISTIC_DRAIN_MIN_INTERVAL_MS = 5 * 60 * 1000;

let lastOpportunisticDrainAtMs = 0;

/** For tests: clear the in-process opportunistic-drain throttle. */
export function __resetOpportunisticDrainForTests(): void {
  lastOpportunisticDrainAtMs = 0;
}

/**
 * Start one outbox drain opportunistically, unless one was already
 * attempted within `minIntervalMs`. Returns `true` when a drain was
 * started, `false` when throttled. Never throws and never awaits the
 * drain: the caller must not wait on it. `waitUntil` (when the caller
 * has one — a file-route handler does, a server function does not) is
 * passed through so the runtime keeps the drain alive after the
 * response. `drain` overrides the real `runOutboxWorker` (tests only).
 */
export function maybeDrainOutboxOpportunistically(
  deps: {
    nowMs?: number;
    minIntervalMs?: number;
    waitUntil?: WaitUntilFn | null;
    drain?: () => Promise<SendDueEmailsResult>;
  } = {},
): boolean {
  const nowMs = deps.nowMs ?? Date.now();
  const minIntervalMs = deps.minIntervalMs ?? OPPORTUNISTIC_DRAIN_MIN_INTERVAL_MS;
  const sinceLast = nowMs - lastOpportunisticDrainAtMs;
  // Throttle only on a forward clock inside the window; a clock that
  // jumped backwards must not stall drains until it catches up.
  if (sinceLast >= 0 && sinceLast < minIntervalMs) return false;
  lastOpportunisticDrainAtMs = nowMs;
  try {
    drainOutboxInBackground(
      { drain: deps.drain },
      { waitUntil: deps.waitUntil ?? null },
    );
  } catch (err) {
    // A synchronously-throwing drain must not break the triggering
    // request; the rows stay queued for the next trigger.
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[email-worker] opportunistic outbox drain could not start (rows stay queued): ${message.slice(0, 200)}`,
    );
  }
  return true;
}

// Re-exported for tests / callers that settle rows directly.
export { backoffMinutes };
export type { OutboxRow };

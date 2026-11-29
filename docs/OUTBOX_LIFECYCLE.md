# Outbox lifecycle — waitUntil, stale-sending reaper, double-send protection (Stream C, 2026-11-28)

## 1. `waitUntil` — what is available, what is not

### Finding (verified against the installed packages)

`waitUntil` **exists** in this stack, but only on the incoming web
`Request` object — and the post-decision drain cannot reach it today.

- **Nitro attaches it.** In the Cloudflare module handler,
  `node_modules/nitro/dist/presets/cloudflare/runtime/_module-handler.mjs`,
  `createHandler(...).fetch(request, env, context)` calls
  `augmentReq(request, { env, context })` before the request reaches
  the app, and `augmentReq` sets:
  `req.waitUntil = ctx.context?.waitUntil.bind(ctx.context)` — the
  Worker `ExecutionContext.waitUntil`, bound. It also sets
  `req.runtime.cloudflare = { ...ctx }` (env + execution context).
- **Who can see that Request:**
  - A **file-route handler** (`server.handlers`, e.g. the new
    `src/routes/api/health.ts`) receives `{ request, context, params,
    pathname, handlerType }` — `request` is the Nitro-augmented
    Request, so `request.waitUntil` is available there.
  - A **`type: 'request'` middleware** (`createMiddleware({ type:
    'request' })`) receives `{ request, pathname, context, next,
    handlerType, serverFnMeta }` on its server fn — and it runs for
    server-function calls too (`handlerType: 'serverFn'` is a real
    value; `serverFnMeta` is documented as present only when handling
    a server-function call). A request middleware could copy
    `request.waitUntil` into the server-function context.
  - A **`type: 'function'` middleware cannot.** Its server fn receives
    `{ data, context, next, method, serverFnMeta, signal }` — no
    `request`. The existing `authMiddleware`
    (`src/lib/auth/middleware.ts`) is `type: 'function'`, so it cannot
    plumb `waitUntil` through.
  - A **`createServerFn` handler cannot** either: it receives
    `{ data, context }` — no `request`, and `@tanstack/react-start`
    exports no `getRequest()` / `getEvent()` accessor.
- **Consequence.** The post-decision drain lives in
  `decideApplicationImpl` (`src/lib/admin/review.server.ts`, called
  from a server function), so it cannot reach `waitUntil` without new
  plumbing. The bare `void import(...).then(...)` fire-and-forget
  there today may be cancelled when the response completes or the
  client disconnects (Workers only guarantees work attached to
  `waitUntil`, up to 30 s after the response). The decision itself is
  safe either way — it commits before the drain starts, and the row
  stays `queued` — but the "sends shortly" timing is not guaranteed,
  and the admin may have to press "Send queued emails" manually.

### What was built (in Stream C ownership)

`src/lib/email-worker.server.ts` now exports:

- `getRequestWaitUntil(request)` — returns the `waitUntil` function
  from a Nitro-augmented Request, or `null` when absent (dev server,
  Node, or a caller that never had the Request). One canonical
  accessor, so future plumbing does not re-implement the sniffing.
- `drainOutboxInBackground(deps, opts)` — starts one drain; when the
  caller supplies a `waitUntil`, the drain is attached to it; without
  one it is plain fire-and-forget. The returned promise **never
  rejects**: a failed drain resolves to `null` (logged, `onError`
  called when given), so a fire-and-forget caller cannot leak an
  unhandled rejection.

### Wiring — DONE (coordinator, 2026-11-28)

1. `src/lib/wait-until-middleware.ts` (new): a `type: 'request'`
   middleware that reads `getRequestWaitUntil(request)` and puts it in
   the server-function context as `context.waitUntil` (`null` on the
   dev server / Node — never an error). Tested in
   `src/lib/wait-until-middleware.test.ts` (2 tests).
2. `decideApplication` (`src/lib/admin/review.functions.ts`) runs
   `.middleware([waitUntilMiddleware, authMiddleware])` and passes
   `context.waitUntil` into `decideApplicationImpl`, which now calls
   `drainOutboxInBackground({}, { waitUntil, onError })` instead of
   the bare fire-and-forget.

If the response ends first without `waitUntil`, the drain may be cut
short mid-batch: rows already claimed stay `sending` until the reaper
(§2) returns them, rows never claimed stay `queued`. Delivery is
delayed, never lost, and never double-sent (§3). The end-to-end
guarantee (the Worker runtime keeps the invocation alive) still
needs staging: the middleware plumbing is unit-tested, the live
`waitUntil` attachment is not.

## 2. Stale-sending reaper

`requeueStaleSendingEmails` in `src/lib/email-outbox.server.ts`:

- **Age: > 30 minutes** (`STALE_SENDING_AFTER_MINUTES = 30`). A
  legitimate send cannot take this long — the provider fetch is
  bounded by a 30 s timeout — so a row older than this was abandoned
  by a worker that died (crashed isolate, CPU-limit kill, disconnect
  without `waitUntil`, provider hang).
- **One atomic statement**, same pattern as the claim: the
  `FOR UPDATE SKIP LOCKED` select inside the CTE locks exactly the
  rows this reaper moves, so two concurrent reapers — or a reaper
  racing a drain — can never move the same row twice.
- **Attempt + backoff increment.** A reaped row counts as a failed
  attempt: `attempts + 1`, `next_retry_at = now() + backoff` (the
  normal exponential backoff: 5, 10, 20, 40, 80, capped at 120
  minutes), `last_error` notes the stale recovery. A row already at
  `maxAttempts - 1` goes straight to terminal `failed` instead of
  looping forever.
- **Runs only when invoked.** `sendDueEmails` calls the reaper at the
  start of every drain pass, so the post-decision drain and the manual
  "Send queued emails" action both reap. There is **no cron, no
  schedule, no automatic purge** — nothing here deletes rows, and the
  reaper never runs on its own.

## 3. Double-send protection (two layers)

1. **Claim:** `claimDueEmails` is one statement with
   `FOR UPDATE SKIP LOCKED` — concurrent drains never claim the same
   row. (Pre-existing; unchanged.)
2. **Settle guard (new):** `markOutboxSent` and `markOutboxFailed`
   now update only `where id = $1 and status = 'sending'`. If the
   reaper re-queued a row and another drain already claimed + sent it,
   the first worker's late settle is a no-op instead of a second
   delivery. A row is only ever settled while it is still held in
   `sending` by the worker that claimed it.

`sent` is still set **only** on provider success with a provider
message id (`markOutboxSent` is called only after `adapter.send`
returns a real id). The log-only dev adapter's placeholder id is
still treated as a terminal failure, never a delivery.

## 4. Files changed

- `src/lib/email-outbox.server.ts` — `requeueStaleSendingEmails`,
  `STALE_SENDING_AFTER_MINUTES`, settle guards on `markOutboxSent` /
  `markOutboxFailed`.
- `src/lib/email-worker.server.ts` — `sendDueEmails` reaps first and
  reports `reapedStale`; `drainOutboxInBackground`;
  `getRequestWaitUntil`.
- `src/lib/email-outbox-lifecycle.test.ts` (new) — 12 tests: reaper
  re-queues / leaves fresh rows / terminally fails at max attempts /
  SQL shape; drain reaps before claiming; two concurrent drains send
  each row exactly once; late settle is a no-op; provider failure
  never marks sent; `drainOutboxInBackground` with/without `waitUntil`
  and on failure; `getRequestWaitUntil`.
- `src/lib/email-worker.server.test.ts` — fake models the reaper call
  and the settle guard; expected results gain `reapedStale: 0`.

## 5. Tests

```
node --experimental-strip-types --test src/lib/email-outbox-lifecycle.test.ts src/lib/email-worker.server.test.ts src/lib/email-outbox.server.test.ts
# 35 pass, 0 fail
```

## 6. Residuals

- The `review.server.ts` call-site change (§1) is **not** done here:
  it is outside Stream C file ownership. Until it lands, the
  post-decision drain is best-effort as before; the manual drain and
  the reaper are the safety net.
- No live proof: the reaper SQL is unit-tested against a faithful fake,
  not against a real Postgres/PGLite instance. The statement uses only
  constructs already used elsewhere in this codebase (`FOR UPDATE SKIP
  LOCKED`, `now() + (n || ' minutes')::interval`, `least`/`power`),
  but a staging run against Neon should observe one real stale row
  being reaped before relying on it.

## 7. G9 — no scheduled drain (2026-11-28)

### The gap

Delivery depended on exactly two triggers: the post-decision
fire-and-forget drain (now with `waitUntil` plumbing, §1 — still
unverified live) and the manual admin "Send queued emails" action.
If the decision-time drain died (isolate killed, response ended
before the drain ran, provider outage at that moment) and no admin
drained manually, a decision email waited in `queued` indefinitely.
The stale-sending reaper (§2) only runs as part of a drain, so it
could not rescue anything on its own either.

### What is IMPLEMENTED in code (this pass)

**Opportunistic drain trigger** — the best available in-app mechanism
without a paid service and without a cron the owner has not approved:

- `maybeDrainOutboxOpportunistically` in
  `src/lib/email-worker.server.ts` (with
  `OPPORTUNISTIC_DRAIN_MIN_INTERVAL_MS = 5 minutes` and
  `__resetOpportunisticDrainForTests`): starts one drain via the
  existing `drainOutboxInBackground` (never rejects, `waitUntil`
  passed through when the caller has one).
- Wired into `GET /api/health` (`src/routes/api/health.ts`): the
  handler calls `void triggerOpportunisticOutboxDrain(request)` after
  computing the report, never awaiting it. The keep-warm cron hits
  `/api/health` every 10 minutes and uptime monitors hit it too, so a
  decision email whose decision-time drain died is picked up within
  ~10 minutes with no admin action.
- Bounds, so the trigger cannot be abused into a drain flood:
  at most one opportunistic drain *attempt* per 5 minutes per
  process (hammering `/api/health` only re-checks the timestamp);
  a drain with nothing queued is two cheap DB queries (reaper +
  claim, both returning empty); the trigger never delays the health
  response (fire-and-forget) and never throws (failures are logged,
  rows stay `queued` for the next trigger); no double-send — the
  drain itself claims with `FOR UPDATE SKIP LOCKED` and settles only
  rows still in `sending` (§3), so overlapping drains from two
  isolates can never send the same row twice.
- The throttle is in-process only and resets on isolate restart:
  worst case after a restart is one extra drain attempt, which is
  harmless (an empty drain sends nothing).

Tests: `src/lib/email-outbox-opportunistic-drain.test.ts` (12 tests) —
throttle (no drain on every call, drains again after the interval,
custom interval, backwards clock does not stall), non-blocking start
(returns before the drain settles), failing / synchronously-throwing
drains do not throw, `waitUntil` passthrough, health-route wiring pin.

### What STILL NEEDS a deploy-time trigger (not implemented, not invented)

The opportunistic trigger is a safety net, not a schedule: if
`/api/health` stops being hit (keep-warm cron removed, monitoring
down) the gap reopens, and worst-case delivery latency is the
health-hit cadence, not a fixed schedule. The proper fix is a
**Cloudflare Cron Trigger + Nitro scheduled task** — free on Workers,
no paid service — enabled at deploy time in one step:

1. **Task file** (new, not yet created): `tasks/outbox-drain.ts`
   (Nitro scans `tasks/` at the project root; `defineTask` is
   auto-imported in task files per the Nitro docs — no import line):
   ```ts
   import { runOutboxWorker } from "../src/lib/email-worker.server.ts";

   export default defineTask({
     meta: {
       name: "outbox:drain",
       description: "Drain due email-outbox rows (decision emails).",
     },
     async run() {
       const result = await runOutboxWorker({ batchSize: 10 });
       return { result: `sent=${result.sent} failed=${result.failed} reaped=${result.reapedStale}` };
     },
   });
   ```
   (The relative import path assumes `tasks/` at the project root;
   confirm it resolves under the TanStack Start build at deploy time.
   `runOutboxWorker` throws when email/DB is unconfigured — a failed
   scheduled run is visible in the Worker's logs and the rows stay
   `queued` for the next run. The reaper runs at the start of every
   drain, so stale `sending` rows are recovered by the same run.)
2. **Nitro config** (in the `nitro({...})` call in `vite.config.ts` —
   the file that owns the Nitro preset for this TanStack Start app):
   ```ts
   nitro({
     // ...existing options...
     experimental: { tasks: true },
     scheduledTasks: {
       "*/10 * * * *": ["outbox:drain"],
     },
     cloudflare: { deployConfig: true },
   })
   ```
   With preset `cloudflare_module` + `cloudflare.deployConfig: true`,
   Nitro auto-generates the Cron Trigger in the wrangler config at
   build time — **no manual `wrangler.jsonc` edit is needed**. (Verified
   against the installed Nitro docs:
   `node_modules/nitro/dist/docs/0.docs/13.tasks.md` and
   `node_modules/nitro/dist/docs/1.deploy/2.providers/5.cloudflare.md`.)
   Schedule `*/10 * * * *` (every 10 minutes) matches the keep-warm
   cadence; the drain is idempotent, so a missed or doubled run is
   harmless.
3. **Verify at deploy time** (not yet done — no deploy has happened):
   after `npm run build`, confirm the generated wrangler output
   contains the `*/10 * * * *` trigger; after deploy, enqueue a test
   decision email, wait one cron tick, and confirm it is `sent` with
   no admin action. Tasks are an **experimental** Nitro feature — if
   the installed Nitro version's task API differs from the docs quoted
   above at deploy time, adjust the task file to that version's API
   rather than forcing this snippet.

**No cron exists today.** Nothing in this repo schedules the drain;
the `*/10 * * * *` schedule above is a deploy-time instruction, not a
live trigger. Until the owner approves and enables it, the
opportunistic health-check trigger (§7, implemented) is the only
automatic drain, alongside the post-decision drain and the manual
admin action.

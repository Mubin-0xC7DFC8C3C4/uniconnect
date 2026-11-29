/**
 * Scheduled outbox drain task (docs/OUTBOX_LIFECYCLE.md §7).
 *
 * Runs every 10 minutes via the Nitro scheduled task wired in
 * `vite.config.ts` (the `scheduledTasks` entry there). The drain is
 * idempotent (claim with `FOR UPDATE SKIP LOCKED`, settle only rows
 * still in `sending`), so a missed or doubled run is harmless.
 *
 * REGISTRATION — the task file lives at `tasks/` (project root, per
 * §7) but is registered EXPLICITLY in `vite.config.ts` (`tasks: { ... }`)
 * instead of by file scan: in this TanStack Start setup Nitro's
 * `scanDirs` is only `server/` (see `serverDir: "./server"`), so a
 * root `tasks/` directory is never scanned — the first build warned
 * "Scheduled task outbox:drain is not defined!" until the explicit
 * registration was added. `defineTask` is imported explicitly from
 * `nitro/task` for the same reason (the auto-import only covers
 * scanned task files).
 *
 * LIVE-UNVERIFIED: no deploy has proven the Cron Trigger fires — after
 * `npm run build`, confirm the generated wrangler output contains the
 * every-10-minutes trigger; after deploy, enqueue a test decision email,
 * wait one cron tick, and confirm it is `sent` with no admin action.
 * `runOutboxWorker` throws when email/DB is unconfigured — a failed
 * scheduled run is visible in the Worker's logs and the rows stay
 * `queued` for the next run.
 */
import { defineTask } from "nitro/task";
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

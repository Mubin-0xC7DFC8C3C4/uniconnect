# UniConnect — Health & Monitoring (free tier only)

> Stream D, 2026-11-28. The health endpoint design, what it does and
> does not claim, and what to monitor without any paid service.
> Nothing here has been verified against a live deployment.

## 1. The health check that exists now

**Code:** `src/lib/health.server.ts` (pure logic) +
`src/lib/health.functions.ts` (`getHealth`, a `createServerFn`
`GET` wrapper) + `src/lib/health.test.ts` (12 tests, all passing at
delivery — run with `node --experimental-strip-types --test
src/lib/health.test.ts`).

**What it reports** (one JSON object, no secrets — a test asserts no
secret-bearing env value appears in it, including inside redacted
error text):

```json
{
  "status": "ok | degraded | down",
  "checkedAt": "<ISO timestamp>",
  "dbSource": "postgres | pglite | unknown",
  "environment": "production | development | …",
  "checks": {
    "database": { "state": "ok | configured | not_configured | error", "configured": true, "verified": true, "detail": "…" },
    "storage":  { "state": "…", "configured": true, "verified": false, "detail": "…" },
    "email":    { "state": "…", "configured": true, "verified": false, "detail": "…" },
    "gemini":   { "state": "…", "configured": true, "verified": false, "detail": "…" },
    "auth":     { "state": "…", "configured": true, "verified": false, "detail": "…" }
  }
}
```

**Honesty rule — read this before trusting a report:**

| Check | What "ok" means | What "configured" means |
| --- | --- | --- |
| `database` | A live `select 1` probe succeeded (5 s timeout). This is the **only** check that is ever `verified: true`. | `DATABASE_URL` is set but no probe ran in this check. |
| `storage` | Never `ok` — presence of `STORAGE_DRIVER` + R2 credentials only. A probe would need a write or a signed read; neither belongs in a health check. | Credentials present; bucket reachability **not** probed. |
| `email` | Never `ok` — presence of provider + key + `EMAIL_FROM` only. A probe send would spam a real inbox. | Provider configured; delivery **not** probed. |
| `gemini` | Never `ok` — presence of `GEMINI_API_KEY` only. A probe call would burn free-tier quota. | Key present; the API **not** called. |
| `auth` | Never `ok` — `VITE_AUTH_ENABLED=true` + secret + URL present. | Configured; no sign-in attempted. |

**Overall `status`:**

- `"down"` — the database probe failed or timed out. Nothing else
  can be trusted while the DB is unreachable.
- `"degraded"` — the DB is reachable (or unprobed) but the deployment
  is not production-ready: a required service is unconfigured, or a
  dev-only fallback is active in production (PGLite DB, local
  storage, log-only email). **Do not ship `degraded`.**
- `"ok"` — the database probe succeeded AND every required service is
  configured. The non-DB checks are still only `"configured"` — the
  report never claims a service is healthy on presence alone.

**Why the endpoint is public:** `getHealth` has no auth middleware
(deliberately, following the `getConnectorReadiness` pattern in
`src/lib/app-data/readiness.ts`). A health check that requires a
session cannot tell an operator the site is down before anyone can
sign in. It is safe to expose only because the report contains no
secrets and no environment values — only presence booleans and fixed
detail strings, with secret redaction on the one path (DB error
text) where external text enters the report.

## 2. Wiring (DONE 2026-11-28 — Stream C)

`GET /api/health` is a real route (`src/routes/api/health.ts`), public,
importing `checkHealth` from `src/lib/health.server.ts` with a live
`select 1` database probe. `ok` → HTTP 200, `degraded`/`down` → HTTP
503 (a `degraded` health is an incident in production, so monitors
must see it in the code), `Cache-Control: no-store`. Only the DB check
is ever `verified: true`; storage/email/Gemini/auth report
configuration presence only. Verified live against the dev server in
Stream C: HTTP 503, `status: "degraded"` (dev env: no
storage/email/Gemini/auth configured), `database: { state: "ok",
verified: true }`, no secrets in the body.

Remaining step:
1. Confirm in staging that `GET /api/health` returns the report above
   with `status: "ok"`.
2. Do **not** add caching headers that could serve a stale `ok`
   after a failure, and do not put the health path behind the
   `_app` session gate (that would defeat its purpose).

Until wired, the module is tested but unserved — that is recorded
honestly here rather than hidden.

## 3. What to monitor without a paid service

No paid monitoring, uptime, or error-reporting service is required
or assumed anywhere in this project. The free-tier stack is:

### a. The health check (§1) — the app's own voice

- **How often:** on demand after a deploy or an incident report;
  plus a manual check during the registration rush. There is **no
  cron on Cloudflare Workers free tier** in this project, and no
  external uptime pinger is configured — do not assume one is
  watching. (If the owner later wants one, any free uptime monitor
  hitting the health URL works; it is a P1 decision, not a launch
  blocker.)
- **What counts as an incident:** `status: "down"`, or `status:
  "degraded"` in production, or any check in state `"error"`.
- **What it cannot see:** quota exhaustion that has not yet broken a
  probe (e.g. Neon at 95% of CU-hours), R2 usage above the free
  tier, Gemini 429s (verification fails closed per request, which
  surfaces in the review queue, not in health), and email delivery
  failures after provider acceptance. Those need (b)–(d).

### b. Neon console — Monitoring page (free tier, 1-day retention)

- https://console.neon.tech → project → **Monitoring**.
- Watch: compute state (awake vs suspended), active connections,
  storage used vs the 1 GB/project cap, CU-hours vs the 100/month
  budget. Free tier keeps 1 day of metrics — check daily during
  launch week; do not expect a week-old graph to exist.
- **Blind spot (known):** the app's own health check is the only
  thing that proves the DB answers queries; Neon's console proves
  the project exists and is not suspended. Both are needed.

### c. Cloudflare dashboard — Worker Metrics tab

- https://dash.cloudflare.com → Workers & Pages → `uniconnect` →
  **Metrics**.
- Watch: requests/day vs the 100,000/day free cap (Error 1027 when
  exceeded), error rate, and CPU-time errors (10 ms/invocation cap;
  a single request over it errors). Static-asset requests are free
  and unlimited.
- **Logs:** Worker → Logs (live tail) is the first place to look for
  a 500. Log lines in this codebase never contain secrets, OTP codes
  or image bytes by design — if a log line ever does, that is a bug
  to fix, not a log to keep.

### d. The database itself — the outbox and the audit trail

Two SQL checks (Neon SQL Editor, read-only) are the operational
heartbeat for the two async paths that have no push notification:

```sql
-- Email outbox depth: queued mail the system still owes.
-- 'failed' rows need an operator (see docs/BACKUP_RECOVERY.md §6):
-- investigate each one; re-queue with the admin "Send queued emails"
-- action; never bulk-delete.
select status, count(*) from email_outbox group by status;

-- Recent decisions + any error-shaped audit rows:
select action, count(*) from audit_logs
where created_at > now() - interval '24 hours'
group by action order by count(*) desc;
```

Run these daily during launch week, weekly afterwards. A growing
`queued` count with no `sent` growth means the worker is not
draining (check `EMAIL_PROVIDER` and the provider key first); a
growing `failed` count means the provider is rejecting mail (check
the sender verification and the daily cap first).

### e. Provider consoles (quota pages)

- Neon Monitoring (CU-hours, storage, egress) — §3b.
- Cloudflare Metrics + Billing (R2 usage — the only billable
  overage on this stack) — set the billing alert (see
  `docs/ACCESS_REQUIREMENTS.md` P1-2).
- Resend dashboard (usage vs 100/day) or Brevo dashboard (usage vs
  300/day) — whichever provider is active.
- Google AI Studio → Rate Limit page (Gemini quota vs the project's
  daily limit; 429s surface as manual-review backlog, not as a
  health failure).

## 4. Alerting (what exists, what does not)

- **What exists today:** nothing automatic. No cron, no webhook, no
  external pinger, no error-reporting service is wired in this
  codebase. The email worker is triggered fire-and-forget after an
  admin decision plus a manual admin drain action — that is a
  delivery mechanism, not an alert.
- **What that means in practice:** an outage is discovered when a
  user reports it, when the owner checks the health endpoint, or
  when the daily SQL checks (§3d) show a stuck queue. Say so
  plainly to the owner; do not imply a monitor is watching.
- **Cheap, free options if the owner wants alerting later** (all
  P1, none required for launch, none wired now):
  - A free external uptime monitor (e.g. UptimeRobot free tier)
    hitting the health URL and emailing the owner on non-200 /
    `status: "down"`. The health endpoint is public precisely so
    this works.
  - A Cloudflare billing alert (P1-2 in ACCESS_REQUIREMENTS) for R2.
  - The Neon console's own usage emails (if Neon offers them on the
    free tier at the time — confirm in the console, do not assume).
- **What NOT to do:** do not add a paid error-reporting or APM
  service (Sentry, Datadog, etc.) without the owner's explicit
  approval for that spend, and do not add a Worker cron trigger
  without a design note — Workers free tier cron exists, but this
  project has deliberately not relied on it (the outbox worker's
  header documents why), and adding one changes the deployment
  surface.

## 6. Option 3 deployment (2026-11-29): Render + Workers reverse proxy

The production shape changed 2026-11-29 (owner decision): the app runs
on **Render Free** (`uniconnect-ur0m.onrender.com`, node-server build)
behind a **Cloudflare Workers reverse proxy** that serves the public
origin `https://uniconnect.tahmidanwarmubin.workers.dev/` (see
`render.yaml`, `proxy/worker.ts`). The database is Supabase Postgres
(one project `bvpejiepcxbmapgjyoyu`); Neon is no longer used — §3b and
§7a's Neon console/pooling notes are superseded (use the Supabase
dashboard → Database / Table Editor for the equivalent checks, and the
Supabase project usage page for storage/DB size vs the 500 MB / 1 GB
free caps). The Worker Metrics notes in §3c still apply to the proxy
Worker itself (100,000 requests/day free cap).

### What to monitor

- **Monitor the PUBLIC URL, not the Render URL:**
  `https://uniconnect.tahmidanwarmubin.workers.dev/api/health`.
  Pinging the public URL proves the proxy AND the Render service AND
  the database probe in one check; pinging the Render URL directly
  would miss a proxy outage.
- **Owner step — UptimeRobot free (not yet configured):** create one
  HTTP(S) monitor for the URL above, interval **5 minutes**, alert
  when the monitor is down. A plain up/down check on HTTP status is
  enough: the endpoint returns **200 only for `status: "ok"`** and
  **503 for `degraded`/`down`** by design (§2), so any non-200 is an
  incident. No keyword check is needed. UptimeRobot free sends the
  alert by email.
- **What the monitor cannot see:** the same blind spots as §3a (quota
  exhaustion that has not yet broken a probe, Gemini 429s surfacing as
  manual-review backlog, email delivery failures after provider
  acceptance), plus Render sleep itself — the monitor's pings are
  what keep the service awake (see below).

### The 750 free-instance-hours tension (state it honestly)

Render Free gives **750 instance-hours per month** and spins a service
down after ~15 minutes idle. A monitor pinging every 5 minutes keeps
the service awake around the clock: 24 h × 30 days = **720 hours**,
24 h × 31 days = **744 hours** — nearly the whole monthly allowance
for one always-awake service, leaving almost nothing for a second
service or for overruns. That is the price of "always awake" on the
free tier, and it is a deliberate trade-off, not a free lunch:

- With the monitor: first-visitor slowness/502s after idle go away,
  but the allowance is nearly exhausted every month. If Render
  suspends the service for exceeding the allowance, the site is down
  until the next month (or an owner-approved upgrade).
- Without the monitor: the allowance is barely touched, but the
  service sleeps after 15 idle minutes and the first visitor after
  idle waits ~1 minute for the wake (or sees a 502 from the proxy's
  fetch timeout — the proxy returns its own 502 page while Render
  wakes; a retry a minute later succeeds).

Render's own position: free instances are **not intended for
production use**. This deployment is a $0 staging-grade setup, not a
production SLA — say so plainly. The owner decides whether the
always-awake trade-off is worth it; the monitor is an owner step
precisely because it spends the allowance.

## 7. Incident response (first 15 minutes)

1. Open the health report. `down` → database (§7a). `degraded` →
   read the failing check's `detail` — it names the missing config.
2. Check the Cloudflare Worker Metrics tab (is the Worker itself
   serving? Error 1027 = quota; 1101 = CPU) and the Neon Monitoring
   page (is compute suspended?).
3. Check the outbox SQL (§3d) — mail stuck in `queued`/`failed` is
   the most common "the app works but users hear nothing" failure.
4. Do not restart, redeploy, rotate a secret, or touch the database
   as a first step. The most common causes are configuration
   (a missing/rotated secret) and quota (Neon suspended, Resend/Brevo
   daily cap, Gemini 429) — all diagnosed from the checks above.
5. Record the incident: time, health report, what changed last
   (deploy SHA, secret rotation, provider change), and the fix. The
   audit trail is for user actions; the incident record is for
   operations.

### 7a. Database down — decision tree

- Health says `database: error` + Neon console shows compute
  **suspended** → quota exhaustion. Wait for the next billing period
  or owner-approved upgrade. Do not recreate the project.
- Health says `database: error` + Neon console shows compute awake
  → check `DATABASE_URL` (Worker secret present? pooled endpoint?
  `sslmode=require`?) and whether the last deploy changed anything
  about connections. Note: `src/lib/db.ts` creates a `pg` Pool with
  **no explicit limits** (default max 10 per isolate) and
  `src/lib/auth/server.ts` creates a **second** Pool for Better Auth
  — Workers isolates are per-request, so connection fan-out against
  Neon's free-tier connection limit is a known risk (see
  `docs/BACKUP_RECOVERY.md` §7 and the Stream D report). If
  connection exhaustion is suspected, the mitigation is the pooled
  endpoint (already required) plus pool sizing — a code change for a
  later stream, not an incident-time edit.
- Health says `database: ok` but users report errors → the DB is
  fine; look at the Worker logs and the failing check in the report
  (storage/email/Gemini/auth).

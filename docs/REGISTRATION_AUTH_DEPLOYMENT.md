# UniConnect — Registration/Auth Deployment Runbook (Vercel Hobby, $0)

> Milestone: registration, ID verification and authentication through a
> working deployment. Scope is ONLY that flow (G2/G3 student-portal and
> non-review admin features are out of scope).
>
> **Deployment target (decided 2026-11-28, Worker 2 research): Vercel Hobby
> ($0) — primary. Render Free ($0) — fallback. Workers is NOT the target
> for this milestone** (Workers Free cannot run scrypt auth: 10 ms CPU
> budget vs ~66–112 ms measured; Workers Paid $5/mo is the paid fallback,
> not activated, owner decision required).
>
> **Nothing in this runbook is live.** No deploy has been performed, no
> cloud resource has been created or changed, no secret has been set, no
> billing has been enabled, nothing has been committed or pushed. HEAD is
> `1ae2b8205c34326fb6b2ece2bbb97e4e016348b4` (2026-11-15); the working copy
> has 133 status lines at the end of this pass (130 at the start, +2 new
> config files from this pass, +1 e2e harness file landed by a concurrent
> worker during this pass — see §1).
>
> Read with: `/tmp/mmvc_verify/architecture-research.md` (Worker 2's
> free-architecture research — the evidence for the Vercel choice),
> `docs/CLOUD_DEPLOYMENT_RUNBOOK.md` (the OLD Workers runbook — kept for
> a Workers return; its sections are lettered (a)–(l)), `.env.example`
> (the full env-var list), `docs/SECURITY_FIXES_ROUND2.md` §1 (the
> Cloudflare WAF rule specs).

## 0. The decision in one paragraph

The whole app (static + server, single origin) moves to **Vercel Hobby**
because it is the only candidate that is $0 with no card on file, never
bills (Hobby cannot purchase additional usage), runs full Node.js with no
per-request CPU wall (300 s max duration; scrypt ~66–112 ms is trivial),
keeps Better Auth cookies same-origin, and serves static + server in one
deployment. **Render Free** is the fallback (same shape, but sleeps after
15 min idle and takes ~1 min to wake). A split design (Workers static +
auth on a Node host) was rejected — cross-origin cookies break the
session and it buys nothing. This is a **staging / early-launch**
architecture, not a certified production home: Vercel Hobby's
non-commercial eligibility for an institutional student platform is
**unverified** (see §13), and Hobby pauses the project when a cap is hit.
The verdict is in §14.

## 1. Local verification — do this first, before any dashboard step

Run from `~/workspace/uniconnect`. All of these were run 2026-11-28
during this pass (Worker 5) with the results shown; re-run them after
any further change and record the exact output.

```bash
npx tsc --noEmit
# Expected: exit 0. (Observed 2026-11-28: exit 0.)

node --experimental-strip-types --test 'src/**/*.test.ts'
# Expected: every test passes. (Observed 2026-11-28: 677/677 pass,
# 170 suites, 0 fail — including the concurrent worker's e2e harness
# and this pass's 2 new Gemini model tests.)

node --experimental-strip-types --test src/lib/verification/gemini.test.ts src/lib/verification/verify-id.test.ts
# Expected: pass. (Observed 2026-11-28: 50/50, including 2 new tests
# pinning GEMINI_MODEL = "gemini-3.5-flash-lite" and the absence of
# deprecated sampling parameters.)

node scripts/validate-migrations.mjs
# Expected: all checks passed.

# Vercel-preset build proof (NOT `npm run build` — that also runs
# db:migrate against Neon, which needs DATABASE_URL):
PATH="$PWD/node_modules/.bin:$PATH" node scripts/with-app-env.mjs vite build
# Expected: exit 0, "Generated .vercel/output/nitro.json".
# Observed 2026-11-28: exit 0, built in ~2 s. Then REMOVE the artefacts:
rm -rf .vercel .output .wrangler
```

**What the 2026-11-28 build proved (read from the actual output, not
assumed):**

- Output is `.vercel/output/` (Build Output API), NOT `.output/` — so
  `wrangler.jsonc`'s `main: ./.output/server/index.mjs` points at a path
  the Vercel build does not produce. That is why `npm run deploy` is
  now a guard that refuses (see §4).
- Server function is `.vercel/output/functions/__server.func/` with
  `.vc-config.json`: `handler: index.mjs`, `launcherType: Nodejs`,
  `maxDuration: 300`, `runtime: nodejs24.x`. The 300 s ceiling covers
  the worst-case registration request (Gemini 30 s × 3 attempts with
  up-to-60 s `Retry-After` sleeps ≈ 210 s + overhead).
- `.vercel/output/config.json` has **no `crons` key** — the removed
  `*/10 * * * *` schedule is truly gone from the build, so it cannot
  fail the Hobby deploy. Routes are: static `/assets/*` (immutable
  cache), `filesystem`, catch-all `/(.*)` → `/__server`.
- `serverDir: "./server"` still works under the vercel preset: the
  built server bundle contains the security-headers middleware, the
  PWA (`grok-pwa`) middleware and the install page — nothing was
  silently unwired.
- No `/_vercel/cron` handler is registered (0 matches in the bundle):
  the Nitro cron handler is only added when `scheduledTasks` exist.
- `nitro.json` records `preset: vercel`, `serverEntry:
  functions/__server.func/index.mjs`, and the CLI deploy command
  `npx vercel deploy --prebuilt`.

**Note on the full-suite count:** a concurrent worker landed
`src/lib/e2e/registration-auth.e2e.test.ts` (41,956 bytes, 15:39 on
2026-11-28, during this pass's build) — a handler-level e2e harness
against real PGLite. It is NOT this pass's file; it is preserved
untouched. The full `src/**/*.test.ts` glob now includes it. If it
fails when you run the suite, check whether the failure is in that
file before treating it as a regression from this pass.

**Pre-existing failures (not this pass's):** the `scripts` suite
(`npm run test:scripts`) has 8 pre-existing template-guard failures
from before this milestone, and ESLint reports errors in pre-existing
scaffold UI files. Do not "fix" them by weakening tests. `npx eslint`
on this pass's changed files must be 0 errors (verified in §1's
per-stage record in the delivery handoff).

## 2. Host account / setup (Vercel)

1. Create (or sign in to) a Vercel account. Hobby plan ($0). **Do not
   add a payment method.** Hobby cannot purchase additional usage, so
   there is no card to be billed — that is the never-bills guarantee
   (Vercel pricing FAQ, fetched 2026-11-28 by Worker 2).
2. Import the GitHub repo `Mubin-0xC7DFC8C3C4/uniconnect`.
   **Commit first?** Vercel Git integration deploys from the repo, so
   it can only deploy committed code — and this tree is uncommitted
   (HEAD `1ae2b820`, 133 status lines). Nothing has been committed or
   pushed in this pass, per the standing rule. Two paths:
   - **(a) Steady state (recommended once the owner approves a commit
     + push):** Git integration, Production Branch `main`, Framework
     Preset as detected (Vite), Build Command `npm run build`, Output
     Directory — leave as detected; do NOT override it. The Nitro
     vercel preset writes `.vercel/output` (Build Output API), which
     Vercel consumes. If the first deploy serves a blank/404 app,
     check the build log for `Generated .vercel/output/nitro.json`
     and the deployment's Functions tab for `__server`.
   - **(b) First staging look without committing:** `npx vercel --prod`
     from the working copy (Vercel CLI). This uploads the working
     directory including uncommitted files. It proves the deploy shape
     before the owner decides on commit/push. The `nitro.json` in the
     build output also records the CLI path: `npx vercel deploy
     --prebuilt` after a local build.
3. Function region: `vercel.json` pins `regions: ["sin1"]`
   (Singapore — closest to Sylhet and to the Neon region below).
   Hobby allows exactly 1 function region. Verify in the dashboard
   after the first deploy that functions run in `sin1` (response
   header `x-vercel-id` shows the executing region as the last code
   before the request ID). If the dashboard shows a different region,
   the `vercel.json` value wins over the dashboard setting — fix the
   file, not the dashboard.
4. **Do NOT run `npm run deploy`.** It used to be
   `npm run build && wrangler deploy`; it is now a guard that prints
   a refusal and exits 1. `wrangler.jsonc` is kept intact only for a
   possible Workers return (see §4).

## 3. Environment variables (Vercel dashboard)

Project → Settings → Environment Variables. Scope every variable to
**Production** at minimum (Preview too if branch deploys are used).
Secrets are marked sensitive in the dashboard; never paste a value in
chat, in a file, or in a ticket.

| Variable | Kind | Value / source |
| --- | --- | --- |
| `VITE_AUTH_ENABLED` | Build-time (baked by Vite) | `true`. Must be set BEFORE the build; changing it needs a rebuild. |
| `VITE_DEMO_DATA` | Build-time | `false`. Never `true` on a deployment with real students. |
| `NODE_ENV` | Plain | `production`. **Set it explicitly** — Vercel does NOT auto-set `NODE_ENV` (its official system-env-vars page lists no `NODE_ENV`; verified 2026-11-28). The code has a backstop (unset `NODE_ENV` + production build = production), but do not rely on it. |
| `DATABASE_URL` | Secret | Neon pooled connection string (see §15 Bangla checklist, Neon). Needed at BUILD time too: `npm run build` runs `db:migrate` against Neon during the Vercel build. |
| `BETTER_AUTH_SECRET` | Secret | Generate once: `openssl rand -base64 32`. Never reuse, never commit. |
| `BETTER_AUTH_URL` | Plain | **The new public origin** — `https://<project>.vercel.app` (or the custom domain once added). Never the old Workers URL. Better Auth uses it for `baseURL` and `trustedOrigins`. |
| `APP_BASE_URL` | Plain | Same public origin as `BETTER_AUTH_URL` (email links fall back to it). |
| `GEMINI_API_KEY` | Secret | AI Studio key, no billing account (see §15, Gemini). Model is `gemini-3.5-flash-lite` (see §12). |
| `EMAIL_PROVIDER` | Plain | `resend` OR `brevo` (pick ONE). |
| `EMAIL_FROM` | Plain | Verified sender, e.g. `UniConnect <noreply@example.com>`. Must be verified with the provider first. |
| `RESEND_API_KEY` | Secret | Only if `EMAIL_PROVIDER=resend`. |
| `BREVO_API_KEY` | Secret | Only if `EMAIL_PROVIDER=brevo`. |
| `SUPABASE_URL` | Plain | `https://bvpejiepcxbmapgjyoyu.supabase.co` (owner-confirmed project URL). |
| `SUPABASE_STORAGE_BUCKET` | Plain | `student-id-images` (bucket already exists). |
| `SUPABASE_SECRET_KEY` | Secret | The `sb_secret_` key. Dashboard only. Sent on the `apikey` header only, never as `Authorization: Bearer`. No anon key, no `VITE_*` Supabase var anywhere. |
| `STORAGE_DRIVER` | Plain | `supabase`. |
| `GROK_*` | — | **Do NOT set.** Grok auth was removed 2026-11-28; the code warns and ignores these. |
| `R2_*` | — | Do not set. R2 is not the production plan. |

Vars that change value on the new host (vs the Workers plan):
`BETTER_AUTH_URL` and `APP_BASE_URL` (new public origin), and the
hosting of the plain Supabase vars (Vercel dashboard instead of
`wrangler.jsonc [vars]`). Everything else keeps its name and meaning.

## 4. Config files and their purpose

| File | Purpose | Status |
| --- | --- | --- |
| `vite.config.ts` | Nitro preset switched `cloudflare_module` → **`vercel`**; `serverDir: "./server"` kept (verified working in the build, §1); `vercel.functions.maxDuration: 300` added; the Workers-only block removed (`cloudflare.deployConfig`, `scheduledTasks`, `experimental.tasks`, `tasks["outbox:drain"]`). Why the removal is required, not cosmetic: installed Nitro 3.0.260610-beta's vercel preset emits any `scheduledTasks` schedule into the build output's `config.json` `crons`, and Vercel Hobby rejects any cron more frequent than once/day at deploy time. `tasks/outbox-drain.ts` is kept (unused on Vercel) for a Workers return. | Changed this pass |
| `vercel.json` (new) | Two keys only. `crons: [{ path: "/api/health", schedule: "0 3 * * *" }]` — the once-daily outbox-drain safety net (Hobby minimum is once/day; hits the public health route, which triggers the opportunistic drain — see §8). `regions: ["sin1"]` — function region pin. No `functions`/`maxDuration` here: the Nitro preset writes `maxDuration` into the built `.vc-config.json` instead (verified §1). No `buildCommand`/`outputDirectory` here: the defaults apply and the Build Output API output (`.vercel/output`) is what Vercel consumes. | Created this pass |
| `render.yaml` (new) | Render Free **fallback only**. Do not use while Vercel is the chosen path (it would provision a second live copy against the same Neon DB + Supabase bucket). Documents the Render service shape (build `npm run build`, start `node .output/server/index.mjs`, health check `/api/health`) and the full env-var list. **Critical:** the Render path requires changing the Nitro preset in `vite.config.ts` to `"node-server"` first — the preset is hardcoded in config and Nitro resolves config > `NITRO_PRESET` env > auto-detect, so an env var alone cannot switch it (verified in installed Nitro source). | Created this pass |
| `wrangler.jsonc` | **UNCHANGED and intact** — kept for a possible return to Workers Paid. It is inert on Vercel (only Wrangler reads it). Note its `main`/`assets` paths (`./.output/...`) do not exist after a Vercel build (§1); that is expected, not a bug. | Unchanged |
| `package.json` | `deploy` script replaced by a guard: prints a refusal and exits 1 (it used to run `wrangler deploy`; running it against a Vercel-shaped build would be wrong). `start` script added: `node .output/server/index.mjs` (Render fallback only; Vercel needs no start command — it runs the Nitro output as functions). `build` unchanged: `vite build && npm run db:migrate` (migrations run at build time on Vercel — see §3, `DATABASE_URL`). | Changed this pass |
| `.env.example` | Parity checked 2026-11-28: all 16 vars the new deployment needs are present with correct names/semantics (see §3 table). Updated this pass: deployment-target header (Vercel Hobby $0; Workers Paid is now the fallback, not required), Gemini model name, `NODE_ENV` Vercel note, `BETTER_AUTH_URL`/`APP_BASE_URL` origin note, Supabase vars' Vercel-dashboard notes. No values added — placeholders only, as before. | Changed this pass |
| `tasks/outbox-drain.ts` | Kept, unused on Vercel. The Workers Cron Trigger handler; revived automatically if the owner returns to Workers (re-add the `tasks`/`scheduledTasks` block to `vite.config.ts`). | Unchanged |

## 5. Build

- **Vercel Git integration:** push → Vercel runs `npm run build`
  (`vite build && npm run db:migrate`). The build needs `DATABASE_URL`
  (Production scope — Vercel exposes env vars at build time) so the
  migrate step can apply migrations 0001–0005 to Neon, and
  `VITE_AUTH_ENABLED=true` / `VITE_DEMO_DATA=false` set before the
  build (they are baked in by Vite). A failed migrate fails the deploy
  — that is the tripwire working, not a Vercel problem. Check the build
  log for `Generated .vercel/output/nitro.json` and for the absence of
  any `crons` in the generated config.
- **Vercel CLI:** `npx vercel --prod` from the working copy, or build
  locally first (`PATH="$PWD/node_modules/.bin:$PATH" node
  scripts/with-app-env.mjs vite build`, then `npx vercel deploy
  --prebuilt --prod`). The local build does NOT run migrations — run
  `npm run db:migrate` separately with the real `DATABASE_URL` if the
  CLI path is used (never against a database you cannot rebuild).
- **What is NOT the build:** `npm run deploy` (guard, refuses),
  `wrangler deploy` (Workers path, retired for this milestone),
  `vite build` run bare without the `with-app-env` wrapper in CI
  (the wrapper only matters when `.grok/app-env.json` exists; on
  Vercel it does not, and dashboard env vars win anyway).

## 6. Deploy

1. Set all env vars in §3 first (a deploy without `DATABASE_URL` /
   `BETTER_AUTH_SECRET` / `GEMINI_API_KEY` builds but serves a
   degraded app — health will report `degraded`, and registration
   will fail closed).
2. Deploy via Git integration (push to `main`) or CLI (§2).
3. Confirm the deployment's Functions tab shows the `__server`
   function, and the deployment logs show no error.
4. Open `https://<project>.vercel.app/` — the landing page must load
   over HTTPS with no console errors.
5. Do NOT create a second deployment (Render) against the same
   database unless the owner has explicitly switched the fallback on
   — two live copies share one Neon DB and one Supabase bucket.

## 7. WAF / rate limiting — the deploy-time step (do not skip)

This is the step Worker 1 found missing from the deployment docs.
There are two layers; neither alone is enough in production.

### 7a. App-level limiters (already in code, tested locally)

In-process counters in `src/lib/rate-limit.server.ts` (+ OTP limits in
`src/lib/registration/signup-otp.server.ts` / password-reset): registration
5/IP/hr + 3/email/hr; OTP verify 20/IP/hr; status token 60/IP/hr; login
10/IP/15min + 5/email/15min. **On Vercel these are per-function-instance
and reset on cold start** — a distributed attack bypasses them exactly
as it bypassed the per-isolate counters on Workers. That is SEC-32,
still open (see §11). They are the last line, not the backstop.

### 7b. Vercel Firewall — the deploy-time equivalent (Hobby)

Verified from Vercel's official WAF Rate Limiting docs, fetched
2026-11-28 (https://vercel.com/docs/vercel-firewall/rate-limiting):

- "WAF Rate Limiting is available on all plans."
- **Hobby: exactly 1 rate-limiting rule per project**, within a total
  of 3 custom firewall rules. Counting keys: IP, JA4 Digest. Algorithm:
  fixed window. Window: 10 s–10 min. Included: 1,000,000 allowed
  requests. Counters are **per-region** (we run 1 region, `sin1`, so
  per-region ≈ global here). Creating the first rule shows a "Rate
  Limiting Pricing" dialog — read it at creation time; the official
  page does not state a per-million price, so do not quote one.
- Because Hobby allows only ONE rule, the two Cloudflare rules below
  collapse into ONE Vercel rule with two OR condition groups sharing
  one threshold. That is stricter than Cloudflare's two independent
  10/min budgets, and still far above legitimate use (one registration
  is a single POST; status polling and queue reads are GETs).

Create in the Vercel dashboard → project → **Firewall** → **Configure**
→ **+ New Rule**:

- **Rule name:** `uniconnect-auth-rate-limit`
- **Condition group 1 (OR):** Request Path Equals
  `/api/auth/sign-in/email` AND Method Equals `POST`
- **Condition group 2 (OR):** Request Path Starts with `/_serverFn/`
  AND Method Equals `POST`
- **Action:** Rate Limit — Fixed Window, 60 s, 10 requests, keyed by IP,
  response **429 Too Many Requests**
- **Publish** (Review Changes → Publish) and confirm the rule is active
  on the production deployment.

Scope notes (same reasoning as the Cloudflare rules):

- The rule covers ALL server-function POSTs (`/_serverFn/`), not
  registration alone — legitimate interactive use is a handful of
  POSTs per minute per IP, so 10/min stays far above real use while
  bounding floods. Admin writes share the prefix and are likewise far
  below the limit in normal use.
- The per-email caps (registration 3/hr, login 5/15min) cannot be
  expressed in the firewall (it cannot inspect a multipart body), so
  the app-level limiter remains the only per-email control.
- **Staging proof:** hammer the login endpoint from one IP (6th
  attempt in 15 min → app-level 429 `RATE_LIMITED`; 11th POST in a
  minute → firewall 429) and confirm a legitimate login from another
  IP still succeeds (see §9, step 9).

### 7c. Cloudflare WAF rules — ONLY if the owner returns to Workers

Do NOT create these on the Vercel path (there is no Cloudflare in
front of it). They are recorded here so a Workers return does not lose
them. Spec from `docs/SECURITY_FIXES_ROUND2.md` §1 (Stream D):

- **Rule 1 — login:** name `uniconnect-login-rate-limit`; Cloudflare
  dashboard → Security → WAF → Rate limiting rules; expression
  `(http.request.uri.path eq "/api/auth/sign-in/email" and
  http.request.method eq "POST")`; characteristics IP; 10 requests per
  1 minute; mitigation Block for 10 minutes (or Managed Challenge).
- **Rule 2 — registration (Worker 3):** name
  `uniconnect-registration-rate-limit`; same location; expression
  `(http.request.uri.path starts_with "/_serverFn/" and
  http.request.method eq "POST")`; characteristics IP; 10 requests per
  1 minute; mitigation Block for 10 minutes (or Managed Challenge).
  The `/_serverFn/` prefix is the framework's default server-function
  base (verified against the installed framework; no custom
  `serverFns.base` is configured) — re-check it after any TanStack
  Start upgrade, because a narrower per-function rule would be fragile
  across builds.
- Alternative if rate-limiting rules are unavailable on the plan: a WAF
  custom rule with the same expression and Block action, plus the
  app-level limiter as the only rate-based layer.

The old Workers runbook (`docs/CLOUD_DEPLOYMENT_RUNBOOK.md`) has NO WAF
step — that was the stale-doc gap. `docs/CLOUD_MIGRATION_STATUS.md:65`
(row 11) previously cited a non-existent "Runbook §11"; it now cites
Runbook (k) for the negative tests and `docs/SECURITY_FIXES_ROUND2.md`
§1 for the rule spec.

## 8. What breaks / changes vs the Workers setup

| Area | Workers (old) | Vercel Hobby (new) | Consequence |
| --- | --- | --- | --- |
| Outbox-drain cron | `*/10 * * * *` Nitro scheduled task → Workers Cron Trigger | **Cannot exist.** Hobby minimum is once/day; a more frequent expression fails the deploy ("Hobby accounts are limited to daily cron jobs" — official cron docs, fetched 2026-11-28). The Nitro vercel preset would have emitted the 10-min schedule into the build output — it was removed from `vite.config.ts` for exactly this reason. | The **opportunistic drain is now primary**: `GET /api/health` triggers `maybeDrainOutboxOpportunistically` (≤1 attempt per 5 min per instance, non-blocking, best-effort, never double-sends — `FOR UPDATE SKIP LOCKED` claim). Plus a **once-daily cron safety net** in `vercel.json` (`0 3 * * *` → `/api/health`; Hobby timing precision is per-hour, so it fires 03:00–03:59 UTC). Plus the admin's manual "Send queued emails". Staging must prove a decision email leaves the outbox with no cron running except the daily one (§9 step 5). |
| `waitUntil` | Worker's `ExecutionContext.waitUntil` plumbed via `waitUntilMiddleware` | **Gone — `null` on Vercel/Render.** Verified in code: `getRequestWaitUntil` returns `null` when the Request has no `waitUntil` (`src/lib/email-worker.server.ts`), and `drainOutboxInBackground` treats a missing `waitUntil` as plain fire-and-forget (`if (opts.waitUntil) { opts.waitUntil(settled); }`). | **Registration latency is NOT affected:** OTP emails (signup + password-reset) are sent DIRECTLY and `await`ed inside the request (`await emailPort.send(...)` — `signup-otp.server.ts:330`, `password-reset.server.ts:287`), never via the outbox. What changes is **decision-email latency**: after an admin approve/reject, the drain starts but the function may freeze when the response completes, cutting the drain short. The row stays `queued` and is retried by the next opportunistic drain / daily cron / manual drain — delivery delayed, never lost. Measure decide→inbox latency in staging (§9 step 5) and record it; if it is routinely >1 hour, that is a finding, not a surprise. |
| Rate limits | Per-isolate in-memory counters | Per-function-instance counters, reset on cold start | Same weakness, different shape (SEC-32, §11). The Vercel Firewall rule (§7b) is the real backstop. |
| `server/` middleware | Nitro `serverDir` auto-registration on Workers | Same mechanism, verified in the local Vercel build (§1: security-headers, PWA, install page all in the bundle) | No change. |
| Static assets | Free / unlimited on Workers | Count against 1M CDN requests + 100 GB transfer/mo (ample at launch scale) | No change at launch scale; watch the usage dashboard. |
| Cold start | Workers isolates start in ~ms | Functions cold-start in ~hundreds of ms to ~3 s (third-party measurement; not verified for this bundle) | First login/registration after idle takes ~1–3 s, not ~60 s (Render). Acceptable; measure in staging. |
| Observability | Workers logs | **Vercel runtime logs retained 1 hour on Hobby** (official limits page) | Do not rely on dashboard log history for debugging. `GET /api/health` is the primary probe. |
| `NODE_ENV` | From `wrangler.jsonc [vars]` | Set explicitly in the dashboard (§3). Vercel does NOT auto-set it. Backstop (unset + production build = production) still applies. | No code change. |
| Build output | `.output/` (wrangler `main`) | `.vercel/output/` (Build Output API) | `wrangler.jsonc` paths are stale for this build — expected; `npm run deploy` guard exists for this reason. |
| Deploys / secrets / domains / rollbacks | Wrangler / Cloudflare dashboard | Vercel dashboard / CLI | The Render deploy-watch script and Workers monitoring do not apply. |
| What does NOT change | — | Better Auth + scrypt (unchanged, now with real CPU headroom); Neon via HTTP driver + the two bounded `pg` pools (on Vercel serverless, pools are created per cold start — keep them small as they already are, and watch Neon connection counts in staging); Supabase Storage REST; Gemini REST; HTTPS email APIs; the registration/OTP/verification flows; all fail-closed behaviour (PGLite refusal, local-storage refusal, log-only-email refusal). | — |

## 9. Staged live verification — in order, with synthetic data only

Never use a real student ID card or a real student's details. Use a
synthetic identity (invented name, invented MU-format ID, a drawn /
generated test card image — never a photo of a real card). Each step
must pass before the next starts; record the observed result, not the
expected one.

1. **Health.** `GET https://<project>.vercel.app/api/health` → expect
   HTTP 200 with `status: "ok"`. Any `degraded`/`down` (503) is a STOP:
   read the report body — it names the unconfigured service. Also
   confirm the response carries no secret value.
2. **Synthetic registration.** Submit a full registration (synthetic
   identity, front+back test images) → expect the request created and
   `pending_review` (or auto-verified — see step 3). Confirm the images
   landed in Supabase (private bucket; NOT publicly reachable — try
   the object URL unauthenticated, expect denied) and the rows exist in
   Neon (`id_documents` carries key/size/SHA-256 only).
3. **Gemini on the synthetic card.** With `GEMINI_API_KEY` set, the
   registration's verification call must run against
   `gemini-3.5-flash-lite` (new model — see §12) and return a verdict
   or fail closed to `pending_review`. Then remove the key (or set a
   bad one) and repeat: expect HTTP 503 `VERIFICATION_UNAVAILABLE`
   and the request staying `pending_review` — never auto-verified.
   Record the verdict, the latency, and whether the structured JSON
   parsed cleanly. **This is the first live call the new model has
   ever had from this repo — its verdict quality is unverified until
   this step.**
4. **Email OTP.** Request the signup OTP → expect the code in the
   synthetic inbox (a provider-accepted message ID is NOT inbox
   proof). Enter it → expect `emailVerified` set. Also test a wrong
   code → expect the same 400 `OTP_INVALID_OR_EXPIRED` (no
   enumeration), and 6 wrong guesses → attempts exhausted.
5. **Admin approve + inbox email.** As the bootstrapped admin, approve
   the synthetic request → expect the approval email in the synthetic
   inbox. **Measure decide→inbox latency** and record it (see §8,
   `waitUntil` row). Confirm the email left the outbox with no manual
   drain and no cron running except the daily one. If it has not
   arrived in 1 hour, trigger `GET /api/health` once and re-check;
   if it still has not arrived, that is a staging failure to
   investigate, not a "wait longer" case.
6. **Second-device login.** Sign in as the approved synthetic student
   on a second device/browser profile → expect the session to persist
   across a refresh and a second request (proves same-origin cookies
   on the full move). Sign out on one device → expect the session gone
   there and (after refresh) on the other.
7. **Rejection + resubmit.** As admin, reject a second synthetic
   request with a reason → expect the rejection email + the status
   page showing the reason. Resubmit with corrected documents via the
   resubmission flow → expect a new pending request (not a duplicate
   error), and the old decision trail preserved.
8. **Forgot-password OTP.** Request a password-reset OTP for the
   synthetic account → expect the code in the inbox; reset the
   password → expect login with the new password and the old sessions
   revoked. A reset for a non-existent email must not reveal whether
   the account exists.
9. **Negative tests.** (a) Over-limit registration from one IP (6th in
   an hour) → app-level 429. (b) 11 login POSTs in a minute from one
   IP → Vercel Firewall 429; a legitimate login from another IP still
   succeeds. (c) Cross-site POST to a registration endpoint (wrong
   Origin) → CSRF 403. (d) Signed-out visitor opens `/admin` and a
   student page → redirected to `/login`. (e) Suspended synthetic
   student calls a student API → 403 (SEC-33). (f) Two concurrent
   terminal status-token reads → only one consumes (SEC-30).
10. **Usage check.** After the burst, open the Vercel usage dashboard:
    function invocations, Fluid Active CPU (4 hr/mo) and provisioned
    memory (360 GB-hr/mo) must be far inside the caps. Record the
    numbers.

## 10. Staging acceptance criteria

All of §9 steps 1–10 pass with observed results recorded. In
particular: health `ok`; synthetic registration → review → approval
with a real inbox email; Gemini runs (or fails closed) on the new
model; second-device login persists; rejection + resubmit works;
forgot-password OTP works; the Firewall rule blocks a flood while
legitimate logins succeed; decision-email latency is measured and
acceptable; usage is far inside Hobby caps. **Anything not observed
is not "passed".** A successful build, a green typecheck, or a passing
unit suite is not staging acceptance.

## 11. Rollback

- **Bad deploy:** Vercel dashboard → Deployments → the previous
  deployment → Promote to Production (or `vercel promote <url>`).
  No data migration is undone by this — the database is Neon, not the
  deployment.
- **Bad env var:** change the value in Project → Settings →
  Environment Variables and redeploy (env changes need a redeploy to
  take effect for build-time vars; runtime vars apply on the next
  function start, but redeploy to be sure).
- **Bad migration:** migrations run at build time; a bad migration
  fails the build before anything is live. If a migration already
  applied to Neon and must be reverted, restore from the pre-deploy
  `pg_dump` into a scratch Neon branch first and prove the restore
  (`docs/BACKUP_RECOVERY.md`) — never hand-edit the production Neon
  database.
- **Abandon Vercel:** the Workers return path is `wrangler.jsonc`
  (intact) + the `cloudflare_module` preset in git history; the Render
  fallback is `render.yaml` + the one-line preset change (§4). Either
  switch is a deliberate owner decision, not an emergency action —
  a Vercel rollback (previous deployment) is always faster.
- **SEC-32 (rate-limit) note:** the in-process limiters are per
  function-instance on Vercel and reset on cold start; a distributed
  attack (many IPs, or one IP spread across many cold starts) bypasses
  them. The Vercel Firewall rule (§7b) is the deploy-time backstop
  for per-IP floods; per-email abuse is bounded only by the app-level
  DB-backed caps (registration 3/email/hr, OTP 5/email/hr). A
  DB-backed limiter is future work for a production decision — it is
  NOT built in this milestone, and this runbook does not claim
  otherwise.

## 12. Gemini model change — verified record

**Claim (Worker 2):** Google's official pricing page says
`gemini-2.5-flash` is deprecated and requests auto-route to
`gemini-3.5-flash-lite` from 2026-12-01. **CONFIRMED by Worker 5
(re-fetched 2026-11-28).** Exact wording from the official pricing
page (https://ai.google.dev/gemini-api/docs/pricing, § Gemini 2.5
Flash):

> "Gemini 2.5 Flash (`gemini-2.5-flash`) is deprecated and is no longer
> available to select in Google AI Studio. Effective December 1, 2026,
> all API requests to `gemini-2.5-flash` will automatically route to
> Gemini 3.5 Flash-Lite (`gemini-3.5-flash-lite`) and be billed at
> Gemini 3.5 Flash-Lite rates."

The deprecations page
(https://ai.google.dev/gemini-api/docs/deprecations#gemini-2.5-flash-models)
says the same, lists shutdown date 2026-12-01 and recommended
replacement `gemini-3.5-flash-lite`, and adds: "Access to the 2.5
models is limited to users who have actively used them in the past" —
so a brand-new API key may not be able to call `gemini-2.5-flash` at
all. `gemini-3.5-flash-lite` is free-tier eligible (input/output "Free
of charge" on the same pricing page) and supports structured outputs
(model page: https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite).
Free-tier submissions may be used by Google to improve its products
("Used to improve our products: Yes" — same as before).

**What changed in code because of it:**

- `src/lib/verification/gemini.server.ts`: `GEMINI_MODEL` is now
  `"gemini-3.5-flash-lite"`; header comment records the deprecation
  with sources.
- `temperature: 0` was REMOVED from `generationConfig`. Google's
  migration guide for Gemini 3.5 Flash-Lite
  (https://ai.google.dev/gemini-api/docs/whats-new-gemini-3.6#api-changes-and-parameter-updates)
  states sampling parameters (`temperature`, `top_p`, `top_k`) are
  deprecated on Gemini 3.x: "The API ignores these parameters and
  returns an error in future model generations. Remove these
  parameters from all requests." The request does not prefill model
  turns (the guide's other breaking change), so nothing else in the
  request shape changed. Determinism now comes from `responseSchema`
  (strict JSON) + the prompt's explicit transcription rules.
- `src/lib/verification/gemini.test.ts`: 2 new tests pin the model
  constant and assert no deprecated sampling parameter is sent
  (50/50 pass with `verify-id.test.ts`, §1).
- Docs updated to the new model name: `.env.example`,
  `docs/FREE_TIER_AND_DEPLOYMENT.md`, `docs/ACCESS_REQUIREMENTS.md`,
  `docs/CLOUD_MIGRATION_STATUS.md`, `docs/CLOUD_DEPLOYMENT_RUNBOOK.md`.
  The dated audit (`docs/audits/UNICONNECT_PRODUCTION_READINESS_AUDIT_2026-11-28.md`)
  was deliberately NOT edited — it is a historical record; the model
  change is recorded here instead.
- **Structured-output behaviour:** the new model supports structured
  outputs per its official model page, and the `responseSchema` +
  `responseMimeType: application/json` contract is unchanged. But the
  new model has NEVER been called live from this repo — its real
  verdict quality, latency and JSON reliability on MU cards are
  **UNVERIFIED** until §9 step 3. The migration guide also notes the
  new model has improved document understanding / structured
  extraction scores vs 2.5 Flash; that is Google's claim, not a
  measurement from this repo. Do not claim the new model verified
  without a live call.

## 13. Known risks carried into staging (do not hide these)

- **Vercel Hobby eligibility — UNVERIFIED.** Hobby is for "personal,
  non-commercial use". UniConnect charges students nothing and
  Metropolitan University is a non-profit educational institution, and
  Vercel community staff have called education/non-profit projects a
  good Hobby fit — but the Fair Use Guidelines page itself was not
  fetched in this pass, and UniConnect is an institutional production
  service, not a personal project. Use Hobby for this milestone
  (staging + early launch) and get an explicit eligibility
  confirmation from Vercel before presenting it as the production
  home. If Vercel says no: Render Free for staging, Workers Paid
  $5/mo for production (§0).
- **Pause-on-cap.** Hobby cannot buy more usage; exhausting
  invocations / provisioned memory / transfer pauses the project
  until the cycle resets. Unlike Render's sleep (self-healing in
  ~1 min), this is an outage until reset. Mitigation: usage dashboard
  checks after every burst (§9 step 10); keep the Gemini call
  timeout-bounded (30 s) so one slow upstream cannot burn provisioned
  memory.
- **Rate limits are weak** (SEC-32, §11). DB-backed limiting is future
  work.
- **Decision-email latency** is best-effort without `waitUntil` (§8).
- **Gemini new-model quality** is unverified until a live call (§12).
- **Logs last 1 hour** on Hobby — debug from the health endpoint and
  reproduction, not from history.
- **No live proof exists yet** for any cloud piece (Neon, Gemini,
  email delivery, Supabase call, deploy). Local verification is not
  live proof.
- **Grok broker secret** still needs broker-side rotation (owner must
  contact the Grok team; removal from source does not purge git
  history). **90-day ID-image retention** is proposed, not approved;
  no purge runs automatically. Both are owner decisions, unchanged by
  this pass.

## 14. Milestone verdict

**NOT production-ready. READY FOR STAGED DEPLOYMENT once the owner
completes the external setup in §15 and §9 passes end to end.**

Reasons it is not production-ready:

1. No live proof exists for anything: no deploy, no Neon database, no
   Gemini call (old or new model), no email delivery, no live Supabase
   call. Local verification (tsc exit 0, tests passing, build exit 0)
   proves the code compiles and its units behave — it does not prove
   the live workflow.
2. Vercel Hobby eligibility for an institutional student platform is
   unverified (§13), and Hobby pauses on cap exhaustion.
3. The new Gemini model's verdict quality on real MU cards is
   unverified until a live call (§12).
4. Rate limiting is per-instance and weak (SEC-32); the Firewall rule
   (§7b) is the only platform backstop and has never been exercised.
5. Decision-email latency without `waitUntil` is unmeasured (§8).
6. The 8 pre-existing `scripts` test failures and the ESLint errors
   in pre-existing scaffold files are still open (documented, not
   hidden).

What IS done (and verified this pass):

- Gemini deprecation confirmed from Google's official pages; model
  constant switched to `gemini-3.5-flash-lite`; deprecated
  `temperature` removed; tests pin both (50/50).
- Vercel deployment config complete and build-proven locally:
  preset switch, `maxDuration: 300`, no cron in build output,
  `serverDir` middleware intact, `.vercel/output` shape confirmed.
- `vercel.json` (daily cron safety net + `sin1` region) and
  `render.yaml` (fallback) created; `wrangler.jsonc` intact;
  `npm run deploy` guarded.
- `.env.example` parity: all 16 vars present, Vercel notes added.
- WAF/rate-limit deploy step documented for Vercel (one Firewall
  rule) and for a Workers return (two Cloudflare rules); stale
  "Runbook §11" fixed.
- SEC-29 (generic duplicate response), SEC-30 (atomic status-token
  consume) and SEC-33 (suspended checks) are present in the tree
  (Worker 3's remediation — verified by grep this pass, not re-tested
  here).
- The full staged verification sequence (§9) and acceptance criteria
  (§10) are written down with the order fixed.

The next move is the owner's: complete §15, then run §9. Nothing in
this pass commits, pushes, deploys, sets a secret, or enables billing.

## 15. একসাথে করা সব বাইরের কাজ — বাংলায় চেকলিস্ট (Bangla checklist)

> নিচের কাজগুলো ছাড়া সাইট লাইভ হবে না। প্রতিটি কাজে শুধু যা করতে হবে
> তা-ই লেখা আছে — কোনো পাসওয়ার্ড বা গোপন কোড (key/secret) কাউকে চ্যাটে
> বা ফাইলে পাঠাবেন না। গোপন জিনিস শুধু সংশ্লিষ্ট সাইটের ড্যাশবোর্ডে
> বসাবেন। সব কাজেই খরচ **$0** — কোথাও কার্ড দিতে হবে না, কোথাও টাকা
> দিতে হবে না। একটা কাজ শেষ হলে টিক দিন, তারপর পরেরটা করুন।

### (ক) Vercel — সাইটটি যেখানে চলবে (প্রধান হোস্ট)

1. **অ্যাকাউন্ট খুলুন:** vercel.com-এ গিয়ে অ্যাকাউন্ট খুলুন
   (GitHub দিয়ে সাইন ইন করা সবচেয়ে সহজ)। প্ল্যান: **Hobby** (ফ্রি)।
   কেন: এটাই সাইটের বাড়ি — এখানে কোড চলবে। কার্ড চাইলে দেবেন না।
2. **প্রজেক্ট বানান:** ড্যাশবোর্ডে **Add New → Project** → GitHub
   থেকে `Mubin-0xC7DFC8C3C4/uniconnect` রিপোজিটরি বেছে নিন →
   **Import**। Framework যেটা নিজে থেকে ধরে (Vite), সেটাই রাখুন।
   Build Command `npm run build` রাখুন। কেন: এতে প্রতিবার কোড পাঠালে
   সাইট নিজে থেকে আপডেট হবে।
3. **পরিবেশের তথ্য (Environment Variables) বসান:** প্রজেক্টের
   **Settings → Environment Variables**-এ যান। §3-এর টেবিলের সবগুলো
   নাম একে একে বসান (Vercel, Neon, Supabase, Gemini, ইমেইল — সবার
   তথ্য এখানেই বসবে)। প্রতিটির Scope **Production** রাখুন।
   `BETTER_AUTH_URL` আর `APP_BASE_URL`-এ আপনার নতুন সাইটের ঠিকানা
   বসান — যেমন `https://uniconnect.vercel.app` (আপনার প্রজেক্টের
   আসল নাম অনুযায়ী হবে)। কেন: এই ঠিকানা ছাড়া লগইন আর ইমেইলের
   লিংক কাজ করবে না।
4. **ডেপ্লয় করুন:** **Deployments → Deploy** চাপুন (অথবা GitHub-এ
   কোড পাঠালে নিজে থেকে ডেপ্লয় হবে)। কেন: এতেই সাইট প্রথমবার
   ইন্টারনেটে আসবে।
5. **Firewall নিয়ম বানান:** প্রজেক্টের **Firewall → Configure →
   New Rule**-এ যান। নাম দিন `uniconnect-auth-rate-limit`। দুটি
   শর্ত (OR) দিন: (১) পথ `/api/auth/sign-in/email`, পদ্ধতি POST;
   (২) পথ `/_serverFn/` দিয়ে শুরু, পদ্ধতি POST। কাজ (Action):
   **Rate Limit** — ৬০ সেকেন্ডে ১০টি অনুরোধ, IP অনুযায়ী, উত্তর
   429। তারপর **Review Changes → Publish** চাপুন। কেন: এতে কেউ
   বারবার লগইন চেষ্টা করে বা ভুয়া রেজিস্ট্রেশন পাঠিয়ে সাইট বন্ধ
   করতে পারবে না। (প্রথমবার বানাতে গেলে দামের একটি পপআপ আসবে —
   সেটা পড়ে **Continue** চাপুন; Hobby-তে প্রথম ১০ লাখ অনুরোধ ফ্রি।)
6. **ঠিকানা মিলিয়ে দেখুন:** ডেপ্লয় শেষে সাইট খুলে দেখুন ঠিকানা
   `https://<আপনার-প্রজেক্ট>.vercel.app` কি না, আর সেই ঠিকানাই
   `BETTER_AUTH_URL`/`APP_BASE_URL`-এ বসানো আছে কি না। না মিললে
   ঠিক করে আবার ডেপ্লয় করুন। কেন: ঠিকানা না মিললে লগইন হবে না।

### (খ) Neon — ডাটাবেজ (ছাত্রদের তথ্য যেখানে থাকবে)

1. **প্রজেক্ট বানান:** neon.com-এ গিয়ে অ্যাকাউন্ট খুলুন (ফ্রি,
   কার্ড লাগে না) → **New Project**। অঞ্চল (Region):
   **Singapore (ap-southeast-1)** বেছে নিন — এটা Vercel-এর
   সার্ভারের সবচেয়ে কাছে, তাই সাইট দ্রুত চলবে। কেন: ছাত্রদের
   অ্যাকাউন্ট, রেজিস্ট্রেশন, OTP — সব তথ্য এখানে থাকবে।
2. **সংযোগের ঠিকানা (Connection string) নিন:** Neon ড্যাশবোর্ডে
   প্রজেক্টের **Dashboard → Connection Details**-এ যান। **Pooled
   connection** বেছে নিন (ঠিকানায় `-pooler.` থাকতে হবে — এটা
   জরুরি)। ঠিকানাটি কপি করুন। কেন: কোড শুধু pooled ঠিকানা দিয়েই
   চলবে; সাধারণ ঠিকানা দিলে সাইট চালু হবে না।
3. **Vercel-এ বসান:** Vercel প্রজেক্টের **Settings → Environment
   Variables**-এ গিয়ে নাম `DATABASE_URL`, মান (Value) হিসেবে কপি
   করা ঠিকানাটি বসান (Secret হিসেবে)। তারপর **Redeploy** করুন।
   কেন: ঠিকানা ছাড়া সাইট ডাটাবেজ খুঁজে পাবে না।
4. **যাচাই করুন:** ডেপ্লয় শেষে `https://<সাইট>/api/health` খুলুন —
   `status: "ok"` আসতে হবে। `degraded` আসলে ডাটাবেজের লাইনটি দেখুন।
   কেন: এটাই প্রমাণ যে সাইট ডাটাবেজের সাথে যুক্ত হয়েছে।

### (গ) Supabase — আইডি কার্ডের ছবি যেখানে থাকবে (শুধু ছবি, ডাটাবেজ নয়)

1. **প্রজেক্টটি আছে কি না দেখুন:** supabase.com-এ গিয়ে দেখুন
   `uniconnect-storage` প্রজেক্টটি আছে কি না (আগে বানানো হয়েছে)।
   ভেতরে `student-id-images` নামের বাকেট (bucket) আছে কি না দেখুন।
   কেন: ছাত্রদের আইডি কার্ডের ছবি শুধু এখানেই থাকবে — কোথাও
   পাবলিকভাবে নয়।
2. **গোপন কোড (Secret key) নিন:** Supabase ড্যাশবোর্ডে **Settings →
   API**-এ যান। `sb_secret_` দিয়ে শুরু হওয়া গোপন কোডটি কপি করুন।
   (পুরনো `eyJ...` দিয়ে শুরু হওয়া কোডটি ব্যবহার করবেন না।) কেন:
   এই কোড দিয়েই সার্ভার ছবি রাখবে আর দেখবে।
3. **Vercel-এ বসান:** Vercel প্রজেক্টের **Settings → Environment
   Variables**-এ গিয়ে তিনটি জিনিস বসান: `SUPABASE_URL` =
   `https://bvpejiepcxbmapgjyoyu.supabase.co`,
   `SUPABASE_STORAGE_BUCKET` = `student-id-images`, আর
   `SUPABASE_SECRET_KEY` = কপি করা গোপন কোডটি (Secret হিসেবে)।
   `STORAGE_DRIVER` = `supabase` বসান। কেন: এগুলো ছাড়া ছবি
   আপলোড হবে না।
4. **কেউ যাতে ছবি দেখতে না পারে, তা যাচাই করুন:** Supabase-এ
   **Storage → student-id-images** বাকেটটি **Private** আছে কি না
   দেখুন, আর **Policies**-এ কোনো খোলা নীতিমালা (permissive policy)
   নেই তা নিশ্চিত করুন (নীতি শূন্য থাকতে হবে — কেউ সরাসরি ছবি
   খুলতে পারবে না; শুধু সার্ভার দেখাতে পারবে)। কেন: আইডি কার্ড
   ব্যক্তিগত জিনিস — ভুল করে পাবলিক হয়ে গেলে বড় ক্ষতি।

### (ঘ) Gemini (Google AI Studio) — আইডি কার্ড যাচাই করবে

1. **চাবি (API key) বানান:** aistudio.google.com-এ গিয়ে Google
   অ্যাকাউন্ট দিয়ে সাইন ইন করুন → **Get API key → Create API key**।
   কেন: এই চাবি ছাড়া আইডি কার্ড যাচাই হবে না; তখন সব আবেদন
   মানুষের হাতে যাচাইয়ের জন্য আটকে থাকবে।
2. **চাবিটি শুধু Gemini-এর জন্য বেঁধে দিন:** Google Cloud Console-এ
   **APIs & Services → Credentials**-এ গিয়ে চাবিটিতে ক্লিক করুন →
   **API restrictions → Restrict key → Generative Language API**
   বেছে নিন → **Save**। কেন: চাবি চুরি গেলেও তা দিয়ে আর কিছু করা
   যাবে না।
3. **Vercel-এ বসান:** Vercel প্রজেক্টের **Settings → Environment
   Variables**-এ গিয়ে নাম `GEMINI_API_KEY`, মান হিসেবে চাবিটি
   বসান (Secret হিসেবে)। তারপর **Redeploy** করুন। কেন: এটা ছাড়া
   যাচাই চলবে না। (মডেলের নাম কোডেই আছে — `gemini-3.5-flash-lite`;
   আলাদা করে কিছু বসাতে হবে না।)
4. **সীমা দেখে নিন:** AI Studio-র **Rate limits** পাতায় গিয়ে
   `gemini-3.5-flash-lite` মডেলের দিনের সীমা দেখে আমাকে জানান।
   কেন: সীমা শেষ হলে যাচাই বন্ধ হয়ে যাবে — আগে থেকে জানা থাকলে
   হঠাৎ বন্ধ হবে না। (ফ্রি — কোনো বিলিং অ্যাকাউন্ট বা কার্ড
   লাগবে না।)

### (ঙ) ইমেইল (Resend অথবা Brevo — যেকোনো একটি) — OTP আর সিদ্ধান্তের মেইল যাবে

1. **একটি বেছে নিন:** Resend (resend.com) অথবা Brevo (brevo.com) —
   যেকোনো একটি অ্যাকাউন্ট খুলুন (দুটোই ফ্রি)। কেন: OTP কোড আর
   অনুমোদনের মেইল এখান দিয়েই যাবে।
2. **পাঠানোর ঠিকানা যাচাই করুন:** সার্ভিসের ড্যাশবোর্ডে গিয়ে
   পাঠানোর ঠিকানাটি (যেমন `UniConnect <noreply@example.com>`)
   যাচাই করুন (ভেরিফিকেশন মেইলে আসা লিংকে ক্লিক করতে হবে)।
   কেন: ঠিকানা যাচাই না হলে একটিও মেইল যাবে না।
3. **Vercel-এ বসান:** Vercel প্রজেক্টের **Settings → Environment
   Variables**-এ গিয়ে বসান: `EMAIL_PROVIDER` = `resend` অথবা
   `brevo` (যেটা বেছেছেন), `EMAIL_FROM` = যাচাই করা ঠিকানাটি, আর
   `RESEND_API_KEY` অথবা `BREVO_API_KEY` = সার্ভিসের চাবিটি
   (Secret হিসেবে, শুধু যেটা বেছেছেন সেটা)। তারপর **Redeploy**
   করুন। কেন: এগুলো ছাড়া OTP মেইল যাবে না।
4. **ইনবক্সে মেইল আসে কি না দেখুন:** ভুয়া (synthetic) একটি
   অ্যাকাউন্ট দিয়ে পাসওয়ার্ড ভুলে যাওয়ার OTP চেয়ে দেখুন —
   কোডটি আসলেই ইনবক্সে এলো কি না জানান। (শুধু "মেইল গেছে" লেখা
   দেখলেই হবে না — ইনবক্সে পৌঁছানোই আসল প্রমাণ।)

### (চ) Cloudflare — শুধু যদি Workers-এ ফেরা হয় (এখন কিছু করতে হবে না)

1. **এখন কিছু করবেন না।** Cloudflare-এর কাজ (WAF নিয়ম দুটি,
   Workers Paid $5/মাস) শুধু তখনই লাগবে যদি Vercel-এর ফ্রি প্ল্যান
   কোনোদিন না চলে। তখন §7c-এর নিয়ম দুটি Cloudflare ড্যাশবোর্ডের
   **Security → WAF → Rate limiting rules**-এ বানাতে হবে, আর
   Workers Paid চালু করতে হবে — সেটা আলাদা সিদ্ধান্ত, এখন নয়।
   কেন: Vercel-এর পথে Cloudflare-এর কোনো কাজ নেই।

### (ছ) অ্যাডমিন (প্রথম অ্যাডমিন অ্যাকাউন্ট)

1. **প্রথমে নিজে রেজিস্টার করুন:** সাইট লাইভ হলে ভবিষ্যৎ
   অ্যাডমিনের নিজের ইমেইল দিয়ে সাধারণভাবে রেজিস্টার করুন
   (যাচাইসহ)।
2. **অ্যাডমিন বানান:** Neon ড্যাশবোর্ডের **SQL Editor**-এ গিয়ে
   `docs/BACKUP_RECOVERY.md` §5-এর seed SQL চালান (আপনার ইমেইল
   দিয়ে)। তারপর `/admin` খুলে দেখুন রিভিউ করার তালিকা (queue)
   দেখা যায় কি না। কেন: অ্যাডমিন ছাড়া কেউ আবেদন অনুমোদন করতে
   পারবে না।

> এই তালিকার কোনো ধাপেই কাউকে পাসওয়ার্ড বা গোপন কোড পাঠাতে হবে না —
> সব গোপন জিনিস শুধু সংশ্লিষ্ট সাইটের ড্যাশবোর্ডে বসাবেন। কোনো ধাপে
> আটকে গেলে ঠিক কোন ধাপে আটকেছেন আর পর্দায় কী লেখা দেখাচ্ছে, সেটা
> জানাবেন।

## Sources (this pass, 2026-11-28)

- Google Gemini pricing (official): https://ai.google.dev/gemini-api/docs/pricing
  (§ Gemini 2.5 Flash deprecation; § Gemini 3.5 Flash-Lite free tier)
- Google Gemini deprecations (official): https://ai.google.dev/gemini-api/docs/deprecations
  (§ Gemini 2.5 Flash models — shutdown 2026-12-01)
- Gemini 3.5 Flash-Lite model page (official): https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite
  (structured outputs: supported)
- Gemini 3.5 Flash-Lite migration guide (official): https://ai.google.dev/gemini-api/docs/whats-new-gemini-3.6
  (sampling-parameter deprecation; prefilled-turn validation)
- Vercel WAF Rate Limiting (official): https://vercel.com/docs/vercel-firewall/rate-limiting
  (available on all plans; Hobby 1 rule/project, 1M included requests)
- Vercel Cron Jobs usage & pricing (official): https://vercel.com/docs/cron-jobs/usage-and-pricing
  (Hobby: once per day; more frequent expressions fail deployment)
- Vercel System Environment Variables (official): https://vercel.com/docs/environment-variables/system-environment-variables
  (no `NODE_ENV` listed — Vercel does not auto-set it)
- Installed Nitro 3.0.260610-beta source (`node_modules/nitro/dist/`):
  preset resolution order (config > `NITRO_PRESET` env > auto-detect);
  vercel preset emits `scheduledTasks` into build-output `crons` and
  writes `maxDuration` from `vercel.functions` into `.vc-config.json`
- Worker 2 research: `/tmp/mmvc_verify/architecture-research.md`
  (Vercel Hobby primary / Render Free fallback; limits and pricing)
- Repo evidence: `src/lib/verification/gemini.server.ts`,
  `src/lib/email-worker.server.ts` (`waitUntil` null branch),
  `src/lib/registration/signup-otp.server.ts` (synchronous OTP send),
  `src/lib/admin/review.server.ts:829` (post-decision drain),
  `src/routes/api/health.ts:114` (opportunistic drain trigger),
  `docs/SECURITY_FIXES_ROUND2.md` §1 (Cloudflare rule specs)

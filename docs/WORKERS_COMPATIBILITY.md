# UniConnect — Cloudflare Workers Compatibility (Stream B)

> **Status: IMPLEMENTED BUT NOT VERIFIED.** Everything below is grounded in
> the working copy (`HEAD 1ae2b820`, `main`, plus uncommitted work as of
> 2026-11-28) and in local measurements on Node v24. **Local Node timings
> are NOT Cloudflare Workers CPU timings** — the Worker runs V8 isolates
> on server hardware with native `ncrypto`, while the measurements below
> ran on a throttled 1.5-shared-CPU VM. Absolute milliseconds will differ;
> the *orders of magnitude* (scrypt ≈ 5–12× the budget, a 13 MB JSON
> stringify ≈ 8× the budget) are structural and will not disappear on
> faster hardware. **Nothing here is proven against a live Workers
> deployment** — no staging deploy, no Neon DB, no R2 run, no Gemini call
> from a Worker has been performed. The staging checklist in §10 is the
> proof gate.
>
> **Checked 2026-11-28** (all provider pages re-read on this date; see §1
> for sources). Provider limits change — re-check the linked pages before
> relying on a number.
>
> **Scope:** UniConnect only (`Mubin-0xC7DFC8C3C4/uniconnect`). No UniLink
> file was touched. No commit, push, merge, deploy, or destructive DB
> operation was performed. No real student documents were used — all
> measurements use synthetic random bytes / synthetic JPEG headers.
>
> **Headline verdict: the app as configured is NOT compatible with the
> Workers Free plan.** Every password and OTP operation runs a scrypt
> KDF that costs several times the 10 ms Free CPU budget, and the
> designed Gemini verification flow stringifies a ~13 MB JSON body.
> The pragmatic fix is the Workers Paid plan ($5/month, 30 s default CPU
> — see §9). Lowering scrypt cost is a security decision for the owner
> and is recorded as **BLOCKED — NEEDS MY DECISION** (§8), not applied.

## 1. Workers Free-tier constraints (sources + dates)

Read 2026-11-28 from the official Cloudflare docs (page crawled
2026-11-28 05:21 UTC unless noted).

| Constraint | Free | Paid | Source |
| --- | --- | --- | --- |
| CPU time per HTTP request | **10 ms** | 5 min (default 30 s) | [Limits](https://developers.cloudflare.com/workers/platform/limits/) |
| CPU time per Cron Trigger | 10 ms | 5 min / 15 min | same |
| Memory per isolate | **128 MB** (all plans) | 128 MB | same |
| Subrequests per invocation | **50** (1,000 to internal services) | 10,000 (up to 10M) | same |
| Simultaneous outgoing connections | **6** | 6 | same |
| Requests | 100,000/day (resets midnight UTC; Error 1027 over) | No limit | same |
| Worker size (uncompressed) | 64 MiB | 64 MiB | same |
| Worker startup time | 1 s | 1 s | same |
| Env vars per Worker | 64 (5 KB each) | 128 | same |
| Max request body (Free-plan domain) | 100 MB | 100 MB (Pro) | same |
| Duration (HTTP) | No limit (client must stay connected) | No limit | same |
| `ctx.waitUntil()` extension | Up to 30 s after response | Up to 30 s | same |
| Cron Triggers per account | 5 | 1,000 | same |

What the limits page also says, and what matters for the verdicts:

- **Waiting on network does not count toward CPU time** (fetch, KV,
  DB queries). Only local compute counts: crypto, JSON, parsing,
  validation. Cloudflare's own note: *"Heavier workloads that handle
  authentication, server-side rendering, or parse large payloads
  typically use 10–20 ms"* — i.e. auth workloads are *expected* to
  exceed 10 ms; the page also notes each isolate has *"some built-in
  flexibility"* for infrequent overruns, but consistent overruns are
  terminated with **Error 1102** (`exceededCpu`).
- **A subrequest** is a `fetch()` call or a call to a Cloudflare service
  (R2/KV/D1). Raw TCP sockets (what `pg` uses) do **not** count toward
  the 50 — they count toward the 6-simultaneous-connections limit while
  waiting for headers.
- **Memory:** exceeding 128 MB returns Error 1102 (`exceededMemory`);
  the runtime lets in-flight requests finish and spawns a new isolate.
  The page explicitly advises streaming bodies instead of buffering
  them and names Zod < 4.5.0 as a memory risk (this repo has Zod
  **4.6.7** — not affected).

Other sources checked 2026-11-28:

- `node:crypto` **scrypt is supported** under `nodejs_compat`:
  Cloudflare changelog 2024-07-03 (*"The `node:crypto` implementation
  now includes the scrypt(...) and scryptSync(...) APIs"*), and the
  Node.js-compat blog lists key-derivation functions (PBKDF2, scrypt)
  as supported. `wrangler.jsonc` already sets
  `compatibility_flags: ["nodejs_compat"]` with
  `compatibility_date: "2026-11-15"`.
- **Neon from Workers:** Neon docs
  ([Choosing your connection method](https://neon.com/docs/connect/choose-connection))
  recommend for **Cloudflare Workers: `@neondatabase/serverless`**
  (HTTP/WebSocket driver), and for Cloudflare + Hyperdrive: `pg` with
  Hyperdrive. Plain `pg` over TCP from a Worker is the *unrecommended*
  middle path. Cloudflare's own
  [Connect to databases](https://developers.cloudflare.com/workers/databases/connecting-to-databases/)
  lists `node-postgres` over a TCP socket as possible, *"using
  Hyperdrive for optimal performance (optional, recommended)"*.
- **R2:** the code does **not** use the `ID_IMAGES` R2 binding declared
  in `wrangler.jsonc` — it calls the S3-compatible HTTPS API with
  SigV4-signed `fetch`. Those calls count toward the 50-subrequest
  limit; binding calls would count toward the 1,000 internal-service
  limit and need no secrets.

## 2. Measured timings (local Node — NOT Worker CPU)

Machine: Node **v24.22.1**, this VM (1.5 shared CPUs, 6 GB RAM).
Command: `node --experimental-strip-types
scripts/workers-compat-bench.tmp.mjs` (temporary script, deleted after
the run; it imported the repo's real `otp.server.ts`,
`gemini.server.ts`, `register.server.ts`, `storage.server.ts` modules
and used synthetic 5 MiB JPEG-header buffers — no real images).
SigV4/Zod micro-bench: `node scripts/micro2.tmp.mjs` (also deleted).
Each figure is the **median** of n runs.

| Operation (real code path) | Median | n | vs 10 ms budget |
| --- | --- | --- | --- |
| OTP `hashOtpCode` — scrypt N=16384 r=8 p=1, 64 B (`otp.server.ts`) | **63.2 ms** | 5 | **6.3× over** |
| OTP `verifyOtpCode` — same params | **47.8 ms** | 5 | **4.8× over** |
| Better Auth `hashPassword` — scrypt N=16384 r=16 p=1, 64 B (`better-auth/crypto`) | **116.6 ms** | 5 | **11.7× over** |
| Better Auth `verifyPassword` — same params | **111.1 ms** | 5 | **11.1× over** |
| Noble pure-JS scrypt N=16384 r=16 p=1 (fallback if bundler misses the `workerd`/`node` condition) | **187.6 ms** | 3 | **18.8× over** |
| Noble pure-JS scrypt N=16384 r=8 p=1 (fallback) | **101.9 ms** | 3 | **10.2× over** |
| SHA-256 of a 5 MiB image (`storage.sha256Hex`) | 5.8 ms | 5 | under alone |
| `validateIdImage` 5 MiB (magic bytes + SHA-256, `register.server.ts`) | 5.7 ms | 200 | under alone |
| `validateIdImage` 100 KiB | 0.11 ms | 200 | fine |
| base64 encode 5 MiB → string | 2.0 ms | 5 | fine |
| base64 decode 6.7 MB string → bytes | 3.1 ms | 5 | fine |
| `JSON.stringify` Gemini body (2 × 5 MiB base64 → 13.34 MiB string) | **77.8 ms** | 3 | **7.8× over** |
| `JSON.parse` of that 13.34 MiB string | 15.9 ms | 3 | 1.6× over |
| `parseGeminiAnalysis` (JSON.parse + Zod, ~2.5 KB model reply) | 0.02 ms | 200 | fine |
| `detectImageContentType` 5 MiB (magic bytes only) | 0.00 ms | 1000 | fine |
| `Request.formData()` parse, multipart 2 × 5 MiB (undici parser) | 13.5 ms (range 5.7–25.1) | 3 | **1.4× over** |
| SigV4 signing (4× HMAC-SHA256 chain + signature) | 0.02 ms | 1000 | fine |
| SHA-256 of 1 KB canonical request | 0.004 ms | 1000 | fine |
| Zod `registrationSchema.parse` | 0.013 ms | 500 | fine |

Interpretation:

- **scrypt dominates everything.** OTP hash/verify and Better Auth
  hash/verify are each 5–12× the Free budget *on this slow VM*. On
  server hardware they will be faster in absolute terms, but scrypt
  N=16384 is *designed* to cost ~50–100 ms of CPU; no plausible
  hardware closes a 5–12× gap to 10 ms. Every registration, login,
  and password-reset request pays at least one scrypt.
- **The Gemini JSON body is the second cliff:** `JSON.stringify` of
  the 13.34 MiB request body alone costs ~78 ms locally. The cost
  scales with image size (~5.9 ms per MiB of JSON string locally), so
  even 1 MiB images would cost ~16 ms for stringify alone.
- **Everything else is fine:** magic-byte checks, base64, Zod
  validation of small payloads, SigV4 HMACs, and parsing a small
  Gemini reply are all ≤ ~3 ms.
- **FormData parsing is borderline:** 13.5 ms median for 2 × 5 MiB.
  It is the only non-crypto cost in the registration path that alone
  exceeds the budget, and it happens before any application code runs.
- **Noble fallback risk:** `@better-auth/utils` ships two scrypt
  implementations — `password.node.mjs` (`node:crypto`) and
  `password.mjs` (pure-JS `@noble/hashes`). Its export map has an
  explicit **`"workerd"` condition resolving to the node build**, which
  is evidence the Worker build *should* use native scrypt. If the
  bundler ever resolves the wrong condition, password hashing gets
  ~70% slower still (188 ms local). Staging must confirm which build
  ships (check the bundle for `@noble/hashes/scrypt`).

## 3. Memory estimates (128 MB per isolate)

Worst case, verification request with two 5 MiB images (designed flow,
§5):

| Held at once | Size |
| --- | --- |
| 2 × raw image bytes (Buffers) | 10.00 MiB |
| 2 × base64 strings (×4/3 expansion) | 13.33 MiB |
| Gemini JSON request string (prompt + both base64 + schema) | 13.34 MiB |
| **Sum of payload copies** | **36.67 MiB** |
| Measured heap delta holding all of the above (Node) | +26.7 MiB (heap 38.4 → 65.1 MiB; undercounts — V8 reuses arenas) |

- 36.7 MiB of payload copies fits inside 128 MB **on its own**, but
  it sits on top of the isolate's baseline heap (framework, Better
  Auth, Zod, `pg`, PGlite wrapper — the built server bundle is
  4.7 MB on disk, see §6) and on top of per-request overhead. One
  verification request is plausibly fine; **two concurrent
  verifications in one isolate (≈73 MiB of copies) plus baseline
  would approach the limit**, and a burst risks `exceededMemory`.
- Registration submit holds less: 2 × 5 MiB Buffers (10 MiB) + two
  SHA-256 passes (streaming, no extra copy) + 2 R2 PUT bodies. The
  `Buffer.from(await data.front.arrayBuffer())` copies in
  `registration.functions.ts` are the peak there (~10 MiB + FormData's
  own buffering).
- `getIdImageBytesImpl` (admin) holds one 5 MiB body + its 6.7 MB
  base64 string (~12 MiB) — fine.
- **Mitigation applied in this stream:** `parseRegistrationFormData`
  now rejects > 5 MiB files on `File.size` *before* `arrayBuffer()`
  buffers them (§7). The 100 MB Cloudflare request-body cap is not a
  defence by itself — without the early check, a 90 MB upload would
  have been fully buffered before `validateIdImage` rejected it.

## 4. Subrequest counts per flow

> **Rewritten 2026-11-28 against the current tree.** The original §4
> (2026-11-28, Stream B) counted only `fetch` calls and treated every
> database query as a TCP round-trip that never touches the 50/invocation
> Free limit. That counting rule is **stale**: the main query path is now
> the Neon HTTP driver (`@neondatabase/serverless`, `getSql()` in
> `src/lib/db.ts`), and **every Neon HTTP query is one `fetch`
> subrequest**. Two `pg` TCP pools remain, but only for interactive
> transactions — Better Auth (Kysely dialect, `src/lib/auth/server.ts`)
> and the registration transaction (`withTransaction`,
> `src/lib/registration/register.server.ts`, memoised on `globalThis`).
> Queries on those two paths are TCP round-trips (not subrequests, but
> limited by the 6-simultaneous-connections rule); everything else is a
> subrequest. R2 is gone from the picture entirely: storage is Supabase
> (HTTPS REST fetches), and the `r2_buckets` binding was removed from
> `wrangler.jsonc` 2026-11-28.
>
> Counts below are sequential awaits unless noted. "Neon HTTP" = one
> `fetch` subrequest per statement; "TCP" = a `pg` pool query.

| Flow | `fetch` subrequests | TCP (`pg` pool) queries | Total vs 50 |
| --- | --- | --- | --- |
| Registration submit (`submitRegistration` → `registerStudent`) | 3 (Supabase PUT ×2 + Gemini POST ×1) | `registerStudent` tx: BEGIN + 7 statements + COMMIT over the tx pool; id-documents writes inside the same tx | 3 — fine |
| Login (Better Auth email/password) | 0 | ~3 over the Better Auth `pg` pool (user lookup + session insert; exact count is Better Auth-internal) | 0 — fine |
| Password-reset request (`requestReset`) | 1 (Resend/Brevo POST) + ~4 Neon HTTP calls (OTP issue reads/writes) | 0 | ~5 — fine |
| Password-reset verify (`verifyAndReset`) | ~6 Neon HTTP calls (SELECT + attempt/consume + account lookup + password update + invalidate + session delete) | 0 | ~6 — fine |
| Verification, designed flow (`analyzeIdCard` + `decideAndRecordVerification`) — **now wired into first registration** via the shared runner (§5) | 3 (Supabase GET ×2 + Gemini POST ×1) + 3 Neon HTTP calls (duplicate check + 2 UPDATE) | 0 | 6 — fine |
| Admin review list / queue | 0 | 0 | 1–2 Neon HTTP calls per call — fine |
| Admin `getIdImage` (signed URL) | 0 (URL minted locally, no fetch) | 0 | 2 Neon HTTP calls (SELECT + audit INSERT) — fine |
| Admin `getIdImageBytes` | 1 (Supabase GET) + 2 Neon HTTP calls (SELECT + audit INSERT) | 0 | 3 — fine |
| Admin decide (`decideApplicationImpl`) **+ post-decision drain** (same invocation, via `waitUntil` — §6) | Decide: 3 Neon HTTP calls (admin-role lookup + application SELECT + one CTE statement). Drain (batch 10): reaper 1 + claim 1 + 10 × (1 provider fetch + 1 settle UPDATE) = 22 | 0 | **≈ 25 from decide + drain alone; ≈ 35 worst case** allowing for the route's session/admin lookups in the same invocation — the closest any flow gets to 50, still headroom |
| Outbox drain, manual (`drainEmailOutboxImpl` → `runOutboxWorker`, batch 10) | Reaper 1 + claim 1 + 10 × (1 provider fetch + 1 settle UPDATE) = 22 | 0 | 22 — fine |
| Status lookup (token / session) | 0 | 0 | 1–3 Neon HTTP calls — fine |

**Subrequests are no longer a non-issue, but they are still not the
binding constraint.** The old table's "≤ 10 — fine" for decide + drain
understated the worst case by ~3×: a decide that fires a full 10-email
drain in the same invocation costs ≈ 25–35 subrequests against the 50
Free limit (≈ 35 worst case). That is still under the limit, and on
Paid (10,000) it disappears entirely — but a future flow that adds
more per-email work, or a larger drain batch, must re-count. CPU time
remains the binding constraint (§5).

## 5. Per-flow verdicts

| Flow | Verdict | Why |
| --- | --- | --- |
| Registration submit | **INCOMPATIBLE** (Free) | Better Auth scrypt ~117 ms + FormData ~13 ms + SHA-256 2 × 5.8 ms ≈ **145 ms local CPU** vs 10 ms. Even 3× faster hardware leaves it ~5× over. Subrequests are fine (3 fetches). |
| Login (email/password) | **INCOMPATIBLE** (Free) | `verifyPassword` scrypt ~111 ms local, every login. |
| Password-reset request | **INCOMPATIBLE** (Free) | OTP hash ~63 ms local + email fetch. |
| Password-reset verify | **INCOMPATIBLE** (Free) | OTP verify ~48 ms + new-password hash ~117 ms ≈ 165 ms local. |
| ID verification (Gemini, designed flow) | **INCOMPATIBLE** (Free) | `JSON.stringify` ~78 ms + base64/SHA-256 ~12 ms ≈ 105 ms local. **Wired 2026-11-28 (Stream C):** the shared runner (`src/lib/registration/verification-runner.server.ts`) now runs Gemini in first registration, recovery, and resubmission — first submission no longer stays `pending_review` by default. The CPU verdict is unchanged: the cost is identical in all three callers and only Workers Paid absorbs it. |
| Admin review list / decide | **COMPATIBLE** (CPU, subrequests) | Decide is 3 Neon HTTP calls + 1 CTE — negligible CPU. The post-decision outbox drain **is** attached to `waitUntil` on the decision path (`waitUntilMiddleware` in `src/lib/admin/review.functions.ts` → `decideApplicationImpl` → `drainOutboxInBackground`), so the runtime keeps the invocation alive for the drain instead of possibly cancelling it at response time. Worst-case subrequests ≈ 35/50 in that invocation (§4) — under the limit, but the closest any flow gets. |
| Admin `getIdImage` (signed URL) | **COMPATIBLE** | 2 Neon HTTP calls + local HMAC signing (0.02 ms), zero fetches. |
| Admin `getIdImageBytes` | **COMPATIBLE** (borderline memory) | ~2–5 ms CPU; holds ~12 MiB for a 5 MiB image. Fine. |
| Outbox drain (manual) | **COMPATIBLE** (subrequests) | ≤ 22 subrequests per batch of 10 (§4). A stale-`sending` reaper exists (rows stuck in `sending` > 30 min are re-queued atomically), so a dead drain no longer strands rows forever. No autonomous trigger by design (no cron on Free); the manual drain and the post-decision drain are the triggers. |
| Status lookups | **COMPATIBLE** | 1–3 Neon HTTP calls + one SHA-256 of a 43-char token. |
| Static assets | **COMPATIBLE** | Served by Workers Static Assets, free and unlimited per the pricing page. |

## 6. Runtime-API and wiring inventory (what the code actually uses)

- **`node:crypto` — COMPATIBLE in principle.** `scrypt`,
  `timingSafeEqual`, `randomBytes`, `createHash`, `createHmac` are all
  in the `nodejs_compat` implementation (changelog 2024-07-03 for
  scrypt). Used by OTP, Better Auth (via `@better-auth/utils`,
  `workerd` condition → node build), storage SigV4, status tokens.
  The *API* is fine; the *cost* is the problem (§2). **Scrypt verdict
  unchanged: Workers Free cannot serve auth flows** — every password
  and OTP operation is 5–12× the 10 ms budget (§2, §5); only Workers
  Paid absorbs it. No scrypt parameter was changed.
- **`Buffer` — COMPATIBLE.** `Buffer.from(...).toString("base64")`
  etc. are available under `nodejs_compat`.
- **`node:fs` / `node:path` — INCOMPATIBLE as a runtime path, but
  contained.** `storage.server.ts` imports `node:fs/promises` and
  `node:path` at top level for the `LocalStorageAdapter`. Production
  refuses the local driver (`NODE_ENV=production` → throw), so the
  code is never *executed* in production — but the import is bundled
  (the server bundle references `node:fs`). Cloudflare's `node:fs`
  under `nodejs_compat` is a stub over no filesystem; any accidental
  local-driver call in Workers throws. Acceptable as-is; do not call
  the local adapter from any production path.
- **`process.env` — SET, but staging must still prove it resolves.**
  The original §6 said `wrangler.jsonc` does **not** set
  `nodejs_compat_populate_process_env` — that is stale.
  `wrangler.jsonc` now sets
  `compatibility_flags: ["nodejs_compat", "nodejs_compat_populate_process_env"]`
  explicitly (and the flag is on by default for compatibility dates
  >= 2025-04-01; this repo: `2026-11-15`), so `process.env` is
  populated from vars + secrets inside the Worker by construction.
  Every server module reads secrets/config from `process.env`
  (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `GEMINI_API_KEY`,
  `SUPABASE_*`, `EMAIL_*`). The remaining risk is verification, not
  configuration: **staging must still prove `DATABASE_URL` (and every
  other secret) actually resolves inside the Worker** (log presence —
  never values — on first request, or confirm the failure mode). Also:
  `.env.example` lists ~30 vars, under the 64-var limit.
- **Neon HTTP driver (main path) + two `pg` TCP pools (transactions
  only) — RISKY in narrowed form.** The original §6 ("no Neon HTTP
  driver, no Hyperdrive, no D1; three `pg` pools, up to 30 connections
  per isolate") is stale. Exact connection path (verified in code):
  **non-transactional queries go through `@neondatabase/serverless`**
  (`getSql()` in `src/lib/db.ts`), which enforces the pooled endpoint
  fail-closed (`assertPooledNeonEndpoint`) — each query is one HTTPS
  `fetch` (counts in §4). **Two `pg` pools remain, only where an
  interactive transaction is required:** Better Auth's Kysely dialect
  (`src/lib/auth/server.ts`, `new Pool(...)`) and the registration
  transaction (`withTransaction` in
  `src/lib/registration/register.server.ts`, memoised on `globalThis`
  as `__uniconnectTxPool__`, also max 10 by default, no connection
  timeout). Risks that survive: (a) a pool cannot outlive its isolate,
  and a frozen / recycled isolate leaves stale TCP connections — the
  next request pays a fresh TLS + Postgres-auth handshake (wall-clock,
  not CPU); (b) no connection timeout means a hung TCP connect hangs
  the invocation; (c) Neon scales to zero after 5 idle minutes — first
  query after idle wakes compute in "a few hundred ms" (wall-clock).
  The Neon-recommended Workers path (HTTP driver) is now the *main*
  path; the remaining question is whether the two transactional pools
  should move to the WebSocket `Pool` from `@neondatabase/serverless`
  (pg-compatible) — proposed in §8, not implemented, needs a staging
  proof run. **Do not claim Neon-via-`pg` works from Workers without
  evidence — there is none yet.**
- **PGLite fallback — INCOMPATIBLE in Workers, correctly gated.**
  `@electric-sql/pglite` (WASM Postgres) is bundled into the server
  output (647 KB wrapper) but **its `.wasm` binary is absent from
  `.output/server/`** (no `.wasm` file, no base64 data URI), so the
  fallback cannot initialise in a Worker even if reached. It is only
  reached when `DATABASE_URL` is unset, and production must set it —
  already the documented rule. Net effect: an unset `DATABASE_URL` in
  production fails loudly instead of silently running on an
  in-memory DB. Acceptable; keep the rule.
- **`fetch` + timeouts — FIXED for email/storage (§7), still missing
  elsewhere.** `gemini.server.ts` already aborts after
  `GEMINI_TIMEOUT_MS = 120_000` (fine: HTTP invocations have no
  wall-clock limit, waiting is not CPU). `gate-identity.server.ts`
  `defaultJwksFetch` (JWKS fetch, 5-min cache) has **no timeout** —
  proposed fix in §8, not applied (preview/gate path, not a
  UniConnect production hot path).
- **`waitUntil` / background work — PLUMBED on the decision path
  only.** The original §6 ("no `waitUntil` appears anywhere in `src/`
  or `server/`") is stale. `waitUntilMiddleware`
  (`src/lib/wait-until-middleware.ts`) puts the Worker
  `ExecutionContext.waitUntil` into the request context, and the admin
  decision route (`src/lib/admin/review.functions.ts`) passes it to
  `decideApplicationImpl`, which hands the post-decision outbox drain
  to `drainOutboxInBackground` with that `waitUntil` — so the runtime
  keeps the invocation alive until the drain finishes (up to 30 s)
  instead of possibly cancelling it when the response completes.
  Without one (dev server / Node) the drain is best-effort
  fire-and-forget, and the row stays queued. No other path attaches
  `waitUntil` today (the opportunistic health-triggered drain does
  not), and there is **no cron trigger** in `wrangler.jsonc` and no
  queue — by design (no paid worker/scheduler may be introduced as a
  mandatory dependency). The manual drain (`drainEmailOutboxImpl`) is
  the reliable trigger. (§8's "`waitUntil` proposed, not implemented"
  row is superseded for the decision path.)
- **Outbox `sending` rows retry — FIXED by the stale-sending
  reaper.** The original §6 ("a row stuck in `sending` never
  retries; no reaper exists") is stale. `claimDueEmails` moves rows to
  `sending`, and every drain first re-queues rows stuck in `sending`
  longer than 30 minutes (`requeueStaleSendingEmails`, atomic), so a
  CPU-limit kill, client disconnect, or provider hang (now bounded by
  the 30 s timeout in §7) delays delivery instead of losing it.
  (§8's "stale-`sending` reaper proposed" row is superseded.)
- **In-process rate limits — RISKY on Workers, as documented.**
  `password-reset.server.ts` keeps the 60 s email cooldown and the
  20/hour per-IP counter in process memory. Workers isolates are
  numerous and short-lived, so the limits are per-isolate and reset
  constantly — weaker than on a single server. The DB-backed
  5/hour-per-email cap survives (that one is sound). The code already
  documents this (`RATE_LIMIT_NOTE`); on Workers the caveat is
  stronger, not new.
- **Bundle size — COMPATIBLE.** Measured by building locally
  (`node scripts/with-app-env.mjs vite build`, ~10 s):
  `.output/server` is **4,711,488 bytes (~4.5 MiB)** total, far under
  the 64 MiB limit. (Build artefacts were deleted afterwards.)
  Startup time (1 s limit) was **not** measured — no local Workers
  runtime is installed.
- **Better Auth session cookie cache (5 min)** reduces DB reads on
  repeat `get-session` calls — helps the subrequest/connection
  counts. `jose` (JWT verify, EdDSA) uses WebCrypto — fine.
- **R2 binding — GONE, and the storage plan moved to Supabase.**
  The original §6 ("`wrangler.jsonc` declares `r2_buckets:
  [{ binding: "ID_IMAGES", ... REPLACE-ME ... }]`; either wire the
  binding or remove the declaration") is resolved by removal: the
  `r2_buckets` declaration was **removed from `wrangler.jsonc`
  2026-11-28** (invalid placeholder, failed deploy validation, no
  code ever read the binding). Production storage is **Supabase
  Storage** (private bucket, HTTPS REST via `SUPABASE_*` vars; see
  `docs/SUPABASE_STORAGE.md`) — Supabase calls are ordinary `fetch`
  subrequests (§4), not binding calls. The R2 adapter code is retained
  in `src/lib/storage.server.ts` but unused (`STORAGE_DRIVER=r2`
  only). (§8's "use the `ID_IMAGES` R2 binding" row is moot.)

## 7. Changes made in this stream

All reversible, all verified by `tsc` + the test files below (§10).
No security parameter was changed. No dependency added.

| File | Change | Why (measured risk) |
| --- | --- | --- |
| `src/lib/workers-compat.ts` (**new**) | Pure, dependency-free, client-safe helpers: Free-tier budget constants (`WORKER_FREE_CPU_BUDGET_MS = 10`, 128 MB, 50 subrequests, 6 connections, 100k/day, 64 MiB, 1 s startup, 100 MB body), `EMAIL_FETCH_TIMEOUT_MS = 30_000`, `R2_FETCH_TIMEOUT_MS = 30_000`, `fetchWithTimeout()` (`AbortSignal.timeout`, combined with a caller signal via `AbortSignal.any`), `assertIdImageFileSize()` (rejects > 5 MiB on `File.size` before buffering), `MAX_ID_IMAGE_BYTES` re-exported from `file-validation.ts`. | Single place for the numbers in §1; the two timeout call sites and the size gate use it. No dead code: every exported helper is imported by a live path except the budget constants, which anchor this doc's table. |
| `src/lib/email.server.ts` | `postJson` now sends via `fetchWithTimeout(..., EMAIL_FETCH_TIMEOUT_MS)` instead of bare `fetch`. | No timeout existed: a hung Resend/Brevo would hang the invocation and strand an outbox row in `sending`. |
| `src/lib/storage.server.ts` | `R2StorageAdapter.signedFetch` now sends via `fetchWithTimeout(..., R2_FETCH_TIMEOUT_MS)`. | Same: a hung R2 endpoint would hang registration / image-view invocations. |
| `src/lib/registration/registration-inputs.ts` | `parseRegistrationFormData` calls `assertIdImageFileSize` on both files after the `instanceof File` checks. | `File.size` is free metadata; previously the handler buffered both files (`arrayBuffer()`) before `validateIdImage` rejected an oversized one. Same 400 outcome, earlier, with less memory/CPU. (Note: this validator also runs client-side before sending, so oversized files are now also rejected before upload.) |

Note on concurrent editing: while this stream ran, another stream's
edits appeared in `src/lib/registration/registration-inputs.ts`
(a `Stream C` header paragraph and an `ID_IMAGE_MAX_BYTES` import
that is currently unused there). My size gate uses the same 5 MiB cap
via `workers-compat.ts`; there is no duplicate check and no conflict,
but the file is shared — re-check it before merging streams.

## 8. NOT changed — proposals and BLOCKED decisions

| Item | Status | Implication |
| --- | --- | --- |
| Lower OTP scrypt cost (N=16384 r=8 p=1 → e.g. N=4096) | **BLOCKED — NEEDS MY DECISION** | Would cut OTP hash/verify from ~63/48 ms local toward ~15/12 ms — still over 10 ms, and it weakens code-hash strength. All existing `otp_codes` rows were hashed with the current params, so a change needs a versioned migration (store params per row or re-hash on next issue). **Do not change silently.** |
| Lower Better Auth password scrypt (N=16384 r=16 p=1) | **BLOCKED — NEEDS MY DECISION** | Better Auth owns both hash and verify — its params cannot be changed unilaterally in this repo; changing them means forking Better Auth's password handling or waiting on an upstream option. Existing `account.password` hashes use current params. Even halving the cost leaves logins ~5× over the Free budget. This alone does not fix the Free-plan verdict. |
| Switch DB to `@neondatabase/serverless` (HTTP driver) or Hyperdrive | **Proposed, not implemented** | The Neon-recommended Workers path. The HTTP driver makes each query a `fetch` subrequest (fine — counts in §4 stay ≤ ~13) and removes TCP/TLS/pooling risk, but it is a **new dependency** and `withTransaction` (dedicated-client BEGIN/COMMIT) must be re-implemented on the driver's transaction API. Hyperdrive needs a dashboard binding + `wrangler.jsonc` change instead. Either needs a staging proof run. |
| Use the `ID_IMAGES` R2 binding instead of S3 HTTPS + SigV4 | **Proposed, not implemented** | Would move R2 calls from the 50-subrequest budget to the 1,000 internal-service budget and drop secret handling — but `getStorage` reads `process.env` today and Nitro does not hand `env` to it. Needs env plumbing + staging proof. |
| `waitUntil` for the post-decision outbox drain | **Proposed, not implemented** | Needs the Nitro/TanStack Start request context to expose the Worker `ExecutionContext`. The decision is safe without it (row stays queued); only the "sends shortly" timing is at risk. |
| Stale-`sending` outbox reaper | **Proposed, not implemented** | A query re-queueing rows stuck in `sending` longer than ~10 min. Needs owner sign-off on the threshold; no schema change. |
| JWKS fetch timeout (`gate-identity.server.ts`) | **Proposed, not implemented** | Same one-line `AbortSignal.timeout` pattern; gate/preview path, not a production hot path. |
| `pg` pool hardening (`max`, `connectionTimeoutMillis`, `idleTimeoutMillis` explicit) | **Proposed, not implemented** | Three pools default to max 10 with no connection timeout. Setting explicit values is a config change in `db.ts` / `register.server.ts` / `auth/server.ts` — propose, don't silently tune. |
| Image downscale before Gemini | **Proposed, not implemented** | Capping uploads below 5 MiB (e.g. 1 MiB) would cut the Gemini `JSON.stringify` cost roughly proportionally (~16 ms local at 1 MiB) but still leaves it over budget, and hurts OCR legibility. Not a fix on its own. |

## 9. Recommendation

**Shortest path to a working deployment: Workers Paid ($5/month).**
It raises CPU to 30 s by default (up to 5 min), removes the
100k/day cap, and raises subrequests to 10,000 — every
INCOMPATIBLE verdict in §5 becomes compatible without touching
security parameters, the DB driver, or the verification flow. The
free-tier alternatives are all worse: lowering scrypt weakens
password/OTP hashing and still does not fit 10 ms; splitting
hashing/verification into a separate service adds a paid dependency
anyway; and the "isolate flexibility" for infrequent overruns is not
a guarantee for a flow where *every* login hashes a password.

If the owner insists on Free: the app cannot serve registration,
login, or password reset reliably — those flows would hit Error 1102
on most invocations. Read-only/admin flows would mostly work.

Regardless of plan, before launch: switch the DB path to the Neon
serverless HTTP driver or Hyperdrive (§8) and prove it on staging,
wire `waitUntil` (or accept manual outbox drains), and resolve the
`process.env` question (§6) — those are correctness risks, not just
Free-tier limits.

## 10. Verification performed (this stream)

- `git status --short` first: HEAD `1ae2b820`, branch `main`,
  pre-existing uncommitted work untouched (21 modified + 43 untracked
  entries before this stream; this stream adds `docs/WORKERS_COMPATIBILITY.md`,
  `src/lib/workers-compat.ts`, and the three small edits in §7).
- Provider docs re-read 2026-11-28: Cloudflare limits page
  (crawled 2026-11-28 05:21 UTC), Cloudflare "Connect to databases",
  Neon "Choosing your connection method", Cloudflare changelog
  (scrypt 2024-07-03; `nodejs_compat_populate_process_env`
  2025-02-28), `@better-auth/utils` export map in `node_modules`
  (`"workerd"` → `password.node.mjs`).
- Timing bench (exact commands in §2): `node
  --experimental-strip-types scripts/workers-compat-bench.tmp.mjs`
  (deleted after run) + `node scripts/micro2.tmp.mjs` (deleted).
  All inputs synthetic; no real student documents used.
- Bundle check: `node scripts/with-app-env.mjs vite build` (~10 s)
  → `.output/server` **4,711,488 bytes**; PGlite wrapper bundled
  (647 KB) with **no `.wasm` in the output**; `pg` bundled
  (154 KB). `.output/` and `.wrangler/` deleted afterwards.
- `pg` defaults confirmed from the live package: `Pool` max **10**,
  `idleTimeoutMillis` 10,000, `connectionTimeoutMillis` unset (0).
  Zod installed **4.6.7** (≥ 4.5, so the Cloudflare Zod memory note
  does not apply). No `wrangler`/`miniflare`/`workerd` installed
  locally — no local Workers runtime run was possible.
- Tests / typecheck (run after the §7 edits):
  - `./node_modules/.bin/tsc --noEmit --ignoreDeprecations 5.0`:
    **exit 2, 7 errors, all in
    `src/lib/registration/document-recovery.test.ts`** (untracked file
    from another stream's work; it imports none of the files changed
    here). Pre-existing relative to this stream — recorded, not fixed.
    No error in any file this stream added or edited (one error of
    mine — `fetchWithTimeout` typed `string` while R2 passes a `URL` —
    was found by tsc and fixed by widening the parameter to
    `string | URL`).
  - Directly affected tests — `node --experimental-strip-types --test
    src/lib/workers-compat.test.ts src/lib/email.server.test.ts
    src/lib/storage.server.test.ts
    src/lib/registration/registration-inputs.test.ts
    src/lib/otp.server.test.ts`: **40/40 pass, 0 fail**.
  - Wider related set — gemini, register, password-reset,
    email-worker, email-outbox, verification-status,
    registration-helpers, resubmit tests: **95/95 pass, 0 fail**.
  - Full `npm test`: **204 tests, 188 pass, 16 fail** — all 16
    failures are in `scripts/**/*.test.mjs` (scaffolding / og-meta /
    app-env tests); none of those files imports anything changed in
    this stream. Pre-existing, unrelated, not fixed.

### Staging proof gate (BLOCKED — needs a live Workers staging deploy)

1. Deploy to a staging Worker with `DATABASE_URL` (Neon pooled
   string), `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`,
   `GEMINI_API_KEY`, email provider key, `R2_*` set as secrets.
2. Confirm `process.env` resolves inside the Worker (log the presence
   — never the values — of `DATABASE_URL`, `GEMINI_API_KEY`,
   `R2_ACCOUNT_ID` on first request, or confirm the failure mode).
3. Run one real registration / login / password-reset against Neon
   via `pg` and record Worker CPU time from the invocation log
   (target: compare against the §2 local numbers; expect login to
   exceed 10 ms on Free — the Paid-plan decision point).
4. Run one Gemini verification (once wired) and record CPU + memory.
5. Confirm which `@better-auth/utils` password build shipped (search
   the deployed bundle for `@noble/hashes/scrypt`).
6. Decide an application and confirm whether the decision email sends
   without a manual drain (the `waitUntil` question).
7. Confirm the R2 bucket name replaces the
   `REPLACE-ME-uniconnect-id-images` placeholder and that an R2 PUT
   from the Worker succeeds.

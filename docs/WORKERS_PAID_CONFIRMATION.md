# Cloudflare Workers Paid — Confirmation (research only)

> **Status: CONFIRMED FROM OFFICIAL DOCS — NOT ACTIVATED, NOT BILLED.**
> Nothing in this file, and nothing done while writing it, enables, buys,
> or changes any Cloudflare plan. No payment method was added, no dashboard
> action was taken, no `cf` / Wrangler command was run against the account.
> Activation is a separate, explicit owner decision (see §7).
>
> **Researched:** 2026-11-28, from Cloudflare's own documentation
> (developers.cloudflare.com), pages crawled 2026-11-28 05:21–05:45 UTC.
> Primary sources: Workers Pricing (updated 2026-11-18), Workers Limits
> (updated 2026-11-25), Wrangler Configuration — Limits, Spending limits
> and alerts (updated 2026-11-13), Cancel Cloudflare subscriptions
> (updated 2026-05-29), How Cloudflare billing works / Billing policy.
> Full URLs are in §9. Prices are Cloudflare list prices in USD; Cloudflare
> collects sales tax where applicable, based on the billing address on file
> (Billing policy) — there is no published regional price variation for
> Workers Paid itself.
>
> **Scope:** this confirms the Workers Paid plan only. It does **not**
> cover UniLink, and it does not authorise any change to UniConnect's
> code, `wrangler.jsonc`, or Cloudflare account.

---

## 1. Verdict

| Question | Answer |
|---|---|
| Exact plan name | **Workers Paid** (Standard usage model) |
| Exact monthly cost | **$5.00 USD per month, minimum charge, per account** — not per Worker |
| Is $5 flat? | **No. $5 is a minimum, not a flat all-inclusive fee.** It buys the plan plus the included allowances below. Usage above the allowances is billed on top at the published overage rates (§3). If usage stays inside the allowances, the bill is exactly $5. |
| Default CPU per request | **30 seconds (30,000 ms) — CONFIRMED.** The "30 s" figure cited in the last round is correct and is the documented default on Paid. |
| Maximum CPU per request | **5 minutes (300,000 ms)**, opt-in per Worker (§4). Cron Triggers with intervals ≥ 1 hour: up to **15 minutes**. |
| Request allowance | **10 million requests/month included**, then $0.30 per additional million. **No daily cap** on Paid (Free: 100,000/day, hard stop). |
| CPU allowance | **30 million CPU-ms/month included**, then $0.02 per additional million CPU-ms. |
| Egress / bandwidth | **$0.** "There are no additional charges for data transfer (egress) or throughput (bandwidth)" (Pricing). |
| Separate from website plans? | **Yes.** "Workers Paid plan is separate from any other Cloudflare plan (Free, Professional, Business) you may have." Buying Pro/Business for a domain does **not** include Workers Paid, and vice versa. |

---

## 2. Why this matters for UniConnect

From `docs/WORKERS_COMPATIBILITY.md` §2 (prior round, local Node v24.22.1
measurements on this 1.5-shared-CPU VM — **not** Worker CPU timings, so
absolute milliseconds will differ; the orders of magnitude are the point):

| Operation (real code path) | Local median | vs 10 ms Free budget |
|---|---|---|
| OTP `hashOtpCode` — scrypt N=16384 r=8 p=1 | 63.2 ms | 6.3× over |
| OTP verify (scrypt, same params) | ~48 ms | ~4.8× over |
| Better Auth `hashPassword` — scrypt N=16384 r=16 p=1 | 116.6 ms | 11.7× over |
| Better Auth `verifyPassword` | ~111 ms | ~11× over |
| Registration submit, whole request (scrypt ~117 ms + FormData ~13 ms + SHA-256 ~12 ms) | ~145 ms | ~14.5× over |

Every registration, login, and password-reset request pays at least one
scrypt. On Free (10 ms/invocation, hard cap, Error 1102) these requests
cannot succeed. On Paid the default 30,000 ms cap is **~250–600×** the
measured scrypt cost, so scrypt stops being the binding constraint
entirely. No code change and no `limits` change is needed to fix this —
the plan change alone fixes it. (Per the owner's 2026-11-28 decision,
scrypt is **not** weakened to fit Free; that decision stands.)

**Illustrative UniConnect arithmetic (estimate, not a quote):**
10,000 auth-heavy requests/month × ~150 ms CPU each ≈ 1.5 million
CPU-ms — about 5% of the 30 million CPU-ms included. Requests are
likewise far below the 10 million/month included at any realistic
launch scale for one university. **Expected Workers bill at launch
scale: $5.00/month flat**, unless traffic grows past the allowances
(§3) or other products are billed separately (§6).

---

## 3. What the $5 includes, and what is billed on top

All included usage is monthly. The monthly cycle resets on the
subscription renewal date — the day the plan was first subscribed —
not on the 1st of the calendar month (Pricing, footnote 8; Spend
Management docs confirm the billing period starts when the paid
subscription begins).

### Workers (Standard usage model)

| Meter | Included per month | Overage |
|---|---|---|
| Requests (inbound to the Worker) | 10,000,000 | **$0.30 / additional million** |
| CPU time | 30,000,000 CPU-ms | **$0.02 / additional million CPU-ms** |
| Duration (wall-clock) | No charge, no limit (HTTP) | — |

Billing notes from the Pricing page:

- CPU time is billed **only when the Worker runs** (cache miss/bypass).
  Waiting on network/`fetch()`, KV, or a database query does **not**
  count toward CPU time.
- Requests to **static assets are free and unlimited**.
- A WebSocket `Upgrade` counts as one request; WebSocket messages do not.
- Subrequests made *from* the Worker are not billed as requests.
- With Workers Caching enabled, cache hits still count as requests but
  consume no CPU time.
- Service Binding calls to another Worker on the same account: billed as
  one request (the initial invocation) plus the combined CPU time.

**Cloudflare's own worked examples (Pricing page):**

| Scenario | Monthly total |
|---|---|
| 15M requests × 7 ms avg CPU | **$8.00** ($5 + $1.50 requests + $1.50 CPU) |
| 15M requests, 80% static assets, 7 ms avg | **$5.00** (static requests free; dynamic usage inside allowances) |
| Cron 1×/hour × 3 min CPU each (720 reqs) | **$6.99** ($5 + $1.99 CPU) |
| 100M requests × 7 ms avg CPU | **$45.40** ($5 + $27.00 + $13.40) |

Formula: `max($5, $0.30 × max(0, requests − 10M)/1M + $0.02 × max(0, total CPU-ms − 30M)/1M)`.
In practice the invoice is $5 plus each positive overage; the $5 is a
minimum, so low usage never bills below $5 and never bills $0 while
subscribed.

### Other products bundled in / changed by Workers Paid

These are **separate meters** — they have their own included allowances
and overage rates, and (except where noted) are **not** covered by the
$5 beyond their own allowances:

| Product | Free | Paid |
|---|---|---|
| Workers Logs | 200,000 events/day, 3-day retention | 20M events/month included, +$0.60/M, 7-day retention |
| Workers Trace Events Logpush | Not available | Paid-only; 10M/month, +$0.05/M |
| Workers KV | Reads 100k/day; writes/deletes/lists 1k/day; 1 GB stored | Reads 10M/mo +$0.50/M; writes/deletes/lists 1M/mo +$5.00/M; storage 1 GB +$0.50/GB-mo; namespaces unlimited (first 1,000 included, +$0.10 each/mo) |
| Hyperdrive | 100,000 DB queries/day | Unlimited queries |
| Queues | 10,000 ops/day; 24 h retention | 1M ops/mo included +$0.40/M; retention 4 days default, up to 14 days |
| Workflows | 100k requests/day shared; 10 ms CPU; 3,000 steps/day | 10M requests/mo +$0.30/M; 30M CPU-ms/mo +$0.02/M; 500k steps/mo +$0.80/100k |
| D1 | Rows read 5M/day; rows written 100k/day; 5 GB; 10 DBs | Rows read first 25B/mo +$0.001/M; rows written first 50M/mo +$1.00/M; storage first 5 GB +$0.75/GB-mo; first 100k DBs +$0.10 each/mo |
| Durable Objects | Requests 100k/day; duration 13,000 GB-s/day | Requests 1M/mo +$0.15/M; duration 400,000 GB-s/mo +$12.50/M GB-s; KV-backed Durable Objects are Paid-only |
| Vectorize | Limited | Paid plan; 50M queried vector dims/mo included +$0.01/M |
| Email Sending (Cloudflare) | Only to verified destination addresses in the account | 3,000/mo included, then $0.35/1,000; sending to any recipient requires Paid |
| Workers AI | 10,000 Neurons/day free | Same free allocation; above it $0.011/1,000 Neurons (requires Paid) |
| **R2** | 10 GB-month storage/mo; 1M Class A ops/mo; 10M Class B ops/mo | **Same free tier; then Standard storage $0.015/GB-mo, Class A $4.50/M, Class B $0.36/M; egress free.** R2 is billed separately from Workers — see §6. |
| Containers | N/A | 25 GiB-hours mem + 375 vCPU-min + 200 GB-hours disk included/mo, then per-second rates; egress 1 TB/mo included (NA/EU) |

---

## 4. CPU configuration — default, maximum, how to raise it

**Confirmed from the Limits page (updated 2026-11-25) and the Pricing page:**

| | Workers Free | Workers Paid |
|---|---|---|
| CPU time per HTTP request | 10 ms | **5 min (default: 30 seconds)** |
| CPU time per Cron Trigger | 10 ms | 5 min (default 30 s) for intervals < 1 hour; **15 min** for intervals ≥ 1 hour |
| Duration (wall-clock) per HTTP request | No limit | No limit |

- **Default is 30,000 ms.** No configuration is needed to get it: it
  applies automatically to every Worker on a Paid account. UniConnect
  does not need to raise it — measured scrypt costs (~50–120 ms) are
  ~0.2–0.4% of the default.
- **Maximum is 300,000 ms (5 minutes).** To raise it, per Worker:

  **Option A — Wrangler config (recommended; code-reviewed, versioned).**
  In `wrangler.jsonc` (TOML form; the JSON form is
  `"limits": { "cpu_ms": 300000 }`):

  ```toml
  [limits]
  cpu_ms = 300_000
  ```

  Then redeploy. `limits` is only supported on the Standard usage
  model, and limits are only enforced when deployed to Cloudflare's
  network, not in local development (Wrangler Configuration docs).
  `cpu_ms` is the maximum CPU time per invocation in milliseconds;
  the sibling field is `subrequests` (see §5).

  **Option B — Dashboard.** Workers & Pages → select the Worker →
  **Settings** → adjust the CPU time limit (Limits page).

- **Current UniConnect state:** `wrangler.jsonc` (HEAD `1ae2b820`,
  working copy checked 2026-11-28) contains **no `[limits]` block**,
  so the Paid default of 30,000 ms would apply as-is. **No change to
  `wrangler.jsonc` is proposed or made in this research task.**
- **What counts as CPU time:** only time the CPU spends executing
  Worker code. Waiting on `fetch()`, KV reads, or database queries
  does **not** count. Average Worker: ~2.2 ms/request (Limits page);
  auth/SSR/large-payload workloads typically 10–20 ms.
- **If the limit is exceeded:** the invocation is terminated and
  Cloudflare returns **Error 1102** (`Worker exceeded resource
  limits`, outcome `exceededCpu` in analytics/Logpush). Each isolate
  has some built-in flexibility for infrequent overruns; consistent
  overruns are terminated at the configured limit. Raising the limit
  increases the billable CPU-ms ceiling per invocation — it does not
  change the per-ms rate.

---

## 5. What else changes vs Free

From the Limits page account-plan table (Free → Paid):

| Feature | Free | Paid |
|---|---|---|
| Requests | 100,000/day | **No limit** (10M/mo included, then billed) |
| CPU time | 10 ms | 5 min (default 30 s) |
| Memory per isolate | 128 MB | 128 MB (**unchanged**) |
| Subrequests per invocation | 50 | **10,000** (configurable up to 10,000,000 via `limits.subrequests`) |
| Simultaneous outgoing connections / request | 6 | 6 (**unchanged**) |
| Environment variables per Worker | 64 | **128** (5 KB each, unchanged) |
| Worker size (uncompressed) | 64 MiB | 64 MiB (**unchanged**) |
| Worker startup time | 1 second | 1 second (**unchanged**) |
| Number of Workers per account | 100 | **500** |
| Version retention | 30 days | 30 days (**unchanged**) |
| Cron Triggers per account | 5 | **1,000** |
| Static Asset files per Worker version | 20,000 | **100,000** (25 MiB each, unchanged) |
| Request body size | Depends on the domain's website plan (Free/Pro 100 MB), not the Workers plan | Same — Workers Paid does not change it |

Non-limit changes: Logpush and Vectorize become available; KV-backed
Durable Objects become available; Hyperdrive query cap is removed;
Email Sending to arbitrary recipients becomes available; Workers AI
usage above the free Neuron allocation becomes billable instead of
blocked.

---

## 6. What happens when usage exceeds the included allowance

**On Paid, overage is billed — not blocked.** There is no daily
request cap and no hard request ceiling. Requests above 10M/month and
CPU-ms above 30M/month simply accrue charges at $0.30/M requests and
$0.02/M CPU-ms (§3). The bill grows; the site keeps serving.

**Error-code behaviour, by situation:**

| Situation | Behaviour |
|---|---|
| Free plan, > 100,000 requests/day | **Error 1027** (daily limit exceeded). Fail-open routes bypass the Worker; fail-closed routes return the 1027 page. Resets midnight UTC. **Does not apply on Paid** — Paid has no daily request limit. |
| Any plan, invocation exceeds its CPU (or memory) limit | **Error 1102** (`Worker exceeded resource limits`; `exceededCpu` / `exceededMemory`). On Free this is the 10 ms cap; on Paid it is the 30 s default (or the raised `cpu_ms`) cap. |
| Paid, spending limit reached (only if the owner sets one — §6.1) | New Worker invocations are **blocked** until the next billing period or until the limit is raised/turned off/removed. Static assets continue to be served; Cron Trigger and Queue consumer invocations are paused. Cloudflare's Spend Management page does not name a public error code for this block, so none is asserted here. |

### 6.1 Cost control: spending limits and alerts (recommended before enabling)

Cloudflare Spend Management (beta, announced 2026-11-13) lets the
account set a hard Workers spending limit and/or email alerts:

- Dashboard: **Billing → Spend Management → Workers row → Edit the
  spending limit** → enter **Monthly limit (USD)** → Save limit →
  confirm it shows **On**. (Needs permission to edit billing settings.)
- The limit counts **request + CPU charges after included usage**; it
  excludes the $5 subscription fee and excludes other products (a
  Workers limit does not cover Durable Objects, KV, R2, Workers AI, etc. —
  each product needs its own limit/alert).
- A limit created in the dashboard has **no email recipient by default**;
  add a `notification_email` to be told when it trips (alerts fire at
  80% and 100% of the threshold; email alerts alone never block usage).
- Blocking is not instantaneous and metering delays can let spend
  exceed the limit slightly; the invoice is the final record.
- To resume: raise the limit above current spend, turn it off, remove
  it, or wait for the next billing period (the block expires; the
  configured limit carries over).
- Suggested posture for UniConnect (decision for the owner, not done
  here): set a low Workers spending limit (e.g. $10–$20) **plus** an
  email alert, so a runaway or abusive traffic spike pauses the Worker
  instead of producing an open-ended bill. Note the trade-off: a tripped
  limit takes the live site's dynamic paths offline until the owner acts.

### 6.2 Costs outside the Workers bill (UniConnect-specific caveats)

- **R2 (ID card images):** billed separately from Workers Paid.
  Free tier 10 GB-month storage, 1M Class A ops, 10M Class B ops per
  month; then $0.015/GB-mo storage, $4.50/M Class A (writes/lists/
  deletes), $0.36/M Class B (reads). Egress free. At UniConnect's
  expected volume (a few thousand ID images, each viewed a handful of
  times) this should stay inside the free tier, but it is a separate
  meter — the $5 does not "include R2" beyond that free tier.
  `wrangler.jsonc` still has the placeholder bucket name
  `REPLACE-ME-uniconnect-id-images`; no bucket exists yet.
- **Neon (Postgres) and Gemini (ID verification):** external providers,
  billed by them, not by Cloudflare. Not covered by Workers Paid.
- **Email delivery:** depends on the provider the owner chooses. If
  Cloudflare Email Sending were used, Paid includes 3,000/mo then
  $0.35/1,000 (§3). UniConnect's current design uses an external email
  provider via a durable outbox — that provider's cost is separate.
- **Payment failure:** 5-day grace period to resolve; then the account
  is automatically downgraded to Free and paid features are lost until
  the outstanding balance is paid and each product is re-subscribed
  (How Cloudflare billing works).

---

## 7. Exact steps to enable it (dashboard) — NOT performed

> These steps are **for the owner to perform, only on explicit
> go-ahead**. They were **not** performed in this task. No payment
> method was added and no plan was changed.

**Prerequisite — payment method.** A card (or PayPal) must be on file
first. Cloudflare accepts Visa, Mastercard, American Express,
Discover, PayPal, and UnionPay (Billing policy). Dashboard path:
**Manage Account → Billing → Payment info / Payment methods** → add
the method and billing address. Only a Super Administrator (or a
member with billing permissions) can add payment methods and change
plans.

**Enable Workers Paid:**

1. Sign in to the Cloudflare dashboard
   ([dash.cloudflare.com](https://dash.cloudflare.com)) and select the
   correct account in the account switcher (the account that owns the
   UniConnect Worker — verify this before paying; Workers Paid is
   **per account**).
2. Go to **Workers & Pages → Plans** (the dashboard's "Workers plans"
   page; Cloudflare's docs link to it as "Go to **Workers plans**").
   Direct deep link used by Cloudflare's own docs for this page:
   `dash.cloudflare.com/?to=/:account/workers/plans`.
3. Choose **Workers Paid** and confirm the purchase with the payment
   method on file. The purchase confirmation states the recurring
   terms: a continuous month-to-month subscription, billed monthly to
   the designated payment method until cancelled through the dashboard
   before the next billing period; **minimum one-month purchase
   obligation**.
4. Verify: back on **Workers & Pages**, the plan shows as **Paid**
   (Workers Paid). The billing date becomes the day of activation;
   future charges fall on that day each month, and the included-usage
   month resets on that date.
5. **Redeploy the Worker afterwards.** Cloudflare's docs note (for
   Browser Run, same plan machinery) that a Worker upgraded to Paid
   may still hit Free limits until redeployed, so redeploy to ensure
   usage is associated with the new plan. No `wrangler.jsonc` change
   is needed for the default 30 s CPU limit.
6. Recommended immediately after enabling: set the Spend Management
   limit/alert in **Billing → Spend Management** (§6.1).

**Alternative activation route (not recommended for this task):**
since 2026-11-25 Cloudflare also allows activating Workers Paid from
the `cf` CLI (`cf` ≥ 1.0.0-rc.5, re-authenticated) or via MCP clients
that support elicitation. The dashboard route above is the documented,
auditable path; do not use CLI/MCP activation without the same
explicit go-ahead.

**Can it be enabled then disabled? Yes — with these terms:**

- **Disable / cancel:** Dashboard → **Billing → Subscriptions** →
  find the Workers Paid subscription → **Cancel** → select a reason →
  **Confirm**. (For some subscriptions Cloudflare shows "switch to
  Free" instead of a Cancel button; that switch is the cancellation.)
- **Timing:** cancellations and downgrades take effect **at the end of
  the current billing period**, not immediately. Paid features remain
  available until then.
- **No refunds:** "You will be billed for the full monthly period in
  which you cancel and no refunds will be given." Minimum one-month
  purchase obligation. Make plan changes/cancellations at least
  **24 hours before the billing date** to avoid timing issues.
- After the period ends the account returns to Workers Free
  (100,000 requests/day, 10 ms CPU/invocation) — so disabling Paid
  would immediately re-break UniConnect login/registration (§2).
  Disabling is reversible by re-subscribing, with a new billing date.

---

## 8. Caveats and open points for the owner

1. **$5 is a floor, not a ceiling.** At UniConnect's expected scale
   the bill should be exactly $5/month for Workers, but a traffic
   spike, a bot loop, or heavy Gemini-driven CPU (JSON stringify of
   large payloads, ~78 ms local in the prior round) accrues overage
   at the §3 rates. Set the spending limit (§6.1) before relying on
   the $5 figure.
2. **Worker CPU ≠ local Node CPU.** The 47–117 ms scrypt figures are
   local-Node measurements. Cloudflare's isolates run on faster
   server hardware, so real Worker CPU per scrypt is likely lower —
   but scrypt is *designed* to cost ~50–100 ms, so no plausible
   hardware closes the 5–12× gap to the 10 ms Free budget. The Paid
   conclusion does not depend on the exact number: even 117 ms is
   0.4% of the 30,000 ms default.
3. **Raising `cpu_ms` to 300,000 ms is not needed and not
   recommended now.** The default 30 s already covers every known
   UniConnect path by ~250×. Raising it only raises the ceiling for
   a runaway invocation (and its billable CPU-ms). Revisit only if a
   real invocation approaches 30 s of CPU — none does today.
4. **Taxes and billing date.** Sales tax may be added based on the
   billing address; the billing/included-usage month starts on the
   activation day, not the 1st.
5. **R2, Neon, Gemini, and email are separate bills** (§6.2). This
   confirmation covers Workers Paid only; total UniConnect running
   cost is $5/month (Workers) + whatever those providers charge
   (expected $0 at launch scale inside their free tiers, to be
   confirmed separately when each is provisioned).
6. **Docs change.** Cloudflare updated the Pricing page 2026-11-18
   and the Limits page 2026-11-25; Spend Management is beta
   (announced 2026-11-13) and its screens may change. Re-check the
   §9 pages on the day of activation.
7. **No live proof yet.** This is a documentation confirmation only.
   Live proof requires the owner to enable Paid (or not), redeploy,
   and run a real registration/login — none of which has happened.

---

## 9. Sources (all Cloudflare official docs unless noted)

- Workers Pricing — https://developers.cloudflare.com/workers/platform/pricing/
  (updated 2026-11-18; crawled 2026-11-28 05:45 UTC)
- Workers Limits — https://developers.cloudflare.com/workers/platform/limits/
  (updated 2026-11-25; crawled 2026-11-28 05:21 UTC)
- Wrangler Configuration — Limits (`limits.cpu_ms`, `limits.subrequests`)
  — https://developers.cloudflare.com/workers/wrangler/configuration/
- Spending limits and alerts — https://developers.cloudflare.com/billing/manage/spend-management/
  (updated 2026-11-13)
- Cancel Cloudflare subscriptions — https://developers.cloudflare.com/billing/manage/cancel-subscription/
  (updated 2026-05-29)
- How Cloudflare billing works — https://developers.cloudflare.com/billing/understand/how-billing-works/
- Billing policy — https://developers.cloudflare.com/billing/understand/billing-policy/
- Activate Cloudflare subscriptions from the CLI and MCP (changelog, 2026-11-25)
  — https://developers.cloudflare.com/changelog/post/2026-11-25-activate-pay-as-you-go-cli-mcp/
- Run Workers for up to 5 minutes of CPU-time (changelog, 2025-03-26)
  — https://developers.cloudflare.com/changelog/post/2025-03-25-higher-cpu-limits/
- Email Service Pricing — https://developers.cloudflare.com/email-service/platform/pricing/
  (updated 2026-11-24)
- Dashboard deep links named in Cloudflare's own docs:
  Workers plans (`dash.cloudflare.com/?to=/:account/workers/plans`),
  Billing / Spend Management (via `dash.cloudflare.com`).
- Third-party corroboration only for the click-by-click enablement
  sequence (add payment method under Manage Account → Billing, then
  Workers & Pages → Plans), which Cloudflare's docs describe by page
  name but not as a numbered walkthrough:
  https://www.amabledata.com/docs/cloudflare/plans-and-billing
- Prior-round UniConnect evidence cited in §2:
  `docs/WORKERS_COMPATIBILITY.md` §2 and §9 (repo, uncommitted work,
  HEAD `1ae2b820`).

---

*Prepared 2026-11-28 (Stream A — Workers Paid confirmation research).
Research only. Nothing was activated, billed, committed, pushed, or
deployed. The only file created by this task is this document.*

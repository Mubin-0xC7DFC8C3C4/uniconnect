#!/usr/bin/env node
/**
 * End-to-end harness — UniConnect Option 3, BUILT bundle through the proxy.
 *
 * Same flow as scripts/e2e-proxy.mjs (registration → admin approve/reject
 * → login → logout, through the local proxy Worker), but the upstream is
 * the BUILT node-server bundle (`node .output/server/index.mjs`, the exact
 * artifact Render starts) instead of the Vite dev server, and the database
 * is a REAL local PostgreSQL (throwaway cluster, migrations 0001-0005
 * applied, admin seeded directly) instead of in-memory PGLite. The DB
 * oracle is a `pg` Pool — the same driver path production uses.
 *
 * SETUP (local test fixture only, NOT part of the product):
 * - PostgreSQL 16 cluster on 127.0.0.1:5433, database `uniconnect_e2e`
 *   (see /tmp/uniconnect-pg/; created for this verification run).
 * - Admin `e2e-built-admin@e2e-test.example` seeded in that database;
 *   its password lives in /tmp/uniconnect-pg/admin-pw.txt (random per
 *   setup, never printed). The DB password lives in
 *   /tmp/uniconnect-pg/pw.txt. If those files are absent the script
 *   fails fast with a clear message.
 *
 * NODE_ENV=development (not production): the local storage driver and
 * the log-only email adapter are refused in production by design
 * (`STORAGE_DRIVER=local` → "Local storage is not allowed in
 * production"), and there is no live Supabase/email here. The built
 * bundle, the `pg` Pool path, the proxy, and the browser flow are all
 * production-shaped; only the storage/email adapters are dev-mode.
 * No GEMINI_API_KEY is set, so registrations land `pending_review` via
 * the real fail-closed path, exactly as in the dev-server harness.
 *
 * Run: `node scripts/e2e-proxy-built.mjs` (after `vite build` +
 * `node scripts/copy-pglite-assets.mjs`, with the local Postgres
 * cluster up and migrated). Exits 0 only when every PROVEN step passes.
 * All identities and images are SYNTHETIC fixtures (never real data).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const UPSTREAM_PORT = 8790;
const UPSTREAM = `http://127.0.0.1:${UPSTREAM_PORT}`;
const PROXY_PORT = 8787;
const BASE = `http://127.0.0.1:${PROXY_PORT}`;
const ROOT = fileURLToPath(new URL("..", import.meta.url));

// ── Synthetic fixtures (invented for this run — never real data) ───────────
// Minimal valid images: magic bytes + a distinct payload. The server only
// trusts magic bytes + size, so these are faithful fixtures. The front
// image for student A is 1 MB to prove the proxy streams a large body
// instead of buffering it.
const FRONT_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(1024 * 1024 - 8, 0x41),
]);
const BACK_JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from("SIMULATED-BACK-ID-IMAGE-BUILT-E2E", "ascii"),
]);

const ADMIN = {
  name: "E2E Built Admin",
  email: "e2e-built-admin@e2e-test.example",
  // Password is read from /tmp/uniconnect-pg/admin-pw.txt in main()
  // (seeded by the setup step) — assigned below, never generated here.
  password: "",
};

// Per-run identities (2026-11-29): run 2 of this script failed because
// the fixed identities collided with run 1's rows in the shared fixture
// database (duplicate email/student ID -> no navigation -> timeouts).
// A run suffix makes every run's students unique, so re-runs are safe.
const RUN_ID = Date.now().toString(36);
const RUN_PHONE_BASE = 10000000 + (Date.now() % 89999998);

const STUDENT_A = {
  fullName: `E2E Built Approve ${RUN_ID}`,
  studentId: `BUILT-${RUN_ID}-200001`,
  phone: `+88017${RUN_PHONE_BASE}`,
  email: `e2e-built-approve-${RUN_ID}@e2e-test.example`,
  password: `E2eBuiltA-${randomBytes(8).toString("hex")}!`,
};

const STUDENT_B = {
  fullName: `E2E Built Reject ${RUN_ID}`,
  studentId: `BUILT-${RUN_ID}-200002`,
  phone: `+88017${RUN_PHONE_BASE + 1}`,
  email: `e2e-built-reject-${RUN_ID}@e2e-test.example`,
  password: `E2eBuiltB-${randomBytes(8).toString("hex")}!`,
};

// ── Step runner ────────────────────────────────────────────────────────────
const results = [];
async function step(id, label, fn) {
  const started = Date.now();
  try {
    const detail = (await fn()) ?? "";
    results.push({ id, label, status: "PASS", detail, ms: Date.now() - started });
    console.log(`PASS ${id} ${label}${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ id, label, status: "FAIL", detail: message, ms: Date.now() - started });
    console.log(`FAIL ${id} ${label} — ${message}`);
  }
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function summary() {
  console.log("\n=== e2e-proxy-built (built bundle through proxy) summary ===");
  for (const r of results) {
    console.log(`${r.status} ${r.id} ${r.label}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  const failed = results.filter((r) => r.status !== "PASS").length;
  const proven = results.filter((r) => r.status === "PASS").length;
  console.log(`\n${proven} passed, ${failed} failed, ${results.length} total`);
  return failed === 0;
}

// ── Main ───────────────────────────────────────────────────────────────────
async function main() {
  // Fixture gate: this harness needs the throwaway local Postgres cluster
  // (migrated + admin seeded, see the header) and a current node-server
  // build. On a machine without them it SKIPS (exit 0, clearly labelled)
  // instead of failing — the dev-server proxy harness
  // (scripts/e2e-proxy.mjs) is the one that runs everywhere.
  const missing = [];
  for (const f of ["/tmp/uniconnect-pg/pw.txt", "/tmp/uniconnect-pg/admin-pw.txt"]) {
    if (!existsSync(f)) missing.push(f);
  }
  if (!existsSync(join(ROOT, ".output", "server", "index.mjs"))) {
    missing.push(".output/server/index.mjs (run `npm run build` first)");
  }
  if (missing.length > 0) {
    console.log(`[e2e-proxy-built] SKIP — local fixture absent: ${missing.join(", ")}`);
    return;
  }

  const workdir = await mkdtemp(join(tmpdir(), "uniconnect-e2e-built-"));
  const storageRoot = join(workdir, "id-images");
  const frontPath = join(workdir, "id-front.png");
  const backPath = join(workdir, "id-back.jpg");
  await writeFile(frontPath, FRONT_PNG);
  await writeFile(backPath, BACK_JPEG);

  // Env for the BUILT server. DATABASE_URL points at the throwaway
  // local PostgreSQL (password from /tmp/uniconnect-pg/pw.txt — the
  // cluster was created for this verification run, see the header).
  // No GEMINI_API_KEY (fail-closed path), no Supabase/R2/email-provider
  // credentials. Random secret, never printed. BETTER_AUTH_URL /
  // APP_BASE_URL name the PROXY origin, not the upstream — the Option 3
  // invariant. NODE_ENV=development so the local storage + log email
  // dev adapters are allowed (production refuses them by design).
  const dbPw = readFileSync("/tmp/uniconnect-pg/pw.txt", "utf8").trim();
  const builtEnv = {
    ...process.env,
    NODE_ENV: "development",
    DATABASE_URL: `postgres://uniconnect_e2e:${dbPw}@127.0.0.1:5433/uniconnect_e2e?sslmode=require`,
    BETTER_AUTH_SECRET: `e2e-built-secret-${randomBytes(16).toString("hex")}`,
    BETTER_AUTH_URL: BASE,
    APP_BASE_URL: BASE,
    EMAIL_PROVIDER: "log",
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_ROOT: storageRoot,
  };
  // The admin was seeded into the local Postgres by the setup step; its
  // password lives in /tmp/uniconnect-pg/admin-pw.txt (random per setup).
  ADMIN.password = readFileSync("/tmp/uniconnect-pg/admin-pw.txt", "utf8").trim();

  const { chromium } = await import("playwright");
  const { default: pg } = await import("pg");

  let browser;
  let wrangler = null;
  let built = null;
  let pool = null;
  try {
    // Boot the BUILT node-server bundle (the exact Render artifact).
    built = spawn(
      "node",
      [".output/server/index.mjs"],
      { cwd: ROOT, env: { ...builtEnv, PORT: String(UPSTREAM_PORT) }, stdio: ["ignore", "pipe", "pipe"] },
    );
    built.stdout.on("data", (d) => {
      for (const line of d.toString().split("\n")) {
        if (line.trim()) console.log(`[built] ${line}`);
      }
    });
    built.stderr.on("data", (d) => {
      for (const line of d.toString().split("\n")) {
        if (line.trim()) console.log(`[built:err] ${line}`);
      }
    });
    built.on("error", (err) => {
      console.log(`[e2e-proxy-built] built server spawn error: ${err.message}`);
    });
    console.log(`[e2e-proxy-built] built server starting on ${UPSTREAM}`);

    // Prove the UPSTREAM answers directly before the proxy is even
    // started: if the dev server never comes up, fail fast here with a
    // clear message instead of letting the proxy warm-up loop (or a
    // browser navigation) time out opaquely later.
    let upstreamOk = false;
    for (let i = 0; i < 30 && !upstreamOk; i += 1) {
      try {
        const res = await fetch(`${UPSTREAM}/api/health`, {
          signal: AbortSignal.timeout(5000),
        });
        upstreamOk = res.status === 200 || res.status === 503;
        if (upstreamOk) {
          console.log(`[e2e-proxy-built] upstream answers directly: HTTP ${res.status}`);
        }
      } catch {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    if (!upstreamOk) {
      throw new Error("built server never answered /api/health directly — aborting before the proxy starts");
    }

    // Boot the real proxy Worker locally, pointed at the dev server.
    wrangler = spawn(
      "npx",
      [
        "wrangler",
        "dev",
        "--port",
        String(PROXY_PORT),
        "--var",
        `RENDER_ORIGIN:${UPSTREAM}`,
      ],
      // detached: wrangler spawns workerd + esbuild children that
      // survive a plain child.kill() and keep holding the proxy port
      // (verified 2026-11-29: a leaked workerd held :8787 across runs).
      // The finally block kills the whole process group instead.
      { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: true },
    );
    let wranglerLog = "";
    const logWrangler = (d) => {
      const text = d.toString();
      wranglerLog += text;
      for (const line of text.split("\n")) {
        if (line.trim()) console.log(`[wrangler] ${line}`);
      }
    };
    wrangler.stdout.on("data", logWrangler);
    wrangler.stderr.on("data", logWrangler);
    wrangler.on("error", (err) => {
      console.log(`[e2e-proxy-built] wrangler spawn error: ${err.message}`);
    });

    // Warm-up: the proxy must answer /api/health with the live DB probe
    // reachable (degraded/503 by design with the log-only email adapter
    // absent — the database check itself must still say reachable).
    let health = null;
    const deadline = Date.now() + 120000;
    let attempts = 0;
    while (Date.now() < deadline) {
      attempts += 1;
      try {
        const res = await fetch(`${BASE}/api/health`, {
          // A hung proxy/upstream must not wedge this loop forever: the
          // first run proved a fetch with no timeout can hang indefinitely.
          signal: AbortSignal.timeout(5000),
        });
        health = { http: res.status, body: await res.json() };
        break;
      } catch (err) {
        if (attempts % 6 === 0) {
          console.log(`[e2e-proxy-built] warm-up attempt ${attempts} still waiting: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (wrangler.exitCode !== null) {
          throw new Error(
            `wrangler dev exited (code ${wrangler.exitCode}) before answering; log tail: ${wranglerLog.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    await step("B-01", "GET /api/health THROUGH PROXY answers; live DB probe reachable", async () => {
      expect(health !== null, "proxy never answered /api/health");
      expect(health.body && typeof health.body.status === "string", "health body has no status");
      const flat = JSON.stringify(health.body);
      expect(
        flat.includes("database reachable"),
        `health body does not report the DB reachable: ${flat.slice(0, 300)}`,
      );
      return `HTTP ${health.http} via proxy, status=${health.body.status}`;
    });

    // DB oracle: a `pg` Pool on the SAME local Postgres the built
    // server uses — the production driver path, not PGLite.
    pool = new pg.Pool({
      connectionString: `postgres://uniconnect_e2e:${dbPw}@127.0.0.1:5433/uniconnect_e2e`,
    });
    const dbq = async (text, params = []) =>
      (await pool.query(text, params)).rows;
    const requestStatus = async (id) => {
      const rows = await dbq(`select status from verification_requests where id = $1`, [id]);
      return rows[0]?.status;
    };

    // The admin was seeded by the setup step (see the header) — verify
    // it exists instead of seeding again (re-seeding would collide on
    // the unique email).
    const adminRows = await dbq(
      `select u.id from "user" u join admin_roles ar on ar.user_id = u.id where u.email = $1 and ar.role = 'platform_admin'`,
      [ADMIN.email],
    );
    if (adminRows.length !== 1) {
      throw new Error(
        `expected exactly 1 seeded platform admin for ${ADMIN.email}, found ${adminRows.length} — run the setup in the header first`,
      );
    }

    const originHeaders = { Origin: BASE, Referer: `${BASE}/login` };

    await step("B-02", "POST /api/auth/sign-up/email THROUGH PROXY -> 404 (native sign-up does not exist)", async () => {
      const res = await fetch(`${BASE}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { ...originHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          name: "E2E Should Not Exist",
          email: "e2e-should-not-exist@e2e-test.example",
          password: `E2eNope-${randomBytes(8).toString("hex")}!`,
        }),
      });
      expect(res.status === 404, `expected 404, got ${res.status}`);
      const ghost = await dbq(`select id from "user" where email = $1`, [
        "e2e-should-not-exist@e2e-test.example",
      ]);
      expect(ghost.length === 0, "sign-up attempt created a user");
      return "404, no user created";
    });

    await step("B-03", "POST /api/auth/sign-in/email THROUGH PROXY with wrong credentials -> 401", async () => {
      const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { ...originHeaders, "content-type": "application/json" },
        body: JSON.stringify({ email: "nobody@e2e-test.example", password: "WrongPass1" }),
      });
      expect(res.status === 401, `expected 401, got ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return "401 invalid credentials";
    });

    await step("B-04", "GET /register THROUGH PROXY serves the registration page", async () => {
      const res = await fetch(`${BASE}/register`);
      expect(res.status === 200, `expected 200, got ${res.status}`);
      const html = await res.text();
      expect(html.includes("Full Name"), "register page has no Full Name field");
      return "200, Full Name field present";
    });

    browser = await chromium.launch({ headless: true });

    async function waitForHydrated(page, selector) {
      await page.waitForFunction(
        (sel) => {
          // `document` here is the BROWSER's document: this callback
          // runs inside the page, not in Node.
          // eslint-disable-next-line no-undef
          const el = document.querySelector(sel);
          if (!el) return false;
          return Object.keys(el).some(
            (k) => k.startsWith("__reactFiber") || k.startsWith("__reactProps"),
          );
        },
        selector,
        { timeout: 120000, polling: 500 },
      );
    }

    async function fillStable(page, selector, value) {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await page.locator(selector).fill(value);
        await page.waitForTimeout(800);
        if ((await page.locator(selector).inputValue()) !== value) continue;
        await page.waitForTimeout(800);
        if ((await page.locator(selector).inputValue()) === value) return;
      }
      throw new Error(`field ${selector} did not hold its value (hydration race?)`);
    }

    async function login(page, email, password, expectUrl) {
      await page.goto(`${BASE}/login`);
      await waitForHydrated(page, "#email");
      await fillStable(page, "#email", email);
      await fillStable(page, "#password", password);
      await page.getByRole("button", { name: "Log in" }).click();
      await page.waitForURL(expectUrl, { timeout: 60000 });
    }

    async function registerStudent(page, s, consent) {
      await page.goto(`${BASE}/register`);
      await waitForHydrated(page, "#fullName");
      await fillStable(page, "#fullName", s.fullName);
      await fillStable(page, "#studentId", s.studentId);
      await page.locator("#idFront").setInputFiles(frontPath);
      await page.locator("#idBack").setInputFiles(backPath);
      // Gemini consent checkbox (2026-11-29): A consents, B does not —
      // both must still register to pending_review (manual review is
      // the production path; the gate is off in this run).
      if (consent) await page.locator("#geminiConsent").check();
      await page.getByRole("button", { name: "Continue" }).click();
      try {
        await page.locator("#phone").waitFor({ timeout: 30000 });
      } catch {
        const errors = await page.locator("body").innerText();
        throw new Error(
          `step 1 did not advance; visible page text: ${errors.slice(0, 600)}`,
        );
      }
      await fillStable(page, "#phone", s.phone);
      await fillStable(page, "#email", s.email);
      await fillStable(page, "#password", s.password);
      await fillStable(page, "#confirmPassword", s.password);
      await page.getByRole("button", { name: "Submit for verification" }).click();
      await page.waitForURL(/\/verification/, { timeout: 120000 });
      await page.getByText("Verification in progress").waitFor({ timeout: 60000 });
    }

    async function waitForHydratedButton(page, labelPattern) {
      await page.waitForFunction(
        (pattern) => {
          const re = new RegExp(pattern);
          // eslint-disable-next-line no-undef
          const btn = [...document.querySelectorAll("button")].find((b) =>
            re.test(b.textContent ?? ""),
          );
          if (!btn) return false;
          return Object.keys(btn).some(
            (k) => k.startsWith("__reactFiber") || k.startsWith("__reactProps"),
          );
        },
        labelPattern,
        { timeout: 120000, polling: 500 },
      );
    }

    async function openApplication(page, studentName) {
      await page.goto(`${BASE}/admin`);
      await waitForHydratedButton(page, "Applications");
      await page.getByRole("button", { name: /Applications/ }).first().click();
      const row = page.locator("tr", { hasText: studentName }).first();
      try {
        await row.waitFor({ timeout: 60000 });
      } catch {
        const text = await page.locator("body").innerText();
        throw new Error(
          `no queue row for ${studentName}; page at ${page.url()} shows: ${text.slice(0, 800)}`,
        );
      }
      await row.getByRole("button", { name: "Review", exact: true }).click();
      await page.locator("#review-decision-reason").waitFor({ timeout: 60000 });
    }

    async function signOut(page) {
      try {
        await page.getByLabel("Account menu").click({ timeout: 10000 });
        await page.getByRole("menuitem", { name: "Sign out" }).click({ timeout: 10000 });
        await page.waitForURL(/\/login/, { timeout: 30000 });
        return "UI sign out";
      } catch {
        const res = await page.context().request.post(`${BASE}/api/auth/sign-out`, {
          headers: { Origin: BASE, "content-type": "application/json" },
          data: {},
        });
        expect(res.status() === 200, `API sign-out returned ${res.status()}`);
        await page.goto(`${BASE}/dashboard`);
        await page.waitForURL(/\/login/, { timeout: 30000 });
        return "API sign-out (UI menu not reached)";
      }
    }

    async function assertSettledPath(page, expectedPath) {
      await page.waitForTimeout(2500);
      const actual = new URL(page.url()).pathname;
      expect(
        actual === expectedPath,
        `expected settled path ${expectedPath}, got ${actual}`,
      );
    }

    // ── P-05: register student A over the real UI, THROUGH THE PROXY ──
    // (1 MB front image proves the proxy streams large upload bodies.)
    const ctxA = await browser.newContext();
    const pageA = await ctxA.newPage();
    pageA.setDefaultTimeout(60000);
    let requestA = null;
    await step("B-05", "register student A via UI THROUGH PROXY (1 MB front image) -> /verification, pending_review", async () => {
      await registerStudent(pageA, STUDENT_A, true);
      const bodyText = (await pageA.locator("body").innerText()).toLowerCase();
      expect(
        bodyText.includes("verification in progress"),
        `verification page shows no pending state; url=${pageA.url()} body starts: ${(await pageA.locator("body").innerText()).slice(0, 400)}`,
      );
      const profiles = await dbq(
        `select status from student_profiles where personal_email = $1`,
        [STUDENT_A.email],
      );
      expect(profiles.length === 1, "no student_profiles row for A");
      expect(profiles[0].status === "pending_review", `profile status is ${profiles[0].status}`);
      const reqs = await dbq(
        `select vr.id, vr.status from verification_requests vr
          join "user" u on u.id = vr.user_id where u.email = $1`,
        [STUDENT_A.email],
      );
      expect(reqs.length === 1, "no verification_requests row for A");
      expect(reqs[0].status === "pending_review", `request status is ${reqs[0].status}`);
      requestA = reqs[0].id;
      // Consent recorded (A ticked the box) + Gemini NEVER ran: the
      // gate is off in this run, so ocr_json is null and the request
      // is owned by manual review — the production path.
      const consentA = await dbq(
        `select gemini_consent, gemini_consent_at, ocr_json from verification_requests where id = $1`,
        [requestA],
      );
      expect(consentA[0].gemini_consent === true, "gemini_consent must be true for A");
      expect(consentA[0].gemini_consent_at !== null, "gemini_consent_at must be set for A");
      expect(consentA[0].ocr_json === null, "ocr_json must be null — Gemini must not have run");
      const docs = await dbq(
        `select side, byte_size from id_documents where verification_request_id = $1`,
        [requestA],
      );
      expect(docs.length === 2, `expected 2 id_documents, got ${docs.length}`);
      const front = docs.find((d) => d.side === "front");
      expect(
        front && Number(front.byte_size) > 1024 * 1024 - 1024,
        `front image did not arrive whole through the proxy (byte_size=${front?.byte_size})`,
      );
      const otps = await dbq(
        `select id from otp_codes where identifier = $1 and purpose = 'signup_email'`,
        [STUDENT_A.email],
      );
      expect(otps.length >= 1, "no signup OTP row was issued (best-effort issue)");
      const tokens = await dbq(
        `select token_hash from verification_status_tokens where verification_request_id = $1`,
        [requestA],
      );
      expect(tokens.length === 1, "no status token issued at registration");
      return `request pending_review, 2 id_documents, 1 MB front image intact, OTP issued`;
    });

    // ── P-06: admin approves A over the real UI, THROUGH THE PROXY ──
    const ctxAdmin = await browser.newContext();
    const pageAdmin = await ctxAdmin.newPage();
    pageAdmin.setDefaultTimeout(60000);
    await step("B-06", "admin approves A via UI THROUGH PROXY -> profile active, decision email enqueued", async () => {
      await login(pageAdmin, ADMIN.email, ADMIN.password, /\/dashboard|\/admin/);
      await openApplication(pageAdmin, STUDENT_A.fullName);
      // Manual review is the PRODUCTION verification path: the admin
      // must see the submitted details and BOTH ID images side by side
      // (loaded through the authorized image endpoint) before deciding.
      const detailText = await pageAdmin.locator("body").innerText();
      expect(detailText.includes(STUDENT_A.fullName), "review detail must show the submitted name");
      expect(
        detailText.includes(STUDENT_A.studentId.replace(/-/g, "").toUpperCase()),
        "review detail must show the submitted student ID (normalised)",
      );
      await pageAdmin.getByAltText("ID card front").waitFor({ timeout: 60000 });
      await pageAdmin.getByAltText("ID card back").waitFor({ timeout: 60000 });
      await pageAdmin.getByRole("button", { name: "Approve", exact: true }).click();
      await pageAdmin.getByRole("button", { name: "Confirm Approve" }).click();
      await pageAdmin.getByText("Application approved.").waitFor({ timeout: 60000 });
      expect(
        (await requestStatus(requestA)) === "approved",
        `request status is ${await requestStatus(requestA)}`,
      );
      const profiles = await dbq(
        `select status from student_profiles where personal_email = $1`,
        [STUDENT_A.email],
      );
      expect(profiles[0].status === "active", `profile status is ${profiles[0].status}`);
      const reviews = await dbq(
        `select decision from admin_reviews where verification_request_id = $1`,
        [requestA],
      );
      expect(reviews.length === 1 && reviews[0].decision === "approved", "no approved admin_reviews row");
      const outbox = await dbq(
        `select id from email_outbox where verification_request_id = $1`,
        [requestA],
      );
      expect(outbox.length === 1, `expected 1 outbox row, got ${outbox.length}`);
      const tokens = await dbq(
        `select consumed_at from verification_status_tokens where verification_request_id = $1`,
        [requestA],
      );
      expect(tokens[0].consumed_at !== null, "status token was not revoked at decision");
      return "approved, active, outbox enqueued, token revoked";
    });

    // ── P-07: student A logs in THROUGH THE PROXY, session cookie
    // survives the proxy, logout kills it ──
    await step("B-07", "student A login THROUGH PROXY -> /dashboard; session cookie is proxy-origin; logout -> session invalid", async () => {
      await login(pageA, STUDENT_A.email, STUDENT_A.password, /\/dashboard/);
      await assertSettledPath(pageA, "/dashboard");
      // The session cookie must be set for the PROXY origin (the
      // browser's host), not the upstream — this is what makes the
      // session survive the proxy at all.
      const cookies = await ctxA.cookies();
      const sessionCookie = cookies.find((c) => c.name === "__Host-grok-auth.session_token");
      expect(sessionCookie !== undefined, "no session cookie set via the proxy");
      expect(
        sessionCookie.domain === "127.0.0.1" || sessionCookie.domain === ".127.0.0.1",
        `session cookie domain is ${sessionCookie.domain}, not the proxy host`,
      );
      expect(sessionCookie.httpOnly === true, "session cookie is not httpOnly");
      // A full reload through the proxy must keep the session alive.
      await pageA.reload({ waitUntil: "networkidle" });
      await pageA.waitForURL(/\/dashboard/, { timeout: 30000 });
      const userRows = await dbq(`select id from "user" where email = $1`, [STUDENT_A.email]);
      const userA = userRows[0].id;
      const sessions = await dbq(`select id from "session" where "userId" = $1`, [userA]);
      expect(sessions.length === 1, `expected 1 live session, got ${sessions.length}`);
      const how = await signOut(pageA);
      const after = await dbq(`select id from "session" where "userId" = $1`, [userA]);
      expect(after.length === 0, `session row survived logout (${how})`);
      await pageA.goto(`${BASE}/dashboard`);
      await pageA.waitForURL(/\/login/, { timeout: 30000 });
      return `${how}; cookie on proxy host, reload kept session, session row deleted, /dashboard -> /login`;
    });

    // ── P-08: student B registers, is rejected, stays gated ──
    const ctxB = await browser.newContext();
    const pageB = await ctxB.newPage();
    pageB.setDefaultTimeout(60000);
    let requestB = null;
    await step("B-08a", "register student B via UI THROUGH PROXY -> pending_review", async () => {
      await registerStudent(pageB, STUDENT_B, false);
      const reqs = await dbq(
        `select vr.id, vr.status from verification_requests vr
          join "user" u on u.id = vr.user_id where u.email = $1`,
        [STUDENT_B.email],
      );
      expect(reqs.length === 1, "no verification_requests row for B");
      expect(reqs[0].status === "pending_review", `request status is ${reqs[0].status}`);
      requestB = reqs[0].id;
      // B did not consent: flag false, timestamp null, no Gemini run.
      const consentB = await dbq(
        `select gemini_consent, gemini_consent_at, ocr_json from verification_requests where id = $1`,
        [requestB],
      );
      expect(consentB[0].gemini_consent === false, "gemini_consent must be false for B");
      expect(consentB[0].gemini_consent_at === null, "gemini_consent_at must be null for B");
      expect(consentB[0].ocr_json === null, "ocr_json must be null — Gemini must not have run");
      return "pending_review, no consent recorded";
    });

    await step("B-08b", "pending student B signs in THROUGH PROXY but the route gate sends /dashboard -> /verification", async () => {
      await login(pageB, STUDENT_B.email, STUDENT_B.password, /\/verification/);
      await assertSettledPath(pageB, "/verification");
      return "gate refused dashboard, /verification shown";
    });

    await step("B-08c", "admin rejects B via UI THROUGH PROXY -> sessions revoked, gate still refuses after re-login", async () => {
      const userRows = await dbq(`select id from "user" where email = $1`, [STUDENT_B.email]);
      const userB = userRows[0].id;
      const liveBefore = await dbq(`select id from "session" where "userId" = $1`, [userB]);
      expect(liveBefore.length >= 1, "B has no live session to revoke");
      await openApplication(pageAdmin, STUDENT_B.fullName);
      // fillStable (not a plain fill): the reason textarea is a React
      // controlled input — a pre-hydration fill is silently dropped.
      // Reject submits DIRECTLY (no confirm dialog — only Approve has
      // one); success closes the modal and shows a toast.
      await fillStable(pageAdmin, "#review-decision-reason", "E2E proxy reject probe: synthetic identity does not match.");
      await pageAdmin.getByRole("button", { name: "Reject", exact: true }).click();
      await pageAdmin.getByText("Application rejected.").waitFor({ timeout: 60000 });
      expect(
        (await requestStatus(requestB)) === "rejected",
        `request status is ${await requestStatus(requestB)}`,
      );
      const profiles = await dbq(
        `select status from student_profiles where personal_email = $1`,
        [STUDENT_B.email],
      );
      expect(profiles[0].status === "rejected", `profile status is ${profiles[0].status}`);
      const liveAfter = await dbq(`select id from "session" where "userId" = $1`, [userB]);
      expect(liveAfter.length === 0, `reject left ${liveAfter.length} live session(s)`);
      const outbox = await dbq(
        `select id from email_outbox where verification_request_id = $1`,
        [requestB],
      );
      expect(outbox.length === 1, `expected 1 outbox row for the rejection, got ${outbox.length}`);
      // Re-login: auth still mints a session, but the gate refuses it.
      await login(pageB, STUDENT_B.email, STUDENT_B.password, /\/verification/);
      await assertSettledPath(pageB, "/verification");
      return "rejected, sessions revoked, outbox enqueued, gate refuses after re-login";
    });

    // ── B-09–B-13: dedicated admin login + backend authorization (Req 3) ──
    // The admin queue is fetched through a TanStack server function
    // (`/_serverFn/<id>?payload=…`, GET, input {status, page, q}).
    // B-10 captures that exact request URL from the browser's network
    // traffic (matched on the request URL's payload — the RESPONSE is
    // Seroval-serialized, not plain JSON, so it cannot be matched on
    // its body); B-12 replays it as a student and anonymously to prove
    // the API refuses both, not just the page.
    // Session counts are asserted as DELTAS, not absolutes: the shared
    // fixture database accumulates live admin sessions from earlier
    // runs (7-day expiry), so an absolute "exactly 1 session" fails
    // on leftovers that have nothing to do with this run.
    let queueFnUrl = null;
    const adminSessionCount = async () => {
      const rows = await dbq(`select id from "user" where email = $1`, [ADMIN.email]);
      const sessions = await dbq(`select id from "session" where "userId" = $1`, [rows[0].id]);
      return sessions.length;
    };
    const ctxAnon = await browser.newContext();
    const pageAnon = await ctxAnon.newPage();
    pageAnon.setDefaultTimeout(60000);

    await step("B-09", "unauthenticated /admin -> /admin/login with the admin sign-in form (scenarios 1+2)", async () => {
      await pageAnon.goto(`${BASE}/admin`);
      await pageAnon.waitForURL(/\/admin\/login/, { timeout: 30000 });
      await assertSettledPath(pageAnon, "/admin/login");
      await pageAnon.getByRole("heading", { name: "Admin sign-in" }).waitFor({ timeout: 30000 });
      await pageAnon.locator("#email").waitFor({ timeout: 10000 });
      await pageAnon.locator("#password").waitFor({ timeout: 10000 });
      await pageAnon.getByRole("button", { name: "Log in as admin" }).waitFor({ timeout: 10000 });
      const bodyText = await pageAnon.locator("body").innerText();
      expect(!/sign up/i.test(bodyText), "the admin login page must not offer self-registration");
      return "redirected to /admin/login, admin form renders, no sign-up path";
    });

    const ctxAdmin2 = await browser.newContext();
    const pageAdmin2 = await ctxAdmin2.newPage();
    pageAdmin2.setDefaultTimeout(60000);
    // Capture server-function REQUEST urls (the queue call's payload
    // carries status/page/q in the URL; the gate call carries none of
    // those). Attached before login so nothing is missed.
    const serverFnUrls = [];
    pageAdmin2.on("request", (req) => {
      const url = req.url();
      if (url.includes("/_serverFn/")) serverFnUrls.push(url);
    });

    async function adminLogin(page, email, password) {
      await page.goto(`${BASE}/admin/login`);
      await waitForHydrated(page, "#email");
      await fillStable(page, "#email", email);
      await fillStable(page, "#password", password);
      await page.getByRole("button", { name: "Log in as admin" }).click();
      await page.waitForURL(/\/admin/, { timeout: 60000 });
    }

    let adminSessionsBeforeLogin = null;
    await step("B-10", "admin login via /admin/login -> /admin; review queue loads (scenario 5)", async () => {
      adminSessionsBeforeLogin = await adminSessionCount();
      await adminLogin(pageAdmin2, ADMIN.email, ADMIN.password);
      await assertSettledPath(pageAdmin2, "/admin");
      await pageAdmin2.getByRole("button", { name: /Applications/ }).first().click();
      // Wait for the queue server-function call: the request URL whose
      // payload carries the queue filter (status/page/q).
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        queueFnUrl = serverFnUrls.find((u) => u.includes("status") && u.includes("page")) ?? null;
        if (queueFnUrl) break;
        await pageAdmin2.waitForTimeout(500);
      }
      expect(queueFnUrl !== null,
        `no getReviewQueue server-function request was captured; saw: ${serverFnUrls.join(" | ").slice(0, 600) || "(none)"}`);
      const afterLogin = await adminSessionCount();
      expect(afterLogin === adminSessionsBeforeLogin + 1,
        `admin login must mint exactly one session (before ${adminSessionsBeforeLogin}, after ${afterLogin})`);
      await pageAdmin2.getByRole("button", { name: /Applications/ }).first().waitFor({ timeout: 10000 });
      return `signed in at /admin/login, queue API captured, sessions ${adminSessionsBeforeLogin} -> ${afterLogin}`;
    });

    await step("B-11", "admin session persists across a full reload (scenario 6)", async () => {
      const beforeReload = await adminSessionCount();
      await pageAdmin2.reload({ waitUntil: "networkidle" });
      await pageAdmin2.waitForURL(/\/admin/, { timeout: 30000 });
      await assertSettledPath(pageAdmin2, "/admin");
      const afterReload = await adminSessionCount();
      expect(afterReload === beforeReload,
        `reload must not mint or drop a session (before ${beforeReload}, after ${afterReload})`);
      return `reload stayed on /admin, session count unchanged (${afterReload})`;
    });

    await step("B-12", "student login attempting /admin -> /dashboard; student + anonymous admin-API replays refused (scenarios 3+4)", async () => {
      expect(typeof queueFnUrl === "string" && queueFnUrl.startsWith(BASE),
        `no queue URL captured to replay (got ${String(queueFnUrl)})`);
      await login(pageA, STUDENT_A.email, STUDENT_A.password, /\/dashboard/);
      await pageA.goto(`${BASE}/admin`);
      await pageA.waitForURL(/\/dashboard/, { timeout: 30000 });
      await assertSettledPath(pageA, "/dashboard");
      // Student replays the exact admin queue request with their own
      // signed-in session: requireAdmin must refuse. NOTE on the
      // transport: TanStack Start serializes a thrown handler error
      // as HTTP 200 + a Seroval `{error}` envelope (the error's own
      // `.status` is 403, carried inside the envelope — the client
      // re-throws it as AdminForbiddenError). So the refusal is
      // asserted on the ENVELOPE (error message present, no queue
      // data), not on the HTTP status. The precise throw is proven
      // handler-level in the dev harness, scenario P-09.
      const asStudent = await pageA.evaluate(async (url) => {
        const r = await fetch(url, { credentials: "include" });
        return { status: r.status, text: (await r.text()).slice(0, 600) };
      }, queueFnUrl);
      expect(asStudent.text.includes("Forbidden: an admin role is required."),
        `student replay did not carry AdminForbiddenError (HTTP ${asStudent.status}): ${asStudent.text.slice(0, 200)}`);
      expect(!asStudent.text.includes(STUDENT_A.fullName) && !asStudent.text.includes("pending_review"),
        `student replay leaked queue data: ${asStudent.text.slice(0, 200)}`);
      // Anonymous replay (no session at all), three variants — each
      // refused at a different layer, none leaking queue data:
      // (a) no fetch-metadata headers at all — a scripted request.
      // TanStack Start's DEFAULT CSRF middleware (request middleware
      // for serverFn, `createCsrfMiddleware` in
      // @tanstack/start-server-core createStartHandler.js:21) refuses
      // it with a plain HTTP 403 body "Forbidden" BEFORE auth runs
      // (no Sec-Fetch-Site / Origin / Referer -> validation returns
      // undefined -> not allowed). (b) same-site Origin header —
      // still 403 Forbidden from the same CSRF middleware: it
      // compares Origin against the UPSTREAM request origin
      // (127.0.0.1:8790, the Render-side host the proxy fetched),
      // not the proxy origin (8787), so they mismatch. (c) with
      // `Sec-Fetch-Site: same-origin` the CSRF check passes and auth
      // runs, so `requireUserId` refuses with UnauthorizedError
      // (401, inside the same 200 Seroval envelope as the student
      // case). This variant is the proof that auth refuses anonymous
      // same-origin callers.
      const asAnon = await ctxAnon.request.get(queueFnUrl);
      const anonText = await asAnon.text();
      expect(asAnon.status() === 403 && anonText === "Forbidden",
        `anonymous header-less replay: expected plain 403 Forbidden (CSRF middleware), got HTTP ${asAnon.status()}: ${anonText.slice(0, 200)}`);
      expect(!anonText.includes(STUDENT_A.fullName) && !anonText.includes("pending_review"),
        `anonymous header-less replay leaked queue data: ${anonText.slice(0, 200)}`);
      const asAnonOrigin = await ctxAnon.request.get(queueFnUrl, {
        headers: { Origin: BASE },
      });
      const anonOriginText = await asAnonOrigin.text();
      expect(asAnonOrigin.status() === 403 && anonOriginText === "Forbidden",
        `anonymous Origin replay: expected plain 403 Forbidden (CSRF middleware, Origin != upstream origin), got HTTP ${asAnonOrigin.status()}: ${anonOriginText.slice(0, 200)}`);
      const asAnonSameSite = await ctxAnon.request.get(queueFnUrl, {
        headers: { "Sec-Fetch-Site": "same-origin" },
      });
      const anonSameSiteText = await asAnonSameSite.text();
      expect(anonSameSiteText.includes("Unauthorized"),
        `anonymous same-site replay did not carry UnauthorizedError (HTTP ${asAnonSameSite.status()}): ${anonSameSiteText.slice(0, 200)}`);
      expect(!anonSameSiteText.includes(STUDENT_A.fullName) && !anonSameSiteText.includes("pending_review"),
        `anonymous same-site replay leaked queue data: ${anonSameSiteText.slice(0, 200)}`);
      return `/admin -> /dashboard for the student; student replay: AdminForbiddenError envelope (HTTP ${asStudent.status}); anonymous header-less replay: plain HTTP 403 Forbidden (framework CSRF middleware); anonymous Origin replay: plain HTTP 403 Forbidden (CSRF, Origin != upstream origin); anonymous same-site replay: UnauthorizedError envelope (HTTP ${asAnonSameSite.status()}); no queue data leaked`;
    });

    await step("B-13", "admin Log out revokes the session; the old cookie no longer opens /admin (scenario 7)", async () => {
      const before = await ctxAdmin2.cookies();
      const sessionCookie = before.find((c) => c.name === "__Host-grok-auth.session_token");
      expect(sessionCookie !== undefined, "no admin session cookie to test reuse with");
      const sessionsBeforeLogout = await adminSessionCount();
      await pageAdmin2.getByRole("button", { name: "Log out" }).click();
      await pageAdmin2.waitForURL(/\/admin\/login/, { timeout: 30000 });
      await assertSettledPath(pageAdmin2, "/admin/login");
      const sessionsAfterLogout = await adminSessionCount();
      expect(sessionsAfterLogout === sessionsBeforeLogout - 1,
        `logout must delete exactly this session (before ${sessionsBeforeLogout}, after ${sessionsAfterLogout})`);
      // Old-cookie reuse: a fresh context carrying the pre-logout
      // cookie must be sent back to /admin/login — the session is gone
      // server-side, so the cookie is worthless.
      const ctxOld = await browser.newContext();
      const pageOld = await ctxOld.newPage();
      pageOld.setDefaultTimeout(60000);
      await ctxOld.addCookies([{
        name: sessionCookie.name,
        value: sessionCookie.value,
        domain: sessionCookie.domain,
        path: sessionCookie.path,
        httpOnly: sessionCookie.httpOnly,
        secure: sessionCookie.secure,
        sameSite: sessionCookie.sameSite,
      }]);
      await pageOld.goto(`${BASE}/admin`);
      await pageOld.waitForURL(/\/admin\/login/, { timeout: 30000 });
      await assertSettledPath(pageOld, "/admin/login");
      await ctxOld.close();
      return `Log out -> /admin/login, sessions ${sessionsBeforeLogout} -> ${sessionsAfterLogout}, old cookie refused`;
    });

    const ok = summary();
    process.exitCode = ok ? 0 : 1;
  } catch (err) {
    console.error(`[e2e-proxy-built] fatal: ${err instanceof Error ? err.stack : String(err)}`);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (wrangler) {
      // Kill the whole process GROUP (wrangler + workerd + esbuild):
      // killing only the wrangler process orphans workerd, which keeps
      // the proxy port bound and breaks the next run's bind.
      try {
        process.kill(-wrangler.pid, "SIGTERM");
      } catch {
        wrangler.kill("SIGTERM");
      }
      await new Promise((r) => setTimeout(r, 1000));
      if (wrangler.exitCode === null) {
        try {
          process.kill(-wrangler.pid, "SIGKILL");
        } catch {
          wrangler.kill("SIGKILL");
        }
      }
    }
    if (built) {
      built.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 1000));
      if (built.exitCode === null) built.kill("SIGKILL");
    }
    if (pool) await pool.end().catch(() => {});
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}

main();

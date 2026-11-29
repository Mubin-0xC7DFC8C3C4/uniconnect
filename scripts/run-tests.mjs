// `npm test` runner: runs the scripts suite, the src suite AND the HTTP
// e2e harness, and reports ALL results.
//
// The old `test` script joined the two halves with `&&`, so the 8
// pre-existing scripts failures short-circuited the run and the src suite
// never executed. This runner aggregates exit codes instead: it always
// runs all stages and exits non-zero if any stage failed.
import { spawnSync } from "node:child_process";

const halves = [
  { name: "scripts", args: ["--test", "scripts/**/*.test.mjs"] },
  {
    name: "src",
    args: ["--experimental-strip-types", "--test", "src/**/*.test.ts"],
  },
  // Reverse-proxy Worker (Option 3): same runner shape as the src
  // suite — plain node --test with type stripping, no wrangler needed.
  {
    name: "proxy",
    args: ["--experimental-strip-types", "--test", "proxy/**/*.test.ts"],
  },
  // HTTP end-to-end harness (real dev server + real Chromium via
  // Playwright, PGLite, stubbed providers — see the file header for
  // what is real vs simulated). It is a standalone runner, not a
  // `.test.mjs` file, so neither glob above covers it; it runs here as
  // its own stage so `npm test` proves the full register → OTP →
  // Gemini (stubbed) → admin approve/reject → login → logout →
  // password-recovery chain. ~80 s; needs no network beyond localhost.
  { name: "e2e", args: ["scripts/e2e-registration-auth.mjs"] },
  // Option 3 proxy e2e: same dev server + real Chromium, but the whole
  // flow runs THROUGH the local reverse-proxy Worker (wrangler dev) so
  // cookies/sessions/uploads are proven across the proxy. ~2 min;
  // needs wrangler dev (workerd) locally, no network beyond localhost.
  { name: "proxy-e2e", args: ["scripts/e2e-proxy.mjs"] },
  // Option 3 built-bundle proxy e2e: the same flow, but the upstream is
  // the BUILT node-server bundle against a real local PostgreSQL (the
  // production driver path). SKIPS (exit 0, labelled) when the local
  // Postgres fixture / build is absent — see the file header for setup.
  { name: "proxy-built-e2e", args: ["scripts/e2e-proxy-built.mjs"] },
];

let failed = false;
for (const half of halves) {
  console.log(`\n=== npm test: ${half.name} suite ===`);
  const result = spawnSync("node", half.args, { stdio: "inherit" });
  const code = result.status ?? 1;
  console.log(`=== npm test: ${half.name} suite exit code ${code} ===`);
  if (code !== 0) failed = true;
}
if (failed) {
  console.error("\nnpm test: FAILED — at least one suite failed (see above).");
  process.exit(1);
}
console.log("\nnpm test: all stages passed.");

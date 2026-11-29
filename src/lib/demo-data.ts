/**
 * Demo-data flag (Stream C).
 *
 * `VITE_DEMO_DATA` gates ALL seed/demo data in `src/data/demo.ts` (the
 * five sample students incl. the seed identity "Tahmid Anwar Mubin",
 * courses, sessions, notices, events, transcript, notifications and the
 * sample complaints) and the seed profile in `src/lib/store.ts`.
 *
 * - `"true"`  -> demo data ON (explicit opt-in, any environment).
 * - `"false"` -> demo data OFF (explicit opt-out, any environment).
 * - unset     -> ON in dev/test, OFF in a production build
 *   (`import.meta.env.PROD`, or `NODE_ENV=production` under Node).
 *   Production therefore never renders seed data by accident; a local
 *   dev preview keeps the demo working without any configuration.
 *
 * This flag is a BUILD-TIME Vite env var (`VITE_` prefix): it is baked in
 * at build time and can NEVER be flipped by frontend state, a query
 * param, localStorage or any runtime toggle. Turning demo data back on in
 * a production deployment requires rebuilding with `VITE_DEMO_DATA=true`,
 * which must never be done for a real deployment — the seed records are
 * sample people, not real students, and must never appear as production
 * student information.
 *
 * Server code NEVER reads this flag and NEVER imports `src/data/demo.ts`
 * (see `src/lib/registration/resubmit.test.ts`: server functions must not
 * import demo data). Seed records are never written to the database and
 * never returned by any server function.
 */
function readRawFlag(): string | undefined {
  // Vite client env (browser/dev/prod builds). `import.meta.env` does not
  // exist under plain Node (e.g. `node --test` of demo-adjacent tests), so
  // the optional chain keeps this file importable there.
  const viteValue =
    typeof import.meta !== "undefined"
      ? (import.meta as unknown as { env?: Record<string, unknown> }).env
          ?.VITE_DEMO_DATA
      : undefined;
  if (typeof viteValue === "string" && viteValue.trim() !== "") {
    return viteValue.trim().toLowerCase();
  }
  // Node / server-side fallback (tests, scripts).
  if (typeof process !== "undefined") {
    const nodeValue = process.env.VITE_DEMO_DATA;
    if (nodeValue && nodeValue.trim() !== "") return nodeValue.trim().toLowerCase();
  }
  return undefined;
}

function isProductionBuild(): boolean {
  const viteProd =
    typeof import.meta !== "undefined"
      ? (import.meta as unknown as { env?: Record<string, unknown> }).env?.PROD
      : undefined;
  if (typeof viteProd === "boolean") return viteProd;
  if (typeof process !== "undefined") return process.env.NODE_ENV === "production";
  return false;
}

/** True when demo/seed data may be rendered. Read at call time so tests can flip the env var. */
export function isDemoDataEnabled(): boolean {
  const raw = readRawFlag();
  if (raw === "true") return true;
  if (raw === "false") return false;
  return !isProductionBuild();
}

/**
 * Fresh-PGLite test helper (Phase 2 Stage A).
 *
 * Creates an isolated in-memory PGLite database and applies every
 * `migrations/*.sql` file in filename order — the same application order
 * `scripts/validate-migrations.mjs` uses. Each test file gets its own
 * instance, so tests never share state and never touch production.
 *
 * The returned `sql` object matches the host `Sql` surface
 * (tagged-template + `.query()`), bound to the test instance. Use
 * `createTestPgDb(pg)` (src/lib/faculty/adapters.ts) when a test needs
 * the module `Db` interface with real transactions.
 */
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "./db.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface TestPglite {
  pg: PGlite;
  sql: Sql;
}

export async function createTestPglite(): Promise<TestPglite> {
  const pg = new PGlite();
  await pg.waitReady;
  const names = (await readdir(join(repoRoot, "migrations")))
    .filter((n) => n.endsWith(".sql"))
    .sort();
  for (const name of names) {
    await pg.exec(await readFile(join(repoRoot, "migrations", name), "utf8"));
  }
  const run = async <T>(text: string, params: unknown[]): Promise<T[]> => {
    const res = await pg.query<T>(text, params);
    return res.rows;
  };
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  return { pg, sql };
}

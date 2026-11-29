/**
 * Source pins for `src/lib/auth/session.functions.ts` (Wave 1 follow-up).
 *
 * `getSessionGate` answers with the visitor's session/profile/admin state,
 * so it must run the same-site check as every other state-returning
 * endpoint. The wrapper cannot be imported under plain `node --test`
 * (TanStack Start `createServerFn` + `@/` alias), so the wiring is pinned
 * here by source text — the same technique as `grok-removal.test.ts`.
 * The check itself (`assertSameSiteRequest`) passes same-origin, `none`,
 * header-less, and top-level-GET requests, so it cannot throw for a
 * signed-out same-origin user; it only rejects scripted cross-site reads.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "session.functions.ts"),
  "utf8",
);

test("getSessionGate runs assertSameSiteRequest before resolving the gate", () => {
  assert.ok(
    src.includes('await import("./isolation.server")'),
    "getSessionGate must dynamically import the isolation helper",
  );
  assert.ok(
    src.includes("assertSameSiteRequest();"),
    "getSessionGate must call assertSameSiteRequest()",
  );
  const handler = src.slice(src.indexOf("export const getSessionGate"));
  const checkAt = handler.indexOf("assertSameSiteRequest();");
  const implAt = handler.indexOf("getSessionGateImpl(");
  assert.ok(
    checkAt !== -1 && implAt !== -1 && checkAt < implAt,
    "the same-site check must run BEFORE getSessionGateImpl is called",
  );
});

/**
 * G5: the shared production predicate (`isProductionEnvironment`).
 *
 * One definition of "production" for G4 (db.ts) and G5 (storage/email/
 * health) — see `docs/ENVIRONMENT_DETECTION.md`. Production is true when
 * `NODE_ENV=production` is set explicitly (the deployed Worker gets this
 * from `wrangler.jsonc` `[vars]`), OR when `NODE_ENV` is unset and the
 * code runs from a production build (`import.meta.env.PROD`). An explicit
 * non-production `NODE_ENV` is an operator opt-out and is honoured even
 * in a production build.
 *
 * `prodBuild` is a test override for the build signal: plain `node --test`
 * has no `import.meta.env`, so a test can never observe a production
 * build without injecting it. Production code never passes it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isProductionEnvironment } from "./health.server.ts";

describe("isProductionEnvironment (shared G4/G5 predicate)", () => {
  it("is production when NODE_ENV=production is set explicitly, any build", () => {
    assert.equal(isProductionEnvironment({ NODE_ENV: "production" }), true);
    assert.equal(
      isProductionEnvironment({ NODE_ENV: "production" }, { prodBuild: false }),
      true,
    );
  });

  it("honours an explicit non-production NODE_ENV even in a production build", () => {
    assert.equal(isProductionEnvironment({ NODE_ENV: "development" }), false);
    assert.equal(
      isProductionEnvironment({ NODE_ENV: "development" }, { prodBuild: true }),
      false,
    );
    assert.equal(isProductionEnvironment({ NODE_ENV: "test" }), false);
  });

  it("treats an unset NODE_ENV in a production build as production (fail-closed backstop)", () => {
    assert.equal(isProductionEnvironment({}, { prodBuild: true }), true);
    // A blank value counts as unset.
    assert.equal(
      isProductionEnvironment({ NODE_ENV: "   " }, { prodBuild: true }),
      true,
    );
  });

  it("treats an unset NODE_ENV outside a production build as not production", () => {
    assert.equal(isProductionEnvironment({}, { prodBuild: false }), false);
    // Plain node --test: no import.meta.env, so no build signal at all.
    assert.equal(isProductionEnvironment({}), false);
  });

  it("trims whitespace around NODE_ENV", () => {
    assert.equal(
      isProductionEnvironment({ NODE_ENV: "  production  " }),
      true,
    );
  });
});

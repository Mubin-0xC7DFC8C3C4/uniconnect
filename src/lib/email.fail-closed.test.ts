/**
 * G5: log-only email stays refused in a production build even when
 * NODE_ENV is unset (the fail-closed backstop), and stays allowed
 * outside a production build. The explicit NODE_ENV=production refusal
 * is covered by `email.server.test.ts`; this file proves the backstop.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LogEmailAdapter, getEmail } from "./email.server.ts";

describe("getEmail production refusal with unset NODE_ENV (G5 backstop)", () => {
  it("refuses log-only email in a production build even when NODE_ENV is unset", () => {
    assert.throws(
      () => getEmail({ EMAIL_PROVIDER: "log" }, { prodBuild: true }),
      /not allowed in production/,
    );
  });

  it("still refuses log-only email with explicit NODE_ENV=production", () => {
    assert.throws(
      () => getEmail({ EMAIL_PROVIDER: "log", NODE_ENV: "production" }),
      /not allowed in production/,
    );
  });

  it("still allows log-only email outside a production build with NODE_ENV unset", () => {
    const adapter = getEmail({ EMAIL_PROVIDER: "log" }, { prodBuild: false });
    assert.ok(adapter instanceof LogEmailAdapter);
    // Plain node --test has no build signal either.
    assert.ok(getEmail({ EMAIL_PROVIDER: "log" }) instanceof LogEmailAdapter);
  });
});

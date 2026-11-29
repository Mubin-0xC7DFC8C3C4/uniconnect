/**
 * G5: the local storage driver stays refused in a production build even
 * when NODE_ENV is unset (the fail-closed backstop), and stays allowed
 * outside a production build. The explicit NODE_ENV=production refusal
 * is covered by `storage.server.test.ts`; this file proves the backstop.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LocalStorageAdapter, getStorage } from "./storage.server.ts";

describe("getStorage production refusal with unset NODE_ENV (G5 backstop)", () => {
  it("refuses the local driver in a production build even when NODE_ENV is unset", () => {
    assert.throws(
      () => getStorage({ STORAGE_DRIVER: "local" }, { prodBuild: true }),
      /not allowed in production/,
    );
  });

  it("still refuses the local driver with explicit NODE_ENV=production", () => {
    assert.throws(
      () => getStorage({ STORAGE_DRIVER: "local", NODE_ENV: "production" }),
      /not allowed in production/,
    );
  });

  it("still allows the local driver outside a production build with NODE_ENV unset", () => {
    const adapter = getStorage({ STORAGE_DRIVER: "local" }, { prodBuild: false });
    assert.ok(adapter instanceof LocalStorageAdapter);
    // Plain node --test has no build signal either.
    assert.ok(getStorage({ STORAGE_DRIVER: "local" }) instanceof LocalStorageAdapter);
  });
});

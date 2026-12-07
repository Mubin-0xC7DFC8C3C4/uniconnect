import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { shouldSendNoStore } from "../../server/middleware/security-headers.ts";

describe("shouldSendNoStore", () => {
  it("sends no-store for HTML documents and API responses (BUG 2: bfcache must not keep protected pages)", () => {
    for (const path of [
      "/",
      "/login",
      "/dashboard",
      "/results",
      "/routine",
      "/faculty/dashboard",
      "/faculty/sections/abc",
      "/admin",
      "/admin/routine",
      "/api/health",
      "/api/auth/get-session",
    ]) {
      assert.equal(shouldSendNoStore(path), true, path);
    }
  });

  it("keeps static assets cacheable — they never carry private content", () => {
    for (const path of [
      "/assets/index-abc123.js",
      "/assets/style-def456.css",
      "/favicon.svg",
      "/__grok/manifest.webmanifest",
      "/__grok/icon-180.png",
    ]) {
      assert.equal(shouldSendNoStore(path), false, path);
    }
  });
});

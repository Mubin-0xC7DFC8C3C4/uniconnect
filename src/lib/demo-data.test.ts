import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isDemoDataEnabled } from "./demo-data.ts";

describe("isDemoDataEnabled (VITE_DEMO_DATA)", () => {
  it("defaults ON outside a production build (dev / node --test)", () => {
    delete process.env.VITE_DEMO_DATA;
    delete process.env.NODE_ENV;
    assert.equal(isDemoDataEnabled(), true);
  });

  it("explicit false turns demo data off everywhere", () => {
    process.env.VITE_DEMO_DATA = "false";
    try {
      assert.equal(isDemoDataEnabled(), false);
    } finally {
      delete process.env.VITE_DEMO_DATA;
    }
  });

  it("explicit true turns demo data on even in a production build", () => {
    process.env.VITE_DEMO_DATA = "true";
    process.env.NODE_ENV = "production";
    try {
      assert.equal(isDemoDataEnabled(), true);
    } finally {
      delete process.env.VITE_DEMO_DATA;
      delete process.env.NODE_ENV;
    }
  });

  it("defaults OFF in a production build when the flag is unset", () => {
    delete process.env.VITE_DEMO_DATA;
    process.env.NODE_ENV = "production";
    try {
      assert.equal(isDemoDataEnabled(), false);
    } finally {
      delete process.env.NODE_ENV;
    }
  });
});

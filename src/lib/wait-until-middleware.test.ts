/**
 * Tests for `waitUntilMiddleware` (coordinator, 2026-11-28).
 *
 * The middleware's server fn is invoked directly with stubbed
 * request/next — no Nitro, no Worker runtime, no database. This proves
 * the plumbing (Request.waitUntil -> server-function context) without
 * needing a live deploy; the end-to-end guarantee (the runtime keeps
 * the invocation alive) still needs staging.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { waitUntilMiddleware } from "./wait-until-middleware.ts";

type NextOpts = { context?: { waitUntil?: unknown } };

async function runMiddleware(request: Request) {
  let receivedContext: unknown;
  const next = async (opts?: NextOpts) => {
    receivedContext = opts?.context;
    return {
      request,
      pathname: "/",
      context: undefined,
      response: new Response("ok"),
    };
  };
  const server = waitUntilMiddleware.options.server;
  // `assert.ok` narrows `server` from `… | undefined` for tsc.
  assert.ok(server);
  await server({
    request,
    pathname: "/",
    // No prior request middleware has run, so the incoming context is
    // empty (`undefined` in this middleware's inferred option type).
    context: undefined,
    next: next as never,
    handlerType: "serverFn",
  });
  return receivedContext as { waitUntil?: unknown };
}

describe("waitUntilMiddleware", () => {
  it("copies request.waitUntil into the server-function context", async () => {
    const waitUntil = () => {};
    const request = new Request("https://example.com/api/auth") as Request & {
      waitUntil?: unknown;
    };
    request.waitUntil = waitUntil;
    const context = await runMiddleware(request);
    assert.equal(context.waitUntil, waitUntil);
  });

  it("passes null when the Request has no waitUntil (dev server / Node)", async () => {
    const request = new Request("https://example.com/api/auth");
    const context = await runMiddleware(request);
    assert.equal(context.waitUntil, null);
  });
});

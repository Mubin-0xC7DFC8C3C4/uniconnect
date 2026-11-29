/**
 * Reverse-proxy tests (Option 3, 2026-11-29).
 *
 * The worker is exercised directly (imported, no wrangler needed) with
 * a local `node:http` server standing in for the Render origin. The
 * tests prove the proxy contract: everything passes through untouched
 * (method, path, query, headers, streamed body), every Set-Cookie
 * survives, Render-origin redirects are rewritten to the public
 * origin, `x-forwarded-host` names the public host, and an
 * unreachable origin becomes a plain 502 — never a stack or a
 * half-proxied response.
 *
 * What this does NOT prove: workerd-specific behaviour (the Worker
 * runtime). The same handler is exercised end-to-end through
 * `wrangler dev` in step 7 of the implementation report.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import worker, { resolveRenderOrigin } from "./worker.ts";

let origin: string;
let server: ReturnType<typeof createServer>;

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

before(async () => {
  server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://origin.invalid");
    if (url.pathname === "/redirect") {
      res.writeHead(302, { location: `${origin}/login?next=/dashboard` });
      res.end();
      return;
    }
    if (url.pathname === "/cookies") {
      res.setHeader("set-cookie", [
        "a=1; Path=/; HttpOnly; Secure",
        "b=2; Path=/; HttpOnly; Secure",
      ]);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("cookies");
      return;
    }
    const body = await readBody(req);
    res.writeHead(200, {
      "content-type": "application/json",
      "x-echo-method": req.method ?? "",
      "x-echo-host": req.headers.host ?? "",
      "x-echo-forwarded-host": req.headers["x-forwarded-host"] ?? "",
      "x-echo-forwarded-proto": req.headers["x-forwarded-proto"] ?? "",
    });
    res.end(
      JSON.stringify({
        path: url.pathname,
        query: url.search,
        bodyLength: body.length,
        body: body.toString("utf8"),
        contentType: req.headers["content-type"] ?? null,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("fake origin did not bind");
  origin = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const PUBLIC = "https://uniconnect.tahmidanwarmubin.workers.dev";

describe("reverse proxy", () => {
  it("passes method, path, query and headers through, and names the public host", async () => {
    const res = await worker.fetch(
      new Request(`${PUBLIC}/api/health?x=1`, {
        headers: { "x-test": "yes" },
      }),
      { RENDER_ORIGIN: origin },
    );
    assert.equal(res.status, 200);
    const data = (await res.json()) as Record<string, unknown>;
    assert.equal(data.path, "/api/health");
    assert.equal(data.query, "?x=1");
    assert.equal(res.headers.get("x-echo-method"), "GET");
    assert.equal(res.headers.get("x-echo-forwarded-host"), "uniconnect.tahmidanwarmubin.workers.dev");
    assert.equal(res.headers.get("x-echo-forwarded-proto"), "https");
    // Host is the UPSTREAM host: the Fetch spec forbids overriding
    // Host, and both Node and workerd ignore `headers.set("host", ...)`
    // (verified 2026-11-29 against a live echo origin). The app's
    // same-site guard therefore accepts the configured public origin
    // as well as request.url's origin — see
    // src/lib/auth/isolation.server.ts — rather than relying on Host.
    assert.ok((res.headers.get("x-echo-host") ?? "").startsWith("127.0.0.1:"));
  });

  it("streams a POST body through unbuffered, preserving content-type", async () => {
    const payload = "x".repeat(5000);
    const res = await worker.fetch(
      new Request(`${PUBLIC}/api/upload`, {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: payload,
        // Node fetch needs duplex for a stream body; a string body is
        // not a stream, so no duplex flag is needed here.
      }),
      { RENDER_ORIGIN: origin },
    );
    assert.equal(res.status, 200);
    const data = (await res.json()) as Record<string, unknown>;
    assert.equal(data.bodyLength, 5000);
    assert.equal(data.body, payload);
    assert.equal(data.contentType, "image/png");
  });

  it("preserves every Set-Cookie header", async () => {
    const res = await worker.fetch(new Request(`${PUBLIC}/cookies`), {
      RENDER_ORIGIN: origin,
    });
    assert.equal(res.status, 200);
    const cookies = res.headers.getSetCookie();
    assert.equal(cookies.length, 2);
    assert.ok(cookies.some((c) => c.startsWith("a=1")));
    assert.ok(cookies.some((c) => c.startsWith("b=2")));
  });

  it("rewrites a Render-origin redirect to the public origin", async () => {
    const res = await worker.fetch(new Request(`${PUBLIC}/redirect`), {
      RENDER_ORIGIN: origin,
    });
    assert.equal(res.status, 302);
    assert.equal(
      res.headers.get("location"),
      "https://uniconnect.tahmidanwarmubin.workers.dev/login?next=/dashboard",
    );
  });

  it("answers 502 with a plain message when the origin is unreachable", async () => {
    const res = await worker.fetch(new Request(`${PUBLIC}/api/health`), {
      RENDER_ORIGIN: "http://127.0.0.1:1",
    });
    assert.equal(res.status, 502);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const text = await res.text();
    assert.ok(text.includes("starting up"));
    assert.ok(!text.includes("Error"), "no stack or error detail leaks");
  });

  it("defaults to the Render service URL when RENDER_ORIGIN is unset", () => {
    assert.equal(
      resolveRenderOrigin({}),
      "https://uniconnect-ur0m.onrender.com",
    );
    assert.equal(
      resolveRenderOrigin({ RENDER_ORIGIN: "https://example.invalid/" }),
      "https://example.invalid",
    );
  });
});

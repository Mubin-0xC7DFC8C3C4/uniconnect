/**
 * UniConnect reverse proxy (Option 3, owner decision 2026-11-29).
 *
 * The public origin stays https://uniconnect.tahmidanwarmubin.workers.dev/.
 * This Worker forwards EVERYTHING — static assets, pages, API routes,
 * Better Auth endpoints — to the Render web service, which runs the
 * whole TanStack Start app as one Node process. There is deliberately
 * NO cross-origin split: the browser only ever talks to workers.dev,
 * so Better Auth sessions, `__Host-` cookies, CSRF/Origin checks,
 * redirects and email links all work exactly as they do single-origin.
 * The proxy is transport only: it never reads, parses or rewrites
 * bodies, never sets cookies itself, and never caches.
 *
 * Why the proxy exists at all: Workers Free allows 10 ms CPU per
 * request, and scrypt password hashing costs 66–112 ms, so auth
 * cannot run in the Worker. Render Free has no per-request CPU wall,
 * so the app (including auth) runs there; the Worker only routes
 * (sub-millisecond CPU — header work plus a fetch whose waiting time
 * is I/O, not CPU).
 *
 * What is forwarded, exactly:
 * - Method, path + query, headers and the request body as a stream
 *   (ID-card uploads up to 5 MB pass through unbuffered).
 * - `x-forwarded-host` / `x-forwarded-proto` so the app knows the
 *   public origin. NOTE: the Worker's `Host` header is the Render host
 *   — the Fetch spec forbids overriding `Host`, and both Node and
 *   workerd ignore `headers.set("host", ...)` (verified 2026-11-29
 *   against a live echo origin: the upstream always saw the target
 *   host). The app therefore cannot compare the browser's `Origin`
 *   against `request.url` alone; its same-site guard
 *   (`assertSameSiteRequest`) also accepts the deployer-configured
 *   public origin (`APP_BASE_URL` / `BETTER_AUTH_URL`). Do NOT try to
 *   "fix" this by rewriting `Origin` — that would forge the browser's
 *   origin and defeat the guard.
 * - ALL response headers, status and the body as a stream — including
 *   every `Set-Cookie` header (a session response can set more than
 *   one cookie; collapsing them would silently drop sessions).
 * - `Location` / `Content-Location` headers that point at the Render
 *   origin are rewritten to the public origin, so a redirect never
 *   leaks the onrender.com URL to the browser.
 *
 * Failure mode: if Render is unreachable the proxy answers 502 with a
 * plain retry message (no stack, no upstream detail). If Render is
 * asleep (free tier, 15 min idle) the first request waits for the
 * ~1 min wake-up; the proxy does not fake a response while waiting.
 *
 * Configuration: `RENDER_ORIGIN` is a plain wrangler var (the Render
 * URL is public, not a secret). Default is the current Render service
 * URL. No secrets live in this Worker at all — the app's secrets live
 * in Render env vars (see render.yaml).
 */
export interface ProxyEnv {
  /** Origin of the Render web service, e.g. https://uniconnect-xxx.onrender.com */
  RENDER_ORIGIN?: string;
}

const DEFAULT_RENDER_ORIGIN = "https://uniconnect-ur0m.onrender.com";

/** Resolve the upstream origin: the `RENDER_ORIGIN` var, or the default Render service URL. Exported for tests. */
export function resolveRenderOrigin(env: ProxyEnv): string {
  return (env.RENDER_ORIGIN ?? DEFAULT_RENDER_ORIGIN).replace(/\/$/, "");
}

/** Hop-by-hop headers that must never be forwarded to the origin. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "proxy-authorization",
  "proxy-authenticate",
  "upgrade",
]);

function rewriteOrigin(
  value: string,
  renderOrigin: string,
  publicOrigin: string,
): string {
  return value.startsWith(renderOrigin)
    ? publicOrigin + value.slice(renderOrigin.length)
    : value;
}

export default {
  async fetch(request: Request, env: ProxyEnv): Promise<Response> {
    const renderOrigin = resolveRenderOrigin(env);
    const incoming = new URL(request.url);
    const publicOrigin = `${incoming.protocol}//${incoming.host}`;
    const target = new URL(incoming.pathname + incoming.search, renderOrigin);

    const headers = new Headers(request.headers);
    for (const name of HOP_BY_HOP) headers.delete(name);
    // Deliberately NO `headers.set("host", ...)`: the Fetch spec
    // forbids overriding Host and both Node and workerd ignore it
    // (verified 2026-11-29). The upstream therefore sees the Render
    // host as Host; `x-forwarded-host` carries the public host, and the
    // app's same-site guard accepts the configured public origin.
    headers.set("x-forwarded-host", incoming.host);
    headers.set("x-forwarded-proto", incoming.protocol.replace(":", ""));
    const clientIp = request.headers.get("cf-connecting-ip");
    if (clientIp) {
      const previous = headers.get("x-forwarded-for");
      headers.set(
        "x-forwarded-for",
        previous ? `${previous}, ${clientIp}` : clientIp,
      );
    }

    let upstream: Response;
    try {
      // Stream the body: ID uploads must not be buffered in the
      // Worker (128 MB isolate memory, and buffering adds latency).
      // `duplex: "half"` is required for stream bodies by both the
      // Fetch spec and Cloudflare Workers, and is only set when a
      // body stream actually exists.
      const init: RequestInit & { duplex?: "half" } = {
        method: request.method,
        headers,
        redirect: "manual",
      };
      if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
        init.body = request.body;
        init.duplex = "half";
      }
      upstream = await fetch(target, init);
    } catch {
      return new Response(
        "UniConnect is starting up — please try again in a moment.",
        {
          status: 502,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
          },
        },
      );
    }

    // Rebuild the headers so multiple Set-Cookie values survive: a
    // plain `new Headers(upstream.headers)` is not guaranteed to keep
    // them separate in every runtime, so they are re-appended from
    // getSetCookie() explicitly.
    const outHeaders = new Headers();
    const setCookies =
      typeof upstream.headers.getSetCookie === "function"
        ? upstream.headers.getSetCookie()
        : [];
    upstream.headers.forEach((value, name) => {
      if (name.toLowerCase() === "set-cookie") return;
      outHeaders.append(name, value);
    });
    for (const cookie of setCookies) outHeaders.append("set-cookie", cookie);
    for (const name of ["location", "content-location"]) {
      const value = outHeaders.get(name);
      if (value) {
        outHeaders.set(name, rewriteOrigin(value, renderOrigin, publicOrigin));
      }
    }

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  },
};

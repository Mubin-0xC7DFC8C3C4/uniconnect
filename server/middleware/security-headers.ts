/**
 * Deployment-level security headers (Stream D, S-10).
 *
 * Auto-registered as global h3 middleware because vite.config.ts sets
 * `serverDir: "./server"` (same mechanism as `grok-pwa.ts`). Runs ONLY in
 * the built Nitro output (Render node-server) — `vite dev` does not run
 * `server/middleware/*`, so dev responses carry no headers; that is
 * expected and harmless.
 *
 * What is set, on EVERY response (documents and API alike — the headers
 * are harmless on JSON and useful on documents):
 * - `Strict-Transport-Security: max-age=31536000; includeSubDomains`
 * - `X-Content-Type-Options: nosniff`
 * - `Referrer-Policy: strict-origin-when-cross-origin`
 * - `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`
 * - `Content-Security-Policy` (see below).
 *
 * Deliberately NOT set:
 * - `X-Frame-Options` — `frame-ancestors` in the CSP supersedes it, and
 *   `SAMEORIGIN`/`DENY` would break the live-preview iframe (the app is
 *   embedded cross-origin on `*.grok-sandbox.com` in preview).
 * - `Cross-Origin-Resource-Policy` / `Cross-Origin-Opener-Policy` — CORP
 *   `same-origin` would block the cross-origin preview iframe, and COOP
 *   would sever the OAuth popup's `postMessage` back to its opener.
 *
 * CSP, and why it still contains `'unsafe-inline'`:
 * - `script-src 'self' 'unsafe-inline'` — the theme boot script is an
 *   inline `<script>` (`src/routes/__root.tsx`, `THEME_BOOT_SCRIPT`), and
 *   Vite dev/HMR uses inline scripts. A nonce-based CSP is the follow-up
 *   (the middleware would have to mint a per-response nonce and the root
 *   route would have to emit it — needs the `__root.tsx` owner).
 * - `style-src 'self' 'unsafe-inline'` — Tailwind + inline styles.
 * - `frame-ancestors 'self' https://*.grok-sandbox.com` — the app may be
 *   framed only by itself and the live-preview hosts; every other framer
 *   is blocked (clickjacking defence that still allows the preview).
 * - `img-src 'self' data: blob:` — same-origin campus photos plus
 *   `data:` profile photos (`photoDataUrl`).
 * - `connect-src 'self'` — the client only ever fetches same-origin
 *   (`/api/auth/*`, server functions); Gemini/Resend/Brevo/R2 are
 *   server-side calls, never browser fetches.
 * - `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`.
 *
 * Headers are set by mutating the response's `Headers` in place — no body
 * copying, so streamed HTML responses (the PWA middleware's transform)
 * keep streaming. If another middleware already set a header, ours wins
 * (deliberate: one policy, one place).
 */

const SECURITY_HEADERS: Record<string, string> = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy":
    "camera=(), microphone=(), geolocation=(), payment=()",
  "content-security-policy": [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'self' https://*.grok-sandbox.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; "),
};

export default async function securityHeadersMiddleware(
  _event: { url: URL; req: { method: string; headers: Headers } },
  next: () => unknown | Promise<unknown>,
): Promise<unknown> {
  const result = await next();
  if (result instanceof Response) {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      result.headers.set(name, value);
    }
    // `Cache-Control: no-store` on authenticated/private responses
    // (BUG 2, 2026-12-07): without it the browser may keep a protected
    // page in the Back/Forward cache and restore it after logout
    // without the route guards ever running. A `no-store` document is
    // not eligible for bfcache, so Back after logout triggers a fresh
    // load and the guards redirect to login. Static assets never carry
    // private content and stay cacheable; everything else — HTML
    // documents and /api/* responses — gets `no-store`.
    if (shouldSendNoStore(_event.url.pathname)) {
      result.headers.set("cache-control", "no-store");
    }
  }
  return result;
}

/**
 * Whether the response for this path must not be stored anywhere
 * (HTTP cache or Back/Forward cache). Pure, so it is unit-tested
 * (`src/lib/security-headers.test.ts`).
 */
export function shouldSendNoStore(pathname: string): boolean {
  if (pathname.startsWith("/assets/")) return false;
  if (pathname === "/favicon.svg") return false;
  if (pathname.startsWith("/__grok/")) return false;
  return true;
}

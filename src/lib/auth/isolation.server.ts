import { getRequest } from "@tanstack/react-start/server";
import { env } from "../env.server.ts";

/**
 * Fetch-Metadata sibling isolation — **server-only** (`.server.ts` suffix).
 *
 * MUST keep the `.server` suffix: this file imports `@tanstack/react-start/server`
 * (`getRequest` → Node `AsyncLocalStorage`). If it is imported from a dual
 * client/server module under a non-`.server` name, Vite ships it to the browser
 * and the app dies with: `AsyncLocalStorage is not a constructor`.
 *
 * Apps deployed on `*.grok.me` are "same-site" to each other but MUTUALLY
 * UNTRUSTED, and a `SameSite=Lax` session cookie IS sent on same-site
 * subrequests — so without this, a malicious sibling could make a SCRIPTED
 * (fetch/XHR/form-POST) request to this app's server functions and ride this
 * app's session cookie.
 *
 * We allow only: same-origin requests (this app's own client), non-browser
 * requests (SSR / server-to-server, which send no `Sec-Fetch-Site`), and
 * top-level GET navigations (how the OAuth callback and normal page loads
 * arrive). Every cross-site / same-site *scripted* request is rejected.
 * Defence in depth: when `Origin` or `Referer` IS present it must also
 * match this app's own origin — a request that omits `Sec-Fetch-Site`
 * but carries a foreign `Origin` is still rejected (only callers that
 * omit both headers pass that check).
 * Together with `__Host-` cookies and Better Auth's `trustedOrigins`, this
 * closes the sibling-tenant attack surface. Enforced at the `authMiddleware`
 * chokepoint (see `middleware.ts`).
 *
 * REVERSE-PROXY ORIGINS (Option 3, 2026-11-29): the app runs behind a
 * Cloudflare Workers reverse proxy, so the browser talks to the PUBLIC
 * origin (workers.dev) while the app's own `request.url` names the
 * UPSTREAM origin (Render) — the Fetch spec forbids a proxy from
 * overriding the `Host` header, so the two legitimately differ. The
 * guard therefore accepts an `Origin`/`Referer` that matches EITHER
 * `request.url`'s origin OR the deployer-configured public origin
 * (`APP_BASE_URL`, else `BETTER_AUTH_URL`). Both are deployer-controlled
 * config, never attacker-controlled: an attacker's page cannot make the
 * browser send an `Origin` naming either of them, and a scripted request
 * that forges one carries no victim session. A request whose `Origin`
 * names NEITHER is still rejected.
 */
export class CrossSiteRequestError extends Error {
  readonly status = 403;
  constructor() {
    super("Forbidden: cross-site request blocked");
    this.name = "CrossSiteRequestError";
  }
}

// The app's own Render origin (its deployment URL on Render Free).
// Render serves the app directly on this origin as well as behind the
// Cloudflare Workers proxy (workers.dev). The guard must trust it, or
// every server-function call made from the Render origin is rejected
// as cross-site — the app's own `request.url` names the internal
// upstream host (Render's proxy does not hand the app the public Host),
// so the Render origin matches NEITHER `request.url`'s origin NOR the
// configured public origin. It is the app's own deployment origin, not
// a third-party origin: an attacker's page cannot make the browser send
// an `Origin` naming it. (The same constant lives in `server.ts` for
// Better Auth's `trustedOrigins`; keep the two in sync.)
export const RENDER_ORIGIN = "https://uniconnect-ur0m.onrender.com";

/** Origin of a URL string, or `null` when it does not parse. */
function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * The deployer-configured public origin (`APP_BASE_URL` wins,
 * `BETTER_AUTH_URL` is the fallback — the same precedence as the
 * email-outbox link builder), or `null` when neither is set. Exported
 * for tests (it reads `process.env`, so tests set the vars).
 */
export function configuredPublicOrigin(): string | null {
  return originOf(env("APP_BASE_URL") ?? env("BETTER_AUTH_URL") ?? "");
}

export interface SameSiteRequestInput {
  /** The app's own request URL (built from the Host header). */
  requestUrl: string;
  method: string;
  origin?: string | null;
  referer?: string | null;
  secFetchSite?: string | null;
  secFetchMode?: string | null;
  secFetchDest?: string | null;
  /** The deployer-configured public origin, or `null` when unset. */
  configuredOrigin?: string | null;
  /** Other origins that are the app's own deployment origins (e.g. the
   * Render origin for direct access — see `RENDER_ORIGIN`). */
  deploymentOrigins?: string[];
}

/**
 * Pure same-site decision — the whole guard, minus the request-context
 * lookup, so it is directly unit-testable (see `isolation.test.ts`).
 * Throws `CrossSiteRequestError` for a scripted cross-site/sibling
 * request; returns normally for same-origin, non-browser and top-level
 * GET navigation requests.
 */
export function checkSameSiteRequest(input: SameSiteRequestInput): void {
  const appOrigin = originOf(input.requestUrl);
  // Own origins: the URL the app itself sees, PLUS the deployer-configured
  // public origin (reverse-proxy deployments — see the header comment),
  // PLUS the app's own deployment origins (direct access on the Render
  // origin, whose Host the app never sees in `request.url`).
  const ownOrigins = new Set(
    [appOrigin, input.configuredOrigin ?? null, ...(input.deploymentOrigins ?? [])].filter(
      (o): o is string => o !== null,
    ),
  );
  const isTopLevelGet =
    input.secFetchMode === "navigate" &&
    input.method === "GET" &&
    input.secFetchDest !== "object" &&
    input.secFetchDest !== "embed";

  // Defence in depth (Wave 1): `Sec-Fetch-Site` is absent on non-browser
  // requests, so the check below passes anything that omits it — including
  // a scripted request that DOES send Origin/Referer. When either header
  // IS present it must match one of this app's own origins. Callers that
  // omit both headers (tests, server-to-server) are unaffected — only a
  // present, mismatched header rejects. A present but unparseable header
  // fails closed; when no own origin can be determined, the checks are
  // skipped and only the Sec-Fetch-Site check below applies.
  //
  // Origin is never sent on a top-level GET navigation, so a mismatched
  // Origin always rejects. Referer IS sent on navigations, so a top-level
  // GET navigation keeps its exemption (below) — a user clicking a link
  // into the app is not a scripted request.
  const origin = input.origin ?? null;
  if (origin && ownOrigins.size > 0 && !ownOrigins.has(originOf(origin) ?? "")) {
    throw new CrossSiteRequestError();
  }
  const referer = input.referer ?? null;
  if (
    referer &&
    ownOrigins.size > 0 &&
    !isTopLevelGet &&
    !ownOrigins.has(originOf(referer) ?? "")
  ) {
    throw new CrossSiteRequestError();
  }

  const site = input.secFetchSite ?? null;
  // Non-browser client (no header), the app's own origin, or a direct
  // (address-bar/bookmark) load are all fine.
  if (!site || site === "same-origin" || site === "none") return;
  // A top-level GET navigation (e.g. the broker's OAuth callback redirect) is
  // fine even when it's cross-site; scripted requests never set navigate mode.
  if (isTopLevelGet) return;
  throw new CrossSiteRequestError();
}

/** Throw `CrossSiteRequestError` for a scripted cross-site/sibling request. */
export function assertSameSiteRequest(): void {
  const request = getRequest();
  if (!request) return; // no request context (e.g. build) — nothing to guard
  const h = request.headers;
  checkSameSiteRequest({
    requestUrl: request.url,
    method: request.method,
    origin: h.get("origin"),
    referer: h.get("referer"),
    secFetchSite: h.get("sec-fetch-site"),
    secFetchMode: h.get("sec-fetch-mode"),
    secFetchDest: h.get("sec-fetch-dest"),
    configuredOrigin: configuredPublicOrigin(),
    deploymentOrigins: [RENDER_ORIGIN],
  });
}

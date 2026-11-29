import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkSameSiteRequest,
  configuredPublicOrigin,
  CrossSiteRequestError,
  type SameSiteRequestInput,
} from "./isolation.server.ts";

// The reverse-proxy case (Option 3, 2026-11-29): the browser talks to the
// PUBLIC origin (workers.dev) while the app's request.url names the
// UPSTREAM origin (Render). The guard must accept an Origin/Referer that
// matches EITHER the request URL's origin or the deployer-configured
// public origin — and still reject everything else.
const UPSTREAM = "https://uniconnect-ur0m.onrender.com";
const PUBLIC = "https://uniconnect.tahmidanwarmubin.workers.dev";

function proxied(overrides: Partial<SameSiteRequestInput> = {}): SameSiteRequestInput {
  return {
    requestUrl: `${UPSTREAM}/api/auth/sign-in/email`,
    method: "POST",
    origin: PUBLIC,
    referer: `${PUBLIC}/login`,
    secFetchSite: "same-origin",
    secFetchMode: "cors",
    secFetchDest: "empty",
    configuredOrigin: new URL(PUBLIC).origin,
    ...overrides,
  };
}

test("proxied request: Origin/Referer naming the configured public origin pass", () => {
  assert.doesNotThrow(() => checkSameSiteRequest(proxied()));
});

test("proxied request: Origin naming the upstream origin still passes (direct access)", () => {
  assert.doesNotThrow(() =>
    checkSameSiteRequest(
      proxied({ origin: UPSTREAM, referer: `${UPSTREAM}/login` }),
    ),
  );
});

// Direct Render access (2026-11-29): in production the app's
// `request.url` names the INTERNAL upstream host (Render's proxy does
// not hand the app the public Host), so the Render origin matches
// neither `request.url`'s origin nor the configured public origin.
// The guard must therefore also accept the Render origin when it is
// listed as a deployment origin — otherwise every server-function call
// made from the Render origin is rejected as cross-site.
test("direct Render access: Render origin passes when listed as a deployment origin", () => {
  assert.doesNotThrow(() =>
    checkSameSiteRequest({
      requestUrl: "http://localhost:10000/_rpc/abc123",
      method: "POST",
      origin: UPSTREAM,
      referer: `${UPSTREAM}/register`,
      secFetchSite: "same-origin",
      secFetchMode: "cors",
      secFetchDest: "empty",
      configuredOrigin: new URL(PUBLIC).origin,
      deploymentOrigins: [UPSTREAM],
    }),
  );
});

test("direct Render access: Render origin is rejected without a deployment origin", () => {
  assert.throws(
    () =>
      checkSameSiteRequest({
        requestUrl: "http://localhost:10000/_rpc/abc123",
        method: "POST",
        origin: UPSTREAM,
        referer: `${UPSTREAM}/register`,
        secFetchSite: "same-origin",
        secFetchMode: "cors",
        secFetchDest: "empty",
        configuredOrigin: new URL(PUBLIC).origin,
      }),
    CrossSiteRequestError,
  );
});

test("direct Render access: a foreign origin is still rejected with deployment origins set", () => {
  assert.throws(
    () =>
      checkSameSiteRequest({
        requestUrl: "http://localhost:10000/_rpc/abc123",
        method: "POST",
        origin: "https://evil.example",
        referer: `${UPSTREAM}/register`,
        secFetchSite: "same-origin",
        secFetchMode: "cors",
        secFetchDest: "empty",
        configuredOrigin: new URL(PUBLIC).origin,
        deploymentOrigins: [UPSTREAM],
      }),
    CrossSiteRequestError,
  );
});

test("proxied request: a foreign Origin is rejected", () => {
  assert.throws(
    () => checkSameSiteRequest(proxied({ origin: "https://evil.example" })),
    CrossSiteRequestError,
  );
});

test("proxied request: a foreign Referer is rejected on a scripted POST", () => {
  assert.throws(
    () =>
      checkSameSiteRequest(
        proxied({ origin: PUBLIC, referer: "https://evil.example/login" }),
      ),
    CrossSiteRequestError,
  );
});

test("proxied request: an unparseable Origin fails closed", () => {
  assert.throws(
    () => checkSameSiteRequest(proxied({ origin: "://not-a-url" })),
    CrossSiteRequestError,
  );
});

test("no configured origin: only the request URL origin is accepted (old behaviour)", () => {
  assert.doesNotThrow(() =>
    checkSameSiteRequest(
      proxied({ configuredOrigin: null, origin: UPSTREAM, referer: `${UPSTREAM}/login` }),
    ),
  );
  assert.throws(
    () =>
      checkSameSiteRequest(proxied({ configuredOrigin: null, origin: PUBLIC })),
    CrossSiteRequestError,
  );
});

test("no Origin/Referer/Sec-Fetch-Site: non-browser caller passes", () => {
  assert.doesNotThrow(() =>
    checkSameSiteRequest({
      requestUrl: `${UPSTREAM}/api/health`,
      method: "GET",
      configuredOrigin: new URL(PUBLIC).origin,
    }),
  );
});

test("Sec-Fetch-Site cross-site on a scripted request is rejected even with a matching Origin", () => {
  // The Origin check passes, but the Fetch-Metadata check must still fire:
  // a browser that says cross-site is a browser on another site.
  assert.throws(
    () => checkSameSiteRequest(proxied({ secFetchSite: "cross-site" })),
    CrossSiteRequestError,
  );
});

test("top-level GET navigation keeps its exemption (foreign Referer, cross-site)", () => {
  assert.doesNotThrow(() =>
    checkSameSiteRequest(
      proxied({
        method: "GET",
        origin: null,
        referer: "https://evil.example/",
        secFetchSite: "cross-site",
        secFetchMode: "navigate",
        secFetchDest: "document",
      }),
    ),
  );
});

test("configuredPublicOrigin: APP_BASE_URL wins, BETTER_AUTH_URL is the fallback", () => {
  const prevApp = process.env.APP_BASE_URL;
  const prevAuth = process.env.BETTER_AUTH_URL;
  try {
    process.env.APP_BASE_URL = PUBLIC;
    process.env.BETTER_AUTH_URL = "https://other.example";
    assert.equal(configuredPublicOrigin(), new URL(PUBLIC).origin);
    delete process.env.APP_BASE_URL;
    assert.equal(configuredPublicOrigin(), "https://other.example");
    delete process.env.BETTER_AUTH_URL;
    assert.equal(configuredPublicOrigin(), null);
    process.env.BETTER_AUTH_URL = "not a url";
    assert.equal(configuredPublicOrigin(), null);
  } finally {
    if (prevApp === undefined) delete process.env.APP_BASE_URL;
    else process.env.APP_BASE_URL = prevApp;
    if (prevAuth === undefined) delete process.env.BETTER_AUTH_URL;
    else process.env.BETTER_AUTH_URL = prevAuth;
  }
});

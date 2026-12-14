import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SESSION_EXPIRED_ADMIN_LOGIN_HREF,
  SESSION_EXPIRED_LOGIN_HREF,
  SESSION_EXPIRED_MESSAGE,
  classifySessionRow,
  hasSessionExpiredNotice,
  loginRedirectForPath,
  sessionTokenFromCookieValue,
} from "./session-expired.ts";

// Owner directive 2026-12-12: there is NO account-deleted notice —
// after self-deletion the student lands on the plain /login and the
// login page never reveals account state. The absence of the whole
// ?deleted=1 path is pinned by source assertions in
// session-notice.test.ts.

describe("hasSessionExpiredNotice", () => {
  it("is true only for ?session=expired", () => {
    assert.equal(hasSessionExpiredNotice("?session=expired"), true);
    assert.equal(hasSessionExpiredNotice("?tab=review&session=expired"), true);
    assert.equal(hasSessionExpiredNotice(""), false);
    assert.equal(hasSessionExpiredNotice("?session=other"), false);
    assert.equal(hasSessionExpiredNotice("?tab=review"), false);
    assert.equal(hasSessionExpiredNotice("not a search string ???"), false);
  });

  it("the message is the owner-specified wording, in en-GB", () => {
    assert.equal(
      SESSION_EXPIRED_MESSAGE,
      "Your session has expired. Please log in again.",
    );
  });
});

describe("loginRedirectForPath", () => {
  it("public pages need no redirect", () => {
    for (const path of [
      "/",
      "/login",
      "/admin/login",
      "/register",
      "/faculty/register",
      "/forgot-password",
      "/activate",
      "/verification-success",
      "/registration-submitted",
    ]) {
      assert.equal(loginRedirectForPath(path), null, path);
    }
  });

  it("protected student/faculty pages go to the plain /login (no notice) unless the session genuinely expired", () => {
    for (const path of [
      "/dashboard",
      "/results",
      "/routine",
      "/courses",
      "/academics",
      "/events",
      "/notices",
      "/notifications",
      "/profile",
      "/settings",
      "/faculty/dashboard",
      "/faculty/sections/abc",
    ]) {
      assert.equal(loginRedirectForPath(path), "/login", path);
      assert.equal(
        loginRedirectForPath(path, { sessionExpired: true }),
        SESSION_EXPIRED_LOGIN_HREF,
        `${path} (expired)`,
      );
    }
  });

  it("protected admin pages go to the plain /admin/login (no notice) unless the session genuinely expired", () => {
    for (const path of ["/admin", "/admin/", "/admin/routine", "/admin/results"]) {
      assert.equal(loginRedirectForPath(path), "/admin/login", path);
      assert.equal(
        loginRedirectForPath(path, { sessionExpired: true }),
        SESSION_EXPIRED_ADMIN_LOGIN_HREF,
        `${path} (expired)`,
      );
    }
  });

  it("an unknown path fails closed to the plain /login, never to a trusted restore", () => {
    assert.equal(loginRedirectForPath("/bogus"), "/login");
    assert.equal(loginRedirectForPath("/bogus", { sessionExpired: true }), SESSION_EXPIRED_LOGIN_HREF);
  });

  it("a gone session (account deleted/revoked) goes to the plain landing page from every protected area", () => {
    // Owner directive 2026-12-13: refresh or Back after deletion
    // goes straight to the landing page — no notice, no login page
    // revealing account state.
    for (const path of ["/dashboard", "/faculty/dashboard", "/admin", "/bogus"]) {
      assert.equal(loginRedirectForPath(path, { sessionGone: true }), "/", path);
    }
    assert.equal(loginRedirectForPath("/", { sessionGone: true }), null);
  });
});

describe("classifySessionRow (deleted vs genuinely expired)", () => {
  const now = new Date("2026-12-13T12:00:00Z");

  it("no session row means the account/session is gone", () => {
    assert.equal(classifySessionRow(null, now), "gone");
  });

  it("a surviving row past expiry is genuine expiry", () => {
    assert.equal(
      classifySessionRow({ expiresAt: "2026-12-13T11:59:59Z" }, now),
      "expired",
    );
    assert.equal(
      classifySessionRow({ expiresAt: new Date("2026-12-06T12:00:00Z") }, now),
      "expired",
    );
  });

  it("a live row that did not resolve classifies as gone (no disclosure)", () => {
    assert.equal(
      classifySessionRow({ expiresAt: "2026-12-20T12:00:00Z" }, now),
      "gone",
    );
  });
});

describe("sessionTokenFromCookieValue", () => {
  it("extracts the token part of the signed cookie value", () => {
    assert.equal(sessionTokenFromCookieValue("abc123.sig456"), "abc123");
    assert.equal(sessionTokenFromCookieValue("abc123"), "abc123");
    assert.equal(sessionTokenFromCookieValue("abc%20123.sig"), "abc 123");
  });

  it("empty values name no token", () => {
    assert.equal(sessionTokenFromCookieValue(""), null);
    assert.equal(sessionTokenFromCookieValue("   "), null);
    assert.equal(sessionTokenFromCookieValue(null), null);
    assert.equal(sessionTokenFromCookieValue(undefined), null);
    assert.equal(sessionTokenFromCookieValue(".sigonly"), null);
  });
});

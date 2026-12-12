import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SESSION_EXPIRED_ADMIN_LOGIN_HREF,
  SESSION_EXPIRED_LOGIN_HREF,
  SESSION_EXPIRED_MESSAGE,
  hasSessionExpiredNotice,
  loginRedirectForPath,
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
        loginRedirectForPath(path, true),
        SESSION_EXPIRED_LOGIN_HREF,
        `${path} (expired)`,
      );
    }
  });

  it("protected admin pages go to the plain /admin/login (no notice) unless the session genuinely expired", () => {
    for (const path of ["/admin", "/admin/", "/admin/routine", "/admin/results"]) {
      assert.equal(loginRedirectForPath(path), "/admin/login", path);
      assert.equal(
        loginRedirectForPath(path, true),
        SESSION_EXPIRED_ADMIN_LOGIN_HREF,
        `${path} (expired)`,
      );
    }
  });

  it("an unknown path fails closed to the plain /login, never to a trusted restore", () => {
    assert.equal(loginRedirectForPath("/bogus"), "/login");
    assert.equal(loginRedirectForPath("/bogus", true), SESSION_EXPIRED_LOGIN_HREF);
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SESSION_EXPIRED_ADMIN_LOGIN_HREF,
  SESSION_EXPIRED_LOGIN_HREF,
  SESSION_EXPIRED_MESSAGE,
  hasSessionExpiredNotice,
  loginRedirectForPath,
} from "./session-expired.ts";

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
      "Your session has expired or you have been logged out. Please log in again.",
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

  it("protected student/faculty pages go to /login with the notice flag", () => {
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
      assert.equal(loginRedirectForPath(path), SESSION_EXPIRED_LOGIN_HREF, path);
    }
  });

  it("protected admin pages go to /admin/login with the notice flag", () => {
    for (const path of ["/admin", "/admin/", "/admin/routine", "/admin/results"]) {
      assert.equal(loginRedirectForPath(path), SESSION_EXPIRED_ADMIN_LOGIN_HREF, path);
    }
  });

  it("an unknown path fails closed to /login, never to a trusted restore", () => {
    assert.equal(loginRedirectForPath("/bogus"), SESSION_EXPIRED_LOGIN_HREF);
  });
});

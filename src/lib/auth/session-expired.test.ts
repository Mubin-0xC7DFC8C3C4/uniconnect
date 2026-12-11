import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ACCOUNT_DELETED_LOGIN_HREF,
  ACCOUNT_DELETED_MESSAGE,
  SESSION_EXPIRED_ADMIN_LOGIN_HREF,
  SESSION_EXPIRED_LOGIN_HREF,
  SESSION_EXPIRED_MESSAGE,
  hasAccountDeletedNotice,
  hasSessionExpiredNotice,
  loginRedirectForPath,
} from "./session-expired.ts";

describe("hasAccountDeletedNotice (Part 2, self-deletion)", () => {
  it("is true only for ?deleted=1", () => {
    assert.equal(hasAccountDeletedNotice("?deleted=1"), true);
    assert.equal(hasAccountDeletedNotice("?tab=review&deleted=1"), true);
    assert.equal(hasAccountDeletedNotice(""), false);
    assert.equal(hasAccountDeletedNotice("?deleted=0"), false);
    assert.equal(hasAccountDeletedNotice("?session=expired"), false);
    assert.equal(ACCOUNT_DELETED_LOGIN_HREF, "/login?deleted=1");
  });

  it("the message tells the student they can sign up again", () => {
    assert.equal(
      ACCOUNT_DELETED_MESSAGE,
      "Your account has been deleted. You can sign up again with the same email and student ID.",
    );
  });
});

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

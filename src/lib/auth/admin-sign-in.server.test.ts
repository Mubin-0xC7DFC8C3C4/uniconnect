/**
 * Unit tests for the admin sign-in separation helpers
 * (`src/lib/auth/admin-sign-in.server.ts`).
 *
 * These pin the pure decisions + the hook's behaviour with fake
 * dependencies (no DB). The REAL behaviour — a live Better Auth
 * instance refusing an admin on the shared endpoint and minting a
 * session on the admin endpoint, over real PGLite — is proven in
 * `src/lib/e2e/admin-sign-in.e2e.test.ts`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN_ENTRY_POINT_MESSAGE,
  ADMIN_SIGN_IN_BLOCKED_ACTION,
  ADMIN_SIGN_IN_NOT_ALLOWED_CODE,
  createAdminSessionBlockHook,
  shouldBlockSharedSignInSession,
  translateBlockedSignInResponse,
} from "./admin-sign-in.server.ts";

describe("shouldBlockSharedSignInSession — hook scope", () => {
  it("blocks an admin on the shared sign-in endpoint", () => {
    assert.equal(shouldBlockSharedSignInSession("/sign-in/email", true), true);
  });

  it("allows a non-admin on the shared sign-in endpoint", () => {
    assert.equal(shouldBlockSharedSignInSession("/sign-in/email", false), false);
  });

  it("allows an admin on the admin endpoint", () => {
    assert.equal(shouldBlockSharedSignInSession("/admin/sign-in", true), false);
  });

  it("allows an admin on the gate session endpoint", () => {
    assert.equal(shouldBlockSharedSignInSession("/get-session", true), false);
  });

  it("allows an admin when there is no endpoint context (direct auth.api call)", () => {
    assert.equal(shouldBlockSharedSignInSession(null, true), false);
    assert.equal(shouldBlockSharedSignInSession(undefined, true), false);
  });
});

describe("translateBlockedSignInResponse — mount 401 -> 403 translation", () => {
  it("translates FAILED_TO_CREATE_SESSION + admin into the clear 403", () => {
    const out = translateBlockedSignInResponse({
      status: 401,
      code: "FAILED_TO_CREATE_SESSION",
      isAdmin: true,
    });
    assert.deepEqual(out, {
      status: 403,
      body: {
        error: ADMIN_ENTRY_POINT_MESSAGE,
        code: ADMIN_SIGN_IN_NOT_ALLOWED_CODE,
      },
    });
    assert.equal(out?.body.error, "Admin accounts must sign in at /admin/login");
  });

  it("passes a non-admin FAILED_TO_CREATE_SESSION through (null)", () => {
    assert.equal(
      translateBlockedSignInResponse({
        status: 401,
        code: "FAILED_TO_CREATE_SESSION",
        isAdmin: false,
      }),
      null,
    );
  });

  it("passes any other error code through, even for an admin", () => {
    assert.equal(
      translateBlockedSignInResponse({
        status: 401,
        code: "INVALID_EMAIL_OR_PASSWORD",
        isAdmin: true,
      }),
      null,
    );
    assert.equal(
      translateBlockedSignInResponse({
        status: 403,
        code: "EMAIL_NOT_VERIFIED",
        isAdmin: true,
      }),
      null,
    );
  });

  it("passes a non-401 / missing code through", () => {
    assert.equal(
      translateBlockedSignInResponse({ status: 200, code: null, isAdmin: true }),
      null,
    );
    assert.equal(
      translateBlockedSignInResponse({
        status: 401,
        code: undefined,
        isAdmin: true,
      }),
      null,
    );
  });
});

describe("createAdminSessionBlockHook — session.create.before", () => {
  const session = { userId: "admin-1", token: "t" };
  const sharedCtx = { path: "/sign-in/email" };

  it("returns false for an admin on the shared endpoint and audits the block", async () => {
    const audited: { action: string; userId: string }[] = [];
    const hook = createAdminSessionBlockHook({
      isAdminByUserId: async () => true,
      audit: async (action, userId) => {
        audited.push({ action, userId });
      },
    });
    const result = await hook.session.create.before(session, sharedCtx);
    assert.equal(result, false);
    assert.deepEqual(audited, [
      { action: ADMIN_SIGN_IN_BLOCKED_ACTION, userId: "admin-1" },
    ]);
  });

  it("allows a non-admin on the shared endpoint (undefined) and audits nothing", async () => {
    const audited: string[] = [];
    const hook = createAdminSessionBlockHook({
      isAdminByUserId: async () => false,
      audit: async (action) => {
        audited.push(action);
      },
    });
    const result = await hook.session.create.before(session, sharedCtx);
    assert.equal(result, undefined);
    assert.deepEqual(audited, []);
  });

  it("allows an admin on the admin endpoint without even looking the role up", async () => {
    let lookups = 0;
    const hook = createAdminSessionBlockHook({
      isAdminByUserId: async () => {
        lookups += 1;
        return true;
      },
    });
    const result = await hook.session.create.before(session, {
      path: "/admin/sign-in",
    });
    assert.equal(result, undefined);
    assert.equal(lookups, 0);
  });

  it("allows an admin on a gate session without looking the role up", async () => {
    let lookups = 0;
    const hook = createAdminSessionBlockHook({
      isAdminByUserId: async () => {
        lookups += 1;
        return true;
      },
    });
    const result = await hook.session.create.before(session, {
      path: "/get-session",
    });
    assert.equal(result, undefined);
    assert.equal(lookups, 0);
  });

  it("allows when there is no endpoint context (direct auth.api call)", async () => {
    let lookups = 0;
    const hook = createAdminSessionBlockHook({
      isAdminByUserId: async () => {
        lookups += 1;
        return true;
      },
    });
    assert.equal(await hook.session.create.before(session, null), undefined);
    assert.equal(
      await hook.session.create.before(session, undefined),
      undefined,
    );
    assert.equal(lookups, 0);
  });

  it("fails closed (false) when the role lookup throws", async () => {
    const hook = createAdminSessionBlockHook({
      isAdminByUserId: async () => {
        throw new Error("database down");
      },
    });
    const result = await hook.session.create.before(session, sharedCtx);
    assert.equal(result, false);
  });

  it("still refuses when the audit write fails (refusal stands)", async () => {
    const hook = createAdminSessionBlockHook({
      isAdminByUserId: async () => true,
      audit: async () => {
        throw new Error("audit table down");
      },
    });
    const result = await hook.session.create.before(session, sharedCtx);
    assert.equal(result, false);
  });
});

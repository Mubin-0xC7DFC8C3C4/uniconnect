import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  getMyIdImageImpl,
  StudentImageHeaderError,
  StudentImageNotFoundError,
  type DbPort,
  type GetMyIdImageDeps,
  type StudentImageSide,
} from "./student-images.server.ts";
import { StudentSuspendedError } from "./student-status.server.ts";
import type { StorageAdapter } from "../storage.server.ts";
import { checkHealth, type EnvLike } from "../health.server.ts";

// ── Scope notes (what is NOT tested here, and why) ─────────────────────────
// - Admin path (`getIdImageImpl` in `@/lib/admin/review.server`): no
//   existing test file covers a non-admin student getting 403 from it
//   (verified by grep), and this file owns only the student endpoint —
//   so no admin test is duplicated here. The admin impl still calls
//   `requireAdmin` first; that is pinned by a source assertion below.
// - Upload isolation (B's resubmission/recovery against A's request id
//   -> 404): already covered by existing tests —
//   `src/lib/registration/resubmit.test.ts` ("previous request belonging
//   to another user -> 404" and "foreign request -> 404") — not duplicated.
// - Signed-URL expiry (a URL minted with a 1-second expiry stops working
//   after expiry): adapter-level, Worker 1's scope for the Supabase
//   adapter — not duplicated here.
// - The `createServerFn` wrapper (`./student-images.functions.ts`) cannot
//   be imported under plain `node --test`: it imports `@/lib/auth/...`
//   and `@tanstack/react-start` (verified: "Cannot find package '@/lib'").
//   Its behaviour is pinned with source-level assertions below, and the
//   server impl it calls is tested behaviourally here.
// - All fixtures are synthetic (`user-1`, `req-1`, `sb_secret_test-...`).
//   No real student ID image is ever used.

// ── Fakes ───────────────────────────────────────────────────────────────────

type OwnedDoc = {
  id: string;
  requestId: string;
  /** `vr.user_id` — the owner of the verification request. */
  requestUserId: string;
  /** `d.user_id` — the owner recorded on the document row itself. */
  userId: string;
  side: StudentImageSide;
  storage_key: string;
  content_type: string;
};

class FakeDb {
  queries: { text: string; params: unknown[] }[] = [];
  audits: { actor: unknown; action: unknown; target: unknown; metadata: unknown }[] = [];
  docs: OwnedDoc[];
  auditShouldFail: boolean;
  /** `student_profiles.status` for the caller — SEC-33 (default: active). */
  profileStatus: string;

  constructor(
    opts: { docs?: OwnedDoc[]; auditShouldFail?: boolean; profileStatus?: string } = {},
  ) {
    this.docs = opts.docs ?? [
      {
        id: "doc-front",
        requestId: "req-1",
        requestUserId: "user-1",
        userId: "user-1",
        side: "front",
        storage_key: "id-documents/user-1/req-1/front",
        content_type: "image/jpeg",
      },
      {
        id: "doc-back",
        requestId: "req-1",
        requestUserId: "user-1",
        userId: "user-1",
        side: "back",
        storage_key: "id-documents/user-1/req-1/back",
        content_type: "image/png",
      },
    ];
    this.auditShouldFail = opts.auditShouldFail ?? false;
    this.profileStatus = opts.profileStatus ?? "active";
  }

  port(): DbPort {
    return {
      query: async (text, params = []) => {
        this.queries.push({ text, params });
        if (text.includes("from id_documents")) {
          // Ownership is enforced by the query itself: only a row whose
          // request id AND side AND request owner AND document owner
          // match is returned. The query carries [id, side, userId,
          // userId] — the session user id twice, once per predicate.
          const [reqId, side, requestUserId, docUserId] = params as [
            string,
            string,
            string,
            string,
          ];
          return this.docs
            .filter(
              (d) =>
                d.requestId === reqId &&
                d.side === side &&
                d.requestUserId === requestUserId &&
                d.userId === docUserId,
            )
            .map((d) => ({
              id: d.id,
              storage_key: d.storage_key,
              content_type: d.content_type,
              user_id: d.userId,
            }));
        }
        if (text.includes("from student_profiles")) {
          // SEC-33 live check: the caller's CURRENT profile status.
          return [{ status: this.profileStatus }];
        }
        if (text.includes("insert into audit_logs")) {
          if (this.auditShouldFail) throw new Error("audit write failed (synthetic)");
          // The action is a SQL literal, NOT a param: the params are
          // [actor, target_user_id, target_id, metadata] ($1..$4).
          this.audits.push({
            actor: params[0],
            action: text.includes("'ID_IMAGE_VIEWED_BY_OWNER'")
              ? "ID_IMAGE_VIEWED_BY_OWNER"
              : "UNKNOWN",
            target: params[2],
            metadata: params[3],
          });
          return [];
        }
        return [];
      },
    };
  }
}

function fakeStorage(opts: { signedUrl?: string | null } = {}): {
  adapter: StorageAdapter;
  calls: { key: string; ttl: number | undefined }[];
} {
  const calls: { key: string; ttl: number | undefined }[] = [];
  const adapter = {
    put: async () => {
      throw new Error("unused in this test");
    },
    get: async () => {
      throw new Error("unused in this test");
    },
    getSignedUrl: async (key: string, expiresInSeconds?: number) => {
      calls.push({ key, ttl: expiresInSeconds });
      if (opts.signedUrl === null) return null;
      return opts.signedUrl ?? `https://sb-test.example/signed/${encodeURIComponent(key)}?expires=${expiresInSeconds ?? 900}`;
    },
    delete: async () => {},
    exists: async () => true,
  } as unknown as StorageAdapter;
  return { adapter, calls };
}

async function expectCode(
  promise: Promise<unknown>,
  code: string,
  status: number,
): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.equal((err as { code: string }).code, code);
    assert.equal((err as { status: number }).status, status);
    return true;
  });
}

// ── Header-setter mock (Correction 2) ─────────────────────────────────────
// Production fails closed when `Cache-Control: no-store, private` cannot
// be set. Tests inject this recording mock; the real `setResponseHeader`
// is never called under plain `node --test` (it throws "No StartEvent
// found in AsyncLocalStorage" outside a request context). `callImpl`
// resets the recording before each call so assertions are per-call.
const headerCalls: { name: string; value: string }[] = [];

function mockHeaderSetter(name: string, value: string): void {
  headerCalls.push({ name, value });
}

async function callImpl(
  input: Parameters<typeof getMyIdImageImpl>[0],
  userId: string,
  deps: Omit<GetMyIdImageDeps, "setResponseHeader"> = {},
): ReturnType<typeof getMyIdImageImpl> {
  headerCalls.length = 0;
  return getMyIdImageImpl(input, userId, {
    setResponseHeader: mockHeaderSetter,
    ...deps,
  });
}

// ── Behaviour: the student endpoint ─────────────────────────────────────────

describe("getMyIdImageImpl — own image", () => {
  it("own front image -> signed URL, 900 s expiry, audit row BEFORE the URL is minted", async () => {
    const fake = new FakeDb();
    const { adapter, calls } = fakeStorage();
    const order: string[] = [];
    const db = fake.port();
    const origQuery = db.query;
    db.query = async (text, params = []) => {
      if (text.includes("insert into audit_logs")) order.push("audit");
      return origQuery(text, params);
    };
    const storage = {
      ...adapter,
      getSignedUrl: async (key: string, ttl?: number) => {
        order.push("signed-url");
        return adapter.getSignedUrl(key, ttl);
      },
    } as unknown as StorageAdapter;

    const result = await callImpl({ id: "req-1", side: "front" }, "user-1", {
      db,
      storage,
    });
    assert.equal(result.fileId, "doc-front");
    assert.equal(result.contentType, "image/jpeg");
    assert.ok(result.signedUrl?.startsWith("https://sb-test.example/signed/"));
    assert.ok(result.signedUrl?.includes("id-documents%2Fuser-1%2Freq-1%2Ffront"));
    assert.equal(result.expiresInSeconds, 900);
    assert.equal(result.unavailableReason, null);
    // The mint used the DB-resolved key (never a client-supplied key) + 900 s.
    assert.deepEqual(calls, [{ key: "id-documents/user-1/req-1/front", ttl: 900 }]);
    // Audit row first, then the URL mint.
    assert.deepEqual(order, ["audit", "signed-url"]);
    assert.equal(fake.audits.length, 1);
    assert.equal(fake.audits[0].actor, "user-1");
    assert.equal(fake.audits[0].action, "ID_IMAGE_VIEWED_BY_OWNER");
    assert.equal(fake.audits[0].target, "req-1");
    assert.equal(
      fake.audits[0].metadata,
      JSON.stringify({ side: "front", file_id: "doc-front" }),
    );
  });

  it("own back image -> its own key/content type, same audit shape", async () => {
    const fake = new FakeDb();
    const { adapter, calls } = fakeStorage();
    const result = await callImpl({ id: "req-1", side: "back" }, "user-1", {
      db: fake.port(),
      storage: adapter,
    });
    assert.equal(result.fileId, "doc-back");
    assert.equal(result.contentType, "image/png");
    assert.equal(calls[0].key, "id-documents/user-1/req-1/back");
    assert.equal(fake.audits[0].metadata, JSON.stringify({ side: "back", file_id: "doc-back" }));
  });

  it("a client-supplied storage key in the input is ignored (no key parameter exists)", async () => {
    const fake = new FakeDb();
    const { adapter } = fakeStorage();
    const input = {
      id: "req-1",
      side: "front",
      storageKey: "id-documents/user-2/req-2/front",
      storage_key: "id-documents/user-2/req-2/front",
    } as unknown as Parameters<typeof getMyIdImageImpl>[0];
    const result = await callImpl(input, "user-1", {
      db: fake.port(),
      storage: adapter,
    });
    assert.equal(result.fileId, "doc-front");
    // The lookup query carried exactly [id, side, userId, userId] — the
    // session user id twice (request owner + document owner) — and the
    // injected key never reached the database.
    const lookup = fake.queries.find((q) => q.text.includes("from id_documents"));
    assert.deepEqual(lookup?.params, ["req-1", "front", "user-1", "user-1"]);
    assert.ok(!fake.queries.some((q) => q.params.includes("id-documents/user-2/req-2/front")));
  });
});

describe("getMyIdImageImpl — cross-student / not-found (no oracle)", () => {
  it("student A requests student B's request id -> 404 identical to a nonexistent image", async () => {
    const fake = new FakeDb();
    const { adapter, calls } = fakeStorage();
    const deps = { db: fake.port(), storage: adapter };
    let crossErr: unknown;
    let missingErr: unknown;
    try {
      await callImpl({ id: "req-1", side: "front" }, "user-2", deps);
    } catch (err) {
      crossErr = err;
    }
    try {
      await callImpl({ id: "req-999", side: "front" }, "user-1", deps);
    } catch (err) {
      missingErr = err;
    }
    assert.ok(crossErr instanceof StudentImageNotFoundError);
    assert.ok(missingErr instanceof StudentImageNotFoundError);
    // Indistinguishable: same class, code, status and message.
    assert.equal((crossErr as { code: string }).code, "NOT_FOUND");
    assert.equal((crossErr as { status: number }).status, 404);
    assert.equal(
      (crossErr as Error).message,
      (missingErr as Error).message,
      "cross-student and nonexistent must be indistinguishable",
    );
    // Neither attempt wrote an audit row nor touched storage.
    assert.equal(fake.audits.length, 0);
    assert.equal(calls.length, 0);
  });

  it("document owner differs from request owner -> same generic 404, no audit, no storage call", async () => {
    // The document row's owner (user-2) does not match the request's
    // owner (user-1): neither the request owner nor the document owner
    // may view it — both see the generic 404, identical to a
    // nonexistent image.
    const fake = new FakeDb({
      docs: [
        {
          id: "doc-front",
          requestId: "req-1",
          requestUserId: "user-1",
          userId: "user-2",
          side: "front",
          storage_key: "id-documents/user-2/req-1/front",
          content_type: "image/jpeg",
        },
      ],
    });
    const { adapter, calls } = fakeStorage();
    const deps = { db: fake.port(), storage: adapter };
    let ownerErr: unknown;
    let docOwnerErr: unknown;
    let missingErr: unknown;
    try {
      await callImpl({ id: "req-1", side: "front" }, "user-1", deps);
    } catch (err) {
      ownerErr = err;
    }
    try {
      await callImpl({ id: "req-1", side: "front" }, "user-2", deps);
    } catch (err) {
      docOwnerErr = err;
    }
    try {
      await callImpl({ id: "req-999", side: "front" }, "user-1", deps);
    } catch (err) {
      missingErr = err;
    }
    for (const err of [ownerErr, docOwnerErr, missingErr]) {
      assert.ok(err instanceof StudentImageNotFoundError);
      assert.equal((err as { code: string }).code, "NOT_FOUND");
      assert.equal((err as { status: number }).status, 404);
    }
    assert.equal((ownerErr as Error).message, (missingErr as Error).message);
    assert.equal((docOwnerErr as Error).message, (missingErr as Error).message);
    // The 404 responses still attempted the no-store header.
    assert.deepEqual(headerCalls, [{ name: "Cache-Control", value: "no-store, private" }]);
    assert.equal(fake.audits.length, 0);
    assert.equal(calls.length, 0);
  });

  it("own request, side never uploaded -> same generic 404, no audit, no storage call", async () => {
    const fake = new FakeDb({
      docs: [
        {
          id: "doc-front",
          requestId: "req-1",
          requestUserId: "user-1",
          userId: "user-1",
          side: "front",
          storage_key: "id-documents/user-1/req-1/front",
          content_type: "image/jpeg",
        },
      ],
    });
    const { adapter, calls } = fakeStorage();
    const deps = { db: fake.port(), storage: adapter };
    let sideErr: unknown;
    let missingErr: unknown;
    try {
      await callImpl({ id: "req-1", side: "back" }, "user-1", deps);
    } catch (err) {
      sideErr = err;
    }
    try {
      await callImpl({ id: "req-999", side: "front" }, "user-1", deps);
    } catch (err) {
      missingErr = err;
    }
    assert.ok(sideErr instanceof StudentImageNotFoundError);
    assert.ok(missingErr instanceof StudentImageNotFoundError);
    // Indistinguishable from a nonexistent image: same class, code,
    // status and message.
    assert.equal((sideErr as { code: string }).code, "NOT_FOUND");
    assert.equal((sideErr as { status: number }).status, 404);
    assert.equal((sideErr as Error).message, (missingErr as Error).message);
    assert.equal(fake.audits.length, 0);
    assert.equal(calls.length, 0);
  });

  it("invalid side / empty id -> 400 INVALID_INPUT, no DB call at all", async () => {
    const fake = new FakeDb();
    const { adapter } = fakeStorage();
    const deps = { db: fake.port(), storage: adapter };
    await expectCode(
      callImpl({ id: "req-1", side: "left" as StudentImageSide }, "user-1", deps),
      "INVALID_INPUT",
      400,
    );
    await expectCode(
      callImpl({ id: "   ", side: "front" }, "user-1", deps),
      "INVALID_INPUT",
      400,
    );
    assert.equal(fake.queries.length, 0);
  });
});

describe("getMyIdImageImpl — suspended student (SEC-33)", () => {
  it("suspended caller -> 403 ACCOUNT_SUSPENDED, no audit row, no storage call", async () => {
    const fake = new FakeDb({ profileStatus: "suspended" });
    const { adapter, calls } = fakeStorage();
    await assert.rejects(
      () =>
        callImpl({ id: "req-1", side: "front" }, "user-1", {
          db: fake.port(),
          storage: adapter,
        }),
      (err: unknown) => {
        assert.ok(err instanceof StudentSuspendedError);
        assert.equal((err as { code: string }).code, "ACCOUNT_SUSPENDED");
        assert.equal((err as { status: number }).status, 403);
        return true;
      },
    );
    // A refused view is not a view: nothing is audited, nothing minted.
    assert.equal(fake.audits.length, 0);
    assert.equal(calls.length, 0);
    // The live check ran against the caller's CURRENT profile status.
    assert.ok(
      fake.queries.some(
        (q) =>
          q.text.includes("from student_profiles") &&
          q.text.includes("where user_id = $1") &&
          q.params[0] === "user-1",
      ),
    );
  });

  it("suspended caller asking for a FOREIGN image still gets the generic 404 (ordering: ownership first)", async () => {
    const fake = new FakeDb({ profileStatus: "suspended" });
    const { adapter, calls } = fakeStorage();
    await assert.rejects(
      () =>
        callImpl({ id: "req-1", side: "front" }, "user-2", {
          db: fake.port(),
          storage: adapter,
        }),
      (err: unknown) => {
        // NOT a 403: the 403 would confirm the image exists for a caller
        // who must not learn that. The generic 404 covers both cases.
        assert.ok(err instanceof StudentImageNotFoundError);
        assert.equal((err as { code: string }).code, "NOT_FOUND");
        assert.equal((err as { status: number }).status, 404);
        return true;
      },
    );
    assert.equal(fake.audits.length, 0);
    assert.equal(calls.length, 0);
  });
});

describe("getMyIdImageImpl — audit and storage failure shapes", () => {
  it("failed audit write refuses the image: storage is never called", async () => {
    const fake = new FakeDb({ auditShouldFail: true });
    const { adapter, calls } = fakeStorage();
    await assert.rejects(
      () =>
        callImpl({ id: "req-1", side: "front" }, "user-1", {
          db: fake.port(),
          storage: adapter,
        }),
      /audit write failed/,
    );
    assert.equal(calls.length, 0);
  });

  it("driver that cannot mint URLs (signed URL null) -> unavailable shape, audit still written", async () => {
    const fake = new FakeDb();
    const { adapter } = fakeStorage({ signedUrl: null });
    const result = await callImpl({ id: "req-1", side: "front" }, "user-1", {
      db: fake.port(),
      storage: adapter,
    });
    assert.equal(result.fileId, "doc-front");
    assert.equal(result.signedUrl, null);
    assert.equal(result.expiresInSeconds, null);
    assert.match(result.unavailableReason ?? "", /cannot mint image URLs/);
    // The audit row was written BEFORE the (failed) mint attempt.
    assert.equal(fake.audits.length, 1);
    assert.equal(fake.audits[0].action, "ID_IMAGE_VIEWED_BY_OWNER");
  });

  it("storage unconfigured (no adapter injected, no STORAGE_DRIVER) -> same unavailable shape, not a throw", async () => {
    const savedDriver = process.env.STORAGE_DRIVER;
    delete process.env.STORAGE_DRIVER;
    try {
      const fake = new FakeDb();
      const result = await callImpl({ id: "req-1", side: "front" }, "user-1", {
        db: fake.port(),
      });
      assert.equal(result.fileId, "doc-front");
      assert.equal(result.signedUrl, null);
      assert.equal(result.expiresInSeconds, null);
      assert.match(result.unavailableReason ?? "", /Storage is not configured/);
      assert.equal(fake.audits.length, 1);
    } finally {
      if (savedDriver === undefined) delete process.env.STORAGE_DRIVER;
      else process.env.STORAGE_DRIVER = savedDriver;
    }
  });
});

// ── Behaviour: fail-closed no-store header (Correction 2) ─────────────────

describe("getMyIdImageImpl — Cache-Control: no-store, private is fail-closed", () => {
  it("success -> header set exactly once with no-store, private", async () => {
    const fake = new FakeDb();
    const { adapter } = fakeStorage();
    const result = await callImpl({ id: "req-1", side: "front" }, "user-1", {
      db: fake.port(),
      storage: adapter,
    });
    assert.ok(result.signedUrl);
    assert.deepEqual(headerCalls, [{ name: "Cache-Control", value: "no-store, private" }]);
  });

  it("404 response still attempts the header (error responses are no-store too)", async () => {
    const fake = new FakeDb();
    const { adapter } = fakeStorage();
    await expectCode(
      callImpl({ id: "req-999", side: "front" }, "user-1", {
        db: fake.port(),
        storage: adapter,
      }),
      "NOT_FOUND",
      404,
    );
    assert.deepEqual(headerCalls, [{ name: "Cache-Control", value: "no-store, private" }]);
  });

  it("throwing header setter fails closed: 500 HEADER_UNAVAILABLE, no DB query, no audit, no storage call", async () => {
    const fake = new FakeDb();
    const { adapter, calls } = fakeStorage();
    const err = await getMyIdImageImpl({ id: "req-1", side: "front" }, "user-1", {
      db: fake.port(),
      storage: adapter,
      setResponseHeader: () => {
        throw new Error("No StartEvent found in AsyncLocalStorage (synthetic)");
      },
    }).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(err instanceof StudentImageHeaderError);
    assert.equal((err as { code: string }).code, "HEADER_UNAVAILABLE");
    assert.equal((err as { status: number }).status, 500);
    assert.equal(fake.queries.length, 0);
    assert.equal(fake.audits.length, 0);
    assert.equal(calls.length, 0);
  });

  it("throwing header setter fails closed even for invalid input (header runs first)", async () => {
    const fake = new FakeDb();
    const { adapter } = fakeStorage();
    await assert.rejects(
      getMyIdImageImpl({ id: "   ", side: "front" }, "user-1", {
        db: fake.port(),
        storage: adapter,
        setResponseHeader: () => {
          throw new Error("setter unavailable (synthetic)");
        },
      }),
      (err: unknown) => {
        assert.ok(err instanceof StudentImageHeaderError);
        assert.equal((err as { code: string }).code, "HEADER_UNAVAILABLE");
        return true;
      },
    );
    assert.equal(fake.queries.length, 0);
  });
});

// ── Source-level pins for the wrapper (not importable under plain node) ─────

const functionsSrc = readFileSync(
  new URL("./student-images.functions.ts", import.meta.url),
  "utf8",
);
const serverSrc = readFileSync(
  new URL("./student-images.server.ts", import.meta.url),
  "utf8",
);

describe("student-images.functions.ts — source pins (wrapper not importable under plain node: @/ alias)", () => {
  it("is behind authMiddleware (CSRF + session) and rate-limits with STATUS_TOKEN_IP_LIMIT (60/hr)", () => {
    assert.match(functionsSrc, /\.middleware\(\[authMiddleware\]\)/);
    assert.match(functionsSrc, /STATUS_TOKEN_IP_LIMIT/);
    assert.match(functionsSrc, /`student-image:ip:\$\{ip\}`/);
    // A RateLimitError is mapped to the failure union by toFailure
    // (which copies the error's own code + status onto it).
    assert.match(functionsSrc, /if \(err instanceof rateLimit\.RateLimitError\) return toFailure\(err\)/);
    const rateLimitSrc = readFileSync(
      new URL("../rate-limit.server.ts", import.meta.url),
      "utf8",
    );
    assert.match(rateLimitSrc, /readonly code = "RATE_LIMITED"/);
    assert.match(rateLimitSrc, /readonly status = 429/);
    assert.match(rateLimitSrc, /STATUS_TOKEN_IP_LIMIT: RateLimitOptions = \{\s*limit: 60,/);
  });

  it("input type has ONLY id + side — no storage-key parameter, no user id", () => {
    const typeBlock = functionsSrc.match(
      /export type GetMyIdImageInput = \{[^}]*\}/,
    )?.[0];
    assert.ok(typeBlock, "GetMyIdImageInput type not found");
    assert.match(typeBlock, /\bid:\s*string/);
    assert.match(typeBlock, /side:\s*"front" \| "back"/);
    // Scoped to the type block: the file's comments legitimately mention
    // storage keys (to say they are NOT accepted) — the TYPE must not.
    assert.doesNotMatch(typeBlock, /storage/i);
    assert.doesNotMatch(typeBlock, /userId/i);
    // The normalizer returns only { id, side } — extra fields are dropped.
    assert.match(functionsSrc, /return \{ id, side \}/);
  });

  it("validator rejects any side other than front/back", () => {
    assert.match(functionsSrc, /input\.side === "front" \|\| input\.side === "back"/);
  });

  it("handler dynamically imports the server impl (client bundle never includes it)", () => {
    assert.match(functionsSrc, /await import\("\.\/student-images\.server"\)/);
  });
});

describe("student-images.server.ts — source pins", () => {
  it("ownership is enforced in SQL by the session user id (both vr.user_id and d.user_id); audit action + fail-closed no-store header present", () => {
    assert.match(serverSrc, /vr\.user_id = \$3/);
    assert.match(serverSrc, /d\.user_id = \$4/);
    assert.match(serverSrc, /ID_IMAGE_VIEWED_BY_OWNER/);
    assert.match(serverSrc, /Cache-Control", "no-store, private/);
    // Fail closed: a header failure throws StudentImageHeaderError and
    // the header is never best-effort / swallowed.
    assert.match(serverSrc, /StudentImageHeaderError/);
    assert.match(serverSrc, /the header is never best-effort/);
    assert.match(serverSrc, /getSignedUrl\(storageKey/);
    // Signed URL only — the result interface carries no bytes/base64
    // field (the file's comments legitimately mention base64 to say it
    // is never returned — scope the check to the interface).
    const iface = serverSrc.match(
      /export interface StudentIdImageResult \{[^}]*\}/,
    )?.[0];
    assert.ok(iface, "StudentIdImageResult interface not found");
    for (const field of ["fileId", "contentType", "signedUrl", "expiresInSeconds", "unavailableReason"]) {
      assert.match(iface, new RegExp(`\\b${field}\\b`));
    }
    assert.doesNotMatch(iface, /base64|bytes/);
  });

  it("admin path still gates on requireAdmin first (no admin test duplicated here)", () => {
    const reviewSrc = readFileSync(
      new URL("../admin/review.server.ts", import.meta.url),
      "utf8",
    );
    const impl = reviewSrc.slice(reviewSrc.indexOf("export async function getIdImageImpl"));
    assert.ok(impl.indexOf("requireAdmin(userId)") !== -1);
    assert.ok(
      impl.indexOf("requireAdmin(userId)") < impl.indexOf("from id_documents"),
      "requireAdmin must run before the document lookup",
    );
  });
});

// ── Config pins (Task 1) ────────────────────────────────────────────────────

describe("config — Supabase vars, no secrets, wrangler has no r2_buckets", () => {
  it(".env.example has the Supabase section with empty placeholders and the never-commit notes", () => {
    const envExample = readFileSync(new URL("../../../.env.example", import.meta.url), "utf8");
    for (const name of ["SUPABASE_URL=", "SUPABASE_STORAGE_BUCKET=", "SUPABASE_SECRET_KEY="]) {
      assert.ok(envExample.includes(name), `missing ${name}`);
    }
    // Empty placeholders: no value on the Supabase lines.
    for (const line of envExample.split("\n")) {
      if (/^SUPABASE_(URL|STORAGE_BUCKET|SECRET_KEY)=/.test(line)) {
        assert.equal(line.split("=")[1]?.trim(), "", `${line} must be an empty placeholder`);
      }
    }
    assert.match(envExample, /Driver: supabase \(production\)/);
    // The secret key is set in the Render dashboard (never in this
    // file) — the old "wrangler secret put" wording belonged to the
    // Workers deployment and was replaced 2026-11-29 (Option 3).
    assert.match(envExample, /on Render:/);
    assert.match(envExample, /NEVER put a value here/);
    // No VITE_* Supabase variable, no anon/publishable key assignment.
    assert.doesNotMatch(envExample, /^VITE_.*SUPABASE/m);
    assert.doesNotMatch(envExample, /^SUPABASE_ANON_KEY=/m);
    assert.doesNotMatch(envExample, /^SUPABASE_PUBLISHABLE_KEY=/m);
    // The R2 section is kept (adapter retained), marked no-longer-required.
    assert.match(envExample, /R2_ACCOUNT_ID=/);
    assert.match(envExample, /NO LONGER the production plan/);
  });

  it("wrangler.jsonc: proxy only — no r2_buckets / REPLACE-ME, no app secrets, still valid JSONC", () => {
    const raw = readFileSync(new URL("../../../wrangler.jsonc", import.meta.url), "utf8");
    // The removal is documented in a comment, so assert on the parsed
    // JSON (not the raw text): no r2_buckets key, no placeholder value,
    // no ID_IMAGES binding — while the raw text must not contain the
    // actual `"r2_buckets":` block.
    assert.doesNotMatch(raw, /"r2_buckets"\s*:/);
    // Option 3 (2026-11-29): wrangler deploys the reverse proxy only.
    // The app's vars (incl. all Supabase vars) live in Render env vars
    // (render.yaml), NOT here — the proxy never reads them.
    assert.match(raw, /"main": "\.\/proxy\/worker\.ts"/);
    assert.match(raw, /"RENDER_ORIGIN": "https:\/\/uniconnect-ur0m\.onrender\.com"/);
    assert.doesNotMatch(raw, /"SUPABASE_URL"/);
    assert.doesNotMatch(raw, /"SUPABASE_SECRET_KEY"\s*:/);
    assert.doesNotMatch(raw, /"DATABASE_URL"/);
    assert.doesNotMatch(raw, /"NODE_ENV": "production"/);
    assert.match(raw, /nodejs_compat_populate_process_env/);
    // Strip //-comments, then it must parse as JSON.
    const withoutComments = raw
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    const parsed = JSON.parse(withoutComments) as {
      vars: Record<string, string>;
    };
    assert.equal(parsed.vars.RENDER_ORIGIN, "https://uniconnect-ur0m.onrender.com");
    assert.ok(!("SUPABASE_SECRET_KEY" in parsed.vars), "no secret in [vars]");
    assert.ok(!("r2_buckets" in parsed), "r2_buckets block must be gone");
    assert.ok(!JSON.stringify(parsed).includes("REPLACE-ME"));
    assert.ok(!JSON.stringify(parsed).includes("ID_IMAGES"));
  });

  it("render.yaml: Supabase plain vars present, public origin is workers.dev", () => {
    const raw = readFileSync(new URL("../../../render.yaml", import.meta.url), "utf8");
    assert.match(raw, /SUPABASE_URL/);
    assert.match(raw, /https:\/\/bvpejiepcxbmapgjyoyu\.supabase\.co/);
    assert.match(raw, /SUPABASE_STORAGE_BUCKET/);
    assert.match(raw, /student-id-images/);
    assert.match(raw, /STORAGE_DRIVER/);
    assert.match(raw, /BETTER_AUTH_URL/);
    assert.match(raw, /https:\/\/uniconnect\.tahmidanwarmubin\.workers\.dev/);
    // Secrets are sync:false (dashboard-set), never literal values.
    assert.doesNotMatch(raw, /SUPABASE_SECRET_KEY\s*\n\s*value:/);
    assert.doesNotMatch(raw, /DATABASE_URL\s*\n\s*value:/);
    assert.doesNotMatch(raw, /BETTER_AUTH_SECRET\s*\n\s*value:/);
    // Key status (2026-11-29 ~11:59): the owner-supplied key is
    // full-access (GET env-vars returns 200); write scope is indicated
    // but NOT proven — the file must say so and must NOT claim the old
    // read-only status or proven write access.
    assert.doesNotMatch(raw, /READ-ONLY/);
    assert.doesNotMatch(raw, /read-only key/i);
    assert.match(raw, /full-access/);
    assert.match(raw, /NOT yet\s*\n# proven/);
    // The live service still holds 16 old abandoned-setup vars: the
    // file must say to REMOVE them before setting the new set, and
    // DATABASE_URL must be set BEFORE the first build (migrations run
    // in `npm run build`).
    assert.match(raw, /REMOVE those 16 old vars/);
    assert.match(raw, /DATABASE_URL BEFORE the first build/);
  });
});

// ── Health: supabase storage branch ─────────────────────────────────────────

function fullEnv(overrides: EnvLike = {}): EnvLike {
  return {
    NODE_ENV: "production",
    DATABASE_URL: "postgres://synthetic-user:synthetic-pass@synthetic-host/db",
    STORAGE_DRIVER: "supabase",
    SUPABASE_URL: "https://bvpejiepcxbmapgjyoyu.supabase.co",
    SUPABASE_SECRET_KEY: "sb_secret_test-synthetic-key-do-not-use",
    SUPABASE_STORAGE_BUCKET: "student-id-images",
    EMAIL_PROVIDER: "resend",
    RESEND_API_KEY: "re_synthetic-resend-key",
    EMAIL_FROM: "UniConnect <noreply@synthetic.example>",
    GEMINI_API_KEY: "synthetic-gemini-key",
    VITE_AUTH_ENABLED: "true",
    BETTER_AUTH_SECRET: "synthetic-better-auth-secret-value",
    BETTER_AUTH_URL: "https://synthetic.example",
    ...overrides,
  };
}

describe("checkHealth — supabase storage branch", () => {
  it("supabase fully configured -> storage 'configured' (presence only), overall ok with a live DB probe", async () => {
    const report = await checkHealth({
      env: fullEnv(),
      dbSource: "postgres",
      pingDb: () => Promise.resolve(),
    });
    assert.equal(report.checks.storage.state, "configured");
    assert.equal(report.checks.storage.configured, true);
    assert.equal(report.checks.storage.verified, false);
    assert.equal(report.status, "ok");
    // The secret value never appears in the report.
    assert.ok(!JSON.stringify(report).includes("sb_secret_test-synthetic-key-do-not-use"));
  });

  it("supabase missing the secret key -> storage not_configured, overall degraded", async () => {
    const { SUPABASE_SECRET_KEY: _dropped, ...env } = fullEnv();
    const report = await checkHealth({
      env,
      dbSource: "postgres",
      pingDb: () => Promise.resolve(),
    });
    assert.equal(report.checks.storage.state, "not_configured");
    assert.equal(report.status, "degraded");
  });

  it("supabase missing the bucket -> storage not_configured", async () => {
    const { SUPABASE_STORAGE_BUCKET: _dropped, ...env } = fullEnv();
    const report = await checkHealth({
      env,
      dbSource: "postgres",
      pingDb: () => Promise.resolve(),
    });
    assert.equal(report.checks.storage.state, "not_configured");
  });
});

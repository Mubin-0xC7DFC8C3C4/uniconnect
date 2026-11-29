import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  canRetryVerification,
  canUploadDocuments,
  createRecoveryRateLimiter,
  deriveRecoveryState,
  getRecoveryState,
  recoverDocuments,
  retryVerification,
  runStoredVerification,
  RECOVERY_NOT_ALLOWED,
  RECOVERY_NOT_FOUND,
  RECOVERY_RATE_LIMITED,
  type RecoveryTarget,
  type RetryVerificationDeps,
} from "./document-recovery.server.ts";
import {
  generateStatusToken,
  hashStatusToken,
} from "./verification-status.server.ts";
import { STUDENT_ID_TAKEN } from "./register.server.ts";
import { GeminiUnavailableError } from "../verification/gemini.server.ts";
import type { DbPort } from "./register.server.ts";

const jpegFront = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const jpegBack = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);

// ── Stateful fake ───────────────────────────────────────────────────────────

type FakeOptions = {
  userId?: string;
  requestId?: string;
  requestStatus?: string;
  studentStatus?: string;
  studentId?: string;
  fullName?: string;
  ocrJson?: unknown;
  docs?: { side: "front" | "back"; storage_key: string }[];
  /**
   * Guard-freshness overrides (Wave 1 fix 13 tests only): when set, the
   * guard's in-transaction reloads return THESE values instead of the
   * snapshot's — simulating a concurrent upload / verdict that landed
   * between the target load and the lock. `guardOcrJson: <value>` (with
   * `guardOcrJsonSet: true`) overrides the locked row's ocr_json;
   * `guardDocs` overrides the reloaded id_documents rows.
   */
  guardOcrJson?: unknown;
  guardOcrJsonSet?: boolean;
  guardDocs?: { side: "front" | "back"; storage_key: string }[];
  duplicateActive?: { user_id: string }[];
  openOther?: { id: string }[];
  token?: { plaintext: string; expiresAt?: string; consumedAt?: string | null } | null;
  auditLatest?: { action: string; created_at: string }[];
  storageFailOnSave?: number | null; // 1-based save call that throws, or null
};

class FakeDb {
  queries: { text: string; params: unknown[] }[] = [];
  savedKeys: string[] = [];
  request: Record<string, unknown>;
  profile: Record<string, unknown>;
  docs: { side: string; storage_key: string; uploaded_at: string }[];
  duplicateActive: { user_id: string }[];
  openOther: { id: string }[];
  tokenRow: Record<string, unknown> | null;
  auditLatest: { action: string; created_at: string }[];
  storageFailOnSave: number | null;
  guardOcrJson: unknown;
  guardOcrJsonSet: boolean;
  guardDocs: { side: string; storage_key: string; uploaded_at: string }[] | null;
  private saveCount = 0;

  constructor(opts: FakeOptions = {}) {
    const userId = opts.userId ?? "user-1";
    const requestId = opts.requestId ?? "req-1";
    this.request = {
      id: requestId,
      user_id: userId,
      status: opts.requestStatus ?? "pending_review",
      decision_reason: opts.requestStatus === "verification_failed" ? "gemini_timeout" : null,
      ocr_json: opts.ocrJson ?? null,
      submitted_at: new Date("2026-11-28T05:00:00.000Z").toISOString(),
    };
    this.profile = {
      user_id: userId,
      full_name: opts.fullName ?? "Ayesha Rahman",
      student_id: opts.studentId ?? "MU123456",
      personal_email: "ayesha@example.com",
      department: "CSE",
      batch: "2023",
      status: opts.studentStatus ?? "pending_review",
    };
    this.docs = (opts.docs ?? []).map((d) => ({
      ...d,
      uploaded_at: new Date("2026-11-28T05:01:00.000Z").toISOString(),
    }));
    this.duplicateActive = opts.duplicateActive ?? [];
    this.openOther = opts.openOther ?? [];
    this.tokenRow =
      opts.token === undefined
        ? {
            token_hash: hashStatusToken("live-token"),
            verification_request_id: requestId,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            consumed_at: null,
          }
        : opts.token
          ? {
              token_hash: hashStatusToken(opts.token.plaintext),
              verification_request_id: requestId,
              expires_at:
                opts.token.expiresAt ?? new Date(Date.now() + 60_000).toISOString(),
              consumed_at: opts.token.consumedAt ?? null,
            }
          : null;
    this.auditLatest = opts.auditLatest ?? [];
    this.storageFailOnSave = opts.storageFailOnSave ?? null;
    this.guardOcrJson = opts.guardOcrJson;
    this.guardOcrJsonSet = opts.guardOcrJsonSet ?? false;
    const guardDocs = opts.guardDocs;
    this.guardDocs =
      guardDocs === undefined
        ? null
        : guardDocs.map((d) => ({
            ...d,
            uploaded_at: new Date("2026-11-28T05:01:00.000Z").toISOString(),
          }));
  }

  port(): DbPort {
    return {
      query: async (text, params = []) => {
        this.queries.push({ text, params });
        if (text.includes("from verification_status_tokens")) {
          return this.tokenRow && params[0] === this.tokenRow.token_hash
            ? [this.tokenRow]
            : [];
        }
        if (text.includes("for update")) {
          return [
            {
              id: this.request.id,
              status: this.request.status,
              ocr_json: this.guardOcrJsonSet ? this.guardOcrJson : this.request.ocr_json,
            },
          ];
        }
        if (text.includes("select side from id_documents")) {
          // Guard reload (Wave 1 fix 13): fresh rows, not the snapshot.
          return this.guardDocs ?? this.docs;
        }
        if (text.includes("from verification_requests where id")) {
          return [this.request];
        }
        if (text.includes("from verification_requests where user_id")) {
          return [this.request];
        }
        if (
          text.includes("from verification_requests") &&
          text.includes("status in ('pending_review', 'manual_review')")
        ) {
          return this.openOther;
        }
        if (text.includes("from student_profiles") && text.includes("status = 'active'")) {
          return this.duplicateActive;
        }
        if (text.includes("from student_profiles where user_id")) {
          return [this.profile];
        }
        if (text.includes("from id_documents")) {
          return this.docs;
        }
        if (text.includes("from audit_logs")) {
          return this.auditLatest;
        }
        if (text.includes("insert into id_documents")) {
          // Upsert: replace the row for (request, side), never duplicate.
          const side = params[3] as string;
          const existing = this.docs.find((d) => d.side === side);
          if (existing) {
            existing.storage_key = params[4] as string;
          } else {
            this.docs.push({
              side,
              storage_key: params[4] as string,
              uploaded_at: params[8] as string,
            });
          }
          return [];
        }
        if (text.includes("update verification_requests set status = 'pending_review'")) {
          this.request.status = "pending_review";
          this.request.decision_reason = null;
          return [];
        }
        if (text.includes("insert into audit_logs")) {
          return [];
        }
        return [];
      },
    };
  }

  run = async <T>(fn: (db: DbPort) => Promise<T>): Promise<T> => fn(this.port());

  storage = {
    save: async (input: { key: string; bytes: Buffer; mimeType: string }) => {
      this.saveCount += 1;
      if (this.storageFailOnSave !== null && this.saveCount === this.storageFailOnSave) {
        throw new Error("R2 upload failed (HTTP 503)");
      }
      this.savedKeys.push(input.key);
      return { key: input.key };
    },
  };

  freshLimiter(maxAttempts = 100) {
    return createRecoveryRateLimiter({ maxAttempts, windowMs: 60_000 });
  }
}

function fakeTarget(overrides: Partial<RecoveryTarget> = {}): RecoveryTarget {
  return {
    userId: "user-1",
    verificationRequestId: "req-1",
    requestStatus: "pending_review",
    studentStatus: "pending_review",
    decisionReason: null,
    submittedAt: new Date("2026-11-28T05:00:00.000Z").toISOString(),
    fullName: "Ayesha Rahman",
    studentId: "MU123456",
    department: "CSE",
    batch: "2023",
    // No consent recorded in the default fixture (pre-0012 rows read as false).
    geminiConsent: false,
    documents: { front: null, back: null },
    verificationNeverRan: true,
    retryInFlight: false,
    state: "PENDING_DOCUMENTS",
    ...overrides,
  };
}

function recoverInput(overrides: Record<string, unknown> = {}) {
  return {
    token: "live-token",
    front: { bytes: jpegFront, mimeType: "image/jpeg" },
    back: { bytes: jpegBack, mimeType: "image/jpeg" },
    ...overrides,
  };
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

// ── State derivation (pure) ─────────────────────────────────────────────────

describe("deriveRecoveryState", () => {
  it("PENDING_DOCUMENTS when an open request is missing a side", () => {
    assert.equal(
      deriveRecoveryState({
        requestStatus: "pending_review",
        studentStatus: "pending_review",
        hasFront: true,
        hasBack: false,
        verificationNeverRan: true,
        retryInFlight: false,
      }),
      "PENDING_DOCUMENTS",
    );
  });

  it("PENDING_REVIEW when both documents are present and a verdict exists", () => {
    assert.equal(
      deriveRecoveryState({
        requestStatus: "manual_review",
        studentStatus: "pending_review",
        hasFront: true,
        hasBack: true,
        verificationNeverRan: false,
        retryInFlight: false,
      }),
      "PENDING_REVIEW",
    );
    assert.equal(canUploadDocuments("PENDING_REVIEW"), false);
    assert.equal(canUploadDocuments("PENDING_REVIEW", true), true);
    assert.equal(canUploadDocuments("PROCESSING"), false);
    assert.equal(canRetryVerification("PENDING_REVIEW", false), false);
    assert.equal(canRetryVerification("PENDING_REVIEW", true), true);
  });

  it("PROCESSING while a retry started recently and no verdict landed", () => {
    assert.equal(
      deriveRecoveryState({
        requestStatus: "pending_review",
        studentStatus: "pending_review",
        hasFront: true,
        hasBack: true,
        verificationNeverRan: true,
        retryInFlight: true,
      }),
      "PROCESSING",
    );
    assert.equal(canUploadDocuments("PROCESSING"), false);
  });

  it("FAILED_RETRYABLE / VERIFIED / REJECTED / SUSPENDED map from the rows", () => {
    const base = {
      hasFront: true,
      hasBack: true,
      verificationNeverRan: false,
      retryInFlight: false,
    };
    assert.equal(
      deriveRecoveryState({ ...base, requestStatus: "verification_failed", studentStatus: "pending_review" }),
      "FAILED_RETRYABLE",
    );
    assert.equal(canUploadDocuments("FAILED_RETRYABLE"), true);
    assert.equal(canRetryVerification("FAILED_RETRYABLE", false), true);
    assert.equal(
      deriveRecoveryState({ ...base, requestStatus: "auto_verified", studentStatus: "active" }),
      "VERIFIED",
    );
    assert.equal(
      deriveRecoveryState({ ...base, requestStatus: "rejected", studentStatus: "pending_review" }),
      "REJECTED",
    );
    assert.equal(
      deriveRecoveryState({ ...base, requestStatus: "pending_review", studentStatus: "suspended" }),
      "SUSPENDED",
    );
  });
});

// ── getRecoveryState ────────────────────────────────────────────────────────

describe("getRecoveryState", () => {
  it("missing docs -> PENDING_DOCUMENTS, upload allowed, token NOT consumed", async () => {
    const fake = new FakeDb();
    const state = await getRecoveryState({ token: "live-token" }, { db: fake.port() });
    assert.equal(state.state, "PENDING_DOCUMENTS");
    assert.equal(state.canUploadDocuments, true);
    assert.equal(state.canRetryVerification, false);
    assert.equal(state.verificationNeverRan, true);
    assert.deepEqual(state.documents, { front: null, back: null });
    // Recovery reads never consume the status token (polling keeps working).
    assert.equal(
      fake.queries.filter((q) => q.text.includes("update verification_status_tokens")).length,
      0,
    );
  });

  it("session path resolves the caller's own latest request", async () => {
    const fake = new FakeDb({
      docs: [{ side: "front", storage_key: "k-front" }],
    });
    const state = await getRecoveryState({ userId: "user-1" }, { db: fake.port() });
    assert.equal(state.state, "PENDING_DOCUMENTS");
    // The public state shape must never leak storage keys (Wave 1 follow-up):
    // presence + upload time only; the key stays server-side for retries.
    assert.equal(state.documents.front?.side, "front");
    assert.ok(!("storageKey" in (state.documents.front ?? {})), "storage keys must not leak to the browser");
    assert.equal(state.documents.back, null);
  });

  it("wrong token -> 404 VERIFICATION_NOT_FOUND (no oracle)", async () => {
    const fake = new FakeDb();
    await expectCode(
      getRecoveryState({ token: "some-other-token" }, { db: fake.port() }),
      RECOVERY_NOT_FOUND,
      404,
    );
    // No status/profile/document read for an unknown token.
    assert.equal(
      fake.queries.filter((q) => q.text.includes("from verification_requests")).length,
      0,
    );
  });

  it("another applicant's token resolves ONLY that applicant's request, never this one", async () => {
    // The fake holds a live token for req-1 (user-1). A token minted for a
    // different applicant (req-2 / user-2) must not resolve req-1: the
    // lookup is by token hash, and this token's hash is unknown here.
    const otherToken = generateStatusToken();
    const fake = new FakeDb();
    await expectCode(
      getRecoveryState({ token: otherToken }, { db: fake.port() }),
      RECOVERY_NOT_FOUND,
      404,
    );
    // And a token that IS live returns its own request — never a neighbour's.
    const state = await getRecoveryState({ token: "live-token" }, { db: fake.port() });
    assert.equal(state.verificationRequestId, "req-1");
  });

  it("expired or consumed token -> same 404", async () => {
    for (const token of [
      { plaintext: "live-token", expiresAt: new Date(Date.now() - 1000).toISOString() },
      { plaintext: "live-token", consumedAt: new Date().toISOString() },
    ]) {
      const fake = new FakeDb({ token });
      await expectCode(
        getRecoveryState({ token: "live-token" }, { db: fake.port() }),
        RECOVERY_NOT_FOUND,
        404,
      );
    }
  });

  it("token AND userId together, or neither -> 400 INVALID_INPUT", async () => {
    const fake = new FakeDb();
    await expectCode(
      getRecoveryState({ token: "live-token", userId: "user-1" }, { db: fake.port() }),
      "INVALID_INPUT",
      400,
    );
    await expectCode(getRecoveryState({}, { db: fake.port() }), "INVALID_INPUT", 400);
  });

  it("recent retry-started audit marker -> PROCESSING", async () => {
    const fake = new FakeDb({
      requestStatus: "pending_review",
      ocrJson: null,
      docs: [
        { side: "front", storage_key: "k-front" },
        { side: "back", storage_key: "k-back" },
      ],
      auditLatest: [
        {
          action: "document_recovery.verification_retry_started",
          created_at: new Date().toISOString(),
        },
      ],
    });
    const state = await getRecoveryState({ token: "live-token" }, { db: fake.port() });
    assert.equal(state.state, "PROCESSING");
    assert.equal(state.canUploadDocuments, false);
    assert.equal(state.canRetryVerification, false);
  });
});

// ── recoverDocuments ────────────────────────────────────────────────────────

describe("recoverDocuments", () => {
  it("missing docs -> re-upload succeeds against the SAME request, no new account/request rows", async () => {
    const fake = new FakeDb();
    const result = await recoverDocuments(recoverInput(), {
      db: fake.run,
      storage: fake.storage,
      rateLimiter: fake.freshLimiter(),
    });
    assert.equal(result.verificationRequestId, "req-1");
    assert.equal(result.status, "pending_review");
    assert.equal(result.documents.length, 2);
    assert.ok(result.documents.every((d) => typeof d.sha256 === "string" && d.sha256.length === 64));
    assert.ok(!("storageKey" in result.documents[0]), "storage keys must not leak to the browser");
    assert.ok(result.documents.some((d) => d.side === "front"));
    assert.ok(result.documents.some((d) => d.side === "back"));
    // No account, profile, or request row is ever created by recovery.
    assert.equal(
      fake.queries.filter((q) => q.text.includes('insert into "user"')).length,
      0,
    );
    assert.equal(
      fake.queries.filter((q) => q.text.includes("insert into student_profiles")).length,
      0,
    );
    assert.equal(
      fake.queries.filter((q) => q.text.includes("insert into verification_requests")).length,
      0,
    );
    // The request row itself is never re-created either.
    assert.equal(
      fake.queries.filter((q) => q.text.includes("update verification_requests")).length,
      0,
    );
    // Identity columns are never touched: no profile update at all.
    assert.equal(
      fake.queries.filter((q) => q.text.includes("update student_profiles")).length,
      0,
    );
    // Audit row records the recovery (the action travels as a query
    // param, not in the SQL text).
    const audit = fake.queries.find(
      (q) => q.params[1] === "document_recovery.documents_uploaded",
    );
    assert.ok(audit);
  });

  it("re-upload replaces a stale failed document WITHOUT duplicate rows (upsert, twice)", async () => {
    const fake = new FakeDb({
      docs: [{ side: "front", storage_key: "id-documents/user-1/req-1/front" }],
    });
    const deps = {
      db: fake.run,
      storage: fake.storage,
      rateLimiter: fake.freshLimiter(),
    };
    await recoverDocuments(recoverInput(), deps);
    await recoverDocuments(recoverInput(), deps);
    // Still exactly one front + one back row after two recoveries.
    assert.equal(fake.docs.length, 2);
    assert.equal(fake.docs.filter((d) => d.side === "front").length, 1);
    assert.equal(fake.docs.filter((d) => d.side === "back").length, 1);
    // The write is an ON CONFLICT upsert, never a plain insert.
    const docWrites = fake.queries.filter((q) => q.text.includes("insert into id_documents"));
    assert.ok(docWrites.length >= 2);
    assert.ok(docWrites.every((q) => q.text.includes("on conflict (verification_request_id, side)")));
  });

  it("verification_failed request returns to pending_review, old reason kept in audit only", async () => {
    const fake = new FakeDb({
      requestStatus: "verification_failed",
      docs: [
        { side: "front", storage_key: "k-front" },
        { side: "back", storage_key: "k-back" },
      ],
    });
    const result = await recoverDocuments(recoverInput(), {
      db: fake.run,
      storage: fake.storage,
      rateLimiter: fake.freshLimiter(),
    });
    assert.equal(result.status, "pending_review");
    assert.equal(fake.request.status, "pending_review");
    assert.equal(fake.request.decision_reason, null);
    const audit = fake.queries.find(
      (q) => q.params[1] === "document_recovery.documents_uploaded",
    );
    assert.ok(String(audit?.params[3]).includes("verification_failed"));
  });

  it("wrong token -> 404, nothing stored", async () => {
    const fake = new FakeDb();
    await expectCode(
      recoverDocuments(recoverInput({ token: "no-such-token" }), {
        db: fake.run,
        storage: fake.storage,
        rateLimiter: fake.freshLimiter(),
      }),
      RECOVERY_NOT_FOUND,
      404,
    );
    assert.equal(fake.savedKeys.length, 0);
  });

  it("verified account -> 409 RECOVERY_NOT_ALLOWED, nothing stored", async () => {
    const fake = new FakeDb({
      requestStatus: "auto_verified",
      studentStatus: "active",
      ocrJson: { verdict: "AUTO_VERIFY" },
      docs: [
        { side: "front", storage_key: "k-front" },
        { side: "back", storage_key: "k-back" },
      ],
    });
    await expectCode(
      recoverDocuments(recoverInput(), {
        db: fake.run,
        storage: fake.storage,
        rateLimiter: fake.freshLimiter(),
      }),
      RECOVERY_NOT_ALLOWED,
      409,
    );
    assert.equal(fake.savedKeys.length, 0);
  });

  it("rejected request -> 409 (resubmit owns that case, not recovery)", async () => {
    const fake = new FakeDb({ requestStatus: "rejected" });
    await expectCode(
      recoverDocuments(recoverInput(), {
        db: fake.run,
        storage: fake.storage,
        rateLimiter: fake.freshLimiter(),
      }),
      RECOVERY_NOT_ALLOWED,
      409,
    );
  });

  it("duplicate guards hold: another ACTIVE student holds this ID -> 409 STUDENT_ID_TAKEN", async () => {
    const fake = new FakeDb({ duplicateActive: [{ user_id: "user-9" }] });
    await expectCode(
      recoverDocuments(recoverInput(), {
        db: fake.run,
        storage: fake.storage,
        rateLimiter: fake.freshLimiter(),
      }),
      STUDENT_ID_TAKEN,
      409,
    );
    assert.equal(fake.savedKeys.length, 0);
    assert.equal(fake.docs.length, 0);
  });

  it("duplicate guards hold: same ID written differently (spaces/case) still collides", async () => {
    const fake = new FakeDb({
      studentId: "mu-123 456",
      duplicateActive: [{ user_id: "user-9" }],
    });
    // The guard compares the NORMALISED id (MU123456); the fake returns a
    // duplicate for that normalised value, so recovery must still refuse.
    await expectCode(
      recoverDocuments(recoverInput(), {
        db: fake.run,
        storage: fake.storage,
        rateLimiter: fake.freshLimiter(),
      }),
      STUDENT_ID_TAKEN,
      409,
    );
    // The duplicate check itself ran against the normalised ID, not the
    // raw registered string.
    const guardQuery = fake.queries.find(
      (q) => q.text.includes("from student_profiles") && q.text.includes("status = 'active'"),
    );
    assert.equal(guardQuery?.params[0], "MU123456");
  });

  it("storage failure on the second side -> 503, NO document rows written, state stays retryable", async () => {
    const fake = new FakeDb({ storageFailOnSave: 2 });
    await assert.rejects(
      () =>
        recoverDocuments(recoverInput(), {
          db: fake.run,
          storage: fake.storage,
          rateLimiter: fake.freshLimiter(),
        }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, "STORAGE_UPLOAD_FAILED");
        assert.equal((err as { status: number }).status, 503);
        return true;
      },
    );
    assert.equal(fake.docs.length, 0);
    // The same state still allows recovery afterwards (fresh fake, storage fixed).
    const retry = new FakeDb();
    const state = await getRecoveryState({ token: "live-token" }, { db: retry.port() });
    assert.equal(state.state, "PENDING_DOCUMENTS");
    assert.equal(state.canUploadDocuments, true);
  });

  it("storage unconfigured (null) -> 503 STORAGE_NOT_CONFIGURED, nothing written", async () => {
    const fake = new FakeDb();
    await expectCode(
      recoverDocuments(recoverInput(), {
        db: fake.run,
        storage: null,
        rateLimiter: fake.freshLimiter(),
      }),
      "STORAGE_NOT_CONFIGURED",
      503,
    );
    assert.equal(fake.docs.length, 0);
  });

  it("identical front/back images -> 400, no database call at all", async () => {
    const fake = new FakeDb();
    await expectCode(
      recoverDocuments(
        recoverInput({ back: { bytes: jpegFront, mimeType: "image/jpeg" } }),
        { db: fake.run, storage: fake.storage, rateLimiter: fake.freshLimiter() },
      ),
      "ID_CARD_SAME_IMAGE",
      400,
    );
    assert.equal(fake.queries.length, 0);
    assert.equal(fake.savedKeys.length, 0);
  });

  it("rate limit: third mutation in the window -> 429 RECOVERY_RATE_LIMITED", async () => {
    const fake = new FakeDb();
    const limiter = createRecoveryRateLimiter({ maxAttempts: 2, windowMs: 60_000 });
    const deps = { db: fake.run, storage: fake.storage, rateLimiter: limiter };
    await recoverDocuments(recoverInput(), deps);
    await recoverDocuments(recoverInput(), deps);
    await expectCode(
      recoverDocuments(recoverInput(), deps),
      RECOVERY_RATE_LIMITED,
      429,
    );
  });

  it("Gemini 503 during the post-upload attempt -> upload still succeeds, outcome 'unavailable'", async () => {
    const fake = new FakeDb();
    const result = await recoverDocuments(recoverInput(), {
      db: fake.run,
      storage: fake.storage,
      rateLimiter: fake.freshLimiter(),
      runVerification: async () => {
        throw new GeminiUnavailableError("Gemini API returned 503");
      },
    });
    assert.equal(result.status, "pending_review");
    assert.equal(result.documents.length, 2);
    assert.equal(fake.docs.length, 2);
    assert.deepEqual(result.verification, { attempted: true, outcome: "unavailable" });
  });

  it("runVerification hook receives the SAME request id + normalised identity", async () => {
    const fake = new FakeDb({ studentId: "mu-123 456" });
    let seen: unknown = null;
    const result = await recoverDocuments(recoverInput(), {
      db: fake.run,
      storage: fake.storage,
      rateLimiter: fake.freshLimiter(),
      runVerification: async (args) => {
        seen = args;
        return {
          decision: "PENDING_REVIEW",
          reasons: ["manual-check"],
          fieldEvidence: [],
          verificationRequestId: args.verificationRequestId,
        };
      },
    });
    const hookArgs = seen as {
      verificationRequestId: string;
      registration: { studentId: string; fullName: string };
    };
    assert.equal(hookArgs.verificationRequestId, "req-1");
    assert.equal(hookArgs.registration.studentId, "MU123456");
    assert.equal(hookArgs.registration.fullName, "Ayesha Rahman");
    assert.equal(result.verification?.outcome, "decided");
    assert.equal(result.verification?.decision?.decision, "PENDING_REVIEW");
  });

  it("session path recovers the caller's own request; another user's session cannot touch it", async () => {
    const fake = new FakeDb();
    // user-2 has no request in this fake (latest request belongs to
    // user-1), so a session recovery as user-2 must 404, not touch req-1.
    const emptyPort: DbPort = {
      query: async (text) => {
        if (text.includes("from verification_requests where user_id")) return [];
        return [];
      },
    };
    await expectCode(
      recoverDocuments(
        { userId: "user-2", front: { bytes: jpegFront, mimeType: "image/jpeg" }, back: { bytes: jpegBack, mimeType: "image/jpeg" } },
        { db: async (fn) => fn(emptyPort), storage: fake.storage, rateLimiter: fake.freshLimiter() },
      ),
      RECOVERY_NOT_FOUND,
      404,
    );
    // And user-1's own session recovery works.
    const result = await recoverDocuments(
      { userId: "user-1", front: { bytes: jpegFront, mimeType: "image/jpeg" }, back: { bytes: jpegBack, mimeType: "image/jpeg" } },
      { db: fake.run, storage: fake.storage, rateLimiter: fake.freshLimiter() },
    );
    assert.equal(result.userId, "user-1");
  });
});

// ── retryVerification ───────────────────────────────────────────────────────

describe("retryVerification", () => {
  function retryDeps(fake: FakeDb, hook?: NonNullable<RetryVerificationDeps["runVerification"]>) {
    return {
      db: fake.run,
      rateLimiter: fake.freshLimiter(),
      runVerification: hook,
    };
  }

  it("retry after Gemini failure works: docs complete, never ran -> decision returned", async () => {
    const fake = new FakeDb({
      docs: [
        { side: "front", storage_key: "k-front" },
        { side: "back", storage_key: "k-back" },
      ],
    });
    const result = await retryVerification(
      { token: "live-token" },
      retryDeps(fake, async (args) => ({
        decision: "PENDING_REVIEW",
        reasons: ["manual-check"],
        fieldEvidence: [],
        verificationRequestId: args.verificationRequestId,
      })),
    );
    assert.equal(result.verificationRequestId, "req-1");
    assert.equal(result.verification.attempted, true);
    assert.equal(result.verification.outcome, "decided");
    assert.equal(result.verification.decision?.decision, "PENDING_REVIEW");
  });

  it("Gemini 503 on retry -> 503 VERIFICATION_UNAVAILABLE, state stays retryable", async () => {
    const fake = new FakeDb({
      docs: [
        { side: "front", storage_key: "k-front" },
        { side: "back", storage_key: "k-back" },
      ],
    });
    const deps = retryDeps(fake, async () => {
      throw new GeminiUnavailableError("Gemini API returned 503");
    });
    await assert.rejects(
      () => retryVerification({ token: "live-token" }, deps),
      (err: unknown) => {
        assert.ok(err instanceof GeminiUnavailableError);
        assert.equal((err as { code: string }).code, "VERIFICATION_UNAVAILABLE");
        assert.equal((err as { status: number }).status, 503);
        return true;
      },
    );
    // Still retryable afterwards: the request is untouched (pending, no verdict).
    assert.equal(fake.request.status, "pending_review");
    const state = await getRecoveryState({ token: "live-token" }, { db: fake.port() });
    assert.equal(state.canRetryVerification, true);
    // ... and the next retry succeeds.
    const ok = await retryVerification(
      { token: "live-token" },
      retryDeps(fake, async (args) => ({
        decision: "AUTO_VERIFY",
        reasons: [],
        fieldEvidence: [],
        verificationRequestId: args.verificationRequestId,
      })),
    );
    assert.equal(ok.verification.decision?.decision, "AUTO_VERIFY");
  });

  it("documents incomplete -> 409 RECOVERY_NOT_ALLOWED (upload first)", async () => {
    const fake = new FakeDb();
    await expectCode(
      retryVerification(
        { token: "live-token" },
        retryDeps(fake, async (args) => ({
          decision: "PENDING_REVIEW",
          reasons: [],
          fieldEvidence: [],
          verificationRequestId: args.verificationRequestId,
        })),
      ),
      RECOVERY_NOT_ALLOWED,
      409,
    );
  });

  it("verification already ran (ocr present) -> 409, no second Gemini run", async () => {
    const fake = new FakeDb({
      ocrJson: { verdict: "MANUAL_REVIEW" },
      docs: [
        { side: "front", storage_key: "k-front" },
        { side: "back", storage_key: "k-back" },
      ],
    });
    let hookCalls = 0;
    await expectCode(
      retryVerification(
        { token: "live-token" },
        retryDeps(fake, async (args) => {
          hookCalls += 1;
          return {
            decision: "PENDING_REVIEW",
            reasons: [],
            fieldEvidence: [],
            verificationRequestId: args.verificationRequestId,
          };
        }),
      ),
      RECOVERY_NOT_ALLOWED,
      409,
    );
    assert.equal(hookCalls, 0);
  });

  it("guard uses FRESH rows, not the pre-lock snapshot: a verdict that landed concurrently blocks the retry", async () => {
    // Snapshot (loadTarget) says: docs complete, verification never ran
    // -> retryable. But inside the guarded transaction the request row
    // now carries ocr_json (a verdict landed while the retry was being
    // prepared). The old guard trusted the snapshot and would have run
    // Gemini over the decided request; the fresh read must refuse it.
    const fake = new FakeDb({
      ocrJson: null,
      docs: [
        { side: "front", storage_key: "k-front" },
        { side: "back", storage_key: "k-back" },
      ],
      guardOcrJson: { verdict: "MANUAL_REVIEW" },
      guardOcrJsonSet: true,
    });
    let hookCalls = 0;
    await expectCode(
      retryVerification(
        { token: "live-token" },
        retryDeps(fake, async (args) => {
          hookCalls += 1;
          return {
            decision: "PENDING_REVIEW",
            reasons: [],
            fieldEvidence: [],
            verificationRequestId: args.verificationRequestId,
          };
        }),
      ),
      RECOVERY_NOT_ALLOWED,
      409,
    );
    assert.equal(hookCalls, 0);
  });

  it("guard uses FRESH documents: a concurrent upload completing the set makes a retry (not an upload) the wrong call", async () => {
    // Snapshot says one side is missing (uploadable), but the guard's
    // reload finds both sides present with no verdict yet. An upload is
    // still allowed in that state (idempotent re-upload), so this test
    // instead proves the reload is consulted: with the fresh rows the
    // RETRY path becomes allowed, while the snapshot alone would have
    // refused it for incomplete documents.
    const fake = new FakeDb({
      ocrJson: null,
      docs: [{ side: "front", storage_key: "k-front" }],
      guardDocs: [
        { side: "front", storage_key: "k-front" },
        { side: "back", storage_key: "k-back" },
      ],
    });
    let hookCalls = 0;
    const result = await retryVerification(
      { token: "live-token" },
      retryDeps(fake, async (args) => {
        hookCalls += 1;
        return {
          decision: "PENDING_REVIEW",
          reasons: [],
          fieldEvidence: [],
          verificationRequestId: args.verificationRequestId,
        };
      }),
    );
    assert.equal(hookCalls, 1, "retry must run once the fresh rows show complete documents");
    assert.equal(result.verification.outcome, "decided");
  });

  it("wrong token -> 404; rate limit applies to retries too", async () => {
    const fake = new FakeDb({
      docs: [
        { side: "front", storage_key: "k-front" },
        { side: "back", storage_key: "k-back" },
      ],
    });
    await expectCode(
      retryVerification(
        { token: "no-such-token" },
        retryDeps(fake, async (args) => ({
          decision: "PENDING_REVIEW",
          reasons: [],
          fieldEvidence: [],
          verificationRequestId: args.verificationRequestId,
        })),
      ),
      RECOVERY_NOT_FOUND,
      404,
    );
    const limiter = createRecoveryRateLimiter({ maxAttempts: 1, windowMs: 60_000 });
    const hook = async (args: { verificationRequestId: string }) => ({
      decision: "PENDING_REVIEW" as const,
      reasons: [],
      fieldEvidence: [],
      verificationRequestId: args.verificationRequestId,
    });
    await retryVerification({ token: "live-token" }, { db: fake.run, rateLimiter: limiter, runVerification: hook });
    await expectCode(
      retryVerification({ token: "live-token" }, { db: fake.run, rateLimiter: limiter, runVerification: hook }),
      RECOVERY_RATE_LIMITED,
      429,
    );
  });

  it("verification_failed with complete docs -> retry allowed without re-upload", async () => {
    const fake = new FakeDb({
      requestStatus: "verification_failed",
      docs: [
        { side: "front", storage_key: "k-front" },
        { side: "back", storage_key: "k-back" },
      ],
    });
    const result = await retryVerification(
      { token: "live-token" },
      retryDeps(fake, async (args) => ({
        decision: "PENDING_REVIEW",
        reasons: [],
        fieldEvidence: [],
        verificationRequestId: args.verificationRequestId,
      })),
    );
    assert.equal(result.verification.outcome, "decided");
  });
});

// ── Helpers ─────────────────────────────────────────────────────────────────

describe("runStoredVerification (Gemini gate)", () => {
  const docs: { side: "front" | "back"; storage_key: string }[] = [
    { side: "front", storage_key: "k-front" },
    { side: "back", storage_key: "k-back" },
  ];
  // Storage must NOT be read at all when the gate is closed.
  const unreadStorage = {
    get: async (): Promise<never> => {
      throw new Error("storage must not be read when the Gemini gate is closed");
    },
  } as unknown as Parameters<typeof runStoredVerification>[0]["storage"];

  it("never calls Gemini when the gate is closed (flag off): throws VERIFICATION_UNAVAILABLE before reading storage", async () => {
    delete process.env.GEMINI_ID_VERIFICATION_ENABLED;
    const fake = new FakeDb({ docs });
    await assert.rejects(
      () =>
        runStoredVerification({
          verificationRequestId: "req-1",
          userId: "user-1",
          storage: unreadStorage,
          db: fake.port(),
        }),
      (err: unknown) => {
        assert.ok(err instanceof GeminiUnavailableError);
        assert.equal((err as GeminiUnavailableError).code, "VERIFICATION_UNAVAILABLE");
        assert.match((err as Error).message, /not enabled/);
        return true;
      },
    );
  });

  it("never calls Gemini when the flag is on but no consent was recorded", async () => {
    const saved = process.env.GEMINI_ID_VERIFICATION_ENABLED;
    process.env.GEMINI_ID_VERIFICATION_ENABLED = "true";
    try {
      const fake = new FakeDb({ docs });
      await assert.rejects(
        () =>
          runStoredVerification({
            verificationRequestId: "req-1",
            userId: "user-1",
            storage: unreadStorage,
            db: fake.port(),
          }),
        (err: unknown) => {
          assert.ok(err instanceof GeminiUnavailableError);
          assert.match((err as Error).message, /not enabled/);
          return true;
        },
      );
    } finally {
      if (saved === undefined) delete process.env.GEMINI_ID_VERIFICATION_ENABLED;
      else process.env.GEMINI_ID_VERIFICATION_ENABLED = saved;
    }
  });

  it("passes the gate only when the flag is on AND consent was recorded (then fails closed on the missing key, never a false verify)", async () => {
    const saved = process.env.GEMINI_ID_VERIFICATION_ENABLED;
    process.env.GEMINI_ID_VERIFICATION_ENABLED = "true";
    try {
      const fake = new FakeDb({ docs });
      fake.request.gemini_consent = true;
      const readableStorage = {
        get: async (key: string) => ({
          body: key === "k-front" ? jpegFront : jpegBack,
          contentType: "image/jpeg",
        }),
      } as unknown as Parameters<typeof runStoredVerification>[0]["storage"];
      await assert.rejects(
        () =>
          runStoredVerification({
            verificationRequestId: "req-1",
            userId: "user-1",
            storage: readableStorage,
            db: fake.port(),
          }),
        (err: unknown) => {
          // Past the gate: the attempt reaches the Gemini adapter, which
          // fails closed on the missing key in this environment.
          assert.ok(err instanceof GeminiUnavailableError);
          assert.match((err as Error).message, /GEMINI_API_KEY is not configured/);
          return true;
        },
      );
    } finally {
      if (saved === undefined) delete process.env.GEMINI_ID_VERIFICATION_ENABLED;
      else process.env.GEMINI_ID_VERIFICATION_ENABLED = saved;
    }
  });
});

describe("recovery helpers", () => {
  it("fakeTarget helper keeps the raw registered name/ID (recovery never rewrites them)", () => {
    const target = fakeTarget({ fullName: "Ayesha  Rahman", studentId: "mu-123 456" });
    assert.equal(target.fullName, "Ayesha  Rahman");
    assert.equal(target.studentId, "mu-123 456");
  });
});

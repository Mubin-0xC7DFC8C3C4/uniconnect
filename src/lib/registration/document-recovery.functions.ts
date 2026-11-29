/**
 * Client-safe `createServerFn` wrappers for partial-registration document
 * recovery (Stream A wiring).
 *
 * This file is the ONLY module client code may import for recovery: it
 * contains no server-only imports — only `createServerFn`, the pure
 * parsers here and in `./registration-inputs`, and the session
 * `authMiddleware` (whose server-only work is dynamically imported inside
 * its server section). Each handler dynamically imports its implementation
 * from `./document-recovery.server` (which the client bundle must never
 * include), exactly like `./registration.functions.ts` does for the
 * registration endpoints.
 *
 * TRANSPORT: `createServerFn` throughout — no REST routes. Server
 * functions natively carry `FormData` (multipart) payloads, including
 * `File` objects, so the front/back re-upload rides the same RPC as the
 * JSON flows.
 *
 * AUTH SPLIT (mirrors the status lookup): every operation exists twice —
 * a `*ByToken` variant for pending applicants (status token, no session)
 * and a `*My*` variant for signed-in applicants (session user id, never
 * client input). The application id alone grants nothing in either case.
 *
 * ERRORS: handlers return a discriminated union instead of throwing for
 * domain failures, because the HTTP status + machine code are part of the
 * contract the pages branch on (404 `VERIFICATION_NOT_FOUND`, 409
 * `RECOVERY_NOT_ALLOWED` / `STUDENT_ID_TAKEN`, 429
 * `RECOVERY_RATE_LIMITED`, 503 `STORAGE_NOT_CONFIGURED` /
 * `VERIFICATION_UNAVAILABLE`). A thrown server-function error loses its
 * status on the client, so the thin client maps `{ ok: false, … }` to an
 * error and only unexpected failures surface as generic 500s.
 *
 * GUARDS (G8, 2026-11-28): every handler runs `guardRecoveryRequest`
 * FIRST, before any storage / Gemini / DB work:
 * - POST handlers that take a status token (`recoverDocumentsByToken`,
 *   `retryVerificationByToken`) run the same-site check
 *   (`assertSameSiteRequest`, exactly as `submitRegistration` and
 *   `submitResubmission` do). The session handlers (`getMyRecoveryState`,
 *   `recoverMyDocuments`, `retryMyVerification`) do NOT repeat it — the
 *   `authMiddleware` on those handlers already rejects scripted
 *   cross-site requests before the handler runs. The GET-by-token read
 *   (`getRecoveryStateByToken`) has no same-site check, mirroring
 *   `getVerificationStatusByToken`: it is a read-only GET whose only
 *   credential is the 256-bit token itself.
 * - ALL SIX handlers run a per-IP rate limit (same `checkRateLimit` +
 *   `RateLimitError` → `toFailure` shape as registration/resubmit, so a
 *   rejection surfaces as 429 `RATE_LIMITED`): uploads use
 *   `REGISTRATION_IP_LIMIT` (5/hr — same cost profile as resubmission:
 *   image buffering + storage + Gemini), verification retries use
 *   `OTP_VERIFY_IP_LIMIT` (20/hr — one Gemini call per attempt, like one
 *   scrypt verification per OTP attempt), state reads use
 *   `STATUS_TOKEN_IP_LIMIT` (60/hr — bounds DB load, not guessing).
 * This per-IP layer is SEPARATE from the server layer's per-application
 * mutation limit (`RECOVERY_RATE_LIMITED`, 5 mutations / 15 min per
 * verification request in `./document-recovery.server.ts`): the IP layer
 * bounds one source hammering many applications/tokens, the application
 * layer bounds hammering one application from many sources.
 * The same-site check allows same-origin requests and non-browser
 * callers (no `Sec-Fetch-Site` header) — see
 * `@/lib/auth/isolation.server.ts` — so the token-based flow keeps
 * working for the app's own client and for server-to-server callers;
 * only scripted cross-site requests are rejected.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { assertIdImageFileSize } from "../workers-compat";
import { normalizeStatusTokenInput } from "./registration-inputs";
import type {
  RecoverDocumentsResult,
  RecoveryStateResult,
  RetryVerificationResult,
} from "./document-recovery.server";

export type { RecoveryStateResult, RecoverDocumentsResult, RetryVerificationResult };

export type ServerFnFailure = {
  ok: false;
  code: string;
  status: number;
  message: string;
};

/** Domain error carried by a server-only implementation (`code` + `status`). */
function toFailure(err: unknown): ServerFnFailure {
  const record = (err ?? {}) as { code?: unknown; status?: unknown; message?: unknown };
  if (typeof record.code === "string" && typeof record.status === "number") {
    return {
      ok: false,
      code: record.code,
      status: record.status,
      message: typeof record.message === "string" ? record.message : record.code,
    };
  }
  if (err instanceof Error && err.name === "ZodError") {
    return { ok: false, code: "INVALID_INPUT", status: 400, message: err.message };
  }
  // Not a domain failure — let the framework surface it as a 500.
  throw err;
}

/**
 * Which per-IP bucket a recovery handler counts against. The limit
 * values are the shared presets in `../rate-limit.server.ts` — the
 * same ones registration / resubmission / status-token lookup use, so
 * the budgets stay consistent across the public surface:
 * - `"upload"` — `REGISTRATION_IP_LIMIT` (5/hr): re-uploading ID images
 *   costs the same as a resubmission (buffering + storage + Gemini).
 * - `"retry"` — `OTP_VERIFY_IP_LIMIT` (20/hr): one Gemini call per
 *   retry, like one scrypt verification per OTP attempt.
 * - `"state"` — `STATUS_TOKEN_IP_LIMIT` (60/hr): cheap read; the limit
 *   bounds DB load from hammering, not token guessing.
 */
export type RecoveryRateLimitKind = "upload" | "retry" | "state";

/**
 * CSRF + per-IP rate-limit guard — run FIRST in every recovery handler,
 * before any storage / Gemini / DB work (G8).
 *
 * - `sameSite: true` (token POSTs only): runs `assertSameSiteRequest`,
 *   exactly as `submitRegistration` / `submitResubmission` do. A
 *   rejection THROWS `CrossSiteRequestError` (403) — it propagates, it
 *   is not mapped into the failure union, mirroring registration.
 *   Pass `sameSite: false` for the session handlers (the
 *   `authMiddleware` on those already ran the check) and for the
 *   read-only GET-by-token state lookup (mirrors
 *   `getVerificationStatusByToken`, which has no same-site check).
 * - The rate limit runs after the same-site check and returns the
 *   failure union (`{ ok: false, code: "RATE_LIMITED", status: 429 }`)
 *   via `toFailure` when the IP is over its budget — same shape as the
 *   registration / resubmit handlers.
 * - Returns `null` when the request passes both checks; the caller
 *   returns the failure early when it does not.
 */
async function guardRecoveryRequest(
  kind: RecoveryRateLimitKind,
  options: { sameSite: boolean },
): Promise<ServerFnFailure | null> {
  if (options.sameSite) {
    const { assertSameSiteRequest } = await import(
      "@/lib/auth/isolation.server"
    );
    assertSameSiteRequest();
  }
  const rateLimit = await import("../rate-limit.server.ts");
  const limit =
    kind === "upload"
      ? rateLimit.REGISTRATION_IP_LIMIT
      : kind === "retry"
        ? rateLimit.OTP_VERIFY_IP_LIMIT
        : rateLimit.STATUS_TOKEN_IP_LIMIT;
  const keyPrefix =
    kind === "upload"
      ? "recovery-upload"
      : kind === "retry"
        ? "recovery-retry"
        : "recovery-state";
  try {
    const ip = (await rateLimit.getClientIp()) ?? "unknown";
    rateLimit.checkRateLimit(`${keyPrefix}:ip:${ip}`, limit);
    return null;
  } catch (err) {
    if (err instanceof rateLimit.RateLimitError) return toFailure(err);
    throw err;
  }
}

/** A parsed recovery upload: both ID files, plus the status token when present. */
export type ParsedRecoveryForm = {
  token: string | null;
  front: File;
  back: File;
};

/**
 * Parse a recovery `FormData` (front/back ID images + an optional status
 * token field). Throws `Error("INVALID_INPUT: …")` when an ID image is
 * not a `File` or a supplied token is malformed. Does NOT validate values
 * — the server-side magic-byte checks do that. Rejects oversized images
 * on `File.size` metadata BEFORE the handler buffers them (Wave 1
 * fix 17) — exactly as the registration and resubmit parsers do; the
 * same 5 MiB cap is re-checked server-side by `validateIdImage`.
 */
export function parseRecoveryFormData(data: unknown): ParsedRecoveryForm {
  if (typeof FormData === "undefined" || !(data instanceof FormData)) {
    throw new Error("INVALID_INPUT: recovery data must be FormData.");
  }
  const front = data.get("idFront");
  const back = data.get("idBack");
  if (!(front instanceof File)) {
    throw new Error("INVALID_INPUT: idFront must be an uploaded file.");
  }
  if (!(back instanceof File)) {
    throw new Error("INVALID_INPUT: idBack must be an uploaded file.");
  }
  assertIdImageFileSize(front);
  assertIdImageFileSize(back);
  const rawToken = data.get("token");
  const token =
    typeof rawToken === "string" && rawToken.trim() !== "" ? rawToken.trim() : null;
  if (token !== null && !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error("INVALID_INPUT: status token is invalid.");
  }
  return { token, front, back };
}

export type RecoveryStateFnResult = ({ ok: true } & RecoveryStateResult) | ServerFnFailure;
export type RecoverDocumentsFnResult =
  | ({ ok: true } & RecoverDocumentsResult)
  | ServerFnFailure;
export type RetryVerificationFnResult =
  | ({ ok: true } & RetryVerificationResult)
  | ServerFnFailure;

/**
 * Recovery state for a PENDING applicant, by status token (no session
 * required). The token is NOT consumed by this read.
 */
export const getRecoveryStateByToken = createServerFn({ method: "GET" })
  .validator((data: unknown) => normalizeStatusTokenInput(data))
  .handler(async ({ data }): Promise<RecoveryStateFnResult> => {
    // G8: per-IP rate limit (no same-site check — read-only GET, mirrors
    // `getVerificationStatusByToken`).
    const limited = await guardRecoveryRequest("state", { sameSite: false });
    if (limited) return limited;
    const { getRecoveryState } = await import("./document-recovery.server");
    try {
      const state = await getRecoveryState({ token: data.token });
      return { ok: true, ...state };
    } catch (err) {
      return toFailure(err);
    }
  });

/** Recovery state for a SIGNED-IN applicant (session user id). */
export const getMyRecoveryState = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<RecoveryStateFnResult> => {
    // G8: per-IP rate limit. No same-site check here — `authMiddleware`
    // already ran it before this handler.
    const limited = await guardRecoveryRequest("state", { sameSite: false });
    if (limited) return limited;
    const { getRecoveryState } = await import("./document-recovery.server");
    try {
      const state = await getRecoveryState({ userId: context.userId });
      return { ok: true, ...state };
    } catch (err) {
      return toFailure(err);
    }
  });

/**
 * Resolve the real storage adapter (fail closed with 503 when
 * unconfigured), plus the Gemini verification runner used after a
 * successful re-upload. The runner is the shared one in
 * `./verification-runner.server.ts` — the same code first registration
 * and resubmission use, so the verification policy cannot drift
 * between the three flows.
 */
async function resolveRecoveryStorageAndVerification(): Promise<{
  storage: import("./register.server").StoragePort;
  runVerification: import("./resubmit.server").RunVerificationFn;
  runStoredVerification: (args: {
    verificationRequestId: string;
    userId: string;
  }) => Promise<
    import("../verification/verify-id.server").VerificationDecisionResult & {
      verificationRequestId: string;
    }
  >;
}> {
  const { getStorage } = await import("../storage.server");
  const adapter = getStorage(); // throws when unconfigured — caller maps it
  const storage: import("./register.server").StoragePort = {
    save: async (input) => {
      const saved = await adapter.put(input.key, input.bytes, input.mimeType);
      return { key: saved.key };
    },
  };
  const { runVerificationWithImages } = await import("./verification-runner.server");
  const runStoredVerification = async (args: {
    verificationRequestId: string;
    userId: string;
  }) => {
    const { runStoredVerification: runStored } = await import(
      "./document-recovery.server"
    );
    return runStored({
      verificationRequestId: args.verificationRequestId,
      userId: args.userId,
      storage: adapter,
    });
  };
  return { storage, runVerification: runVerificationWithImages, runStoredVerification };
}

/**
 * Re-upload front/back ID images for a pending applicant, by status
 * token. On success the documents are saved against the SAME request and
 * a fresh verification attempt runs; a Gemini outage reports
 * `verification.outcome: "unavailable"` instead of failing the upload.
 */
export const recoverDocumentsByToken = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const parsed = parseRecoveryFormData(data);
    if (!parsed.token) {
      throw new Error("INVALID_INPUT: status token is required.");
    }
    return parsed;
  })
  .handler(async ({ data }): Promise<RecoverDocumentsFnResult> => {
    // G8: same-site check + per-IP rate limit BEFORE any expensive work
    // (storage resolution, image buffering, Gemini), mirroring
    // `submitResubmission`.
    const limited = await guardRecoveryRequest("upload", { sameSite: true });
    if (limited) return limited;
    const { recoverDocuments } = await import("./document-recovery.server");
    let wired;
    try {
      wired = await resolveRecoveryStorageAndVerification();
    } catch {
      return {
        ok: false,
        code: "STORAGE_NOT_CONFIGURED",
        status: 503,
        message: "ID document storage is not configured yet",
      };
    }
    try {
      const result = await recoverDocuments(
        {
          token: data.token as string,
          front: {
            bytes: Buffer.from(await data.front.arrayBuffer()),
            mimeType: data.front.type,
          },
          back: {
            bytes: Buffer.from(await data.back.arrayBuffer()),
            mimeType: data.back.type,
          },
        },
        { storage: wired.storage, runVerification: wired.runVerification },
      );
      return { ok: true, ...result };
    } catch (err) {
      return toFailure(err);
    }
  });

/** Re-upload front/back ID images for a SIGNED-IN applicant. */
export const recoverMyDocuments = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => parseRecoveryFormData(data))
  .handler(async ({ context, data }): Promise<RecoverDocumentsFnResult> => {
    // G8: per-IP rate limit before any expensive work. No same-site check
    // here — `authMiddleware` already ran it before this handler.
    const limited = await guardRecoveryRequest("upload", { sameSite: false });
    if (limited) return limited;
    const { recoverDocuments } = await import("./document-recovery.server");
    let wired;
    try {
      wired = await resolveRecoveryStorageAndVerification();
    } catch {
      return {
        ok: false,
        code: "STORAGE_NOT_CONFIGURED",
        status: 503,
        message: "ID document storage is not configured yet",
      };
    }
    try {
      const result = await recoverDocuments(
        {
          userId: context.userId,
          front: {
            bytes: Buffer.from(await data.front.arrayBuffer()),
            mimeType: data.front.type,
          },
          back: {
            bytes: Buffer.from(await data.back.arrayBuffer()),
            mimeType: data.back.type,
          },
        },
        { storage: wired.storage, runVerification: wired.runVerification },
      );
      return { ok: true, ...result };
    } catch (err) {
      return toFailure(err);
    }
  });

/**
 * Re-run verification for a pending applicant whose documents are already
 * complete, by status token. The stored images are re-read server-side;
 * no image bytes come from the client. A Gemini outage returns 503
 * `VERIFICATION_UNAVAILABLE` — the state stays retryable.
 */
export const retryVerificationByToken = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeStatusTokenInput(data))
  .handler(async ({ data }): Promise<RetryVerificationFnResult> => {
    // G8: same-site check + per-IP rate limit BEFORE any expensive work
    // (storage resolution, stored-image read, Gemini), mirroring
    // `submitResubmission`.
    const limited = await guardRecoveryRequest("retry", { sameSite: true });
    if (limited) return limited;
    const { retryVerification } = await import("./document-recovery.server");
    let wired;
    try {
      wired = await resolveRecoveryStorageAndVerification();
    } catch {
      return {
        ok: false,
        code: "STORAGE_NOT_CONFIGURED",
        status: 503,
        message: "ID document storage is not configured yet",
      };
    }
    try {
      const result = await retryVerification(
        { token: data.token },
        { runVerification: wired.runStoredVerification },
      );
      return { ok: true, ...result };
    } catch (err) {
      return toFailure(err);
    }
  });

/** Re-run verification for a SIGNED-IN applicant (documents already complete). */
export const retryMyVerification = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<RetryVerificationFnResult> => {
    // G8: per-IP rate limit before any expensive work. No same-site check
    // here — `authMiddleware` already ran it before this handler.
    const limited = await guardRecoveryRequest("retry", { sameSite: false });
    if (limited) return limited;
    const { retryVerification } = await import("./document-recovery.server");
    let wired;
    try {
      wired = await resolveRecoveryStorageAndVerification();
    } catch {
      return {
        ok: false,
        code: "STORAGE_NOT_CONFIGURED",
        status: 503,
        message: "ID document storage is not configured yet",
      };
    }
    try {
      const result = await retryVerification(
        { userId: context.userId },
        { runVerification: wired.runStoredVerification },
      );
      return { ok: true, ...result };
    } catch (err) {
      return toFailure(err);
    }
  });

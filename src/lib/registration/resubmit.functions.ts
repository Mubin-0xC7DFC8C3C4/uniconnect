/**
 * Client-safe `createServerFn` wrappers for rejected-applicant
 * resubmission (coordinator integration fix).
 *
 * This file is the ONLY module client code may import for resubmission:
 * it contains no server-only imports — only `createServerFn`, the pure
 * parser from `./registration-inputs`, and the session `authMiddleware`
 * (whose server-only work is dynamically imported inside its server
 * section). Each handler dynamically imports its implementation from
 * `./resubmit.server` (which the client bundle must never include),
 * exactly like `./registration.functions.ts` does for registration and
 * `./document-recovery.functions.ts` does for document recovery.
 *
 * TRANSPORT: `createServerFn` throughout — no REST routes. The resubmit
 * page previously posted multipart to `POST /api/registration/resubmit`
 * and fetched `GET /api/registration/resubmit`, neither of which ever
 * existed as an HTTP route (S-13), so resubmission always 404'd in the
 * browser even though the server logic and its unit tests passed. Server
 * functions natively carry `FormData` (multipart) payloads, including
 * `File` objects, so the corrected front/back images ride the same RPC.
 *
 * AUTH: both operations require a signed-in session — a rejected
 * applicant can still sign in (the account exists; only the profile is
 * `rejected`). `userId` always comes from the verified session, never
 * from client input; `previousRequestId` is only ever a lookup key
 * scoped to that user inside `resubmit.server.ts`.
 *
 * ERRORS: handlers return a discriminated union instead of throwing for
 * domain failures, because the HTTP status + machine code are part of the
 * contract the page branches on (404 `VERIFICATION_NOT_FOUND`, 409
 * `RESUBMIT_NOT_ALLOWED` / `STUDENT_ID_TAKEN`, 400 `ID_CARD_SAME_IMAGE`,
 * 503 `STORAGE_NOT_CONFIGURED`). A thrown server-function error loses
 * its status on the client, so the thin client (`@/lib/registration-api`)
 * maps `{ ok: false, … }` to `ApiError`.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { parseResubmitFormData } from "./registration-inputs";
import type {
  ResubmitPrefill,
  ResubmitResult,
} from "./resubmit.server";

export type { ResubmitPrefill, ResubmitResult };

export type ServerFnFailure = {
  ok: false;
  /** Machine-readable code (e.g. `RESUBMIT_NOT_ALLOWED`). */
  code: string;
  /** HTTP status the page should treat this as. */
  status: number;
  message: string;
  /**
   * Set when the new request + profile flip committed but the image
   * upload failed: the resubmission is resumable via document recovery
   * (Wave 1 fix 6). Absent for failures before the create transaction.
   */
  partialResubmission?: {
    userId: string;
    verificationRequestId: string;
    previousRequestId: string;
  };
};

/** Domain error carried by a server-only implementation (`code` + `status`). */
function toFailure(err: unknown): ServerFnFailure {
  const record = (err ?? {}) as {
    code?: unknown;
    status?: unknown;
    message?: unknown;
    partialResubmission?: unknown;
  };
  if (typeof record.code === "string" && typeof record.status === "number") {
    const failure: ServerFnFailure = {
      ok: false,
      code: record.code,
      status: record.status,
      message: typeof record.message === "string" ? record.message : record.code,
    };
    const partial = record.partialResubmission as
      | { userId?: unknown; verificationRequestId?: unknown; previousRequestId?: unknown }
      | undefined;
    if (
      partial &&
      typeof partial === "object" &&
      typeof partial.userId === "string" &&
      typeof partial.verificationRequestId === "string" &&
      typeof partial.previousRequestId === "string"
    ) {
      failure.partialResubmission = {
        userId: partial.userId,
        verificationRequestId: partial.verificationRequestId,
        previousRequestId: partial.previousRequestId,
      };
    }
    return failure;
  }
  if (err instanceof Error && err.name === "ZodError") {
    return { ok: false, code: "INVALID_INPUT", status: 400, message: err.message };
  }
  // Not a domain failure — let the framework surface it as a 500.
  throw err;
}

/**
 * Resolve the real storage adapter (fail closed with 503 when
 * unconfigured), plus the Gemini verification runner used after a
 * successful resubmission. The runner is the shared one in
 * `./verification-runner.server.ts` — the same code first registration
 * and document recovery use, so the verification policy cannot drift
 * between the three flows.
 */
async function resolveResubmitStorageAndVerification(): Promise<{
  storage: import("./register.server").StoragePort;
  runVerification: import("./resubmit.server").RunVerificationFn;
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
  return { storage, runVerification: runVerificationWithImages };
}

export type ResubmitPrefillFnResult =
  | ({ ok: true } & ResubmitPrefill)
  | ServerFnFailure;

export type SubmitResubmissionFnResult =
  | ({ ok: true } & ResubmitResult)
  | ServerFnFailure;

/**
 * Non-sensitive prefill for the resubmit form: the name / student ID /
 * department / batch the applicant originally entered. Signed-in session
 * only; phone, email and password are never returned.
 */
export const getResubmissionPrefill = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const input = (data ?? {}) as Record<string, unknown>;
    const previousRequestId =
      typeof input.previousRequestId === "string"
        ? input.previousRequestId.trim()
        : "";
    if (!previousRequestId) {
      throw new Error("INVALID_INPUT: previousRequestId is required.");
    }
    return { previousRequestId };
  })
  .handler(async ({ context, data }): Promise<ResubmitPrefillFnResult> => {
    const { getResubmissionPrefill: prefill } = await import("./resubmit.server");
    try {
      const result = await prefill(context.userId, data.previousRequestId);
      return { ok: true, ...result };
    } catch (err) {
      return toFailure(err);
    }
  });

/**
 * Submit a resubmission: corrected Step 1 identity + new front/back ID
 * images for a REJECTED application. Creates a NEW verification request;
 * the old decision is preserved server-side. Runs the Gemini decision
 * afterwards (when storage + Gemini are configured); without them the
 * request stays `pending_review` for admin decision.
 */
export const submitResubmission = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => parseResubmitFormData(data))
  .handler(async ({ context, data }): Promise<SubmitResubmissionFnResult> => {
    // Same-site check + per-IP rate limit BEFORE any expensive work,
    // mirroring `submitRegistration` (Stream C).
    const { assertSameSiteRequest } = await import("@/lib/auth/isolation.server");
    assertSameSiteRequest();
    const rateLimit = await import("../rate-limit.server.ts");
    try {
      const ip = (await rateLimit.getClientIp()) ?? "unknown";
      rateLimit.checkRateLimit(
        `resubmit:ip:${ip}`,
        rateLimit.REGISTRATION_IP_LIMIT,
      );
    } catch (err) {
      if (err instanceof rateLimit.RateLimitError) return toFailure(err);
      throw err;
    }
    const { resubmitVerification } = await import("./resubmit.server");
    let wired;
    try {
      wired = await resolveResubmitStorageAndVerification();
    } catch {
      return {
        ok: false,
        code: "STORAGE_NOT_CONFIGURED",
        status: 503,
        message: "ID document storage is not configured yet",
      };
    }
    try {
      const result = await resubmitVerification(
        {
          userId: context.userId,
          previousRequestId: data.previousRequestId,
          fullName: data.fullName,
          studentId: data.studentId,
          department: data.department,
          batch: data.batch,
          geminiConsent: data.geminiConsent,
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

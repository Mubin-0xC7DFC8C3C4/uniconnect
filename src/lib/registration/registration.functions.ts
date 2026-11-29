/**
 * Client-safe `createServerFn` wrappers for registration + verification
 * status (Stream A wiring).
 *
 * This file is the ONLY module client code may import for these flows: it
 * contains no server-only imports — only `createServerFn`, the pure parsers
 * from `./registration-inputs`, and the session `authMiddleware` (whose
 * server-only work is dynamically imported inside its server section).
 * Each handler dynamically imports its implementation from
 * `./register.server` / `./verification-status.server` (which the client
 * bundle must never include — TanStack Start's import protection enforces
 * that), exactly like `./review.functions.ts` does for the admin review
 * endpoints.
 *
 * TRANSPORT: `createServerFn` throughout — no Nitro REST routes were needed.
 * TanStack Start server functions natively carry `FormData` (multipart)
 * payloads, including `File` objects, so the two-ID-image registration
 * submit rides the same RPC as the JSON flows; inventing a parallel REST
 * surface under `server/` would have duplicated auth, serialisation and
 * error handling for no benefit.
 *
 * ERRORS: handlers return a discriminated union instead of throwing for
 * domain failures, because the HTTP status + machine code are part of the
 * contract the pages branch on (409 `DUPLICATE_REGISTRATION` — one generic
 * code for a taken email OR student ID, SEC-29 — 400 `ID_CARD_SAME_IMAGE`,
 * 503 `STORAGE_NOT_CONFIGURED` / `EMAIL_NOT_CONFIGURED`, 404
 * `VERIFICATION_NOT_FOUND`). A thrown server-function error loses its
 * status on the client, so the thin client (`@/lib/registration-api`)
 * maps `{ ok: false, … }` to `ApiError` and only unexpected failures
 * surface as generic 500s. Never trust a client-supplied user id:
 * registration creates its own user, uploads use the just-created ids,
 * and status-by-token looks up by token hash only.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import {
  normalizeStatusTokenInput,
  parseRegistrationFormData,
} from "./registration-inputs";
import type { VerificationStatus } from "./verification-status.server";
import type {
  VerificationAttemptOutcome,
  VerificationRequestStatus,
} from "./verification-runner.server";

export type { VerificationStatus };

export type ServerFnFailure = {
  ok: false;
  /** Machine-readable code (e.g. `DUPLICATE_REGISTRATION`, `VERIFICATION_NOT_FOUND`). */
  code: string;
  /** HTTP status the page should treat this as. */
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

export type RegisterFnResult =
  | {
      ok: true;
      userId: string;
      verificationRequestId: string;
      /**
       * Request status AFTER the verification attempt: `pending_review`
       * when Gemini could not run (see `verification` below),
       * `auto_verified` / `manual_review` / `rejected` when it ran and
       * its decision was recorded. The verification-status lookup
       * (by token or session) is the source of truth for the page; this
       * field reports what the submission itself concluded. The client
       * stream (`@/lib/registration-api`) passes both `status` and
       * `verification` through (coordinator fix 2026-11-28).
       */
      status: "pending_review" | VerificationRequestStatus;
      /**
       * The first-submission verification attempt (Stream C). Gemini
       * runs after the documents are stored, exactly as in document
       * recovery and resubmission — one policy, one runner
       * (`./verification-runner.server.ts`). `unavailable` means Gemini
       * could not run (no key, API down, timeout): the request stays
       * `pending_review` for the admin queue and is retryable via
       * document recovery. It is never reported as a success.
       */
      verification: VerificationAttemptOutcome;
      /**
       * Plaintext status token, issued once for the pending applicant's
       * browser. `null` only when the token could not be issued (migration
       * 0004 not applied) — registration still succeeded; the applicant
       * falls back to the signed-in session lookup.
       */
      statusToken: string | null;
      statusTokenUnavailable: boolean;
      /**
       * Uploaded documents (Wave 1 fix 15): side + size + hash only.
       * Storage keys are server-side object addresses and are never
       * returned to the browser — no client code used them.
       */
      documents: {
        side: "front" | "back";
        byteSize: number;
        sha256Hex: string;
      }[];
    }
  | (ServerFnFailure & {
      /**
       * Set when the account + verification request were created but the
       * ID upload failed (e.g. storage unconfigured): the caller must say
       * so honestly instead of claiming the registration failed outright.
       * The student finishes the upload from /verification via document
       * recovery (`./document-recovery.server.ts`).
       */
      partialRegistration?: { userId: string; verificationRequestId: string };
    });

/**
 * Submit Step 1 + Step 2 as ONE multipart FormData (fields + both ID
 * images). Creates the account, stores both images, runs the Gemini
 * verification attempt, then issues the status token — in that order.
 * If the token issue fails, the registration still succeeds with
 * `statusToken: null` (session fallback). If Gemini cannot run, the
 * registration still succeeds with `status: "pending_review"` and
 * `verification.outcome: "unavailable"` — the admin queue owns the
 * request and document recovery can retry verification later. A Gemini
 * outage never fails a completed registration and never auto-verifies.
 */
export const submitRegistration = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseRegistrationFormData(data))
  .handler(async ({ data }): Promise<RegisterFnResult> => {
    // Stream C — run BEFORE any expensive work (scrypt hashing, image
    // buffering, storage writes): the codebase's own same-site check
    // (scripted cross-site POSTs are rejected) plus per-IP + per-email
    // rate limits. A limiter rejection surfaces as the 429 failure union
    // via `toFailure` (RateLimitError carries code + status); a CSRF
    // rejection propagates as a thrown error, which the client maps to a
    // generic failure.
    const { assertSameSiteRequest } = await import(
      "@/lib/auth/isolation.server"
    );
    assertSameSiteRequest();
    const rateLimit = await import("../rate-limit.server.ts");
    // Resolved once, used by both the registration limiter below AND
    // the signup-OTP issue after the account exists: the OTP layer's
    // per-IP bucket (20/hr) only applies when an IP is passed, so a
    // missing pass-through here silently skipped it on the registration
    // path (the resend handlers already pass it through).
    const ip = (await rateLimit.getClientIp()) ?? "unknown";
    try {
      rateLimit.checkRateLimit(
        `registration:ip:${ip}`,
        rateLimit.REGISTRATION_IP_LIMIT,
      );
      rateLimit.checkRateLimit(
        `registration:email:${data.fields.personalEmail.trim().toLowerCase()}`,
        rateLimit.REGISTRATION_EMAIL_LIMIT,
      );
    } catch (err) {
      if (err instanceof rateLimit.RateLimitError) return toFailure(err);
      throw err;
    }
    const { registerStudent, uploadIdDocuments } = await import("./register.server");
    const { issueVerificationStatusToken } = await import(
      "./verification-status.server"
    );
    const frontBytes = Buffer.from(await data.front.arrayBuffer());
    const backBytes = Buffer.from(await data.back.arrayBuffer());
    let registered: { userId: string; verificationRequestId: string };
    try {
      registered = await registerStudent(data.fields);
    } catch (err) {
      return toFailure(err);
    }
    // Signup email OTP (G1): issue best-effort right after the account
    // exists, so the applicant can verify from /verification. Email
    // down / unconfigured must NEVER fail a registration — log
    // server-side and continue; the applicant stays unverified and can
    // request a code later, which then fails honestly with 503.
    try {
      const { issueSignupOtp } = await import("./signup-otp.server");
      await issueSignupOtp(
        {
          userId: registered.userId,
          email: data.fields.personalEmail,
        },
        { ip },
      );
    } catch (err) {
      console.error(
        "[registration] signup OTP could not be issued for user",
        registered.userId,
        err,
      );
    }
    let uploaded: {
      front: { storageKey: string; sha256: string };
      back: { storageKey: string; sha256: string };
    };
    try {
      uploaded = await uploadIdDocuments({
        userId: registered.userId,
        verificationRequestId: registered.verificationRequestId,
        front: { bytes: frontBytes, mimeType: data.front.type },
        back: { bytes: backBytes, mimeType: data.back.type },
      });
    } catch (err) {
      const failure = toFailure(err);
      return {
        ...failure,
        partialRegistration: {
          userId: registered.userId,
          verificationRequestId: registered.verificationRequestId,
        },
      };
    }
    let statusToken: string | null = null;
    // Gemini verification attempt, AFTER the documents are stored —
    // the same fail-closed attempt recovery and resubmission run (one
    // policy, one runner). Synchronous by design: the applicant waits
    // for the verdict and the response carries it, exactly as the
    // recovery/resubmit handlers do. A failure here is reported as
    // `verification.outcome: "unavailable"`; the request stays
    // `pending_review` and is retryable via document recovery.
    // The decision layer normalises the identity (student ID / name)
    // itself — see `decideVerification` — so the raw fields are passed.
    // GATE (2026-11-29, owner decision): Gemini runs ONLY when the
    // GEMINI_ID_VERIFICATION_ENABLED flag is on AND the student
    // consented (`data.fields.geminiConsent`). Otherwise the runner is
    // `null` and the attempt reports `not_attempted` — the request
    // stays `pending_review` for MANUAL university review and no image
    // is sent to Gemini. Consent is necessary but NOT sufficient.
    const { attemptVerification, resolveVerificationRunner, runVerificationWithImages } = await import(
      "./verification-runner.server"
    );
    const verification = await attemptVerification(
      {
        verificationRequestId: registered.verificationRequestId,
        userId: registered.userId,
        registration: {
          fullName: data.fields.fullName.trim(),
          studentId: data.fields.studentId,
          department: data.fields.department,
          batch: data.fields.batch,
        },
        front: { bytes: frontBytes, mimeType: data.front.type },
        back: { bytes: backBytes, mimeType: data.back.type },
        frontSha256: uploaded.front.sha256,
        backSha256: uploaded.back.sha256,
      },
      resolveVerificationRunner(data.fields.geminiConsent === "true", runVerificationWithImages),
    );
    const status =
      verification.outcome === "decided" ? verification.requestStatus : "pending_review";
    try {
      statusToken = await issueVerificationStatusToken(
        registered.verificationRequestId,
      );
    } catch (err) {
      // Token unavailable (e.g. migration 0004 not applied yet): do not
      // fail a completed registration — log server-side, return null, and
      // let the status page fall back to the signed-in session lookup.
      console.error(
        "[registration] status token could not be issued for request",
        registered.verificationRequestId,
        err,
      );
    }
    return {
      ok: true,
      userId: registered.userId,
      verificationRequestId: registered.verificationRequestId,
      status,
      verification,
      statusToken,
      statusTokenUnavailable: statusToken === null,
      documents: [
        {
          side: "front" as const,
          byteSize: frontBytes.length,
          sha256Hex: uploaded.front.sha256,
        },
        {
          side: "back" as const,
          byteSize: backBytes.length,
          sha256Hex: uploaded.back.sha256,
        },
      ],
    };
  });

export type VerificationStatusFnResult =
  | ({ ok: true } & VerificationStatus)
  | ServerFnFailure;

/**
 * Verification status for a PENDING applicant, by status token (no session
 * required). Guessing another applicationId is useless — lookup is by token
 * hash only, and an unknown/expired/consumed token returns the same 404 as
 * an unknown application.
 */
export const getVerificationStatusByToken = createServerFn({ method: "GET" })
  .validator((data: unknown) => normalizeStatusTokenInput(data))
  .handler(async ({ data }): Promise<VerificationStatusFnResult> => {
    // Stream C — per-IP rate limit before the DB lookup. The token itself
    // is 256-bit (guessing is infeasible); the limit bounds DB load from
    // hammering, not guessing. No same-site check here: this is a read-only
    // GET whose only credential is the token itself.
    const rateLimit = await import("../rate-limit.server.ts");
    try {
      const ip = (await rateLimit.getClientIp()) ?? "unknown";
      rateLimit.checkRateLimit(
        `status-token:ip:${ip}`,
        rateLimit.STATUS_TOKEN_IP_LIMIT,
      );
    } catch (err) {
      if (err instanceof rateLimit.RateLimitError) return toFailure(err);
      throw err;
    }
    const { getVerificationStatusByToken: lookup } = await import(
      "./verification-status.server"
    );
    try {
      const status = await lookup(data.token);
      return { ok: true, ...status };
    } catch (err) {
      return toFailure(err);
    }
  });

/**
 * Verification status for a SIGNED-IN user (session user id — never client
 * input). This is the lookup for applicants who signed in after registering
 * (or lost the status token from this browser).
 */
export const getMyVerificationStatus = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<VerificationStatusFnResult> => {
    const { getVerificationStatus } = await import(
      "./verification-status.server"
    );
    try {
      const status = await getVerificationStatus(context.userId);
      return { ok: true, ...status };
    } catch (err) {
      return toFailure(err);
    }
  });

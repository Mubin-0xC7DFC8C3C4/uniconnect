/**
 * Client-safe `createServerFn` wrapper for registration
 * (registration-workflow redesign, owner brief 2026-11-29).
 *
 * This file is the ONLY module client code may import for registration:
 * it contains no server-only imports — only `createServerFn` and the
 * pure parser from `./registration-inputs`. The handler dynamically
 * imports its implementation from `./submit-registration.server.ts`
 * (which the client bundle must never include — TanStack Start's import
 * protection enforces that), exactly like `./review.functions.ts` does
 * for the admin review endpoints.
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
 * 503 `STORAGE_NOT_CONFIGURED`). A thrown server-function error loses its
 * status on the client, so the thin client (`@/lib/registration-api`)
 * maps `{ ok: false, … }` to `ApiError` and only unexpected failures
 * surface as generic 500s. Never trust a client-supplied user id:
 * registration creates its own user and uploads use the just-created ids.
 *
 * FLOW (2026-11-29 redesign; student activation RESTORED 2026-11-30,
 * owner brief §3 — superseding the 2026-11-30 12:11 direct-login
 * correction): registration creates a `pending_review` application and
 * stores both ID images. There is NO OTP at registration, NO Gemini
 * attempt, and NO status token. The applicant is sent to
 * `/registration-submitted`; on admin approval the student receives an
 * activation LINK by email, opens it (60-minute session, request
 * `pending_email_verification`), enters the emailed OTP, and only then
 * is the account `active` and the student able to sign in with the
 * email and password from registration. Approval alone grants no login.
 */
import { createServerFn } from "@tanstack/react-start";
import { parseRegistrationFormData } from "./registration-inputs";
import type { AcademicOptions } from "./academic-options.server.ts";

export type ServerFnFailure = {
  ok: false;
  /** Machine-readable code (e.g. `DUPLICATE_REGISTRATION`, `ID_CARD_SAME_IMAGE`). */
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
       * Always `pending_review`: the application awaits manual admin
       * review. There is no automated verification step, so the
       * submission itself never concludes anything else.
       */
      status: "pending_review";
    }
  | ServerFnFailure;

/**
 * Read the admin-configured academic structure for the registration
 * form's Department → Batch → Section dropdowns (Phase 2a, A5).
 * Public config, no account needed. Returns empty lists when nothing
 * is configured — the form renders its empty state from that, never
 * from invented options.
 */
export const getAcademicOptions = createServerFn({ method: "GET" }).handler(
  async (): Promise<AcademicOptions> => {
    const { getAcademicOptions: readOptions } = await import(
      "./academic-options.server.ts"
    );
    return readOptions();
  },
);

/**
 * Submit the registration as ONE multipart FormData (all fields + both
 * ID images). The ordering-sensitive core lives in
 * `./submit-registration.server.ts` (`processRegistrationSubmission`) —
 * images are validated before the account is created, and a storage
 * failure after the account exists is compensated by deleting the
 * just-created user row, so a genuine image-validation failure creates
 * no account and a storage failure leaves no partial registration.
 * See that module for the full order + testability note.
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
    const frontBytes = Buffer.from(await data.front.arrayBuffer());
    const backBytes = Buffer.from(await data.back.arrayBuffer());
    const { processRegistrationSubmission } = await import(
      "./submit-registration.server.ts"
    );
    return processRegistrationSubmission(
      {
        fields: data.fields,
        front: { bytes: frontBytes, mimeType: data.front.type },
        back: { bytes: backBytes, mimeType: data.back.type },
        ip,
      },
      {},
    );
  });

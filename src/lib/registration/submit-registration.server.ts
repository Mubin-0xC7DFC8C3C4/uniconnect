/**
 * Registration submission core (server-only).
 *
 * `processRegistrationSubmission` is the ordering-sensitive core of the
 * `submitRegistration` server function, extracted here (a server-only
 * module with only relative imports) so it is unit-testable in plain
 * `node:test` — the `createServerFn` handler in
 * `./registration.functions.ts` cannot be imported there (it pulls in
 * the `@/` alias and the framework). The handler dynamically imports
 * this module and delegates to it.
 *
 * `toFailure` here mirrors the one in `./registration.functions.ts`
 * (same mapping: domain error with code+status, ZodError ->
 * INVALID_INPUT 400, anything else re-thrown). It is duplicated rather
 * than imported because this module must stay free of the framework /
 * `@/` imports that the `.functions.ts` file carries. Keep the two in
 * sync.
 */
import type { RegisterFnResult } from "./registration.functions.ts";

/**
 * ORDER (2026-11-29, registration-workflow redesign; student activation
 * removed 2026-11-30, restored 2026-11-30 by owner brief §3 — see
 * migrations/0020; re-registration OTP-GATED 2026-12-02 by owner
 * decision H1 — see migrations/0021; plain-form re-registration
 * allowed 2026-12-11 ~15:42 by owner decision, superseding the OTP
 * gate for the SUBMIT step): the ID images are validated BEFORE the
 * account is created, and the account + images are created atomically
 * from the applicant's point of view — there is NO OTP at fresh
 * registration (on admin approval the student follows the activation
 * link + OTP path), NO Gemini attempt (Gemini is permanently out of
 * scope; content verification is manual university review), and NO
 * status token. A RE-registration (same email as a rejected
 * application) re-opens the application on the same user row — with
 * the single-use token from the OTP step when one is presented
 * (`fields.reregistrationToken` — `registerStudent` consumes it
 * atomically), or WITHOUT one from the plain form (owner decision
 * 2026-12-11); that gate lives in `register.server.ts`, so this module
 * passes `fields` through unchanged.
 * failure (wrong type, too large, empty, front == back) therefore creates
 * NO account. A storage failure after the account was created is COMPENSATED
 * by deleting the just-created user row (FK cascades remove the profile,
 * request and account), so the applicant simply re-submits the form — no
 * partial registration, no recovery page, no way to be stranded with an
 * account that has no photos. That compensation applies ONLY to a fresh
 * registration: a RE-registration (registerStudent returned
 * `reRegistered: true`) re-opens a previously rejected application whose
 * history must be preserved, so on upload failure its user/profile/new
 * request rows are left intact and the error is surfaced for an upload
 * retry — deleting the user would destroy the preserved rejection
 * history. NOTE (open gap, 0020): a re-registration left pending without
 * photos cannot yet be resumed by re-submitting the form — the pending
 * application still 409s as a duplicate — so a failed upload after a
 * re-registration needs a document-recovery/resume path (no such path
 * exists yet; see the 0020 report).
 */
/** Domain error carried by a server-only implementation (`code` + `status`). */
type ServerFnFailure = {
  ok: false;
  code: string;
  status: number;
  message: string;
};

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
  // Not a domain failure — let the caller surface it as a 500.
  throw err;
}

export type SubmitRegistrationDeps = {
  registerStudent?: typeof import("./register.server").registerStudent;
  uploadIdDocuments?: typeof import("./register.server").uploadIdDocuments;
  validateIdImage?: typeof import("./register.server").validateIdImage;
  deleteUser?: typeof import("./register.server").deleteUser;
};

export type SubmitRegistrationInput = {
  fields: Record<string, string>;
  front: { bytes: Buffer; mimeType: string };
  back: { bytes: Buffer; mimeType: string };
  ip: string;
};

/**
 * The registration core, extracted from the `submitRegistration` handler
 * so the ordering is unit-testable (the handler itself is a framework
 * `createServerFn` and cannot be invoked directly in `node:test`).
 * `deps` overrides the real implementations — tests inject fakes/spies
 * to prove that a validation failure creates no account and that an
 * upload failure leaves no account behind. Production passes no deps
 * and the real modules are dynamically imported (this file is
 * client-importable, so server-only modules must never be statically
 * imported here).
 */
export async function processRegistrationSubmission(
  input: SubmitRegistrationInput,
  deps: SubmitRegistrationDeps = {},
): Promise<RegisterFnResult> {
  const registerServer = await import("./register.server.ts");
  const registerStudent = deps.registerStudent ?? registerServer.registerStudent;
  const uploadIdDocuments =
    deps.uploadIdDocuments ?? registerServer.uploadIdDocuments;
  const validateIdImage = deps.validateIdImage ?? registerServer.validateIdImage;
  const deleteUser = deps.deleteUser ?? registerServer.deleteUser;
  // 1. Validate BOTH images BEFORE creating any account. A failure here
  // is a plain 400 — no user row, no verification request, no OTP.
  // (`uploadIdDocuments` re-validates below; this early check is what
  // keeps a bad image from creating a partial registration.)
  try {
    const frontChecked = validateIdImage(input.front);
    const backChecked = validateIdImage(input.back);
    if (frontChecked.sha256 === backChecked.sha256) {
      throw new registerServer.RegistrationError(
        registerServer.ID_CARD_SAME_IMAGE,
        400,
        "The front and back images must be different photos",
      );
    }
  } catch (err) {
    return toFailure(err);
  }
  // 2. Create the account (duplicates + field validation inside).
  // `reRegistered` marks a re-opened rejected application — its history
  // must be preserved (see step 3).
  let registered: {
    userId: string;
    verificationRequestId: string;
    reRegistered?: boolean;
  };
  try {
    registered = await registerStudent(input.fields);
  } catch (err) {
    return toFailure(err);
  }
  // 3. Store both images. A failure here is COMPENSATED for a FRESH
  // registration: the just-created user row is deleted (FK cascades
  // remove the profile, request and credential account), so the
  // applicant simply re-submits the form instead of being stranded
  // with an account that has no photos. The storage error is returned
  // honestly; the compensation itself is best-effort and logged if it
  // fails (a stranded account would then need an admin to remove it —
  // it can never be approved without photos, and the duplicate guard
  // would block re-registration, so a failed compensation is logged
  // loudly, never silently). For a RE-registration the compensation
  // must NOT run: deleting the user would destroy the preserved
  // rejection history. The user/profile/new-request rows are left
  // intact and the error is surfaced so the applicant can retry the
  // upload (a document-recovery/resume path is still an open gap —
  // see the header note).
  try {
    await uploadIdDocuments({
      userId: registered.userId,
      verificationRequestId: registered.verificationRequestId,
      front: input.front,
      back: input.back,
    });
  } catch (err) {
    const failure = toFailure(err);
    if (registered.reRegistered) {
      console.error(
        "[registration] ID upload failed for a RE-registered user",
        registered.userId,
        "— user/profile/new-request rows left intact (history is preserved); the applicant must retry the upload, the account was NOT deleted.",
        err,
      );
      return failure;
    }
    try {
      await deleteUser(registered.userId);
    } catch (compErr) {
      console.error(
        "[registration] COMPENSATION FAILED: could not delete user",
        registered.userId,
        "after a failed ID upload — the account exists without photos and re-registration is blocked by the duplicate guard; an admin must remove it.",
        compErr,
      );
    }
    return failure;
  }
  return {
    ok: true,
    userId: registered.userId,
    verificationRequestId: registered.verificationRequestId,
    status: "pending_review",
  };
}

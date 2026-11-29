/**
 * Pure input parsing / normalisation for the registration, verification-
 * status and password-reset server functions.
 *
 * Dependency-free on purpose (mirrors `src/lib/admin/review-decisions.ts`):
 * the `createServerFn` validators in `./registration.functions.ts` and
 * `../auth/password-reset.functions.ts` run these on the CLIENT (before
 * sending) as well as on the server, and the `node:test` suites import this
 * module directly. Nothing here touches the database, the network, or any
 * framework — it only shapes and checks what the caller sent.
 *
 * Full business validation still lives server-side: the Zod registration
 * schema + magic-byte image checks in `./register.server.ts`, the OTP rules
 * in `../auth/password-reset.server.ts`. These parsers only reject input
 * that is structurally unusable before it ever reaches those layers.
 *
 * The file-size gate below is part of that: `File.size` is known without
 * reading a byte, so an oversized upload is rejected HERE — before the
 * handler buffers the whole file into memory (`arrayBuffer()`) and before
 * the server-side 5 MB check in `register.server.ts` ever runs. Without
 * it, a multi-hundred-MB upload would be fully buffered first (Stream C).
 *
 * HONEST LIMIT (Wave 1 fix 18): this gate prevents only the handler's
 * own `arrayBuffer()` step. The framework parses the multipart body
 * BEFORE this validator runs, so an oversized upload has already been
 * received and buffered by the platform by the time the gate sees it.
 * The real fix for that is a platform-level body limit, which is a
 * deploy-time setting — no such limit is claimed or configured here.
 */

import { assertIdImageFileSize } from "../workers-compat.ts";

/**
 * Password length policy (Stream D, S-12). Minimum 8 stays; maximum 128 is
 * new — previously an extremely long password was accepted into scrypt +
 * transport. scrypt cost is length-independent, so the impact was bounded
 * to transport/memory, but the cap closes it at every password-accepting
 * entrypoint this module validates: registration (`parseRegistrationFormData`,
 * the validator for `submitRegistration`, run on the client AND the server)
 * and password reset (`normalizeVerifyResetInput`, the validator for
 * `verifyAndResetPassword`). NOTE: the server-side Zod schema in
 * `register.server.ts` (`step2Schema`) and the direct check in
 * `password-reset.server.ts` (`verifyAndReset`) still enforce min-8 only —
 * the cap holds end-to-end because the function-layer validators run on
 * the server before either handler, but mirroring the cap into those
 * schemas is a defence-in-depth follow-up for the owning stream.
 */
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

/**
 * Enforce the password length policy. Throws `Error("INVALID_INPUT: …")`
 * like every other parser in this file. `label` keeps the reset flow's
 * existing "new password" wording.
 */
export function assertPasswordLength(password: string, label = "password"): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`INVALID_INPUT: the ${label} must be at least 8 characters.`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`INVALID_INPUT: the ${label} must be at most 128 characters.`);
  }
}

/** A structurally parsed registration submission (fields + both ID files). */
export type ParsedRegistrationForm = {
  fields: Record<string, string>;
  front: File;
  back: File;
};

const REGISTRATION_TEXT_FIELDS = [
  "fullName",
  "studentId",
  "phone",
  "personalEmail",
  "password",
  "confirmPassword",
] as const;

/**
 * Parse a registration `FormData` (one multipart submit: Step 1 + Step 2
 * fields plus the front/back ID images). Throws `Error("INVALID_INPUT: …")`
 * when a required field is missing/empty or an ID image is not a `File`.
 * Does NOT validate values — the server-side Zod schema does that.
 */
export function parseRegistrationFormData(data: unknown): ParsedRegistrationForm {
  if (typeof FormData === "undefined" || !(data instanceof FormData)) {
    throw new Error("INVALID_INPUT: registration data must be FormData.");
  }
  const fields: Record<string, string> = {};
  for (const name of REGISTRATION_TEXT_FIELDS) {
    const value = data.get(name);
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`INVALID_INPUT: ${name} is required.`);
    }
    fields[name] = value;
  }
  // Password length policy (Stream D, S-12): min 8, max 128 — enforced
  // here, before the handler buffers images or hashes anything.
  assertPasswordLength(fields.password);
  assertPasswordLength(fields.confirmPassword, "confirm password");
  // Optional Step 1 fields, passed through when the frontend collects them.
  for (const name of ["department", "batch"] as const) {
    const value = data.get(name);
    if (typeof value === "string" && value.trim() !== "") fields[name] = value;
  }
  // Gemini consent (2026-11-29): an explicit opt-in checkbox on the
  // registration form. Optional — absent/unchecked means "false"
  // (registration still proceeds; verification is then manual).
  // Stored as the string "true"/"false" in `fields`; the server-side
  // schema (`register.server.ts`) parses it to a boolean.
  const geminiConsent = data.get("geminiConsent");
  fields.geminiConsent =
    typeof geminiConsent === "string" && geminiConsent.trim().toLowerCase() === "true"
      ? "true"
      : "false";
  const front = data.get("idFront");
  const back = data.get("idBack");
  if (!(front instanceof File)) {
    throw new Error("INVALID_INPUT: idFront must be an uploaded file.");
  }
  if (!(back instanceof File)) {
    throw new Error("INVALID_INPUT: idBack must be an uploaded file.");
  }
  // Reject oversized images BEFORE the handler buffers them (Stream B):
  // `File.size` is metadata, while the handler's `arrayBuffer()` would
  // hold the whole file in Worker memory first. The same 5 MiB cap is
  // re-checked server-side by `validateIdImage` (magic bytes + size).
  // NOTE (Wave 1 fix 18): this only skips the handler's own buffering —
  // the framework has already parsed the multipart body before this
  // validator runs, so a platform-level body limit (deploy-time) is the
  // real fix for oversized uploads; none is claimed here.
  assertIdImageFileSize(front);
  assertIdImageFileSize(back);
  return { fields, front, back };
}

/** A structurally parsed resubmission (corrected Step 1 + both ID files). */
export type ParsedResubmitForm = {
  previousRequestId: string;
  fullName: string;
  studentId: string;
  department?: string;
  batch?: string;
  /** Explicit Gemini consent from the resubmit form (default false). */
  geminiConsent: boolean;
  front: File;
  back: File;
};

/**
 * Parse a resubmission `FormData` (previous request id, corrected Step 1
 * fields, front/back ID images). Throws `Error("INVALID_INPUT: …")` when
 * a required field is missing/empty or an ID image is not a `File`.
 * Does NOT validate values — the server-side Zod schema in
 * `./resubmit.server.ts` does that. Mirrors `parseRegistrationFormData`,
 * including the pre-buffering file-size gate.
 */
export function parseResubmitFormData(data: unknown): ParsedResubmitForm {
  if (typeof FormData === "undefined" || !(data instanceof FormData)) {
    throw new Error("INVALID_INPUT: resubmit data must be FormData.");
  }
  const previousRequestId = data.get("previousRequestId");
  if (typeof previousRequestId !== "string" || previousRequestId.trim() === "") {
    throw new Error("INVALID_INPUT: previousRequestId is required.");
  }
  const fullName = data.get("fullName");
  if (typeof fullName !== "string" || fullName.trim() === "") {
    throw new Error("INVALID_INPUT: fullName is required.");
  }
  const studentId = data.get("studentId");
  if (typeof studentId !== "string" || studentId.trim() === "") {
    throw new Error("INVALID_INPUT: studentId is required.");
  }
  // Gemini consent (2026-11-29): same opt-in checkbox as registration.
  // Absent/unchecked means false — the resubmission still proceeds and
  // verification is manual.
  const geminiConsent = data.get("geminiConsent");
  const parsed: ParsedResubmitForm = {
    previousRequestId: previousRequestId.trim(),
    fullName: fullName.trim(),
    studentId: studentId.trim(),
    geminiConsent:
      typeof geminiConsent === "string" && geminiConsent.trim().toLowerCase() === "true",
    front: undefined as unknown as File,
    back: undefined as unknown as File,
  };
  for (const name of ["department", "batch"] as const) {
    const value = data.get(name);
    if (typeof value === "string" && value.trim() !== "") parsed[name] = value.trim();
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
  parsed.front = front;
  parsed.back = back;
  return parsed;
}

/** A status token as sent by the browser: 43-char base64url, no whitespace. */
export function normalizeStatusTokenInput(data: unknown): { token: string } {
  const input = (data ?? {}) as Record<string, unknown>;
  const token = typeof input.token === "string" ? input.token.trim() : "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error("INVALID_INPUT: status token is required.");
  }
  return { token };
}

/** Normalised password-reset request input (email only). */
export function normalizeRequestResetInput(data: unknown): { email: string } {
  const input = (data ?? {}) as Record<string, unknown>;
  const email =
    typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("INVALID_INPUT: a valid email address is required.");
  }
  return { email };
}

/** UI-facing verification state derived from backend status fields. */
export type VerificationState = "pending" | "approved" | "rejected";

/**
 * Normalised verification state derived from the backend's status fields.
 * Pure string matching, dependency-free on purpose: the `node:test` suite
 * imports this module directly, and `src/lib/registration-api.ts` (which
 * imports `@/`-aliased server-function modules, unresolvable under plain
 * `node --test`) re-exports this function for the pages.
 */
export function toVerificationState(response: {
  status: string;
  studentStatus: string;
}): VerificationState {
  const raw = `${response.status} ${response.studentStatus}`.toLowerCase();
  if (/(approved|verified|accepted)/.test(raw)) return "approved";
  if (/(rejected|denied|failed)/.test(raw)) return "rejected";
  return "pending";
}

/** Normalised password-reset verification input. */
export function normalizeVerifyResetInput(data: unknown): {
  email: string;
  code: string;
  newPassword: string;
} {
  const input = (data ?? {}) as Record<string, unknown>;
  const { email } = normalizeRequestResetInput(data);
  const code = typeof input.code === "string" ? input.code.trim() : "";
  if (!/^\d{6}$/.test(code)) {
    throw new Error("INVALID_INPUT: the reset code must be 6 digits.");
  }
  const newPassword =
    typeof input.newPassword === "string" ? input.newPassword : "";
  assertPasswordLength(newPassword, "new password");
  return { email, code, newPassword };
}

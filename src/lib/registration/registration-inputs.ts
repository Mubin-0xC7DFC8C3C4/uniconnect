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
 * The university's departments, as known in the repo (Part 2, owner
 * directive 2026-12-11 ~20:57 +06). The SAME list the faculty sign-up
 * has always used (`FACULTY_DEPARTMENTS` in `src/pages/faculty-signup.ts`)
 * — the departments table has no seed rows and no list endpoint, so
 * both sign-up forms share this one list instead of inventing values.
 * The Registrar confirms the value at review / resolution; a department
 * outside this list can never be typed at sign-up, so a typo can never
 * silently break matching. Do NOT extend this list from a guess — it
 * changes only when the Registrar supplies a new department.
 */
export const UNIVERSITY_DEPARTMENTS = ["CSE", "EEE", "BBA", "English", "Law", "Economics"] as const;

/**
 * Faculty routine short form (Part 2): 2–4 letters with an optional
 * trailing digit (e.g. SAS, New1) — the SAME rule as
 * `FACULTY_SHORT_FORM_RE` in `src/lib/faculty/services/linking.ts`,
 * which is the server source of truth (the admin approval path
 * validates + clash-checks there). This copy exists so the sign-up
 * validators — which run on the client as well as the server — can
 * check the format without importing the server module.
 */
export const FACULTY_SHORT_FORM_RE = /^[A-Za-z]{2,4}\d?$/;

/**
 * Student batch number, as typed at sign-up when the university has
 * not configured academic rows (Part 2): 1–3 digits. Real MU batches
 * in the Autumn 2026 routine are 58–67 (see the academic-structure
 * checklist); the range is deliberately NOT bounded to those values —
 * future batches must stay typable — only the shape is enforced.
 */
export const ACADEMIC_BATCH_RE = /^\d{1,3}$/;

/**
 * Student section, as typed at sign-up when the university has not
 * configured academic rows (Part 2): the section names the routine
 * actually carries. Single letters (A, B) and the combined forms the
 * checklist records (B+I B, C+G C, D+E+F+G F, I+J J), plus the
 * slash-combined labels the routine prints (A/B). The value is
 * upper-cased before this test. The Registrar confirms the value
 * against the configured sections at resolution.
 */
export const ACADEMIC_SECTION_RE = /^[A-Z]([+\/][A-Z])*( [A-Z])?$/;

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
  for (const name of ["department", "batch", "section"] as const) {
    const value = data.get(name);
    if (typeof value === "string" && value.trim() !== "") fields[name] = value;
  }
  // Phase 2a (A5): the applicant's Department + Batch + Section ids,
  // picked from the admin-configured academic rows (dependent
  // dropdowns). All three together or none — the server-side schema +
  // validation in `register.server.ts` / `academic-options.server.ts`
  // refuse a partial or forged selection with a 400.
  for (const name of ["departmentId", "batchId", "sectionId"] as const) {
    const value = data.get(name);
    if (typeof value === "string" && value.trim() !== "") fields[name] = value;
  }
  // OTP-gated re-registration (0021, H1): the single-use token issued by
  // `verifyReregistrationOtp`, passed through when the applicant verified
  // their email first. Absent for a fresh registration; the server-side
  // schema in `register.server.ts` validates it when present.
  const reregistrationToken = data.get("reregistrationToken");
  if (typeof reregistrationToken === "string" && reregistrationToken.trim() !== "") {
    fields.reregistrationToken = reregistrationToken;
  }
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

/** Normalised re-registration OTP verification input (email + 6-digit code). */
export function normalizeVerifyReregistrationInput(data: unknown): {
  email: string;
  code: string;
} {
  const input = (data ?? {}) as Record<string, unknown>;
  const { email } = normalizeRequestResetInput(data);
  const code = typeof input.code === "string" ? input.code.trim() : "";
  if (!/^\d{6}$/.test(code)) {
    throw new Error("INVALID_INPUT: the verification code must be 6 digits.");
  }
  return { email, code };
}

/** Normalised faculty re-registration submit input (P-10 / 0029). */
export function normalizeSubmitFacultyReregistrationInput(data: unknown): {
  email: string;
  token: string;
  fullName: string;
  designation: string;
  department: string;
  phone: string | null;
  password: string;
  /** Applicant-supplied routine short form, upper-cased (Part 2); null when not supplied. */
  shortForm: string | null;
} {
  const input = (data ?? {}) as Record<string, unknown>;
  const { email } = normalizeRequestResetInput(data);
  const token = typeof input.token === "string" ? input.token.trim() : "";
  if (!token) throw new Error("INVALID_INPUT: a re-registration token is required.");
  const str = (key: string): string =>
    typeof input[key] === "string" ? (input[key] as string).trim() : "";
  const fullName = str("fullName");
  const designation = str("designation");
  const department = str("department");
  const phone = str("phone") || null;
  const password = typeof input.password === "string" ? input.password : "";
  // Part 2: the optional routine short form, validated here exactly
  // as the server validates it (`resolveShortForm` in the faculty
  // linking module) — a malformed value is a 400, never stored.
  const shortFormRaw = str("shortForm");
  const shortForm = shortFormRaw === "" ? null : shortFormRaw.toUpperCase();
  if (shortForm !== null && !FACULTY_SHORT_FORM_RE.test(shortForm)) {
    throw new Error(
      "INVALID_INPUT: the routine short form must be 2–4 letters with an optional trailing digit.",
    );
  }
  if (fullName.length < 2 || fullName.length > 120) {
    throw new Error("INVALID_INPUT: full name must be 2–120 characters.");
  }
  if (!designation || designation.length > 100) {
    throw new Error("INVALID_INPUT: designation is required (max 100 characters).");
  }
  if (!department || department.length > 100) {
    throw new Error("INVALID_INPUT: department is required (max 100 characters).");
  }
  if (phone !== null && phone.length > 30) {
    throw new Error("INVALID_INPUT: phone must be at most 30 characters.");
  }
  assertPasswordLength(password, "password");
  return { email, token, fullName, designation, department, phone, password, shortForm };
}

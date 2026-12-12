/**
 * Faculty sign-up tab logic (unified sign-up, 2026-12-05).
 *
 * Pure, dependency-free validation + request-body builder for the Faculty
 * tab on /register, so it can be unit-tested without rendering React.
 * The tab posts to the existing faculty registration endpoint
 * POST /api/faculty/faculty/register (see `src/pages/faculty/faculty-api.ts`)
 * — no new backend functionality was needed.
 *
 * DESIGNATION DECISION (coordinator, 2026-12-05): the owner spec excludes
 * a Designation field from the Faculty tab, but the backend
 * `registerFaculty` requires `designation` (NOT NULL, migrations/
 * 0015_faculty.sql:39). The tab therefore sends a fixed default
 * designation of "Faculty" and the admin queue will show "Faculty".
 * Alternatives NOT taken: adding the field (contradicts the owner spec),
 * or making designation optional server-side via a migration (needs
 * owner approval — not requested here).
 *
 * Departments: the departments table has no seed rows and no list
 * endpoint, so the six values are hardcoded here (they pass through to
 * the backend verbatim as free text).
 *
 * Part 2: the department list is shared with the STUDENT sign-up
 * (`UNIVERSITY_DEPARTMENTS` in
 * `@/lib/registration/registration-inputs`) — one list for the whole
 * university, not one per role. `FACULTY_DEPARTMENTS` stays exported
 * under its old name so existing imports keep working.
 */

import { UNIVERSITY_DEPARTMENTS } from "../lib/registration/registration-inputs.ts";

export const FACULTY_DEPARTMENTS = UNIVERSITY_DEPARTMENTS;

export type FacultyDepartment = (typeof FACULTY_DEPARTMENTS)[number];

/** Fixed designation sent because the backend requires one (see header). */
export const FACULTY_DEFAULT_DESIGNATION = "Faculty";

export interface FacultySignupInput {
  fullName: string;
  department: string;
  phone: string;
  email: string;
  password: string;
  confirmPassword: string;
}

export type FacultySignupErrors = Record<string, string>;

/** Same shape as `isEmail` in `src/lib/format.ts`, kept local so this module stays dependency-free. */
function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export function validateFacultySignup(input: FacultySignupInput): FacultySignupErrors {
  const next: FacultySignupErrors = {};
  const fullName = input.fullName.trim();
  if (!fullName) {
    next.fullName = "Enter your full name.";
  } else if (fullName.length < 2 || fullName.length > 120) {
    next.fullName = "Full name must be between 2 and 120 characters.";
  }
  if (!input.department) {
    next.department = "Select your department.";
  } else if (!(FACULTY_DEPARTMENTS as readonly string[]).includes(input.department)) {
    next.department = "Select your department.";
  }
  // Phone is optional; any non-empty string is accepted, no format check
  // (mirrors the backend, which only enforces a 30-char maximum).
  if (input.phone.trim().length > 30) {
    next.phone = "Phone number must be at most 30 characters.";
  }
  const email = input.email.trim();
  if (!email) {
    next.email = "Enter your email address.";
  } else if (!isEmail(email)) {
    next.email = "Enter a valid email address.";
  }
  if (!input.password) {
    next.password = "Enter a password.";
  } else if (input.password.length < 8 || input.password.length > 128) {
    next.password = "Password must be between 8 and 128 characters.";
  }
  if (input.confirmPassword !== input.password) {
    next.confirmPassword = "Passwords do not match.";
  }
  return next;
}

export interface FacultyRegisterBody {
  fullName: string;
  email: string;
  password: string;
  designation: string;
  department: string;
  phone?: string;
}

/**
 * Builds the exact JSON body for POST /api/faculty/faculty/register.
 * `phone` is omitted when empty; `designation` is always the fixed
 * default (see header note). No routine short form is collected at
 * sign-up (owner directive 2026-12-12) — the admin assigns one at
 * approval; the backend column/handling is unchanged.
 */
export function buildFacultyRegisterBody(input: FacultySignupInput): FacultyRegisterBody {
  const phone = input.phone.trim();
  return {
    fullName: input.fullName.trim(),
    email: input.email.trim().toLowerCase(),
    password: input.password,
    designation: FACULTY_DEFAULT_DESIGNATION,
    department: input.department,
    ...(phone ? { phone } : {}),
  };
}

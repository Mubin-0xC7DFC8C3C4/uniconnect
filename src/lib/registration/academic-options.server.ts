/**
 * Student academic selection (Phase 2a: A5, A6).
 *
 * The DB-backed option lists for the registration form's dependent
 * dropdowns (Department → Batch → Section) and the server-side
 * validation of a submitted selection. Uses only relative imports so
 * `node:test` can import it directly (same rule as
 * `./register.server.ts`); the server-function wrapper lives in
 * `./registration.functions.ts` and dynamically imports this module.
 *
 * Rules:
 * - Options come ONLY from the admin-configured academic rows
 *   (`departments → programs → batches → sections`). No invented
 *   options, no free-text fallback: when no departments exist the
 *   lists are empty and the form shows its empty state.
 * - Validation is structural AND relational: the section must belong
 *   to the batch, and the batch's program must belong to the selected
 *   department. A forged/unknown id, a section from another batch, or
 *   a batch from another department is a 400 and creates no account.
 * - Selection is optional at the server: when the applicant submits
 *   none of the three ids, registration proceeds without one (the
 *   admin completes it at review, or the student supplies it on
 *   re-registration). When ANY of the three is present, ALL THREE are
 *   required and must validate together — a partial selection is a
 *   400, never silently completed.
 * - PENDING free-text selection (Part 2, owner directive 2026-12-11):
 *   when the university has NOT configured academic rows, the form
 *   collects Department + Batch + Section as validated free text
 *   (department from the repo's list, batch 1–3 digits, section in
 *   the routine's label shape). It is stored on the APPLICATION
 *   record as `{departmentName, batchNo, sectionName, pending: true}`
 *   — no ids, so every existing consumer reads it as "no selection"
 *   and nothing enrols from it until `resolvePendingAcademicSelection`
 *   matches it against the configured rows (naming the unmatched
 *   part) and `readOrResolveAcademicSelection` persists the resolved
 *   shape. Enrollment stays authoritative; the pending values are
 *   only the INITIAL values that make matching automatic.
 * - The resolved selection is stored on the APPLICATION record
 *   (`verification_requests.academic_selection`, migration 0027) —
 *   never on `student_profiles` (no `batch_id` / `section_id` profile
 *   columns exist; 0023 stays dropped per A5). Enrollments remain the
 *   authoritative identity; the approval transaction creates them
 *   from this selection.
 */
import { getSql } from "../db.ts";
import { RegistrationError, type DbPort } from "./register.server.ts";
import {
  ACADEMIC_BATCH_RE,
  ACADEMIC_SECTION_RE,
  UNIVERSITY_DEPARTMENTS,
} from "./registration-inputs.ts";

export interface AcademicDepartmentOption {
  id: string;
  name: string;
  code: string;
}
export interface AcademicProgramOption {
  id: string;
  departmentId: string;
  name: string;
  code: string;
}
export interface AcademicBatchOption {
  id: string;
  programId: string;
  batchNo: number;
  name: string;
}
export interface AcademicSectionOption {
  id: string;
  batchId: string;
  name: string;
}

export interface AcademicOptions {
  departments: AcademicDepartmentOption[];
  programs: AcademicProgramOption[];
  batches: AcademicBatchOption[];
  sections: AcademicSectionOption[];
  /**
   * True only when at least one COMPLETE department → programme →
   * batch → section chain exists, so the dependent dropdowns can
   * actually be completed. A partial seed (e.g. departments with no
   * batches, or batches with no sections) is NOT configured: the
   * sign-up form and the completion prompt must fall back to the
   * free-text / "not set up yet" path instead of offering a dead
   * dropdown that can never submit. Once the structure is seeded the
   * note disappears and the dropdowns take over.
   */
  configured: boolean;
}

/**
 * The `configured` predicate over already-read option lists: some
 * section whose batch's programme belongs to a listed department.
 * Pure, so the partial-seed cases are unit-testable without a DB.
 */
export function isAcademicConfigured(
  options: Pick<AcademicOptions, "departments" | "programs" | "batches" | "sections">,
): boolean {
  const departmentIds = new Set(options.departments.map((d) => d.id));
  const programDepartment = new Map(options.programs.map((p) => [p.id, p.departmentId]));
  const batchProgram = new Map(options.batches.map((b) => [b.id, b.programId]));
  return options.sections.some((section) => {
    const programId = batchProgram.get(section.batchId);
    if (!programId) return false;
    const departmentId = programDepartment.get(programId);
    return departmentId !== undefined && departmentIds.has(departmentId);
  });
}

/**
 * Typed read over the non-generic `DbPort.query` (register.server.ts:223).
 */
async function queryRows<T extends Record<string, unknown>>(
  port: DbPort,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  return (await port.query(text, params)) as T[];
}

/**
 * Read the configured academic structure (public config, not personal
 * data — the registration form needs it before any account exists).
 * Returns empty lists when nothing is configured; callers render the
 * empty state from that, never from invented rows.
 */
export async function getAcademicOptions(
  db?: DbPort,
): Promise<AcademicOptions> {
  const port: DbPort = db ?? {
    query: async (text, params = []) => {
      const sql = await getSql();
      return sql.query(text, params);
    },
  };
  const [departments, programs, batches, sections] = await Promise.all([
    queryRows<{ id: string; name: string; code: string }>(
      port,
      `select id, name, code from departments order by name`,
    ),
    queryRows<{ id: string; department_id: string; name: string; code: string }>(
      port,
      `select id, department_id, name, code from programs order by name`,
    ),
    queryRows<{ id: string; program_id: string; batch_no: number; name: string }>(
      port,
      `select id, program_id, batch_no, name from batches order by batch_no`,
    ),
    queryRows<{ id: string; batch_id: string; name: string }>(
      port,
      `select id, batch_id, name from sections order by name`,
    ),
  ]);
  const options = {
    departments: departments.map((d) => ({ id: String(d.id), name: String(d.name), code: String(d.code) })),
    programs: programs.map((p) => ({ id: String(p.id), departmentId: String(p.department_id), name: String(p.name), code: String(p.code) })),
    batches: batches.map((b) => ({
      id: String(b.id),
      programId: String(b.program_id),
      batchNo: typeof b.batch_no === "number" ? b.batch_no : Number(b.batch_no),
      name: String(b.name),
    })),
    sections: sections.map((s) => ({ id: String(s.id), batchId: String(s.batch_id), name: String(s.name) })),
  };
  return { ...options, configured: isAcademicConfigured(options) };
}

export interface AcademicSelection {
  departmentId: string;
  batchId: string;
  sectionId: string;
}

export interface AcademicSelectionResolved extends AcademicSelection {
  programId: string;
  departmentName: string;
  batchNo: number;
  batchName: string;
  sectionName: string;
}

export const INVALID_ACADEMIC_SELECTION = "INVALID_ACADEMIC_SELECTION";

/**
 * Pull a (possibly partial) selection out of a registration input.
 * Returns null when none of the three ids was submitted. Throws 400
 * when only some were submitted — a partial selection is never
 * silently completed.
 */
export function parseAcademicSelection(input: {
  departmentId?: string | null;
  batchId?: string | null;
  sectionId?: string | null;
}): AcademicSelection | null {
  const departmentId = input.departmentId?.trim() || null;
  const batchId = input.batchId?.trim() || null;
  const sectionId = input.sectionId?.trim() || null;
  if (!departmentId && !batchId && !sectionId) return null;
  if (!departmentId || !batchId || !sectionId) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      "Select a department, batch and section together.",
    );
  }
  return { departmentId, batchId, sectionId };
}

/**
 * Validate a submitted selection against the configured academic
 * rows, inside the caller's transaction (read-only). Forged ids,
 * a section from another batch, and a batch from another department
 * are all the same 400 with a message naming the broken relation —
 * the academic structure is public admin config, not personal data,
 * so naming the relation leaks nothing.
 */
export async function validateAcademicSelection(
  db: DbPort,
  selection: AcademicSelection,
): Promise<AcademicSelectionResolved> {
  const departments = await queryRows<{ id: string; name: string }>(
    db,
    `select id, name from departments where id = $1 limit 1`,
    [selection.departmentId],
  );
  const department = departments[0];
  if (!department) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      "The selected department does not exist.",
    );
  }
  const batches = await queryRows<{
    id: string;
    program_id: string;
    batch_no: number;
    name: string;
    department_id: string;
  }>(
    db,
    `select b.id, b.program_id, b.batch_no, b.name, p.department_id
       from batches b join programs p on p.id = b.program_id
      where b.id = $1 limit 1`,
    [selection.batchId],
  );
  const batch = batches[0];
  if (!batch) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      "The selected batch does not exist.",
    );
  }
  if (String(batch.department_id) !== selection.departmentId) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      "The selected batch does not belong to the selected department.",
    );
  }
  const sections = await queryRows<{ id: string; batch_id: string; name: string }>(
    db,
    `select id, batch_id, name from sections where id = $1 limit 1`,
    [selection.sectionId],
  );
  const section = sections[0];
  if (!section) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      "The selected section does not exist.",
    );
  }
  if (String(section.batch_id) !== selection.batchId) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      "The selected section does not belong to the selected batch.",
    );
  }
  return {
    departmentId: selection.departmentId,
    batchId: selection.batchId,
    sectionId: selection.sectionId,
    programId: String(batch.program_id),
    departmentName: String(department.name),
    batchNo: typeof batch.batch_no === "number" ? batch.batch_no : Number(batch.batch_no),
    batchName: String(batch.name),
    sectionName: String(section.name),
  };
}

/** The JSON stored on `verification_requests.academic_selection` (0027). */
export function academicSelectionJson(
  resolved: AcademicSelectionResolved,
): Record<string, string | number> {
  return {
    departmentId: resolved.departmentId,
    batchId: resolved.batchId,
    sectionId: resolved.sectionId,
    departmentName: resolved.departmentName,
    batchNo: resolved.batchNo,
    batchName: resolved.batchName,
    sectionName: resolved.sectionName,
  };
}

/** Parse the stored `academic_selection` jsonb back into a typed value (null when none was collected). */
export function parseStoredAcademicSelection(
  value: unknown,
): (AcademicSelectionResolved & { batchLabel: string }) | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.departmentId !== "string" ||
    typeof v.batchId !== "string" ||
    typeof v.sectionId !== "string"
  ) {
    return null;
  }
  return {
    departmentId: v.departmentId,
    batchId: v.batchId,
    sectionId: v.sectionId,
    programId: typeof v.programId === "string" ? v.programId : "",
    departmentName: typeof v.departmentName === "string" ? v.departmentName : "",
    batchNo: typeof v.batchNo === "number" ? v.batchNo : Number(v.batchNo ?? NaN),
    batchName: typeof v.batchName === "string" ? v.batchName : "",
    sectionName: typeof v.sectionName === "string" ? v.sectionName : "",
    batchLabel:
      typeof v.batchNo === "number"
        ? `${v.batchNo} ${typeof v.sectionName === "string" ? v.sectionName : ""}`.trim()
        : "",
  };
}

// ── Pending free-text selection (Part 2, owner directive 2026-12-11) ────────

/**
 * A Department + Batch + Section collected at sign-up while the
 * university has NOT configured academic rows yet, so there are no ids
 * to store. The three values are the applicant's own words — the
 * Registrar confirms them against the configured rows at resolution
 * (`resolvePendingAcademicSelection`), never guessed.
 *
 * Stored on the SAME `verification_requests.academic_selection` jsonb
 * column as the resolved shape, but WITHOUT ids and WITH `pending:
 * true` — so `parseStoredAcademicSelection` reads it as "no selection"
 * (null) and no existing consumer can mistake it for a resolved
 * selection or invent an enrollment from it. Only the helpers below
 * read the pending shape.
 */
export interface PendingAcademicSelection {
  departmentName: string;
  batchNo: number;
  sectionName: string;
}

/** The JSON stored for a pending selection (`pending: true`, no ids). */
export function pendingAcademicSelectionJson(
  pending: PendingAcademicSelection,
): Record<string, string | number | boolean> {
  return {
    departmentName: pending.departmentName,
    batchNo: pending.batchNo,
    sectionName: pending.sectionName,
    pending: true,
  };
}

/**
 * Parse the pending shape back out of the stored jsonb (null when the
 * stored value is a resolved selection, `{}`/empty, or anything else).
 * A half-resolved shape (some ids, some display text) parses as
 * neither — it is a data inconsistency, never silently treated as a
 * pending selection.
 */
export function parsePendingAcademicSelection(
  value: unknown,
): PendingAcademicSelection | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.pending !== true) return null;
  if (
    typeof v.departmentId === "string" ||
    typeof v.batchId === "string" ||
    typeof v.sectionId === "string"
  ) {
    return null;
  }
  if (
    typeof v.departmentName !== "string" ||
    typeof v.batchNo !== "number" ||
    typeof v.sectionName !== "string"
  ) {
    return null;
  }
  return {
    departmentName: v.departmentName,
    batchNo: v.batchNo,
    sectionName: v.sectionName,
  };
}

/**
 * Pull a (possibly partial) free-text trio out of a registration
 * input. Returns null when no selection was submitted. Throws 400
 * when the trio is incomplete or a value fails its shape check — a
 * partial or malformed trio is never silently completed and never
 * stored as a pending selection.
 *
 * SECTION-GATED (backward compatibility): `department` / `batch`
 * predate the trio as display-only profile columns, and callers
 * still send them alone — that stays legal and stores no selection
 * (the admin completes it at review, as before). Only a submitted
 * `section` signals a selection attempt: `section` is new, has no
 * display-only use, and a section without its department + batch
 * cannot match anything — so when `section` is present, all three
 * are required. The sign-up form always sends all three together,
 * so the trio is enforced exactly where it is collected.
 *
 * Shape checks (the values the routine actually carries — see
 * `ACADEMIC_BATCH_RE` / `ACADEMIC_SECTION_RE` in
 * `./registration-inputs.ts`):
 * - department must be one of the university's departments as known
 *   in the repo (`UNIVERSITY_DEPARTMENTS`) — a free-typed department
 *   would fail to resolve later ("Computer Science" vs the "CSE"
 *   row), so the form offers the list and the server enforces it;
 * - batch must be 1–3 digits (real batches are 58–67);
 * - section must match the routine's section labels (A, B+I B,
 *   D+E+F+G F, A/B).
 */
export function parsePendingAcademicSelectionInput(input: {
  department?: string | null;
  batch?: string | null;
  section?: string | null;
}): PendingAcademicSelection | null {
  const department = input.department?.trim() || null;
  const batch = input.batch?.trim() || null;
  const section = input.section?.trim() || null;
  if (!section) return null;
  if (!department || !batch) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      "Enter your department, batch and section together.",
    );
  }
  // Department is matched case-insensitively and stored in its
  // canonical list form ("cse" -> "CSE"), so the stored value always
  // resolves against the configured department code/name.
  const departmentCanonical = (UNIVERSITY_DEPARTMENTS as readonly string[]).find(
    (d) => d.toUpperCase() === department.toUpperCase(),
  );
  if (!departmentCanonical) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      "Select your department from the list.",
    );
  }
  if (!ACADEMIC_BATCH_RE.test(batch)) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      "Enter your batch number (for example 60).",
    );
  }
  const sectionName = section.toUpperCase();
  if (!ACADEMIC_SECTION_RE.test(sectionName)) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      "Enter your section (for example A).",
    );
  }
  return { departmentName: departmentCanonical, batchNo: Number(batch), sectionName };
}

/**
 * Resolve a pending free-text selection against the configured
 * academic rows, inside the caller's transaction (read-only):
 * department by code-or-name (case-insensitive, the same rule as the
 * faculty department mapping), then the batch by number under that
 * department's programmes, then the section by name under that batch.
 * A failure names the part that did not match — the admin (or the
 * student, via the completion prompt) then knows exactly what to
 * configure or correct. Nothing is ever invented: an unmatched part
 * throws instead of creating a row.
 */
export async function resolvePendingAcademicSelection(
  db: DbPort,
  pending: PendingAcademicSelection,
): Promise<AcademicSelectionResolved> {
  const departments = await queryRows<{ id: string; name: string }>(
    db,
    `select id, name from departments
      where upper(btrim(code)) = $1 or upper(btrim(name)) = $1 limit 1`,
    [pending.departmentName.trim().toUpperCase()],
  );
  const department = departments[0];
  if (!department) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      `No department "${pending.departmentName}" is set up yet — the university must add it first.`,
    );
  }
  const batches = await queryRows<{
    id: string;
    program_id: string;
    batch_no: number;
    name: string;
  }>(
    db,
    `select b.id, b.program_id, b.batch_no, b.name
       from batches b join programs p on p.id = b.program_id
      where p.department_id = $1 and b.batch_no = $2 limit 1`,
    [department.id, pending.batchNo],
  );
  const batch = batches[0];
  if (!batch) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      `No batch ${pending.batchNo} is set up for ${pending.departmentName} yet — the university must add it first.`,
    );
  }
  const sections = await queryRows<{ id: string; name: string }>(
    db,
    `select id, name from sections
      where batch_id = $1 and upper(btrim(name)) = $2 limit 1`,
    [batch.id, pending.sectionName.trim().toUpperCase()],
  );
  const section = sections[0];
  if (!section) {
    throw new RegistrationError(
      INVALID_ACADEMIC_SELECTION,
      400,
      `No section "${pending.sectionName}" is set up for batch ${pending.batchNo} yet — the university must add it first.`,
    );
  }
  return {
    departmentId: String(department.id),
    batchId: String(batch.id),
    sectionId: String(section.id),
    programId: String(batch.program_id),
    departmentName: String(department.name),
    batchNo: typeof batch.batch_no === "number" ? batch.batch_no : Number(batch.batch_no),
    batchName: String(batch.name),
    sectionName: String(section.name),
  };
}

/**
 * Persist a resolved selection onto the student's LATEST application
 * record, replacing the pending shape with the canonical id shape —
 * the same JSON `registerStudent` stores for a configured sign-up.
 * The pending values are gone once resolved: the resolved row is the
 * single source every consumer reads (approval CTE, pending-placement
 * queue, completion status). Returns false when no application row
 * exists (a data inconsistency, never silently skipped by callers
 * that need the row).
 */
export async function persistResolvedAcademicSelection(
  db: DbPort,
  userId: string,
  resolved: AcademicSelectionResolved,
): Promise<boolean> {
  const updated = await db.query(
    `update verification_requests vr set academic_selection = $2::jsonb
      where vr.id = (select id from verification_requests
                     where user_id = $1 order by submitted_at desc limit 1)
      returning vr.id`,
    [userId, JSON.stringify(academicSelectionJson(resolved))],
  );
  return updated.length > 0;
}

/**
 * Read the student's stored selection, resolving a pending free-text
 * selection in place when one is on file: a resolved selection is
 * returned as-is; a pending one is resolved against the configured
 * rows and the resolved shape is persisted (so the next read is a
 * plain resolved selection); nothing on file returns null. Throws
 * the resolver's 400 when the pending values match no configured
 * rows — the caller reports which part is missing instead of
 * inventing an enrollment.
 */
export async function readOrResolveAcademicSelection(
  db: DbPort,
  userId: string,
): Promise<AcademicSelectionResolved | null> {
  const requests = await queryRows<{ academic_selection: unknown }>(
    db,
    `select academic_selection from verification_requests
      where user_id = $1 order by submitted_at desc limit 1`,
    [userId],
  );
  const stored = requests[0]?.academic_selection ?? null;
  const resolved = parseStoredAcademicSelection(stored);
  if (resolved) return resolved;
  const pending = parsePendingAcademicSelection(stored);
  if (!pending) return null;
  const fresh = await resolvePendingAcademicSelection(db, pending);
  await persistResolvedAcademicSelection(db, userId, fresh);
  return fresh;
}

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
 * - The resolved selection is stored on the APPLICATION record
 *   (`verification_requests.academic_selection`, migration 0027) —
 *   never on `student_profiles` (no `batch_id` / `section_id` profile
 *   columns exist; 0023 stays dropped per A5). Enrollments remain the
 *   authoritative identity; the approval transaction creates them
 *   from this selection.
 */
import { getSql } from "../db.ts";
import { RegistrationError, type DbPort } from "./register.server.ts";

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
  return {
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

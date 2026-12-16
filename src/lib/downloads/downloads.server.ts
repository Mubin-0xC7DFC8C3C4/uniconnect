/**
 * Download server implementations (D10).
 *
 * Authorisation by construction, exactly like the read paths they
 * reuse: each function takes ONLY the authenticated caller's
 * `userId` (from `authMiddleware` in downloads.functions.ts) — there
 * is no studentId / userId / batch / section parameter a client
 * could supply to get someone else's file. Student downloads reuse
 * `getMyRoutineImpl` / `getMyResultsImpl` (which enforce
 * `requireActiveStudent` and read the CURRENT published routine /
 * own published results live on every call — no caching, D12).
 * The faculty download reuses `getMyFacultyRoutine`, whose
 * `requireApprovedFaculty` guard refuses pending / suspended /
 * non-faculty callers; the principal role is resolved from the DB
 * (`resolveHostPrincipalRole`), never assumed.
 *
 * A caller with no student profile at all (unknown id, or a faculty
 * account calling the student download) is refused: the read impls
 * deliberately tolerate a missing profile for shared surfaces, but a
 * personal download must belong to a real student record.
 */
import type { DbPort } from "../registration/register.server.ts";
import { getMyRoutineImpl } from "../routine/student.server.ts";
import { getMyResultsImpl } from "../results/student.server.ts";
import type { FacultyRoutine } from "../faculty/services/routine-read.ts";
import {
  buildFacultyRoutinePdf,
  buildStudentResultPdf,
  buildStudentRoutinePdf,
  type PdfFile,
} from "./documents.ts";
import { bytesToBase64 } from "./pdf.ts";

export type { DbPort };

export interface PdfDownload {
  filename: string;
  contentType: "application/pdf";
  /** File contents, base64-encoded for the server-function response. */
  base64: string;
}

function toDownload(file: PdfFile): PdfDownload {
  return { filename: file.filename, contentType: file.contentType, base64: bytesToBase64(file.bytes) };
}

function requireUserId(userId: string): string {
  const id = typeof userId === "string" ? userId.trim() : "";
  if (!id) throw new Error("UNAUTHORIZED: sign in to download your file.");
  return id;
}

export async function downloadMyRoutinePdfImpl(
  userId: string,
  deps: { db?: DbPort } = {},
): Promise<PdfDownload> {
  const id = requireUserId(userId);
  const data = await getMyRoutineImpl(id, deps);
  if (data.studentId === null && data.name === null) {
    throw new Error("UNAUTHORIZED: no student record exists for this account.");
  }
  return toDownload(buildStudentRoutinePdf(data));
}

export async function downloadMyResultPdfImpl(
  userId: string,
  deps: { db?: DbPort } = {},
): Promise<PdfDownload> {
  const id = requireUserId(userId);
  const data = await getMyResultsImpl(id, deps);
  if (data.studentId === null && data.name === null) {
    throw new Error("UNAUTHORIZED: no student record exists for this account.");
  }
  return toDownload(buildStudentResultPdf(data));
}

export interface FacultyRoutineLoaderDeps {
  /** Test seam: defaults to the real approved-faculty routine read. */
  loadFacultyRoutine?: (userId: string) => Promise<FacultyRoutine>;
}

async function loadMyFacultyRoutine(userId: string): Promise<FacultyRoutine> {
  const [{ createPgDb, resolveHostPrincipalRole }, { getMyFacultyRoutine }, { getSql }] =
    await Promise.all([
      import("../faculty/adapters.ts"),
      import("../faculty/services/routine-read.ts"),
      import("../db.ts"),
    ]);
  const sql = await getSql();
  const role = await resolveHostPrincipalRole(sql, userId);
  // `getMyFacultyRoutine` reads only `deps.db` (plus the guard's
  // profile lookup on the same port); building the full faculty
  // Deps would require the token cipher / Google config for a
  // read-only download, so only the db port is provided.
  const deps = { db: createPgDb() } as Parameters<typeof getMyFacultyRoutine>[0];
  return getMyFacultyRoutine(deps, { userId, role });
}

export async function downloadMyFacultyRoutinePdfImpl(
  userId: string,
  deps: FacultyRoutineLoaderDeps = {},
): Promise<PdfDownload> {
  const id = requireUserId(userId);
  const load = deps.loadFacultyRoutine ?? loadMyFacultyRoutine;
  const data = await load(id);
  return toDownload(buildFacultyRoutinePdf(data));
}

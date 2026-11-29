/**
 * Student ID-image view (server-only).
 *
 * A signed-in student may view their OWN uploaded ID card images — one
 * expiring signed URL per side — through the same guarantees as the admin
 * path (`getIdImageImpl` in `@/lib/admin/review.server`):
 *
 * - Ownership is enforced in SQL: the lookup joins `id_documents` to
 *   `verification_requests` and matches BOTH `vr.user_id` and
 *   `d.user_id` against the session's `userId` (from `authMiddleware`
 *   — never any client-supplied user id). A request id belonging to
 *   another student — or a document row whose owner differs from the
 *   request's owner — returns the SAME generic 404 as a nonexistent
 *   image, so the endpoint is not an existence oracle.
 * - The view is audited BEFORE anything is returned: an
 *   `ID_IMAGE_VIEWED_BY_OWNER` row (actor = the student, target =
 *   the verification request, metadata `{side, file_id}`). A failed
 *   audit write refuses the image, exactly like the admin path.
 * - Only a signed URL is returned (900 s, the shared
 *   `ID_IMAGE_URL_TTL_SECONDS`), with `Cache-Control: no-store, private`.
 *   Bytes / base64 are never returned over this RPC.
 * - Storage unconfigured (or a driver that cannot mint URLs, e.g. the
 *   local dev driver) returns the same unavailable shape the admin path
 *   uses (`signedUrl: null` + `unavailableReason`) — never a faked
 *   success, never a public URL.
 *
 * INPUT is deliberately narrow: verification-request id + side
 * (`front` | `back`) ONLY. There is no storage-key parameter anywhere
 * in this module — a caller cannot ask for an arbitrary object by key.
 *
 * SCHEMA (verified against `migrations/0002_registration.sql`):
 * - verification_requests(id, user_id, status, ...)
 * - id_documents(id, user_id, verification_request_id, side front|back,
 *   storage_key, content_type, byte_size, sha256_hex, uploaded_at)
 * - audit_logs(id, actor_user_id, action, target_user_id, target_type,
 *   target_id, metadata jsonb, ip_address, user_agent, created_at)
 *
 * TESTABILITY: the implementation takes injectable `{ db, storage,
 * setResponseHeader }` deps (same pattern as
 * `./verification-status.server.ts`), so the `node:test` suite drives
 * it with fakes and never needs a live DB or storage. The header
 * setter is injectable because outside a request context (plain
 * `node --test`) TanStack Start's `setResponseHeader` throws ("No
 * StartEvent found in AsyncLocalStorage"); tests inject a recording
 * mock. Production always uses the real setter and FAILS CLOSED: if
 * the header cannot be set, the request errors
 * (`StudentImageHeaderError`, 500) and no signed URL is returned —
 * the header is never best-effort. The admin path calls the real
 * setter unguarded (same fail-closed outcome); this module only adds
 * the injection point for tests.
 */
import type { DbPort } from "./register.server.ts";
export type { DbPort } from "./register.server.ts";
import type { StorageAdapter } from "../storage.server.ts";
import { requireActiveStudent } from "./student-status.server.ts";

export type StudentImageSide = "front" | "back";

export interface GetMyIdImageInput {
  id: string;
  side: StudentImageSide;
}

/**
 * Mirrors the admin `IdImageResult` shape: a signed URL minted after the
 * ownership check + audit row, or null with a reason when the configured
 * storage driver cannot mint one.
 */
export interface StudentIdImageResult {
  fileId: string;
  contentType: string;
  signedUrl: string | null;
  expiresInSeconds: number | null;
  unavailableReason: string | null;
}

/** 404 — generic on purpose: same shape for another student's image and a nonexistent one. */
export class StudentImageNotFoundError extends Error {
  readonly status = 404;
  readonly code = "NOT_FOUND";
  constructor() {
    super("NOT_FOUND: ID image not found for this application.");
    this.name = "StudentImageNotFoundError";
  }
}

/** 400 — the side is not `front` / `back`, or the request id is empty. */
export class StudentImageInvalidInputError extends Error {
  readonly status = 400;
  readonly code = "INVALID_INPUT";
  constructor(message: string) {
    super(`INVALID_INPUT: ${message}`);
    this.name = "StudentImageInvalidInputError";
  }
}

/**
 * 500 — the required `Cache-Control: no-store, private` header could
 * not be set. Fail closed: the request errors and no signed URL is
 * returned. (Surfaced through the wrapper's `toFailure` as a 500
 * failure, since it carries `code` + `status`.)
 */
export class StudentImageHeaderError extends Error {
  readonly status = 500;
  readonly code = "HEADER_UNAVAILABLE";
  constructor() {
    super("HEADER_UNAVAILABLE: response header could not be set.");
    this.name = "StudentImageHeaderError";
  }
}

export interface GetMyIdImageDeps {
  db?: DbPort;
  /**
   * Test/dev storage override. When omitted, the real adapter is resolved
   * from the environment via `getStorage()` (which throws when
   * unconfigured — mapped to the unavailable shape, not a 500).
   */
  storage?: StorageAdapter;
  /**
   * Signed-URL lifetime override (tests only). Defaults to the shared
   * `ID_IMAGE_URL_TTL_SECONDS` (900) from the storage module.
   */
  urlTtlSeconds?: number;
  /**
   * Response-header setter override (tests only). When omitted, the
   * real `setResponseHeader` from `@tanstack/react-start/server` is
   * used. Any failure to set the header fails closed (throws
   * `StudentImageHeaderError`): a production request must never be
   * served without `Cache-Control: no-store, private`.
   */
  setResponseHeader?: (name: string, value: string) => void;
}

async function resolveDb(deps: GetMyIdImageDeps): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return {
    query: async (text, params = []) => sql.query(text, params),
  };
}

/**
 * Set `Cache-Control: no-store, private` via the injected setter
 * (tests) or the real `setResponseHeader` (production). Any failure —
 * import failure, missing request context, a throwing setter — fails
 * closed with `StudentImageHeaderError`: the caller must never see a
 * signed URL without the header.
 */
async function setNoStoreHeader(deps: GetMyIdImageDeps): Promise<void> {
  try {
    const setter =
      deps.setResponseHeader ??
      (await import("@tanstack/react-start/server")).setResponseHeader;
    setter("Cache-Control", "no-store, private");
  } catch {
    throw new StudentImageHeaderError();
  }
}

/**
 * Return a signed URL for one side of the caller's OWN ID card images.
 *
 * @throws `StudentImageInvalidInputError` (400) on a bad side / empty id.
 * @throws `StudentImageNotFoundError` (404) when the request is not the
 *   caller's, the side was never uploaded, or the request does not exist
 *   — all three are indistinguishable to the caller by design.
 * @throws `StudentSuspendedError` (403 `ACCOUNT_SUSPENDED`) when the
 *   caller's CURRENT profile status is `suspended` (SEC-33 live check —
 *   a suspended student keeps a valid session until expiry, so the
 *   check reads the database on every call, after the ownership 404 so
 *   a suspended caller asking for someone else's image still sees the
 *   generic 404, never a 403 that would confirm the image exists).
 * @throws `StudentImageHeaderError` (500) when the required no-store
 *   header cannot be set — fail closed, no URL is returned.
 * A failed audit write throws and refuses the image (same as admin).
 * Storage problems never throw: they surface as `signedUrl: null` with
 * `unavailableReason` set.
 */
export async function getMyIdImageImpl(
  input: GetMyIdImageInput,
  userId: string,
  deps: GetMyIdImageDeps = {},
): Promise<StudentIdImageResult> {
  // No-store on the wire: the image reference must never be cached by the
  // browser or any intermediary. Fail closed: if the required header
  // cannot be set, the request errors and no signed URL is returned —
  // never silently served without it. The setter runs FIRST so error
  // responses (400/404) are no-store too.
  await setNoStoreHeader(deps);
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const side = input.side;
  if (!id) {
    throw new StudentImageInvalidInputError("application id is required.");
  }
  if (side !== "front" && side !== "back") {
    throw new StudentImageInvalidInputError("side must be 'front' or 'back'.");
  }
  const db = await resolveDb(deps);
  // Ownership in SQL: `vr.user_id = $3` AND `d.user_id = $4` are both
  // the session user id. The storage key is resolved server-side from
  // that row — the client never supplies (or sees) a key.
  const rows = await db.query(
    `select d.id, d.storage_key, d.content_type, vr.user_id
     from id_documents d
     join verification_requests vr on vr.id = d.verification_request_id
     where vr.id = $1 and d.side = $2 and vr.user_id = $3 and d.user_id = $4`,
    [id, side, userId, userId],
  );
  const row = rows[0];
  if (!row) throw new StudentImageNotFoundError();
  const fileId = String(row.id);
  const storageKey = String(row.storage_key);
  const contentType = (row.content_type as string | null) ?? "image/jpeg";
  // SEC-33 — live suspended check, AFTER the ownership 404 (so the 403
  // never confirms a foreign image exists) and BEFORE the audit row (a
  // refused view is not a view, so nothing is logged as one).
  await requireActiveStudent(userId, db);
  // The view itself is audited. If the audit write fails, the image is
  // refused rather than served unlogged (same as the admin path).
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'ID_IMAGE_VIEWED_BY_OWNER', $2, 'verification_request', $3, $4::jsonb, now())`,
    [
      userId,
      (row.user_id as string | null) ?? userId,
      id,
      JSON.stringify({ side, file_id: fileId }),
    ],
  );
  // Mint the signed URL AFTER the ownership check + audit row. A
  // signed URL is a short-lived capability, not a public URL: it is
  // minted only for the owner, and expires on its own.
  let storage: StorageAdapter | null = deps.storage ?? null;
  let ttlSeconds = deps.urlTtlSeconds;
  let unavailableReason: string | null = null;
  if (!storage) {
    try {
      const storageModule = await import("../storage.server.ts");
      storage = storageModule.getStorage();
      ttlSeconds = ttlSeconds ?? storageModule.ID_IMAGE_URL_TTL_SECONDS;
    } catch (err) {
      unavailableReason =
        err instanceof Error ? err.message : "Storage is not configured.";
    }
  }
  let signedUrl: string | null = null;
  if (storage) {
    try {
      signedUrl = await storage.getSignedUrl(storageKey, ttlSeconds ?? 900);
    } catch (err) {
      unavailableReason =
        err instanceof Error ? err.message : "Storage is not configured.";
    }
  }
  if (!signedUrl && !unavailableReason) {
    unavailableReason =
      "This deployment's storage driver cannot mint image URLs (the local " +
      "driver returns none by design).";
  }
  return {
    fileId,
    contentType,
    signedUrl,
    expiresInSeconds: signedUrl ? (ttlSeconds ?? 900) : null,
    unavailableReason,
  };
}

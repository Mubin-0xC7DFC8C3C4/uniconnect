/**
 * Client-safe `createServerFn` wrapper for the student ID-image view.
 *
 * This file is the ONLY module client code may import for this endpoint:
 * it contains no server-only imports — only `createServerFn`, the
 * `authMiddleware` (whose server-only work is dynamically imported inside
 * its server section), and the pure input normalizer below. The handler
 * dynamically imports its implementation from
 * `./student-images.server` (which the client bundle must never include
 * — TanStack Start's import protection enforces that), exactly like
 * `./review.functions.ts` and `./document-recovery.functions.ts` do.
 *
 * AUTH: session only. `authMiddleware` runs `assertSameSiteRequest`
 * (CSRF) then `requireUserId` and puts the verified `userId` into
 * context; a signed-out caller gets 401 from the middleware, before
 * this handler runs. The input carries a verification-request id + side
 * ONLY — never a storage key, never a user id.
 *
 * RATE LIMIT: per-IP `STATUS_TOKEN_IP_LIMIT` (60/hr — the same preset
 * the status-token read path uses: a cheap read whose limit bounds DB
 * load, not guessing). A rejection surfaces as the 429 failure union
 * via `toFailure` (`RateLimitError` carries code + status). No
 * same-site check is repeated here — `authMiddleware` already ran it.
 *
 * ERRORS: the handler returns a discriminated union instead of throwing
 * for domain failures (404 `NOT_FOUND`, 429 `RATE_LIMITED`, 400
 * `INVALID_INPUT`), because the HTTP status + machine code are part of
 * the contract the page branches on. A thrown server-function error
 * loses its status on the client, so the thin call site maps
 * `{ ok: false, … }` and only unexpected failures surface as generic
 * 500s. Storage being unconfigured is NOT a failure union: it returns
 * `{ ok: true, signedUrl: null, unavailableReason }`, the same shape
 * the admin `getIdImage` path uses.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type { StudentIdImageResult } from "./student-images.server";

export type { StudentIdImageResult };

export type GetMyIdImageInput = {
  id: string;
  side: "front" | "back";
};

/**
 * Pure input normalizer (runs on the client as the validator AND on the
 * server). Returns ONLY `{ id, side }` — any extra field the caller
 * passes (notably a `storageKey`, had one ever been accepted) is dropped,
 * so the endpoint cannot be steered at an arbitrary object by key.
 */
export function normalizeStudentImageInput(data: unknown): GetMyIdImageInput {
  const input = (data ?? {}) as Record<string, unknown>;
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id) throw new Error("INVALID_INPUT: application id is required.");
  const side = input.side === "front" || input.side === "back" ? input.side : null;
  if (!side) throw new Error("INVALID_INPUT: side must be 'front' or 'back'.");
  return { id, side };
}

export type ServerFnFailure = {
  ok: false;
  /** Machine-readable code (e.g. `NOT_FOUND`, `RATE_LIMITED`). */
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

export type GetMyIdImageFnResult =
  | ({ ok: true } & StudentIdImageResult)
  | ServerFnFailure;

/**
 * Signed URL for one side of the SIGNED-IN caller's own ID card images.
 * Cross-student requests get the same generic 404 as a nonexistent
 * image; signed-out callers get 401 from `authMiddleware`.
 */
export const getMyIdImage = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => normalizeStudentImageInput(data))
  .handler(async ({ data, context }): Promise<GetMyIdImageFnResult> => {
    // Per-IP rate limit BEFORE any DB / storage work, mirroring the
    // status-token read path (`STATUS_TOKEN_IP_LIMIT`, 60/hr). No
    // same-site check here — `authMiddleware` already ran it.
    const rateLimit = await import("../rate-limit.server.ts");
    try {
      const ip = (await rateLimit.getClientIp()) ?? "unknown";
      rateLimit.checkRateLimit(
        `student-image:ip:${ip}`,
        rateLimit.STATUS_TOKEN_IP_LIMIT,
      );
    } catch (err) {
      if (err instanceof rateLimit.RateLimitError) return toFailure(err);
      throw err;
    }
    const { getMyIdImageImpl } = await import("./student-images.server");
    try {
      const result = await getMyIdImageImpl(data, context.userId);
      return { ok: true, ...result };
    } catch (err) {
      return toFailure(err);
    }
  });

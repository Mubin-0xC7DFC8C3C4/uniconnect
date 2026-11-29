/**
 * Cloudflare Workers compatibility helpers (Stream B).
 *
 * Pure, dependency-free, client-safe: no `node:` imports, no I/O, no
 * framework imports — safe to import from server functions, validators
 * (which also run on the client), and tests.
 *
 * The numbers below are the Workers FREE-tier limits as read on the
 * official Cloudflare limits page on 2026-11-28
 * (https://developers.cloudflare.com/workers/platform/limits/):
 * 10 ms CPU per HTTP request, 128 MB memory per isolate, 50 subrequests
 * per invocation (1,000 to internal services), 6 simultaneous outgoing
 * connections, 100,000 requests/day, 64 MiB uncompressed Worker size,
 * 1 s Worker startup time, 100 MB max request body on the Free plan.
 * Local Node timings are NOT Worker CPU timings — see
 * docs/WORKERS_COMPATIBILITY.md for the measured numbers and the
 * COMPATIBLE / RISKY / INCOMPATIBLE verdicts per flow.
 */
import { ID_IMAGE_MAX_BYTES } from "./file-validation.ts";

/** Workers Free CPU budget per HTTP request (ms). */
export const WORKER_FREE_CPU_BUDGET_MS = 10;
/** Memory per isolate (bytes) — same on Free and Paid. */
export const WORKER_MEMORY_LIMIT_BYTES = 128 * 1024 * 1024;
/** Fetch / Cloudflare-service subrequests per invocation, Workers Free. */
export const WORKER_FREE_SUBREQUEST_LIMIT = 50;
/** Subrequests to internal Cloudflare services per invocation, Free. */
export const WORKER_FREE_INTERNAL_SUBREQUEST_LIMIT = 1000;
/** Simultaneous outgoing connections waiting for response headers. */
export const WORKER_MAX_SIMULTANEOUS_CONNECTIONS = 6;
/** Requests per day, Workers Free (resets midnight UTC). */
export const WORKER_FREE_REQUESTS_PER_DAY = 100_000;
/** Uncompressed Worker bundle size limit (bytes). */
export const WORKER_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
/** Worker startup (global-scope parse + execute) limit (ms). */
export const WORKER_STARTUP_LIMIT_MS = 1000;
/** Max incoming request body on a Free-plan domain (bytes). */
export const WORKER_FREE_MAX_REQUEST_BODY_BYTES = 100 * 1024 * 1024;

/**
 * Maximum ID image size (5 MiB). Single source of truth for the
 * Worker-side guard is `ID_IMAGE_MAX_BYTES` in `./file-validation.ts`
 * (the same value is enforced server-side by `validateIdImage` in
 * `register.server.ts` / `storage.server.ts`); re-exported here so
 * Worker-budget code has one import.
 */
export const MAX_ID_IMAGE_BYTES = ID_IMAGE_MAX_BYTES;

/**
 * Outbound HTTPS fetch timeout for the Resend/Brevo email APIs (ms).
 * The email adapters previously had NO timeout: a hung provider would
 * hang the invocation (Workers HTTP invocations have no wall-clock
 * limit) and leave the outbox row stuck in `sending`. 30 s is generous
 * for a small JSON POST and far below any client timeout.
 */
export const EMAIL_FETCH_TIMEOUT_MS = 30_000;

/**
 * Outbound HTTPS fetch timeout for storage API calls (ms) — R2's
 * S3-compatible API and Supabase Storage share this one constant.
 * Same reasoning as the email timeout: a storage adapter previously had
 * no timeout, so a hung endpoint would hang the registration /
 * image-view invocation.
 */
export const STORAGE_FETCH_TIMEOUT_MS = 30_000;

/**
 * `fetch` with a hard timeout. Uses `AbortSignal.timeout` (available in
 * the Workers runtime and Node 18+) and, when the caller already
 * supplies a signal (e.g. Gemini's own abort controller), combines the
 * two with `AbortSignal.any` so either can cancel the request.
 */
export async function fetchWithTimeout(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs: number = EMAIL_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeoutSignal])
    : timeoutSignal;
  return fetch(url, { ...init, signal });
}

/**
 * Reject an ID image file BEFORE its bytes are buffered. `File.size` is
 * metadata — reading it costs nothing — while `arrayBuffer()` buffers
 * the whole file in memory and the multipart parser has already paid
 * the parse cost. Throws `INVALID_INPUT` (the same convention as the
 * `registration-inputs` parsers) when the file exceeds the 5 MiB cap,
 * so an oversized upload fails before any image bytes are held.
 */
export function assertIdImageFileSize(file: { size: number }): void {
  if (file.size > MAX_ID_IMAGE_BYTES) {
    throw new Error(
      "INVALID_INPUT: each ID card image must be 5 MB or smaller.",
    );
  }
}

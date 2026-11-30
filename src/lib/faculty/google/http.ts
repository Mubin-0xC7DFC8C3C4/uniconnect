import { AppError } from '../domain/errors.ts';

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; ok: boolean; headers: { get(n: string): string | null }; json(): Promise<any>; text(): Promise<string> }>;

export class GoogleApiError extends AppError {
  readonly httpStatus: number;
  readonly reason?: string;
  constructor(httpStatus: number, message: string, reason?: string) { super('GOOGLE_ERROR', message, { httpStatus, reason }); this.httpStatus = httpStatus; this.reason = reason; }
}
/** Access token rejected (expired/revoked). Caller should refresh once or mark the connection REVOKED. */
export class GoogleAuthError extends GoogleApiError {}

export interface RetryOptions { maxAttempts: number; baseDelayMs: number; maxDelayMs: number; sleep: (ms: number) => Promise<void> }
export const defaultRetry: RetryOptions = { maxAttempts: 5, baseDelayMs: 500, maxDelayMs: 20_000, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/**
 * GET/POST with retry for HTTP 429, 500, 502, 503, 504 and network errors.
 * Honors Retry-After (seconds) when present, else exponential backoff with jitter. 401/403/404 are never retried.
 */
export async function requestJson(fetchFn: FetchLike, url: string, init: Parameters<FetchLike>[1], retry: RetryOptions = defaultRetry): Promise<any> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= retry.maxAttempts; attempt++) {
    try {
      const res = await fetchFn(url, init);
      if (res.ok) return res.status === 204 ? {} : await res.json();
      const retriable = [429, 500, 502, 503, 504].includes(res.status);
      let body: any = {};
      try { body = await res.json(); } catch { /* non-JSON error body */ }
      const reason = body?.error?.status ?? body?.error ?? undefined;
      const msg = body?.error?.message ?? body?.error_description ?? `Google API responded with HTTP ${res.status}`;
      if (!retriable || attempt === retry.maxAttempts) {
        if (res.status === 401) throw new GoogleAuthError(401, 'Google rejected the access token', String(reason ?? ''));
        throw new GoogleApiError(res.status, String(msg), typeof reason === 'string' ? reason : undefined);
      }
      const ra = Number(res.headers.get('retry-after'));
      const delay = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, retry.maxDelayMs) : Math.min(retry.baseDelayMs * 2 ** (attempt - 1), retry.maxDelayMs) * (0.5 + Math.random() / 2);
      await retry.sleep(delay);
    } catch (e) {
      if (e instanceof GoogleApiError) throw e;
      lastErr = e; // network failure
      if (attempt === retry.maxAttempts) break;
      await retry.sleep(Math.min(retry.baseDelayMs * 2 ** (attempt - 1), retry.maxDelayMs));
    }
  }
  throw new GoogleApiError(0, `Could not reach Google: ${(lastErr as Error)?.message ?? 'network error'}`);
}

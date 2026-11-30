export type ErrorCode =
  | 'VALIDATION_FAILED' | 'UNAUTHENTICATED' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT'
  | 'LOCKED' | 'RATE_LIMITED' | 'GOOGLE_NOT_CONNECTED' | 'GOOGLE_ERROR' | 'DEMO_MODE_DISABLED' | 'INTERNAL';

const STATUS: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409,
  LOCKED: 423, RATE_LIMITED: 429, GOOGLE_NOT_CONNECTED: 409, GOOGLE_ERROR: 502, DEMO_MODE_DISABLED: 403, INTERNAL: 500,
};

export class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
    this.status = STATUS[code];
  }
}
export const validation = (m: string, d?: unknown) => new AppError('VALIDATION_FAILED', m, d);
export const forbidden = (m = 'You do not have permission to perform this action') => new AppError('FORBIDDEN', m);
export const notFound = (m = 'Resource not found') => new AppError('NOT_FOUND', m);
export const conflict = (m: string) => new AppError('CONFLICT', m);
export const locked = (m: string) => new AppError('LOCKED', m);

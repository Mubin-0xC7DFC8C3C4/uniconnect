/**
 * Fixed-point arithmetic in hundredths. All marks are stored as DECIMAL(7,2) and computed with
 * integers so binary floating point can never produce results like 8.299999.
 */
export type Hundredths = number; // integer count of 0.01 units

const DECIMAL_RE = /^-?\d{1,5}(\.\d{1,2})?$/;

/** Strictly parses user/DB input. Returns null for null/''/undefined. Throws on malformed numbers. */
export function parseHundredths(input: unknown): Hundredths | null {
  if (input === null || input === undefined || input === '') return null;
  let s: string;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new Error('Not a finite number');
    s = input.toFixed(2);
    if (Math.abs(Number(s) - input) > 1e-9) throw new Error('At most 2 decimal places are allowed');
  } else if (typeof input === 'string') {
    s = input.trim();
  } else throw new Error('Marks must be a number');
  if (!DECIMAL_RE.test(s)) throw new Error('Marks must be a decimal number with at most 2 decimal places');
  const neg = s.startsWith('-');
  const [i, f = ''] = s.replace('-', '').split('.');
  const v = Number(i) * 100 + Number((f + '00').slice(0, 2));
  return neg ? -v : v;
}

export function formatHundredths(v: Hundredths | null): string | null {
  if (v === null) return null;
  const neg = v < 0;
  const a = Math.abs(v);
  return `${neg ? '-' : ''}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`;
}

/** DB value (float or string) -> hundredths, tolerant of null */
export const fromDb = (v: unknown): Hundredths | null =>
  v === null || v === undefined ? null : parseHundredths(typeof v === 'number' ? Math.round(v * 100) / 100 : String(v));

/** round-half-up integer division for non-negative integers */
export function divRoundHalfUp(numerator: number, denominator: number): number {
  if (denominator <= 0) throw new Error('Division by zero');
  return Math.floor((numerator * 2 + denominator) / (denominator * 2));
}

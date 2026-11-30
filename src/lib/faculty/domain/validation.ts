import { validation } from './errors.ts';

export const isoDate = (v: unknown, field = 'date'): string => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw validation(`${field} must be YYYY-MM-DD`);
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw validation(`${field} is not a real calendar date`);
  return v;
};
export const str = (v: unknown, field: string, o: { min?: number; max?: number; optional?: boolean } = {}): string => {
  if ((v === undefined || v === null || v === '') && o.optional) return '';
  if (typeof v !== 'string') throw validation(`${field} is required`);
  const t = v.trim();
  if (t.length < (o.min ?? 1)) throw validation(`${field} is required`);
  if (t.length > (o.max ?? 200)) throw validation(`${field} is too long`);
  return t;
};
export const oneOf = <T extends string>(v: unknown, allowed: readonly T[], field: string): T => {
  if (typeof v !== 'string' || !allowed.includes(v as T)) throw validation(`${field} must be one of: ${allowed.join(', ')}`);
  return v as T;
};
export const timeHHMM = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw validation(`${field} must be HH:MM (24h)`);
  return v;
};
/** 0 = Sunday ... 4 = Thursday (Sunday–Thursday university week, per spec) */
export const dayOfWeek = (v: unknown): number => {
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 4) throw validation('dayOfWeek must be an integer 0 (Sunday) to 4 (Thursday)');
  return v as number;
};
export const dateToDow = (iso: string): number => new Date(`${iso}T00:00:00Z`).getUTCDay();
export const addDays = (iso: string, n: number): string => {
  const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
};
export const weekStart = (iso: string): string => addDays(iso, -dateToDow(iso));

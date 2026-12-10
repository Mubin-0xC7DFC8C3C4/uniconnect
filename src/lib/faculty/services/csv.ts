/**
 * Spreadsheet-formula-injection guard, shared by the CSV and XLSX
 * exporters (Phase 2E, hardened in P-9).
 *
 * A value that looks like a formula to Excel/Sheets is prefixed with a
 * single quote — Excel treats the cell as text and hides the quote.
 *
 * P-9 root cause: the old check anchored the trigger class at
 * character zero (`/^[=+\-@\t\r]/`), so a value starting with a space,
 * LF, vertical tab, form feed or NBSP before the formula character
 * sailed through unquoted — Excel/Sheets trim that leading whitespace
 * when evaluating the cell, so `" =2+2"`, `"\n=cmd"` and `"\x0b=cmd"`
 * all executed as formulas. Quoting the field does NOT stop that:
 * a quoted `"=2+2"` cell is still evaluated as a formula on open.
 *
 * The check therefore strips leading whitespace — JavaScript `\s`,
 * which covers space, TAB, LF, CR, vertical tab, form feed, NBSP
 * and other Unicode spaces — BEFORE testing the trigger class. The
 * value itself is preserved verbatim; only the leading `'` is added
 * when the stripped value starts with a trigger.
 *
 * Trigger class (OWASP CSV-injection set): `=`, `+`, `-`, `@`, `|`,
 * `%`. Plain numbers are exempt — symmetrically for `+` and `-`
 * (`-5` and `+3.2` are both numbers to Excel, so both stay unquoted
 * and numeric cells stay numeric). The exemption is tested against
 * the stripped value, so `" -5"` is also a plain number.
 *
 * The XLSX builder (`services/xlsx.ts`) applies the same rule to
 * every string cell, because `write-excel-file` writes strings as
 * literal string cells (never as formulas) and the quote is defence
 * in depth for any consumer that re-interprets the value.
 */

/** Characters Excel/Sheets ignore at the start of a cell before a formula character. */
const LEADING_IGNORABLE = /^\s*/;

/** Formula-trigger first characters (after leading ignorables are stripped). */
const FORMULA_PREFIX = /^[=+\-@|%]/;

/** A plain number, with an optional sign — safe to leave unquoted. */
const PLAIN_NUMBER = /^[+-]?\d+(\.\d+)?$/;

export function needsFormulaNeutralization(value: string): boolean {
  const stripped = value.replace(LEADING_IGNORABLE, "");
  return FORMULA_PREFIX.test(stripped) && !PLAIN_NUMBER.test(stripped);
}

export function neutralizeFormulaValue(value: string): string {
  return needsFormulaNeutralization(value) ? `'${value}` : value;
}

/** RFC 4180 CSV with spreadsheet-formula-injection protection (cells whose stripped value starts with = + - @ | % are prefixed with '). */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  s = neutralizeFormulaValue(s);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export const toCsv = (rows: unknown[][]): string => '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

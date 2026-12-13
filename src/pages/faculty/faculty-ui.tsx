/**
 * Shared faculty-page building blocks (owner directive 2026-12-13:
 * faculty frontend simple, beautiful, consistent with student/admin).
 *
 * Every faculty page used to redefine its own button/input/card
 * classes with slightly different radii and no hover states, and
 * section headings were `text-base` — smaller than the 1.0625rem
 * body text. These constants are the single source: design-token
 * radii (r-md/r-lg), token colours only (readable in light and
 * dark), one heading size.
 */
import type { ReactNode } from "react";

export const BTN =
  "inline-flex items-center justify-center gap-2 r-md bg-accent px-4 py-2 text-sm font-medium text-on-accent transition-ui hover:bg-accent-hover disabled:opacity-50";
export const BTN_GHOST =
  "inline-flex items-center justify-center gap-2 r-md border border-line bg-surface px-4 py-2 text-sm font-medium text-fg transition-ui hover:border-line-strong hover:bg-sunken disabled:opacity-50";
export const BTN_DANGER =
  "inline-flex items-center justify-center gap-2 r-md bg-danger px-4 py-2 text-sm font-medium text-on-danger transition-ui disabled:opacity-50";
export const INPUT =
  "w-full r-md border border-line bg-bg px-3 py-2 text-sm text-fg outline-none transition-ui focus:border-accent disabled:opacity-50";
export const CELL_INPUT =
  "w-24 r-md border border-line bg-bg px-2 py-1 text-sm text-right text-fg outline-none transition-ui focus:border-accent disabled:opacity-50";
export const CARD = "r-lg border border-line bg-surface p-5";
export const SECTION_TITLE = "type-lg font-semibold text-fg";
export const LABEL = "flex flex-col gap-1 text-sm font-medium text-fg";

/** Small status pill. Colour pairs verified ≥4.5:1 in both themes. */
export function Badge({
  tone,
  children,
}: {
  tone: "green" | "amber" | "red" | "grey";
  children: ReactNode;
}) {
  const colors: Record<string, string> = {
    green: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
    amber: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
    red: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200",
    grey: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  };
  return (
    <span
      className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${colors[tone]}`}
    >
      {children}
    </span>
  );
}

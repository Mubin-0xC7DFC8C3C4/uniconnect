import { useEffect, useState } from "react";

/**
 * Elapsed-time formatting + a ticking clock.
 *
 * `useNow` in `./use-now` sets the time once and never ticks — do not rely on
 * it for elapsed timers or polling. This hook re-renders on an interval so
 * elapsed displays actually move.
 */

/** Pure formatter, unit-tested in `registration-helpers.test.ts`. */
export function formatElapsed(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return `${minutes}m ${String(rest).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/**
 * Seconds elapsed since `sinceMs` (epoch ms), ticking every `intervalMs`.
 * Returns 0 while `sinceMs` is null.
 */
export function useElapsedSeconds(
  sinceMs: number | null,
  intervalMs = 1000,
): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (sinceMs === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [sinceMs, intervalMs]);
  if (sinceMs === null) return 0;
  return Math.max(0, Math.floor((now - sinceMs) / 1000));
}

/** A Date that ticks every `intervalMs` — for polling loops that need a
 *  fresh "now" each round. Returns null on the server / before first tick. */
export function useTickingNow(intervalMs = 5000): Date | null {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    setNow(new Date());
    const timer = window.setInterval(() => setNow(new Date()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

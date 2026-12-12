/**
 * Routine publish-error box contrast (owner report 2026-12-12):
 * red/pink text on a pink background, unreadable in light mode.
 *
 * Root cause: Tailwind's default `dark:` variant follows the OS
 * (prefers-color-scheme), while the app theme follows `data-theme`
 * (design/tokens.css). OS dark + app light therefore applied
 * `dark:text-rose-400` on the light surface — 1.4:1. The fix aligns
 * the variant with the app theme in src/styles.css and deepens the
 * error-box text pair. Route/component rendering is not available
 * under plain `node --test`, so classes are pinned by source and the
 * colour pairs are checked numerically (WCAG contrast ratio).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const routine = readFileSync(join(here, "admin-routine.tsx"), "utf8");
const styles = readFileSync(join(here, "..", "..", "styles.css"), "utf8");
const tokens = readFileSync(
  join(here, "..", "..", "..", "design", "tokens.css"),
  "utf8",
);

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fg: string, bg: string): number {
  const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

/** Composite `fg` at `alpha` over `bg` (both #rrggbb). */
function mix(fg: string, bg: string, alpha: number): string {
  const part = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
  const out = [1, 3, 5].map((i) =>
    Math.round(alpha * part(fg, i) + (1 - alpha) * part(bg, i))
      .toString(16)
      .padStart(2, "0"),
  );
  return `#${out.join("")}`;
}

// Tailwind rose palette + design tokens used by the box and buttons.
const ROSE = { 50: "#fff1f2", 200: "#fecdd3", 950: "#4c0519", 800: "#9f1239" };

describe("routine error box — readable in light and dark", () => {
  it("error text uses the deepened pair, never the old rose-700/rose-400", () => {
    const box = routine.slice(routine.indexOf("error(s) block publishing"));
    assert.ok(routine.includes("border-rose-500/50 bg-rose-50"));
    assert.ok(box.includes("text-rose-800 dark:text-rose-200"));
    assert.ok(!box.includes("text-rose-700"));
    assert.ok(!box.includes("dark:text-rose-400"));
  });

  it("light pair (rose-800 on rose-50) clears WCAG AA for normal text", () => {
    assert.ok(contrast(ROSE[800], ROSE[50]) >= 4.5, contrast(ROSE[800], ROSE[50]).toFixed(2));
  });

  it("dark pair (rose-200 on rose-950/30 over the dark surface) clears AA", () => {
    const bg = mix(ROSE[950], "#171715", 0.3);
    assert.ok(contrast(ROSE[200], bg) >= 4.5, contrast(ROSE[200], bg).toFixed(2));
  });

  it("dark: variant follows the app theme, mirroring design/tokens.css", () => {
    assert.ok(styles.includes("@custom-variant dark"));
    assert.ok(styles.includes('html[data-theme="dark"]'));
    assert.ok(styles.includes('html:not([data-theme="light"])'));
    assert.ok(styles.includes("@media (prefers-color-scheme: dark)"));
  });

  it("Publish routine (primary accent) clears AA in both themes", () => {
    // Enabled state; the button is disabled (opacity-50) while errors
    // block publishing, which WCAG exempts for inactive controls.
    assert.ok(tokens.includes("--accent: #1B4D3E"));
    assert.ok(tokens.includes("--accent: #4FD1A5"));
    assert.ok(contrast("#FFFFFF", "#1B4D3E") >= 4.5);
    assert.ok(contrast("#0E0E0C", "#4FD1A5") >= 4.5);
  });
});

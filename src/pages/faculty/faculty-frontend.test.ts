/**
 * Faculty frontend regression guards (owner directive 2026-12-13:
 * "faculty page er frontend noshto hoye gesey. Google classroom
 * eita ekhonow dekhay. Egula tule dao... color o noshto hoye gese.
 * Eita fix koro fully.").
 *
 * Root causes pinned here so they cannot silently return:
 *  1. Faculty routes rendered bare (no shell/container/nav) while
 *     student/admin pages have a standard shell.
 *  2. Google Classroom UI (dashboard card, ?google= banners,
 *     workspace Classroom link + submissions tab) on faculty pages.
 *  3. Broken colours: --danger had no dark value (2.75:1 error text
 *     on the dark surface) and --text-faint failed WCAG AA in both
 *     themes (3.5:1).
 *
 * Rendering is not available under plain `node --test`, so sources
 * are pinned by content and colour pairs checked numerically.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

const facultyPages = readdirSync(here)
  .filter((f) => f.endsWith(".tsx") || f === "faculty-api.ts")
  .map((f) => [f, readFileSync(join(here, f), "utf8")] as const);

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

describe("faculty frontend — no Google/Classroom UI", () => {
  it("no faculty page source mentions Google or Classroom", () => {
    for (const [file, src] of facultyPages) {
      assert.ok(!/google|classroom/i.test(src), `${file} mentions Google/Classroom`);
    }
  });

  it("faculty shell and shared register/dashboard copy are clean too", () => {
    for (const rel of [
      "src/components/faculty/faculty-shell.tsx",
      "src/pages/register-page.tsx",
      "src/pages/dashboard-page.tsx",
      "src/pages/admin/admin-deletion-requests-page.tsx",
    ]) {
      assert.ok(!/google|classroom/i.test(read(rel)), `${rel} mentions Google/Classroom`);
    }
  });

  it("workspace is Attendance only; legacy tab values fall back to it", () => {
    const ws = read("src/pages/faculty/faculty-workspace-page.tsx");
    assert.ok(!ws.includes("SubmissionsTab"));
    assert.ok(ws.includes("<AttendanceTab"));
    assert.ok(!ws.includes('role="tablist"'));
    assert.ok(!ws.includes('search.get("tab")'));
  });

  it("no faculty page or shell mentions the removed marks-sheet UI", () => {
    for (const [file, src] of facultyPages) {
      assert.ok(!/marks[ -]?sheet|marksheet/i.test(src), `${file} mentions marks sheet`);
    }
    const shell = read("src/components/faculty/faculty-shell.tsx");
    assert.ok(!/marks[ -]?sheet|marksheet/i.test(shell), "faculty shell mentions marks sheet");
  });

  it("dashboard has no connect card or ?google= banners", () => {
    const dash = read("src/pages/faculty/faculty-dashboard-page.tsx");
    assert.ok(!dash.includes("GoogleCard"));
    assert.ok(!dash.includes('get("google")'));
  });
});

describe("faculty frontend — standard shell on every route", () => {
  it("every faculty route wraps its page in FacultyShell", () => {
    for (const rel of [
      "src/routes/faculty/dashboard.tsx",
      "src/routes/faculty/routine.tsx",
      "src/routes/faculty/attendance.tsx",
      "src/routes/faculty/results.tsx",
      "src/routes/faculty/settings.tsx",
      "src/routes/faculty/register.tsx",
      "src/routes/faculty/sections/$id.tsx",
    ]) {
      assert.ok(read(rel).includes("<FacultyShell"), `${rel} has no FacultyShell`);
    }
  });

  it("shell centres content at max-w-7xl like the admin shell", () => {
    const shell = read("src/components/faculty/faculty-shell.tsx");
    assert.ok(shell.includes("max-w-7xl"));
    assert.ok(shell.includes('aria-label="Faculty"'));
  });
});

describe("faculty frontend — colours readable in both themes", () => {
  const tokens = read("design/tokens.css");

  it("danger has a dark value and a contrast pair", () => {
    assert.ok(tokens.includes("--danger: #B3261E"));
    assert.ok(tokens.includes("--danger: #F28B82"));
    assert.ok(tokens.includes("--danger-contrast: #FFFFFF"));
    assert.ok(tokens.includes("--danger-contrast: #2B0A08"));
    // Error text on surfaces, both themes.
    assert.ok(contrast("#B3261E", "#FFFFFF") >= 4.5);
    assert.ok(contrast("#F28B82", "#171715") >= 4.5);
    assert.ok(contrast("#F28B82", "#0E0E0C") >= 4.5);
    // Danger button text on danger background, both themes.
    assert.ok(contrast("#FFFFFF", "#B3261E") >= 4.5);
    assert.ok(contrast("#2B0A08", "#F28B82") >= 4.5);
  });

  it("faint text clears AA in both themes", () => {
    assert.ok(tokens.includes("--text-faint: #6F6C62"));
    assert.ok(tokens.includes("--text-faint: #8F8C82"));
    assert.ok(contrast("#6F6C62", "#FBFBF9") >= 4.5);
    assert.ok(contrast("#6F6C62", "#FFFFFF") >= 4.5);
    assert.ok(contrast("#8F8C82", "#0E0E0C") >= 4.5);
    assert.ok(contrast("#8F8C82", "#171715") >= 4.5);
  });

  it("no faculty page hardcodes text-white on danger", () => {
    for (const [file, src] of facultyPages) {
      assert.ok(!src.includes("bg-danger px-4 py-2 text-sm font-medium text-white"), file);
    }
    const ui = read("src/pages/faculty/faculty-ui.tsx");
    assert.ok(ui.includes("bg-danger") && ui.includes("text-on-danger"));
  });
});

describe("faculty frontend — no internal codes in copy", () => {
  it("cancelled state uses a plain label", () => {
    const att = read("src/pages/faculty/faculty-attendance-page.tsx");
    assert.ok(!att.includes(">CANCELLED<") && !att.includes("CANCELLED{"));
  });

  it("approval state shows no raw status code", () => {
    const reg = read("src/pages/faculty/faculty-register-page.tsx");
    assert.ok(!reg.includes("Status: <strong>"));
    assert.ok(!reg.includes("Institutional email"));
  });
});

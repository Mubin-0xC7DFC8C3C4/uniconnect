/**
 * Admin layout consistency tests (Part 4, owner directive
 * 2026-12-12 ~01:11 +06).
 *
 * Admin pages used to render bare — no header, no `<main>`, no
 * max-width — so their content stretched to the page border, unlike
 * every other admin page. Each of them must now use the standard admin
 * shell (`AdminHeader` + `max-w-7xl` main + footer), exactly like
 * `/admin/routine`. Route components cannot be imported under plain
 * `node --test`, so the shell is pinned by source.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const read = (name: string) => readFileSync(join(dir, name), "utf8");

const WRAPPED_ROUTES = [
  { file: "faculty.tsx", route: "/admin/faculty" },
  { file: "deletion-requests.tsx", route: "/admin/deletion-requests" },
] as const;

describe("admin layout — every content page uses the standard shell (Part 4)", () => {
  for (const { file, route } of WRAPPED_ROUTES) {
    it(`${route} renders inside the standard admin shell`, () => {
      const src = read(file);
      assert.ok(
        src.includes("AdminHeader"),
        `${route} must render the admin header`,
      );
      assert.ok(
        src.includes(`activeRoute="${route}"`),
        `${route} must highlight its own nav link`,
      );
      assert.ok(
        src.includes('<main className="flex-1 mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8">'),
        `${route} must constrain its content to max-w-7xl with the standard padding`,
      );
      assert.ok(
        src.includes("UniConnect Registrar &amp; Academic Administration Control Center"),
        `${route} must carry the standard admin footer`,
      );
    });
  }

  it("no admin content route renders its page component bare", () => {
    // The bare form was `component: AdminFacultyPage` (the page itself);
    // the wrapped form is `component: AdminFacultyRoutePage`.
    const bare = [
      ["faculty.tsx", "component: AdminFacultyPage,"],
      ["deletion-requests.tsx", "component: AdminDeletionRequestsPage,"],
    ] as const;
    for (const [file, snippet] of bare) {
      assert.ok(!read(file).includes(snippet), `${file} must not render its page bare`);
    }
  });
});

describe("admin panel — Assignments and Marks Sheets removed (owner directive 2026-12-12)", () => {
  it("their route files and page components no longer exist", () => {
    for (const file of ["assignments.tsx", "marks-sheets.tsx"]) {
      assert.ok(!existsSync(join(dir, file)), `${file} route must be removed`);
    }
    for (const page of ["admin-assignments-page.tsx", "admin-marks-page.tsx"]) {
      assert.ok(
        !existsSync(join(dir, "..", "..", "pages", "faculty", page)),
        `${page} must be removed`,
      );
    }
  });

  it("the admin header carries no Assignments / Marks Sheets links", () => {
    const header = readFileSync(
      join(dir, "..", "..", "components", "admin", "admin-header.tsx"),
      "utf8",
    );
    assert.ok(!header.includes('href: "/admin/assignments"'));
    assert.ok(!header.includes('href: "/admin/marks-sheets"'));
    assert.ok(!header.includes('label: "Assignments"'));
    assert.ok(!header.includes('label: "Marks Sheets"'));
  });

  it("no admin UI source links to the removed pages (faculty API paths excluded)", () => {
    // The faculty API endpoints /admin/assignments and
    // /admin/marks-sheets in src/lib/faculty stay — only the admin
    // panel pages are gone, so nothing may link to them as pages.
    const approvals = readFileSync(
      join(dir, "..", "..", "lib", "admin", "control-center.server.ts"),
      "utf8",
    );
    assert.ok(!approvals.includes('link: "/admin/marks-sheets"'));
  });
});

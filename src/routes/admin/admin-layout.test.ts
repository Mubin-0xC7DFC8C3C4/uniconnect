/**
 * Admin layout consistency tests (Part 4, owner directive
 * 2026-12-12 ~01:11 +06).
 *
 * Four admin pages used to render bare — no header, no `<main>`, no
 * max-width — so their content stretched to the page border, unlike
 * every other admin page. Each of them must now use the standard admin
 * shell (`AdminHeader` + `max-w-7xl` main + footer), exactly like
 * `/admin/routine`. Route components cannot be imported under plain
 * `node --test`, so the shell is pinned by source.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const read = (name: string) => readFileSync(join(dir, name), "utf8");

const WRAPPED_ROUTES = [
  { file: "faculty.tsx", route: "/admin/faculty" },
  { file: "assignments.tsx", route: "/admin/assignments" },
  { file: "marks-sheets.tsx", route: "/admin/marks-sheets" },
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
      ["assignments.tsx", "component: AdminAssignmentsPage,"],
      ["marks-sheets.tsx", "component: AdminMarksPage,"],
      ["deletion-requests.tsx", "component: AdminDeletionRequestsPage,"],
    ] as const;
    for (const [file, snippet] of bare) {
      assert.ok(!read(file).includes(snippet), `${file} must not render its page bare`);
    }
  });
});

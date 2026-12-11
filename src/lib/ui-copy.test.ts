/**
 * UI copy regression check (owner instruction 2026-12-11).
 *
 * The user-facing UI must read like a simple normal website: it tells
 * the user what will happen or what to do next, in plain language. It
 * must NOT explain how the system works internally (implementation,
 * tech stack, storage, extraction method, architecture). The admin
 * panel showed such notes ("the original PDF is kept as the official
 * source", "routine extraction is pure JavaScript — no server binary
 * is needed", "in-process tesseract.js engine", "signed URL",
 * "database tables may not be provisioned", …) — all removed
 * 2026-12-11. This test flags the removed phrases (and their
 * siblings) so they do not come back.
 *
 * Only RENDERED copy is checked: line/block comments are stripped
 * first, so developer comments (which legitimately name the
 * implementation) never trip it. The denylist is phrases, not bare
 * words — "server", "render" and "audit log" are legitimate in
 * plain user-facing text ("Could not reach the server", "recorded
 * in the audit log"), so only the developer-note phrasings are banned.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

/** Developer-note phrases that must never appear in rendered UI copy. */
const DENYLIST: string[] = [
  "official source",
  "pure javascript",
  "pdfjs",
  "tesseract",
  "no server binary",
  "in-process",
  "background job",
  "polls its progress",
  "polls the progress",
  "ocr extraction",
  "ocr in progress",
  "ocr conf",
  "ocr ghost",
  "audited admin endpoint",
  "authorized admin image endpoint",
  "authorized bytes endpoint",
  "admin endpoint",
  "image endpoint",
  "signed url",
  "streamed as bytes",
  "never cached",
  "stored in the browser",
  "database tables",
  "check the deployment",
  "backend stream",
  "migration work",
  "reads from and writes to real tables",
  "university database",
  "academic database",
  "provisioned",
  "server stopped",
  "server binary",
  "supabase",
  "better auth",
  "tanstack",
  "wasm",
  "webhook",
  // Demo-flavoured copy (2026-12-11, Part 4): the student search
  // dialog used to call the workspace "this demonstration" / the
  // "sample workspace" with a "sample set" — demo language must never
  // appear in the real student UI.
  "in this demonstration",
  "sample workspace",
  "sample set",
];

async function tsxFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await tsxFiles(full)));
    else if (entry.isFile() && entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

/** Strip line + block comments so developer comments never trip the check. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|\s)\/\/[^\n]*/g, " ");
}

/**
 * Strip import statements: module specifiers ("@tanstack/react-router")
 * are code, not rendered copy, and must never trip the check.
 */
function stripImports(source: string): string {
  return source
    .replace(/import\s+[\s\S]*?from\s+["'][^"']*["'];?/g, " ")
    .replace(/import\s+["'][^"']*["'];?/g, " ");
}

describe("UI copy — no developer notes in user-facing text (2026-12-11)", () => {
  it("no denylisted developer-note phrase appears in rendered .tsx copy", async () => {
    const files = [
      ...(await tsxFiles(join(REPO_ROOT, "src", "components"))),
      ...(await tsxFiles(join(REPO_ROOT, "src", "pages"))),
    ];
    assert.ok(files.length > 0, "expected .tsx files under src/components and src/pages");
    const hits: string[] = [];
    for (const file of files) {
      const text = stripImports(stripComments(await readFile(file, "utf8"))).toLowerCase();
      for (const phrase of DENYLIST) {
        if (text.includes(phrase)) {
          hits.push(`${file}: "${phrase}"`);
        }
      }
    }
    assert.deepEqual(hits, [], `developer-note phrases found in UI copy:\n${hits.join("\n")}`);
  });
});

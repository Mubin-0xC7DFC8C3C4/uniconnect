/**
 * Theme Mechanism A tests (Phase 2g).
 *
 * Mechanism A is the ONLY theme mechanism the Faculty Settings page
 * uses (`src/lib/theme.ts` + `src/lib/store.ts`): the shared
 * `uniconnect-demo` store key, `applyTheme`, the `THEME_BOOT_SCRIPT`
 * injected pre-paint in `src/routes/__root.tsx`, and `data-theme`.
 * Mechanism B (the dashboard-local `localStorage "theme"` key in
 * `src/pages/dashboard-page.tsx`) is deliberately NOT covered here —
 * the student dashboard's theme behaviour is untouched by Phase 2g.
 *
 * What this file proves at handler level: `applyTheme` sets/removes
 * `data-theme`; the boot script reads the persisted store shape and
 * applies light/dark (and never throws on missing/corrupt storage);
 * the shared storage key is `uniconnect-demo`. The store side
 * (`setTheme` → zustand persist → reload rehydration) is deliberately
 * NOT imported here: `src/lib/store.ts` imports the `@/data` path
 * alias, which plain `node --test` cannot resolve (no loader in the
 * repo's test command), so importing it would fail the whole file.
 * True cross-reload persistence (change theme → reload → still
 * applied, via the store + boot script) is proven in the browser
 * harness (H-29), which is the only place a reload can be observed
 * honestly.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { THEME_BOOT_SCRIPT, THEME_STORAGE_KEY, applyTheme, resolvedTheme } from "./theme.ts";

type FakeRoot = {
  attrs: Record<string, string>;
  setAttribute(k: string, v: string): void;
  removeAttribute(k: string): void;
  getAttribute(k: string): string | null;
};

function fakeRoot(): FakeRoot {
  const attrs: Record<string, string> = {};
  return {
    attrs,
    setAttribute(k, v) {
      attrs[k] = v;
    },
    removeAttribute(k) {
      delete attrs[k];
    },
    getAttribute(k) {
      return attrs[k] ?? null;
    },
  };
}

describe("theme Mechanism A", () => {
  // Loose global stubs: the real Document/Window types would demand
  // the full DOM surface for a two-property fake.
  const g = globalThis as unknown as {
    document?: { documentElement: FakeRoot };
    window?: { matchMedia: (query: string) => MediaQueryList };
  };
  const savedDocument = g.document;
  const savedWindow = g.window;
  afterEach(() => {
    g.document = savedDocument;
    g.window = savedWindow;
  });

  it("applyTheme sets data-theme for light/dark and removes it for system", () => {
    const root = fakeRoot();
    g.document = { documentElement: root };
    applyTheme("dark");
    assert.equal(root.getAttribute("data-theme"), "dark");
    applyTheme("light");
    assert.equal(root.getAttribute("data-theme"), "light");
    applyTheme("system");
    assert.equal(root.getAttribute("data-theme"), null);
  });

  it("resolvedTheme follows the OS preference only for system", () => {
    g.window = { matchMedia: (() => ({ matches: true }) as unknown as MediaQueryList) };
    assert.equal(resolvedTheme("dark"), "dark");
    assert.equal(resolvedTheme("light"), "light");
    assert.equal(resolvedTheme("system"), "dark");
    g.window = { matchMedia: (() => ({ matches: false }) as unknown as MediaQueryList) };
    assert.equal(resolvedTheme("system"), "light");
  });

  it("THEME_BOOT_SCRIPT applies the persisted store theme pre-paint", () => {
    const runBoot = (stored: string | null) => {
      const root = fakeRoot();
      const sandbox = {
        localStorage: { getItem: () => stored },
        document: { documentElement: root },
      };
      runInNewContext(THEME_BOOT_SCRIPT, sandbox);
      return root.getAttribute("data-theme");
    };
    // The zustand persist shape: {"state":{"theme":"dark"},...}.
    assert.equal(
      runBoot(JSON.stringify({ state: { theme: "dark" }, version: 0 })),
      "dark",
    );
    assert.equal(
      runBoot(JSON.stringify({ state: { theme: "light" }, version: 0 })),
      "light",
    );
    // "system" is the absence of an attribute, never a value.
    assert.equal(
      runBoot(JSON.stringify({ state: { theme: "system" }, version: 0 })),
      null,
    );
    assert.equal(runBoot(null), null);
    assert.equal(runBoot("not json{"), null);
    assert.equal(runBoot(JSON.stringify({ state: { theme: "purple" } })), null);
  });

  it("the shared storage key is the Mechanism A store key", () => {
    assert.equal(THEME_STORAGE_KEY, "uniconnect-demo");
    // The store (`src/lib/store.ts`) persists the theme under this key
    // and its partialize excludes `signedIn` — verified by inspection
    // and by H-29 in the real browser; see the header note.
  });
});

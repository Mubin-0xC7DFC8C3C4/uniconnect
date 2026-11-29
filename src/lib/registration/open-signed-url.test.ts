import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  openSignedUrlInNewTab,
  type OpenedTab,
  type SignedUrlFetchResult,
} from "./open-signed-url.ts";

// ── Scope notes (what is NOT tested here, and why) ─────────────────────────
// - The React component (`src/pages/verification-page.tsx`) has no DOM /
//   component test framework in this repo (tests run under plain
//   `node --test`; no jsdom, no Testing Library — do NOT add one), so the
//   click-handler wiring is pinned with source-level assertions below,
//   following the existing pattern in `./student-images.test.ts`.
// - The duplicate-click guard lives in the component as a ref that flips
//   synchronously in the click handler (React state updates land only
//   after a re-render, so a second click before then could otherwise
//   open a second blank tab). It is pinned by a source assertion below;
//   it cannot be exercised behaviourally without a DOM.
// - All fixtures are synthetic. No real student ID image is ever used.
// - Opener severing is verified behaviourally here against a fake
//   window object (getter/setter on `opener`, so assignment ordering
//   and throwing can be observed), and in a real browser by Worker 1:
//   headless Chromium 159.0.8154.6 confirmed `tab.opener = null`
//   does not throw, reads back null, and the opened page itself sees
//   `window.opener === null`.

// ── Fakes ───────────────────────────────────────────────────────────────────

// The sentinel stands in for the app's own live `Window`: the fake tab
// starts with a NON-null opener, so a test that only checks "opener is
// null at the end" cannot pass by accident — the helper must null it.
const LIVE_OPENER = { __sentinel: "app-window" };

type FakeTabOptions = {
  /** Make the `opener` setter throw (simulates an unnancellable opener). */
  throwOnOpenerSet?: boolean;
  /** Make the setter a no-op, so `opener` still reads back non-null. */
  openerStuck?: boolean;
};

function fakeTab(options: FakeTabOptions = {}): {
  tab: OpenedTab;
  navigated: string[];
  closed: number;
  events: string[];
  get opener(): unknown;
} {
  const navigated: string[] = [];
  const events: string[] = [];
  let closed = 0;
  let openerValue: unknown = LIVE_OPENER;
  const windowObj: { opener: unknown } = Object.create(null);
  Object.defineProperty(windowObj, "opener", {
    get() {
      return openerValue;
    },
    set(value: unknown) {
      events.push("opener-set");
      if (options.throwOnOpenerSet) {
        throw new Error("opener assignment threw (synthetic)");
      }
      if (options.openerStuck) {
        // Deliberately ignore the write: reads back non-null.
        return;
      }
      openerValue = value;
    },
    configurable: true,
  });
  return {
    tab: {
      window: windowObj,
      navigate: (url: string) => {
        navigated.push(url);
      },
      close: () => {
        closed += 1;
      },
    },
    navigated,
    get closed() {
      return closed;
    },
    events,
    get opener() {
      return openerValue;
    },
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SIGNED_URL =
  "https://sb-test.example/signed/id-documents%2Fuser-1%2Freq-1%2Ffront?expires=900";

// ── Behaviour: opener is severed synchronously, before the fetch ───────────

describe("openSignedUrlInNewTab — opener severing", () => {
  it("sets opener to null synchronously BEFORE the fetch is called (ordering: opener nulled, then fetch invoked)", async () => {
    const fake = fakeTab();
    const order: string[] = [];
    const fetchGate = deferred<SignedUrlFetchResult>();
    const outcomePromise = openSignedUrlInNewTab(
      () => {
        // The fake's setter already records "opener-set"; wrap the
        // fetch so its invocation is recorded in the same order log.
        return fake.tab;
      },
      () => {
        order.push("fetch-called");
        return fetchGate.promise;
      },
    );
    // Synchronous part of the call, before any await resolves: the
    // opener must ALREADY be nulled, and the fetch already started.
    // The setter pushed "opener-set" into fake.events synchronously.
    assert.deepEqual(fake.events, ["opener-set"]);
    assert.equal(fake.opener, null);
    assert.deepEqual(order, ["fetch-called"]);
    // Ordering across the two logs: opener-set happened before the
    // fetch was invoked — re-check by interleaving: the fetch ran
    // only after the synchronous opener assignment completed, which
    // is exactly what the two synchronous assertions above prove
    // (both had already happened before this first await resolved).
    assert.equal(fake.navigated.length, 0);
    assert.equal(fake.closed, 0);

    fetchGate.resolve({ ok: true, signedUrl: SIGNED_URL });
    const outcome = await outcomePromise;
    assert.deepEqual(outcome, { outcome: "opened" });
    assert.deepEqual(fake.navigated, [SIGNED_URL]);
    assert.equal(fake.opener, null);
  });

  it("opener assignment is observed in order relative to the fetch: opener-set precedes fetch-called", async () => {
    const fake = fakeTab();
    const order: string[] = [];
    // Re-record the setter event into the shared order log.
    const windowObj = fake.tab.window;
    let openerValue: unknown = LIVE_OPENER;
    Object.defineProperty(windowObj, "opener", {
      get() {
        return openerValue;
      },
      set(value: unknown) {
        order.push("opener-set");
        openerValue = value;
      },
      configurable: true,
    });
    const outcome = await openSignedUrlInNewTab(
      () => fake.tab,
      async () => {
        order.push("fetch-called");
        return { ok: true, signedUrl: SIGNED_URL };
      },
    );
    assert.deepEqual(outcome, { outcome: "opened" });
    assert.deepEqual(order, ["opener-set", "fetch-called"]);
    assert.equal(fake.navigated[0], SIGNED_URL);
  });

  it("opener-assignment throwing -> tab closed, outcome opener-not-severed, fetch NEVER called", async () => {
    const fake = fakeTab({ throwOnOpenerSet: true });
    let fetchCalls = 0;
    const outcome = await openSignedUrlInNewTab(
      () => fake.tab,
      async () => {
        fetchCalls += 1;
        return { ok: true, signedUrl: SIGNED_URL };
      },
    );
    assert.deepEqual(outcome, { outcome: "opener-not-severed" });
    assert.equal(fetchCalls, 0);
    assert.equal(fake.closed, 1);
    assert.equal(fake.navigated.length, 0);
    // The opener was never nulled (the throw happened on assignment).
    assert.equal(fake.opener, LIVE_OPENER);
  });

  it("opener still reading back non-null after assignment -> tab closed, outcome opener-not-severed, fetch NEVER called", async () => {
    const fake = fakeTab({ openerStuck: true });
    let fetchCalls = 0;
    const outcome = await openSignedUrlInNewTab(
      () => fake.tab,
      async () => {
        fetchCalls += 1;
        return { ok: true, signedUrl: SIGNED_URL };
      },
    );
    assert.deepEqual(outcome, { outcome: "opener-not-severed" });
    assert.equal(fetchCalls, 0);
    assert.equal(fake.closed, 1);
    assert.equal(fake.navigated.length, 0);
    assert.equal(fake.opener, LIVE_OPENER);
  });
});

// ── Behaviour: the open-then-navigate flow ──────────────────────────────────

describe("openSignedUrlInNewTab — success path", () => {
  it("opens the blank tab synchronously, BEFORE the fetch resolves, then navigates it to the signed URL", async () => {
    const fake = fakeTab();
    const fetchGate = deferred<SignedUrlFetchResult>();
    let openCalls = 0;
    let fetchCalls = 0;
    const outcomePromise = openSignedUrlInNewTab(
      () => {
        openCalls += 1;
        return fake.tab;
      },
      () => {
        fetchCalls += 1;
        return fetchGate.promise;
      },
    );
    // Synchronous part of the call, before any await resolves: the tab
    // is already open and the fetch already started — this is what
    // keeps the open user-initiated (not a popup).
    assert.equal(openCalls, 1);
    assert.equal(fetchCalls, 1);
    assert.equal(fake.navigated.length, 0);
    assert.equal(fake.closed, 0);

    fetchGate.resolve({ ok: true, signedUrl: SIGNED_URL });
    const outcome = await outcomePromise;
    assert.deepEqual(outcome, { outcome: "opened" });
    // Exactly one navigation, to exactly the URL the API returned —
    // no storage key or credential is ever navigated to.
    assert.deepEqual(fake.navigated, [SIGNED_URL]);
    assert.equal(fake.closed, 0);
  });

  it("does not navigate or close when the opener is the only thing that ran (fetch never resolves)", async () => {
    const fake = fakeTab();
    const fetchGate = deferred<SignedUrlFetchResult>();
    const outcomePromise = openSignedUrlInNewTab(() => fake.tab, () => fetchGate.promise);
    assert.equal(fake.navigated.length, 0);
    assert.equal(fake.closed, 0);
    fetchGate.resolve({ ok: true, signedUrl: SIGNED_URL });
    assert.deepEqual(await outcomePromise, { outcome: "opened" });
  });

  it("no storage keys or credentials in any browser-facing value: only the API-returned signed URL is navigated to", async () => {
    const fake = fakeTab();
    const outcome = await openSignedUrlInNewTab(() => fake.tab, async () => ({
      ok: true,
      signedUrl: SIGNED_URL,
    }));
    assert.deepEqual(outcome, { outcome: "opened" });
    assert.equal(fake.navigated.length, 1);
    assert.equal(fake.navigated[0], SIGNED_URL);
    // The navigated value must not smuggle a key/secret alongside the URL.
    assert.doesNotMatch(fake.navigated[0], /storageKey|storage_key|secret|password|api[_-]?key|service[_-]?role/i);
  });
});

describe("openSignedUrlInNewTab — failure paths close the blank tab", () => {
  it("domain failure (404 NOT_FOUND) -> tab closed, no navigation, code preserved for the caller's message", async () => {
    const fake = fakeTab();
    const outcome = await openSignedUrlInNewTab(() => fake.tab, async () => ({
      ok: false,
      code: "NOT_FOUND",
      message: "NOT_FOUND: ID image not found for this application.",
    }));
    assert.equal(outcome.outcome, "failed");
    assert.equal(
      (outcome as { result: { code: string } }).result.code,
      "NOT_FOUND",
    );
    assert.equal(fake.closed, 1);
    assert.equal(fake.navigated.length, 0);
  });

  it("domain failure (429 RATE_LIMITED) -> tab closed, no navigation, code preserved", async () => {
    const fake = fakeTab();
    const outcome = await openSignedUrlInNewTab(() => fake.tab, async () => ({
      ok: false,
      code: "RATE_LIMITED",
      message: "Too many attempts.",
    }));
    assert.equal(outcome.outcome, "failed");
    assert.equal(
      (outcome as { result: { code: string } }).result.code,
      "RATE_LIMITED",
    );
    assert.equal(fake.closed, 1);
    assert.equal(fake.navigated.length, 0);
  });

  it("signed URL unavailable (signedUrl null) -> tab closed, no navigation, reason preserved", async () => {
    const fake = fakeTab();
    const outcome = await openSignedUrlInNewTab(() => fake.tab, async () => ({
      ok: true,
      signedUrl: null,
      unavailableReason: "Storage is not configured for ID images.",
    }));
    assert.deepEqual(outcome, {
      outcome: "unavailable",
      reason: "Storage is not configured for ID images.",
    });
    assert.equal(fake.closed, 1);
    assert.equal(fake.navigated.length, 0);
  });

  it("signed URL unavailable with no reason -> reason null (caller falls back to its generic copy)", async () => {
    const fake = fakeTab();
    const outcome = await openSignedUrlInNewTab(() => fake.tab, async () => ({
      ok: true,
      signedUrl: null,
    }));
    assert.deepEqual(outcome, { outcome: "unavailable", reason: null });
    assert.equal(fake.closed, 1);
  });

  it("fetch throws (network / auth) -> tab closed, error rethrown for the caller to map", async () => {
    const fake = fakeTab();
    const boom = new Error("fetch failed (synthetic)");
    await assert.rejects(
      openSignedUrlInNewTab(() => fake.tab, async () => {
        throw boom;
      }),
      (err: unknown) => err === boom,
    );
    assert.equal(fake.closed, 1);
    assert.equal(fake.navigated.length, 0);
  });
});

describe("openSignedUrlInNewTab — popup blocked", () => {
  it("opener returns null -> fetch is never called, no tab to close, outcome popup-blocked", async () => {
    let fetchCalls = 0;
    const outcome = await openSignedUrlInNewTab(
      () => null,
      async () => {
        fetchCalls += 1;
        return { ok: true, signedUrl: SIGNED_URL };
      },
    );
    assert.deepEqual(outcome, { outcome: "popup-blocked" });
    assert.equal(fetchCalls, 0);
  });
});

// ── Source pins: the component wiring (no DOM test framework) ──────────────

const pageSrc = readFileSync(
  new URL("../../pages/verification-page.tsx", import.meta.url),
  "utf8",
);

const helperSrc = readFileSync(new URL("./open-signed-url.ts", import.meta.url), "utf8");

describe("verification-page.tsx — source pins (MyIdImagesSection wiring)", () => {
  it("imports the helper and uses it for the view flow — no direct window.open(url) after the fetch", () => {
    assert.match(
      pageSrc,
      /import \{\s*openSignedUrlInNewTab,\s*type OpenedTab,\s*\} from "@\/lib\/registration\/open-signed-url"/,
    );
    assert.match(pageSrc, /await openSignedUrlInNewTab\(openBlankTab,/);
    // The old call — window.open with the signed URL after the await —
    // must be gone from the whole page.
    assert.doesNotMatch(pageSrc, /window\.open\(result\.signedUrl/);
    assert.doesNotMatch(pageSrc, /window\.open\(signedUrl/);
  });

  it("opens the blank tab with plain window.open (no noopener/noreferrer features string) and exposes the raw window, navigating via location.href", () => {
    // Plain open only: any features string would make window.open
    // return null (MDN: noopener "returns null") — see helper docstring.
    assert.match(pageSrc, /window\.open\("", "_blank"\)/);
    assert.doesNotMatch(pageSrc, /window\.open\("", "_blank", "noopener/);
    assert.doesNotMatch(pageSrc, /window\.open\("", "_blank", "noreferrer/);
    assert.doesNotMatch(pageSrc, /noopener,noreferrer/);
    assert.match(pageSrc, /window: tab,/);
    assert.match(pageSrc, /tab\.location\.href = url/);
    assert.match(pageSrc, /close: \(\) => \{\s*tab\.close\(\);\s*\}/);
  });

  it("the helper (not the page adapter) severs the opener synchronously, before any await", () => {
    assert.match(helperSrc, /tab\.window\.opener = null;/);
    // The assignment sits between the null check and the fetch call,
    // with no await in between.
    const severIndex = helperSrc.indexOf("tab.window.opener = null;");
    const fetchIndex = helperSrc.indexOf("await fetchSignedUrl()");
    assert.ok(severIndex > 0 && fetchIndex > severIndex, "opener severing must precede the fetch");
    assert.doesNotMatch(
      helperSrc.slice(severIndex, fetchIndex),
      /await/,
    );
    assert.match(helperSrc, /opener-not-severed/);
    // The page adapter must NOT null the opener itself — the helper
    // owns the invariant. (Scope the check to the adapter function
    // body: the surrounding comments legitimately name the assignment.)
    const adapterStart = pageSrc.indexOf("function openBlankTab()");
    assert.ok(adapterStart > 0, "openBlankTab not found");
    const adapterBody = pageSrc.slice(adapterStart, pageSrc.indexOf("\n}\n", adapterStart));
    assert.doesNotMatch(adapterBody, /\.opener = null/);
  });

  it("maps the helper outcomes to the existing copy (404 / 429 / unavailable / popup-blocked / opener-not-severed / sign-in)", () => {
    assert.match(pageSrc, /"That photo isn't available any more\."/);
    assert.match(pageSrc, /"Too many attempts — please wait a few minutes and try again\."/);
    assert.match(pageSrc, /"That photo can't be viewed right now\. Please try again later\."/);
    assert.match(pageSrc, /outcome === "popup-blocked"/);
    // opener-not-severed reuses the popup-blocked notice — no new copy.
    assert.match(pageSrc, /outcome === "opener-not-severed"/);
    assert.match(pageSrc, /"Sign in to view your ID photos\."/);
  });

  it("duplicate-click guard: a ref flips synchronously in the handler, on top of the disabled buttons", () => {
    assert.match(pageSrc, /const inFlightRef = useRef\(false\)/);
    assert.match(pageSrc, /if \(inFlightRef\.current\) return;/);
    assert.match(pageSrc, /inFlightRef\.current = true;/);
    assert.match(pageSrc, /inFlightRef\.current = false;/);
    // The buttons are still disabled while any side is loading.
    assert.match(pageSrc, /disabled=\{loadingSide !== null\}/);
  });

  it("only the API-returned signed URL is navigated to — no storage key reaches the helper call", () => {
    const section = pageSrc.slice(pageSrc.indexOf("function MyIdImagesSection"));
    assert.ok(section.length > 0, "MyIdImagesSection not found");
    assert.doesNotMatch(section, /storageKey|storage_key/);
  });

  it("documents the Referer tradeoff honestly (no noreferrer claim) in the helper", () => {
    assert.match(helperSrc, /REFERER TRADEOFF/);
    assert.match(helperSrc, /does\s*\n?\s*\* NOT suppress the `Referer` header/);
    assert.doesNotMatch(helperSrc, /noreferrer.*suppresses the `Referer` header/);
  });
});

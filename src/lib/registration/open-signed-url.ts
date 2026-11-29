/**
 * Open-a-blank-tab-then-navigate flow for signed URLs.
 *
 * Browsers treat `window.open(url)` called AFTER an `await` as a popup
 * (the call is no longer inside the user's click task) and may block it.
 * The fix is to open the blank tab SYNCHRONOUSLY inside the click
 * handler, fetch the signed URL, then navigate the already-opened tab
 * to it — and close the blank tab again if the fetch fails, so a failed
 * click never leaves an empty tab behind.
 *
 * VERIFIED BROWSER BEHAVIOUR — do NOT "fix" this by adding a
 * `noopener` / `noreferrer` features string to `window.open`:
 *
 * - MDN `Window.open` (https://developer.mozilla.org/en-US/docs/Web/API/Window/open):
 *   `noopener` — "If this feature is set, the new window will not have
 *   access to the originating window via Window.opener and returns null."
 *   `noreferrer` — "If this feature is set, the browser will omit the
 *   Referer header, as well as set noopener to true."
 * - Per the HTML Standard window-open steps, step 12 sets noopener=true
 *   when noreferrer is set, and steps 17/18 return null when noopener is
 *   true — and the tab IS created before that null return, so the caller
 *   is left with an orphaned blank tab it can neither navigate nor close.
 * - Verified in real headless Chromium 159.0.8154.6: `window.open("",
 *   "_blank", "noopener,noreferrer")`, `"noopener"` and `"noreferrer"`
 *   all return null, while plain `window.open("", "_blank")` returns a
 *   live Window. The old code therefore misread EVERY successful tab
 *   opening as popup-blocked and leaked the blank tab.
 *
 * SECURE PATTERN USED HERE (the standard alternative): open WITHOUT
 * any features string, then IMMEDIATELY — in the same synchronous tick,
 * before any await — assign `tab.opener = null`. That assignment lives
 * in this helper, right after `openBlankTab()` returns, so the invariant
 * does not depend on the page adapter. Verified in the same Chromium
 * build: the assignment does not throw, `tab.opener` reads back null,
 * AND the opened page itself sees `window.opener === null`, so the
 * opened tab cannot reach back to this page (no tabnabbing). The tab
 * starts at `about:blank` (same-origin), so setting its `location.href`
 * still works, and `tab.close()` still works.
 *
 * If the opener cannot be nulled (the assignment throws, or `opener`
 * still reads back non-null afterwards), this FAILS CLOSED: the tab is
 * closed and the outcome is `"opener-not-severed"`, which the page maps
 * to the same popup-blocked notice. The fetch is never called in that
 * case — no signed URL is minted for a tab whose opener is live.
 *
 * REFERER TRADEOFF (documented, not worked around): this pattern does
 * NOT suppress the `Referer` header — only `noreferrer` would, and that
 * costs the live reference (see above). Navigating the tab to the signed
 * URL therefore sends `Referer` set to this app's own page URL. That is
 * accepted: the destination is the app's own Supabase Storage backend,
 * the signed URL is in the request URL itself by design, and the
 * referrer reveals nothing beyond the app's own page URL. No
 * `document.write` hacks or fragile CSP assumptions are used to try to
 * suppress it — do not add any.
 *
 * This module is deliberately browser-free: it takes the tab opener and
 * the URL fetcher as injected functions, so it is unit-testable under
 * plain `node --test` (no DOM, no `@/` alias). The call site (a React
 * component) supplies:
 * - `openBlankTab`: `() => window.open("", "_blank")` wrapped so it
 *   returns `{ window, navigate, close }` (or `null` when the browser
 *   blocked even the synchronous open). `window` is the raw `Window`
 *   returned by `window.open`, exposed ONLY so this helper can sever
 *   `opener` synchronously (see "SECURE PATTERN" above); `navigate`
 *   sets `location.href` and `close` closes the tab. The adapter does
 *   NOT null the opener itself — the helper owns that invariant.
 * - `fetchSignedUrl`: the server-function call, returning ONLY the
 *   signed URL the API minted (or a domain failure). Storage keys and
 *   credentials never reach this module or the browser: the only URL
 *   ever navigated to is the one the API returned.
 *
 * Ordering guarantee: `openBlankTab()` is invoked synchronously, before
 * the first `await` in this function, and `tab.window.opener = null`
 * runs in the same synchronous tick, before `fetchSignedUrl()` is
 * invoked — so as long as the CALLER invokes `openSignedUrlInNewTab`
 * synchronously inside the click handler (i.e. before any `await` of
 * its own), the `window.open` still counts as user-initiated and the
 * opener is severed before any asynchronous work starts.
 *
 * Duplicate clicks are NOT guarded here: the caller owns the in-flight
 * guard (a ref that flips synchronously in the click handler, plus the
 * disabled button state), because only the caller knows when its
 * buttons re-render. Calling this helper twice concurrently would open
 * two blank tabs — the guard must live at the call site.
 */

/**
 * The minimal raw-window surface this helper needs: just `opener`.
 * The adapter passes the real `Window` returned by `window.open`
 * (structurally compatible: `Window.opener` is `any`); the helper
 * only ever reads/writes `opener` on it, never any other window API.
 */
export type OpenedTabWindow = {
  opener: unknown;
};

/** A blank tab opened synchronously inside a user gesture. */
export type OpenedTab = {
  /**
   * The raw `Window` returned by `window.open`, exposed ONLY so the
   * helper can assign `window.opener = null` synchronously. Do not
   * navigate or close through this reference — use `navigate`/`close`.
   */
  window: OpenedTabWindow;
  /** Navigate the opened tab to the signed URL. */
  navigate: (url: string) => void;
  /** Close the opened tab (used when the URL could not be fetched). */
  close: () => void;
};

/** What the URL fetcher returns. Mirrors the server-function result shape. */
export type SignedUrlFetchResult =
  | {
      ok: true;
      /** The minted signed URL, or null when the driver cannot mint one. */
      signedUrl: string | null;
      /** Why no URL could be minted (storage unconfigured, …). */
      unavailableReason?: string | null;
    }
  | {
      ok: false;
      /** Machine-readable code, e.g. `NOT_FOUND`, `RATE_LIMITED`. */
      code: string;
      message: string;
    };

export type OpenSignedUrlOutcome =
  | { outcome: "opened" }
  /** Even the synchronous open was blocked (strict popup blocker). */
  | { outcome: "popup-blocked" }
  /**
   * The opener could not be severed (`opener = null` threw, or `opener`
   * still read back non-null). The tab was closed and the fetch was
   * never called. The page treats this exactly like "popup-blocked"
   * (same notice) — a live opener must never be left behind.
   */
  | { outcome: "opener-not-severed" }
  /** The API returned a domain failure; the blank tab was closed. */
  | {
      outcome: "failed";
      result: Extract<SignedUrlFetchResult, { ok: false }>;
    }
  /** The API succeeded but could not mint a URL; the blank tab was closed. */
  | { outcome: "unavailable"; reason: string | null };

export async function openSignedUrlInNewTab(
  openBlankTab: () => OpenedTab | null,
  fetchSignedUrl: () => Promise<SignedUrlFetchResult>,
): Promise<OpenSignedUrlOutcome> {
  // Synchronous: this runs before the first await below, so the open
  // still counts as user-initiated when the caller is a click handler.
  const tab = openBlankTab();
  if (tab === null) {
    // Nothing was opened, so there is nothing to fetch or close.
    return { outcome: "popup-blocked" };
  }
  // Synchronous, same tick, before any await: sever the opener (see the
  // module docstring — a `noopener` features string would have made
  // `window.open` itself return null, so this assignment is the only
  // way to keep both a live reference AND a null opener). Fail closed:
  // if the assignment throws, or opener still reads back non-null,
  // close the tab and never call the fetch.
  try {
    tab.window.opener = null;
  } catch {
    try {
      tab.close();
    } catch {
      /* best effort — the outcome is blocked either way */
    }
    return { outcome: "opener-not-severed" };
  }
  if (tab.window.opener !== null) {
    try {
      tab.close();
    } catch {
      /* best effort — the outcome is blocked either way */
    }
    return { outcome: "opener-not-severed" };
  }
  let result: SignedUrlFetchResult;
  try {
    result = await fetchSignedUrl();
  } catch (err) {
    // Network / auth failure: close the blank tab, then let the caller
    // map the throw to its message (unchanged from before).
    tab.close();
    throw err;
  }
  if (!result.ok) {
    tab.close();
    return { outcome: "failed", result };
  }
  if (!result.signedUrl) {
    tab.close();
    return { outcome: "unavailable", reason: result.unavailableReason ?? null };
  }
  tab.navigate(result.signedUrl);
  return { outcome: "opened" };
}

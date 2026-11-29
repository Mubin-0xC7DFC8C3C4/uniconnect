# Grok OAuth removal — 2026-11-28

Grok broker federation (Google/X sign-in via `auth.grok.me`) was removed from
UniConnect's production auth. Email/password (Better Auth, this app's own
database) is now the only sign-in path. This document is the investigation
record, the removal log, and the owner's action list.

## 1. Investigation

### What the exposed credential was

- **File:** `src/lib/auth/preview.ts`, lines 19–20 (deleted by this change).
- **Client ID:** `grok_preview` — a public identifier, not secret by itself.
- **Client secret:** the `PREVIEW_CLIENT_SECRET` export — a **shared
  live-preview OAuth client secret**, NOT a per-app secret. One client is
  shared by every app built on the Grok platform for its sandbox live
  previews. It is the value the broker checks at the token endpoint.
- **It is COMPROMISED.** It was committed to the public repo
  `Mubin-0xC7DFC8C3C4/uniconnect` in the initial commit `66de10b`
  ("feat: initial UniConnect portal setup", 2026-11-16 03:38:42 +06) and has
  been public ever since. The value is deliberately not reproduced in this
  document, in any test, or in any report — refer to it only by location and
  role ("the shared live-preview client secret").

### Who owns / provides what

Verified from the code and comments in the deleted `preview.ts` and in
`server.ts` (before removal):

- The **Grok auth broker at `https://auth.grok.me`** holds the real Google
  and X OAuth secrets. This app never saw them.
- The app held only its own OAuth client id/secret for talking to the broker:
  in the sandbox, the shared preview client (`grok_preview` + the exposed
  secret); when deployed, a per-app `GROK_AUTH_CLIENT_ID` /
  `GROK_AUTH_CLIENT_SECRET` injected by the deployer.
- The broker stores only `base64url(SHA-256)` of the preview secret (per the
  deleted file's comment), so the broker side can rotate by regenerating its
  env var — but the plaintext value was still public in this repo.
- Each `genericOAuth` provider (`grok-google`, `grok-x`) differed only by an
  `idp` hint telling the broker which upstream to use; scopes were
  `openid profile email`.

### Where it was committed

- Public GitHub repo `Mubin-0xC7DFC8C3C4/uniconnect`, branch `main`,
  `src/lib/auth/preview.ts:20`, since commit `66de10b` (2026-11-16).
- **Git-history caveat:** deleting the file from HEAD does NOT purge it.
  The secret remains retrievable from every clone and from history
  (`git log -S PREVIEW_CLIENT_SECRET`, `git show 66de10b:src/lib/auth/preview.ts`).
  Removal from HEAD stops future exposure; it does not un-expose the value.
  Owner options (NOT done by this change — no history rewrite was performed):
  1. **Broker-side rotation (required regardless):** ask the Grok platform to
     regenerate the shared preview client secret. This is the only action
     that actually invalidates the exposed value.
  2. **History rewrite (optional, disruptive):** `git filter-repo` /
     BFG to purge the file from all history, then force-push and ask GitHub
     to purge cached views. This breaks every existing clone/fork and
     rewrites commit SHAs; only worth it if the owner wants the value
     un-retrievable from this repo's history. Rotation alone is sufficient
     to make the exposed value useless.
  3. Do nothing to history and rely on rotation — the standard response for
     a shared, low-privilege client secret once rotated.

### What an attacker could do with it

Precise, from the code alone:

- The broker's preview client accepts only redirect URIs under
  `https://*.grok-sandbox.com/api/auth/oauth2/callback/*`. So the exposed
  secret is usable **only inside Grok sandbox live previews** — it cannot
  mint a session on the deployed UniConnect Cloudflare domain, cannot sign
  in as a UniConnect production user, cannot touch UniConnect's Postgres
  database, and cannot reveal the broker's Google/X secrets (those live
  broker-side).
- What it **can** do: anyone with the repo can run the shared preview client
  in their own `*.grok-sandbox.com` preview and complete real Google/X
  sign-ins through the broker — free-riding the broker's federation, and
  presenting a "Sign in with Google/X" flow that the broker cannot
  distinguish from a legitimate Grok-built preview app. Because the client
  is shared by all Grok-built apps, possession of the secret gives no
  privilege inside any *other* app beyond what that app's own preview
  already grants to anyone who signs in with their own Google/X account.
- **Honest limits — what code alone cannot establish:**
  - Whether the broker enforces anything beyond the callback-host allowlist
    (e.g. PKCE, per-app binding) — the broker is closed-source
    (`app-builder-deployer/auth/src/preview-oauth.ts`, cited in the deleted
    comment) and was not inspected.
  - Whether the exposed secret has actually been abused — that needs
    broker-side logs, which only the Grok platform team can check.
  - Whether a per-app `GROK_AUTH_CLIENT_SECRET` was ever injected for the
    deployed UniConnect app, and whether it is also exposed anywhere — the
    deployer's env is not visible from this repo.

### Revocation / rotation steps for the owner

The owner cannot rotate the shared preview secret themselves — it lives in
the Grok broker's environment, not in any account the owner controls. Steps:

1. **Contact the Grok platform team** (the app-builder / auth-broker owners
   — there is no support contact recorded in this repo; use the Grok
   platform's support or feedback channel for the app builder) and report:
   the shared live-preview OAuth client secret (`GROK_PREVIEW_CLIENT_ID`
   `grok_preview`) is committed in public repo
   `Mubin-0xC7DFC8C3C4/uniconnect` since 2026-11-16 and must be treated as
   compromised.
2. **Ask them to regenerate `GROK_PREVIEW_CLIENT_SECRET`** in the broker's
   environment (and update the template constant shipped to new apps).
   Regeneration invalidates the exposed value everywhere at once.
3. **Ask them to check broker logs** for anomalous use of the preview client
   (unexpected callback hosts, token volume) since 2026-11-16.
4. **Per-app deployed client:** if the deployer ever injected a per-app
   `GROK_AUTH_CLIENT_ID` / `GROK_AUTH_CLIENT_SECRET` for the deployed
   UniConnect app, have it revoked/removed as well — it is no longer used
   after this change, and a live per-app secret must not linger.
5. **Remove `GROK_AUTH_*` from the deploy environment** (see §3). If they
   are left in place the server logs a warning on every start; they can
   never re-enable federation, but a stale credential in a deploy env is
   still a liability.

### Preview-auth impact (what breaks, concretely)

- **Live-preview "Continue with Google / X" is gone.** In the Grok sandbox
  preview there is no longer any Google/X button, no `/auth/popup` OAuth
  flow (it returns HTTP 410), and no broker round-trip. A visitor in the
  preview who previously signed in with Google/X now sees only the
  email/password login page.
- **Existing preview sessions are unaffected until they expire** — sessions
  already minted live in the preview's PGLite DB; but once they end, the
  only way back in (in preview, with auth enabled) is email/password, which
  requires a registered email/password account in that preview's database.
- **Email/password in the preview still works.** It never used the broker:
  the sign-in POST happens inside the preview iframe, so the partitioned
  session cookie works there without any bearer-token handoff. (The bearer
  token machinery existed only to carry a session created in the top-level
  popup into the iframe; with no popup, nothing needs it — but it is kept,
  see §2.)
- **Deployed Cloudflare app:** no user-facing change except the removal of
  the Google/X buttons. Email/password was already the production path
  (`src/pages/login-page.tsx` never had Grok buttons).
- **The gate (`gate-session.server.ts`, `GROK-GATE` provider):** untouched.
  It is the platform's own zero-click identity mechanism, not the broker,
  and holds no broker credential.

## 2. What was removed / changed

| File | Change |
|---|---|
| `src/lib/auth/preview.ts` | **Deleted.** Held the exposed `PREVIEW_CLIENT_SECRET` and `PREVIEW_CLIENT_ID`. The non-secret host allowlist (`PREVIEW_ALLOWED_HOSTS`) moved into `server.ts` as a local constant — it is a host pattern, not credential material. |
| `src/lib/auth/providers.ts` | **Deleted.** Held `GROK_PROVIDERS` (`grok-google`, `grok-x`). |
| `src/lib/auth/server.ts` | Removed `genericOAuth` plugin + all broker wiring (`grokIssuer`, `grokClientId/Secret`, endpoint URLs, `authConfigured`, `GROK_PROVIDERS` in `accountLinking.trustedProviders` — now only `GATE_PROVIDER_ID`). Added a startup warning if any `GROK_AUTH_*` env var is still set (ignored, never re-enables federation). Removed the `GROK_PROVIDERS` re-export. **S-11:** session lifetime pinned (see §4). |
| `src/lib/auth/client.ts` | Removed `genericOAuthClient` plugin, the `GROK_PROVIDERS` re-export, `signIn()` (broker OAuth + popup flow), `openSignInPopup`, `waitForPopupToken`, and the popup message type. `authClient` (email/password, `getSession`, `signOut`), `getBearerToken`/`setBearerToken`, and `signOut()` are kept. |
| `src/lib/auth/gates.tsx` | Removed `SignInButtons` ("Continue with Google/X"). `SignInGate`'s default fallback is now `<RedirectToSignIn />` (to `/login`, email/password). `SignedIn`/`SignedOut`/`RedirectToSignIn`/`UserButton` unchanged. |
| `src/lib/auth/popup.server.ts` | Replaced with a fail-closed stub: `handleAuthPopupRequest` returns HTTP 410 for every request. Kept as a file only because the Vite `authPopupPlugin` in `vite.config.ts` still loads it in dev (see §5). |
| `src/lib/auth/grok-removal.test.ts` | **New.** Regression test: asserts `preview.ts`/`providers.ts` are gone, no broker/secret/provider references remain in the auth files, and the S-11 session pinning is present. |
| `docs/GROK_REMOVAL.md` | **New.** This file. |
| `src/lib/auth/server.ts` (`authConfigured`) | **Redefined, not removed.** `verify.server.ts` (outside this stream's ownership) imports it; it previously meant "not disabled AND broker credentials present". It now means just "not explicitly disabled" (`VITE_AUTH_ENABLED !== "false"`). `verify.server.ts`'s fail-closed behaviour (DATABASE_URL set + auth disabled → reject) is unchanged. |

### Deliberately left (with reason)

- **`bearer()` plugin in `server.ts`, and the bearer-token machinery in
  `client.ts` / `middleware.ts` / `verify.server.ts` / `session.functions.ts`:**
  it carries this app's own session tokens (never broker credentials) and is
  the preview iframe's auth transport for server functions. Removing it
  would break preview auth outright; it is not part of the Grok OAuth
  surface.
- **`gate-session.server.ts` (`GATE_PROVIDER_ID = "grok-gate"`):** the
  platform gate identity mechanism, separate from the broker; no broker
  credential involved.
- **`src/lib/preview-embedder-origin.ts` / `preview-path-prefix.test.ts`:**
  sandbox host detection for embedding, no auth/credential role.
- **`__Host-grok-auth.*` cookie names:** renamed nothing. Renaming would
  invalidate every live session for zero security benefit — the names are
  not secrets.
- **Migration comments** (`migrations/0001_auth.sql`,
  `migrations/auth/0001_auth.sql` line 1: "Sign in with Grok"): stale
  wording in files outside this stream's ownership; harmless, flagged for
  a docs pass.

## 3. Deployment checklist (owner / deployer)

1. **Remove `GROK_AUTH_ISSUER`, `GROK_AUTH_CLIENT_ID`,
   `GROK_AUTH_CLIENT_SECRET` from the deploy environment** (Cloudflare /
   deployer). They are ignored now, but must not linger.
2. **Do the broker-side rotation** (§1) — removal from HEAD alone does not
   invalidate the exposed secret.
3. **Update `docs/SECURITY.md` S-08** (row still says NOT FIXED; outside this
   stream's ownership — needs a docs edit): mark fixed by removal, note the
   git-history caveat and that broker rotation is pending.
4. **Update `docs/DEPLOYMENT_CHECKLIST.md`** (row still lists
   `GROK_AUTH_*` as deployer-injected; outside this stream's ownership):
   remove the row / note Grok OAuth removed.
5. **Update the stale comment in `src/lib/auth/email-password.ts`**
   ("Do NOT touch `providers.ts`: the Grok Google/X broker stays as-is…"):
   that file is outside this stream's ownership.
6. **Add `src/lib/auth/grok-removal.test.ts` to the `npm test` script** in
   `package.json` (outside this stream's ownership) so the regression guard
   runs in CI; until then run it explicitly (see §5).

## 4. S-11 — session lifetime pinning (`src/lib/auth/server.ts`)

```ts
session: {
  expiresIn: 60 * 60 * 24 * 7, // 7 days, in seconds
  updateAge: 60 * 60 * 24,     // 1 day, in seconds
  cookieCache: { enabled: true, maxAge: 300 }, // unchanged
}
```

- **7-day session** (`expiresIn: 604800`): matches Better Auth's default,
  now explicit so a dependency upgrade cannot silently change it. A stolen
  session token is usable for at most 7 days of inactivity.
- **1-day sliding refresh** (`updateAge: 86400`): an active session's expiry
  is extended at most once a day, so continuous use does not mint a fresh
  7-day window on every request.
- Changing these values changes live session behaviour for every user;
  update this document if they change.

## 5. Verification

Run from `~/workspace/uniconnect`:

```sh
./node_modules/.bin/tsc --noEmit --ignoreDeprecations 5.0
node --experimental-strip-types --test src/lib/auth/grok-removal.test.ts
node --experimental-strip-types --test src/lib/auth/gate-identity.test.ts src/lib/auth/sign-in-gate.test.ts
```

Plus grep proof (no hits in production code — the test file itself contains
the forbidden names as search strings, which is expected):

```sh
grep -rn 'PREVIEW_CLIENT_SECRET\|PREVIEW_CLIENT_ID\|GROK_PROVIDERS\|genericOAuth\|grok-google\|grok-x\|auth.grok.me' src/lib/auth/ --include='*.ts' --include='*.tsx' | grep -v grok-removal.test.ts
grep -rn 'Continue with' src/ --include='*.tsx' | grep -vi 'continue with your'
```

### Outstanding items (not done by this stream)

- **Broker-side rotation of the shared preview client secret** — owner /
  Grok platform team (§1). This is the only action that invalidates the
  exposed value.
- **Git-history decision** (rewrite vs rely on rotation) — owner (§1).
- **Removing the `authPopupPlugin` from `vite.config.ts`** — outside this
  stream's ownership. It is dev-only (`apply: "serve"`) and now loads a
  stub that 410s, so it is inert; removing it is cleanup, not security.
- **Docs updates** in §3 (SECURITY.md S-08, DEPLOYMENT_CHECKLIST.md,
  email-password.ts comment) and the `npm test` script addition.
- **Stale comment in `src/lib/auth/verify.server.ts`** (~line 89: "real
  sign-in via the baked preview client") — file outside this stream's
  ownership; wording only, behaviour unaffected.
- **Live verification:** no live preview / deployed run was done by this
  stream — confirm on the preview that `/auth/popup` returns 410, no
  Google/X button renders, and email/password login still works.

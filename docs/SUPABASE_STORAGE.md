# UniConnect — Supabase Storage (private ID card images)

> Integration record, 2026-11-28 (Supabase Storage implementation pass,
> documentation worker).
>
> **Status: locally implemented, NOT live-proven, NOT production-ready.**
> The Supabase storage adapter is implemented and tested locally, but no
> live Supabase call is possible in this environment — the
> `SUPABASE_SECRET_KEY` is not set here and must be set by the owner as a
> Cloudflare Worker secret. Staging proof (see "Staging verification
> checklist" below) has not run. Nothing in this document is a claim
> that storage works live.
>
> **Storage plan change:** Supabase Storage is the storage plan. The
> earlier Cloudflare R2 plan is superseded — no R2 bucket is created, no
> R2 API token is needed, and the invalid `r2_buckets` placeholder block
> in `wrangler.jsonc` is being removed in this pass (owner-approved). The
> R2 adapter code stays in `src/lib/storage.server.ts` (unused); it is
> not deleted in this pass.

## Bucket (owner-confirmed)

- Project: Supabase project `uniconnect-storage`
  (`https://bvpejiepcxbmapgjyoyu.supabase.co`), free tier — the project
  already exists. No quota numbers are stated here: storage, bandwidth
  and request limits are **confirm in the Supabase dashboard** wherever
  a quota would matter. Do not rely on any number not read in the
  dashboard.
- Bucket: `student-id-images` — **private** (`public = false`), 30 MB
  maximum object size, JPEG/PNG/WebP + PDF (`application/pdf`). The
  bucket is shared by ID images and by routine/result PDFs (the PDF
  allowance was added 2026-12-11 — without it, routine/result uploads
  fail with HTTP 400 `invalid_mime_type`). The bucket already exists
  (owner-confirmed); nothing in this pass creates it.
- No Supabase Postgres use: **Neon stays the only application
  database.** Supabase is used for private file storage only, via the
  Storage REST API. The app does not use Supabase Auth.

## Environment variables (exact names, owner-approved)

| Name | Kind | How it is set |
| --- | --- | --- |
| `SUPABASE_URL` | Plain variable | `https://bvpejiepcxbmapgjyoyu.supabase.co` — ships in `wrangler.jsonc` `[vars]`. Not a secret (it is the public project URL). |
| `SUPABASE_STORAGE_BUCKET` | Plain variable | `student-id-images` — ships in `wrangler.jsonc` `[vars]`. |
| `STORAGE_DRIVER` | Plain variable | `supabase` — ships in `wrangler.jsonc` `[vars]`. (`local` is refused in production by the code; `r2` is no longer the plan.) |
| `SUPABASE_SECRET_KEY` | **Cloudflare encrypted Worker secret** | Set **by the owner separately** (dashboard: Worker → Settings → Variables and Secrets, or `wrangler secret put SUPABASE_SECRET_KEY`). **Never** a value in the repo, docs, tests, logs, or the client bundle. No value for this key exists in this environment. |

Rules that bind every variable above:

- **No `VITE_*` Supabase variable.** `VITE_*` values are build-time
  flags that reach the browser; no Supabase value — and no secret of
  any kind — ever goes in one.
- **No anon / publishable key is used anywhere.** The app never sends
  an anon key, and no anon key is configured.
- The old name `SUPABASE_SERVICE_ROLE_KEY` is **not used** — do not set
  it. The current name is `SUPABASE_SECRET_KEY`.

## Authentication — the verified `apikey`-only rule

Verified against the official Supabase API-keys documentation on
2026-11-28:

- The new secret key is an **opaque string, NOT a JWT**. It maps to the
  `service_role` Postgres role and bypasses RLS. It is server-only.
- **Send the key on the `apikey` header ONLY. NEVER send it as
  `Authorization: Bearer`.** Official docs: "Send publishable and
  secret keys on the `apikey` header, not on `Authorization: Bearer`.
  Because the keys aren't JWTs, anything that tries to verify one as a
  JWT fails. For migration compatibility the `verify_jwt` platform
  check accepts them on either header, but passing that check doesn't
  authenticate the caller."
- Rationale: a non-JWT key cannot be verified as a JWT, so sending it
  as a Bearer token fails authentication; the `verify_jwt` check
  accepting it on either header is migration compatibility only and
  does not authenticate the caller.
- The server-side Storage calls carry no user session, so **no
  `Authorization` header is sent at all** on Supabase Storage calls —
  `apikey` only. Legacy JWT (`eyJ…`) service-role keys are rejected by
  the adapter at construction.
- A secret key sent from a browser is rejected by Supabase with HTTP
  401 (User-Agent match). That is defense in depth only — the code
  must still never send the key from the browser, and never does.

## Key handling

- `SUPABASE_SECRET_KEY` lives only as a Cloudflare encrypted Worker
  secret, set by the owner. It is never in the repo, never in a doc,
  never in a test, never in a log, never in the client bundle, and
  never in chat.
- **Never log the key, even partially.** No prefix, no first/last
  characters, no length, no hash of the key in any log or error
  message. The only key-like strings permitted in docs/tests are
  synthetic fixtures (see below).
- Synthetic test fixtures: tests use the literal placeholder
  `sb_secret_test-...` — a clearly-marked synthetic fixture, never a
  real key. No other key-like string appears in this document.
- If the key is ever exposed, rotate it in the Supabase dashboard and
  update the Worker secret; removal from source/docs alone is not
  rotation.

## Storage API (verified)

Base URL: `{SUPABASE_URL}/storage/v1`. All calls are server-side only,
with the `apikey` header carrying `SUPABASE_SECRET_KEY`.

| Operation | Request |
| --- | --- |
| Upload | `POST /object/{bucket}/{path}` |
| Download | `GET /object/{bucket}/{path}` |
| Delete | `DELETE /object/{bucket}/{path}` |
| Exists | `HEAD /object/{bucket}/{path}` |
| Signed URL | `POST /object/sign/{bucket}/{path}` with body `{"expiresIn": 900}` → `{"signedURL": "/storage/v1/object/sign/…?token=…"}` |

Implementation: `SupabaseStorageAdapter` in `src/lib/storage.server.ts`
(raw Storage REST API, no SDK, no extra dependency), selected by
`STORAGE_DRIVER=supabase`.

## Object keys, validation, and what is stored

- Storage key format: `id-documents/<userId>/<requestId>/<side>`,
  where `<side>` is `front` or `back`. (Same format for registration
  and document recovery.)
- Validation before storage: ID images are JPEG/PNG/WebP only,
  magic-byte checked against the declared content type, 1 byte to
  5 MiB (`MAX_ID_IMAGE_BYTES = 5 * 1024 * 1024`). Routine/result PDFs
  are validated separately (`%PDF` magic, up to 30 MiB,
  `MAX_PDF_BYTES`) — the bucket's 30 MB limit is the ceiling for
  both.
- Only the storage key, byte size and SHA-256 hex are persisted in the
  database (`id_documents` table). Image bytes, base64 and signed URLs
  are never logged or stored in the DB.
- Signed-URL lifetime: 900 seconds (`ID_IMAGE_URL_TTL_SECONDS = 900`).

## RLS — required state

- **ZERO permissive policies on `storage.objects`** — deny by default.
  `service_role` bypasses RLS; ownership is enforced in Neon, not in
  Supabase.
- Do **NOT** create an `auth.uid()`-based policy: the app does not use
  Supabase Auth, so no such policy can express ownership here.
- Verification SQL (read-only — run in the Supabase SQL Editor):
  ```sql
  select policyname, roles, cmd from pg_policies
  where schemaname = 'storage' and tablename = 'objects';
  -- expect zero rows
  select id, public from storage.buckets where id = 'student-id-images';
  -- expect public = false
  ```

## Who can view an ID image

- **Admin view (implemented):** `getIdImageImpl` /
  `getIdImageBytesImpl` in `src/lib/admin/review.server.ts` — admin
  role from `admin_roles` (`platform_admin` only since migration
  0034 removed the `university_moderator` role 2026-12-10), 900 s
  signed URL, and an `ID_IMAGE_VIEWED` audit row.
- **Student view of their own image (approved):** a dedicated server
  function guarded by `authMiddleware`, a Neon ownership check (the
  requesting user must own the verification request), a 900 s signed
  URL, and an `ID_IMAGE_VIEWED_BY_OWNER` audit row. Students never
  view stored images through any other path, and never receive the
  secret key or a direct bucket URL.
- No image is ever publicly reachable: there is no public URL for any
  stored object.

## What did NOT change

- **Neon is still the only application database.** No Supabase Postgres
  use, no migration needed for this change.
- **Better Auth is unchanged** — sessions, secrets and the auth flow
  are untouched by the storage change.
- **Registration / verification workflow is unchanged** — same steps,
  same Gemini verification path, same admin review flow; only the
  storage backend behind `StorageAdapter` changed.
- **R2 adapter code is kept** in `src/lib/storage.server.ts` (unused
  while `STORAGE_DRIVER=supabase`). Only the invalid `wrangler.jsonc`
  `r2_buckets` placeholder block is removed.

## Staging verification checklist (not yet run)

All with **synthetic test identities and synthetic test images only**
— never a real student ID card. Each item must be observed, not
assumed:

- [ ] Synthetic upload / view / delete round-trip against the real
      bucket: a synthetic registration stores both images under
      `id-documents/<userId>/<requestId>/<side>`; the objects appear
      in the Supabase dashboard object list; the test objects are
      deleted afterwards.
- [ ] Anon-key negative test: a request using an anon/publishable key
      (or no key) cannot read an object — it is rejected.
- [ ] Signed-URL expiry check: a signed URL works inside its 900 s
      lifetime and stops working after it expires.
- [ ] Bucket-private check: `public = false` for `student-id-images`
      (SQL above) and no public URL serves any stored object.
- [ ] RLS zero-policy verification: the `pg_policies` SQL above
      returns zero rows.
- [ ] Health endpoint storage check: `GET /api/health` reports the
      storage configuration state (configuration presence only — the
      health check never exposes a secret).

## Sources

- Official Supabase API-keys documentation (crawled 2026-11-28) — the
  `apikey`-only header rule and the non-JWT nature of new secret keys.
- `src/lib/storage.server.ts` (`SupabaseStorageAdapter`,
  `ID_IMAGE_URL_TTL_SECONDS = 900`, `MAX_ID_IMAGE_BYTES`),
  `src/lib/registration/register.server.ts` (key format),
  `src/lib/admin/review.server.ts` (admin image view + audit).
- Owner-confirmed facts: bucket `student-id-images` (private, 30 MB,
  JPEG/PNG/WebP + PDF), project URL, free project already exists.
- Companion docs: `docs/CLOUD_MIGRATION_STATUS.md` (row 4),
  `docs/CLOUD_DEPLOYMENT_RUNBOOK.md` (§5),
  `docs/FREE_TIER_AND_DEPLOYMENT.md` (Supabase free-tier section),
  `docs/ACCESS_REQUIREMENTS.md` (P0-3).

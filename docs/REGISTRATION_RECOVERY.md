# Registration document recovery (Stream A)

## The gap

Registration creates the account + verification request in one transaction
and uploads the two ID images in a separate step. When the upload failed
(storage unconfigured, R2 down, network cut mid-upload), the account
existed with no documents and no way back: resubmission only covers
REJECTED requests, and a fresh registration is blocked by the duplicate
email / student-ID guards. The applicant was stuck.

## The fix

`src/lib/registration/document-recovery.server.ts` (+
`document-recovery.functions.ts` wrappers, `document-recovery.test.ts`):

- A pending applicant re-uploads front/back against the **same** account
  and **same** verification request — nothing here ever creates a second
  account, profile, or request row. Once both documents are present and
  valid, a fresh verification attempt is queued (Gemini + decision, same
  as first submission).
- **Auth:** status token (SHA-256 hashed, scoped to one request, 7-day
  expiry — the token issued at registration) **or** signed-in session.
  Never applicationId alone. Unknown / expired / consumed / another
  applicant's token → the same 404 as an unknown application. Recovery
  does **not** consume the status token (uploading is not a terminal
  delivery), so status polling keeps working. No protected access is
  granted in any non-active state.
- **States** (derived from existing rows — no schema change, no
  `migrations/0005`): `PENDING_DOCUMENTS` (a side missing),
  `PENDING_REVIEW` (both present; `verificationNeverRan` when `ocr_json`
  is NULL, i.e. Gemini never ran), `PROCESSING` (a retry started within
  the last 5 min per the audit marker, no verdict yet),
  `FAILED_RETRYABLE` (`verification_failed`), `VERIFIED`, `REJECTED`
  (recovery refuses — use resubmission), `SUSPENDED` (contact an admin).
- **Idempotency:** the storage key is deterministic
  (`id-documents/<userId>/<requestId>/<side>`), so a re-upload overwrites
  the same object, and the `id_documents` write is an UPSERT on the
  unique `(verification_request_id, side)` pair — no duplicate rows or
  requests. A storage failure after the first side is saved writes
  nothing to the DB, so the next attempt converges.
- **Guards (in-transaction, request row locked `FOR UPDATE`):** only a
  *different* `active` student holding the (normalised) student ID blocks
  recovery; no other open request for the user; suspended/active and
  rejected requests refuse. Recovery takes **no** name / ID / email /
  password input, so registered originals are never overwritten — the
  stored ID is normalised only for the duplicate comparison.
- **Rate limit:** 5 recovery mutations per user per 15 min (in-memory
  sliding window; per-instance best-effort on Workers — the durable abuse
  trail is the `audit_logs` rows). Reads are not rate-limited.
- **Failures:** storage down → 503, state stays `PENDING_DOCUMENTS`;
  Gemini 503 after a successful upload → documents saved, request stays
  `pending_review`, result reports `verification.outcome: "unavailable"`
  (never a false success); Gemini 503 on a retry-only call → 503
  `VERIFICATION_UNAVAILABLE`, state stays retryable;
  `verification_failed` → re-upload returns the request to
  `pending_review` (old reason kept in the audit row).

## UI

- `/verification` loads the recovery state with the same credential as
  the status lookup and shows an in-place panel when the application can
  be fixed: re-upload photos, and/or “Try verification again” (which
  re-reads the stored photos server-side).
- `/register` tells the truth on an upload failure
  (`STORAGE_NOT_CONFIGURED` / `STORAGE_UPLOAD_FAILED`): “Your account was
  created, but your ID photos could not be uploaded. Sign in, then upload
  them from your verification page.” It never tells the student to
  register again.

## What is NOT done here (follow-ups, not edits made)

- `src/lib/registration-api.ts` does not yet wrap the recovery server
  functions (the verification page imports them directly) and does not
  carry `partialRegistration` through `ApiError` — the register page
  therefore keys its notice off the storage error code, not the partial
  payload. Wiring the wrappers + the `partialRegistration` field into
  `registration-api.ts` is a small follow-up.
- The recovery `parseRecoveryFormData` validator lives in
  `document-recovery.functions.ts` and is not covered by `node:test`
  (server-function modules are not imported by the test suites, same as
  `registration.functions.ts`); it is covered by `tsc`.
- No live end-to-end proof: no Neon DB, R2 bucket, or Gemini key is
  configured in this environment, so the real storage + Gemini paths are
  IMPLEMENTED BUT NOT VERIFIED. The unit suite
  (`document-recovery.test.ts`, 33 tests) covers the flow with fakes.

## Tests

`node --experimental-strip-types --test src/lib/registration/document-recovery.test.ts`
— 33/33 pass. `tsc --noEmit --ignoreDeprecations 5.0` — exit 0.

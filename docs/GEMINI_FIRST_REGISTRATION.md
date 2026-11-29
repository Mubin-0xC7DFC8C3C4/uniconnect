# Gemini in first registration — decision record (Stream C, 2026-11-28)

## Decision: WIRE IT

Gemini verification now runs in the first-submission path, synchronously,
after both ID images are stored — the same attempt, the same runner, the
same decision function as document recovery and resubmission. The previous
state (first submission never ran Gemini, so every registration sat in
`pending_review` for an admin while recovery/resubmit auto-verified) was
an accident of wiring order, not a policy. It is fixed, not documented
around.

## The single consistent policy

Stated once, enforced by one shared runner
(`src/lib/registration/verification-runner.server.ts`,
`runVerificationWithImages` + `attemptVerification`):

1. **Gemini runs after the documents are stored, never before** — in
   first registration, in document recovery (re-upload and retry), and
   in resubmission. The images sent are the bytes just stored (or
   re-read from storage for a retry), never client-supplied URLs.
2. **A submission never fails because verification could not run.**
   No Gemini key, API down, timeout, or DB error while recording the
   verdict → the request stays `pending_review` and the response
   reports `verification: { attempted: true, outcome: "unavailable" }`.
   The admin queue owns the request; the applicant can retry
   verification from `/verification` via document recovery (the
   request is `pending_review` with `ocr_json` NULL, i.e. the
   `verificationNeverRan` retryable state).
3. **Uncertainty never auto-verifies.** The decision function
   (`src/lib/verification/verify-id.server.ts`, `decideVerification`)
   routes every uncertain case to `manual_review` with reasons + field
   evidence for an admin. The hard-mismatch list is closed
   (high-confidence ID/name contradiction, confidently expired card,
   duplicate verified student ID). The model's own verdict is advisory:
   a model `AUTO_VERIFY` never overrides a failed gate.
4. **No false "AI verified" claim, ever.** `auto_verified` is recorded
   only when `decideAndRecordVerification` writes it after all gates
   pass. An `unavailable` outcome is reported as unavailable, not as
   a success and not as a failure of the registration itself.
5. **One runner, three callers.** `registration.functions.ts`
   (`submitRegistration`), `document-recovery.functions.ts` and
   `resubmit.functions.ts` all call `runVerificationWithImages`. The
   previous per-file inline closures are deleted; the policy cannot
   drift between flows again without touching the shared module.

### Behaviour change in resubmission (part of this fix)

Previously a Gemini outage during resubmission returned a 503
`VERIFICATION_UNAVAILABLE` failure to the applicant even though the
resubmission itself had succeeded server-side (new request
`pending_review`). That contradicted rules 2 and 4. `resubmit.server.ts`
now uses the same fail-closed `attemptVerification`: the resubmission
returns `ok: true` with `verification.outcome: "unavailable"` and the
request stays `pending_review`, retryable via recovery. Document
recovery already behaved this way; no change was needed there.

## CPU cost and the Workers Free tier

Measured locally (Node, two 5 MiB images — see
`docs/WORKERS_COMPATIBILITY.md` §5):

| Step | Local CPU | vs Free 10 ms budget |
| --- | --- | --- |
| Gemini request `JSON.stringify` (13.34 MiB body) | ~78 ms | 7.8× over |
| base64 + SHA-256 of both images | ~12 ms | — |
| Parse + Zod-validate model reply | ~0.02 ms | fine |
| Decision + recording | ~3 ms | fine |
| **Total verification flow** | **~105 ms** | **~10× over Free** |

Implications, stated plainly:

- **On Workers Free (10 ms CPU/invocation) this flow exceeds the CPU
  budget, in first registration exactly as in recovery and
  resubmission.** Wiring it into first submission does not create a new
  Free-tier problem; it extends an existing one to the path where it
  belongs. The owner's decision on Workers Paid ($5/mo, 30 s CPU) is
  still pending — until it is approved, Gemini verification can exceed
  the Free CPU limit on ANY path that runs it, and the invocation may
  error (Error 1101) instead of recording a decision. The request then
  stays `pending_review` (the decision write never ran) and is
  retryable — the failure mode is "manual review", not a false verify.
- **The Gemini call itself is network I/O, not CPU**: the 120 s
  `GEMINI_TIMEOUT_MS` is wall-clock waiting. The applicant waits for
  the verdict in the submit response (synchronous by design, same as
  recovery/resubmit) — first registration now takes as long as a Gemini
  call takes, up to the 120 s timeout. If the client gives up first,
  the registration still completed server-side and the status page
  shows the real state.
- **No weakening was done to fit Free.** Scrypt stays as Better Auth
  ships it; no image downscaling, no smaller model, no skipped gate.
  Those are owner decisions, not silent optimisations (see
  `docs/WORKERS_COMPATIBILITY.md` §8).

## What changed (files)

- `src/lib/registration/verification-runner.server.ts` (new) —
  `runVerificationWithImages` (validate → `analyzeIdCard` →
  `decideAndRecordVerification` in one transaction; throws
  `GeminiUnavailableError` when Gemini cannot run) and
  `attemptVerification` (fail-closed wrapper → `decided` /
  `unavailable` / `not_attempted`).
- `src/lib/registration/registration.functions.ts` —
  `submitRegistration` runs the attempt after `uploadIdDocuments`
  succeeds; `RegisterFnResult` gains `verification` and `status` is now
  the request status after the attempt (`pending_review` |
  `auto_verified` | `manual_review` | `rejected`).
- `src/lib/registration/resubmit.server.ts` — uses
  `attemptVerification`; `ResubmitResult` gains `verification`;
  `RunVerificationFn` is now the runner's type.
- `src/lib/registration/resubmit.functions.ts`,
  `src/lib/registration/document-recovery.functions.ts` — inline
  runners replaced with the shared runner (no behaviour change in
  recovery; resubmission gains the fail-closed outage behaviour above).
- `src/lib/registration/first-registration-verification.test.ts`
  (new) — 8 tests: runner records AUTO_VERIFY and MANUAL_REVIEW
  correctly; no-key throws `GeminiUnavailableError`; wrapper maps all
  three decisions to request statuses; Gemini 503 and generic runner
  failures both report `unavailable` without throwing; null runner
  reports `not_attempted`; resubmission outage does not fail the
  resubmission.

## Tests

```
node --experimental-strip-types --test src/lib/registration/first-registration-verification.test.ts
# 8 pass, 0 fail
```

## Residuals / follow-ups (not done here)

1. **Client contract — DONE (coordinator, 2026-11-28).**
   `submitRegistration` and `submitResubmission` in
   `registration-api.ts` now pass through the real post-attempt
   `status` and the `verification` outcome (previously hardcoded
   `"pending_review"` with `verification` dropped); `resubmit.server.ts`
   also no longer hardcodes `"pending_review"` in `ResubmitResult`
   when the attempt decided. The register page still navigates to
   `/verification` regardless — it does not yet use the passed-through
   fields to say "verified" / "under manual review" / "verification
   unavailable" on the spot; the status page polls the real state by
   token, so nothing is wrong today, but that page copy is a
   follow-up.
2. **Stale doc line — DONE (coordinator, 2026-11-28).**
   `docs/WORKERS_COMPATIBILITY.md` §5 now records the wiring.
3. **Latency.** The synchronous attempt means a slow Gemini call
   delays the submit response (up to 120 s). If that proves painful,
   the alternative is an async queue — but there is no queue/cron on
   this stack today, so that is a design decision for the owner, not a
   silent change.
4. **Live proof outstanding.** No real Gemini call has been run from
   this codebase yet (no key configured in this environment); the
   wiring is unit-tested with synthetic analyses and fake adapters.
   The first real call must be observed in staging with a synthetic
   card before any production claim.

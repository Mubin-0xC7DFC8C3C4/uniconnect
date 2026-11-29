-- 0012_gemini_consent.sql — Gemini verification consent record (2026-11-29).
--
-- Records the student's explicit consent to automated (Gemini) ID
-- verification on the verification request, with the timestamp it was
-- given. Consent is NECESSARY but NOT SUFFICIENT for a Gemini send:
-- the verification runner also requires the
-- GEMINI_ID_VERIFICATION_ENABLED flag (default OFF), which must stay
-- OFF unless an authorized data-protection arrangement exists (see
-- render.yaml / .env.example). With the flag off, or without consent,
-- the request routes to MANUAL university review (pending_review) and
-- Gemini is never called. Consent is optional on the form — a student
-- who does not consent can still register; verification is then manual.
--
-- NUMBERING: 0006-0011 are reserved for the in-progress faculty
-- migrations (stashed 2026-11-28, not yet in main). This file is
-- numbered 0012 so it cannot collide with them when that work lands.
-- Purely additive, safe to re-run (IF NOT EXISTS / guarded).
alter table if exists verification_requests
  add column if not exists gemini_consent boolean not null default false;
alter table if exists verification_requests
  add column if not exists gemini_consent_at timestamptz;

/**
 * Activation link/session lifetimes — CONSTANTS ONLY.
 *
 * The student activation link + session implementation that used to
 * live in this file was DELETED by the owner correction of 2026-11-30:
 * an approved student now logs in directly with their email and
 * password — there is no student activation link, session, or OTP any
 * more, and no new `activation_tokens` / `activation_sessions` row is
 * ever minted for a student. The two lifetime constants below are
 * retained ONLY because the faculty activation flow
 * (`src/lib/faculty/activation.server.ts`) imports them for its own
 * HMAC-signed link/session lifetimes, and the faculty files were out
 * of scope for this correction. A follow-up may move these constants
 * into `src/lib/faculty/activation-tokens.ts` and delete this file;
 * until then, do NOT re-add student activation logic here.
 */

/** Activation LINK lifetime: 7 days from issue (owner decision D3). */
export const ACTIVATION_LINK_TTL_DAYS = 7;
/** Activation SESSION lifetime: 60 minutes from creation. */
export const ACTIVATION_SESSION_TTL_MINUTES = 60;

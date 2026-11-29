/**
 * Gemini ID-card verification adapter (server-only).
 *
 * Calls Google's Generative Language API (`gemini-3.5-flash-lite`) with the
 * two ID card images as base64 `inlineData` and asks for a STRICT structured
 * JSON verdict. Plain `fetch` — no Google SDK dependency.
 *
 * MODEL HISTORY (verified 2026-11-28 from Google's official pages):
 * `gemini-2.5-flash` was the original model. Google deprecated it:
 * "Gemini 2.5 Flash (`gemini-2.5-flash`) is deprecated and is no longer
 * available to select in Google AI Studio. Effective December 1, 2026, all
 * API requests to `gemini-2.5-flash` will automatically route to Gemini 3.5
 * Flash-Lite (`gemini-3.5-flash-lite`) and be billed at Gemini 3.5
 * Flash-Lite rates." (https://ai.google.dev/gemini-api/docs/pricing,
 * § Gemini 2.5 Flash; same wording on
 * https://ai.google.dev/gemini-api/docs/deprecations#gemini-2.5-flash-models,
 * shutdown date 2026-12-01.) The code therefore names the replacement
 * directly instead of relying on the auto-route. `gemini-3.5-flash-lite`
 * is free-tier eligible (input/output "Free of charge" on the same
 * pricing page) and supports structured outputs (see its model page:
 * https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite),
 * so the `responseSchema` contract below is unchanged. Note also:
 * "Access to the 2.5 models is limited to users who have actively used
 * them in the past" (deprecations page) — a brand-new API key may not be
 * able to call `gemini-2.5-flash` at all, so the switch is not only
 * future-proofing. The new model has NEVER been called live from this
 * repo (no `GEMINI_API_KEY` exists in this environment): its real
 * verdict quality/latency on MU cards is UNVERIFIED until staging
 * (see docs/REGISTRATION_AUTH_DEPLOYMENT.md staging checks).
 *
 * SECURITY / PRIVACY
 * - API key comes from `GEMINI_API_KEY` (server env only). Unset -> fail closed
 *   with 503 `VERIFICATION_UNAVAILABLE`; never fall back to "verified".
 * - Images are passed in as base64 by the caller, which MUST have fetched them
 *   server-side from storage (never from client-supplied URLs — a client URL
 *   would let a caller make the server analyse an arbitrary image / SSRF).
 * - Never log image bytes or the API key. Logs carry only SHA-256 prefixes of
 *   the image payloads, the verdict, and timings.
 * - No reference images are committed. The prompt describes the expected
 *   Metropolitan University card layout IN WORDS ONLY (see `GEMINI_PROMPT`).
 *   The layout description below is GENERIC design wording only — it contains
 *   no student name, photo, student ID, blood group, or any other personal
 *   data from any real card, and no reference image bytes, base64, URL, or
 *   hash of a personal card is ever added to this repo.
 * - REFERENCE STORAGE (safest practical option, if reference material is
 *   ever needed at runtime): keep any reference image OUTSIDE the repo, in a
 *   private R2 bucket (or deploy-time-only secure storage) readable only by
 *   the server, gitignored, and never in git history. If no secure reference
 *   is available at runtime the system must say so honestly: the
 *   verification record carries `referenceAvailable: false` when the prompt
 *   alone was used (see `decideAndRecordVerification` in
 *   `./verify-id.server.ts`), and a reference SHA-256 is recorded only when
 *   a reference actually calibrated the prompt. A reference image is a
 *   layout aid only — it is never sent to the model and never proof of
 *   authenticity (see the prompt's explicit instruction).
 *
 * RESPONSE HANDLING
 * - A well-formed HTTP 200 whose body is unparseable or violates the expected
 *   schema is REJECTED as `MANUAL_REVIEW` (never auto-verified, never a crash).
 * - Transport / API errors THROW (fail closed — never fall back to "verified"):
 *   - 429 (rate-limited) and 5xx are RETRIED, bounded (2 retries, jittered
 *     exponential backoff honouring `Retry-After` when present), then throw
 *     `GeminiUnavailableError` (503 `VERIFICATION_UNAVAILABLE`).
 *   - 400 / 401 are a configuration problem (bad request shape / bad or
 *     missing key permissions), NOT transient: they throw `GeminiConfigError`
 *     immediately with no retry, and are logged loudly — retrying them
 *     would only burn quota while the deployment stays broken.
 *   - Other 4xx, timeouts and network failures throw `GeminiUnavailableError`
 *     with no retry.
 * - The API key is sent ONLY on the `x-goog-api-key` header — never in the
 *   URL (`?key=` would land the key in logs, proxies and error reports).
 */
import { createHash } from "node:crypto";
import { z } from "zod";

export const GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_ENDPOINT =
  `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

/**
 * Whether automated Gemini ID verification may run at all (2026-11-29,
 * owner decision).
 *
 * The gate is an explicit opt-in env flag, default OFF:
 * `GEMINI_ID_VERIFICATION_ENABLED=true` enables it, anything else
 * (unset, "false", any other value) disables it. It must stay OFF in
 * production unless an appropriately authorized data-protection
 * arrangement exists (a paid tier or a university arrangement — an
 * owner/university decision, never assumed). Reason: on Google's
 * Gemini API Free Tier, submitted prompts/responses may be used to
 * improve Google's products and may be read by human reviewers, and
 * the terms warn against submitting sensitive/personal information to
 * the Unpaid Services — a student's consent to the university does not
 * waive Google's terms. So with the flag off, real student ID
 * verification routes to MANUAL university review and Gemini is never
 * called for real students. The flag is only meaningful together with
 * the student's recorded consent (see `shouldRunGeminiVerification`
 * in `./registration/verification-runner.server.ts`): both must be
 * true. In synthetic test environments the flag may be set to "true"
 * to exercise the Gemini path with non-personal test data.
 *
 * Reads `process.env` at call time (not import time) so tests can flip
 * it per case.
 */
export function isGeminiIdVerificationEnabled(): boolean {
  return process.env.GEMINI_ID_VERIFICATION_ENABLED?.trim().toLowerCase() === "true";
}

/**
 * HTTP timeout for a single Gemini attempt. 30 s: the call runs inside the
 * synchronous registration request, so a longer timeout holds that request
 * (and the invocation) far beyond what the flow can use. On timeout the
 * request fails closed to `pending_review` and document recovery can
 * retry it — there is deliberately NO async verification queue (owner
 * design decision); the timeout is the bound, not the queue.
 */
export const GEMINI_TIMEOUT_MS = 30_000;

/** Retries after the first attempt, for 429 / 5xx ONLY (never for 4xx). */
export const GEMINI_MAX_RETRIES = 2;
/** Base delay before the first retry (ms); doubled per retry, plus jitter. */
export const GEMINI_RETRY_BASE_DELAY_MS = 1_000;
/** Jitter added to each retry delay (0..this ms), so concurrent retries spread. */
export const GEMINI_RETRY_JITTER_MS = 250;
/** A `Retry-After` delay is honoured up to this cap (ms). */
export const GEMINI_MAX_RETRY_AFTER_MS = 60_000;

/** Verdicts the model may return. */
export const geminiVerdictSchema = z.enum([
  "AUTO_VERIFY",
  "MANUAL_REVIEW",
  "HARD_MISMATCH",
]);
export type GeminiVerdict = z.infer<typeof geminiVerdictSchema>;

const fieldConfidenceSchema = z.object({
  studentId: z.number().min(0).max(1),
  fullName: z.number().min(0).max(1),
  university: z.number().min(0).max(1),
  department: z.number().min(0).max(1),
  batch: z.number().min(0).max(1),
});
export type GeminiFieldConfidence = z.infer<typeof fieldConfidenceSchema>;

/** The structured output contract. `null` = field not found / not legible. */
export const geminiAnalysisSchema = z.object({
  front: z.object({
    readable: z.boolean(),
    studentId: z.string().nullable(),
    fullName: z.string().nullable(),
    university: z.string().nullable(),
    department: z.string().nullable(),
    batch: z.string().nullable(),
    address: z.string().nullable(),
    validity: z.string().nullable(),
    fieldConfidence: fieldConfidenceSchema,
  }),
  back: z.object({
    readable: z.boolean(),
    university: z.string().nullable(),
    address: z.string().nullable(),
    validity: z.string().nullable(),
    expired: z.boolean(),
  }),
  checks: z.object({
    sameImageTwice: z.boolean(),
    looksLikeIdCard: z.boolean(),
    blankOrUnrelated: z.boolean(),
    possibleManipulationSignals: z.array(z.string()),
    manipulationConfidence: z.number().min(0).max(1),
  }),
  overallConfidence: z.number().min(0).max(1),
  verdict: geminiVerdictSchema,
  reasons: z.array(z.string()),
});
export type GeminiAnalysis = z.infer<typeof geminiAnalysisSchema>;

export type GeminiInput = {
  /** Front image bytes, base64-encoded (fetched server-side from storage). */
  frontBase64: string;
  frontMimeType: "image/jpeg" | "image/png" | "image/webp";
  /** Back image bytes, base64-encoded (fetched server-side from storage). */
  backBase64: string;
  backMimeType: "image/jpeg" | "image/png" | "image/webp";
  /**
   * SHA-256 (hex) of a reference card image used to calibrate the prompt, if
   * any. The image itself is NEVER stored or sent — only this hash, kept in the
   * verification record for auditability.
   */
  referenceSha256?: string;
};

/** Result of one adapter call, including timing for observability. */
export type GeminiCallResult = {
  analysis: GeminiAnalysis;
  /** Milliseconds the Gemini HTTP call took. */
  durationMs: number;
  /** First 12 hex chars of the SHA-256 of each image payload (log-safe). */
  frontShaPrefix: string;
  backShaPrefix: string;
};

/**
 * Thrown when verification cannot run at all (no key, API down, timeout).
 * Fail closed: callers surface HTTP 503 `VERIFICATION_UNAVAILABLE`.
 */
export class GeminiUnavailableError extends Error {
  readonly status = 503;
  readonly code = "VERIFICATION_UNAVAILABLE";
  constructor(message = "ID verification is temporarily unavailable") {
    super(message);
    this.name = "GeminiUnavailableError";
  }
}

/**
 * Thrown for 400 / 401 responses: the request or the key is wrong, which
 * is a DEPLOYMENT configuration problem, not a transient outage — so it
 * is never retried. Extends `GeminiUnavailableError` so every existing
 * fail-closed path (503 `VERIFICATION_UNAVAILABLE`, request stays
 * `pending_review`) still applies; the distinct class + message is what
 * tells an operator "fix the config" instead of "wait out the outage".
 * Callers MUST NOT treat this as transient: alert on it, do not retry.
 */
export class GeminiConfigError extends GeminiUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = "GeminiConfigError";
  }
}

/** Parse a `Retry-After` header value (delay-seconds or HTTP-date) to ms. */
export function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.min(GEMINI_MAX_RETRY_AFTER_MS, seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(
      0,
      Math.min(GEMINI_MAX_RETRY_AFTER_MS, dateMs - Date.now()),
    );
  }
  return null;
}

/** Delay before retry `attempt` (0 = first retry): backoff, or Retry-After. */
export function geminiRetryDelayMs(
  attempt: number,
  retryAfterMs: number | null,
): number {
  if (retryAfterMs !== null) return retryAfterMs;
  return (
    GEMINI_RETRY_BASE_DELAY_MS * 2 ** attempt +
    Math.random() * GEMINI_RETRY_JITTER_MS
  );
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** SHA-256 hex of a base64 payload (log-safe fingerprint, never the bytes). */
export function sha256Base64(base64: string): string {
  return createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");
}

function shaPrefix(base64: string): string {
  return sha256Base64(base64).slice(0, 12);
}

/**
 * The `responseSchema` sent to Gemini so the model returns strict JSON.
 * Mirrors `geminiAnalysisSchema` (kept as a plain object because the API
 * takes a JSON Schema document, not a Zod schema).
 */
export const GEMINI_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    front: {
      type: "OBJECT",
      properties: {
        readable: { type: "BOOLEAN" },
        studentId: { type: "STRING" },
        fullName: { type: "STRING" },
        university: { type: "STRING" },
        department: { type: "STRING" },
        batch: { type: "STRING" },
        address: { type: "STRING" },
        validity: { type: "STRING" },
        fieldConfidence: {
          type: "OBJECT",
          properties: {
            studentId: { type: "NUMBER" },
            fullName: { type: "NUMBER" },
            university: { type: "NUMBER" },
            department: { type: "NUMBER" },
            batch: { type: "NUMBER" },
          },
          required: ["studentId", "fullName", "university", "department", "batch"],
        },
      },
      required: [
        "readable",
        "studentId",
        "fullName",
        "university",
        "department",
        "batch",
        "address",
        "validity",
        "fieldConfidence",
      ],
    },
    back: {
      type: "OBJECT",
      properties: {
        readable: { type: "BOOLEAN" },
        university: { type: "STRING" },
        address: { type: "STRING" },
        validity: { type: "STRING" },
        expired: { type: "BOOLEAN" },
      },
      required: ["readable", "university", "address", "validity", "expired"],
    },
    checks: {
      type: "OBJECT",
      properties: {
        sameImageTwice: { type: "BOOLEAN" },
        looksLikeIdCard: { type: "BOOLEAN" },
        blankOrUnrelated: { type: "BOOLEAN" },
        possibleManipulationSignals: {
          type: "ARRAY",
          items: { type: "STRING" },
        },
        manipulationConfidence: { type: "NUMBER" },
      },
      required: [
        "sameImageTwice",
        "looksLikeIdCard",
        "blankOrUnrelated",
        "possibleManipulationSignals",
        "manipulationConfidence",
      ],
    },
    overallConfidence: { type: "NUMBER" },
    verdict: { type: "STRING", enum: ["AUTO_VERIFY", "MANUAL_REVIEW", "HARD_MISMATCH"] },
    reasons: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["front", "back", "checks", "overallConfidence", "verdict", "reasons"],
} as const;

/**
 * Prompt: describes the expected Metropolitan University student ID card
 * layout IN WORDS ONLY (no reference image is sent or committed).
 *
 * The layout description is GENERIC design wording only — no personal data
 * from any real card (no names, photos, student IDs, or blood groups).
 *
 * Front (expected): a white card; at the top centre the university name in
 * Bengali script; below it "Metropolitan" in large blue bold lettering with
 * red/blue/grey swoosh bars; "UNIVERSITY" with a large red U; a boxed
 * "Student ID Card" heading; a portrait photo on the left in a bordered box;
 * to the right, the full name in large bold, an "ID No. :" field, a
 * "Programme :" field (degree + batch), and a "Blood Group :" field; the
 * Registrar's signature with the "Registrar" title at the bottom right; a
 * bottom stripe in grey/red/blue.
 * Back (expected): a white card; a vertical boxed "Validity : ..." text on
 * the left edge; in the centre "If found kindly return to:" in italic, the
 * Bengali university name, "Metropolitan University" in large bold, an
 * address line in Bateshwar, Sylhet, and hotline/phone/email/web contact
 * lines. Both sides share the same university branding, the same validity
 * format, and the same contact block — check the two sides for consistency
 * on those points.
 *
 * Cards may be photographed at a slight angle or rotated; read rotated text
 * where possible. Transcribe exactly what is printed — never guess a field,
 * never copy the registration data into a field you cannot read. Use `null`
 * for any field you cannot read, and lower the field confidence accordingly.
 *
 * VISUAL SIMILARITY IS NOT PROOF OF AUTHENTICITY. A card that merely looks
 * like the layout described above — right colours, headings, and fields —
 * may still be forged, edited, or belong to someone else. Layout match is
 * only evidence that the image is shaped like a Metropolitan University
 * card; it proves nothing about who the card belongs to or whether it is
 * genuine. When anything is uncertain — illegible fields, inconsistent
 * front/back details, signs of tampering, or low confidence — recommend
 * MANUAL_REVIEW so a human admin decides. Never auto-verify on layout
 * similarity alone.
 */
export const GEMINI_PROMPT = [
  "You are verifying a Metropolitan University (Sylhet, Bangladesh) student ID card.",
  "Two images follow: the FRONT of the card, then the BACK of the card.",
  "Transcribe exactly what is printed on each side. Never guess a field you cannot read;",
  "use null for unreadable fields and lower that field's confidence.",
  "Never invent values, and never copy any outside information into a field.",
  "EXPECTED FRONT LAYOUT (generic description only): white card; top centre the university",
  "name in Bengali script; below it 'Metropolitan' in large blue bold with red/blue/grey",
  "swoosh bars; 'UNIVERSITY' with a large red U; a boxed 'Student ID Card' heading; a",
  "portrait photo on the left in a bordered box; to the right the full name in large bold,",
  "an 'ID No. :' field, a 'Programme :' field (degree + batch), and a 'Blood Group :' field;",
  "the Registrar signature with the 'Registrar' title at the bottom right; a bottom stripe",
  "in grey/red/blue.",
  "EXPECTED BACK LAYOUT (generic description only): white card; a vertical boxed",
  "'Validity : ...' text on the left edge; centre 'If found kindly return to:' in italic,",
  "the Bengali university name, 'Metropolitan University' in large bold, an address line in",
  "Bateshwar, Sylhet, and hotline/phone/email/web contact lines.",
  "FRONT/BACK CONSISTENCY: both sides must share the same university branding, the same",
  "validity format, and the same contact block. Flag any inconsistency between the two",
  "sides (different university name, different validity, different contact block, or a",
  "layout that matches on one side only) in reasons and lower overallConfidence.",
  "IMPORTANT — VISUAL SIMILARITY IS NOT PROOF OF AUTHENTICITY: a card that merely looks",
  "like the layout above may still be forged, edited, or belong to someone else. Layout",
  "match only shows the image is shaped like a Metropolitan University card. When anything",
  "is uncertain — illegible fields, inconsistent front/back details, signs of tampering,",
  "or low confidence — recommend MANUAL_REVIEW so a human admin decides. Never",
  "auto-verify on layout similarity alone.",
  "Front: read studentId (the student ID number), fullName, university, department/programme,",
  "batch (admission year/session), address, and validity/expiry if printed.",
  "Back: read university, address, and validity/expiry if printed; say whether the card",
  "is expired (validity date in the past) based on any printed validity date.",
  "Checks: sameImageTwice = true if both images show the same side / are the same image;",
  "looksLikeIdCard = false if an image is not an ID card at all;",
  "blankOrUnrelated = true if an image is blank, a solid colour, a screenshot of unrelated",
  "content, or not a card photo; possibleManipulationSignals lists visible signs of tampering",
  "(inconsistent fonts, pasted-over text, mismatched photo edges, digital artefacts) with",
  "manipulationConfidence 0-1 (0 = no sign of tampering).",
  "overallConfidence is your confidence 0-1 that the card is a genuine, legible Metropolitan",
  "University student ID card belonging to one student.",
  "verdict: AUTO_VERIFY only if every field is legible and consistent; HARD_MISMATCH only if",
  "you are highly confident the card contradicts the claimed identity (wrong ID/name, expired);",
  "otherwise MANUAL_REVIEW. reasons: short machine-readable reason codes.",
  "Return ONLY the JSON object matching the response schema.",
].join("\n");

/** Build the `generateContent` request body (pure — unit-testable). */
export function buildGeminiRequestBody(input: GeminiInput): Record<string, unknown> {
  return {
    contents: [
      {
        parts: [
          { text: GEMINI_PROMPT },
          {
            inlineData: {
              mimeType: input.frontMimeType,
              data: input.frontBase64,
            },
          },
          {
            inlineData: {
              mimeType: input.backMimeType,
              data: input.backBase64,
            },
          },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: GEMINI_RESPONSE_SCHEMA,
      // NO `temperature` / `top_p` / `top_k` here — deliberately removed
      // 2026-11-28 with the model switch to `gemini-3.5-flash-lite`.
      // Google's migration guide for Gemini 3.5 Flash-Lite
      // (https://ai.google.dev/gemini-api/docs/whats-new-gemini-3.6#api-changes-and-parameter-updates)
      // states sampling parameters are deprecated on Gemini 3.x models:
      // "The API ignores these parameters and returns an error in future
      // model generations. Remove these parameters from all requests."
      // Determinism comes from the `responseSchema` (strict JSON) plus
      // the prompt's explicit transcription rules, not from temperature.
    },
  };
}

/** Extract the model's JSON text from a `generateContent` response body. */
export function extractGeminiText(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const candidates = (body as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const parts = (candidates[0] as { content?: { parts?: unknown } }).content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const text = (parts[0] as { text?: unknown }).text;
  return typeof text === "string" && text.trim() ? text : null;
}

/**
 * Parse + validate the model's raw JSON text.
 *
 * Returns a valid `GeminiAnalysis`, or `null` when the text is unparseable or
 * schema-violating. Callers MUST treat `null` as `MANUAL_REVIEW` (see
 * `manualReviewFallback`) — never as an error to retry into a verify.
 */
export function parseGeminiAnalysis(rawText: string | null): GeminiAnalysis | null {
  if (!rawText) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  const result = geminiAnalysisSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/** Fallback analysis used when the model's output cannot be trusted. */
export function manualReviewFallback(reason: string): GeminiAnalysis {
  return {
    front: {
      readable: false,
      studentId: null,
      fullName: null,
      university: null,
      department: null,
      batch: null,
      address: null,
      validity: null,
      fieldConfidence: {
        studentId: 0,
        fullName: 0,
        university: 0,
        department: 0,
        batch: 0,
      },
    },
    back: {
      readable: false,
      university: null,
      address: null,
      validity: null,
      expired: false,
    },
    checks: {
      sameImageTwice: false,
      looksLikeIdCard: false,
      blankOrUnrelated: true,
      possibleManipulationSignals: [],
      manipulationConfidence: 0,
    },
    overallConfidence: 0,
    verdict: "MANUAL_REVIEW",
    reasons: [reason],
  };
}

export type GeminiFetch = typeof fetch;

/**
 * Run Gemini ID-card analysis on two server-fetched card images.
 *
 * Retries 429 / 5xx ONLY (bounded: 2 retries, jittered backoff honouring
 * `Retry-After`); 400 / 401 throw `GeminiConfigError` immediately (a
 * config problem — retrying burns quota while the deployment stays
 * broken); other failures throw `GeminiUnavailableError` with no retry.
 * Each attempt has its own `GEMINI_TIMEOUT_MS` timeout.
 *
 * @throws {GeminiConfigError} on 400 / 401 — fix the deployment config.
 * @throws {GeminiUnavailableError} when `GEMINI_API_KEY` is unset, the API
 *   call itself fails (non-2xx after retries / timeout / network), or
 *   retries are exhausted. Fail closed — the caller must surface 503
 *   `VERIFICATION_UNAVAILABLE` and keep the request pending.
 * @returns the parsed analysis; unparseable / schema-violating model output
 *   is returned as a `MANUAL_REVIEW` fallback, NOT thrown.
 */
export async function analyzeIdCard(
  input: GeminiInput,
  deps: {
    fetchImpl?: GeminiFetch;
    apiKey?: string;
    timeoutMs?: number;
    /** Test override: replaces the real retry sleep (records the delay). */
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<GeminiCallResult> {
  const apiKey = deps.apiKey ?? process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new GeminiUnavailableError(
      "GEMINI_API_KEY is not configured — ID verification is unavailable",
    );
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? GEMINI_TIMEOUT_MS;
  const sleep = deps.sleep ?? defaultSleep;
  const startedAt = Date.now();
  const frontShaPrefix = shaPrefix(input.frontBase64);
  const backShaPrefix = shaPrefix(input.backBase64);
  const requestBody = JSON.stringify(buildGeminiRequestBody(input));

  let response: Response | null = null;
  let lastRetryableStatus = 0;
  for (let attempt = 0; attempt <= GEMINI_MAX_RETRIES; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        // The key travels ONLY on the `x-goog-api-key` header (Google's
        // documented header alternative to `?key=`): a key in the URL
        // lands in logs, proxies and error reports. The URL itself
        // carries no credential.
        response = await fetchImpl(GEMINI_ENDPOINT, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: requestBody,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      // Timeout / network failure: fail closed, NO retry — only 429/5xx
      // are retried. Never include the key or the image payload in the
      // error — only the (safe) failure kind.
      const kind = err instanceof Error && err.name === "AbortError" ? "timeout" : "network";
      console.error(
        `[gemini] call failed (${kind}) front=${frontShaPrefix} back=${backShaPrefix}`,
      );
      throw new GeminiUnavailableError(`Gemini request failed (${kind})`);
    }

    if (response.ok) break;

    // 400 / 401 = the deployment is misconfigured (bad key, bad request
    // shape). Loud, immediate, never retried: retrying would only burn
    // quota while the deployment stays broken.
    if (response.status === 400 || response.status === 401) {
      console.error(
        `[gemini] CONFIG ERROR status=${response.status} — check GEMINI_API_KEY (valid key, Generative Language API enabled) and the request shape; NOT retried front=${frontShaPrefix} back=${backShaPrefix}`,
      );
      throw new GeminiConfigError(
        `Gemini rejected the request (HTTP ${response.status}): check the Gemini API key and configuration — this is not a transient outage`,
      );
    }

    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt === GEMINI_MAX_RETRIES) {
      lastRetryableStatus = response.status;
      break;
    }
    const retryAfterMs = parseRetryAfterMs(
      response.headers.get("retry-after"),
    );
    const delayMs = geminiRetryDelayMs(attempt, retryAfterMs);
    console.warn(
      `[gemini] retryable status=${response.status} attempt=${attempt + 1}/${GEMINI_MAX_RETRIES} retrying in ${delayMs}ms front=${frontShaPrefix} back=${backShaPrefix}`,
    );
    await sleep(delayMs);
    response = null;
  }

  const durationMs = Date.now() - startedAt;
  if (!response || !response.ok) {
    // Do NOT log the response body: error payloads can echo request data.
    const status = response?.status ?? lastRetryableStatus;
    console.error(
      `[gemini] API error status=${status} front=${frontShaPrefix} back=${backShaPrefix} durationMs=${durationMs}`,
    );
    throw new GeminiUnavailableError(`Gemini API returned ${status}`);
  }

  const body: unknown = await response.json().catch(() => null);
  const rawText = extractGeminiText(body);
  const parsed = parseGeminiAnalysis(rawText);
  const analysis = parsed ?? manualReviewFallback("gemini_response_unparseable");
  if (!parsed) {
    console.warn(
      `[gemini] unparseable/schema-violating output -> MANUAL_REVIEW front=${frontShaPrefix} back=${backShaPrefix} durationMs=${durationMs}`,
    );
  } else {
    console.info(
      `[gemini] verdict=${analysis.verdict} overallConfidence=${analysis.overallConfidence} front=${frontShaPrefix} back=${backShaPrefix} durationMs=${durationMs}` +
        (input.referenceSha256 ? ` referenceSha256=${input.referenceSha256.slice(0, 12)}` : ""),
    );
  }
  return { analysis, durationMs, frontShaPrefix, backShaPrefix };
}

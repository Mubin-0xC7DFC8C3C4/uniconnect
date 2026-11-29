import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  analyzeIdCard,
  buildGeminiRequestBody,
  extractGeminiText,
  GEMINI_MAX_RETRIES,
  GEMINI_MODEL,
  GEMINI_TIMEOUT_MS,
  GEMINI_PROMPT,
  GeminiConfigError,
  GeminiUnavailableError,
  manualReviewFallback,
  parseGeminiAnalysis,
  sha256Base64,
  type GeminiAnalysis,
} from "./gemini.server.ts";

function validAnalysis(overrides: Partial<GeminiAnalysis> = {}): GeminiAnalysis {
  return {
    front: {
      readable: true,
      studentId: "MU-123456",
      fullName: "Ayesha Rahman",
      university: "Metropolitan University",
      department: "Computer Science and Engineering",
      batch: "2023",
      address: "Sylhet",
      validity: "2027-06-30",
      fieldConfidence: {
        studentId: 0.95,
        fullName: 0.93,
        university: 0.97,
        department: 0.9,
        batch: 0.85,
      },
    },
    back: {
      readable: true,
      university: "Metropolitan University",
      address: "Sylhet",
      validity: "2027-06-30",
      expired: false,
    },
    checks: {
      sameImageTwice: false,
      looksLikeIdCard: true,
      blankOrUnrelated: false,
      possibleManipulationSignals: [],
      manipulationConfidence: 0.05,
    },
    overallConfidence: 0.92,
    verdict: "AUTO_VERIFY",
    reasons: [],
    ...overrides,
  };
}

const B64 = Buffer.from("fake-image-bytes").toString("base64");

describe("GEMINI_PROMPT (generic layout description, words only)", () => {
  it("contains the generic front/back layout markers", () => {
    for (const marker of [
      "Student ID Card",
      "Metropolitan",
      "ID No.",
      "Programme :",
      "Blood Group :",
      "Registrar",
      "Validity :",
      "If found kindly return to:",
      "Bateshwar, Sylhet",
      "swoosh",
    ]) {
      assert.ok(GEMINI_PROMPT.includes(marker), `prompt is missing marker: ${marker}`);
    }
  });

  it("requires front/back consistency checks", () => {
    assert.match(GEMINI_PROMPT, /FRONT\/BACK CONSISTENCY/);
    assert.match(GEMINI_PROMPT, /same university branding/);
    assert.match(GEMINI_PROMPT, /same contact block/);
  });

  it("states visual similarity is NOT proof of authenticity and uncertain cases go to manual review", () => {
    assert.match(GEMINI_PROMPT, /VISUAL SIMILARITY IS NOT PROOF OF AUTHENTICITY/);
    assert.match(GEMINI_PROMPT, /Never\s*\n?auto-verify on layout similarity alone/);
    assert.match(GEMINI_PROMPT, /recommend MANUAL_REVIEW so a human admin decides/);
  });

  it("contains no reference image payload, URL, or personal data", () => {
    assert.doesNotMatch(GEMINI_PROMPT, /data:image\//);
    assert.doesNotMatch(GEMINI_PROMPT, /base64/);
    assert.doesNotMatch(GEMINI_PROMPT, /https?:\/\/\S*image/i);
    // No long digit runs (student IDs) and no base64-looking blobs.
    assert.doesNotMatch(GEMINI_PROMPT, /\b\d{6,}\b/);
    assert.doesNotMatch(GEMINI_PROMPT, /[A-Za-z0-9+/]{40,}={0,2}/);
  });
});

describe("parseGeminiAnalysis", () => {
  it("accepts a valid structured response", () => {
    const parsed = parseGeminiAnalysis(JSON.stringify(validAnalysis()));
    assert.equal(parsed?.verdict, "AUTO_VERIFY");
    assert.equal(parsed?.front.studentId, "MU-123456");
  });

  it("rejects unparseable text", () => {
    assert.equal(parseGeminiAnalysis("not json at all"), null);
    assert.equal(parseGeminiAnalysis(""), null);
    assert.equal(parseGeminiAnalysis(null), null);
  });

  it("rejects schema-violating responses (missing fields, bad ranges)", () => {
    const missing = validAnalysis();
    // @ts-expect-error deliberately malformed for the test
    delete missing.front;
    assert.equal(parseGeminiAnalysis(JSON.stringify(missing)), null);
    const badRange = validAnalysis({ overallConfidence: 1.5 });
    assert.equal(parseGeminiAnalysis(JSON.stringify(badRange)), null);
    const badVerdict = validAnalysis({ verdict: "MAYBE" as never });
    assert.equal(parseGeminiAnalysis(JSON.stringify(badVerdict)), null);
  });
});

describe("manualReviewFallback", () => {
  it("is always MANUAL_REVIEW with the reason kept", () => {
    const fallback = manualReviewFallback("gemini_response_unparseable");
    assert.equal(fallback.verdict, "MANUAL_REVIEW");
    assert.deepEqual(fallback.reasons, ["gemini_response_unparseable"]);
    assert.equal(fallback.overallConfidence, 0);
  });
});

describe("buildGeminiRequestBody / extractGeminiText", () => {
  it("sends JSON mode with a response schema and both images as inlineData", () => {
    const body = buildGeminiRequestBody({
      frontBase64: B64,
      frontMimeType: "image/jpeg",
      backBase64: B64,
      backMimeType: "image/png",
    });
    const config = body.generationConfig as Record<string, unknown>;
    assert.equal(config.responseMimeType, "application/json");
    assert.ok(config.responseSchema);
    const parts = (
      (body.contents as { parts: unknown[] }[])[0].parts as Record<string, unknown>[]
    );
    assert.equal(parts.length, 3);
    assert.equal((parts[1].inlineData as Record<string, unknown>).mimeType, "image/jpeg");
    assert.equal((parts[2].inlineData as Record<string, unknown>).mimeType, "image/png");
  });

  it("extracts the model text from a generateContent body", () => {
    const text = extractGeminiText({
      candidates: [{ content: { parts: [{ text: '{"verdict":"MANUAL_REVIEW"}' }] } }],
    });
    assert.equal(text, '{"verdict":"MANUAL_REVIEW"}');
    assert.equal(extractGeminiText({}), null);
    assert.equal(extractGeminiText(null), null);
  });
});

describe("GEMINI_MODEL (2.5 Flash deprecated — auto-routes 2026-12-01)", () => {
  it("names gemini-3.5-flash-lite, never the deprecated gemini-2.5-flash", () => {
    // Verified 2026-11-28 from Google's official pricing page
    // (https://ai.google.dev/gemini-api/docs/pricing, § Gemini 2.5 Flash)
    // and deprecations page
    // (https://ai.google.dev/gemini-api/docs/deprecations#gemini-2.5-flash-models):
    // "Effective December 1, 2026, all API requests to `gemini-2.5-flash`
    // will automatically route to Gemini 3.5 Flash-Lite
    // (`gemini-3.5-flash-lite`)". The code names the replacement directly
    // instead of relying on the auto-route. If Google deprecates this
    // model too, this test fails loudly on purpose — update the constant
    // and re-verify from the official page, do not just change the test.
    assert.equal(GEMINI_MODEL, "gemini-3.5-flash-lite");
    assert.notEqual(GEMINI_MODEL, "gemini-2.5-flash");
  });

  it("sends no deprecated sampling parameters (temperature / top_p / top_k)", () => {
    // Google's Gemini 3.5 Flash-Lite migration guide
    // (https://ai.google.dev/gemini-api/docs/whats-new-gemini-3.6#api-changes-and-parameter-updates):
    // sampling parameters are deprecated on Gemini 3.x — "The API ignores
    // these parameters and returns an error in future model generations.
    // Remove these parameters from all requests."
    const body = buildGeminiRequestBody({
      frontBase64: B64,
      frontMimeType: "image/jpeg",
      backBase64: B64,
      backMimeType: "image/jpeg",
    });
    const config = body.generationConfig as Record<string, unknown>;
    assert.equal("temperature" in config, false);
    assert.equal("top_p" in config, false);
    assert.equal("top_k" in config, false);
    // The structured-output contract itself is unchanged.
    assert.equal(config.responseMimeType, "application/json");
    assert.ok(config.responseSchema);
  });
});

describe("analyzeIdCard", () => {
  it("fails closed 503 VERIFICATION_UNAVAILABLE when GEMINI_API_KEY is unset", async () => {
    await assert.rejects(
      () =>
        analyzeIdCard(
          { frontBase64: B64, frontMimeType: "image/jpeg", backBase64: B64, backMimeType: "image/jpeg" },
          { apiKey: "" },
        ),
      (err: unknown) => {
        assert.ok(err instanceof GeminiUnavailableError);
        assert.equal(err.status, 503);
        assert.equal(err.code, "VERIFICATION_UNAVAILABLE");
        return true;
      },
    );
  });

  it("returns the parsed analysis on a well-formed model reply", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(validAnalysis()) }] } }],
        }),
        { status: 200 },
      )) as typeof fetch;
    const result = await analyzeIdCard(
      { frontBase64: B64, frontMimeType: "image/jpeg", backBase64: B64, backMimeType: "image/jpeg" },
      { apiKey: "test-key", fetchImpl },
    );
    assert.equal(result.analysis.verdict, "AUTO_VERIFY");
    assert.ok(result.durationMs >= 0);
    assert.equal(result.frontShaPrefix, sha256Base64(B64).slice(0, 12));
  });

  it("maps unparseable model output to MANUAL_REVIEW (not a throw)", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "garbage {{{" }] } }],
        }),
        { status: 200 },
      )) as typeof fetch;
    const result = await analyzeIdCard(
      { frontBase64: B64, frontMimeType: "image/jpeg", backBase64: B64, backMimeType: "image/jpeg" },
      { apiKey: "test-key", fetchImpl },
    );
    assert.equal(result.analysis.verdict, "MANUAL_REVIEW");
    assert.deepEqual(result.analysis.reasons, ["gemini_response_unparseable"]);
  });

  it("maps a low-confidence model reply to MANUAL_REVIEW (never auto-verify)", async () => {
    const lowConfidence = validAnalysis({
      overallConfidence: 0.3,
      verdict: "MANUAL_REVIEW",
      reasons: ["front_unreadable", "name_unconfirmed"],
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
          studentId: 0.1,
          fullName: 0.1,
          university: 0.2,
          department: 0.1,
          batch: 0.1,
        },
      },
    });
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(lowConfidence) }] } }],
        }),
        { status: 200 },
      )) as typeof fetch;
    const result = await analyzeIdCard(
      { frontBase64: B64, frontMimeType: "image/jpeg", backBase64: B64, backMimeType: "image/jpeg" },
      { apiKey: "test-key", fetchImpl },
    );
    assert.equal(result.analysis.verdict, "MANUAL_REVIEW");
    assert.equal(result.analysis.overallConfidence, 0.3);
  });

  it("throws 503 on API errors (non-2xx)", async () => {
    const fetchImpl = (async () => new Response("error", { status: 500 })) as typeof fetch;
    await assert.rejects(
      () =>
        analyzeIdCard(
          { frontBase64: B64, frontMimeType: "image/jpeg", backBase64: B64, backMimeType: "image/jpeg" },
          { apiKey: "test-key", fetchImpl, sleep: async () => undefined },
        ),
      (err: unknown) => err instanceof GeminiUnavailableError && err.status === 503,
    );
  });

  it("uses a 30 s timeout bound (not 120 s) for the synchronous registration request", () => {
    assert.equal(GEMINI_TIMEOUT_MS, 30_000);
  });

  it("sends the API key ONLY on the x-goog-api-key header — never in the URL", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      seen.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(validAnalysis()) }] } }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    await analyzeIdCard(
      { frontBase64: B64, frontMimeType: "image/jpeg", backBase64: B64, backMimeType: "image/jpeg" },
      { apiKey: "test-key-abc123", fetchImpl },
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers["x-goog-api-key"], "test-key-abc123");
    assert.doesNotMatch(seen[0].url, /test-key-abc123/);
    assert.doesNotMatch(seen[0].url, /key=/);
    assert.doesNotMatch(seen[0].url, /\?/);
  });

  it("retries a 429 once it honours Retry-After, then succeeds", async () => {
    let calls = 0;
    const delays: number[] = [];
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "2" },
        });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(validAnalysis()) }] } }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const result = await analyzeIdCard(
      { frontBase64: B64, frontMimeType: "image/jpeg", backBase64: B64, backMimeType: "image/jpeg" },
      {
        apiKey: "test-key",
        fetchImpl,
        sleep: async (ms: number) => {
          delays.push(ms);
        },
      },
    );
    assert.equal(result.analysis.verdict, "AUTO_VERIFY");
    assert.equal(calls, 2);
    // Retry-After: 2 (seconds) is honoured exactly, not the backoff.
    assert.deepEqual(delays, [2000]);
  });

  it("retries a 500 with jittered backoff when no Retry-After is present, then succeeds", async () => {
    let calls = 0;
    const delays: number[] = [];
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) return new Response("boom", { status: 500 });
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(validAnalysis()) }] } }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const result = await analyzeIdCard(
      { frontBase64: B64, frontMimeType: "image/jpeg", backBase64: B64, backMimeType: "image/jpeg" },
      {
        apiKey: "test-key",
        fetchImpl,
        sleep: async (ms: number) => {
          delays.push(ms);
        },
      },
    );
    assert.equal(result.analysis.verdict, "AUTO_VERIFY");
    assert.equal(calls, 2);
    // First retry: base 1000 ms + jitter 0..250 ms.
    assert.equal(delays.length, 1);
    assert.ok(delays[0] >= 1000 && delays[0] < 1250, `delay ${delays[0]} not in [1000, 1250)`);
  });

  it("gives up after the bounded retries on a persistent 500", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("boom", { status: 500 });
    }) as typeof fetch;
    await assert.rejects(
      () =>
        analyzeIdCard(
          { frontBase64: B64, frontMimeType: "image/jpeg", backBase64: B64, backMimeType: "image/jpeg" },
          { apiKey: "test-key", fetchImpl, sleep: async () => undefined },
        ),
      (err: unknown) => err instanceof GeminiUnavailableError && err.status === 503,
    );
    assert.equal(calls, 1 + GEMINI_MAX_RETRIES);
    assert.equal(GEMINI_MAX_RETRIES, 2);
  });

  it("gives up after the bounded retries on a persistent 429 (free-tier burst) and fails closed", async () => {
    // Free-tier per-minute bursts hit 429; the adapter retries twice
    // (honouring Retry-After) and then throws — the caller routes the
    // request to manual review, never to a false verify.
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "1" },
      });
    }) as typeof fetch;
    await assert.rejects(
      () =>
        analyzeIdCard(
          { frontBase64: B64, frontMimeType: "image/jpeg", backBase64: B64, backMimeType: "image/jpeg" },
          { apiKey: "test-key", fetchImpl, sleep: async () => undefined },
        ),
      (err: unknown) => err instanceof GeminiUnavailableError && err.status === 503,
    );
    assert.equal(calls, 1 + GEMINI_MAX_RETRIES);
  });

  it("maps 401 to GeminiConfigError immediately with NO retry (still fail-closed 503)", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("unauthenticated", { status: 401 });
    }) as typeof fetch;
    await assert.rejects(
      () =>
        analyzeIdCard(
          { frontBase64: B64, frontMimeType: "image/jpeg", backBase64: B64, backMimeType: "image/jpeg" },
          { apiKey: "test-key", fetchImpl, sleep: async () => undefined },
        ),
      (err: unknown) => {
        assert.ok(err instanceof GeminiConfigError);
        // Distinct class, same fail-closed surface as before.
        assert.ok(err instanceof GeminiUnavailableError);
        assert.equal((err as GeminiUnavailableError).status, 503);
        return true;
      },
    );
    assert.equal(calls, 1);
  });

  it("maps 400 to GeminiConfigError immediately with NO retry", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("bad request", { status: 400 });
    }) as typeof fetch;
    await assert.rejects(
      () =>
        analyzeIdCard(
          { frontBase64: B64, frontMimeType: "image/jpeg", backBase64: B64, backMimeType: "image/jpeg" },
          { apiKey: "test-key", fetchImpl, sleep: async () => undefined },
        ),
      (err: unknown) => err instanceof GeminiConfigError,
    );
    assert.equal(calls, 1);
  });
});

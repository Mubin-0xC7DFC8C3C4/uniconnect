import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRegistrationFormData } from "./registration/registration-inputs.ts";
import { ID_IMAGE_MAX_BYTES } from "./file-validation.ts";
import { RateLimitError } from "./rate-limit.server.ts";

function validForm(): FormData {
  const form = new FormData();
  form.append("fullName", "Ayesha Rahman");
  form.append("studentId", "MU-123456");
  form.append("phone", "+8801712345678");
  form.append("personalEmail", "student@example.com");
  form.append("password", "password123");
  form.append("confirmPassword", "password123");
  form.append(
    "idFront",
    new File(["front-bytes"], "front.jpg", { type: "image/jpeg" }),
  );
  form.append(
    "idBack",
    new File(["back-bytes"], "back.jpg", { type: "image/jpeg" }),
  );
  return form;
}

/**
 * Stream C security tests: the checks that must hold before any expensive
 * server work (buffering uploads, scrypt hashing, storage writes) runs.
 */
describe("registration upload size gate (Stream C)", () => {
  it("rejects an ID image over 5 MB before any bytes are buffered", () => {
    const form = validForm();
    form.set(
      "idFront",
      new File([new Uint8Array(ID_IMAGE_MAX_BYTES + 1)], "front.jpg", {
        type: "image/jpeg",
      }),
    );
    assert.throws(
      () => parseRegistrationFormData(form),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /5 MB or smaller/);
        return true;
      },
    );
  });

  it("rejects an oversized back image too", () => {
    const form = validForm();
    form.set(
      "idBack",
      new File([new Uint8Array(ID_IMAGE_MAX_BYTES + 1)], "back.jpg", {
        type: "image/jpeg",
      }),
    );
    assert.throws(
      () => parseRegistrationFormData(form),
      /5 MB or smaller/,
    );
  });

  it("accepts an empty file at parse time (the server-side magic-byte check rejects it)", () => {
    // Empty files are NOT a buffering hazard (0 bytes), so the parser does
    // not reject them; `validateIdImage` in `register.server.ts` throws
    // ID_CARD_EMPTY server-side. This test pins that split so a future
    // parser change does not silently start accepting empty uploads
    // end-to-end — the server check is the backstop.
    const form = validForm();
    form.set("idFront", new File([], "front.jpg", { type: "image/jpeg" }));
    const parsed = parseRegistrationFormData(form);
    assert.equal(parsed.front.size, 0);
  });

  it("still accepts small valid images (regression)", () => {
    const parsed = parseRegistrationFormData(validForm());
    assert.equal(parsed.front.name, "front.jpg");
    assert.equal(parsed.back.name, "back.jpg");
    assert.equal(parsed.fields.personalEmail, "student@example.com");
  });

  it("the shared 5 MB constant is what the gate enforces", () => {
    assert.equal(ID_IMAGE_MAX_BYTES, 5 * 1024 * 1024);
  });
});

describe("rate-limit failure shape (Stream C)", () => {
  it("RateLimitError carries the 429 + RATE_LIMITED contract the server-function failure union needs", () => {
    const err = new RateLimitError(42);
    assert.equal(err.status, 429);
    assert.equal(err.code, "RATE_LIMITED");
    assert.equal(err.retryAfterSeconds, 42);
    // The server-function `toFailure` helpers only forward errors that carry
    // both a string `code` and a numeric `status` — this shape is what makes
    // a limiter rejection surface as `{ ok: false, code, status }` instead
    // of a generic thrown 500.
    const record = err as unknown as { code?: unknown; status?: unknown };
    assert.equal(typeof record.code, "string");
    assert.equal(typeof record.status, "number");
  });

  it("retryAfterSeconds is at least 1 second", () => {
    assert.equal(new RateLimitError(0).retryAfterSeconds, 1);
    assert.equal(new RateLimitError(-5).retryAfterSeconds, 1);
  });
});

// ── CSRF on getConnectorReadiness (Stream D, S-14) ──────────────────────────

describe("connector readiness CSRF (S-14)", () => {
  it("getConnectorReadiness runs assertSameSiteRequest before answering", () => {
    // Wiring pin, not a behavioural test: the handler needs a TanStack
    // Start request context (`getRequest()` throws outside one), so no
    // node --test can invoke it directly — the same reason no handler-level
    // CSRF test exists for the S-06 public POSTs. This pins the check
    // against silent removal; a live-browser pass (same-origin succeeds,
    // cross-site POST fails 403) is still a staging check.
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(
      join(here, "app-data", "readiness.ts"),
      "utf8",
    );
    assert.match(source, /assertSameSiteRequest\(\)/);
    assert.ok(
      source.indexOf("assertSameSiteRequest()") <
        source.indexOf("isConnectorTokenReady()"),
      "the CSRF check must run before the readiness answer",
    );
  });
});

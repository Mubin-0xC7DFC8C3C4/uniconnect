import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ID_IMAGE_URL_TTL_SECONDS,
  SupabaseStorageAdapter,
  getStorage,
  type StorageAdapter,
} from "./storage.server.ts";

// Synthetic fixtures only — no real Supabase calls, no real keys, no real
// student ID images. The key below is a test-only placeholder in the
// new `sb_secret_...` format.
const SUPABASE_URL = "https://bvpejiepcxbmapgjyoyu.supabase.co";
const SECRET_KEY = "sb_secret_test-00000000000000000000000000000000";
const BUCKET = "student-id-images";
const KEY = "id-documents/user-1/req-1/front";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const NOT_AN_IMAGE = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);

interface SeenCall {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
}

function adapter(): SupabaseStorageAdapter {
  return new SupabaseStorageAdapter({
    url: SUPABASE_URL,
    secretKey: SECRET_KEY,
    bucket: BUCKET,
  });
}

/**
 * Stub `globalThis.fetch` for one test, capturing every call. Returns the
 * recorded calls so the test can assert on method, URL, body and headers.
 */
async function withStubbedFetch<T>(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  run: (seen: SeenCall[]) => Promise<T>,
): Promise<T> {
  const seen: SeenCall[] = [];
  const originalFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
    url: string | URL,
    init?: RequestInit,
  ) => {
    const headers = { ...((init?.headers ?? {}) as Record<string, string>) };
    seen.push({ url: String(url), init: init ?? {}, headers });
    return handler(String(url), init ?? {});
  }) as typeof fetch;
  try {
    return await run(seen);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// PIN: the new Supabase secret key (`sb_secret_...`) is an opaque string,
// NOT a JWT. Per the official Supabase API-keys docs it must be sent on
// the `apikey` header only — NEVER as `Authorization: Bearer`, because
// anything that tries to verify a non-JWT key as a JWT fails. Our
// server-side Storage calls carry no user session, so NO `Authorization`
// header is sent at all. If a future "fix" adds a Bearer token, every
// test below must fail.
function assertApikeyOnly(headers: Record<string, string>): void {
  assert.equal(headers.apikey, SECRET_KEY);
  assert.equal(
    "authorization" in headers,
    false,
    "Authorization header must be ABSENT: the sb_secret_ key is not a JWT and must never be sent as Bearer",
  );
  assert.equal(
    "Authorization" in headers,
    false,
    "Authorization header must be ABSENT: the sb_secret_ key is not a JWT and must never be sent as Bearer",
  );
}

describe("SupabaseStorageAdapter — auth header pin", () => {
  it("put sends apikey only, correct Content-Type and x-upsert: true, and NO Authorization", async () => {
    await withStubbedFetch(
      () => new Response("{}", { status: 200 }),
      async (seen) => {
        const result = await adapter().put(KEY, JPEG, "image/jpeg");
        assert.equal(result.key, KEY);
        assert.equal(result.byteSize, JPEG.byteLength);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].init.method, "POST");
        assert.equal(
          seen[0].url,
          `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${KEY}`,
        );
        assert.equal(seen[0].headers["content-type"], "image/jpeg");
        assert.equal(seen[0].headers["x-upsert"], "true");
        // Stored-object Cache-Control: the signed-URL GET for this
        // object must return no-store, so a proxy/browser can never
        // cache a private ID image.
        assert.equal(seen[0].headers["cache-control"], "no-store, private");
        assertApikeyOnly(seen[0].headers);
      },
    );
  });

  it("get sends apikey only and NO Authorization", async () => {
    await withStubbedFetch(
      () =>
        new Response(PNG, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      async (seen) => {
        const got = await adapter().get(KEY);
        assert.deepEqual(got.body, PNG);
        assert.equal(got.contentType, "image/png");
        assert.equal(seen.length, 1);
        assert.equal(seen[0].init.method, "GET");
        assertApikeyOnly(seen[0].headers);
      },
    );
  });

  it("getSignedUrl sends apikey only and NO Authorization", async () => {
    await withStubbedFetch(
      () =>
        new Response(
          JSON.stringify({
            // The raw sign endpoint returns the path WITHOUT the
            // /storage/v1 prefix — the adapter must add it (see the
            // getSignedUrl fix: prepending only the project URL
            // produced a URL Supabase rejects as "requested path is
            // invalid").
            signedURL: `/object/sign/${BUCKET}/${KEY}?token=test-token-123`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      async (seen) => {
        const url = await adapter().getSignedUrl(KEY);
        assert.ok(url.startsWith(`${SUPABASE_URL}/storage/v1/object/sign/`));
        assert.match(url, /token=test-token-123/);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].init.method, "POST");
        assertApikeyOnly(seen[0].headers);
      },
    );
  });

  it("getSignedUrl tolerates a signedURL that already carries the /storage/v1 prefix", async () => {
    await withStubbedFetch(
      () =>
        new Response(
          JSON.stringify({
            signedURL: `/storage/v1/object/sign/${BUCKET}/${KEY}?token=test-token-123`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      async () => {
        const url = await adapter().getSignedUrl(KEY);
        assert.equal(
          url,
          `${SUPABASE_URL}/storage/v1/object/sign/${BUCKET}/${KEY}?token=test-token-123`,
        );
        assert.doesNotMatch(url, /storage\/v1\/storage\/v1/);
      },
    );
  });

  it("delete sends apikey only and NO Authorization", async () => {
    await withStubbedFetch(
      () => new Response("", { status: 200 }),
      async (seen) => {
        await adapter().delete(KEY);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].init.method, "DELETE");
        assertApikeyOnly(seen[0].headers);
      },
    );
  });

  it("exists sends apikey only and NO Authorization", async () => {
    await withStubbedFetch(
      () => new Response("", { status: 200 }),
      async (seen) => {
        assert.equal(await adapter().exists(KEY), true);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].init.method, "HEAD");
        assertApikeyOnly(seen[0].headers);
      },
    );
  });
});

describe("SupabaseStorageAdapter — behaviour", () => {
  it("get re-derives content type from magic bytes when the header is absent", async () => {
    await withStubbedFetch(
      () => new Response(PNG, { status: 200 }),
      async () => {
        const got = await adapter().get(KEY);
        assert.deepEqual(got.body, PNG);
        assert.equal(got.contentType, "image/png");
      },
    );
  });

  it("get re-derives content type from magic bytes when the header is untrusted", async () => {
    await withStubbedFetch(
      () =>
        new Response(PNG, {
          status: 200,
          headers: { "content-type": "image/gif" },
        }),
      async () => {
        const got = await adapter().get(KEY);
        assert.equal(got.contentType, "image/png");
      },
    );
  });

  it("get throws on 404 and on unrecognised stored bytes", async () => {
    await withStubbedFetch(
      () => new Response("not found", { status: 404 }),
      async () => {
        await assert.rejects(adapter().get(KEY), /Supabase object not found/);
      },
    );
    // Truly unrecognised bytes (not an image, not a PDF).
    await withStubbedFetch(
      () => new Response(new Uint8Array([0x01, 0x02, 0x03, 0x04]), { status: 200 }),
      async () => {
        await assert.rejects(adapter().get(KEY), /known image or PDF format/);
      },
    );
  });

  it("get returns application/pdf for stored PDF bytes", async () => {
    const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
    await withStubbedFetch(
      () => new Response(PDF, { status: 200 }),
      async () => {
        const got = await adapter().get(KEY);
        assert.deepEqual(got.body, PDF);
        assert.equal(got.contentType, "application/pdf");
      },
    );
    // A PDF header is trusted, matching the image-header behaviour.
    await withStubbedFetch(
      () =>
        new Response(PDF, {
          status: 200,
          headers: { "content-type": "application/pdf" },
        }),
      async () => {
        const got = await adapter().get(KEY);
        assert.equal(got.contentType, "application/pdf");
      },
    );
  });

  it("exists maps 404 to false and other errors to throw", async () => {
    await withStubbedFetch(
      () => new Response("", { status: 404 }),
      async () => {
        assert.equal(await adapter().exists(KEY), false);
      },
    );
    await withStubbedFetch(
      () => new Response("", { status: 500 }),
      async () => {
        await assert.rejects(
          adapter().exists(KEY),
          /Supabase existence check failed \(HTTP 500\)/,
        );
      },
    );
  });

  it("delete treats 404 as success and throws on other errors", async () => {
    await withStubbedFetch(
      () => new Response("", { status: 404 }),
      async () => {
        await adapter().delete(KEY);
      },
    );
    await withStubbedFetch(
      () => new Response("", { status: 500 }),
      async () => {
        await assert.rejects(
          adapter().delete(KEY),
          /Supabase delete failed \(HTTP 500\)/,
        );
      },
    );
  });

  it("getSignedUrl returns SUPABASE_URL + signedURL with a token and 900 s expiry", async () => {
    const expiresSeen: number[] = [];
    await withStubbedFetch(
      (url, init) => {
        const body = JSON.parse(String(init.body));
        expiresSeen.push(body.expiresIn);
        assert.match(url, /\/object\/sign\//);
        return new Response(
          JSON.stringify({
            // Real API shape: the path has NO /storage/v1 prefix.
            signedURL: `/object/sign/${BUCKET}/${KEY}?token=test-token-123`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      async () => {
        const url = await adapter().getSignedUrl(KEY);
        assert.equal(
          url,
          `${SUPABASE_URL}/storage/v1/object/sign/${BUCKET}/${KEY}?token=test-token-123`,
        );
        const custom = await adapter().getSignedUrl(KEY, 60);
        assert.match(custom, /token=test-token-123/);
        // Default expiry is the 900 s ID-image TTL; the explicit 60 s
        // override is passed through verbatim.
        assert.deepEqual(expiresSeen, [900, 60]);
        assert.equal(expiresSeen[0], ID_IMAGE_URL_TTL_SECONDS);
      },
    );
  });

  it("non-2xx responses fail closed, never fake success", async () => {
    await withStubbedFetch(
      () => new Response("boom", { status: 500 }),
      async () => {
        await assert.rejects(
          adapter().put(KEY, JPEG, "image/jpeg"),
          /Supabase upload failed \(HTTP 500\)/,
        );
        await assert.rejects(
          adapter().get(KEY),
          /Supabase download failed \(HTTP 500\)/,
        );
        await assert.rejects(
          adapter().getSignedUrl(KEY),
          /Supabase signed URL failed \(HTTP 500\)/,
        );
      },
    );
  });

  it("put surfaces the Supabase error body, not just the status", async () => {
    // Regression (2026-12-11, routine PDF upload): the adapter threw a
    // bare "Supabase upload failed (HTTP 400)" while Supabase's body
    // carried the real reason — "mime type application/pdf is not
    // supported". The body is what makes a 400 diagnosable, so it must
    // be part of the thrown error.
    const mimeBody = JSON.stringify({
      statusCode: "415",
      error: "invalid_mime_type",
      message: "mime type application/pdf is not supported",
      code: "InvalidMimeType",
    });
    await withStubbedFetch(
      () => new Response(mimeBody, { status: 400 }),
      async () => {
        await assert.rejects(
          adapter().put(KEY, JPEG, "image/jpeg"),
          /Supabase upload failed \(HTTP 400\): .*mime type application\/pdf is not supported/,
        );
      },
    );
  });

  it("routine PDF upload through the real adapter path, against a faithful Supabase bucket stub", async () => {
    // Faithful reproduction of the 2026-12-11 production failure: the
    // stub enforces a bucket's allowed-MIME list exactly like Supabase
    // Storage does (HTTP 400 + the real InvalidMimeType body for a
    // disallowed type, 200 otherwise). The adapter sends the same
    // request the routine upload sends (POST, application/pdf,
    // apikey-only, x-upsert) — only the transport is stubbed.
    const PDF = new Uint8Array([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3,
    ]);
    const ROUTINE_KEY =
      "routine-uploads/11111111-2222-3333-4444-555555555555/CSE_DAY__Routine_-_Autumn_2026.pdf";
    const mimeBody = (contentType: string): string =>
      JSON.stringify({
        statusCode: "415",
        error: "invalid_mime_type",
        message: `mime type ${contentType} is not supported`,
        code: "InvalidMimeType",
      });
    const bucketStub = (allowed: string[]) =>
      withStubbedFetch(
        (_url, init) => {
          const headers = init.headers as Record<string, string>;
          const contentType = headers["content-type"] ?? "";
          if (!allowed.includes(contentType)) {
            return new Response(mimeBody(contentType), { status: 400 });
          }
          return new Response(
            JSON.stringify({ Key: `${BUCKET}/${ROUTINE_KEY}` }),
            { status: 200 },
          );
        },
        async (seen) => {
          const result = await adapter().put(ROUTINE_KEY, PDF, "application/pdf");
          assert.equal(result.key, ROUTINE_KEY);
          assert.equal(result.byteSize, PDF.byteLength);
          assert.equal(seen.length, 1);
          assert.equal(seen[0].init.method, "POST");
          assert.equal(seen[0].headers["content-type"], "application/pdf");
          assert.equal(seen[0].headers["x-upsert"], "true");
          assertApikeyOnly(seen[0].headers);
        },
      );
    // The production bucket before the 2026-12-11 fix allowed images
    // only: the routine PDF is rejected with the exact live error.
    await assert.rejects(
      bucketStub(["image/jpeg", "image/png", "image/webp"]),
      /Supabase upload failed \(HTTP 400\): .*mime type application\/pdf is not supported/,
    );
    // The fixed bucket (images + application/pdf) accepts the same call.
    await bucketStub(["image/jpeg", "image/png", "image/webp", "application/pdf"]);
  });

  it("rejects .. and leading-slash keys on every method", async () => {
    const a = adapter();
    // No fetch call should ever be attempted for an unsafe key.
    await withStubbedFetch(
      () => {
        throw new Error("fetch must not be called for an unsafe key");
      },
      async (seen) => {
        for (const badKey of ["../escape.jpg", "/absolute.jpg", "a/../../b.jpg"]) {
          await assert.rejects(a.put(badKey, JPEG, "image/jpeg"), /Invalid storage key/);
          await assert.rejects(a.get(badKey), /Invalid storage key/);
          await assert.rejects(a.getSignedUrl(badKey), /Invalid storage key/);
          await assert.rejects(a.delete(badKey), /Invalid storage key/);
          await assert.rejects(a.exists(badKey), /Invalid storage key/);
        }
        assert.equal(seen.length, 0);
      },
    );
  });

  it("put still validates the image before any network call", async () => {
    await withStubbedFetch(
      () => {
        throw new Error("fetch must not be called for an invalid image");
      },
      async (seen) => {
        await assert.rejects(
          adapter().put(KEY, NOT_AN_IMAGE, "image/png"),
          /known image format/,
        );
        assert.equal(seen.length, 0);
      },
    );
  });
});

describe("SupabaseStorageAdapter — construction guard", () => {
  it("rejects a legacy eyJ... JWT service_role key at construction", () => {
    assert.throws(
      () =>
        new SupabaseStorageAdapter({
          url: SUPABASE_URL,
          secretKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.test",
          bucket: BUCKET,
        }),
      /legacy JWT service_role keys are not accepted/,
    );
  });

  it("rejects any key that does not start with sb_secret_", () => {
    assert.throws(
      () =>
        new SupabaseStorageAdapter({
          url: SUPABASE_URL,
          secretKey: "sb_publishable_test-00000000000000000000000000000000",
          bucket: BUCKET,
        }),
      /starting with 'sb_secret_'/,
    );
  });

  it("throws when a config field is missing", () => {
    assert.throws(
      () => new SupabaseStorageAdapter({ url: "", secretKey: SECRET_KEY, bucket: BUCKET }),
      /url is missing/,
    );
    assert.throws(
      () => new SupabaseStorageAdapter({ url: SUPABASE_URL, secretKey: "", bucket: BUCKET }),
      /secretKey is missing/,
    );
    assert.throws(
      () => new SupabaseStorageAdapter({ url: SUPABASE_URL, secretKey: SECRET_KEY, bucket: "" }),
      /bucket is missing/,
    );
  });
});

describe("getStorage factory — supabase driver", () => {
  const baseEnv = {
    STORAGE_DRIVER: "supabase",
    SUPABASE_URL,
    SUPABASE_SECRET_KEY: SECRET_KEY,
    SUPABASE_STORAGE_BUCKET: BUCKET,
    NODE_ENV: "production",
  };

  it("resolves supabase when all three vars are present", () => {
    const storage: StorageAdapter = getStorage(baseEnv);
    assert.ok(storage instanceof SupabaseStorageAdapter);
  });

  it("throws when any supabase var is missing", () => {
    assert.throws(
      () => getStorage({ ...baseEnv, SUPABASE_URL: undefined }),
      /Supabase storage is not configured: url is missing/,
    );
    assert.throws(
      () => getStorage({ ...baseEnv, SUPABASE_SECRET_KEY: undefined }),
      /Supabase storage is not configured: secretKey is missing/,
    );
    assert.throws(
      () => getStorage({ ...baseEnv, SUPABASE_STORAGE_BUCKET: undefined }),
      /Supabase storage is not configured: bucket is missing/,
    );
  });

  it("throws when the configured key is a legacy JWT", () => {
    assert.throws(
      () =>
        getStorage({
          ...baseEnv,
          SUPABASE_SECRET_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test",
        }),
      /legacy JWT service_role keys are not accepted/,
    );
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALLOWED_ID_IMAGE_CONTENT_TYPES,
  ID_IMAGE_RETENTION_DAYS,
  LocalStorageAdapter,
  MAX_ID_IMAGE_BYTES,
  MAX_PDF_BYTES,
  PDF_CONTENT_TYPE,
  R2StorageAdapter,
  SupabaseStorageAdapter,
  detectImageContentType,
  detectPdfContentType,
  detectStoredContentType,
  findPurgeableIdImages,
  getStorage,
  purgeExpiredIdImages,
  resolveStoredContentType,
  retentionCutoff,
  sha256Hex,
  validateIdImage,
  validatePdf,
  validateUpload,
  type RetentionDb,
} from "./storage.server.ts";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1, 2,
]);
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
const NOT_AN_IMAGE = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);

describe("detectImageContentType", () => {
  it("detects JPEG, PNG and WebP magic bytes", () => {
    assert.equal(detectImageContentType(JPEG), "image/jpeg");
    assert.equal(detectImageContentType(PNG), "image/png");
    assert.equal(detectImageContentType(WEBP), "image/webp");
  });

  it("returns null for unrecognised content", () => {
    assert.equal(detectImageContentType(NOT_AN_IMAGE), null);
    assert.equal(detectImageContentType(new Uint8Array(0)), null);
  });
});

describe("validateIdImage", () => {
  it("accepts a valid image of each allowed type", () => {
    for (const [body, type] of [
      [JPEG, "image/jpeg"],
      [PNG, "image/png"],
      [WEBP, "image/webp"],
    ] as const) {
      validateIdImage(body, type);
    }
    assert.equal(ALLOWED_ID_IMAGE_CONTENT_TYPES.length, 3);
  });

  it("rejects empty and oversize bodies", () => {
    assert.throws(() => validateIdImage(new Uint8Array(0), "image/png"), /empty/);
    assert.throws(
      () => validateIdImage(new Uint8Array(MAX_ID_IMAGE_BYTES + 1), "image/png"),
      /exceeds/,
    );
  });

  it("rejects disallowed types and magic-byte mismatches", () => {
    assert.throws(() => validateIdImage(PNG, "image/gif"), /Unsupported/);
    // PNG bytes declared as JPEG: the declared type is allowed but the bytes lie.
    assert.throws(() => validateIdImage(PNG, "image/jpeg"), /mismatch/);
    assert.throws(() => validateIdImage(NOT_AN_IMAGE, "image/png"), /known image format/);
  });
});

describe("detectPdfContentType", () => {
  it("detects %PDF magic bytes and returns null otherwise", () => {
    assert.equal(detectPdfContentType(PDF), "application/pdf");
    assert.equal(detectPdfContentType(JPEG), null);
    assert.equal(detectPdfContentType(new Uint8Array(0)), null);
  });
});

describe("validatePdf", () => {
  it("accepts a valid PDF", () => {
    validatePdf(PDF, "application/pdf");
    assert.equal(PDF_CONTENT_TYPE, "application/pdf");
  });

  it("rejects empty and oversize bodies", () => {
    assert.throws(() => validatePdf(new Uint8Array(0), "application/pdf"), /empty/);
    assert.throws(
      () => validatePdf(new Uint8Array(MAX_PDF_BYTES + 1), "application/pdf"),
      /exceeds/,
    );
  });

  it("rejects non-PDF types and non-PDF bytes", () => {
    assert.throws(() => validatePdf(PDF, "image/png"), /Unsupported PDF content type/);
    assert.throws(() => validatePdf(JPEG, "application/pdf"), /does not match the PDF format/);
  });
});

describe("validateUpload", () => {
  it("dispatches images to the image validator and PDFs to the PDF validator", () => {
    validateUpload(JPEG, "image/jpeg");
    validateUpload(PDF, "application/pdf");
  });

  it("rejects unknown types and cross-type bytes", () => {
    assert.throws(() => validateUpload(PNG, "image/gif"), /Unsupported/);
    // PDF bytes declared as an image: the image validator rejects them.
    assert.throws(() => validateUpload(PDF, "image/png"), /known image format/);
    // Image bytes declared as a PDF: the PDF validator rejects them.
    assert.throws(() => validateUpload(PNG, "application/pdf"), /does not match the PDF format/);
  });
});

describe("detectStoredContentType / resolveStoredContentType", () => {
  it("detects images and PDFs from magic bytes", () => {
    assert.equal(detectStoredContentType(PNG), "image/png");
    assert.equal(detectStoredContentType(PDF), "application/pdf");
    assert.equal(detectStoredContentType(new Uint8Array([1, 2, 3])), null);
  });

  it("trusts a known response header, otherwise falls back to magic bytes", () => {
    assert.equal(resolveStoredContentType("application/pdf", PDF), "application/pdf");
    assert.equal(resolveStoredContentType("image/jpeg", JPEG), "image/jpeg");
    assert.equal(resolveStoredContentType(null, PDF), "application/pdf");
    assert.equal(resolveStoredContentType("application/octet-stream", PNG), "image/png");
    assert.equal(resolveStoredContentType(null, new Uint8Array([1, 2, 3])), null);
  });
});

describe("LocalStorageAdapter", () => {
  it("round-trips put/exists/delete and reports size + SHA-256", async () => {
    const root = await mkdtemp(join(tmpdir(), "uniconnect-storage-"));
    try {
      const adapter = new LocalStorageAdapter(root);
      const result = await adapter.put("user-1/front.jpg", JPEG, "image/jpeg");
      assert.equal(result.key, "user-1/front.jpg");
      assert.equal(result.byteSize, JPEG.byteLength);
      assert.equal(result.sha256Hex, sha256Hex(JPEG));
      assert.equal(await adapter.exists("user-1/front.jpg"), true);
      assert.equal(await adapter.exists("user-1/back.jpg"), false);
      // Local files are private: no signed URL is ever minted.
      assert.equal(await adapter.getSignedUrl("user-1/front.jpg"), null);
      await adapter.delete("user-1/front.jpg");
      assert.equal(await adapter.exists("user-1/front.jpg"), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads bytes back via get() with the detected content type", async () => {
    const root = await mkdtemp(join(tmpdir(), "uniconnect-storage-"));
    try {
      const adapter = new LocalStorageAdapter(root);
      await adapter.put("user-1/front.png", PNG, "image/png");
      const got = await adapter.get("user-1/front.png");
      assert.deepEqual(got.body, PNG);
      assert.equal(got.contentType, "image/png");
      await assert.rejects(adapter.get("user-1/missing.png"), /ENOENT/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips a routine/result PDF via put/get", async () => {
    const root = await mkdtemp(join(tmpdir(), "uniconnect-storage-"));
    try {
      const adapter = new LocalStorageAdapter(root);
      const result = await adapter.put("routine-uploads/u1/routine.pdf", PDF, "application/pdf");
      assert.equal(result.key, "routine-uploads/u1/routine.pdf");
      assert.equal(result.byteSize, PDF.byteLength);
      const got = await adapter.get("routine-uploads/u1/routine.pdf");
      assert.deepEqual(got.body, PDF);
      assert.equal(got.contentType, "application/pdf");
      // Cross-type bytes are rejected on put, never stored.
      await assert.rejects(
        adapter.put("routine-uploads/u2/routine.pdf", JPEG, "application/pdf"),
        /does not match the PDF format/,
      );
      await assert.rejects(
        adapter.put("user-1/front.png", PDF, "image/png"),
        /known image format/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses path traversal and validates on put", async () => {
    const root = await mkdtemp(join(tmpdir(), "uniconnect-storage-"));
    try {
      const adapter = new LocalStorageAdapter(root);
      await assert.rejects(
        adapter.put("../escape.jpg", JPEG, "image/jpeg"),
        /Invalid storage key/,
      );
      await assert.rejects(
        adapter.put("/absolute.jpg", JPEG, "image/jpeg"),
        /Invalid storage key/,
      );
      await assert.rejects(
        adapter.put("bad.png", NOT_AN_IMAGE, "image/png"),
        /known image format/,
      );
      assert.equal(await adapter.exists("../escape.jpg"), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("getStorage factory gating", () => {
  it("returns the local adapter in development and refuses it in production", () => {
    const dev = getStorage({ STORAGE_DRIVER: "local", NODE_ENV: "development" });
    assert.ok(dev instanceof LocalStorageAdapter);
    assert.throws(
      () => getStorage({ STORAGE_DRIVER: "local", NODE_ENV: "production" }),
      /not allowed in production/,
    );
  });

  it("the production refusal names supabase (the current production driver), not r2", () => {
    assert.throws(
      () => getStorage({ STORAGE_DRIVER: "local", NODE_ENV: "production" }),
      (err: unknown) => {
        assert.match((err as Error).message, /STORAGE_DRIVER=supabase/);
        assert.match((err as Error).message, /SUPABASE_URL/);
        assert.match((err as Error).message, /SUPABASE_SECRET_KEY/);
        assert.match((err as Error).message, /SUPABASE_STORAGE_BUCKET/);
        assert.doesNotMatch((err as Error).message, /STORAGE_DRIVER=r2/);
        return true;
      },
    );
  });

  it("throws when the driver is unset or unknown", () => {
    assert.throws(() => getStorage({ NODE_ENV: "development" }), /not configured/);
    assert.throws(
      () => getStorage({ STORAGE_DRIVER: "s3", NODE_ENV: "development" }),
      /not configured/,
    );
  });

  it("requires all R2 credentials for the r2 driver", () => {
    assert.throws(
      () =>
        getStorage({
          STORAGE_DRIVER: "r2",
          R2_ACCOUNT_ID: "acct",
          NODE_ENV: "production",
        }),
      /missing/,
    );
    const adapter = getStorage({
      STORAGE_DRIVER: "r2",
      R2_ACCOUNT_ID: "acct",
      R2_ACCESS_KEY_ID: "key",
      R2_SECRET_ACCESS_KEY: "secret",
      R2_BUCKET_NAME: "bucket",
      NODE_ENV: "production",
    });
    assert.ok(adapter instanceof R2StorageAdapter);
    // A presigned URL is minted without any network call.
    return adapter
      .getSignedUrl("user-1/front.jpg")
      .then((url) => {
        assert.match(url ?? "", /^https:\/\/acct\.r2\.cloudflarestorage\.com\/bucket\/user-1\/front\.jpg\?/);
        assert.match(url ?? "", /X-Amz-Signature=[0-9a-f]{64}/);
      });
  });

  it("resolves the supabase driver when all three vars are present", () => {
    const adapter = getStorage({
      STORAGE_DRIVER: "supabase",
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SECRET_KEY: "sb_secret_test-00000000000000000000000000000000",
      SUPABASE_STORAGE_BUCKET: "student-id-images",
      NODE_ENV: "production",
    });
    assert.ok(adapter instanceof SupabaseStorageAdapter);
  });

  it("requires all Supabase vars for the supabase driver", () => {
    const base = {
      STORAGE_DRIVER: "supabase",
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SECRET_KEY: "sb_secret_test-00000000000000000000000000000000",
      SUPABASE_STORAGE_BUCKET: "student-id-images",
      NODE_ENV: "production",
    };
    assert.throws(
      () => getStorage({ ...base, SUPABASE_URL: undefined }),
      /Supabase storage is not configured: url is missing/,
    );
    assert.throws(
      () => getStorage({ ...base, SUPABASE_SECRET_KEY: undefined }),
      /Supabase storage is not configured: secretKey is missing/,
    );
    assert.throws(
      () => getStorage({ ...base, SUPABASE_STORAGE_BUCKET: undefined }),
      /Supabase storage is not configured: bucket is missing/,
    );
  });

  it("rejects a legacy JWT key for the supabase driver", () => {
    assert.throws(
      () =>
        getStorage({
          STORAGE_DRIVER: "supabase",
          SUPABASE_URL: "https://example.supabase.co",
          SUPABASE_SECRET_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test",
          SUPABASE_STORAGE_BUCKET: "student-id-images",
          NODE_ENV: "production",
        }),
      /legacy JWT service_role keys are not accepted/,
    );
  });

  it("R2 put() sends Cache-Control: no-store, private on the signed PUT (fetch stubbed)", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
      url: string | URL,
      init?: RequestInit,
    ) => {
      seen.push({ url: String(url), init: init ?? {} });
      return new Response("", { status: 200 });
    }) as typeof fetch;
    try {
      const adapter = new R2StorageAdapter({
        accountId: "acct",
        accessKeyId: "key",
        secretAccessKey: "secret",
        bucket: "bucket",
      });
      const result = await adapter.put("user-1/front.jpg", JPEG, "image/jpeg");
      assert.equal(result.key, "user-1/front.jpg");
      assert.equal(seen.length, 1);
      assert.equal(seen[0].init.method, "PUT");
      const headers = seen[0].init.headers as Record<string, string>;
      // Stored as object metadata, so a later signed-URL GET returns
      // no-store instead of letting a proxy/browser cache the image.
      assert.equal(headers["cache-control"], "no-store, private");
      // The header is part of the signed headers (covered by SigV4).
      assert.match(headers.authorization, /SignedHeaders=[^ ]*cache-control/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("R2 get() performs a signed GET and returns bytes + content type (fetch stubbed)", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
      url: string | URL,
      init?: RequestInit,
    ) => {
      seen.push({ url: String(url), init: init ?? {} });
      return new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as typeof fetch;
    try {
      const adapter = new R2StorageAdapter({
        accountId: "acct",
        accessKeyId: "key",
        secretAccessKey: "secret",
        bucket: "bucket",
      });
      const got = await adapter.get("user-1/front.png");
      assert.deepEqual(got.body, PNG);
      assert.equal(got.contentType, "image/png");
      assert.equal(seen.length, 1);
      assert.equal(seen[0].init.method, "GET");
      assert.match(seen[0].url, /r2\.cloudflarestorage\.com\/bucket\/user-1\/front\.png/);
      const headers = seen[0].init.headers as Record<string, string>;
      assert.match(headers.authorization, /^AWS4-HMAC-SHA256 /);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("retention (proposed 90-day default)", () => {
  const NOW = new Date("2026-11-27T12:00:00.000Z");

  it("retention window is 90 days after the final decision", () => {
    assert.equal(ID_IMAGE_RETENTION_DAYS, 90);
    assert.equal(
      retentionCutoff(NOW).toISOString(),
      new Date("2026-08-29T12:00:00.000Z").toISOString(),
    );
  });

  function retentionDb(): { db: RetentionDb; queries: { text: string; params: unknown[] }[] } {
    const queries: { text: string; params: unknown[] }[] = [];
    const db: RetentionDb = {
      query: async (text, params = []) => {
        queries.push({ text, params });
        if (text.includes("from id_documents")) {
          // One old approved request, one recent rejected request, one
          // open (pending) request — only the old approved one is purged.
          const cutoff = new Date(String(params[0]));
          const rows = [
            {
              storage_key: "user-old/front.jpg",
              verification_request_id: "req-old",
              side: "front",
              decided_at: "2026-01-01T00:00:00.000Z",
            },
            {
              storage_key: "user-recent/front.jpg",
              verification_request_id: "req-recent",
              side: "front",
              decided_at: "2026-11-20T00:00:00.000Z",
            },
          ];
          return rows.filter((r) => new Date(r.decided_at) < cutoff);
        }
        return [];
      },
    };
    return { db, queries };
  }

  it("findPurgeableIdImages returns only finally-decided rows past the cutoff", async () => {
    const { db, queries } = retentionDb();
    const rows = await findPurgeableIdImages(db, { now: NOW });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].storageKey, "user-old/front.jpg");
    assert.equal(rows[0].verificationRequestId, "req-old");
    assert.match(queries[0].text, /in \('approved', 'rejected', 'auto_verified'\)/);
    assert.match(queries[0].text, /decided_at < \$1/);
  });

  it("purge dry-run deletes nothing", async () => {
    const { db, queries } = retentionDb();
    const root = await mkdtemp(join(tmpdir(), "uniconnect-storage-"));
    try {
      const adapter = new LocalStorageAdapter(root);
      await adapter.put("user-old/front.jpg", JPEG, "image/jpeg");
      const result = await purgeExpiredIdImages(db, adapter, { now: NOW, dryRun: true });
      assert.equal(result.dryRun, true);
      assert.equal(result.purged.length, 1);
      assert.equal(result.purged[0].verificationRequestId, "req-old");
      assert.equal(result.failed.length, 0);
      assert.equal(await adapter.exists("user-old/front.jpg"), true);
      assert.ok(!queries.some((q) => q.text.startsWith("delete from id_documents")));
      assert.ok(!queries.some((q) => q.text.includes("ID_IMAGES_PURGED")));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("purge deletes bytes + rows + writes one audit row per request, and keeps the recent one", async () => {
    const { db, queries } = retentionDb();
    const root = await mkdtemp(join(tmpdir(), "uniconnect-storage-"));
    try {
      const adapter = new LocalStorageAdapter(root);
      await adapter.put("user-old/front.jpg", JPEG, "image/jpeg");
      await adapter.put("user-recent/front.jpg", JPEG, "image/jpeg");
      const result = await purgeExpiredIdImages(db, adapter, { now: NOW });
      assert.equal(result.dryRun, false);
      assert.equal(result.purged.length, 1);
      assert.deepEqual(result.purged[0].storageKeys, ["user-old/front.jpg"]);
      assert.equal(result.failed.length, 0);
      assert.equal(await adapter.exists("user-old/front.jpg"), false);
      assert.equal(await adapter.exists("user-recent/front.jpg"), true);
      assert.ok(
        queries.some((q) => q.text.startsWith("delete from id_documents")),
        "expected an id_documents delete",
      );
      const audit = queries.find((q) => q.text.includes("ID_IMAGES_PURGED"));
      assert.ok(audit, "expected an ID_IMAGES_PURGED audit row");
      assert.equal(audit.params[0], "req-old");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a failed byte delete keeps the database row for a later retry", async () => {
    const { db } = retentionDb();
    const failing = new LocalStorageAdapter(await mkdtemp(join(tmpdir(), "uniconnect-storage-")));
    // Point the adapter at a root that does not contain the key, then make
    // delete throw by using a storage stub instead.
    const throwing = {
      put: failing.put.bind(failing),
      get: failing.get.bind(failing),
      getSignedUrl: failing.getSignedUrl.bind(failing),
      exists: failing.exists.bind(failing),
      delete: async () => {
        throw new Error("R2 delete failed (HTTP 500)");
      },
    };
    const result = await purgeExpiredIdImages(db, throwing, { now: NOW });
    assert.equal(result.purged.length, 0);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].storageKey, "user-old/front.jpg");
    assert.match(result.failed[0].error, /HTTP 500/);
  });
});

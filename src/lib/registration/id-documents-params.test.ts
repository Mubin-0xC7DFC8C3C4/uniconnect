import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { uploadIdDocuments, type DbPort, type UploadIdDocumentsResult } from "./register.server.ts";

/**
 * Regression test for the `id_documents` insert parameter order in
 * `uploadIdDocuments`: columns are
 * (…, storage_key, content_type, byte_size, sha256_hex, …) so the params
 * must be (key, detected mime type, byte size, sha-256) in that order.
 * (Previously the sha-256 and mime type / size were swapped, which would
 * have failed every live upload at the database.)
 */
describe("uploadIdDocuments insert parameter order", () => {
  it("binds content_type, byte_size and sha256_hex to the right columns", async () => {
    const front = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const back = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);
    const inserts: { text: string; params: unknown[] }[] = [];
    const storage = {
      save: async (input: { key: string }) => ({ key: input.key }),
    };
    const fakeDb = async (
      fn: (db: DbPort) => Promise<UploadIdDocumentsResult>,
    ): Promise<UploadIdDocumentsResult> =>
      fn({
        query: async (text, params = []) => {
          inserts.push({ text, params });
          return [];
        },
      });
    await uploadIdDocuments(
      {
        userId: "user-1",
        verificationRequestId: "req-1",
        front: { bytes: front, mimeType: "image/jpeg" },
        back: { bytes: back, mimeType: "image/jpeg" },
      },
      { storage, db: fakeDb },
    );
    const docInserts = inserts.filter((q) => q.text.includes("insert into id_documents"));
    assert.equal(docInserts.length, 2);
    for (const [i, row] of docInserts.entries()) {
      const bytes = i === 0 ? front : back;
      // $5 storage_key, $6 content_type, $7 byte_size, $8 sha256_hex.
      assert.equal(row.params[5], "image/jpeg");
      assert.equal(row.params[6], bytes.length);
      assert.match(String(row.params[7]), /^[0-9a-f]{64}$/);
      assert.notEqual(row.params[7], "image/jpeg");
    }
  });
});

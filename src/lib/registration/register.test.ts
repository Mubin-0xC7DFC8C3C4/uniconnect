import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DUPLICATE_REGISTRATION,
  DUPLICATE_REGISTRATION_MESSAGE,
  ID_CARD_SAME_IMAGE,
  normalizeRegistrationInput,
  registerStudent,
  registrationSchema,
  uploadIdDocuments,
  validateIdImage,
  type DbPort,
} from "./register.server.ts";

const validInput = {
  fullName: "Ayesha Rahman",
  studentId: "MU-123 456",
  department: "CSE",
  batch: "2023",
  phone: "+8801712345678",
  personalEmail: "Student@Example.com",
  password: "password123",
  confirmPassword: "password123",
};

describe("registration validation (Zod)", () => {
  it("accepts a valid two-step input", () => {
    assert.equal(registrationSchema.parse(validInput).fullName, "Ayesha Rahman");
  });

  it("rejects a bad email, bad phone, short password, mismatched confirm", () => {
    assert.throws(() => registrationSchema.parse({ ...validInput, personalEmail: "not-an-email" }));
    assert.throws(() => registrationSchema.parse({ ...validInput, personalEmail: "" }));
    assert.throws(() => registrationSchema.parse({ ...validInput, phone: "12345" }));
    assert.throws(() => registrationSchema.parse({ ...validInput, phone: "+442071234567" }));
    assert.throws(() => registrationSchema.parse({ ...validInput, password: "short", confirmPassword: "short" }));
    // S-12: 128-char cap mirrored in the schema (128 ok, 129 rejected).
    assert.equal(
      registrationSchema.parse({
        ...validInput,
        password: "x".repeat(128),
        confirmPassword: "x".repeat(128),
      }).password.length,
      128,
    );
    assert.throws(() =>
      registrationSchema.parse({
        ...validInput,
        password: "x".repeat(129),
        confirmPassword: "x".repeat(129),
      }),
    );
    assert.throws(() =>
      registrationSchema.parse({ ...validInput, confirmPassword: "different123" }),
    );
    assert.throws(() => registrationSchema.parse({ ...validInput, fullName: "A" }));
    assert.throws(() => registrationSchema.parse({ ...validInput, studentId: "" }));
  });

  it("normalises email (lowercase/trim) and studentId (uppercase, no spaces/hyphens)", () => {
    const normalized = normalizeRegistrationInput(registrationSchema.parse(validInput));
    assert.equal(normalized.personalEmail, "student@example.com");
    assert.equal(normalized.studentId, "MU123456");
  });
});

describe("validateIdImage (magic bytes + size)", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
  const webp = Buffer.concat([
    Buffer.from("RIFF", "ascii"),
    Buffer.from([0, 0, 0, 0]),
    Buffer.from("WEBP", "ascii"),
    Buffer.from([1, 2, 3]),
  ]);

  it("accepts JPEG/PNG/WebP by magic bytes", () => {
    assert.equal(validateIdImage({ bytes: jpeg, mimeType: "image/jpeg" }).mimeType, "image/jpeg");
    assert.equal(validateIdImage({ bytes: png, mimeType: "image/png" }).mimeType, "image/png");
    assert.equal(validateIdImage({ bytes: webp, mimeType: "image/webp" }).mimeType, "image/webp");
  });

  it("does not trust the declared mimeType", () => {
    // PNG bytes declared as JPEG: the detected type wins.
    assert.equal(validateIdImage({ bytes: png, mimeType: "image/jpeg" }).mimeType, "image/png");
  });

  it("rejects non-image bytes and oversized images", () => {
    assert.throws(
      () => validateIdImage({ bytes: Buffer.from("hello world"), mimeType: "image/jpeg" }),
      /JPEG, PNG or WebP/,
    );
    assert.throws(
      () =>
        validateIdImage({
          bytes: Buffer.alloc(5 * 1024 * 1024 + 1, 0xff),
          mimeType: "image/jpeg",
        }),
      /5 MB/,
    );
  });
});

describe("registerStudent (fake transactional db)", () => {
  function fakeRunner(opts: { emailTaken?: boolean; studentIdTaken?: boolean } = {}): {
    run: (fn: (db: DbPort) => Promise<{ userId: string; verificationRequestId: string; status: "pending_review" }>) => Promise<{ userId: string; verificationRequestId: string; status: "pending_review" }>;
    inserts: { text: string; params: unknown[] }[];
  } {
    const inserts: { text: string; params: unknown[] }[] = [];
    const run = async (
      fn: (db: DbPort) => Promise<{ userId: string; verificationRequestId: string; status: "pending_review" }>,
    ) =>
      fn({
        query: async (text, params = []) => {
          inserts.push({ text, params });
          if (text.includes('from "user"')) return opts.emailTaken ? [{ id: "u-0" }] : [];
          if (text.includes("from student_profiles")) {
            return opts.studentIdTaken ? [{ user_id: "u-0" }] : [];
          }
          return [];
        },
      });
    return { run, inserts };
  }

  it("creates user + profile + verification request + audit row, pending_review", async () => {
    const { run, inserts } = fakeRunner();
    const result = await registerStudent(validInput, { db: run });
    assert.equal(result.status, "pending_review");
    assert.ok(result.userId);
    assert.ok(result.verificationRequestId);
    assert.ok(inserts.some((q) => q.text.includes('insert into "user"')));
    assert.ok(inserts.some((q) => q.text.includes('insert into "account"')));
    assert.ok(inserts.some((q) => q.text.includes("insert into student_profiles")));
    assert.ok(inserts.some((q) => q.text.includes("insert into verification_requests")));
    assert.ok(inserts.some((q) => q.text.includes("insert into audit_logs")));
    // The profile row stores the NORMALISED student ID and email.
    const profile = inserts.find((q) => q.text.includes("insert into student_profiles"));
    assert.equal(profile?.params[6], "MU123456");
    assert.equal(profile?.params[3], "student@example.com");
    const user = inserts.find((q) => q.text.includes('insert into "user"'));
    assert.equal(user?.params[2], "student@example.com");
  });

  it("stores the pending free-text trio on the verification request when nothing was picked (Part 2)", async () => {
    const { run, inserts } = fakeRunner();
    const result = await registerStudent(
      { ...validInput, department: "CSE", batch: "60", section: "A" },
      { db: run },
    );
    assert.equal(result.status, "pending_review");
    const request = inserts.find((q) =>
      q.text.includes("insert into verification_requests"),
    );
    assert.ok(request, "verification request insert must exist");
    assert.deepEqual(JSON.parse(String(request.params[3])), {
      departmentName: "CSE",
      batchNo: 60,
      sectionName: "A",
      pending: true,
    });
    // Display text still lands on the profile columns.
    const profile = inserts.find((q) => q.text.includes("insert into student_profiles"));
    assert.equal(profile?.params[4], "CSE");
    assert.equal(profile?.params[5], "60");
  });

  it("refuses a section without its department + batch with 400 (Part 2, partial trio)", async () => {
    const { run } = fakeRunner();
    await assert.rejects(
      () =>
        registerStudent(
          { ...validInput, department: undefined, batch: undefined, section: "A" },
          { db: run },
        ),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, "INVALID_ACADEMIC_SELECTION");
        assert.equal((err as { status: number }).status, 400);
        return true;
      },
    );
  });

  it("legacy display-only department/batch without a section still registers with no selection (Part 2)", async () => {
    // validInput already carries department "CSE" + batch "2023" and
    // no section — the trio rule must not break it: no selection is
    // stored and the admin completes it at review, as before.
    const { run, inserts } = fakeRunner();
    await registerStudent(validInput, { db: run });
    const request = inserts.find((q) =>
      q.text.includes("insert into verification_requests"),
    );
    assert.equal(request?.params[3], "{}");
  });

  it("ignores a stale geminiConsent field — it is never stored (Gemini removed 2026-11-29)", async () => {
    // A client still sending the removed checkbox field must not break
    // registration, and nothing about it may be recorded: the schema
    // strips the unknown key and the verification-request insert has no
    // gemini_consent column any more.
    const parsed = registrationSchema.parse({ ...validInput, geminiConsent: true });
    assert.equal("geminiConsent" in parsed, false);
    const { run, inserts } = fakeRunner();
    await registerStudent(
      { ...validInput, geminiConsent: true } as typeof validInput,
      { db: run },
    );
    const request = inserts.find((q) =>
      q.text.includes("insert into verification_requests"),
    );
    assert.ok(request, "verification request insert must exist");
    assert.ok(!request.text.includes("gemini_consent"), "no gemini_consent column is written");
    assert.equal(request.params.length, 4, "insert carries only id, user_id, submitted_at, academic_selection");
  });

  it("duplicate email -> 409 DUPLICATE_REGISTRATION (generic, SEC-29)", async () => {
    const { run } = fakeRunner({ emailTaken: true });
    await assert.rejects(
      () => registerStudent(validInput, { db: run }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, DUPLICATE_REGISTRATION);
        assert.equal((err as { status: number }).status, 409);
        assert.equal((err as Error).message, DUPLICATE_REGISTRATION_MESSAGE);
        return true;
      },
    );
  });

  it("duplicate student ID -> 409 DUPLICATE_REGISTRATION (normalised match, SEC-29)", async () => {
    const { run } = fakeRunner({ studentIdTaken: true });
    await assert.rejects(
      () => registerStudent({ ...validInput, studentId: "mu123456" }, { db: run }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, DUPLICATE_REGISTRATION);
        assert.equal((err as { status: number }).status, 409);
        assert.equal((err as Error).message, DUPLICATE_REGISTRATION_MESSAGE);
        return true;
      },
    );
  });

  it("SEC-29: duplicate email and duplicate student ID return the IDENTICAL response (same code, message, status)", async () => {
    const capture = async (
      opts: { emailTaken?: boolean; studentIdTaken?: boolean },
    ): Promise<{ code: string; message: string; status: number }> => {
      const { run } = fakeRunner(opts);
      try {
        await registerStudent(validInput, { db: run });
      } catch (err) {
        return {
          code: (err as { code: string }).code,
          message: (err as Error).message,
          status: (err as { status: number }).status,
        };
      }
      throw new Error("expected registerStudent to reject");
    };
    const byEmail = await capture({ emailTaken: true });
    const byStudentId = await capture({ studentIdTaken: true });
    // Indistinguishable: a prober cannot tell which field collided.
    // The shared message names BOTH fields ("this email or student
    // ID") and never says which one — that is the point, so the check
    // is identity of the whole response, not absence of the words.
    assert.deepEqual(byEmail, byStudentId);
    assert.deepEqual(byEmail, {
      code: DUPLICATE_REGISTRATION,
      message: DUPLICATE_REGISTRATION_MESSAGE,
      status: 409,
    });
    // Neither old distinct code may appear anywhere in the response.
    assert.ok(!byEmail.code.includes("EMAIL"));
    assert.ok(!byEmail.code.includes("STUDENT_ID"));
  });

  it("concurrent duplicate student ID (23505 on the profile insert) -> 409 DUPLICATE_REGISTRATION, not a raw 500", async () => {
    // Both registrations pass the pre-checks; the second collides on the
    // student_profiles unique index. The error must map, not surface raw.
    const run = async (
      fn: (db: DbPort) => Promise<{ userId: string; verificationRequestId: string; status: "pending_review" }>,
    ) =>
      fn({
        query: async (text) => {
          if (text.includes('from "user"')) return [];
          if (text.includes("from student_profiles")) return [];
          if (text.includes("insert into student_profiles")) {
            throw new Error(
              'duplicate key value violates unique constraint "student_profiles_student_id_ci_idx"',
            );
          }
          return [];
        },
      });
    await assert.rejects(
      () => registerStudent(validInput, { db: run }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, DUPLICATE_REGISTRATION);
        assert.equal((err as { status: number }).status, 409);
        assert.equal((err as Error).message, DUPLICATE_REGISTRATION_MESSAGE);
        return true;
      },
    );
  });

  it("concurrent duplicate email (23505 on the user insert) still -> 409 DUPLICATE_REGISTRATION", async () => {
    const run = async (
      fn: (db: DbPort) => Promise<{ userId: string; verificationRequestId: string; status: "pending_review" }>,
    ) =>
      fn({
        query: async (text) => {
          if (text.includes('from "user"')) return [];
          if (text.includes("from student_profiles")) return [];
          if (text.includes('insert into "user"')) {
            throw new Error(
              'duplicate key value violates unique constraint "user_email_key"',
            );
          }
          return [];
        },
      });
    await assert.rejects(
      () => registerStudent(validInput, { db: run }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, DUPLICATE_REGISTRATION);
        assert.equal((err as { status: number }).status, 409);
        assert.equal((err as Error).message, DUPLICATE_REGISTRATION_MESSAGE);
        return true;
      },
    );
  });
});

describe("uploadIdDocuments", () => {
  const front = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const back = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);

  it("same bytes front/back -> 400 ID_CARD_SAME_IMAGE, storage never called", async () => {
    let storageCalls = 0;
    const storage = {
      save: async () => {
        storageCalls += 1;
        return { key: "k" };
      },
    };
    await assert.rejects(
      () =>
        uploadIdDocuments(
          {
            userId: "user-1",
            verificationRequestId: "req-1",
            front: { bytes: front, mimeType: "image/jpeg" },
            back: { bytes: front, mimeType: "image/jpeg" },
          },
          { storage },
        ),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, ID_CARD_SAME_IMAGE);
        assert.equal((err as { status: number }).status, 400);
        return true;
      },
    );
    assert.equal(storageCalls, 0);
  });

  it("stores both images and inserts id_documents rows", async () => {
    const saved: { key: string }[] = [];
    const inserts: string[] = [];
    const storage = {
      save: async (input: { key: string }) => {
        saved.push({ key: input.key });
        return { key: input.key };
      },
    };
    const fakeDb = async (
      fn: (db: DbPort) => Promise<{ front: { storageKey: string; sha256: string }; back: { storageKey: string; sha256: string } }>,
    ) =>
      fn({
        query: async (text) => {
          inserts.push(text);
          return [];
        },
      });
    const result = await uploadIdDocuments(
      {
        userId: "user-1",
        verificationRequestId: "req-1",
        front: { bytes: front, mimeType: "image/jpeg" },
        back: { bytes: back, mimeType: "image/jpeg" },
      },
      { storage, db: fakeDb },
    );
    assert.equal(saved.length, 2);
    assert.ok(result.front.storageKey.includes("/front"));
    assert.ok(result.back.storageKey.includes("/back"));
    assert.notEqual(result.front.sha256, result.back.sha256);
    assert.equal(inserts.filter((q) => q.includes("insert into id_documents")).length, 2);
  });

  it("uploads BOTH objects before opening the transaction, and upserts the rows", async () => {
    const order: string[] = [];
    const storage = {
      save: async (input: { key: string }) => {
        order.push(`save:${input.key.split("/").pop()}`);
        return { key: input.key };
      },
    };
    const fakeDb = async (
      fn: (db: DbPort) => Promise<{ front: { storageKey: string; sha256: string }; back: { storageKey: string; sha256: string } }>,
    ) =>
      fn({
        query: async (text) => {
          order.push("tx-query");
          // The transaction body must only contain the row writes —
          // no storage work happens inside it (storage already ran).
          assert.match(text, /insert into id_documents/);
          assert.match(text, /on conflict \(verification_request_id, side\) do update/);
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
    assert.deepEqual(order, ["save:front", "save:back", "tx-query", "tx-query"]);
  });

  it("transaction failure best-effort deletes both just-uploaded objects and rethrows", async () => {
    const deleted: string[] = [];
    const storage = {
      save: async (input: { key: string }) => ({ key: input.key }),
      delete: async (key: string) => {
        deleted.push(key);
      },
    };
    const fakeDb = async (
      fn: (db: DbPort) => Promise<{ front: { storageKey: string; sha256: string }; back: { storageKey: string; sha256: string } }>,
    ) =>
      fn({
        query: async () => {
          throw new Error("connection terminated");
        },
      });
    await assert.rejects(
      () =>
        uploadIdDocuments(
          {
            userId: "user-1",
            verificationRequestId: "req-1",
            front: { bytes: front, mimeType: "image/jpeg" },
            back: { bytes: back, mimeType: "image/jpeg" },
          },
          { storage, db: fakeDb },
        ),
      /connection terminated/,
    );
    assert.deepEqual(deleted, [
      "id-documents/user-1/req-1/front",
      "id-documents/user-1/req-1/back",
    ]);
  });

  it("second-upload failure deletes the first-uploaded object and rethrows", async () => {
    const deleted: string[] = [];
    let saves = 0;
    const storage = {
      save: async (input: { key: string }) => {
        saves += 1;
        if (saves === 2) throw new Error("R2 upload failed (HTTP 503)");
        return { key: input.key };
      },
      delete: async (key: string) => {
        deleted.push(key);
      },
    };
    const fakeDb = async (
      fn: (db: DbPort) => Promise<{ front: { storageKey: string; sha256: string }; back: { storageKey: string; sha256: string } }>,
    ) =>
      fn({
        query: async () => [],
      });
    await assert.rejects(
      () =>
        uploadIdDocuments(
          {
            userId: "user-1",
            verificationRequestId: "req-1",
            front: { bytes: front, mimeType: "image/jpeg" },
            back: { bytes: back, mimeType: "image/jpeg" },
          },
          { storage, db: fakeDb },
        ),
      /R2 upload failed/,
    );
    assert.deepEqual(deleted, ["id-documents/user-1/req-1/front"]);
  });

  it("a failing best-effort delete never masks the transaction error", async () => {
    const storage = {
      save: async (input: { key: string }) => ({ key: input.key }),
      delete: async () => {
        throw new Error("delete failed");
      },
    };
    const fakeDb = async (
      fn: (db: DbPort) => Promise<{ front: { storageKey: string; sha256: string }; back: { storageKey: string; sha256: string } }>,
    ) =>
      fn({
        query: async () => {
          throw new Error("connection terminated");
        },
      });
    await assert.rejects(
      () =>
        uploadIdDocuments(
          {
            userId: "user-1",
            verificationRequestId: "req-1",
            front: { bytes: front, mimeType: "image/jpeg" },
            back: { bytes: back, mimeType: "image/jpeg" },
          },
          { storage, db: fakeDb },
        ),
      /connection terminated/,
    );
  });
});

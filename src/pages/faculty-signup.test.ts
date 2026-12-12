import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildFacultyRegisterBody,
  FACULTY_DEFAULT_DESIGNATION,
  FACULTY_DEPARTMENTS,
  validateFacultySignup,
  type FacultySignupInput,
} from "./faculty-signup.ts";

function validInput(): FacultySignupInput {
  return {
    fullName: "Ayesha Rahman",
    department: "CSE",
    phone: "01712-345678",
    email: "ayesha@example.com",
    password: "password123",
    confirmPassword: "password123",
  };
}

describe("validateFacultySignup", () => {
  it("accepts a complete valid faculty application", () => {
    assert.deepEqual(validateFacultySignup(validInput()), {});
  });

  it("accepts an empty phone — it is optional and unformatted", () => {
    const input = validInput();
    input.phone = "";
    assert.deepEqual(validateFacultySignup(input), {});
  });

  it("requires a full name of 2–120 characters", () => {
    const blank = validInput();
    blank.fullName = "  ";
    assert.equal(validateFacultySignup(blank).fullName, "Enter your full name.");
    const short = validInput();
    short.fullName = "A";
    assert.match(validateFacultySignup(short).fullName, /2 and 120/);
    const long = validInput();
    long.fullName = "A".repeat(121);
    assert.match(validateFacultySignup(long).fullName, /2 and 120/);
  });

  it("requires a department from exactly the six allowed values", () => {
    assert.deepEqual(FACULTY_DEPARTMENTS, ["CSE", "EEE", "BBA", "English", "Law", "Economics"]);
    const missing = validInput();
    missing.department = "";
    assert.equal(validateFacultySignup(missing).department, "Select your department.");
    const other = validInput();
    other.department = "Physics";
    assert.equal(validateFacultySignup(other).department, "Select your department.");
    for (const department of FACULTY_DEPARTMENTS) {
      const input = validInput();
      input.department = department;
      assert.equal(validateFacultySignup(input).department, undefined);
    }
  });

  it("requires a valid email address", () => {
    const blank = validInput();
    blank.email = "";
    assert.equal(validateFacultySignup(blank).email, "Enter your email address.");
    const bad = validInput();
    bad.email = "not-an-email";
    assert.equal(validateFacultySignup(bad).email, "Enter a valid email address.");
  });

  it("requires a password of 8–128 characters and a matching confirmation", () => {
    const short = validInput();
    short.password = "short";
    short.confirmPassword = "short";
    assert.match(validateFacultySignup(short).password, /8 and 128/);
    const mismatch = validInput();
    mismatch.confirmPassword = "different123";
    assert.equal(validateFacultySignup(mismatch).confirmPassword, "Passwords do not match.");
    const blank = validInput();
    blank.password = "";
    blank.confirmPassword = "";
    // Empty password is its own error; an empty confirmation matches an
    // empty password, so only the password error is reported.
    assert.equal(validateFacultySignup(blank).password, "Enter a password.");
    assert.equal(validateFacultySignup(blank).confirmPassword, undefined);
  });

  it("collects no routine short form at sign-up (owner directive 2026-12-12)", () => {
    // Registration works without it; the admin assigns the short form
    // at approval (backend column/handling unchanged).
    assert.deepEqual(validateFacultySignup(validInput()), {});
    assert.equal("shortForm" in buildFacultyRegisterBody(validInput()), false);
  });
});

describe("buildFacultyRegisterBody", () => {
  it("builds the exact POST /api/faculty/faculty/register body", () => {
    assert.deepEqual(buildFacultyRegisterBody(validInput()), {
      fullName: "Ayesha Rahman",
      email: "ayesha@example.com",
      password: "password123",
      designation: "Faculty",
      department: "CSE",
      phone: "01712-345678",
    });
  });

  it("sends the fixed default designation and omits an empty phone", () => {
    assert.equal(FACULTY_DEFAULT_DESIGNATION, "Faculty");
    const input = validInput();
    input.phone = "   ";
    const body = buildFacultyRegisterBody(input);
    assert.equal(body.designation, "Faculty");
    assert.equal("phone" in body, false);
  });

  it("trims and lowercases the email", () => {
    const input = validInput();
    input.email = "  Ayesha@Example.COM ";
    assert.equal(buildFacultyRegisterBody(input).email, "ayesha@example.com");
  });

  it("never sends a shortForm key (owner directive 2026-12-12)", () => {
    assert.equal("shortForm" in buildFacultyRegisterBody(validInput()), false);
  });
});

describe("faculty sign-up UI shows no routine short form field (owner directive 2026-12-12)", () => {
  // Source pins (no React rendering harness in this repo — same
  // pattern as faculty-success-state.test.ts). Both sign-up surfaces
  // must be free of the field; the admin approval short-form handling
  // is backend/admin UI and intentionally untouched.
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  for (const file of [
    "src/pages/faculty-signup-tab.tsx",
    "src/pages/faculty/faculty-register-page.tsx",
    "src/pages/faculty-signup.ts",
  ]) {
    it(`${file} has no short-form field or payload key`, () => {
      const source = readFileSync(join(repoRoot, file), "utf8");
      assert.ok(!source.includes("Routine short form"), `${file} must not label a short-form field`);
      assert.ok(!source.includes('name="shortForm"'), `${file} must not render a shortForm input`);
      assert.ok(!source.includes("shortForm"), `${file} must not reference shortForm at all`);
    });
  }
});

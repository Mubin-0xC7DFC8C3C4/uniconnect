import { describe, it } from "node:test";
import assert from "node:assert/strict";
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

  it("short form is optional, but when supplied must be 2–4 letters + optional digit (Part 2)", () => {
    // Absent (older callers) and blank both pass — the admin assigns
    // one at approval instead.
    assert.deepEqual(validateFacultySignup(validInput()), {});
    const blank = validInput();
    blank.shortForm = "   ";
    assert.deepEqual(validateFacultySignup(blank), {});
    for (const ok of ["SAS", "sas", "AH", "New1"]) {
      const input = validInput();
      input.shortForm = ok;
      assert.equal(validateFacultySignup(input).shortForm, undefined, ok);
    }
    for (const bad of ["S", "SASSE", "SA1S"]) {
      const input = validInput();
      input.shortForm = bad;
      assert.match(validateFacultySignup(input).shortForm ?? "", /2–4 letters/, bad);
    }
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

  it("includes the short form, upper-cased, when supplied — omits it when blank (Part 2)", () => {
    const input = validInput();
    input.shortForm = "sas";
    assert.equal(buildFacultyRegisterBody(input).shortForm, "SAS");
    assert.equal("shortForm" in buildFacultyRegisterBody(validInput()), false);
  });
});

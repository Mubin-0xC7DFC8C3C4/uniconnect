import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Field, SelectInput, TextInput } from "@/components/ui/field";
import { errMsg, facultyPost, FacultyApiError } from "./faculty/faculty-api";
import {
  FACULTY_DEPARTMENTS,
  buildFacultyRegisterBody,
  validateFacultySignup,
  type FacultySignupErrors,
} from "./faculty-signup";

/**
 * Faculty tab of the unified sign-up page (/register).
 *
 * Fields, in order: Full Name, Department (dropdown), Phone (optional),
 * Email, Password, Confirm Password. There is intentionally NO
 * Designation field (owner spec): the backend requires `designation`,
 * so the submit sends the fixed default "Faculty" — see
 * `src/pages/faculty-signup.ts`. There is no institutional-email
 * requirement and no "Check my status" link. On success the faculty
 * application is PENDING admin approval, exactly like the standalone
 * /faculty/register page (which is left untouched).
 */
export function FacultySignupTab() {
  const [fullName, setFullName] = useState("");
  const [department, setDepartment] = useState("");
  const [shortForm, setShortForm] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [errors, setErrors] = useState<FacultySignupErrors>({});
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const input = { fullName, department, shortForm, phone, email, password, confirmPassword };
    const next = validateFacultySignup(input);
    setErrors(next);
    setFormError("");
    if (Object.keys(next).length > 0) return;

    setSubmitting(true);
    try {
      await facultyPost("/faculty/register", buildFacultyRegisterBody(input));
      setDone(true);
    } catch (err) {
      if (err instanceof FacultyApiError && err.status === 409) {
        // Same generic style as the student form's duplicate message —
        // never says which record collided.
        setFormError("An account with this email may already exist. Try signing in instead.");
      } else {
        setFormError(errMsg(err));
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (done) {
    return (
      <div className="mt-6 flex flex-col gap-4">
        <h2 className="type-lg font-semibold text-fg">Your account verification is in progress</h2>
        <p className="type-sm text-muted">
          We will send a confirmation to your email once your credentials are verified.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} noValidate className="mt-6 flex flex-col gap-4">
      <Field label="Full Name" htmlFor="facultyFullName" error={errors.fullName}>
        <TextInput
          id="facultyFullName"
          name="fullName"
          type="text"
          autoComplete="name"
          placeholder="e.g. Tahmid Anwar Mubin"
          value={fullName}
          onChange={(event) => setFullName(event.target.value)}
          aria-invalid={Boolean(errors.fullName)}
        />
      </Field>

      <Field label="Department" htmlFor="facultyDepartment" error={errors.department}>
        <SelectInput
          id="facultyDepartment"
          name="department"
          value={department}
          onChange={(event) => setDepartment(event.target.value)}
          aria-invalid={Boolean(errors.department)}
        >
          <option value="">Select your department</option>
          {FACULTY_DEPARTMENTS.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </SelectInput>
      </Field>

      {/* Part 2: the routine short form — the short code the university
          prints for this faculty member on the class routine (for
          example SAS). It is what links their classes to this account
          once the admin confirms it at approval. Optional: leave it
          blank and the admin will add it. */}
      <Field label="Routine short form (optional)" htmlFor="facultyShortForm" error={errors.shortForm}>
        <TextInput
          id="facultyShortForm"
          name="shortForm"
          type="text"
          autoComplete="off"
          placeholder="e.g. SAS"
          value={shortForm}
          onChange={(event) => setShortForm(event.target.value)}
          aria-invalid={Boolean(errors.shortForm)}
        />
      </Field>
      <p className="type-xs text-muted">
        The short code on your class routine, if you know it. The admin
        confirms it when approving your account — leave it blank if you
        are not sure.
      </p>

      <Field label="Phone (optional)" htmlFor="facultyPhone" error={errors.phone}>
        <TextInput
          id="facultyPhone"
          name="phone"
          type="tel"
          autoComplete="tel"
          placeholder="01712-345678"
          value={phone}
          onChange={(event) => setPhone(event.target.value)}
          aria-invalid={Boolean(errors.phone)}
        />
      </Field>

      <Field label="Email" htmlFor="facultyEmail" error={errors.email}>
        <TextInput
          id="facultyEmail"
          name="email"
          type="email"
          autoComplete="email"
          placeholder="you@example.com"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          aria-invalid={Boolean(errors.email)}
        />
      </Field>

      <Field label="Password" htmlFor="facultyPassword" error={errors.password}>
        <div className="flex gap-2">
          <TextInput
            id="facultyPassword"
            name="password"
            type={showPassword ? "text" : "password"}
            autoComplete="new-password"
            placeholder="At least 8 characters"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            aria-invalid={Boolean(errors.password)}
          />
          <button
            type="button"
            className="min-h-11 shrink-0 border border-line px-3 type-sm r-md hover:bg-sunken"
            aria-pressed={showPassword}
            onClick={() => setShowPassword((value) => !value)}
          >
            {showPassword ? "Hide" : "Show"}
          </button>
        </div>
      </Field>

      <Field label="Confirm Password" htmlFor="facultyConfirmPassword" error={errors.confirmPassword}>
        <div className="flex gap-2">
          <TextInput
            id="facultyConfirmPassword"
            name="confirmPassword"
            type={showConfirmPassword ? "text" : "password"}
            autoComplete="new-password"
            placeholder="Repeat your password"
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            aria-invalid={Boolean(errors.confirmPassword)}
          />
          <button
            type="button"
            className="min-h-11 shrink-0 border border-line px-3 type-sm r-md hover:bg-sunken"
            aria-pressed={showConfirmPassword}
            onClick={() => setShowConfirmPassword((value) => !value)}
          >
            {showConfirmPassword ? "Hide" : "Show"}
          </button>
        </div>
      </Field>

      {formError ? (
        <p role="alert" className="type-sm text-danger">
          {formError}
        </p>
      ) : null}

      <Button type="submit" className="mt-2 w-full" disabled={submitting}>
        <span>{submitting ? "Submitting…" : "Submit"}</span>
        <ArrowRight size={16} />
      </Button>

      <p className="text-center type-sm text-muted">
        Already have an account?{" "}
        <Link to="/login" className="font-medium text-fg underline-offset-4 hover:underline">
          Log in
        </Link>
      </p>
    </form>
  );
}

import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { useState, type FormEvent } from "react";
import { ApiError, submitRegistration } from "@/lib/registration-api";
import { isBangladeshiMobileNumber, isEmail } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Field, TextInput } from "@/components/ui/field";
import { FileUpload } from "@/components/ui/file-upload";

/**
 * Single-form registration (registration-workflow redesign, 2026-11-29).
 *
 * ONE form, ONE submit: full name, student ID, front + back ID images,
 * phone, email, password + confirm. Submit sends ONE multipart FormData
 * (fields + both images) to the registration server function from
 * `@/lib/registration-api`. On success the student is sent to
 * `/registration-submitted` — the application is `pending_review` and
 * awaits manual admin review. There is NO OTP at registration and no
 * status token: on approval the account becomes immediately
 * login-eligible (owner correction 2026-11-30) and the student signs
 * in directly with the email and password from registration.
 *
 * No account is created locally and no success is claimed before the
 * backend confirms it — a failed submit stays on this page with the
 * backend's error. The backend validates the ID images BEFORE creating
 * the account, and a storage failure after the account exists is
 * compensated by deleting the just-created user row, so the applicant
 * simply re-submits the form (see `submit-registration.server.ts`).
 * There is no partial-registration state and no recovery page.
 *
 * REJECTION IS TERMINAL (owner decision D1): a rejected applicant has
 * no self-service reapplication path. The resubmit flow was removed
 * entirely — rejected students must contact university administration.
 */

const MAX_ID_IMAGE_BYTES_LABEL = "5 MB";

type Errors = Record<string, string>;

export function RegisterPage() {
  const navigate = useNavigate();

  const [fullName, setFullName] = useState("");
  const [studentId, setStudentId] = useState("");
  const [idFront, setIdFront] = useState<File | null>(null);
  const [idBack, setIdBack] = useState<File | null>(null);

  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [errors, setErrors] = useState<Errors>({});
  const [submitting, setSubmitting] = useState(false);

  function validateForm(): Errors {
    const next: Errors = {};
    if (!fullName.trim()) next.fullName = "Enter your full name.";
    if (!studentId.trim()) next.studentId = "Enter your student ID number.";
    if (!idFront) next.idFront = "Upload the front of your student ID card.";
    if (!idBack) next.idBack = "Upload the back of your student ID card.";
    const trimmedPhone = phone.trim();
    const trimmedEmail = email.trim();
    if (!trimmedPhone) {
      next.phone = "Enter your phone number.";
    } else if (!isBangladeshiMobileNumber(trimmedPhone.replace(/[\s-]/g, ""))) {
      next.phone = "Enter a valid Bangladeshi mobile number, e.g. 01712 345678.";
    }
    if (!trimmedEmail) {
      next.email = "Enter your email address.";
    } else if (!isEmail(trimmedEmail)) {
      next.email = "Enter a valid email address.";
    }
    if (!password) {
      next.password = "Enter a password.";
    } else if (password.length < 8) {
      next.password = "Password must be at least 8 characters.";
    }
    if (confirmPassword !== password) {
      next.confirmPassword = "Passwords do not match.";
    }
    return next;
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const next = validateForm();
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    if (!idFront || !idBack) return; // guarded by validation above

    setSubmitting(true);
    try {
      const form = new FormData();
      form.append("fullName", fullName.trim());
      form.append("studentId", studentId.trim());
      form.append("phone", phone.trim());
      // Field names match the backend registration schema
      // (`src/lib/registration/register.server.ts`): `personalEmail` (not
      // `email`) and `confirmPassword` (the schema refines the match).
      form.append("personalEmail", email.trim().toLowerCase());
      form.append("password", password);
      form.append("confirmPassword", confirmPassword);
      form.append("idFront", idFront);
      form.append("idBack", idBack);

      await submitRegistration(form);
      void navigate({ to: "/registration-submitted" });
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) {
        setErrors({ form: err.message });
      } else if (err instanceof ApiError) {
        // Error codes come from the backend registration module
        // (`src/lib/registration/register.server.ts`). SEC-29: a
        // duplicate email and a duplicate student ID return the SAME
        // generic code, so the page shows one form-level message and
        // never says which field collided — no field-level error here.
        if (err.code === "DUPLICATE_REGISTRATION") {
          setErrors({
            form: "An account with this email or student ID may already exist. Try signing in instead.",
          });
        } else {
          setErrors({
            form:
              err.code === "ID_CARD_SAME_IMAGE"
                ? "The front and back images look identical. Upload both sides of your ID card."
                : err.code === "ID_CARD_BACK_REQUIRED"
                  ? "Upload the back of your student ID card."
                  : "Registration failed. Please check your details and try again.",
          });
        }
      } else {
        setErrors({ form: "Registration failed. Please try again." });
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="grid min-h-dvh bg-bg text-fg lg:grid-cols-2">
      {/* Left Half: Clean Form Column */}
      <div className="flex flex-col justify-between px-6 py-6 md:px-12 md:py-8">
        <div className="flex items-center justify-between">
          <Link to="/" className="flex items-center gap-3">
            <span className="inline-flex size-9 items-center justify-center border border-line bg-surface font-semibold tracking-tight text-fg r-sm">
              U
            </span>
            <span className="type-sm font-medium text-fg">UniConnect</span>
          </Link>
          <Link
            to="/"
            className="inline-flex items-center gap-2 type-sm text-muted transition-ui hover:text-fg"
          >
            <ArrowLeft size={16} />
            <span>Back to home</span>
          </Link>
        </div>

        <div className="mx-auto my-auto w-full max-w-md py-10">
          <p className="type-label text-muted">Sign up</p>
          <h1 className="mt-2 type-2xl font-semibold text-fg">Create your student account</h1>
          <p className="mt-2 type-sm text-muted">
            Enter your details and upload both sides of your student ID card. We verify your student ID card before approving your account. Your images are only used for verification.
          </p>

          <form onSubmit={onSubmit} noValidate className="mt-6 flex flex-col gap-4">
            <Field label="Full Name" htmlFor="fullName" error={errors.fullName}>
              <TextInput
                id="fullName"
                name="fullName"
                type="text"
                autoComplete="name"
                placeholder="e.g. Tahmid Anwar Mubin"
                value={fullName}
                onChange={(event) => setFullName(event.target.value)}
                aria-invalid={Boolean(errors.fullName)}
              />
            </Field>

            <Field label="Student ID" htmlFor="studentId" error={errors.studentId}>
              <TextInput
                id="studentId"
                name="studentId"
                type="text"
                autoComplete="off"
                placeholder="e.g. 232-115-310"
                value={studentId}
                onChange={(event) => setStudentId(event.target.value)}
                aria-invalid={Boolean(errors.studentId)}
              />
            </Field>

            <FileUpload
              label="ID Card — Front"
              htmlFor="idFront"
              hint={`A clear photo of the front of your student ID card (image, under ${MAX_ID_IMAGE_BYTES_LABEL}).`}
              error={errors.idFront}
              file={idFront}
              onChange={(file, error) => {
                setIdFront(file);
                setErrors((current) => ({ ...current, idFront: error ?? "" }));
              }}
            />

            <FileUpload
              label="ID Card — Back"
              htmlFor="idBack"
              hint={`A clear photo of the back of your student ID card (image, under ${MAX_ID_IMAGE_BYTES_LABEL}).`}
              error={errors.idBack}
              file={idBack}
              onChange={(file, error) => {
                setIdBack(file);
                setErrors((current) => ({ ...current, idBack: error ?? "" }));
              }}
            />

            <Field label="Phone" htmlFor="phone" error={errors.phone}>
              <TextInput
                id="phone"
                name="phone"
                type="tel"
                autoComplete="tel"
                placeholder="e.g. 01712 345678"
                value={phone}
                onChange={(event) => setPhone(event.target.value)}
                aria-invalid={Boolean(errors.phone)}
              />
            </Field>

            <Field label="Email" htmlFor="email" error={errors.email}>
              <TextInput
                id="email"
                name="email"
                type="email"
                autoComplete="email"
                placeholder="you@example.com"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                aria-invalid={Boolean(errors.email)}
              />
            </Field>

            <Field label="Password" htmlFor="password" error={errors.password}>
              <div className="flex gap-2">
                <TextInput
                  id="password"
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

            <Field label="Confirm Password" htmlFor="confirmPassword" error={errors.confirmPassword}>
              <TextInput
                id="confirmPassword"
                name="confirmPassword"
                type={showPassword ? "text" : "password"}
                autoComplete="new-password"
                placeholder="Repeat your password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                aria-invalid={Boolean(errors.confirmPassword)}
              />
            </Field>

            <p className="type-xs text-muted">
              Your ID photos are reviewed by university staff to verify your identity. No automated verification is used — your photos are never sent to an external AI service.
            </p>

            {errors.form ? (
              <p role="alert" className="type-sm text-danger">
                {errors.form}
              </p>
            ) : null}

            <Button type="submit" className="mt-2 w-full" disabled={submitting}>
              <span>{submitting ? "Submitting…" : "Submit for verification"}</span>
              <ArrowRight size={16} />
            </Button>

            <p className="text-center type-sm text-muted">
              Already have an account?{" "}
              <Link to="/login" className="font-medium text-fg underline-offset-4 hover:underline">
                Log in
              </Link>
            </p>
          </form>
        </div>

        <p className="type-xs text-faint">© 2026 UniConnect · Metropolitan University</p>
      </div>

      {/* Right Half: Full-Bleed Borderless Campus Image */}
      <div className="relative hidden overflow-hidden border-l border-line bg-sunken lg:block">
        <img
          src="/dashboard-hero.jpg"
          alt="Metropolitan University Campus"
          className="absolute inset-0 h-full w-full object-cover object-center"
        />
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/75 via-black/20 to-black/10" />
        <div className="absolute right-10 bottom-10 left-10 text-white">
          <p className="type-label text-white/80">Metropolitan University</p>
          <h2 className="mt-2 type-2xl font-medium text-white">
            One account for your whole semester.
          </h2>
          <p className="mt-2 max-w-md type-sm text-white/80">
            Register once with your student ID card. Once verified, sign in to see your routine, courses, and results.
          </p>
        </div>
      </div>
    </div>
  );
}

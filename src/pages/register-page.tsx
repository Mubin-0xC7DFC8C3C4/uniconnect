import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  ApiError,
  REGISTRATION_APPLICATION_STORAGE_KEY,
  STATUS_TOKEN_STORAGE_KEY,
  getResubmissionPrefill,
  submitRegistration,
  submitResubmission,
} from "@/lib/registration-api";
import { isBangladeshiMobileNumber, isEmail } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Field, TextInput } from "@/components/ui/field";
import { FileUpload } from "@/components/ui/file-upload";

/**
 * Single-form registration (2026-11-29 registration-flow fix).
 *
 * ONE form, ONE submit: full name, student ID, front + back ID images,
 * phone, email, password + confirm. Submit sends ONE multipart FormData
 * (fields + both images) to the registration server function from
 * `@/lib/registration-api`. On success the verification request id is
 * saved to localStorage (display-only) and the one-time status token to
 * sessionStorage (tab-scoped, so a cross-site script that later reads
 * persistent storage cannot exfiltrate it — see Wave 1 fix 7) and the
 * student is sent to `/verification?applicationId=<verificationRequestId>`.
 * The application id is display-only; the status token is the credential
 * for the pending-applicant status lookup. A new tab needs the
 * manual-paste fallback on /verification. The token is cleared from
 * sessionStorage once /verification delivers a terminal decision.
 *
 * No account is created locally and no success is claimed before the
 * backend confirms it — a failed submit stays on this page with the
 * backend's error. The backend validates the ID images BEFORE creating
 * the account and issues the email OTP only after both images are
 * stored, so a genuine image-validation failure creates no account and
 * sends no OTP (see `submit-registration.server.ts`).
 *
 * RESUBMIT MODE: when `resubmitApplicationId` is set (linked from the
 * /verification rejected state), this page shows ONLY the corrected
 * name / student ID + new front/back images. The account already exists, so
 * phone, email and password are never asked again. On mount it pre-fills
 * the non-sensitive fields the user originally entered via the
 * `getResubmissionPrefill` server function (signed-in session only); when
 * the lookup fails the fields stay blank and the user re-enters them —
 * nothing sensitive is ever pre-filled from local storage. Submit sends
 * multipart to the `submitResubmission` server function and, on success,
 * sends the student to /verification with the NEW application id. The old
 * rejected request is preserved server-side (see
 * `src/lib/registration/resubmit.server.ts` + `resubmit.functions.ts`).
 *
 * PARTIAL REGISTRATION (Stream A): the account is created before the ID
 * images are uploaded, so a storage failure can leave an account with no
 * documents. That failure surfaces here as `STORAGE_NOT_CONFIGURED` /
 * `STORAGE_UPLOAD_FAILED` — and only that failure means the account
 * exists: the page says so honestly and points the student at sign-in,
 * from where /verification offers the document upload when the photos
 * are missing (see `src/lib/registration/document-recovery.server.ts`).
 * The student must NOT be told to register again — the duplicate email /
 * student-ID guards would block a second registration.
 */

const MAX_ID_IMAGE_BYTES_LABEL = "5 MB";

type Errors = Record<string, string>;

export function RegisterPage({ resubmitApplicationId }: { resubmitApplicationId?: string }) {
  const isResubmit = Boolean(resubmitApplicationId);
  const navigate = useNavigate();

  const [fullName, setFullName] = useState("");
  const [studentId, setStudentId] = useState("");
  const [idFront, setIdFront] = useState<File | null>(null);
  const [idBack, setIdBack] = useState<File | null>(null);

  // Resubmit prefill: non-sensitive fields only (fullName / studentId).
  const [prefillNote, setPrefillNote] = useState<string | null>(null);
  useEffect(() => {
    if (!resubmitApplicationId) return;
    let cancelled = false;
    void (async () => {
      try {
        const prefill = await getResubmissionPrefill(resubmitApplicationId);
        if (cancelled) return;
        if (prefill.fullName) setFullName(prefill.fullName);
        if (prefill.studentId) setStudentId(prefill.studentId);
      } catch {
        // Lookup failed: fields stay blank and the student re-enters
        // them. Never block resubmission on prefill.
        if (!cancelled) {
          setPrefillNote("We could not load your previous details — please re-enter them below.");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [resubmitApplicationId]);

  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  // Explicit Gemini consent (2026-11-29): an opt-in checkbox, OFF by
  // default. Consent is NECESSARY but NOT sufficient for a Gemini
  // send — the GEMINI_ID_VERIFICATION_ENABLED flag must also be on,
  // and it stays OFF unless an authorized data-protection arrangement
  // exists. Without consent (or with the flag off) verification is
  // done by university staff (manual review). Registration proceeds
  // either way — declining does not block the application.
  const [geminiConsent, setGeminiConsent] = useState(false);

  const [errors, setErrors] = useState<Errors>({});
  const [submitting, setSubmitting] = useState(false);
  // Set only when the account was created but the ID upload failed
  // (STORAGE_NOT_CONFIGURED / STORAGE_UPLOAD_FAILED): the student can
  // finish from /verification after signing in — never re-register.
  const [partialNotice, setPartialNotice] = useState<string | null>(null);

  function validateIdentity(): Errors {
    const next: Errors = {};
    if (!fullName.trim()) next.fullName = "Enter your full name.";
    if (!studentId.trim()) next.studentId = "Enter your student ID number.";
    if (!idFront) next.idFront = "Upload the front of your student ID card.";
    if (!idBack) next.idBack = "Upload the back of your student ID card.";
    return next;
  }

  function validateAccount(): Errors {
    const next: Errors = {};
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

  /** All fields of the single sign-up form, validated together. */
  function validateForm(): Errors {
    return { ...validateIdentity(), ...validateAccount() };
  }

  /**
   * Resubmit-only submit: corrected identity + new images for a REJECTED
   * application. No account fields — the account already exists. Sends
   * multipart to the `submitResubmission` server function (see
   * `src/lib/registration/resubmit.functions.ts`); the old decision is
   * preserved server-side and a NEW verification request is created.
   */
  async function onResubmitSubmit(event: FormEvent) {
    event.preventDefault();
    if (!resubmitApplicationId) return;
    const next = validateIdentity();
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    if (!idFront || !idBack) return; // guarded by validation above

    setSubmitting(true);
    try {
      const form = new FormData();
      form.append("previousRequestId", resubmitApplicationId);
      form.append("fullName", fullName.trim());
      form.append("studentId", studentId.trim());
      form.append("geminiConsent", geminiConsent ? "true" : "false");
      form.append("idFront", idFront);
      form.append("idBack", idBack);

      let result: Awaited<ReturnType<typeof submitResubmission>>;
      try {
        result = await submitResubmission(form);
      } catch (err) {
        if (err instanceof ApiError) {
          if (err.code === "STUDENT_ID_TAKEN") {
            setErrors({
              studentId: "This student ID is already verified for another student.",
            });
          } else if (err.code === "RESUBMIT_NOT_ALLOWED") {
            setErrors({
              form: "This application can no longer be resubmitted. It may have already been resubmitted or decided.",
            });
          } else if (err.code === "VERIFICATION_NOT_FOUND") {
            setErrors({
              form: "This application was not found. Please start a new registration.",
            });
          } else if (err.code === "ID_CARD_SAME_IMAGE") {
            setErrors({
              form: "The front and back images look identical. Upload both sides of your ID card.",
            });
          } else if (err.status === 0) {
            setErrors({ form: "Could not reach the server. Check your connection and try again." });
          } else {
            setErrors({ form: "Resubmission failed. Please check your details and try again." });
          }
        } else {
          setErrors({ form: "Resubmission failed. Please try again." });
        }
        return;
      }
      try {
        window.localStorage.setItem(
          REGISTRATION_APPLICATION_STORAGE_KEY,
          result.verificationRequestId,
        );
      } catch {
        /* storage unavailable — the query param still carries the id */
      }
      void navigate({
        to: "/verification",
        search: { applicationId: result.verificationRequestId },
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const next = validateForm();
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    if (!idFront || !idBack) return; // guarded by validation above

    setSubmitting(true);
    setPartialNotice(null);
    try {
      const form = new FormData();
      form.append("fullName", fullName.trim());
      form.append("studentId", studentId.trim());
      form.append("geminiConsent", geminiConsent ? "true" : "false");
      form.append("phone", phone.trim());
      // Field names match the backend registration schema
      // (`src/lib/registration/register.server.ts`): `personalEmail` (not
      // `email`) and `confirmPassword` (the schema refines the match).
      form.append("personalEmail", email.trim().toLowerCase());
      form.append("password", password);
      form.append("confirmPassword", confirmPassword);
      form.append("idFront", idFront);
      form.append("idBack", idBack);

      const result = await submitRegistration(form);
      try {
        window.localStorage.setItem(
          REGISTRATION_APPLICATION_STORAGE_KEY,
          result.verificationRequestId,
        );
        // The status token is the ONLY credential for the pending-applicant
        // status lookup (the application id alone grants nothing). It is
        // stored in sessionStorage, not localStorage: tab-scoped, so it
        // does not survive into other tabs and is not sitting in
        // persistent storage for a cross-site script to exfiltrate
        // (Wave 1 fix 7). When the server could not issue one the status
        // page falls back to the signed-in session lookup. The
        // long-term move is an httpOnly cookie — out of scope here.
        if (result.statusToken) {
          window.sessionStorage.setItem(STATUS_TOKEN_STORAGE_KEY, result.statusToken);
        } else {
          window.sessionStorage.removeItem(STATUS_TOKEN_STORAGE_KEY);
        }
      } catch {
        /* storage unavailable — the query param still carries the id */
      }
      void navigate({
        to: "/verification",
        search: { applicationId: result.verificationRequestId },
      });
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
        } else if (
          err.code === "STORAGE_NOT_CONFIGURED" ||
          err.code === "STORAGE_UPLOAD_FAILED"
        ) {
          // Partial registration: the account + verification request were
          // created, only the ID upload failed. Say so honestly — the
          // student signs in and finishes the upload from /verification
          // (document recovery), instead of re-registering into the
          // duplicate guards.
          setPartialNotice(
            "Your account was created, but your ID photos could not be uploaded. " +
              "Sign in, then upload them from your verification page — you don't need to register again.",
          );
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
          <p className="type-label text-muted">
            {isResubmit ? "Resubmission · Correct your details" : "Sign up"}
          </p>
          <h1 className="mt-2 type-2xl font-semibold text-fg">
            {isResubmit ? "Resubmit your verification" : "Create your student account"}
          </h1>
          <p className="mt-2 type-sm text-muted">
            {isResubmit
              ? "Your previous application was not approved. Correct the details that were wrong and upload clear photos of both sides of your ID card. Your previous decision is kept on record."
              : "Enter your details and upload both sides of your student ID card. We verify your student ID card before activating your account. Your images are only used for verification."}
          </p>

          {partialNotice ? (
            <div role="status" className="mt-6 border border-line bg-surface p-4 r-md">
              <p className="type-sm leading-relaxed text-fg">{partialNotice}</p>
              <p className="mt-3">
                <Link to="/login" className="font-medium type-sm text-fg underline-offset-4 hover:underline">
                  Sign in to finish uploading your ID photos
                </Link>
              </p>
            </div>
          ) : null}

          {prefillNote ? (
            <p role="status" className="mt-4 type-sm text-muted">
              {prefillNote}
            </p>
          ) : null}

          {isResubmit ? (
            <form onSubmit={onResubmitSubmit} noValidate className="mt-6 flex flex-col gap-4">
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

              <p className="type-xs text-muted">
                Your ID photos are reviewed by university staff to verify your identity.
                Automated verification is not used for real students today: your photos
                will only ever be sent to Google&apos;s Gemini API if an authorized
                data-protection arrangement is in place — and on Google&apos;s free tier,
                submitted photos may be used to improve Google&apos;s services and may be
                read by human reviewers.
              </p>

              <label className="flex items-start gap-2 type-sm text-fg">
                <input
                  id="geminiConsent"
                  name="geminiConsent"
                  type="checkbox"
                  checked={geminiConsent}
                  onChange={(event) => setGeminiConsent(event.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  I consent to my ID card photos being sent to Google&apos;s Gemini API for
                  automated verification, if that is ever enabled under an authorized
                  data-protection arrangement. I understand that on Google&apos;s free tier
                  my photos could be used to improve Google&apos;s services and could be
                  read by human reviewers. If I do not tick this box, university staff
                  will verify my photos manually instead.
                </span>
              </label>

              {errors.form ? (
                <p role="alert" className="type-sm text-danger">
                  {errors.form}
                </p>
              ) : null}

              <Button type="submit" className="mt-2 w-full" disabled={submitting}>
                <span>{submitting ? "Resubmitting…" : "Resubmit for verification"}</span>
                <ArrowRight size={16} />
              </Button>

              <p className="text-center type-sm text-muted">
                <Link to="/verification" className="font-medium text-fg underline-offset-4 hover:underline">
                  Back to your application status
                </Link>
              </p>
            </form>
          ) : (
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
                Your ID photos are reviewed by university staff to verify your identity.
                Automated verification is not used for real students today: your photos
                will only ever be sent to Google&apos;s Gemini API if an authorized
                data-protection arrangement is in place — and on Google&apos;s free tier,
                submitted photos may be used to improve Google&apos;s services and may be
                read by human reviewers.
              </p>

              <label className="flex items-start gap-2 type-sm text-fg">
                <input
                  id="geminiConsent"
                  name="geminiConsent"
                  type="checkbox"
                  checked={geminiConsent}
                  onChange={(event) => setGeminiConsent(event.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  I consent to my ID card photos being sent to Google&apos;s Gemini API for
                  automated verification, if that is ever enabled under an authorized
                  data-protection arrangement. I understand that on Google&apos;s free tier
                  my photos could be used to improve Google&apos;s services and could be
                  read by human reviewers. If I do not tick this box, university staff
                  will verify my photos manually instead.
                </span>
              </label>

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
          )}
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

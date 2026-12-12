import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  ApiError,
  getAcademicOptions,
  requestReregistrationOtp,
  submitRegistration,
  verifyReregistrationOtp,
  type AcademicOptions,
} from "@/lib/registration-api";
import { isBangladeshiMobileNumber, isEmail } from "@/lib/format";
import {
  ACADEMIC_BATCH_RE,
  ACADEMIC_SECTION_RE,
  UNIVERSITY_DEPARTMENTS,
} from "@/lib/registration/registration-inputs";
import { Button } from "@/components/ui/button";
import { Field, SelectInput, TextInput } from "@/components/ui/field";
import { FileUpload } from "@/components/ui/file-upload";
import { FacultySignupTab } from "./faculty-signup-tab";

/**
 * Single-form registration (registration-workflow redesign, 2026-11-29).
 *
 * ONE form, ONE submit: full name, student ID, front + back ID images,
 * phone, email, password + confirm. Submit sends ONE multipart FormData
 * (fields + both images) to the registration server function from
 * `@/lib/registration-api`. On success the student is sent to
 * `/registration-submitted` — the application is `pending_review` and
 * awaits manual admin review. There is NO OTP at registration and no
 * status token: on approval the student receives an activation link by
 * email and must enter the OTP on /activate before logging in (restored
 * 2026-11-30, superseding the 12:11 direct-login correction).
 *
 * No account is created locally and no success is claimed before the
 * backend confirms it — a failed submit stays on this page with the
 * backend's error. The backend validates the ID images BEFORE creating
 * the account, and a storage failure after the account exists is
 * compensated by deleting the just-created user row, so the applicant
 * simply re-submits the form (see `submit-registration.server.ts`).
 * There is no partial-registration state and no recovery page.
 *
 * REJECTION IS TERMINAL for the OLD request only (owner decision D1,
 * superseded in part by the owner brief 2026-11-30 §3): a rejected
 * applicant may submit a NEW registration with the same email and
 * student ID (see `register.server.ts` re-registration); the old
 * request stays `rejected` forever and is never re-decided.
 *
 * OTP-GATED RE-REGISTRATION (0021, owner decision H1, 2026-12-02): a
 * rejected applicant may first prove inbox ownership. With
 * `?reregister=1` (the link in the rejection email) this page shows an
 * email-verification step FIRST: the applicant enters their email, we
 * send a 6-digit code (the server's reply is always the same generic
 * message — it never says whether the email has a rejected
 * application), and on a correct code the server issues a single-use
 * 30-minute token. Only then is the full form shown, with the email
 * locked to the verified address, and the token is submitted with the
 * form. The token lives only in this page's state — it is never stored
 * in localStorage and never logged. PLAIN-FORM RE-REGISTRATION (owner
 * decision 2026-12-11 ~15:42): the same rejected applicant may also
 * simply re-submit this form with no token at all — the backend
 * re-opens the rejected application on the same user row either way.
 * The token flow is kept as the inbox-verified path; the plain form
 * is the path the owner reported broken live (it 409'd).
 */

const MAX_ID_IMAGE_BYTES_LABEL = "5 MB";

type Errors = Record<string, string>;

export function RegisterPage({ reregister = false }: { reregister?: boolean }) {
  const navigate = useNavigate();

  const [fullName, setFullName] = useState("");
  const [studentId, setStudentId] = useState("");
  const [idFront, setIdFront] = useState<File | null>(null);
  const [idBack, setIdBack] = useState<File | null>(null);

  // Phase 2a (A5): Department → Batch → Section, from the
  // admin-configured academic rows (never invented, no free-text
  // fallback). Loaded once on mount; `null` while loading, empty
  // departments when nothing is configured yet (empty state below).
  const [academicOptions, setAcademicOptions] = useState<AcademicOptions | null>(null);
  const [academicOptionsFailed, setAcademicOptionsFailed] = useState(false);
  const [departmentId, setDepartmentId] = useState("");
  const [batchId, setBatchId] = useState("");
  const [sectionId, setSectionId] = useState("");

  // Part 2 (owner directive 2026-12-11): when the university has NOT
  // configured departments/batches/sections, the student types their
  // own Department + Batch + Section instead of picking from lists.
  // These are the values routine/results matching needs — without
  // them no enrolment can ever be created and the student's routine
  // stays empty after publishing. They are stored as a PENDING
  // selection on the application; the admin confirms them against
  // the university's records at review.
  const [departmentText, setDepartmentText] = useState("");
  const [batchText, setBatchText] = useState("");
  const [sectionText, setSectionText] = useState("");

  useEffect(() => {
    let cancelled = false;
    getAcademicOptions()
      .then((options) => {
        if (!cancelled) setAcademicOptions(options);
      })
      .catch(() => {
        if (!cancelled) setAcademicOptionsFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Configured means at least one complete department → programme →
  // batch → section chain exists (server-computed). A partial seed
  // (departments but no batches/sections yet) is NOT configured: the
  // student gets the free-text trio and the "not set up yet" note,
  // never a dead dropdown. Once seeded, the note disappears and the
  // dropdowns — from the seeded structure — take over.
  const academicConfigured = academicOptions?.configured === true;
  // Part 2: the free-text trio is offered exactly when the dropdowns
  // are not — nothing (completely) configured, or the options failed
  // to load, so the student can still register with their own details.
  const showFreeTextAcademic =
    (academicOptions !== null || academicOptionsFailed) && !academicConfigured;
  // Only departments/batches that lead to a complete chain are
  // offered, so every dropdown path can actually be completed.
  const departmentOptions = academicConfigured
    ? academicOptions!.departments.filter((d) =>
        academicOptions!.programs.some(
          (p) =>
            p.departmentId === d.id &&
            academicOptions!.batches.some(
              (b) =>
                b.programId === p.id &&
                academicOptions!.sections.some((sec) => sec.batchId === b.id),
            ),
        ),
      )
    : [];
  const batchOptions = academicConfigured
    ? academicOptions!.batches.filter(
        (b) =>
          academicOptions!.programs.some(
            (p) => p.id === b.programId && p.departmentId === departmentId,
          ) && academicOptions!.sections.some((sec) => sec.batchId === b.id),
      )
    : [];
  const sectionOptions = batchId
    ? (academicOptions?.sections.filter((s) => s.batchId === batchId) ?? [])
    : [];

  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  // OTP-first re-registration (0021, H1): the verification step runs
  // before the form in `reregister` mode. `otpStep` is "request" until
  // a code is sent, "verify" while the code is awaited, "verified" once
  // the server issued the token. The token is held only in state.
  const [otpStep, setOtpStep] = useState<"request" | "verify" | "verified">("request");
  const [otpCode, setOtpCode] = useState("");
  const [reregistrationToken, setReregistrationToken] = useState<string | null>(null);
  const [otpMessage, setOtpMessage] = useState("");
  const [otpError, setOtpError] = useState("");
  const [otpBusy, setOtpBusy] = useState(false);

  const [errors, setErrors] = useState<Errors>({});
  const [submitting, setSubmitting] = useState(false);

  // Unified sign-up (2026-12-05): Student | Faculty role switcher, normal
  // sign-up mode only. In `reregister` mode (?reregister=1) the switcher
  // is NOT rendered and the page stays exactly as before (OTP pre-form ->
  // student form) — the Faculty tab exists only in normal sign-up mode.
  // Both tab forms stay mounted and are toggled with `hidden`, so
  // switching tabs preserves all form state, including selected ID files.
  const [role, setRole] = useState<"student" | "faculty">("student");

  /** In `reregister` mode the full form appears only after verification. */
  const showForm = !reregister || otpStep === "verified";

  async function onRequestOtp(event: FormEvent) {
    event.preventDefault();
    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail || !isEmail(trimmedEmail)) {
      setOtpError("Enter a valid email address.");
      return;
    }
    setOtpError("");
    setOtpMessage("");
    setOtpBusy(true);
    try {
      // Generic message by design (SEC-29): the same text whether or
      // not this email has a rejected application.
      const message = await requestReregistrationOtp(trimmedEmail);
      setOtpMessage(message);
      setOtpStep("verify");
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) {
        setOtpError(err.message);
      } else if (err instanceof ApiError && err.code === "OTP_COOLDOWN") {
        setOtpError("A code was just sent — please wait a minute before requesting another.");
      } else if (err instanceof ApiError && err.code === "OTP_RATE_LIMITED") {
        setOtpError("Too many codes requested — please try again later.");
      } else if (err instanceof ApiError) {
        setOtpError("The verification code could not be sent. Please try again.");
      } else {
        setOtpError("The verification code could not be sent. Please try again.");
      }
    } finally {
      setOtpBusy(false);
    }
  }

  async function onVerifyOtp(event: FormEvent) {
    event.preventDefault();
    const trimmedEmail = email.trim().toLowerCase();
    if (!/^\d{6}$/.test(otpCode.trim())) {
      setOtpError("Enter the 6-digit code sent to your email.");
      return;
    }
    setOtpError("");
    setOtpBusy(true);
    try {
      const result = await verifyReregistrationOtp({
        email: trimmedEmail,
        code: otpCode.trim(),
      });
      setReregistrationToken(result.token);
      setOtpStep("verified");
      setOtpMessage("");
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) {
        setOtpError(err.message);
      } else if (err instanceof ApiError && err.code === "OTP_ATTEMPTS_EXCEEDED") {
        setOtpError("Too many incorrect attempts — request a new code.");
      } else if (err instanceof ApiError) {
        setOtpError("The code is invalid or has expired. Check the code and try again.");
      } else {
        setOtpError("The code could not be verified. Please try again.");
      }
    } finally {
      setOtpBusy(false);
    }
  }

  function validateForm(): Errors {
    const next: Errors = {};
    if (!fullName.trim()) next.fullName = "Enter your full name.";
    if (!studentId.trim()) next.studentId = "Enter your student ID number.";
    // Phase 2a (A5): when the university has configured departments,
    // batches and sections, all three are required (the server
    // refuses a partial selection with a 400). When nothing is
    // configured the fields are not shown and registration proceeds
    // without them — the admin completes them at review.
    if (academicConfigured) {
      if (!departmentId) next.departmentId = "Select your department.";
      if (!batchId) next.batchId = "Select your batch.";
      if (!sectionId) next.sectionId = "Select your section.";
    } else if (showFreeTextAcademic) {
      // Part 2: when nothing is configured, the typed Department +
      // Batch + Section are required — they are what routine and
      // result matching need, and the server refuses a partial or
      // malformed trio with a 400, exactly like a partial dropdown
      // selection.
      if (!departmentText) {
        next.departmentText = "Select your department.";
      } else if (!(UNIVERSITY_DEPARTMENTS as readonly string[]).includes(departmentText)) {
        next.departmentText = "Select your department.";
      }
      if (!batchText.trim()) {
        next.batchText = "Enter your batch number.";
      } else if (!ACADEMIC_BATCH_RE.test(batchText.trim())) {
        next.batchText = "Enter your batch number (for example 60).";
      }
      if (!sectionText.trim()) {
        next.sectionText = "Enter your section.";
      } else if (!ACADEMIC_SECTION_RE.test(sectionText.trim().toUpperCase())) {
        next.sectionText = "Enter your section (for example A).";
      }
    }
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
      // Phase 2a (A5): the selected academic ids, when configured.
      // The server validates them against the configured rows (a
      // forged id, or a section from another batch, is a 400 and
      // creates no account).
      if (academicConfigured) {
        form.append("departmentId", departmentId);
        form.append("batchId", batchId);
        form.append("sectionId", sectionId);
      } else if (showFreeTextAcademic) {
        // Part 2: the typed trio, when nothing is configured. The
        // server validates the shapes and stores them as a pending
        // selection on the application (the admin confirms them
        // against the university's records at review).
        form.append("department", departmentText);
        form.append("batch", batchText.trim());
        form.append("section", sectionText.trim().toUpperCase());
      }
      form.append("phone", phone.trim());
      // Field names match the backend registration schema
      // (`src/lib/registration/register.server.ts`): `personalEmail` (not
      // `email`) and `confirmPassword` (the schema refines the match).
      form.append("personalEmail", email.trim().toLowerCase());
      form.append("password", password);
      form.append("confirmPassword", confirmPassword);
      form.append("idFront", idFront);
      form.append("idBack", idBack);
      // OTP-gated re-registration (0021, H1): the single-use token from
      // the verification step. Absent for a fresh registration.
      if (reregistrationToken) {
        form.append("reregistrationToken", reregistrationToken);
      }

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
          if (reregister) {
            // The re-registration could not be re-opened: the student
            // ID may belong to another account, or the application
            // may already be pending review. (A missing/expired token
            // no longer blocks this path — the plain form re-opens a
            // rejected application without one, owner decision
            // 2026-12-11 — so an expired verification is not the
            // cause here.)
            setErrors({
              form: "This application could not be re-opened. It may already be pending review, or the student ID may belong to another account.",
            });
            setReregistrationToken(null);
            setOtpStep("request");
            setOtpCode("");
          } else {
            setErrors({
              form: "An account with this email or student ID may already exist. Try signing in instead.",
            });
          }
        } else {
          setErrors({
            form:
              err.code === "ID_CARD_SAME_IMAGE"
                ? "The front and back images look identical. Upload both sides of your ID card."
                : err.code === "ID_CARD_BACK_REQUIRED"
                  ? "Upload the back of your student ID card."
                  : err.code === "INVALID_ACADEMIC_SELECTION"
                    ? "That department, batch or section does not match our records. Please check them and try again."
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
          {!reregister ? (
            <div
              role="tablist"
              aria-label="Account type"
              className="mt-4 grid grid-cols-2 gap-1 border border-line bg-sunken p-1 r-md"
            >
              <button
                type="button"
                role="tab"
                aria-selected={role === "student"}
                onClick={() => setRole("student")}
                className={
                  role === "student"
                    ? "min-h-11 px-4 type-sm font-medium r-md bg-accent text-on-accent"
                    : "min-h-11 px-4 type-sm font-medium r-md text-muted hover:text-fg"
                }
              >
                Student
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={role === "faculty"}
                onClick={() => setRole("faculty")}
                className={
                  role === "faculty"
                    ? "min-h-11 px-4 type-sm font-medium r-md bg-accent text-on-accent"
                    : "min-h-11 px-4 type-sm font-medium r-md text-muted hover:text-fg"
                }
              >
                Faculty
              </button>
            </div>
          ) : null}
          <h1 className="mt-2 type-2xl font-semibold text-fg">
            {reregister
              ? "Re-apply for your student account"
              : role === "faculty"
                ? "Create your faculty account"
                : "Create your student account"}
          </h1>
          <p className="mt-2 type-sm text-muted">
            {reregister
              ? "Your previous application was not approved. First, verify this email address belongs to you — we will send a 6-digit code to it — then submit a new application with a clear photo of your student ID card."
              : role === "faculty"
                ? "Register with your details to manage your courses, routines, and classroom workspaces."
                : "Enter your details and upload both sides of your student ID card. We verify your student ID card before approving your account. Your images are only used for verification."}
          </p>

          {reregister && otpStep !== "verified" ? (
            <form onSubmit={otpStep === "request" ? onRequestOtp : onVerifyOtp} noValidate className="mt-6 flex flex-col gap-4">
              <Field label="Email" htmlFor="reregisterEmail" error={undefined}>
                <TextInput
                  id="reregisterEmail"
                  name="email"
                  type="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  disabled={otpStep === "verify"}
                />
              </Field>

              {otpStep === "verify" ? (
                <Field label="Verification code" htmlFor="reregisterCode" error={undefined}>
                  <TextInput
                    id="reregisterCode"
                    name="code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="6-digit code"
                    value={otpCode}
                    onChange={(event) => setOtpCode(event.target.value)}
                  />
                </Field>
              ) : null}

              {otpMessage ? (
                <p role="status" className="type-sm text-muted">
                  {otpMessage}
                </p>
              ) : null}
              {otpError ? (
                <p role="alert" className="type-sm text-danger">
                  {otpError}
                </p>
              ) : null}

              <Button type="submit" className="mt-2 w-full" disabled={otpBusy}>
                <span>
                  {otpBusy
                    ? "Please wait…"
                    : otpStep === "request"
                      ? "Send verification code"
                      : "Verify code"}
                </span>
                <ArrowRight size={16} />
              </Button>

              {otpStep === "verify" ? (
                <button
                  type="button"
                  className="type-sm text-muted underline-offset-4 hover:underline"
                  disabled={otpBusy}
                  onClick={() => {
                    setOtpStep("request");
                    setOtpCode("");
                    setOtpMessage("");
                    setOtpError("");
                  }}
                >
                  Use a different email address
                </button>
              ) : null}
            </form>
          ) : null}

          {reregister && otpStep === "verified" ? (
            <p role="status" className="mt-6 type-sm text-muted">
              Email verified — complete your new application below. Your
              verification is valid for 30 minutes.
            </p>
          ) : null}

          {showForm ? (
          <div className={role === "student" ? undefined : "hidden"}>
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

            {/* Phase 2a (A5): Department → Batch → Section, dependent
                dropdowns from the admin-configured academic rows. A
                section belongs to its batch, a batch to its
                department's programme — the server re-checks all of
                it. Part 2: when nothing is configured yet, the student
                types their own Department + Batch + Section instead
                (validated free text, stored as a pending selection) —
                without these, no enrolment can ever be created and the
                student's routine stays empty after publishing. */}
            {academicOptions === null && !academicOptionsFailed ? (
              <p role="status" className="type-sm text-muted">
                Loading departments, batches and sections…
              </p>
            ) : academicConfigured ? (
              <>
                <Field label="Department" htmlFor="departmentId" error={errors.departmentId}>
                  <SelectInput
                    id="departmentId"
                    name="departmentId"
                    value={departmentId}
                    onChange={(event) => {
                      setDepartmentId(event.target.value);
                      setBatchId("");
                      setSectionId("");
                    }}
                    aria-invalid={Boolean(errors.departmentId)}
                  >
                    <option value="">Select your department</option>
                    {departmentOptions.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </SelectInput>
                </Field>

                <Field label="Batch" htmlFor="batchId" error={errors.batchId}>
                  <SelectInput
                    id="batchId"
                    name="batchId"
                    value={batchId}
                    disabled={!departmentId}
                    onChange={(event) => {
                      setBatchId(event.target.value);
                      setSectionId("");
                    }}
                    aria-invalid={Boolean(errors.batchId)}
                  >
                    <option value="">
                      {departmentId ? "Select your batch" : "Select a department first"}
                    </option>
                    {batchOptions.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </SelectInput>
                </Field>

                <Field label="Section" htmlFor="sectionId" error={errors.sectionId}>
                  <SelectInput
                    id="sectionId"
                    name="sectionId"
                    value={sectionId}
                    disabled={!batchId}
                    onChange={(event) => setSectionId(event.target.value)}
                    aria-invalid={Boolean(errors.sectionId)}
                  >
                    <option value="">
                      {batchId ? "Select your section" : "Select a batch first"}
                    </option>
                    {sectionOptions.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </SelectInput>
                </Field>
              </>
            ) : (
              <>
                <p className="type-sm text-muted">
                  The university has not set up departments, batches and
                  sections yet, so tell us yours — your routine and results
                  are matched to your account from these details.
                </p>
                <Field label="Department" htmlFor="departmentText" error={errors.departmentText}>
                  <SelectInput
                    id="departmentText"
                    name="departmentText"
                    value={departmentText}
                    onChange={(event) => setDepartmentText(event.target.value)}
                    aria-invalid={Boolean(errors.departmentText)}
                  >
                    <option value="">Select your department</option>
                    {UNIVERSITY_DEPARTMENTS.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </SelectInput>
                </Field>

                <Field label="Batch" htmlFor="batchText" error={errors.batchText}>
                  <TextInput
                    id="batchText"
                    name="batchText"
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder="e.g. 60"
                    value={batchText}
                    onChange={(event) => setBatchText(event.target.value)}
                    aria-invalid={Boolean(errors.batchText)}
                  />
                </Field>

                <Field label="Section" htmlFor="sectionText" error={errors.sectionText}>
                  <TextInput
                    id="sectionText"
                    name="sectionText"
                    type="text"
                    autoComplete="off"
                    placeholder="e.g. A"
                    value={sectionText}
                    onChange={(event) => setSectionText(event.target.value)}
                    aria-invalid={Boolean(errors.sectionText)}
                  />
                </Field>
              </>
            )}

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
                // In re-registration mode the email is the verified one
                // (0021, H1) — it must match the token's account.
                disabled={reregister && otpStep === "verified"}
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
          ) : null}
          {!reregister ? (
            <div className={role === "faculty" ? undefined : "hidden"}>
              <FacultySignupTab />
            </div>
          ) : null}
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

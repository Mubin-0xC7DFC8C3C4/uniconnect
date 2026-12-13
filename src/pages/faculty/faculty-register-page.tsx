/**
 * Faculty registration + approval gate.
 *
 * FacultyGate calls GET /faculty/me and shows the ApprovalState
 * unless the profile is APPROVED. Registration itself is public:
 * the applicant cannot sign in until an administrator approves the
 * application and the activation OTP verifies their email.
 */
import { type FormEvent, type ReactNode, useState } from "react";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { errMsg, facultyGet, facultyPost, useFacultyLoad } from "./faculty-api";
import { BTN, CARD, INPUT, LABEL } from "./faculty-ui";


export function ApprovalState({ status, name }: { status: string; name?: string }) {
  const copy: Record<string, [string, string]> = {
    PENDING: [
      "Awaiting approval",
      "An administrator is reviewing your registration. This page will unlock automatically once you are approved — you will also get an email.",
    ],
    REJECTED: [
      "Application not approved",
      "Your faculty application was not approved. Please contact the department office if you believe this is a mistake.",
    ],
    SUSPENDED: [
      "Account suspended",
      "Your faculty access is currently suspended. Please contact an administrator.",
    ],
  };
  const [title, body] = copy[status] ?? [
    "Access unavailable",
    "Your account cannot use faculty tools right now.",
  ];
  return (
    <div className="flex flex-col gap-6">
      <PageHeader kicker="Faculty" title={title} lede={body} />
      {name ? <p className="text-sm text-muted">Application for {name}</p> : null}
    </div>
  );
}

/** Shows children only to APPROVED faculty; otherwise the ApprovalState. */
export function FacultyGate({ children }: { children: ReactNode }) {
  const me = useFacultyLoad(
    () => facultyGet<{ approvalStatus: string; fullName: string | null }>("/faculty/me"),
    [],
  );
  if (me.loading && !me.data) {
    return <EmptyState title="Checking your faculty status…" body="" />;
  }
  if (me.error || !me.data) {
    return (
      <EmptyState
        title="Faculty access unavailable"
        body={me.error ?? "No faculty profile exists for this account. Register below to apply."}
      />
    );
  }
  if (me.data.approvalStatus !== "APPROVED") {
    return <ApprovalState status={me.data.approvalStatus} name={me.data.fullName ?? undefined} />;
  }
  return <>{children}</>;
}

export function FacultyRegisterPage() {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    if (f.password !== f.confirm) {
      setError("Passwords do not match");
      setBusy(false);
      return;
    }
    try {
      await facultyPost("/faculty/register", {
        fullName: f.fullName,
        email: f.email,
        password: f.password,
        designation: f.designation,
        department: f.department,
        phone: f.phone || undefined,
      });
      setDone(true);
    } catch (err) {
      setError(errMsg(err));
      toast(errMsg(err));
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader
          kicker="Faculty"
          title="Your account verification is in progress"
          lede="We will send a confirmation to your email once your credentials are verified."
        />
        <div>
          <Link to="/faculty/dashboard" className={BTN}>
            Check my status
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        kicker="Faculty"
        title="Faculty sign-up"
        lede="Register with your email. An administrator reviews every application."
      />
      <form onSubmit={submit} className={`flex max-w-xl flex-col gap-4 ${CARD}`} noValidate>
        <label className={LABEL}>
          Full name
          <input name="fullName" required autoComplete="name" className={INPUT} />
        </label>
        <label className={LABEL}>
          Email
          <input
            name="email"
            type="email"
            required
            autoComplete="email"
            placeholder="you@example.com"
            className={INPUT}
          />
        </label>
        <div className="grid grid-cols-2 gap-4">
          <label className={LABEL}>
            Designation
            <input name="designation" required placeholder="e.g. Lecturer" className={INPUT} />
          </label>
          <label className={LABEL}>
            Department
            <input name="department" required placeholder="e.g. CSE" className={INPUT} />
          </label>
        </div>
        <label className={LABEL}>
          Phone (optional)
          <input name="phone" type="tel" autoComplete="tel" className={INPUT} />
        </label>
        <div className="grid grid-cols-2 gap-4">
          <label className={LABEL}>
            Password
            <input
              name="password"
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              className={INPUT}
            />
          </label>
          <label className={LABEL}>
            Confirm password
            <input name="confirm" type="password" required autoComplete="new-password" className={INPUT} />
          </label>
        </div>
        {error ? (
          <p className="text-sm text-danger" role="alert">
            {error}
          </p>
        ) : null}
        <div>
          <button className={BTN} disabled={busy}>
            {busy ? "Submitting…" : "Submit for approval"}
          </button>
        </div>
      </form>
      <p className="text-sm text-muted">
        Already applied?{" "}
        <Link to="/faculty/dashboard" className="font-medium text-fg underline-offset-4 hover:underline">
          Check my status
        </Link>
      </p>
    </div>
  );
}

export default FacultyRegisterPage;

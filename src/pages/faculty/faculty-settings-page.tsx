/**
 * Faculty Settings — exactly three items, by design: theme, account
 * deletion request, sign out.
 *
 * Deletion is a request, not an immediate delete: password +
 * confirmation phrase, then a PENDING request for admin review; the
 * account is suspended immediately and academic history is
 * preserved. This page deliberately does NOT use FacultyGate: a
 * suspended requester must still see their pending request (and a
 * reactivated requester a rejection + reason), so it reads
 * GET /faculty/me itself and renders by approval state.
 */
import { useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { signOut } from "@/lib/auth/client";
import { useAppStore } from "@/lib/store";
import { DELETION_CONFIRMATION_TEXT } from "@/lib/faculty/deletion-constants";
import type { DeletionRequestView } from "@/lib/faculty/deletion-constants";
import { errMsg, facultyGet, facultyPost, useFacultyLoad } from "./faculty-api";
import { ApprovalState } from "./faculty-register-page";
import { BTN, BTN_DANGER, CARD, INPUT, SECTION_TITLE } from "./faculty-ui";


const THEME_OPTIONS = [
  { value: "light", label: "Light", hint: "Light appearance." },
  { value: "dark", label: "Dark", hint: "Dark appearance." },
  { value: "system", label: "System", hint: "Follow this device's appearance." },
] as const;

function ThemeSection() {
  const theme = useAppStore((state) => state.theme);
  const setTheme = useAppStore((state) => state.setTheme);
  return (
    <section aria-label="Theme" className={CARD}>
      <h2 className={`mb-1 ${SECTION_TITLE}`}>Theme</h2>
      <p className="mb-4 text-sm text-muted">
        Applies to UniConnect on this device. Your choice is saved in this browser and kept when you reload.
      </p>
      <fieldset>
        <legend className="sr-only">Theme</legend>
        <div className="flex flex-col gap-2 sm:flex-row sm:gap-3">
          {THEME_OPTIONS.map((opt) => (
            <label
              key={opt.value}
              htmlFor={`settings-theme-${opt.value}`}
              className={`flex cursor-pointer items-start gap-2 r-md border px-3 py-2 text-sm transition-ui ${
                theme === opt.value ? "border-accent bg-sunken" : "border-line"
              }`}
            >
              <input
                id={`settings-theme-${opt.value}`}
                type="radio"
                name="settings-theme"
                value={opt.value}
                checked={theme === opt.value}
                onChange={() => setTheme(opt.value)}
                className="mt-0.5"
              />
              <span>
                <span className="block font-medium">{opt.label}</span>
                <span className="block text-xs text-muted">{opt.hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
    </section>
  );
}

function DeletionStatusCard({ request }: { request: DeletionRequestView }) {
  if (request.status === "pending") {
    return (
      <div className="r-md border border-line bg-sunken px-4 py-3 text-sm" role="status">
        <p className="font-medium">Deletion request pending review</p>
        <p className="mt-1 text-muted">
          Requested {new Date(request.requestedAt).toLocaleString()}. An administrator will review it. Your
          account is suspended while the request is pending: your classes, attendance and marks are preserved,
          but you cannot use faculty tools and you cannot sign in again until the review is decided.
        </p>
        {request.reason ? (
          <p className="mt-2">
            Your reason: <span className="text-muted">{request.reason}</span>
          </p>
        ) : null}
        <p className="mt-2 text-muted">
          You have been signed out on all devices. You can simply close this page — signing in again
          will stay unavailable while the request is pending.
        </p>
      </div>
    );
  }
  if (request.status === "rejected") {
    return (
      <div className="r-md border border-line bg-sunken px-4 py-3 text-sm" role="status">
        <p className="font-medium">Deletion request rejected — your account is active again</p>
        <p className="mt-1 text-muted">
          Reviewed {request.reviewedAt ? new Date(request.reviewedAt).toLocaleString() : "recently"}. You can
          sign in and use faculty tools as before.
        </p>
        {request.reviewReason ? (
          <p className="mt-2">
            Administrator&apos;s reason: <span className="text-muted">{request.reviewReason}</span>
          </p>
        ) : null}
      </div>
    );
  }
  return (
    <div className="r-md border border-line bg-sunken px-4 py-3 text-sm" role="status">
      <p className="font-medium">Deletion request approved — your account has been anonymized</p>
      <p className="mt-1 text-muted">
        Reviewed {request.reviewedAt ? new Date(request.reviewedAt).toLocaleString() : "recently"}. Your
        personal details were removed; your teaching history (attendance, marks, routines) is preserved under
        an anonymized account.
      </p>
    </div>
  );
}

function DeletionSection({
  approvalStatus,
  request,
  onRequested,
}: {
  approvalStatus: string;
  request: DeletionRequestView | null;
  onRequested: (request: DeletionRequestView) => void;
}) {
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await facultyPost<{ requestId: string; status: string }>(
        "/faculty/deletion-request",
        { password, confirmation, reason: reason || undefined },
      );
      if (res.status !== "pending") throw new Error("Unexpected response from the server");
      setPassword("");
      setConfirmation("");
      setReason("");
      toast("Deletion request submitted — your account is now suspended pending review.");
      onRequested({
        id: res.requestId,
        status: "pending",
        reason: reason || null,
        reviewReason: null,
        requestedAt: new Date().toISOString(),
        reviewedAt: null,
      });
    } catch (err) {
      const message = errMsg(err);
      setError(message);
      toast(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Account deletion" className={CARD}>
      <h2 className={`mb-1 ${SECTION_TITLE}`}>Account deletion</h2>
      <p className="mb-4 text-sm text-muted">
        Request the deletion of your faculty account. This is a request for an administrator to review — it is
        not an immediate delete.
      </p>

      {request?.status === "pending" ? (
        <DeletionStatusCard request={request} />
      ) : (
        <>
          {request?.status === "rejected" ? <DeletionStatusCard request={request} /> : null}
          {request?.status === "approved" ? <DeletionStatusCard request={request} /> : null}
          {approvalStatus === "APPROVED" ? (
            <form onSubmit={submit} className="flex flex-col gap-3">
              <div
                className="r-md border border-line bg-sunken px-4 py-3 text-sm"
                role="note"
                aria-label="What happens to your data"
              >
                <p className="font-medium">What happens if the request is approved</p>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-muted">
                  <li>
                    Your name, email address, phone number and ID images are removed.
                  </li>
                  <li>
                    Your teaching history is preserved exactly as it is: attendance records, marks sheets,
                    assigned courses, routines and the audit trail.
                  </li>
                  <li>
                    You are signed out everywhere and cannot sign in again. If the request is rejected
                    instead, your account is reactivated and you can sign in as before.
                  </li>
                </ul>
                <p className="mt-2 text-muted">
                  As soon as you submit, your account is suspended while the request is pending: faculty
                  tools stop working immediately and signing in stays unavailable until an administrator
                  decides.
                </p>
              </div>

              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">Your password</span>
                <input
                  id="deletion-password"
                  type="password"
                  className={INPUT}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  autoComplete="current-password"
                />
                <span className="text-xs text-muted">
                  Re-enter your password to confirm this request is really from you.
                </span>
              </label>

              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">
                  Type <code>{DELETION_CONFIRMATION_TEXT}</code> to confirm
                </span>
                <input
                  id="deletion-confirmation"
                  type="text"
                  className={INPUT}
                  value={confirmation}
                  onChange={(e) => setConfirmation(e.target.value)}
                  placeholder={DELETION_CONFIRMATION_TEXT}
                  required
                  autoComplete="off"
                />
              </label>

              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">Reason (optional)</span>
                <textarea
                  id="deletion-reason"
                  className={INPUT}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={500}
                  rows={3}
                />
              </label>

              {error ? (
                <p className="text-sm text-danger" role="alert">
                  {error}
                </p>
              ) : null}

              <div>
                <button type="submit" className={BTN_DANGER} disabled={busy}>
                  {busy ? "Submitting…" : "Request account deletion"}
                </button>
              </div>
            </form>
          ) : approvalStatus === "SUSPENDED" ? (
            <p className="text-sm text-muted">
              Your account is suspended. Account deletion requests are available once your account is active
              again — contact the registrar if you need help.
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

function SignOutSection() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function doSignOut() {
    setBusy(true);
    setError(null);
    try {
      await signOut("/login");
    } catch (err) {
      // The server confirms the revocation before the redirect; a
      // failure means the visitor is still signed in, so report it
      // and let them retry instead of pretending otherwise. (After a
      // deletion request the server session is already revoked — the
      // login link below still works, because the revoked session no
      // longer resolves.)
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Sign out" className={CARD}>
      <h2 className={`mb-1 ${SECTION_TITLE}`}>Sign out</h2>
      <p className="mb-4 text-sm text-muted">
        Sign out of UniConnect on this device.
      </p>
      {error ? (
        <p className="mb-3 text-sm text-danger" role="alert">
          {error}{" "}
          <Link to="/login" className="underline">
            Go to the login page
          </Link>
        </p>
      ) : null}
      <button type="button" className={BTN} disabled={busy} onClick={() => void doSignOut()}>
        {busy ? "Signing out…" : "Sign out"}
      </button>
    </section>
  );
}

export function FacultySettingsPage() {
  const me = useFacultyLoad(
    () => facultyGet<{ approvalStatus: string; fullName: string | null }>("/faculty/me"),
    [],
  );
  const deletion = useFacultyLoad(
    () =>
      facultyGet<{ request: DeletionRequestView | null; approvalStatus: string }>(
        "/faculty/deletion-request",
      ),
    [],
  );
  const [justRequested, setJustRequested] = useState<DeletionRequestView | null>(null);

  const request = justRequested ?? deletion.data?.request ?? null;
  const approvalStatus = me.data?.approvalStatus ?? deletion.data?.approvalStatus ?? null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        kicker="Faculty"
        title="Settings"
        lede="Appearance, account deletion and sign out."
      />


      {me.loading && !me.data ? (
        <p className="text-sm text-muted">Loading your settings…</p>
      ) : me.error || !me.data ? (
        <EmptyState
          title="Faculty access unavailable"
          body={me.error ?? "No faculty profile exists for this account. Register below to apply."}
        />
      ) : approvalStatus === "PENDING" || approvalStatus === "REJECTED" ? (
        <ApprovalState status={approvalStatus} name={me.data.fullName ?? undefined} />
      ) : (
        <>
          <ThemeSection />
          <DeletionSection
            approvalStatus={approvalStatus ?? ""}
            request={request}
            // No refetch after a request: the server revokes the
            // session on submit, so a reload would 401. The response
            // already carries the pending state shown above.
            onRequested={(r) => setJustRequested(r)}
          />
          <SignOutSection />
        </>
      )}
    </div>
  );
}

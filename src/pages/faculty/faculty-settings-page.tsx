/**
 * Faculty Settings (Phase 2g, A8 / A9 modified).
 *
 * Exactly THREE items — nothing else lives on this page, by design
 * (Phase 1 final update §13.2): theme change, account deletion
 * request, sign out. No profile-management sections, no unrelated
 * settings.
 *
 * 1. THEME — Mechanism A only (`src/lib/theme.ts` + `src/lib/store.ts`:
 *    the shared `uniconnect-demo` store key, `applyTheme`, the
 *    `THEME_BOOT_SCRIPT` in the root, `data-theme`). Choosing Light /
 *    Dark / System calls the store's `setTheme`; the store persists it
 *    and `src/lib/hydrate.tsx` applies it on every change, so the
 *    choice survives reloads. Mechanism B (the dashboard-local
 *    `localStorage "theme"` key in `src/pages/dashboard-page.tsx`) is
 *    NOT copied here — the student dashboard's theme behaviour is
 *    untouched.
 * 2. ACCOUNT DELETION REQUEST — not a direct destructive delete. The
 *    faculty member re-enters their password, types the exact
 *    confirmation phrase, reads the preservation notice, and submits.
 *    The server creates a PENDING request for admin review and
 *    suspends the account immediately (sessions revoked, sign-in
 *    blocked while pending — see `src/lib/faculty/services/deletion.ts`
 *    for the mechanism). Academic history is preserved, never deleted.
 *    The request status (pending / approved / rejected + reason) is
 *    shown here from the request itself.
 * 3. SIGN OUT — the existing `signOut()` helper (`src/lib/auth/client.ts`),
 *    never the raw `authClient.signOut()`. The no-store + pageshow
 *    Back/logout security stays intact (H-13).
 *
 * This page deliberately does NOT use `FacultyGate`: the gate hides
 * its children for any non-APPROVED status, but a SUSPENDED requester
 * must still see their pending deletion request (and a reactivated
 * requester must see a rejection + reason). The page reads
 * `GET /faculty/me` itself and renders by approval state.
 */
import { useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { signOut } from "@/lib/auth/client";
import { SESSION_EXPIRED_LOGIN_HREF } from "@/lib/auth/session-expired";
import { useAppStore } from "@/lib/store";
import { DELETION_CONFIRMATION_TEXT } from "@/lib/faculty/deletion-constants";
import type { DeletionRequestView } from "@/lib/faculty/deletion-constants";
import { errMsg, facultyGet, facultyPost, useFacultyLoad } from "./faculty-api";
import { ApprovalState } from "./faculty-register-page";

const BTN = "rounded-md bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50";
const BTN_GHOST = "rounded-md border border-line px-4 py-2 text-sm font-medium disabled:opacity-50";
const BTN_DANGER = "rounded-md bg-danger px-4 py-2 text-sm font-medium text-white disabled:opacity-50";
const INPUT = "w-full rounded-md border border-line bg-bg px-3 py-2 text-sm outline-none focus:border-accent";

const THEME_OPTIONS = [
  { value: "light", label: "Light", hint: "Light appearance." },
  { value: "dark", label: "Dark", hint: "Dark appearance." },
  { value: "system", label: "System", hint: "Follow this device's appearance." },
] as const;

function ThemeSection() {
  const theme = useAppStore((state) => state.theme);
  const setTheme = useAppStore((state) => state.setTheme);
  return (
    <section aria-label="Theme" className="rounded-md border border-line bg-surface p-5">
      <h2 className="mb-1 text-base font-semibold">Theme</h2>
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
              className={`flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 text-sm ${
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
      <div className="rounded-md border border-line bg-sunken px-4 py-3 text-sm" role="status">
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
          Your sessions have been revoked on the server. Sign out below to clear this device, or simply close
          this page — signing in again will stay unavailable while the request is pending.
        </p>
      </div>
    );
  }
  if (request.status === "rejected") {
    return (
      <div className="rounded-md border border-line bg-sunken px-4 py-3 text-sm" role="status">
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
    <div className="rounded-md border border-line bg-sunken px-4 py-3 text-sm" role="status">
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
    <section aria-label="Account deletion" className="rounded-md border border-line bg-surface p-5">
      <h2 className="mb-1 text-base font-semibold">Account deletion</h2>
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
                className="rounded-md border border-line bg-sunken px-4 py-3 text-sm"
                role="note"
                aria-label="What happens to your data"
              >
                <p className="font-medium">What happens if the request is approved</p>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-muted">
                  <li>
                    Your name, email address, phone number and ID images are removed. Your account is kept
                    only as an anonymized record, so nothing that references it breaks.
                  </li>
                  <li>
                    Your teaching history is preserved exactly as it is: attendance records, marks sheets,
                    assigned courses, routines and the audit trail.
                  </li>
                  <li>
                    Your sessions are revoked and you cannot sign in again. If the request is rejected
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
      await signOut(SESSION_EXPIRED_LOGIN_HREF);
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
    <section aria-label="Sign out" className="rounded-md border border-line bg-surface p-5">
      <h2 className="mb-1 text-base font-semibold">Sign out</h2>
      <p className="mb-4 text-sm text-muted">
        Sign out of UniConnect on this device. Your session is revoked on the server, so the Back button
        cannot bring a protected page back.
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
        lede="Theme, account deletion and sign out — nothing else lives here."
      />

      <nav aria-label="Faculty" className="flex flex-wrap gap-2">
        <Link to="/faculty/dashboard" className={BTN_GHOST}>
          Dashboard
        </Link>
        <Link to="/faculty/attendance" className={BTN_GHOST}>
          Attendance
        </Link>
        <Link to="/faculty/routine" className={BTN_GHOST}>
          Routine
        </Link>
        <Link to="/faculty/results" className={BTN_GHOST}>
          Result
        </Link>
      </nav>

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

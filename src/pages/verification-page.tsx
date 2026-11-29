import { Link, useNavigate } from "@tanstack/react-router";
import { CheckCircle2, Clock, RefreshCw, XCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  REGISTRATION_APPLICATION_STORAGE_KEY,
  STATUS_TOKEN_STORAGE_KEY,
  fetchMyVerificationStatus,
  fetchVerificationStatusByToken,
  resendSignupOtpBySession,
  resendSignupOtpByToken,
  toVerificationState,
  verifySignupOtpBySession,
  verifySignupOtpByToken,
  type VerificationState,
  type VerificationStatusResponse,
} from "@/lib/registration-api";
import {
  getMyRecoveryState as getMyRecoveryStateFn,
  getRecoveryStateByToken as getRecoveryStateByTokenFn,
  recoverDocumentsByToken as recoverDocumentsByTokenFn,
  recoverMyDocuments as recoverMyDocumentsFn,
  retryMyVerification as retryMyVerificationFn,
  retryVerificationByToken as retryVerificationByTokenFn,
  type RecoveryStateResult,
} from "@/lib/registration/document-recovery.functions";
import {
  getMyIdImage as getMyIdImageFn,
  type GetMyIdImageFnResult,
} from "@/lib/registration/student-images.functions";
import {
  openSignedUrlInNewTab,
  type OpenedTab,
} from "@/lib/registration/open-signed-url";
import { formatElapsed, useElapsedSeconds } from "@/lib/use-elapsed";
import { Button } from "@/components/ui/button";
import { Field, TextInput } from "@/components/ui/field";
import { FileUpload } from "@/components/ui/file-upload";
import { OtpInput } from "@/components/ui/otp-input";

/**
 * Verification tracker.
 *
 * Status is looked up by the short-lived, single-application status token
 * issued at registration (stored in sessionStorage under
 * `uniconnect-verification-status-token` — tab-scoped, Wave 1 fix 7) — the
 * `applicationId` in the URL / localStorage is display-only and is NEVER
 * a credential: guessing another application id returns 404, not another
 * applicant's status. The token is cleared from sessionStorage as soon as
 * this page delivers a terminal decision (approved / rejected); the
 * manual-paste form below stays as the cross-device fallback. When no
 * token is stored (another tab, cleared storage, or a token that was
 * already consumed delivering a terminal decision), the page falls
 * back to the signed-in session lookup — sign in to check the status.
 *
 * Polls every 5s while pending. Shows the elapsed time since submission,
 * reassurance once the expected 15–30s window passes, and terminal states
 * only when the backend confirms them: approved -> link to /login;
 * rejected -> reason + resubmit to /register; suspended -> the account
 * state, with a contact-admin note. An unknown/expired token (backend 404)
 * gets a recovery path, not a blank screen. Nothing here claims success
 * before the backend does.
 *
 * DOCUMENT RECOVERY (Stream A): when the backend reports the application
 * is missing its ID photos (the registration upload failed halfway) or a
 * verification attempt failed retryably, this page also loads the recovery
 * state (same status token or signed-in session — never the application id
 * alone) and offers the fix in place: re-upload front/back, or retry the
 * verification when the photos are already there. A recovery read failure
 * never hides the status card — the panel simply stays hidden.
 */

const POLL_INTERVAL_MS = 5000;
const EXPECTED_WINDOW_SECONDS = 30;

type LoadState =
  | { kind: "no-token" }
  | { kind: "loading" }
  | { kind: "not-found" }
  | { kind: "error"; message: string }
  | {
      kind: "ready";
      state: VerificationState;
      response: VerificationStatusResponse;
    };

export function VerificationPage({ applicationId }: { applicationId?: string }) {
  const navigate = useNavigate();
  const [storedId, setStoredId] = useState<string | null>(null);
  const [statusToken, setStatusToken] = useState<string | null>(null);
  // True once the stored token has been read: the first status load must
  // wait for it, or it would briefly take the no-token path (and flash a
  // spurious "sign in" state) on every visit.
  const [tokenReady, setTokenReady] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>({ kind: "loading" });
  const [manualToken, setManualToken] = useState("");
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [recovery, setRecovery] = useState<RecoveryStateResult | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Read the stored id + status token once (and keep the id in sync if the
  // search param arrives). The token is the credential; the id is display.
  useEffect(() => {
    if (applicationId) {
      setStoredId(applicationId);
      try {
        window.localStorage.setItem(
          REGISTRATION_APPLICATION_STORAGE_KEY,
          applicationId,
        );
      } catch {
        /* storage unavailable — the query param still carries the id */
      }
    } else {
      try {
        setStoredId(
          window.localStorage.getItem(REGISTRATION_APPLICATION_STORAGE_KEY),
        );
      } catch {
        setStoredId(null);
      }
    }
    try {
      setStatusToken(
        window.sessionStorage.getItem(STATUS_TOKEN_STORAGE_KEY),
      );
    } catch {
      setStatusToken(null);
    }
    setTokenReady(true);
  }, [applicationId]);

  // Clear the status token as soon as a terminal decision has been
  // delivered (Wave 1 fix 7): the token is consumed server-side on that
  // delivery, and keeping it in storage only extends the window in which
  // a cross-site script could exfiltrate it. Only the stored copy is
  // removed — the in-memory token stays, so this page keeps showing the
  // delivered decision instead of falling through to the session lookup
  // (which would 401 for a signed-out applicant and hide the decision).
  useEffect(() => {
    if (
      loadState.kind === "ready" &&
      (loadState.state === "approved" || loadState.state === "rejected")
    ) {
      try {
        window.sessionStorage.removeItem(STATUS_TOKEN_STORAGE_KEY);
      } catch {
        /* storage unavailable — the server already consumed the token */
      }
    }
  }, [loadState]);

  const effectiveId = applicationId ?? storedId;

  const load = useCallback(async () => {
    if (!tokenReady) return;
    // Recovery state rides the same credential as the status lookup.
    // A failure here is non-fatal: the status card still renders and the
    // recovery panel simply stays hidden.
    const loadRecovery = async (token: string | null) => {
      try {
        const result = token
          ? await getRecoveryStateByTokenFn({ data: { token } })
          : await getMyRecoveryStateFn();
        if (!mountedRef.current) return;
        setRecovery(result.ok ? result : null);
      } catch {
        if (mountedRef.current) setRecovery(null);
      }
    };
    if (statusToken) {
      try {
        const response = await fetchVerificationStatusByToken(statusToken);
        if (!mountedRef.current) return;
        setLoadState({
          kind: "ready",
          state: toVerificationState(response),
          response,
        });
        void loadRecovery(statusToken);
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof ApiError && err.status === 404) {
          setLoadState({ kind: "not-found" });
        } else if (err instanceof ApiError) {
          setLoadState({ kind: "error", message: err.message });
        } else {
          setLoadState({
            kind: "error",
            message: "Could not reach the server. Check your connection and try again.",
          });
        }
      }
      return;
    }
    // No token in this browser: try the signed-in session lookup (the
    // applicant may have signed in after registering, or on another device).
    try {
      const response = await fetchMyVerificationStatus();
      if (!mountedRef.current) return;
      setLoadState({
        kind: "ready",
        state: toVerificationState(response),
        response,
      });
      void loadRecovery(null);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.status === 404) {
        setLoadState({ kind: "not-found" });
      } else if (err instanceof ApiError && err.status === 401) {
        setLoadState({ kind: "no-token" });
      } else if (err instanceof ApiError) {
        setLoadState({ kind: "error", message: err.message });
      } else {
        setLoadState({
          kind: "error",
          message: "Could not reach the server. Check your connection and try again.",
        });
      }
    }
  }, [statusToken, tokenReady]);

  // Initial load + manual refresh.
  useEffect(() => {
    void load();
  }, [load, refreshNonce]);

  // Poll while pending.
  useEffect(() => {
    if (loadState.kind !== "ready" || loadState.state !== "pending") return;
    const timer = window.setInterval(() => void load(), POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [loadState, load]);

  const submittedAtMs =
    loadState.kind === "ready" && loadState.response.submittedAt
      ? Date.parse(loadState.response.submittedAt)
      : null;
  const elapsedSeconds = useElapsedSeconds(
    Number.isNaN(submittedAtMs ?? NaN) ? null : submittedAtMs,
  );
  const overtime = elapsedSeconds > EXPECTED_WINDOW_SECONDS;

  return (
    <div className="flex min-h-dvh flex-col bg-bg text-fg">
      <header className="flex items-center justify-between px-6 py-6 md:px-12 md:py-8">
        <Link to="/" className="flex items-center gap-3">
          <span className="inline-flex size-9 items-center justify-center border border-line bg-surface font-semibold tracking-tight text-fg r-sm">
            U
          </span>
          <span className="type-sm font-medium text-fg">UniConnect</span>
        </Link>
      </header>

      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-6 py-10">
        {loadState.kind === "no-token" ? (
          <NoStatusToken
            manualToken={manualToken}
            onManualTokenChange={setManualToken}
            onUseToken={() => {
              const token = manualToken.trim();
              if (!token) return;
              try {
                window.sessionStorage.setItem(STATUS_TOKEN_STORAGE_KEY, token);
              } catch {
                /* ignore */
              }
              setStatusToken(token);
              setRefreshNonce((n) => n + 1);
            }}
          />
        ) : loadState.kind === "loading" ? (
          <StatusCard
            icon={<Clock size={22} className="text-muted" />}
            title="Checking your application…"
            body="We are looking up your verification status."
          />
        ) : loadState.kind === "not-found" ? (
          <StatusCard
            icon={<XCircle size={22} className="text-danger" />}
            title="Application not found"
            body="This status token is unknown, expired, or has already delivered its decision — or the application was withdrawn. If your application was approved, sign in; if it was rejected, register again. You can also paste your status token below if you have it."
            actions={
              <>
                <Button asChild className="w-full">
                  <Link to="/login">Sign in</Link>
                </Button>
                <Button asChild variant="secondary" className="w-full">
                  <Link to="/register">Start a new registration</Link>
                </Button>
                <ManualTokenForm
                  manualToken={manualToken}
                  onManualTokenChange={setManualToken}
                  onUseToken={() => {
                    const token = manualToken.trim();
                    if (!token) return;
                    try {
                      window.sessionStorage.setItem(STATUS_TOKEN_STORAGE_KEY, token);
                    } catch {
                      /* ignore */
                    }
                    setStatusToken(token);
                    setRefreshNonce((n) => n + 1);
                  }}
                />
              </>
            }
          />
        ) : loadState.kind === "error" ? (
          <StatusCard
            icon={<XCircle size={22} className="text-danger" />}
            title="Could not load your status"
            body={loadState.message}
            actions={
              <Button
                className="w-full"
                onClick={() => setRefreshNonce((n) => n + 1)}
              >
                <RefreshCw size={16} />
                <span>Try again</span>
              </Button>
            }
          />
        ) : loadState.state === "approved" ? (
          <StatusCard
            icon={<CheckCircle2 size={22} className="text-fg" />}
            title="Your account is verified"
            body={
              loadState.response.decidedAt
                ? `Verified ${new Date(loadState.response.decidedAt).toLocaleString()}. You can now sign in.`
                : "Your student ID has been verified. You can now sign in."
            }
            actions={
              <Button asChild className="w-full">
                <Link to="/login">Sign in</Link>
              </Button>
            }
          />
        ) : loadState.state === "rejected" ? (
          <StatusCard
            icon={<XCircle size={22} className="text-danger" />}
            title="Verification was not approved"
            body={
              loadState.response.decisionReason ??
              "Your ID card could not be verified. Please check your details and try again with clear photos of both sides of your card."
            }
            actions={
              <>
                <Button asChild className="w-full">
                  <Link to="/register" search={{ resubmit: effectiveId ?? undefined }}>
                    Correct your details and resubmit
                  </Link>
                </Button>
                <p className="type-xs text-muted">
                  Resubmitting creates a new verification request — your previous
                  decision and its reason are kept on record.
                </p>
              </>
            }
          />
        ) : loadState.response.studentStatus === "suspended" ? (
          <StatusCard
            icon={<XCircle size={22} className="text-danger" />}
            title="Your account is suspended"
            body={
              loadState.response.decisionReason ??
              "Your account has been suspended. Please contact the university admin for help."
            }
          />
        ) : (
          <StatusCard
            icon={<Clock size={22} className="text-muted" />}
            title="Verification in progress"
            body={
              submittedAtMs !== null && !Number.isNaN(submittedAtMs)
                ? `Submitted ${formatElapsed(elapsedSeconds)} ago. We are checking your student ID card — this usually takes 15–30 seconds.`
                : "We are checking your student ID card — this usually takes 15–30 seconds."
            }
            footer={
              overtime ? (
                <p className="type-sm text-muted">
                  Taking longer than usual — your application is still being reviewed. There is
                  nothing you need to do; this page keeps checking automatically. If it is still
                  pending after a few minutes, you can come back later — your application is saved.
                </p>
              ) : null
            }
            actions={
              <Button
                variant="secondary"
                className="w-full"
                onClick={() => setRefreshNonce((n) => n + 1)}
              >
                <RefreshCw size={16} />
                <span>Refresh now</span>
              </Button>
            }
          />
        )}

        {loadState.kind === "ready" && recovery ? (
          <RecoverySection
            recovery={recovery}
            statusToken={statusToken}
            onRecovered={() => setRefreshNonce((n) => n + 1)}
          />
        ) : null}

        {/* G1 — email verification. Shown only while the status response
            says the email is unverified; a verified email gets no card.
            On success the student leaves for the standalone
            /verification-success page (a clear success message + a link
            back to Login), instead of an inline notice on this page. */}
        {loadState.kind === "ready" && !loadState.response.emailVerified ? (
          <EmailVerificationSection
            statusToken={statusToken}
            onVerified={() => void navigate({ to: "/verification-success" })}
          />
        ) : null}

        {/* Signed-in students can view their own uploaded ID photos.
            Token-only visitors get no section: the endpoint is session-
            only, and the request id here comes from the session recovery
            state — never from the URL id alone. */}
        {loadState.kind === "ready" && recovery && !statusToken ? (
          <MyIdImagesSection
            verificationRequestId={recovery.verificationRequestId}
            hasFront={recovery.documents.front !== null}
            hasBack={recovery.documents.back !== null}
          />
        ) : null}

        {effectiveId ? (
          <p className="mt-6 text-center type-xs text-faint">
            Application ID: <span className="font-mono">{effectiveId}</span>
          </p>
        ) : null}
      </main>

      <footer className="px-6 py-6 md:px-12">
        <p className="type-xs text-faint">© 2026 UniConnect · Metropolitan University</p>
      </footer>
    </div>
  );
}

function StatusCard({
  icon,
  title,
  body,
  footer,
  actions,
}: {
  icon: React.ReactNode;
  title: string;
  body: string;
  footer?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="border border-line bg-surface p-6 r-md">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 shrink-0">{icon}</span>
        <div>
          <h1 className="type-lg font-semibold text-fg">{title}</h1>
          <p className="mt-2 type-sm leading-relaxed text-muted">{body}</p>
        </div>
      </div>
      {footer ? <div className="mt-4 border-t border-line pt-4">{footer}</div> : null}
      {actions ? <div className="mt-5 flex flex-col gap-3">{actions}</div> : null}
    </div>
  );
}

function ManualTokenForm({
  manualToken,
  onManualTokenChange,
  onUseToken,
}: {
  manualToken: string;
  onManualTokenChange: (value: string) => void;
  onUseToken: () => void;
}) {
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        onUseToken();
      }}
    >
      <Field label="Status token" htmlFor="manual-status-token">
        <TextInput
          id="manual-status-token"
          value={manualToken}
          onChange={(event) => onManualTokenChange(event.target.value)}
          placeholder="Paste your status token"
          autoComplete="off"
        />
      </Field>
      <Button type="submit" variant="secondary" disabled={!manualToken.trim()}>
        Look up this application
      </Button>
    </form>
  );
}

function NoStatusToken({
  manualToken,
  onManualTokenChange,
  onUseToken,
}: {
  manualToken: string;
  onManualTokenChange: (value: string) => void;
  onUseToken: () => void;
}) {
  return (
    <div className="border border-line bg-surface p-6 r-md">
      <h1 className="type-lg font-semibold text-fg">No application to track</h1>
      <p className="mt-2 type-sm leading-relaxed text-muted">
        We don&apos;t have a status token for this visit — it may have been opened directly, or
        the saved token was cleared. If you just registered in this browser, your token was
        saved automatically; otherwise sign in to check your status, paste your status token
        below, or start a new registration.
      </p>
      <div className="mt-5 flex flex-col gap-3">
        <Button asChild className="w-full">
          <Link to="/login">Sign in to check your status</Link>
        </Button>
        <Button asChild variant="secondary" className="w-full">
          <Link to="/register">Start a new registration</Link>
        </Button>
        <ManualTokenForm
          manualToken={manualToken}
          onManualTokenChange={onManualTokenChange}
          onUseToken={onUseToken}
        />
      </div>
    </div>
  );
}

/**
 * Open the blank tab for the open-then-navigate flow, synchronously
 * inside the click handler. Plain `window.open("", "_blank")` — NO
 * `noopener` / `noreferrer` features string: per MDN `Window.open`
 * (https://developer.mozilla.org/en-US/docs/Web/API/Window/open),
 * `noopener` "returns null", and `noreferrer` sets noopener too, so
 * either flag makes `window.open` return null (verified in headless
 * Chromium 159: the tab is still created, leaving an orphaned blank
 * tab the caller can neither navigate nor close). Opener severing is
 * instead done by `openSignedUrlInNewTab` itself, which assigns
 * `tab.window.opener = null` in the same synchronous tick right after
 * this returns (verified: the opened page then sees
 * `window.opener === null`, so no tabnabbing). This adapter only
 * exposes the raw window for that assignment, plus navigate/close.
 * Returns null when the browser blocked even the synchronous open.
 *
 * Referer tradeoff: without `noreferrer`, navigating the tab to the
 * signed URL sends `Referer` set to this app's own page URL, to the
 * app's own Supabase Storage backend (the signed URL is in the request
 * URL itself by design). That is accepted — see the helper docstring.
 */
function openBlankTab(): OpenedTab | null {
  const tab = window.open("", "_blank");
  if (!tab) return null;
  return {
    window: tab,
    navigate: (url: string) => {
      tab.location.href = url;
    },
    close: () => {
      tab.close();
    },
  };
}

/**
 * View-your-own-ID-photos (signed-in session only). One button per side
 * the backend says was uploaded. Each opens a 15-minute signed URL minted
 * server-side after the ownership check + audit row — the link is a
 * short-lived capability, never stored or shared. Nothing is rendered
 * when no photo was uploaded.
 *
 * POPUP NOTE: the blank tab is opened SYNCHRONOUSLY inside the click
 * handler (before any await), so the browser treats it as
 * user-initiated; the signed URL is fetched afterwards and the
 * already-open tab is navigated to it. Calling `window.open(url)` only
 * after the fetch returns gets blocked as a popup. The opener is
 * severed by `openSignedUrlInNewTab` (`tab.opener = null` in the same
 * synchronous tick — a `noopener` features string would make
 * `window.open` itself return null; see that module's docstring). See
 * `openSignedUrlInNewTab` in `@/lib/registration/open-signed-url`.
 */
function MyIdImagesSection({
  verificationRequestId,
  hasFront,
  hasBack,
}: {
  verificationRequestId: string;
  hasFront: boolean;
  hasBack: boolean;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  const [loadingSide, setLoadingSide] = useState<"front" | "back" | null>(null);
  // Synchronous in-flight guard: `loadingSide` (which disables the
  // buttons) only lands after a re-render, so a second click before
  // then could open a second blank tab. The ref flips in the same task
  // as the click, so the second click is refused outright.
  const inFlightRef = useRef(false);

  if (!hasFront && !hasBack) return null;

  async function onView(side: "front" | "back") {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setLoadingSide(side);
    setNotice(null);
    try {
      const outcome = await openSignedUrlInNewTab(openBlankTab, async () => {
        const result: GetMyIdImageFnResult = await getMyIdImageFn({
          data: { id: verificationRequestId, side },
        });
        if (!result.ok) {
          return { ok: false, code: result.code, message: result.message };
        }
        return {
          ok: true,
          signedUrl: result.signedUrl,
          unavailableReason: result.unavailableReason,
        };
      });
      if (outcome.outcome === "failed") {
        setNotice(
          outcome.result.code === "NOT_FOUND"
            ? "That photo isn't available any more."
            : outcome.result.code === "RATE_LIMITED"
              ? "Too many attempts — please wait a few minutes and try again."
              : "Could not load that photo. Please try again.",
        );
      } else if (outcome.outcome === "unavailable") {
        setNotice(
          outcome.reason ??
            "That photo can't be viewed right now. Please try again later.",
        );
      } else if (
        outcome.outcome === "popup-blocked" ||
        outcome.outcome === "opener-not-severed"
      ) {
        // "opener-not-severed": the opener could not be nulled, so the
        // helper closed the tab and never fetched — same notice as a
        // blocked popup; no new copy is needed.
        setNotice(
          "Your browser blocked the new tab. Please allow pop-ups for this site and try again.",
        );
      }
      // "opened": the tab is showing the photo; nothing to report.
    } catch {
      setNotice("Sign in to view your ID photos.");
    } finally {
      inFlightRef.current = false;
      setLoadingSide(null);
    }
  }

  return (
    <div className="mt-4 border border-line bg-surface p-6 r-md">
      <h2 className="type-lg font-semibold text-fg">Your ID photos</h2>
      <p className="mt-2 type-sm leading-relaxed text-muted">
        The photos you uploaded for this application. Each link opens the
        photo for a short time only.
      </p>
      {notice ? (
        <p role="status" className="mt-4 type-sm text-fg">
          {notice}
        </p>
      ) : null}
      <div className="mt-4 flex flex-col gap-3">
        {hasFront ? (
          <Button
            variant="secondary"
            className="w-full"
            disabled={loadingSide !== null}
            onClick={() => void onView("front")}
          >
            {loadingSide === "front" ? "Opening…" : "View front of ID card"}
          </Button>
        ) : null}
        {hasBack ? (
          <Button
            variant="secondary"
            className="w-full"
            disabled={loadingSide !== null}
            onClick={() => void onView("back")}
          >
            {loadingSide === "back" ? "Opening…" : "View back of ID card"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Document recovery panel (Stream A). Shown only when the backend says
 * the application can actually be fixed from here: photos missing
 * (`PENDING_DOCUMENTS`), a retryable verification failure
 * (`FAILED_RETRYABLE`), a verification that never started
 * (`PENDING_REVIEW` + `verificationNeverRan`), or a retry currently
 * running (`PROCESSING`). Approved / rejected / already-in-review
 * applications get no panel — rejected applicants use the resubmit flow
 * above, and in-review applications are with an admin.
 *
 * The upload re-uses the same account and application — it never creates
 * a second registration. A verification retry re-reads the stored photos
 * server-side; no photo bytes come from this form for a retry.
 */
function RecoverySection({
  recovery,
  statusToken,
  onRecovered,
}: {
  recovery: RecoveryStateResult;
  statusToken: string | null;
  onRecovered: () => void;
}) {
  const [idFront, setIdFront] = useState<File | null>(null);
  const [idBack, setIdBack] = useState<File | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  if (
    !recovery.canUploadDocuments &&
    !recovery.canRetryVerification &&
    recovery.state !== "PROCESSING"
  ) {
    return null;
  }

  const missingSides = [
    recovery.documents.front ? null : "front",
    recovery.documents.back ? null : "back",
  ].filter((side): side is string => side !== null);

  function messageForFailure(code: string, fallback: string): string {
    if (code === "RECOVERY_RATE_LIMITED") {
      return "Too many attempts — please wait a few minutes and try again.";
    }
    if (code === "STORAGE_NOT_CONFIGURED" || code === "STORAGE_UPLOAD_FAILED") {
      return "Your photos could not be saved right now. Your application is unchanged — please try uploading again.";
    }
    if (code === "VERIFICATION_UNAVAILABLE") {
      return "Verification is temporarily unavailable. Your photos are saved — try the verification again in a little while.";
    }
    if (code === "ID_CARD_SAME_IMAGE") {
      return "The front and back images look identical. Upload both sides of your ID card.";
    }
    if (code === "RECOVERY_NOT_ALLOWED") {
      return "This application can no longer be changed from here. It may have already been decided or resubmitted — refresh the page to see its current status.";
    }
    return fallback;
  }

  async function onUploadSubmit(event: React.FormEvent) {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (!idFront) next.idFront = "Upload the front of your student ID card.";
    if (!idBack) next.idBack = "Upload the back of your student ID card.";
    setErrors(next);
    if (Object.keys(next).length > 0 || !idFront || !idBack) return;
    setSubmitting(true);
    setNotice(null);
    try {
      const form = new FormData();
      form.append("idFront", idFront);
      form.append("idBack", idBack);
      if (statusToken) form.append("token", statusToken);
      const result = statusToken
        ? await recoverDocumentsByTokenFn({ data: form })
        : await recoverMyDocumentsFn({ data: form });
      if (!result.ok) {
        setErrors({ form: messageForFailure(result.code, "Upload failed. Please try again.") });
        return;
      }
      setIdFront(null);
      setIdBack(null);
      if (result.verification?.outcome === "unavailable") {
        setNotice(
          "Your photos are saved, but verification could not run just now. Use “Try verification again” below when you are ready.",
        );
      } else if (result.verification?.decision?.decision === "AUTO_VERIFY") {
        setNotice("Your ID has been verified — you can now sign in.");
      } else {
        setNotice("Your photos are saved and your application is back under review.");
      }
      onRecovered();
    } catch {
      setErrors({ form: "Could not reach the server. Check your connection and try again." });
    } finally {
      setSubmitting(false);
    }
  }

  async function onRetryVerification() {
    setRetrying(true);
    setNotice(null);
    setErrors({});
    try {
      const result = statusToken
        ? await retryVerificationByTokenFn({ data: { token: statusToken } })
        : await retryMyVerificationFn();
      if (!result.ok) {
        setErrors({ form: messageForFailure(result.code, "Verification retry failed. Please try again.") });
        return;
      }
      if (result.verification?.decision?.decision === "AUTO_VERIFY") {
        setNotice("Your ID has been verified — you can now sign in.");
      } else {
        setNotice("Verification ran again — your application is back under review.");
      }
      onRecovered();
    } catch {
      setErrors({ form: "Could not reach the server. Check your connection and try again." });
    } finally {
      setRetrying(false);
    }
  }

  return (
    <div className="mt-4 border border-line bg-surface p-6 r-md">
      {recovery.state === "PROCESSING" ? (
        <>
          <h2 className="type-lg font-semibold text-fg">Verification is running</h2>
          <p className="mt-2 type-sm leading-relaxed text-muted">
            We are checking your student ID card again. This page keeps checking
            automatically — there is nothing you need to do right now.
          </p>
        </>
      ) : recovery.state === "PENDING_DOCUMENTS" ? (
        <>
          <h2 className="type-lg font-semibold text-fg">Your ID photos didn&apos;t finish uploading</h2>
          <p className="mt-2 type-sm leading-relaxed text-muted">
            Your account was created, but{" "}
            {missingSides.length === 2
              ? "both photos of your ID card are still missing"
              : `the ${missingSides[0]} of your ID card is still missing`}
            . Upload them below to continue — you don&apos;t need to register again.
          </p>
        </>
      ) : recovery.state === "FAILED_RETRYABLE" ? (
        <>
          <h2 className="type-lg font-semibold text-fg">Verification couldn&apos;t be completed</h2>
          <p className="mt-2 type-sm leading-relaxed text-muted">
            The check on your ID card failed and can be tried again. Upload clear
            photos of both sides below, or — if your photos are already there —
            just try the verification again.
          </p>
        </>
      ) : (
        <>
          <h2 className="type-lg font-semibold text-fg">Verification couldn&apos;t start</h2>
          <p className="mt-2 type-sm leading-relaxed text-muted">
            Your photos are saved, but the check on them never ran. Try the
            verification again below.
          </p>
        </>
      )}

      {notice ? (
        <p role="status" className="mt-4 type-sm text-fg">
          {notice}
        </p>
      ) : null}

      {recovery.canUploadDocuments ? (
        <form onSubmit={onUploadSubmit} noValidate className="mt-4 flex flex-col gap-4">
          <FileUpload
            label="ID Card — Front"
            htmlFor="recovery-idFront"
            hint="A clear photo of the front of your student ID card (image, under 5 MB)."
            error={errors.idFront}
            file={idFront}
            onChange={(file, error) => {
              setIdFront(file);
              setErrors((current) => ({ ...current, idFront: error ?? "" }));
            }}
          />
          <FileUpload
            label="ID Card — Back"
            htmlFor="recovery-idBack"
            hint="A clear photo of the back of your student ID card (image, under 5 MB)."
            error={errors.idBack}
            file={idBack}
            onChange={(file, error) => {
              setIdBack(file);
              setErrors((current) => ({ ...current, idBack: error ?? "" }));
            }}
          />
          {errors.form ? (
            <p role="alert" className="type-sm text-danger">
              {errors.form}
            </p>
          ) : null}
          <Button type="submit" className="w-full" disabled={submitting}>
            {submitting ? "Uploading…" : "Upload ID photos and retry verification"}
          </Button>
        </form>
      ) : null}

      {recovery.canRetryVerification && !recovery.canUploadDocuments ? (
        <div className="mt-4 flex flex-col gap-3">
          {errors.form ? (
            <p role="alert" className="type-sm text-danger">
              {errors.form}
            </p>
          ) : null}
          <Button className="w-full" disabled={retrying} onClick={onRetryVerification}>
            {retrying ? "Retrying verification…" : "Try verification again"}
          </Button>
        </div>
      ) : null}

      {recovery.canRetryVerification && recovery.canUploadDocuments ? (
        <div className="mt-4 flex flex-col gap-3">
          <Button
            variant="secondary"
            className="w-full"
            disabled={retrying}
            onClick={onRetryVerification}
          >
            {retrying ? "Retrying verification…" : "Try verification again with the saved photos"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Email verification card (G1). Shown only while the status response
 * says the email is unverified. A 6-digit code was sent when the
 * applicant registered; entering it here marks the email verified.
 * Uses the ByToken wrappers when the visitor arrived with a status
 * token and the BySession wrappers when signed in — the same split as
 * the recovery section above. Until the email is verified, automated
 * activation is blocked server-side (the application waits for a human
 * admin instead), so verifying here is what lets a matching ID check
 * complete automatically.
 */
function EmailVerificationSection({
  statusToken,
  onVerified,
}: {
  statusToken: string | null;
  onVerified: () => void;
}) {
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Seconds left on the 60 s resend cooldown (server-enforced; this is
  // display only — a resend inside the window still gets a 429).
  const [cooldownLeft, setCooldownLeft] = useState(0);

  useEffect(() => {
    if (cooldownLeft <= 0) return;
    const timer = window.setInterval(
      () => setCooldownLeft((left) => Math.max(0, left - 1)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [cooldownLeft]);

  function messageForFailure(err: unknown, fallback: string): string {
    if (err instanceof ApiError) {
      if (err.code === "OTP_INVALID_OR_EXPIRED") {
        return "That code is incorrect or has expired. Check the latest code we sent and try again.";
      }
      if (err.code === "OTP_ATTEMPTS_EXCEEDED") {
        return "Too many incorrect attempts — request a new code below.";
      }
      if (err.code === "OTP_COOLDOWN" || err.code === "RATE_LIMITED") {
        return "A code was just sent — please wait a minute before requesting another.";
      }
      if (err.code === "EMAIL_NOT_CONFIGURED" || err.code === "EMAIL_SEND_FAILED") {
        return "The verification code could not be sent right now. Please try again in a little while.";
      }
      if (err.code === "VERIFICATION_NOT_FOUND") {
        return "This application could not be found. Refresh the page to check its current status.";
      }
      return err.message;
    }
    return fallback;
  }

  async function onVerify(event: React.FormEvent) {
    event.preventDefault();
    if (code.length !== 6 || submitting) return;
    setSubmitting(true);
    setNotice(null);
    setError(null);
    try {
      if (statusToken) {
        await verifySignupOtpByToken({ token: statusToken, code });
      } else {
        await verifySignupOtpBySession(code);
      }
      setNotice("Your email is verified.");
      setCode("");
      onVerified();
    } catch (err) {
      setError(messageForFailure(err, "Could not verify that code. Please try again."));
    } finally {
      setSubmitting(false);
    }
  }

  async function onResend() {
    if (resending || cooldownLeft > 0) return;
    setResending(true);
    setNotice(null);
    setError(null);
    try {
      const result = statusToken
        ? await resendSignupOtpByToken(statusToken)
        : await resendSignupOtpBySession();
      if (result.alreadyVerified) {
        setNotice("Your email is already verified.");
        onVerified();
      } else {
        setNotice("A new code was sent to your email. It expires in 10 minutes.");
        setCooldownLeft(60);
      }
    } catch (err) {
      setError(messageForFailure(err, "Could not send a new code. Please try again."));
    } finally {
      setResending(false);
    }
  }

  return (
    <div className="mt-4 border border-line bg-surface p-6 r-md">
      <h2 className="type-lg font-semibold text-fg">Email verification</h2>
      <p className="mt-2 type-sm leading-relaxed text-muted">
        We sent a 6-digit code to your email when you registered. Enter it
        below to verify your email — until then, your application waits for
        a manual review even if your ID card matches.
      </p>
      {notice ? (
        <p role="status" className="mt-4 type-sm text-fg">
          {notice}
        </p>
      ) : null}
      <form onSubmit={onVerify} noValidate className="mt-4 flex flex-col gap-4">
        <Field label="Verification code" htmlFor="signup-otp-code">
          <OtpInput
            id="signup-otp-code"
            value={code}
            onChange={(next) => setCode(next)}
            disabled={submitting}
          />
        </Field>
        {error ? (
          <p role="alert" className="type-sm text-danger">
            {error}
          </p>
        ) : null}
        <Button type="submit" className="w-full" disabled={code.length !== 6 || submitting}>
          {submitting ? "Verifying…" : "Verify email"}
        </Button>
      </form>
      <div className="mt-4 text-center">
        <button
          type="button"
          className="type-sm text-fg underline underline-offset-2 disabled:text-muted disabled:no-underline"
          disabled={resending || cooldownLeft > 0}
          onClick={() => void onResend()}
        >
          {resending
            ? "Sending…"
            : cooldownLeft > 0
              ? `Resend code in ${cooldownLeft}s`
              : "Resend code"}
        </button>
      </div>
    </div>
  );
}

/**
 * Admin two-factor authentication card (Q-006).
 *
 * Lives on the Admin Overview tab. States:
 * - unenrolled → "Set up authenticator app" → QR PNG (24 h expiry)
 *   + 6-digit confirmation → recovery codes shown ONCE (the admin
 *   must copy them somewhere safe — they are never shown again).
 * - enrolled → "Two-factor authentication is on" + Disable button
 *   (confirm inline; disabling revokes the recovery codes).
 * - locked (failed attempts) → the lockout time is shown; the admin
 *   can still sign in with a recovery code.
 *
 * The raw secret NEVER appears on this page: the QR PNG is the only
 * carrier, and the recovery codes are the only secret material ever
 * rendered. All errors are shown inline (no silent failure, no dead
 * button: every button reports its result).
 */
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Field, TextInput } from "@/components/ui/field";
import { formatDateClock12h, formatDateTime12h } from "@/lib/time-format";
import {
  beginTotpEnrollment,
  confirmTotpEnrollment,
  disableTotp,
  fetchTotpState,
} from "@/lib/auth/totp-client";

export function AdminTotpCard() {
  const [state, setState] = useState<string | null>(null);
  const [lockedUntil, setLockedUntil] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [qrExpiresAt, setQrExpiresAt] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState(false);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const s = await fetchTotpState();
      setState(s.state);
      setLockedUntil(s.lockedUntil);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load two-factor status.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function onBegin() {
    setBusy(true);
    setError(null);
    try {
      const res = await beginTotpEnrollment();
      setQr(res.qrPngBase64);
      setQrExpiresAt(res.expiresAt);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Could not start enrollment.";
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  }

  async function onConfirm() {
    if (!/^\d{6}$/.test(code.trim())) {
      setCodeError("Enter the 6-digit code from your authenticator app.");
      return;
    }
    setCodeError(null);
    setBusy(true);
    try {
      const res = await confirmTotpEnrollment(code.trim());
      setRecoveryCodes(res.recoveryCodes);
      setQr(null);
      setCode("");
      setState("enrolled");
      toast.success("Two-factor authentication is on.");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Could not confirm the code.";
      setCodeError(message);
    } finally {
      setBusy(false);
    }
  }

  async function onDisable() {
    setBusy(true);
    try {
      await disableTotp();
      setState("unenrolled");
      setConfirmDisable(false);
      setRecoveryCodes(null);
      toast.success("Two-factor authentication is off. Sign-in is password-only again.");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Could not disable two-factor authentication.";
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-lg border border-line bg-surface p-5" aria-label="Two-factor authentication">
      <h3 className="type-lg font-semibold text-fg">Two-factor authentication</h3>
      <p className="mt-1 type-sm text-muted">
        Your admin sign-in is protected by an authenticator app. The code is required on
        every new sign-in; a recovery code works once if the authenticator is lost.
      </p>

      {loading ? (
        <p className="mt-4 type-sm text-muted">Loading two-factor status…</p>
      ) : error ? (
        <div className="mt-4">
          <p role="alert" className="type-sm text-danger">{error}</p>
          <Button type="button" className="mt-3" disabled={busy} onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : state === "enrolled" ? (
        <div className="mt-4 space-y-3">
          <p className="type-sm text-fg">
            <span className="font-medium">On.</span> Your authenticator code is required at sign-in.
          </p>
          {lockedUntil ? (
            <p className="type-sm text-danger">
              Locked until {formatDateTime12h(lockedUntil)} after too many incorrect codes.
              A recovery code still signs in.
            </p>
          ) : null}
          {confirmDisable ? (
            <div className="space-y-3">
              <p className="type-sm text-danger">
                Disabling removes the authenticator and revokes all recovery codes. Sign-in
                becomes password-only until you enroll again.
              </p>
              <div className="flex gap-2">
                <Button type="button" disabled={busy} onClick={() => void onDisable()}>
                  {busy ? "Disabling…" : "Yes, disable it"}
                </Button>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => setConfirmDisable(false)}>
                  Keep it on
                </Button>
              </div>
            </div>
          ) : (
            <Button type="button" variant="secondary" onClick={() => setConfirmDisable(true)}>
              Disable two-factor authentication
            </Button>
          )}
        </div>
      ) : recoveryCodes ? (
        <div className="mt-4 space-y-3">
          <p className="type-sm font-medium text-fg">
            Two-factor authentication is on. Save these recovery codes now — they are shown
            only once.
          </p>
          <ul className="grid grid-cols-1 gap-1 font-mono type-sm sm:grid-cols-2">
            {recoveryCodes.map((c) => (
              <li key={c} className="rounded border border-line bg-sunken px-2 py-1">{c}</li>
            ))}
          </ul>
          <Button type="button" onClick={() => setRecoveryCodes(null)}>
            I have saved the recovery codes
          </Button>
        </div>
      ) : qr ? (
        <div className="mt-4 space-y-3">
          <p className="type-sm text-muted">
            Scan this code with your authenticator app, then enter the 6-digit code it shows.
            {qrExpiresAt ? ` This code expires ${formatDateClock12h(new Date(qrExpiresAt))}.` : ""}
          </p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={`data:image/png;base64,${qr}`}
            alt="QR code to enroll your authenticator app"
            className="size-48 rounded border border-line bg-white p-2"
          />
          <Field label="Authenticator code" htmlFor="totp-confirm-code" error={codeError ?? undefined}>
            <TextInput
              id="totp-confirm-code"
              name="totp-confirm-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123456"
              maxLength={6}
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
              aria-invalid={Boolean(codeError)}
            />
          </Field>
          <div className="flex gap-2">
            <Button type="button" disabled={busy} onClick={() => void onConfirm()}>
              {busy ? "Confirming…" : "Confirm and turn on"}
            </Button>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => { setQr(null); setCode(""); }}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-4">
          <p className="type-sm text-fg">
            <span className="font-medium">Off.</span> Your admin sign-in is password-only.
            Set up an authenticator app to protect it.
          </p>
          <Button type="button" className="mt-3" disabled={busy} onClick={() => void onBegin()}>
            {busy ? "Starting…" : "Set up authenticator app"}
          </Button>
        </div>
      )}
    </section>
  );
}

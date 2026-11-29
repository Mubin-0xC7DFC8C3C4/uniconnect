import { useRef, useState } from "react";
import { TextInput } from "@/components/ui/field";

export const OTP_LENGTH = 6;

/**
 * 6-digit OTP input built from TextInput boxes. Numeric keyboard on mobile,
 * auto-advance on entry, backspace moves back, pasting a full code fills all
 * boxes. Reports the joined code on every change.
 */
export function OtpInput({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (code: string) => void;
  disabled?: boolean;
}) {
  const [focusedIndex, setFocusedIndex] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const digits = Array.from({ length: OTP_LENGTH }, (_, i) => value[i] ?? "");

  function setCode(next: string) {
    onChange(next.replace(/\D/g, "").slice(0, OTP_LENGTH));
  }

  function focusIndex(index: number) {
    const clamped = Math.max(0, Math.min(OTP_LENGTH - 1, index));
    setFocusedIndex(clamped);
    // TextInput does not forward refs, so focus via the container's inputs.
    containerRef.current
      ?.querySelectorAll("input")
      [clamped]?.focus();
  }

  function handleChange(index: number, raw: string) {
    const digit = raw.replace(/\D/g, "").slice(-1);
    if (!digit) {
      // Clearing a box: drop that digit and stay put.
      const next = digits.slice();
      next[index] = "";
      setCode(next.join(""));
      return;
    }
    const next = digits.slice();
    next[index] = digit;
    setCode(next.join(""));
    if (index < OTP_LENGTH - 1) focusIndex(index + 1);
  }

  function handleKeyDown(index: number, event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Backspace" && !digits[index] && index > 0) {
      event.preventDefault();
      const next = digits.slice();
      next[index - 1] = "";
      setCode(next.join(""));
      focusIndex(index - 1);
    } else if (event.key === "ArrowLeft" && index > 0) {
      event.preventDefault();
      focusIndex(index - 1);
    } else if (event.key === "ArrowRight" && index < OTP_LENGTH - 1) {
      event.preventDefault();
      focusIndex(index + 1);
    }
  }

  function handlePaste(event: React.ClipboardEvent<HTMLInputElement>) {
    event.preventDefault();
    const pasted = event.clipboardData.getData("text").replace(/\D/g, "");
    if (!pasted) return;
    setCode(pasted);
    focusIndex(Math.min(pasted.length, OTP_LENGTH - 1));
  }

  return (
    <div
      ref={containerRef}
      className="flex gap-2"
      role="group"
      aria-label="6-digit verification code"
      onPaste={handlePaste}
    >
      {digits.map((digit, index) => (
        <TextInput
          key={index}
          id={index === 0 ? id : `${id}-${index + 1}`}
          inputMode="numeric"
          autoComplete={index === 0 ? "one-time-code" : "off"}
          aria-label={`Digit ${index + 1} of ${OTP_LENGTH}`}
          maxLength={1}
          value={digit}
          disabled={disabled}
          onChange={(event) => handleChange(index, event.target.value)}
          onKeyDown={(event) => handleKeyDown(index, event)}
          onFocus={() => setFocusedIndex(index)}
          className={`w-11 px-0 text-center text-lg font-semibold ${
            focusedIndex === index ? "border-fg" : ""
          }`}
        />
      ))}
    </div>
  );
}

import { UploadCloud, X } from "lucide-react";
import { useRef } from "react";
import { Field } from "@/components/ui/field";
import { formatFileSize, validateImageFile } from "@/lib/file-validation";

/**
 * Small file-upload field reusing the Field styles. Hidden-input pattern
 * copied from `src/pages/profile-page.tsx`: a button opens the file picker,
 * the chosen file is validated client-side (type + size) and shown with a
 * remove control. The parent owns the File state.
 */
export function FileUpload({
  label,
  htmlFor,
  hint,
  error,
  file,
  accept = "image/*",
  onChange,
}: {
  label: string;
  htmlFor: string;
  hint?: string;
  error?: string;
  file: File | null;
  accept?: string;
  onChange: (file: File | null, error: string | null) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  function handlePicked(picked: File | undefined) {
    if (!picked) return;
    const validationError = validateImageFile(picked);
    if (validationError) {
      // Reset the input so the same file can be picked again after fixing it.
      if (inputRef.current) inputRef.current.value = "";
      onChange(null, validationError);
      return;
    }
    onChange(picked, null);
  }

  return (
    <Field label={label} htmlFor={htmlFor} hint={hint} error={error}>
      <input
        ref={inputRef}
        id={htmlFor}
        type="file"
        accept={accept}
        className="sr-only"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => handlePicked(event.target.files?.[0])}
      />
      {file ? (
        <div className="flex min-h-11 items-center justify-between gap-3 border border-line bg-surface px-3 py-2 r-md">
          <div className="min-w-0">
            <p className="truncate type-sm font-medium text-fg">{file.name}</p>
            <p className="type-xs text-muted">{formatFileSize(file.size)}</p>
          </div>
          <button
            type="button"
            onClick={() => {
              if (inputRef.current) inputRef.current.value = "";
              onChange(null, null);
            }}
            className="inline-flex shrink-0 items-center gap-1 type-xs font-medium text-muted transition-ui hover:text-fg"
            aria-label={`Remove ${file.name}`}
          >
            <X size={14} />
            <span>Remove</span>
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="flex min-h-11 w-full items-center justify-center gap-2 border border-dashed border-line bg-surface px-3 py-3 type-sm text-muted transition-ui hover:bg-sunken hover:text-fg r-md"
        >
          <UploadCloud size={16} />
          <span>Choose an image</span>
        </button>
      )}
    </Field>
  );
}

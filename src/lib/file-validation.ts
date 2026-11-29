/**
 * Client-side image validation shared by the registration ID upload and the
 * reusable file-upload field. Pure — unit-tested in
 * `registration-helpers.test.ts`.
 */

export const ID_IMAGE_MAX_BYTES = 5 * 1024 * 1024; // 5 MB
export const ID_IMAGE_MAX_BYTES_LABEL = "5 MB";

export type ImageLike = { type: string; size: number };

/** Error message when the file is not a usable image, or null when it is. */
export function validateImageFile(file: ImageLike): string | null {
  if (!file.type.startsWith("image/")) {
    return "Choose an image file (JPG, PNG, or similar).";
  }
  if (file.size > ID_IMAGE_MAX_BYTES) {
    return `Use an image under ${ID_IMAGE_MAX_BYTES_LABEL}.`;
  }
  if (file.size === 0) {
    return "That file looks empty. Choose a different image.";
  }
  return null;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

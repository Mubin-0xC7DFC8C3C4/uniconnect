/** Thin typed client for the PDF download endpoints (D10). */
import {
  downloadMyFacultyRoutinePdf as downloadMyFacultyRoutinePdfFn,
  downloadMyResultPdf as downloadMyResultPdfFn,
  downloadMyRoutinePdf as downloadMyRoutinePdfFn,
  type PdfDownload,
} from "@/lib/downloads/downloads.functions";

export type { PdfDownload };

/** Save a server-generated PDF in the browser. */
export function savePdfDownload(file: PdfDownload): void {
  const binary = atob(file.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: file.contentType }));
  const a = document.createElement("a");
  a.href = url;
  a.download = file.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export async function downloadMyRoutinePdf(): Promise<void> {
  savePdfDownload(await downloadMyRoutinePdfFn());
}

export async function downloadMyResultPdf(): Promise<void> {
  savePdfDownload(await downloadMyResultPdfFn());
}

export async function downloadMyFacultyRoutinePdf(): Promise<void> {
  savePdfDownload(await downloadMyFacultyRoutinePdfFn());
}

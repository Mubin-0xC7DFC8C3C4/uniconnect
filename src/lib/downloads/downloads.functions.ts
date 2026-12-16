/**
 * Client-safe `createServerFn` wrappers for PDF downloads (D10).
 *
 * No validator and no parameters: the requester's identity comes
 * only from the session via `authMiddleware`, so a client cannot
 * ask for another student's routine or result. Handlers dynamically
 * import the server-only implementations. Every call re-reads the
 * current published data — nothing is cached (D12).
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type { PdfDownload } from "./downloads.server";

export type { PdfDownload };

export const downloadMyRoutinePdf = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<PdfDownload> => {
    const { downloadMyRoutinePdfImpl } = await import("./downloads.server");
    return downloadMyRoutinePdfImpl(context.userId);
  });

export const downloadMyResultPdf = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<PdfDownload> => {
    const { downloadMyResultPdfImpl } = await import("./downloads.server");
    return downloadMyResultPdfImpl(context.userId);
  });

export const downloadMyFacultyRoutinePdf = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<PdfDownload> => {
    const { downloadMyFacultyRoutinePdfImpl } = await import("./downloads.server");
    return downloadMyFacultyRoutinePdfImpl(context.userId);
  });

/**
 * Client-safe `createServerFn` wrappers for restricted identity
 * references (Q-007 — see `./identity-references.server`).
 *
 * Same pattern as `./review-record.functions.ts`: this file is the
 * ONLY module client code may import for identity references — it
 * contains no server-only imports. Each handler dynamically imports
 * its implementation inside the handler. The signed-in admin is
 * taken from `authMiddleware` (`context.userId`); there is no
 * user-id parameter to forge. Resolve requires a purpose (audited
 * per reveal); there is deliberately NO list/bulk endpoint.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";

export const resolveIdentityReference = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    const reference = typeof d.reference === "string" ? d.reference.trim() : "";
    const purpose = typeof d.purpose === "string" ? d.purpose.trim() : "";
    if (!reference) throw new Error("INVALID_INPUT: an identity reference is required.");
    if (!purpose) throw new Error("INVALID_INPUT: a purpose is required to resolve an identity reference.");
    return { reference, purpose };
  })
  .handler(async ({ data, context }) => {
    const { resolveIdentityReference: resolve } = await import("./identity-references.server");
    const { getSql } = await import("../db.ts");
    const sql = await getSql();
    const db = { query: async (text: string, params: unknown[] = []) => sql.query(text, params) };
    return resolve(context.userId, data.reference, data.purpose, { db });
  });

export const revokeIdentityReference = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    const reference = typeof d.reference === "string" ? d.reference.trim() : "";
    const reason = typeof d.reason === "string" ? d.reason.trim() : "";
    if (!reference) throw new Error("INVALID_INPUT: an identity reference is required.");
    if (!reason) throw new Error("INVALID_INPUT: a reason is required to revoke an identity reference.");
    return { reference, reason };
  })
  .handler(async ({ data, context }) => {
    const { revokeIdentityReference: revoke } = await import("./identity-references.server");
    const { getSql } = await import("../db.ts");
    const sql = await getSql();
    const db = { query: async (text: string, params: unknown[] = []) => sql.query(text, params) };
    return revoke(context.userId, data.reference, data.reason, { db });
  });

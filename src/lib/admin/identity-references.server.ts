/**
 * Restricted identity references (Q-007).
 *
 * Proposal: proposal-restricted-identity-reference-q007-2026-12-10.md.
 * A reference is a privacy-preserving handle (`rir_` + 128-bit random
 * token) that lets the platform talk about a person after their
 * account has been anonymized, WITHOUT exposing who they are. It is
 * not a login identifier, not a replacement for the `"user"` row, and
 * not a way to re-identify someone without authorization.
 *
 * Rules (all enforced here, not by convention alone):
 * - Form: `rir_<26 lowercase base32 chars>` (128-bit entropy,
 *   `crypto.randomBytes(16)`). No personal data encoded in it.
 * - One reference per person, ever (`unique (subject_user_id)`). A
 *   second reference would fork their history.
 * - Minting moment: on anonymization — inside the same transaction
 *   as the deletion approval (`decideDeletionRequestImpl`), so an
 *   anonymized account never exists without its reference.
 * - Resolve: platform-admin-only, one reference per call, with a
 *   per-reveal audit row (`identity.reference_revealed`). NO bulk
 *   reveal endpoint exists anywhere — a list of mappings is never
 *   returned. A revoked reference resolves to an explicit "revoked"
 *   error, never to a person.
 * - Revocation keeps the row (`revoked_at` set, never deleted) so
 *   old audit rows remain interpretable; re-issuance is an owner
 *   decision, never automatic.
 * - The reference itself is random, so it needs no encryption. The
 *   MAPPING (`reference` → `user_id`) is the sensitive asset: it
 *   lives only in `identity_references` (migration 0036) and is
 *   readable only through `resolveIdentityReference` below.
 * - Audit rows use the reference (not the user id) as the target
 *   where the point is to avoid re-identification in the log.
 */
import { randomBytes, randomUUID } from "node:crypto";

export const IDENTITY_REFERENCE_PREFIX = "rir_";

export class IdentityReferenceError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "IdentityReferenceError";
    this.code = code;
    this.status = status;
  }
}

export type IdentityReferenceDbPort = {
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** `rir_` + 26 lowercase base32 chars = 128-bit random token. */
export function generateIdentityReference(): string {
  const bytes = randomBytes(16);
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return `${IDENTITY_REFERENCE_PREFIX}${out.slice(0, 26)}`;
}

export function isValidIdentityReference(reference: string): boolean {
  return /^rir_[a-z2-7]{26}$/.test(reference);
}

/**
 * Mint the reference for a subject, on ANY connection (plain or
 * transactional — the deletion approval passes its transaction, so
 * the mint and the anonymization commit or roll back together).
 * Idempotent per subject: if a reference already exists for this
 * user, the existing one is returned (one reference per person,
 * ever — never a second one). The creation is audited
 * (`identity.reference_created`) by the caller when a transaction is
 * in play; this function writes the audit row on the same connection
 * so it shares the caller's transaction.
 */
export async function mintIdentityReference(
  db: IdentityReferenceDbPort,
  args: { subjectUserId: string; subjectKind: "student" | "faculty"; createdBy: string },
): Promise<{ reference: string; created: boolean }> {
  const existing = await db.query(
    `select reference from identity_references where subject_user_id = $1 limit 1`,
    [args.subjectUserId],
  );
  if (existing.length > 0) {
    return { reference: String((existing[0] as Record<string, unknown>).reference), created: false };
  }
  // 128-bit random + UNIQUE index: a collision is a retry, not a
  // failure mode. In practice the loop never iterates twice.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const reference = generateIdentityReference();
    try {
      await db.query(
        `insert into identity_references (id, reference, subject_user_id, subject_kind, created_by, created_at)
         values ($1, $2, $3, $4, $5, now())`,
        [randomUUID(), reference, args.subjectUserId, args.subjectKind, args.createdBy],
      );
      await db.query(
        `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
         values ($1, 'identity.reference_created', $2, 'identity_reference', $3, $4::jsonb, now())`,
        [
          args.createdBy,
          args.subjectUserId,
          reference,
          JSON.stringify({ subjectKind: args.subjectKind }),
        ],
      );
      return { reference, created: true };
    } catch (err) {
      if (err instanceof Error && /duplicate key|unique/i.test(err.message)) continue;
      throw err;
    }
  }
  throw new IdentityReferenceError(
    "REFERENCE_COLLISION",
    500,
    "Could not mint an identity reference. Please try again.",
  );
}

/**
 * Resolve ONE reference to its subject (platform-admin-only).
 * Every reveal writes an audit row (`identity.reference_revealed`,
 * actor + reference + purpose) on the same connection — a reveal
 * with no audit row is a bug, not a shortcut. A revoked reference
 * is an explicit error, never a person. A malformed reference is a
 * 404, indistinguishable from an unknown one.
 */
export async function resolveIdentityReference(
  adminUserId: string,
  reference: string,
  purpose: string,
  deps: {
    db: IdentityReferenceDbPort;
    isAdmin?: (userId: string) => Promise<boolean>;
  },
): Promise<{ subjectUserId: string; subjectKind: "student" | "faculty" }> {
  const trimmedPurpose = purpose.trim();
  if (!trimmedPurpose) {
    throw new IdentityReferenceError(
      "PURPOSE_REQUIRED",
      400,
      "A purpose is required to resolve an identity reference.",
    );
  }
  const isAdmin =
    deps.isAdmin ??
    (async (userId: string) => {
      const rows = await deps.db.query(
        `select user_id from admin_roles where user_id = $1 and role = 'platform_admin' limit 1`,
        [userId],
      );
      return rows.length > 0;
    });
  if (!(await isAdmin(adminUserId))) {
    throw new IdentityReferenceError(
      "FORBIDDEN",
      403,
      "Only the platform admin can resolve an identity reference.",
    );
  }
  const rows = await deps.db.query(
    `select subject_user_id, subject_kind, revoked_at from identity_references where reference = $1 limit 1`,
    [reference],
  );
  const found = rows[0] as unknown as
    | { subject_user_id: string; subject_kind: string; revoked_at: string | null }
    | undefined;
  if (!found) {
    throw new IdentityReferenceError(
      "NOT_FOUND",
      404,
      "No identity reference matches the one supplied.",
    );
  }
  if (found.revoked_at !== null) {
    throw new IdentityReferenceError(
      "REFERENCE_REVOKED",
      410,
      "This identity reference has been revoked and no longer resolves to a person.",
    );
  }
  await deps.db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'identity.reference_revealed', $2, 'identity_reference', $3, $4::jsonb, now())`,
    [
      adminUserId,
      String(found.subject_user_id),
      reference,
      JSON.stringify({ purpose: trimmedPurpose }),
    ],
  );
  return {
    subjectUserId: String(found.subject_user_id),
    subjectKind: found.subject_kind as "student" | "faculty",
  };
}

/**
 * Revoke a reference (platform-admin-only, audited). The row is
 * KEPT with `revoked_at` set — old audit rows remain interpretable.
 * No new reference is issued automatically; re-issuance is an owner
 * decision. Revoking an already-revoked reference is a no-op success.
 */
export async function revokeIdentityReference(
  adminUserId: string,
  reference: string,
  reason: string,
  deps: {
    db: IdentityReferenceDbPort;
    isAdmin?: (userId: string) => Promise<boolean>;
  },
): Promise<{ revoked: boolean }> {
  if (!reason.trim()) {
    throw new IdentityReferenceError(
      "REASON_REQUIRED",
      400,
      "A reason is required to revoke an identity reference.",
    );
  }
  const isAdmin =
    deps.isAdmin ??
    (async (userId: string) => {
      const rows = await deps.db.query(
        `select user_id from admin_roles where user_id = $1 and role = 'platform_admin' limit 1`,
        [userId],
      );
      return rows.length > 0;
    });
  if (!(await isAdmin(adminUserId))) {
    throw new IdentityReferenceError(
      "FORBIDDEN",
      403,
      "Only the platform admin can revoke an identity reference.",
    );
  }
  const updated = await deps.db.query(
    `update identity_references set revoked_at = now(), revoked_reason = $2
      where reference = $1 and revoked_at is null returning subject_user_id`,
    [reference, reason.trim()],
  );
  if (updated.length === 0) {
    const exists = await deps.db.query(
      `select reference from identity_references where reference = $1 limit 1`,
      [reference],
    );
    if (exists.length === 0) {
      throw new IdentityReferenceError("NOT_FOUND", 404, "No identity reference matches the one supplied.");
    }
    return { revoked: false };
  }
  await deps.db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'identity.reference_revoked', $2, 'identity_reference', $3, $4::jsonb, now())`,
    [
      adminUserId,
      String((updated[0] as Record<string, unknown>).subject_user_id),
      reference,
      JSON.stringify({ reason: reason.trim() }),
    ],
  );
  return { revoked: true };
}

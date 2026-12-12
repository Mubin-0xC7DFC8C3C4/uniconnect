/**
 * Pairing-as-rows (CB-2 / migration 0031).
 *
 * Proposal: proposal-cb2-pairing-as-rows-0031-2026-12-10.md.
 *
 * Before 0031 the odd/even pairing report lived only inside
 * `extraction_summary` JSON — invisible to SQL, invisible to the
 * publish gate, and lost the moment the summary was overwritten.
 * Now each pair is a row (`result_page_pairs`), each record links
 * to its pair (`result_records.page_pair_id`, set at extraction
 * from the record's `source_page`), and the publish gate reads the
 * rows.
 *
 * Publish gate (checked in `publishResultsImpl`, in-transaction;
 * pending records no longer block, but this gate still does):
 * - a pair with duplicate (roll, course) keys → BLOCKED;
 * - a pair with unknown course codes → BLOCKED;
 * - a roll appearing in TWO different pairs → BLOCKED (a student
 *   split across pairs is a structural error, never a merge);
 * - a truncated pair (odd page with no even partner) → BLOCKED
 *   unless that pair has an override;
 * - a MISALIGNED pair (roll sets differ across the two pages) →
 *   BLOCKED unless that pair has a per-pair audited override
 *   (`result_pair_overrides`, reason required, admin-only).
 * Pre-0031 uploads have NO pair rows: they publish under the old
 * gate only (no automatic backfill — the pair structure of an old
 * extraction cannot be reconstructed reliably from records alone).
 *
 * Lifecycle: pair rows are written at extraction (after
 * `pairResultPages` is computed) and RECOMPUTED whenever a record
 * changes: correction recomputes the affected pair in the same
 * step as the correction, voiding recomputes its pair too.
 * Recompute is roll-based, from the LIVE non-voided records only —
 * a voided record stops counting against its pair.
 *
 * Rollback: there is no behaviour flag — the gate only applies
 * when pair rows exist, so an upload extracted before 0031 is
 * unaffected by construction.
 */
import type { PairingReport } from "./pairing.ts";

export type PairDbPort = {
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

export class PairError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "PairError";
    this.code = code;
    this.status = status;
  }
}

export interface ResultPairRow {
  id: string;
  oddPage: number;
  evenPage: number | null;
  aligned: boolean;
  oddOnlyRolls: string[];
  evenOnlyRolls: string[];
  duplicateKeys: string[];
  unknownCourses: string[];
  expectedCourses: string[];
  missingCells: number;
  overridden: boolean;
  overrideReason: string | null;
}

/** A publish-blocking pair problem, named for the refusal message. */
export interface PairBlocker {
  pairId: string;
  oddPage: number;
  evenPage: number | null;
  reason: string;
}

function parseJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Persist the pairing report as rows, and link each stored record
 * to its pair (records were stored with `source_page` at extraction;
 * the link is a join on `source_page` in {oddPage, evenPage}).
 * Called once per extraction, after `pairResultPages`. Idempotent
 * per upload: a fresh extraction run deletes the upload's records
 * first (see `runResultExtraction`), so stale pair rows are
 * deleted here before the new ones are written.
 */
export async function persistPairRows(
  db: PairDbPort,
  uploadId: string,
  pairing: PairingReport,
  expectedCourses: string[] | null,
): Promise<{ pairs: number }> {
  await db.query(`delete from result_page_pairs where upload_id = $1`, [uploadId]);
  for (const pair of pairing.pairs) {
    const inserted = await db.query(
      `insert into result_page_pairs
         (upload_id, odd_page, even_page, aligned, odd_only_rolls, even_only_rolls,
          duplicate_keys, unknown_courses, expected_courses, missing_cells)
       values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10)
       returning id`,
      [
        uploadId,
        pair.oddPage,
        pair.evenPage,
        pair.aligned,
        JSON.stringify(pair.oddOnly),
        JSON.stringify(pair.evenOnly),
        JSON.stringify(pair.duplicateKeys),
        JSON.stringify(pair.unknownCourses),
        JSON.stringify(expectedCourses ?? []),
        pair.missingCourseCells,
      ],
    );
    const pairId = String((inserted[0] as Record<string, unknown>).id);
    const pages = pair.evenPage === null ? [pair.oddPage] : [pair.oddPage, pair.evenPage];
    await db.query(
      `update result_records set page_pair_id = $2
        where result_upload_id = $1 and source_page = any($3)`,
      [uploadId, pairId, pages],
    );
  }
  return { pairs: pairing.pairs.length };
}

/**
 * Recompute ONE pair's roll-based fields from the live non-voided
 * records linked to it. Called after a correction or a voiding
 * touches a record of this pair. `aligned` and the roll lists are
 * derived from `source_page` (odd vs even side) — the same split
 * `pairResultPages` uses. Unknown courses are recomputed against
 * the pair's stored `expected_courses` (empty = structural checks
 * only, same as extraction). `missing_cells` is recomputed from
 * the expected list: for each distinct roll in the pair, the
 * expected courses with no live record.
 */
export async function recomputePairForUpload(
  db: PairDbPort,
  pairId: string,
): Promise<void> {
  const pairRows = await db.query(
    `select odd_page, even_page, expected_courses from result_page_pairs where id = $1 limit 1`,
    [pairId],
  );
  const pair = pairRows[0];
  if (!pair) return;
  const oddPage = Number(pair.odd_page);
  const evenPage = pair.even_page === null ? null : Number(pair.even_page);
  const expected = parseJsonArray(pair.expected_courses);
  const recs = await db.query(
    `select student_id_raw, course_code_raw, source_page
       from result_records where page_pair_id = $1 and not is_voided`,
    [pairId],
  );
  const oddRolls = new Set<string>();
  const evenRolls = new Set<string>();
  const seen = new Map<string, number>();
  const duplicates: string[] = [];
  const presentByRoll = new Map<string, Set<string>>();
  const unknown = new Set<string>();
  for (const r of recs) {
    const roll = String(r.student_id_raw);
    const code = String(r.course_code_raw ?? "");
    const page = Number(r.source_page);
    if (page === oddPage) oddRolls.add(roll);
    else if (evenPage !== null && page === evenPage) evenRolls.add(roll);
    const key = `${roll} :: ${code}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    const courses = presentByRoll.get(roll) ?? new Set<string>();
    courses.add(code);
    presentByRoll.set(roll, courses);
    if (expected.length > 0 && code && !expected.includes(code)) unknown.add(code);
  }
  for (const [key, n] of seen) {
    if (n > 1) duplicates.push(`${key} (×${n})`);
  }
  const oddOnly = [...oddRolls].filter((r) => !evenRolls.has(r)).sort();
  const evenOnly = [...evenRolls].filter((r) => !oddRolls.has(r)).sort();
  const aligned = evenPage !== null && oddOnly.length === 0 && evenOnly.length === 0;
  let missingCells = 0;
  if (expected.length > 0) {
    for (const courses of presentByRoll.values()) {
      for (const c of expected) if (!courses.has(c)) missingCells += 1;
    }
  }
  await db.query(
    `update result_page_pairs
        set aligned = $2, odd_only_rolls = $3::jsonb, even_only_rolls = $4::jsonb,
            duplicate_keys = $5::jsonb, unknown_courses = $6::jsonb, missing_cells = $7
      where id = $1`,
    [
      pairId,
      aligned,
      JSON.stringify(oddOnly),
      JSON.stringify(evenOnly),
      JSON.stringify(duplicates.sort()),
      JSON.stringify([...unknown].sort()),
      missingCells,
    ],
  );
}

/** List an upload's pairs with their override state (admin-only). */
export async function listResultPairsImpl(
  adminUserId: string,
  uploadId: string,
  deps: {
    db: PairDbPort;
    requireAdmin?: (db: PairDbPort, userId: string) => Promise<void>;
  },
): Promise<{ pairs: ResultPairRow[] }> {
  const requireAdmin =
    deps.requireAdmin ??
    (async (db: PairDbPort, userId: string) => {
      const rows = await db.query(
        `select user_id from admin_roles where user_id = $1 and role = 'platform_admin' limit 1`,
        [userId],
      );
      if (rows.length === 0) throw new PairError("FORBIDDEN", 403, "Only the platform admin can view result pairs.");
    });
  await requireAdmin(deps.db, adminUserId);
  const rows = await deps.db.query(
    `select p.id, p.odd_page, p.even_page, p.aligned, p.odd_only_rolls, p.even_only_rolls,
            p.duplicate_keys, p.unknown_courses, p.expected_courses, p.missing_cells,
            o.reason as override_reason
       from result_page_pairs p
       left join result_pair_overrides o on o.pair_id = p.id
      where p.upload_id = $1 order by p.odd_page`,
    [uploadId],
  );
  return {
    pairs: rows.map((r) => ({
      id: String(r.id),
      oddPage: Number(r.odd_page),
      evenPage: r.even_page === null ? null : Number(r.even_page),
      aligned: r.aligned === true,
      oddOnlyRolls: parseJsonArray(r.odd_only_rolls),
      evenOnlyRolls: parseJsonArray(r.even_only_rolls),
      duplicateKeys: parseJsonArray(r.duplicate_keys),
      unknownCourses: parseJsonArray(r.unknown_courses),
      expectedCourses: parseJsonArray(r.expected_courses),
      missingCells: Number(r.missing_cells ?? 0),
      overridden: r.override_reason !== null && r.override_reason !== undefined,
      overrideReason: (r.override_reason as string | null) ?? null,
    })),
  };
}

/**
 * Per-pair audited override (admin-only, reason required, 1–1000
 * chars). Overrides a MISALIGNED or TRUNCATED pair only — a pair
 * with duplicate keys or unknown courses can NEVER be overridden
 * (those are data errors, not judgement calls). One override per
 * pair (unique index); a second override for the same pair replaces
 * the reason. The override is recorded in `audit_logs`
 * (`results.pair_overridden`) on the same connection.
 */
export async function createPairOverrideImpl(
  adminUserId: string,
  input: { pairId: string; reason: string },
  deps: {
    db: PairDbPort;
    requireAdmin?: (db: PairDbPort, userId: string) => Promise<void>;
  },
): Promise<{ pairId: string; overridden: true }> {
  const requireAdmin =
    deps.requireAdmin ??
    (async (db: PairDbPort, userId: string) => {
      const rows = await db.query(
        `select user_id from admin_roles where user_id = $1 and role = 'platform_admin' limit 1`,
        [userId],
      );
      if (rows.length === 0) throw new PairError("FORBIDDEN", 403, "Only the platform admin can override a result pair.");
    });
  await requireAdmin(deps.db, adminUserId);
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > 1000) {
    throw new PairError("INVALID_INPUT", 400, "An override reason of 1–1000 characters is required.");
  }
  const pairs = await deps.db.query(
    `select id, upload_id, aligned, even_page, duplicate_keys, unknown_courses
       from result_page_pairs where id = $1 limit 1`,
    [input.pairId],
  );
  const pair = pairs[0];
  if (!pair) throw new PairError("NOT_FOUND", 404, "Result pair not found.");
  if (parseJsonArray(pair.duplicate_keys).length > 0) {
    throw new PairError(
      "OVERRIDE_REFUSED",
      409,
      "A pair with duplicate (roll, course) keys cannot be overridden — correct the duplicates first.",
    );
  }
  if (parseJsonArray(pair.unknown_courses).length > 0) {
    throw new PairError(
      "OVERRIDE_REFUSED",
      409,
      "A pair with unknown course codes cannot be overridden — correct the course codes first.",
    );
  }
  const misaligned = pair.aligned !== true;
  const truncated = pair.even_page === null;
  if (!misaligned && !truncated) {
    throw new PairError(
      "OVERRIDE_REFUSED",
      409,
      "This pair is aligned and complete — there is nothing to override.",
    );
  }
  await deps.db.query(
    `insert into result_pair_overrides (pair_id, admin_user_id, reason, created_at)
     values ($1, $2, $3, now())
     on conflict (pair_id) do update set admin_user_id = excluded.admin_user_id, reason = excluded.reason, created_at = now()`,
    [input.pairId, adminUserId, reason],
  );
  await deps.db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'results.pair_overridden', null, 'result_page_pair', $2, $3::jsonb, now())`,
    [
      adminUserId,
      input.pairId,
      JSON.stringify({ uploadId: String(pair.upload_id), reason, misaligned, truncated }),
    ],
  );
  return { pairId: input.pairId, overridden: true as const };
}

/**
 * The publish gate over pair rows. Returns the list of blocking
 * problems (empty = the pair gate passes). Pre-0031 uploads have
 * no pair rows and pass trivially — they publish under the old
 * gate only. Runs on the publish transaction (`txDb`) so the gate
 * and the writes see one snapshot.
 */
export async function checkPairPublishGate(
  db: PairDbPort,
  uploadId: string,
): Promise<{ blockers: PairBlocker[] }> {
  const blockers: PairBlocker[] = [];
  const pairs = await db.query(
    `select p.id, p.odd_page, p.even_page, p.aligned, p.duplicate_keys, p.unknown_courses,
            (o.pair_id is not null) as has_override
       from result_page_pairs p
       left join result_pair_overrides o on o.pair_id = p.id
      where p.upload_id = $1 order by p.odd_page`,
    [uploadId],
  );
  for (const p of pairs) {
    const pairId = String(p.id);
    const oddPage = Number(p.odd_page);
    const evenPage = p.even_page === null ? null : Number(p.even_page);
    const hasOverride = p.has_override === true;
    const duplicates = parseJsonArray(p.duplicate_keys);
    const unknowns = parseJsonArray(p.unknown_courses);
    if (duplicates.length > 0) {
      blockers.push({
        pairId,
        oddPage,
        evenPage,
        reason: `pair ${oddPage}${evenPage === null ? "" : `/${evenPage}`} has duplicate (roll, course) keys: ${duplicates.join("; ")}`,
      });
    }
    if (unknowns.length > 0) {
      blockers.push({
        pairId,
        oddPage,
        evenPage,
        reason: `pair ${oddPage}${evenPage === null ? "" : `/${evenPage}`} has unknown course code(s): ${unknowns.join(", ")}`,
      });
    }
    if (evenPage === null && !hasOverride) {
      blockers.push({
        pairId,
        oddPage,
        evenPage,
        reason: `pair starting on odd page ${oddPage} is truncated (no even partner page) and has no override`,
      });
    }
    if (p.aligned !== true && evenPage !== null && !hasOverride) {
      blockers.push({
        pairId,
        oddPage,
        evenPage,
        reason: `pair ${oddPage}/${evenPage} is misaligned (roll sets differ across the two pages) and has no override`,
      });
    }
  }
  // A roll in TWO different pairs is a structural error — a student
  // split across pairs can never be merged by roll alone. Voided
  // records do not count.
  const split = await db.query(
    `select student_id_raw, count(distinct page_pair_id)::int as pair_count
       from result_records
      where result_upload_id = $1 and page_pair_id is not null and not is_voided
      group by student_id_raw having count(distinct page_pair_id) > 1
      order by student_id_raw`,
    [uploadId],
  );
  for (const s of split) {
    blockers.push({
      pairId: "",
      oddPage: 0,
      evenPage: null,
      reason: `roll ${String(s.student_id_raw)} appears in ${Number(s.pair_count)} different pairs`,
    });
  }
  return { blockers };
}

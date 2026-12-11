/**
 * Applications search clause — dash normalisation (2026-12-11).
 *
 * Searching "232-999-111" must find the stored normalised ID
 * "232999111" (and vice versa), while name/email/department search
 * keeps working on the raw query.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { reviewSearchClause } from "./review-search.ts";

describe("reviewSearchClause", () => {
  it("matches a dashed query against the normalised stored student ID", () => {
    const clause = reviewSearchClause("232-999-111", 1);
    assert.ok(clause);
    assert.deepEqual(clause.params, ["%232-999-111%", "%232999111%"]);
    // The raw param ($1) covers name/email/department/legacy dashed
    // IDs; the normalised param ($2) covers the stored normalised ID.
    assert.match(clause.condition, /\$1/);
    assert.match(clause.condition, /\$2/);
    assert.match(
      clause.condition,
      /replace\(replace\(upper\(btrim\(sp\.student_id\)\), '-', ''\), ' ', ''\) like \$2/,
    );
  });

  it("matches a normalised query against a dashed stored student ID", () => {
    const clause = reviewSearchClause("232999111", 1);
    assert.ok(clause);
    assert.deepEqual(clause.params, ["%232999111%", "%232999111%"]);
  });

  it("keeps name/email/department search on the raw query", () => {
    const clause = reviewSearchClause("mubin", 3);
    assert.ok(clause);
    assert.deepEqual(clause.params, ["%mubin%", "%MUBIN%"]);
    assert.match(clause.condition, /sp\.full_name ilike \$3/);
    assert.match(clause.condition, /sp\.personal_email ilike \$3/);
    assert.match(clause.condition, /sp\.department ilike \$3/);
    assert.match(clause.condition, /like \$4/);
  });

  it("returns null for a blank query", () => {
    assert.equal(reviewSearchClause("", 1), null);
    assert.equal(reviewSearchClause("   ", 1), null);
  });

  it("trims the query before building the params", () => {
    const clause = reviewSearchClause("  232-999-111  ", 1);
    assert.ok(clause);
    assert.deepEqual(clause.params, ["%232-999-111%", "%232999111%"]);
  });
});

/**
 * Tests for the session status display (D5).
 *
 * The stored session status is lowercase (`draft`, `upcoming`,
 * `active`, `closed`) but the Sessions list and the edit form show it
 * as "Draft", "Upcoming", "Active" or "Closed". The helpers are pure
 * and unit-tested directly; the component wiring is pinned by reading
 * the Admin Academic source as text (the component is not importable
 * under plain node).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { displaySessionStatus, normalizeSessionStatus } from "./session-status.ts";

async function read(rel: string): Promise<string> {
  return readFile(new URL(rel, import.meta.url), "utf8");
}

describe("displaySessionStatus — readable session status", () => {
  it("shows each stored status in readable form", () => {
    assert.equal(displaySessionStatus("draft"), "Draft");
    assert.equal(displaySessionStatus("upcoming"), "Upcoming");
    assert.equal(displaySessionStatus("active"), "Active");
    assert.equal(displaySessionStatus("closed"), "Closed");
  });

  it("is case-insensitive and trims whitespace", () => {
    assert.equal(displaySessionStatus("Draft"), "Draft");
    assert.equal(displaySessionStatus("  ACTIVE  "), "Active");
  });

  it("capitalises an unknown value instead of hiding it", () => {
    assert.equal(displaySessionStatus("archived"), "Archived");
  });

  it("shows a dash for a missing status", () => {
    assert.equal(displaySessionStatus(null), "—");
    assert.equal(displaySessionStatus(undefined), "—");
    assert.equal(displaySessionStatus(""), "—");
    assert.equal(displaySessionStatus("   "), "—");
  });
});

describe("normalizeSessionStatus — the stored value stays lowercase", () => {
  it("lowercases a readable value typed in the edit form", () => {
    assert.equal(normalizeSessionStatus("Draft"), "draft");
    assert.equal(normalizeSessionStatus("ACTIVE"), "active");
  });

  it("trims whitespace", () => {
    assert.equal(normalizeSessionStatus("  upcoming  "), "upcoming");
  });
});

describe("sessions list and edit form — source pins", () => {
  it("admin-academic.tsx shows a Status column for sessions, in readable form", async () => {
    const component = await read("../../components/admin/admin-academic.tsx");
    assert.ok(
      component.includes('kind === "session"'),
      "expected the Academic page to special-case the session kind",
    );
    assert.ok(
      component.includes("displaySessionStatus("),
      "expected the Sessions list to show the status through displaySessionStatus",
    );
    assert.ok(
      component.includes(">Status</th>"),
      "expected a Status column header in the records table",
    );
  });

  it("the session edit form label lists draft and shows the readable value", async () => {
    const component = await read("../../components/admin/admin-academic.tsx");
    assert.ok(
      component.includes('"Status (draft/upcoming/active/closed)"'),
      "expected the session status label to include draft",
    );
    assert.ok(
      component.includes("normalizeSessionStatus("),
      "expected the edit form to normalise the status back to lowercase before saving",
    );
  });
});

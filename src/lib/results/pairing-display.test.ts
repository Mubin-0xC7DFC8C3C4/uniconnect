/**
 * Pairing-report note visibility (live-browser finding 2026-12-11).
 *
 * The "No page-pairing report" note showed while a result upload was
 * still being read — even though a pairing report appeared once
 * reading finished. The note is only correct once extraction has
 * finished and there is still no report.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pairingNoteVisible } from "./pairing-display.ts";

describe("pairingNoteVisible", () => {
  it("hides the note while extraction is still running", () => {
    assert.equal(pairingNoteVisible("processing", "processing", false), false);
    assert.equal(pairingNoteVisible("uploaded", "queued", false), false);
    assert.equal(pairingNoteVisible("processing", null, false), false);
  });

  it("shows the note only once extraction finished with no report", () => {
    assert.equal(pairingNoteVisible("extracted", null, false), true);
    assert.equal(pairingNoteVisible("published", null, false), true);
    // A failed upload has no report either; "re-run extraction" is
    // the right advice there too.
    assert.equal(pairingNoteVisible("failed", null, false), true);
  });

  it("never shows the note when a pairing report exists", () => {
    assert.equal(pairingNoteVisible("extracted", null, true), false);
    assert.equal(pairingNoteVisible("processing", "processing", true), false);
  });
});

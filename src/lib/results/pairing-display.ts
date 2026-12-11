/**
 * Whether the "no page-pairing report" note may be shown for a
 * result upload.
 *
 * The pairing report is written by extraction, so while an upload
 * is still being read there is no report yet — showing the note
 * then wrongly claims the upload "was extracted before pairing was
 * added". (Live 2026-12-11: the note showed during processing even
 * though a pairing report appeared once reading finished.) The note
 * is only correct once extraction has finished and there is still
 * no report — an upload extracted before pairing existed.
 */
export function pairingNoteVisible(
  uploadStatus: string,
  jobState: string | null,
  hasPairing: boolean,
): boolean {
  if (hasPairing) return false;
  if (jobState === "processing" || jobState === "queued") return false;
  if (uploadStatus === "processing" || uploadStatus === "uploaded") return false;
  return true;
}

/**
 * WIRE LINE — the one way a media door turns a caught failure into a line of an
 * ok:true payload (`derivative_errors`, update_cache `errors`, a job's `data`).
 *
 * Those payloads reach ordinary curators (tool_upload is `record_tipo` level 2,
 * update_cache `targets` level 2, a job frame its owner), so they carry the
 * error-system sentence (`wireMessage`) and never an exception's raw text: an fs
 * error, an ffmpeg/ImageMagick stderr line and a DedaloError's `message` (the
 * LOG-ONLY field, ERRORS_SPEC §2.2) name absolute server paths and internals
 * (RCY-215, RCY-229). The raw text goes to the server log under the same label,
 * so the operator loses nothing; the label (tier, record identifier, role) is
 * the caller's and is safe by construction.
 */

import { toDedaloError, wireMessage } from '../errors/convert.ts';

/** `<label>: <wire sentence>`; the raw text is logged under the same label. */
export function wireLine(label: string, error: unknown): string {
	console.error(`[media] ${label}: ${rawText(error)}`);
	return `${label}: ${wireReason(error)}`;
}

/** The wire sentence of a failure alone (for a payload field that is not a labelled line). */
export function wireReason(error: unknown): string {
	return wireMessage(toDedaloError(error));
}

function rawText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

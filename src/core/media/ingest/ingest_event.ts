/**
 * MEDIA INGEST EVENT — the "a record's media just changed on disk" seam.
 *
 * What it is, now that the write-back is audited: since the owner ruling of
 * 2026-12-06 an upload's `files_info` write-back IS a user edit —
 * `persistUploadedMedia` → `transformStoredMediaItems` (files_info_persist.ts)
 * writes it through the record chokepoint, with its Time Machine row, the
 * dd197/dd201 modification stamps and `afterRecordWrite` (save event included).
 * This event is NOT that: it is the INGEST-TIME signal, fired once from
 * `processUploadedFile` — the one chokepoint every upload route passes (tool_upload,
 * the batch importer, the MCP media tool) — after the derivatives exist on disk and
 * BEFORE the write-back commits. A listener that reads the files (the RAG image
 * index) gets them as soon as they exist, and gets them even when the write-back
 * later fails; the RAG queue is keyed per record, so the save event's enqueue of
 * the same record is the same marker, not a second index.
 *
 * SHAPE: the same inversion `section_record/save_event.ts` uses for record
 * saves — a nullable module-level hook, registered once at boot by the
 * subsystem that cares, fired best-effort by the low-level chokepoint. Core
 * never imports the subsystem; the subsystem registers itself.
 *
 * IDENTITY IS EXPLICIT, NEVER AMBIENT. The multipart upload branch bypasses
 * `dispatchRqo`, so the request-scoped principal/language stores are not open
 * on every path that reaches here (the MCP media tool has none either). A
 * listener must therefore treat this event as its whole world and never reach
 * for `currentPrincipal()` / `currentDataLang()`.
 *
 * BEST-EFFORT: a listener that throws is logged and swallowed. Indexing must
 * never be able to fail somebody's upload.
 */

import { withSavepointIfInTransaction } from '../../db/postgres.ts';

/** One media component of one record whose files just changed. */
export interface MediaIngestEvent {
	componentTipo: string;
	sectionTipo: string;
	sectionId: number;
	/** The media model (`component_image`, `component_av`, …). */
	model: string;
}

export type MediaIngestHook = (event: MediaIngestEvent) => Promise<void> | void;

let mediaIngestHook: MediaIngestHook | null = null;

/** Register (or clear, with null) the single media-ingest listener. */
export function registerMediaIngestHook(hook: MediaIngestHook | null): void {
	mediaIngestHook = hook;
}

/**
 * Fire the event. Never throws, never rejects: a downstream indexing failure is
 * a logged warning, not a failed upload.
 */
export async function fireMediaIngestEvent(event: MediaIngestEvent): Promise<void> {
	const hook = mediaIngestHook;
	if (hook === null) return;
	try {
		// Under a savepoint when a transaction is ambient (RCX-310): a failed
		// statement in the hook must not abort the caller's transaction.
		await withSavepointIfInTransaction(async () => hook(event));
	} catch (error) {
		console.warn(
			`[media_ingest] hook failed for ${event.sectionTipo}/${event.sectionId} (${event.componentTipo}): ${String(error)}`,
		);
	}
}

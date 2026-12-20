/**
 * RAG bootstrap — wires the save/delete seam to the deferred index queue
 * (Brick 3). Called once per write process, from src/write_process_boot.ts.
 *
 * When DEDALO_RAG_ENABLED is on, every record write/delete fires
 * `fireRagRecordEvent` (record_write.ts) → this hook → best-effort enqueue into
 * the matrix-DB `rag_index_queue`. Actual embedding happens later, off the save
 * path, when the drain CLI (cli/rag_drain.ts) runs. When RAG is off, the hook is
 * cleared so writes stay zero-cost.
 *
 * The hook is registered SYNCHRONOUSLY (no save-event window is dropped); the
 * queue table is ensured in the background. Enqueue is best-effort: a write
 * during the tiny boot window simply no-ops and that record stays unindexed
 * until its next save — or until the reconcile pass repairs the drift (S2-13:
 * `bun run src/ai/rag/cli/rag_drain.ts --reconcile <section_tipo>` runs
 * indexer.reconcileSection; nothing schedules it automatically).
 */

import { registerMediaIngestHook } from '../../core/media/ingest/ingest_event.ts';
import { registerRagRecordHook } from '../../core/section_record/save_event.ts';
import { isRagEnabled } from '../api/settings.ts';
import { defaultMatrixQueryer, ensureRagQueueTable, RagQueue } from './queue.ts';

/**
 * Register (or clear) the RAG save/delete hook based on the kill-switch. The
 * write-process boot (src/write_process_boot.ts) calls it only with RAG on — the
 * OFF case is answered there, without loading this peer, and states the fact to
 * the operator; the clearing branch here is the backstop for a direct caller.
 */
export function initRagHooks(): void {
	if (!isRagEnabled()) {
		registerRagRecordHook(null);
		registerMediaIngestHook(null);
		return;
	}
	// enqueue-only queue: the save path never indexes (the drain does), so no
	// indexer needs binding here.
	const queue = new RagQueue(defaultMatrixQueryer());
	registerRagRecordHook((event) =>
		queue.enqueue({ sectionTipo: event.sectionTipo, sectionId: event.sectionId }, event.kind),
	);
	// Uploads do not go through the record save path (files_info is written
	// directly, with no save event), so new media needs its own notification or
	// a photo stays unindexed until the record happens to be edited again.
	// It rides the SAME per-record marker: the queue is keyed
	// (section_tipo, section_id) with no modality, and indexRecord fans out to
	// both halves — so nothing about the queue or the drain changes.
	registerMediaIngestHook((event) =>
		queue.enqueue({ sectionTipo: event.sectionTipo, sectionId: event.sectionId }, 'index'),
	);
	ensureRagQueueTable().catch((error) =>
		console.error('[rag] queue table init failed (enqueues will no-op until fixed):', error),
	);
	console.log('[rag] save/delete hook registered (DEDALO_RAG_ENABLED)');
}

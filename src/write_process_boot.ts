/**
 * WRITE-PROCESS BOOTSTRAP (RCY-239) — the in-memory registrations every process
 * that WRITES records must hold before its first write. They are module-level
 * slots filled at boot, and a write in a process that never filled them does
 * not fail: the RAG save/delete/ingest hooks simply return (`save_event.ts`
 * `fireRagRecordEvent`, `ingest_event.ts`), a record delete goes to the DEC-19
 * deferred branch (`diffusion_delete.ts`), and the publication marker store is
 * not maintained. The stand-alone stdio MCP server wrote through every one of
 * those doors with none of them registered — an edit or redaction never reached
 * the RAG queue and the old text stayed retrievable.
 *
 * The list for a write process that is NOT the web server: the stdio MCP entry
 * (`src/ai/mcp/server.ts` `prepareStdioMcp`). NOT yet the one list:
 * `src/server.ts` startServer still makes the same three registrations inline
 * (its own boot order), so the two are hand-kept twins until startServer calls
 * this — an open follow-up owned by the server-boot workstream. Until then the
 * gate below DERIVES the write-side slots from their shape (a module binding an
 * exported door fills, booted from inside a function) and requires both entry
 * functions to reach every one. Each registration is
 * pure in-memory wiring; a failure is logged LOUDLY with its operational
 * consequence, never silently.
 *
 * Gate: test/unit/mcp_stdio_write_hooks_native.test.ts.
 */

import { initRagHooks } from './ai/rag/bootstrap.ts';

/** Register every write-side hook this process's writes fire into. */
export async function registerWriteProcessHooks(): Promise<void> {
	// RAG save/delete/ingest → index-queue hooks (cleared when RAG is off).
	initRagHooks();
	await registerDiffusionDelete();
	await registerMediaIndex();
}

/** Native in-process SQL delete propagation (DIFFUSION_SPEC §4.2) — core never imports src/diffusion statically. */
async function registerDiffusionDelete(): Promise<void> {
	try {
		const { executeSqlDeleteTargets } = await import(
			'./diffusion/targets/mariadb/delete_record.ts'
		);
		const { registerNativeDiffusionSqlDelete } = await import(
			'./core/diffusion_bridge/diffusion_delete.ts'
		);
		registerNativeDiffusionSqlDelete(executeSqlDeleteTargets);
	} catch (error) {
		console.error(
			'[diffusion] FATAL-FOR-DELETES: native SQL delete executor NOT registered — record ' +
				'deletes will go to dd1758 pending rows (DEC-19) for this entire process life. Cause:',
			error,
		);
	}
}

/** The native media-index marker-store ops (S2-31), through the same seam. */
async function registerMediaIndex(): Promise<void> {
	try {
		const { rebuildMediaIndexStore, getMediaIndexStatus, reconcileMediaIndex } = await import(
			'./diffusion/targets/mediastore/media_index.ts'
		);
		const { registerNativeMediaIndex } = await import(
			'./core/diffusion_bridge/diffusion_delete.ts'
		);
		registerNativeMediaIndex({
			rebuild: (targets) => rebuildMediaIndexStore(targets),
			getStatus: getMediaIndexStatus,
			reconcile: reconcileMediaIndex,
		});
	} catch (error) {
		console.error(
			'[media_index] DEC-19: native media-index NOT registered — publication markers will ' +
				'not be maintained by this process. Cause:',
			error,
		);
	}
}

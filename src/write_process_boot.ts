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
 * THE ONE LIST for every write process: the web server (`src/server.ts`
 * startServer, awaited before serving — C2, 2026-12-13: its inline twins are
 * gone), the stdio MCP entry (`src/ai/mcp/server.ts` `prepareStdioMcp`) and every
 * command that writes records (`scripts/lib/cli_write_hooks.ts`: archive restore, the
 * observer sweep's apply…; the gate derives them from their code, RDA-1594). The
 * gate below DERIVES the write-side slots from their shape (a module binding an
 * exported door fills, booted from inside a function), requires both entry
 * functions to reach every one, and proves startServer reaches them THROUGH this
 * list (a registration dropped here leaves startServer unreached). Each registration is
 * pure in-memory wiring; a failure is logged LOUDLY with its operational
 * consequence, never silently.
 *
 * Gate: test/unit/mcp_stdio_write_hooks_native.test.ts.
 */

import { isRagEnabled } from './ai/api/settings.ts';
import type { CacheDelivery } from './core/db/postgres.ts';
import { registerAccountRunCanceller } from './core/diffusion_bridge/account_runs.ts';
import { startCacheRelay } from './core/section_record/cache_relay.ts';
import { registerAccountWorkStopper } from './core/tools/account_work.ts';

/**
 * Register every write-side hook this process's writes fire into, and listen for the
 * other processes' cache notices (RDA-1445). A command passes `awaited`: it ends with
 * process.exit, so its last notices cannot wait for a timer (db/cache_channel.ts).
 */
export async function registerWriteProcessHooks(
	cacheDelivery: CacheDelivery = 'background',
): Promise<void> {
	await startCacheRelay(cacheDelivery);
	// RAG save/delete/ingest → index-queue hooks (left empty when RAG is off).
	await registerRagHooks();
	await registerDiffusionDelete();
	await registerMediaIndex();
	registerAccountRunStop();
}

/**
 * A revoked account's publication runs are cancelled, and what it left running in a tool's
 * own service is stopped (security/revocation.ts, RDA-915).
 * Exported for `bun run root:password`, which revokes root without serving anything.
 */
export function registerAccountRunStop(): void {
	registerAccountRunCanceller(async (userId) => {
		// lazy:boundary core reaches the diffusion facade only lazily, never its internals
		const { cancelRunsOfOwner } = await import('./diffusion/api/owned_runs.ts');
		return await cancelRunsOfOwner(userId);
	});
	registerAccountWorkStopper(async (userId) => {
		// lazy:boundary the tool modules load only when an access is revoked
		const { stopToolWorkOfAccount } = await import('./core/tools/loader.ts');
		return await stopToolWorkOfAccount(userId);
	});
}

/**
 * The RAG save/delete/ingest hooks — through the AI facade, loaded only when RAG
 * is on: with RAG off the slots stay empty (a write fires into nothing) and the
 * hooks' module is never evaluated (CONVENTIONS §2 rationale 2;
 * peer_boot_closure_tripwire, which runs this in a child with RAG off and reads
 * the loaded-module registry: exported for that gate).
 */
export async function registerRagHooks(): Promise<void> {
	if (!isRagEnabled()) {
		// The install-level fact is stated HERE, once, to the operator — never to
		// the user: an install that deliberately never implemented RAG must look
		// like a normal install in the client (the capability probe answers
		// `{groups: []}` and the semantic UI simply does not appear).
		console.log('[rag] disabled (DEDALO_RAG_ENABLED off) — no indexing, no semantic search');
		return;
	}
	// lazy:boundary the write process reaches the RAG hooks only through the AI facade, RAG on
	const rag = await import('./ai/api/rag.ts');
	rag.initRagHooks();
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

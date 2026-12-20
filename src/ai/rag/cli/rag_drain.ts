#!/usr/bin/env bun
/**
 * RAG drain CLI (Brick 3) — the entrypoint the PHP `cli/rag_drain.php` never had
 * a TS twin for. Claims ready markers from the matrix-DB `rag_index_queue` and
 * dispatches each to the full-record indexer (embed → upsert into dedalo7_rag).
 *
 * Single-flighted via a Postgres advisory lock, so it is safe to run from cron
 * on every worker. Usage:
 *   bun run src/ai/rag/cli/rag_drain.ts [batch]
 *   bun run src/ai/rag/cli/rag_drain.ts --reconcile <section_tipo> [batch]
 *   bun run src/ai/rag/cli/rag_drain.ts --reindex <section_tipo> [batch]
 *
 * --reconcile (S2-13): before draining, run indexer.reconcileSection for the
 * given section — presence-drift repair between the matrix and the vector
 * store (matrix-only ids enqueue 'index'; vector-only ids enqueue 'delete').
 * This is the safety net for events dropped during the enqueue-unavailable
 * boot window or produced by out-of-band writes; the ordinary save/delete
 * paths fire their own events (save_component.ts / delete_record.ts).
 *
 * --reindex: enqueue an `index` marker for EVERY record of the section, so the
 * drain re-embeds what is already stored. Presence reconcile cannot do this —
 * it only sees ids missing from one side — and a change to what a stored row
 * must carry (RCY-087: a group chunk without its nested-ACL `gated` pairs is
 * withheld from every reader until re-embedded) leaves every existing row
 * stale. The drain does the work, `batch` markers per run, as for any save.
 */

// S2-20 boot registration: this CLI is its own process — load the component
// registry so the ontology↔components model lookup is registered before any
// model resolution (see core/ontology/resolver.ts seam note).
import '../../../core/components/registry.ts';
import { sql } from '../../../core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../../core/ontology/resolver.ts';
import { isRagEnabled } from '../../api/settings.ts';
import { buildRagIndexer } from '../indexer.ts';
import { buildRagQueue, ensureRagQueueTable } from '../queue.ts';

/** Every record id of a section, from its own matrix table. */
async function matrixIdsOf(sectionTipo: string, flag: string): Promise<number[]> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) {
		throw new Error(`[rag] ${flag}: no matrix table for section '${sectionTipo}'`);
	}
	const rows = (await sql.unsafe(`SELECT section_id FROM "${table}" WHERE section_tipo = $1`, [
		sectionTipo,
	])) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/** Enqueue presence-drift corrections for one section (see module doc). */
async function reconcile(
	queue: Pick<ReturnType<typeof buildRagQueue>, 'enqueue'>,
	sectionTipo: string,
): Promise<void> {
	const indexer = buildRagIndexer();
	const outcome = await indexer.reconcileSection(
		sectionTipo,
		() => matrixIdsOf(sectionTipo, 'reconcile'),
		(locator, op) => queue.enqueue(locator, op),
	);
	console.log(
		`[rag] reconcile ${sectionTipo}: enqueued ${outcome.missing} missing index(es), ${outcome.orphan} orphan delete(s)`,
	);
}

/**
 * Enqueue an `index` marker for every record of one section (see module doc).
 * Exported for the gate; the CLI is its only production caller.
 */
export async function enqueueSectionReindex(
	queue: Pick<ReturnType<typeof buildRagQueue>, 'enqueueOrThrow'>,
	sectionTipo: string,
	ids: (sectionTipo: string) => Promise<number[]> = (tipo) => matrixIdsOf(tipo, 'reindex'),
): Promise<{ records: number; queued: number; failed: number }> {
	const sectionIds = await ids(sectionTipo);
	let queued = 0;
	let firstError: unknown = null;
	for (const sectionId of sectionIds) {
		try {
			await queue.enqueueOrThrow({ sectionTipo, sectionId }, 'index');
			queued++;
		} catch (error) {
			firstError ??= error;
		}
	}
	const failed = sectionIds.length - queued;
	// What was REALLY written, never the id count: an operator re-runs on a shortfall.
	console.log(`[rag] reindex ${sectionTipo}: queued ${queued} of ${sectionIds.length} record(s)`);
	if (failed > 0) {
		console.error(
			`[rag] reindex ${sectionTipo}: ${failed} marker(s) NOT written — re-run --reindex. First cause:`,
			firstError,
		);
	}
	return { records: sectionIds.length, queued, failed };
}

/**
 * The parsed CLI: `[batch]`, `--reconcile <section_tipo>`, `--reindex <section_tipo>`, or the usage
 * error. Discriminated by `kind`, deliberately NOT the `{ok:false, error}`
 * wire envelope — an internal parse outcome is not an API failure body
 * (error_taxonomy_tripwire B1 ratchets hand-built envelope literals to zero).
 */
export type DrainArguments =
	| {
			kind: 'run';
			batch: number;
			reconcileSectionTipo: string | null;
			reindexSectionTipo: string | null;
	  }
	| { kind: 'usage_error'; message: string };

/** Take `<flag> <section_tipo>` out of `rest`: the tipo, null when absent, or the usage error. */
function takeSectionFlag(
	rest: string[],
	flag: string,
): { tipo: string | null } | { kind: 'usage_error'; message: string } {
	const at = rest.indexOf(flag);
	if (at === -1) return { tipo: null };
	const tipo = rest[at + 1];
	if (tipo === undefined || tipo.startsWith('-')) {
		return { kind: 'usage_error', message: `${flag} requires a <section_tipo> argument` };
	}
	rest.splice(at, 2);
	return { tipo };
}

/**
 * Parse the drain CLI's arguments (argv WITHOUT the runtime + script entries).
 * A bare `--reconcile`, or one followed by another flag, is the usage error;
 * a non-numeric batch falls back to 100 (the cron line has always tolerated
 * an empty batch argument).
 */
export function parseDrainArguments(args: readonly string[]): DrainArguments {
	const rest = [...args];
	const reconcile = takeSectionFlag(rest, '--reconcile');
	if ('kind' in reconcile) return reconcile;
	const reindex = takeSectionFlag(rest, '--reindex');
	if ('kind' in reindex) return reindex;
	const batch = Number(rest[0] ?? '100') || 100;
	return {
		kind: 'run',
		batch,
		reconcileSectionTipo: reconcile.tipo,
		reindexSectionTipo: reindex.tipo,
	};
}

/**
 * The drain CLI body — exit code, never process.exit: the `import.meta.main`
 * block below owns the process, so a test can run this in-process
 * (test/unit/rag_drain_cli_native.test.ts). Order is deliberate: the RAG
 * switch is read BEFORE the arguments, so a disabled install's cron line
 * exits 0 whatever it carries, and the usage error is answered BEFORE any
 * database access.
 */
/**
 * The CLI's database seams — production builds them; a hermetic gate drives the
 * exit-code contract through them without Postgres.
 */
export interface DrainCliDeps {
	ensureTable: () => Promise<void>;
	queue: () => Pick<ReturnType<typeof buildRagQueue>, 'enqueueOrThrow' | 'enqueue' | 'drain'>;
	sectionIds?: (sectionTipo: string) => Promise<number[]>;
}

const PRODUCTION_DEPS: DrainCliDeps = {
	ensureTable: ensureRagQueueTable,
	queue: buildRagQueue,
};

export async function runRagDrainCli(
	args: readonly string[],
	deps: DrainCliDeps = PRODUCTION_DEPS,
): Promise<number> {
	if (!isRagEnabled()) {
		console.log('[rag] drain: DEDALO_RAG_ENABLED is not set — nothing to do.');
		return 0;
	}
	const parsed = parseDrainArguments(args);
	if (parsed.kind === 'usage_error') {
		console.error(`[rag] drain: ${parsed.message}`);
		return 1;
	}
	await deps.ensureTable();
	const queue = deps.queue();
	if (parsed.reconcileSectionTipo !== null) {
		await reconcile(queue, parsed.reconcileSectionTipo);
	}
	const reindex =
		parsed.reindexSectionTipo === null
			? null
			: await enqueueSectionReindex(queue, parsed.reindexSectionTipo, deps.sectionIds);
	const result = await queue.drain({ batch: parsed.batch });
	console.log(
		`[rag] drain: ${JSON.stringify(result)}${result.ranSingleFlight ? '' : ' (another worker holds the lock)'}`,
	);
	// A shortfall is the run's outcome: exit non-zero, so a script sees it.
	return reindex !== null && reindex.failed > 0 ? 1 : 0;
}

// Entry point ONLY when invoked directly (`bun run src/ai/rag/cli/rag_drain.ts`):
// importing this module from a test must execute nothing and exit nothing
// (production_entrypoint_coverage_tripwire).
if (import.meta.main) {
	runRagDrainCli(process.argv.slice(2))
		.then((code) => process.exit(code))
		.catch((error) => {
			console.error('[rag] drain failed:', error);
			process.exit(1);
		});
}

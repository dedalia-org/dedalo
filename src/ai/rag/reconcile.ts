/**
 * RAG PRESENCE RECONCILE — the vector index against the matrix, as a registry
 * definition (core/reconcile/registry.ts, S-10).
 *
 * The comparison is `RagIndexer.reconcileSection` (indexer.ts): matrix record
 * ids of a RAG-enabled section versus the ids that hold at least one vector. A
 * vector store that cannot be read is `rag.store_unavailable`, never "every record
 * missing" (audit P2-9): that section is reported skipped and the run DEFERRED, or,
 * when no section could be read, the run FAILS with that code (reconcileRagSections). Matrix-only ids are MISSING (never indexed, or an event dropped
 * in the enqueue-unavailable boot window); vector-only ids are ORPHANS (a
 * delete that never reached the store). The correction is never applied here
 * directly: apply ENQUEUES `index`/`delete` markers for the drain
 * (`rag_index_queue`), exactly as `rag_drain --reconcile <section>` does — the
 * indexing itself stays with the drain, which is what owns the embedder.
 * `applied` counts only markers CONFIRMED written (`enqueueOrThrow`); a marker
 * write that failed is `failed` in the detail, and the drift stays owed.
 *
 * `scope` = section tipos; unscoped, every section whose section_map declares
 * an embed group is walked (the cheap ontology gate, `sectionIsRagEnabled`).
 */

import { sql } from '../../core/db/postgres.ts';
import { isDedaloError } from '../../core/errors/index.ts';
import { reportDegraded } from '../../core/errors/swallow.ts';
import { findRecordTable, listSectionNodes } from '../../core/ontology/resolver.ts';
import {
	type ReconcileDefinition,
	type ReconcileReport,
	unjudgedUnits,
} from '../../core/reconcile/registry.ts';
import { defaultOntologyPort, RagConfig } from './config.ts';
import type { RagIndexer, ReconcileSectionOutcome } from './indexer.ts';
import type { RagQueue } from './queue.ts';
import type { RecordLocator } from './types.ts';

/** The sections a full run walks: those whose ontology intent enables RAG. */
export async function listRagEnabledSections(): Promise<string[]> {
	const ragConfig = new RagConfig(defaultOntologyPort());
	const out: string[] = [];
	for (const node of await listSectionNodes()) {
		if (await ragConfig.sectionIsRagEnabled(node.tipo)) out.push(node.tipo);
	}
	return out;
}

export const RAG_INDEX_RECONCILE: ReconcileDefinition = {
	name: 'rag_index',
	stores: ['matrix records (RAG-enabled sections)', 'rag_embeddings (vector store)'],
	description:
		'Compare record presence between the matrix and the vector index — apply enqueues an index for every missing record and a delete for every orphan vector (the drain does the work).',
	scopeLabel: 'section tipo',
	// Walks every RAG-enabled section's ids on both stores: an operator sweep.
	schedule: 'operator',
	sources: ['src/ai/rag/reconcile.ts', 'src/ai/rag/indexer.ts', 'src/ai/rag/cli/rag_drain.ts'],
	async run({ apply, scope }) {
		const sections = scope === undefined ? await listRagEnabledSections() : [...scope];
		// The indexer and the queue (and through them the vector store and its pool) load
		// only when an operator RUNS the sweep: the definition itself is registered at
		// every boot, RAG on or off, and must not evaluate pgvector there (CONVENTIONS §2).
		// lazy:cold the operator sweep alone needs the vector store, never the boot registration
		const [{ buildRagIndexer }, { buildRagQueue, ensureRagQueueTable }] = await Promise.all([
			import('./indexer.ts'),
			import('./queue.ts'),
		]);
		const queue = apply ? buildRagQueue() : null;
		if (queue !== null) await ensureRagQueueTable();
		return reconcileRagSections(sections, {
			indexer: buildRagIndexer(),
			queue,
			matrixIds: matrixIdsOf,
		});
	},
};

type Correction = { locator: RecordLocator; op: 'index' | 'delete' };

/** What one presence sweep needs — injected so a gate can fault each part. */
export interface RagReconcileDeps {
	indexer: Pick<RagIndexer, 'reconcileSection'>;
	/** Null on a dry run: corrections are listed, nothing is written. */
	queue: Pick<RagQueue, 'enqueueOrThrow'> | null;
	/** The section's matrix id source; null when the section has no matrix table. */
	matrixIds: (sectionTipo: string) => Promise<(() => Promise<number[]>) | null>;
}

type SectionReport = { missing: number; orphan: number; skipped?: string };

/** One section's sweep: its outcome, null without a matrix table, or its store fault. */
type SweepOutcome = ReconcileSectionOutcome | null | { storeFault: unknown };

/**
 * The sweep over `sections`. `applied` counts only markers CONFIRMED written. A section
 * whose vectors cannot be read (`rag.store_unavailable`) is reported skipped under that
 * code and the sweep goes on, so markers already written for other sections are still
 * counted; the run is then DEFERRED (the drift is owed). When no section could be read
 * at all, the run FAILS with that code — never "in sync".
 */
export async function reconcileRagSections(
	sections: readonly string[],
	deps: RagReconcileDeps,
): Promise<ReconcileReport> {
	const sweep: Sweep = {
		perSection: {},
		totals: { missing: 0, orphan: 0, enqueued: 0, failed: 0 },
		corrections: [],
		faults: [],
	};
	for (const sectionTipo of sections) {
		recordSweep(sweep, sectionTipo, await sweepSection(deps, sectionTipo, sweep.corrections));
	}
	return sweepReport(sweep);
}

/** What a sweep accumulates, section by section. */
interface Sweep {
	perSection: Record<string, SectionReport>;
	totals: { missing: number; orphan: number; enqueued: number; failed: number };
	corrections: Correction[];
	/** Sections whose vectors could not be read, with the store's typed error. */
	faults: Array<[string, unknown]>;
}

function recordSweep(sweep: Sweep, sectionTipo: string, outcome: SweepOutcome): void {
	sweep.perSection[sectionTipo] = sectionReport(outcome);
	if (outcome === null) return;
	if ('storeFault' in outcome) {
		sweep.faults.push([sectionTipo, outcome.storeFault]);
		return;
	}
	sweep.totals.missing += outcome.missing;
	sweep.totals.orphan += outcome.orphan;
	sweep.totals.enqueued += outcome.enqueued;
	sweep.totals.failed += outcome.failed;
}

/** The report; a sweep in which NO section could be read throws the store's error. */
function sweepReport({ perSection, totals, corrections, faults }: Sweep): ReconcileReport {
	const sections = Object.values(perSection);
	const readable = sections.some((entry) => entry.skipped === undefined);
	if (faults.length > 0 && !readable) throw faults[0]?.[1];
	const unreadable = faults.map(([tipo]) => tipo);
	const report: ReconcileReport = {
		drift: totals.missing + totals.orphan,
		applied: totals.enqueued,
		unjudged: unjudgedUnits({
			failed: totals.failed,
			unreadable,
			// a section with no matrix table: nothing to compare its vectors with
			skipped: sections.filter((entry) => entry.skipped !== undefined).length - faults.length,
		}),
		detail: {
			sections: perSection,
			...totals,
			unreadable,
			corrections,
		},
	};
	if (faults.length > 0) report.deferred = { reason: 'rag.store_unavailable' };
	return report;
}

/** One section, its store outage answered as a value; any other failure propagates. */
async function sweepSection(
	deps: RagReconcileDeps,
	sectionTipo: string,
	corrections: Correction[],
): Promise<SweepOutcome> {
	try {
		return await reconcileOneSection(deps, sectionTipo, corrections);
	} catch (error) {
		if (isDedaloError(error) && error.code === 'rag.store_unavailable')
			return { storeFault: error };
		throw error;
	}
}

function sectionReport(outcome: SweepOutcome): SectionReport {
	if (outcome === null) return { missing: 0, orphan: 0, skipped: 'no matrix table' };
	if ('storeFault' in outcome) return { missing: 0, orphan: 0, skipped: 'rag.store_unavailable' };
	return { missing: outcome.missing, orphan: outcome.orphan };
}

/** The production matrix id source: the section's matrix table, or null without one. */
async function matrixIdsOf(sectionTipo: string): Promise<(() => Promise<number[]>) | null> {
	const table = await findRecordTable(sectionTipo);
	if (table === null) return null;
	return async () => {
		const rows = (await sql.unsafe(`SELECT section_id FROM "${table}" WHERE section_tipo = $1`, [
			sectionTipo,
		])) as { section_id: number }[];
		return rows.map((row) => Number(row.section_id));
	};
}

/**
 * One section's presence reconcile; null when the section has no matrix table. With a
 * queue, every correction is a marker write whose CONFIRMATION is what counts; a failed
 * write is counted and logged once per section (the drift stays owed).
 */
async function reconcileOneSection(
	deps: RagReconcileDeps,
	sectionTipo: string,
	corrections: Correction[],
): Promise<ReconcileSectionOutcome | null> {
	const matrixIds = await deps.matrixIds(sectionTipo);
	if (matrixIds === null) return null;
	const { queue } = deps;
	const outcome = await deps.indexer.reconcileSection(
		sectionTipo,
		matrixIds,
		async (locator, op) => {
			corrections.push({ locator, op });
			return queue !== null && (await queue.enqueueOrThrow(locator, op, 'keep'));
		},
	);
	if (outcome.failed > 0) reportDegraded('rag', 'reconcile.enqueue', outcome.firstFailure);
	return outcome;
}

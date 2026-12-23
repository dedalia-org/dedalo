/**
 * RAG PRESENCE RECONCILE UNDER FAULT (audit P2-9, 2026-12-20) — a vector store that
 * cannot be read is never an empty store, and only markers really written count.
 *
 * Before: `reconcileSection` read the vector ids with `.catch(() => [])`, so a store
 * outage read as "no record holds a vector" — every matrix record became MISSING and
 * an apply queued a full re-embed of the section; and the sweep counted every
 * correction it ASKED for as applied (`queue.enqueue` swallows every failure, and a
 * locator that addresses no record wrote nothing yet counted).
 *
 * Measured here, by FAULT INJECTION on the reader's own store call:
 *   - `readVectorSectionIds` (an authoritative reader, engineering/authoritative_readers.json)
 *     answers `unavailable` with `rag.store_unavailable` and the store's error — never [];
 *   - `reconcileSection` THROWS that code and enqueues NOTHING;
 *   - `enqueued` counts only markers the queue confirmed; a write that throws is `failed`
 *     with its first error kept, and the sweep goes on;
 *   - the operator CLI door (`reconcileSectionMarkers`) reports the same and exits 1 on a
 *     shortfall through `runRagDrainCli`;
 *   - the maintenance door (`reconcileRagSections`, the rag_index registry run): `applied`
 *     = confirmed markers, `detail.failed` = refused ones; an unreadable section is skipped
 *     under `rag.store_unavailable` and the run DEFERRED with the other sections' counts
 *     kept; no readable section at all FAILS the run with that code.
 *
 * HERMETIC: fakes for the ontology, the store and the queue; no database.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { reconcileSectionMarkers, runRagDrainCli } from '../../src/ai/rag/cli/rag_drain.ts';
import { type OntologyPort, RagConfig } from '../../src/ai/rag/config.ts';
import { DeterministicHashProvider } from '../../src/ai/rag/embedding_provider.ts';
import { RagIndexer, type RagStore, readVectorSectionIds } from '../../src/ai/rag/indexer.ts';
import { type RagReconcileDeps, reconcileRagSections } from '../../src/ai/rag/reconcile.ts';
import type { RecordLocator } from '../../src/ai/rag/types.ts';
import { DedaloError } from '../../src/core/errors/index.ts';

const SECTION = 'test3';
const STORE_DOWN = new Error('connection to the vector database refused');

const savedRagEnabled = process.env.DEDALO_RAG_ENABLED;
afterEach(() => {
	if (savedRagEnabled === undefined) delete process.env.DEDALO_RAG_ENABLED;
	else process.env.DEDALO_RAG_ENABLED = savedRagEnabled;
});

function ontology(): OntologyPort {
	return {
		getProperties: async () => null,
		getModelByTipo: async (tipo: string) => (tipo === SECTION ? 'section' : 'component_input_text'),
		getTranslatable: async () => false,
		getSectionMapRag: async (tipo: string) =>
			tipo === SECTION
				? { embed: [{ id: 'default', ddo_map: [{ tipo: 'test52', section_tipo: 'self' }] }] }
				: null,
	};
}

/** A store whose vector-id read is scripted: the ids, or the outage. */
function store(vectorIds: number[] | Error): RagStore {
	const unused = async (): Promise<never> => {
		throw new Error('not part of a presence reconcile');
	};
	return {
		diffHashes: unused,
		upsertEmbeddingRows: unused,
		deleteStale: unused,
		deleteRecordModality: unused,
		deleteRecord: unused,
		listSectionIds: async () => {
			if (vectorIds instanceof Error) throw vectorIds;
			return vectorIds;
		},
		listIndexedTextIds: async () => {
			if (vectorIds instanceof Error) throw vectorIds;
			return vectorIds;
		},
		setRecordEmpty: unused,
	};
}

function indexer(vectorIds: number[] | Error): RagIndexer {
	const port = ontology();
	return new RagIndexer({
		ontology: port,
		config: new RagConfig(port),
		store: store(vectorIds),
		provider: new DeterministicHashProvider(8),
		langs: [],
		nolan: 'lg-nolan',
		resolveDocs: async () => [],
		recordTitle: async () => '',
	});
}

describe('readVectorSectionIds — the authoritative reader under fault', () => {
	test('a store that cannot be read answers unavailable carrying its error, never []', async () => {
		expect(await readVectorSectionIds(store(STORE_DOWN), SECTION)).toEqual({
			kind: 'unavailable',
			code: 'rag.store_unavailable',
			cause: STORE_DOWN,
		});
	});

	test('control: a readable store answers its ids', async () => {
		expect(await readVectorSectionIds(store([4, 9]), SECTION)).toEqual({
			kind: 'ok',
			value: [4, 9],
		});
	});
});

describe('reconcileSection — an unreadable vector store is never an empty one', () => {
	test('it THROWS rag.store_unavailable and enqueues nothing (no full re-embed)', async () => {
		const asked: Array<[RecordLocator, string]> = [];
		const run = indexer(STORE_DOWN).reconcileSection(
			SECTION,
			async () => [1, 2, 3],
			async (locator, op) => {
				asked.push([locator, op]);
				return true;
			},
		);
		await expect(run).rejects.toBeInstanceOf(DedaloError);
		await expect(run).rejects.toMatchObject({ code: 'rag.store_unavailable', cause: STORE_DOWN });
		expect(asked).toEqual([]);
	});

	test('only CONFIRMED markers count; a failed write is counted and kept, and the sweep goes on', async () => {
		const queueDown = new Error('rag_index_queue refused the write');
		const out = await indexer([3, 4, 5]).reconcileSection(
			SECTION,
			async () => [0, 1, 2, 3],
			async (locator) => {
				if (locator.sectionId === 2) throw queueDown;
				return locator.sectionId >= 1; // id 0 addresses no record: nothing written
			},
		);
		// matrix-only {0,1,2} → index, vector-only {4,5} → delete; written: 1, 4, 5
		expect(out).toEqual({
			missing: 3,
			orphan: 2,
			enqueued: 3,
			failed: 1,
			firstFailure: queueDown,
		});
	});
});

describe('the operator door — rag_drain --reconcile', () => {
	test('reports what was really queued, never the correction count', async () => {
		const outcome = await reconcileSectionMarkers(
			{
				enqueueOrThrow: async (locator) => {
					if (locator.sectionId === 7) throw new Error('queue down');
					return true;
				},
			},
			SECTION,
			indexer([]),
			async () => [6, 7, 8],
		);
		expect(outcome).toEqual({ corrections: 3, queued: 2, failed: 1 });
	});

	test('an unreadable vector store fails the run — it is not a clean reconcile', async () => {
		await expect(
			reconcileSectionMarkers(
				{ enqueueOrThrow: async () => true },
				SECTION,
				indexer(STORE_DOWN),
				async () => [1],
			),
		).rejects.toMatchObject({ code: 'rag.store_unavailable' });
	});

	for (const [name, failing, code] of [
		['every marker queued → exit 0', null, 0],
		['one marker NOT written → exit 1', 2, 1],
	] as const) {
		test(`runRagDrainCli --reconcile: ${name}`, async () => {
			process.env.DEDALO_RAG_ENABLED = 'true';
			const exit = await runRagDrainCli(['--reconcile', SECTION], {
				ensureTable: async () => {},
				queue: () => ({
					enqueue: async () => {},
					enqueueOrThrow: async (locator) => {
						if (locator.sectionId === failing) throw new Error('queue down');
						return true;
					},
					drain: async () => ({ ranSingleFlight: true }) as never,
				}),
				sectionIds: async () => [1, 2],
				indexer: () => indexer([]),
			});
			expect(exit).toBe(code);
		});
	}
});

describe('the maintenance door — rag_index reconcile (reconcileRagSections)', () => {
	type Answer = { vectors: number[] | Error; matrix: number[] | null };
	const queueDown = new Error('rag_index_queue refused the write');

	/** Every section answers from its own scripted store and matrix. */
	function deps(
		answers: Record<string, Answer>,
		queue: RagReconcileDeps['queue'],
	): RagReconcileDeps {
		const of = (tipo: string): Answer => answers[tipo] ?? { vectors: [], matrix: null };
		return {
			indexer: {
				reconcileSection: (tipo, matrixIds, enqueue) =>
					indexer(of(tipo).vectors).reconcileSection(SECTION, matrixIds, enqueue),
			},
			queue,
			matrixIds: async (tipo) => {
				const ids = of(tipo).matrix;
				return ids === null ? null : async () => ids;
			},
		};
	}

	const refusingQueue: RagReconcileDeps['queue'] = {
		enqueueOrThrow: async (locator) => {
			if (locator.sectionId === 2) throw queueDown;
			return locator.sectionId >= 1; // id 0 addresses no record: nothing written
		},
	};

	test('applied counts only CONFIRMED markers; a refused write is detail.failed', async () => {
		const report = await reconcileRagSections(
			['zzrcna', 'zzrcnb'],
			deps({ zzrcna: { vectors: [3, 4, 5], matrix: [0, 1, 2, 3] } }, refusingQueue),
		);
		expect(report.drift).toBe(5);
		expect(report.applied).toBe(3);
		expect(report.deferred).toBeUndefined();
		expect(report.detail).toMatchObject({
			missing: 3,
			orphan: 2,
			enqueued: 3,
			failed: 1,
			unreadable: [],
			sections: {
				zzrcna: { missing: 3, orphan: 2 },
				zzrcnb: { missing: 0, orphan: 0, skipped: 'no matrix table' },
			},
		});
	});

	test('dry run: the corrections are listed, nothing is written or counted applied', async () => {
		const report = await reconcileRagSections(
			['zzrcna'],
			deps({ zzrcna: { vectors: [3], matrix: [1, 2] } }, null),
		);
		expect(report.applied).toBe(0);
		expect(report.drift).toBe(3);
		expect((report.detail.corrections as unknown[]).length).toBe(3);
	});

	test('one unreadable section: skipped under its code, the others still counted, the run DEFERRED', async () => {
		const report = await reconcileRagSections(
			['zzrcna', 'zzrcnb'],
			deps(
				{
					zzrcna: { vectors: [], matrix: [1, 3] },
					zzrcnb: { vectors: STORE_DOWN, matrix: [1, 2] },
				},
				{ enqueueOrThrow: async () => true },
			),
		);
		expect(report.applied).toBe(2);
		expect(report.deferred).toEqual({ reason: 'rag.store_unavailable' });
		expect(report.detail).toMatchObject({
			unreadable: ['zzrcnb'],
			sections: { zzrcnb: { missing: 0, orphan: 0, skipped: 'rag.store_unavailable' } },
		});
	});

	test('no section readable: the run FAILS with rag.store_unavailable — never "in sync"', async () => {
		await expect(
			reconcileRagSections(
				['zzrcna', 'zzrcnb'],
				deps(
					{
						zzrcna: { vectors: STORE_DOWN, matrix: [1] },
						zzrcnb: { vectors: STORE_DOWN, matrix: [2] },
					},
					{ enqueueOrThrow: async () => true },
				),
			),
		).rejects.toMatchObject({ code: 'rag.store_unavailable', cause: STORE_DOWN });
	});

	test('any other failure is not absorbed as a store outage', async () => {
		const matrixDown = new Error('matrix read failed');
		const failing = deps({}, null);
		failing.matrixIds = async () => async () => {
			throw matrixDown;
		};
		await expect(reconcileRagSections(['zzrcna'], failing)).rejects.toBe(matrixDown);
	});
});

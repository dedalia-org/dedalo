import { describe, expect, spyOn, test } from 'bun:test';
import { chunk } from '../../src/ai/rag/chunker.ts';
import { type OntologyPort, RagConfig } from '../../src/ai/rag/config.ts';
import type { EmbedDoc } from '../../src/ai/rag/embed_source.ts';
import { DeterministicHashProvider } from '../../src/ai/rag/embedding_provider.ts';
import { groupChunkHash, RagIndexer, type RagStore } from '../../src/ai/rag/indexer.ts';
import type { EmbeddingRow, RecordLocator } from '../../src/ai/rag/types.ts';

/**
 * Unit tests for the indexer's HASH-DIFF over GROUP documents (2026-07-22): an
 * unchanged doc must NOT call the embedding provider and must NOT be upserted
 * (stored source_hash matches); a changed doc re-embeds + upserts under the
 * `rag:<group>` storage key; an emptied doc prunes; a group REMOVED from the
 * descriptor is swept. Runs fully offline via fakes for the ontology, store,
 * provider and the resolveDocs seam.
 */

const SECTION = 'dd_rt';
const GROUP = 'default';
const STORAGE_TIPO = `rag:${GROUP}`;
const CONTRIBUTORS: EmbedDoc['contributors'] = [
	{ componentTipo: 'c_text1', sectionTipos: [SECTION], gated: [], targetRecords: [] },
];
const TITLE = 'Test Record';

const CARD_GROUP = {
	id: GROUP,
	ddo_map: [{ tipo: 'c_text1', section_tipo: 'self', mode: 'list' }],
};

function fakeOntology(sectionMapRag: Record<string, unknown> | null): OntologyPort {
	return {
		getProperties: async () => null,
		getModelByTipo: async (t: string) => (t === SECTION ? 'section' : 'component_input_text'),
		getTranslatable: async () => false,
		getSectionMapRag: async (t: string) => (t === SECTION ? sectionMapRag : null),
	};
}

/** A store double recording upserts + stale-deletes; diffHashes is scriptable. */
class FakeStore implements RagStore {
	upserts: EmbeddingRow[][] = [];
	staleCalls: Array<{ componentTipo: string; lang: string; validCount: number }> = [];
	modalityDeletes: string[] = [];
	hashes = new Map<string, string>();
	sectionIds: number[] = [];
	recordDeleted = false;

	async diffHashes(): Promise<Map<string, string>> {
		return new Map(this.hashes);
	}
	async upsertEmbeddingRows(rows: EmbeddingRow[]): Promise<void> {
		this.upserts.push(rows);
	}
	async deleteStale(
		_locator: RecordLocator,
		componentTipo: string,
		lang: string,
		_model: string,
		validCount: number,
	): Promise<number> {
		this.staleCalls.push({ componentTipo, lang, validCount });
		return 0;
	}
	async deleteRecordModality(_locator: RecordLocator, modality: string): Promise<void> {
		this.modalityDeletes.push(modality);
	}
	async deleteRecord(): Promise<void> {
		this.recordDeleted = true;
	}
	async listSectionIds(): Promise<number[]> {
		return this.sectionIds;
	}
	/** Null = the same ids the store holds. */
	indexedTextIds: number[] | null = null;
	async listIndexedTextIds(): Promise<number[]> {
		return this.indexedTextIds ?? this.sectionIds;
	}
	emptyMarks: boolean[] = [];
	waits: (readonly RecordLocator[])[] = [];
	async setRecordEmpty(
		_locator: RecordLocator,
		_model: string,
		empty: boolean,
		waitsOn: readonly RecordLocator[] = [],
	): Promise<void> {
		this.waits.push(waitsOn);
		this.emptyMarks.push(empty);
	}
}

/** A provider that counts embed() calls (to assert the skip-unchanged path). */
class SpyProvider extends DeterministicHashProvider {
	embedCalls = 0;
	override async embed(texts: string[]): Promise<number[][]> {
		this.embedCalls += 1;
		return super.embed(texts);
	}
}

/** Build an indexer whose resolveDocs returns the given per-record doc texts. */
function buildIndexer(store: FakeStore, provider: SpyProvider, values: Map<number, string>) {
	const ontology = fakeOntology({ embed: [CARD_GROUP] });
	return new RagIndexer({
		ontology,
		config: new RagConfig(ontology),
		store,
		provider,
		langs: [],
		nolan: 'lg-nolan',
		resolveDocs: async ({ sectionId }): Promise<EmbedDoc[]> => {
			const text = values.get(sectionId) ?? '';
			if (text === '') return [];
			return [
				{
					group: GROUP,
					lang: 'lg-nolan',
					text,
					contributors: CONTRIBUTORS,
				},
			];
		},
		recordTitle: async () => TITLE,
	});
}

/** The stored hashes the indexer WOULD write for a text (to pre-seed diffHashes). */
function hashesFor(text: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const c of chunk(text, { documentTitle: TITLE })) {
		out.set(`${STORAGE_TIPO}|lg-nolan|${c.chunkIndex}`, groupChunkHash(c.sourceHash, CONTRIBUTORS));
	}
	return out;
}

describe('RagIndexer group hash-diff', () => {
	test('UNCHANGED doc: no embed call, no upsert (skip via matching source_hash)', async () => {
		const text = 'A short record about a Roman silver denarius coin.';
		const store = new FakeStore();
		store.hashes = hashesFor(text); // stored hashes already match
		const provider = new SpyProvider(64);
		const indexer = buildIndexer(store, provider, new Map([[10, text]]));

		const ok = await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 10 });
		expect(ok).toBe(true);
		expect(provider.embedCalls).toBe(0); // nothing changed → no provider call
		expect(store.upserts.length).toBe(0); // no upsert
		expect(store.staleCalls.length).toBe(1); // stale-prune still runs (idempotent)
	});

	test('a record that could not be READ is retried, and nothing it stores is pruned (RCZ-175)', async () => {
		const store = new FakeStore();
		store.hashes = hashesFor('what the store holds');
		const ontology = fakeOntology({ embed: [CARD_GROUP] });
		const indexer = new RagIndexer({
			ontology,
			config: new RagConfig(ontology),
			store,
			provider: new SpyProvider(64),
			langs: [],
			nolan: 'lg-nolan',
			resolveDocs: async () => {
				throw new Error('Connection closed');
			},
			recordTitle: async () => TITLE,
		});
		const logged = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			expect(await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 10 })).toBe(false);
			expect(logged.mock.calls).toHaveLength(1); // once, with the record and the cause
			expect(String(logged.mock.calls[0]?.[0])).toContain(`${SECTION}/10`);
			expect(String(logged.mock.calls[0]?.[1])).toContain('Connection closed');
		} finally {
			logged.mockRestore();
		}
		expect(store.staleCalls.length + store.modalityDeletes.length + store.upserts.length).toBe(0);
		expect(store.recordDeleted).toBe(false);
	});

	// RCY-087: WHO fed the text is part of what the ACL reads, so a changed
	// contributor record must rewrite the row even when the text is the same.
	// The stored hashes are built from OTHER contributors (or are a pre-law
	// plain text hash) — a hash blind to contributors would match and skip.
	for (const [name, storedHash] of [
		[
			'contributors gained a gated pair',
			(sourceHash: string) =>
				groupChunkHash(sourceHash, [
					{
						componentTipo: 'c_text1',
						sectionTipos: [SECTION],
						gated: [{ sectionTipo: 'test2', componentTipo: 'test90' }],
						targetRecords: [],
					},
				]),
		],
		[
			'contributors fed from another section',
			(sourceHash: string) =>
				groupChunkHash(sourceHash, [
					{ componentTipo: 'c_text1', sectionTipos: ['test2'], gated: [], targetRecords: [] },
				]),
		],
		[
			'a row stored before the contributor law (plain text hash)',
			(sourceHash: string) => sourceHash,
		],
	] as const) {
		test(`SAME text, ${name}: re-embedded and rewritten`, async () => {
			const text = 'A short record about a Roman silver denarius coin.';
			const store = new FakeStore();
			for (const c of chunk(text, { documentTitle: TITLE })) {
				store.hashes.set(`${STORAGE_TIPO}|lg-nolan|${c.chunkIndex}`, storedHash(c.sourceHash));
			}
			const provider = new SpyProvider(64);
			const indexer = buildIndexer(store, provider, new Map([[10, text]]));
			expect(await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 10 })).toBe(true);
			expect(provider.embedCalls).toBe(1);
			expect(store.upserts.length).toBe(1);
			expect(store.upserts[0]!.length).toBe(store.hashes.size);
		});
	}

	// RCY-241: a failed embed must leave the stored group EXACTLY as it was —
	// before the fix the doc's key fell out of liveKeys and the orphan sweep
	// deleted every stored chunk of it (validCount 0).
	for (const [name, broken] of [
		['an empty batch (transport failure / timeout / non-2xx)', async () => []],
		['a holey batch', async (texts: string[]) => texts.map(() => [] as number[])],
	] as const) {
		test(`EMBED FAILURE (${name}): nothing written, NOTHING pruned, retried`, async () => {
			const stored = 'An earlier version of the record about a Roman silver denarius coin.';
			const edited = 'The EDITED record about a Roman silver denarius coin, now longer.';
			const store = new FakeStore();
			store.hashes = hashesFor(stored); // the group is in the store
			const provider = new SpyProvider(64);
			provider.embed = broken as never;
			const indexer = buildIndexer(store, provider, new Map([[10, edited]]));

			const ok = await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 10 });
			expect(ok).toBe(false); // the queue retries the record
			expect(store.upserts).toEqual([]);
			expect(store.staleCalls).toEqual([]); // the stored chunks survive
		});
	}

	test('CHANGED doc: re-embeds and upserts under the rag:<group> storage key', async () => {
		const text = 'A short record about a Roman silver denarius coin.';
		const store = new FakeStore(); // empty stored hashes → everything is "changed"
		const provider = new SpyProvider(64);
		const indexer = buildIndexer(store, provider, new Map([[10, text]]));

		const ok = await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 10 });
		expect(ok).toBe(true);
		expect(provider.embedCalls).toBe(1);
		expect(store.upserts.length).toBe(1);
		expect(store.upserts[0]!.length).toBeGreaterThanOrEqual(1);
		const row = store.upserts[0]![0]!;
		expect(row.sectionTipo).toBe(SECTION);
		expect(row.sectionId).toBe(10);
		expect(row.componentTipo).toBe(STORAGE_TIPO);
		expect(row.modality).toBe('text');
		expect(row.embedding.length).toBe(64);
		// contributors ride on every chunk's meta (the ask-path egress input)
		expect((row.chunkMeta as { contributors: unknown }).contributors).toEqual(CONTRIBUTORS);
	});

	test('EMPTIED doc: no upsert, no embed (record had no embeddable text)', async () => {
		const store = new FakeStore();
		const provider = new SpyProvider(64);
		const indexer = buildIndexer(store, provider, new Map([[10, '']]));

		const ok = await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 10 });
		expect(ok).toBe(true);
		expect(store.upserts.length).toBe(0);
		expect(provider.embedCalls).toBe(0);
	});

	test('REMOVED/RENAMED group: stored chunks under the old key are swept', async () => {
		const text = 'A short record about a Roman silver denarius coin.';
		const store = new FakeStore();
		// The store still holds chunks of a group the descriptor no longer names…
		store.hashes = new Map([['rag:oldgroup|lg-nolan|0', 'deadbeef']]);
		const provider = new SpyProvider(64);
		const indexer = buildIndexer(store, provider, new Map([[10, text]]));

		const ok = await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 10 });
		expect(ok).toBe(true);
		// …and the orphan sweep prunes them (validCount 0 removes all).
		expect(store.staleCalls).toContainEqual({
			componentTipo: 'rag:oldgroup',
			lang: 'lg-nolan',
			validCount: 0,
		});
	});

	test('NO descriptor (no groups) → clears prior text vectors (deleteRecordModality)', async () => {
		const ontology = fakeOntology(null); // no section_map rag scope
		const store = new FakeStore();
		const provider = new SpyProvider(64);
		const indexer = new RagIndexer({
			ontology,
			config: new RagConfig(ontology),
			store,
			provider,
			langs: [],
			nolan: 'lg-nolan',
			resolveDocs: async () => [],
			recordTitle: async () => '',
		});
		const ok = await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 10 });
		expect(ok).toBe(true);
		expect(provider.embedCalls).toBe(0);
		expect(store.upserts.length).toBe(0);
		expect(store.modalityDeletes).toEqual(['text']);
	});

	test('deleteRecord removes a record vectors (true)', async () => {
		const store = new FakeStore();
		const provider = new SpyProvider(64);
		const indexer = buildIndexer(store, provider, new Map());
		const ok = await indexer.deleteRecord({ sectionTipo: SECTION, sectionId: 10 });
		expect(ok).toBe(true);
		expect(store.recordDeleted).toBe(true);
	});

	test('reconcileSection enqueues matrix-only as index, vector-only as delete', async () => {
		const store = new FakeStore();
		store.sectionIds = [2, 3]; // vector ids
		const provider = new SpyProvider(64);
		const indexer = buildIndexer(store, provider, new Map());

		const enqueued: Array<{ id: number; op: string }> = [];
		const out = await indexer.reconcileSection(
			SECTION,
			async () => [1, 2], // matrix ids
			async (loc, op) => {
				enqueued.push({ id: loc.sectionId, op });
				return true;
			},
		);
		// matrix-only {1} → index ; vector-only {3} → delete ; {2} in both → nothing
		expect(out).toEqual({ missing: 1, orphan: 1, enqueued: 2, failed: 0, firstFailure: null });
		expect(enqueued).toContainEqual({ id: 1, op: 'index' });
		expect(enqueued).toContainEqual({ id: 3, op: 'delete' });
		expect(enqueued.find((e) => e.id === 2)).toBeUndefined();
	});
});

describe('an opt-in question that could not be read (RDA-400)', () => {
	test('is retried and prunes NOTHING; before, the record lost its vectors', async () => {
		const store = new FakeStore();
		const failing: OntologyPort = {
			...fakeOntology(null),
			getSectionMapRag: async () => {
				throw new Error('Connection closed');
			},
		};
		const indexer = new RagIndexer({
			ontology: failing,
			config: new RagConfig(failing),
			store,
			provider: new SpyProvider(8),
			langs: [],
			nolan: 'lg-nolan',
			resolveDocs: async () => [],
			recordTitle: async () => '',
		});
		expect(await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 10 })).toBe(false);
		expect(store.modalityDeletes).toEqual([]);
		expect(store.staleCalls).toEqual([]);
	});
});

describe('a record with nothing to embed is INDEXED, not missing (RDA-564)', () => {
	test('a finished pass states it; a pass that stored text clears it; a failed one says nothing', async () => {
		const store = new FakeStore();
		const provider = new SpyProvider(64);
		const indexer = buildIndexer(store, provider, new Map([[11, 'A bronze coin.']]));
		await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 10 });
		await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 11 });
		expect(store.emptyMarks).toEqual([true, false]);
		provider.embed = async () => [];
		expect(await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 11 })).toBe(false);
		expect(store.emptyMarks).toEqual([true, false]);
	});

	test('what an unstored document was read through is kept beside the mark (RDA-832)', async () => {
		const term = { sectionTipo: 'test1', sectionId: 5 };
		const read = { sectionTipo: 'test1', sectionId: 6 };
		const store = new FakeStore();
		const ontology = fakeOntology({ embed: [CARD_GROUP] });
		const doc = (lang: string, text: string, dependsOn: RecordLocator[]): EmbedDoc => ({
			group: GROUP,
			lang,
			text,
			contributors: [],
			dependsOn,
		});
		const indexer = new RagIndexer({
			ontology,
			config: new RagConfig(ontology),
			store,
			provider: new SpyProvider(64),
			langs: [],
			nolan: 'lg-nolan',
			// one language has text, the other waits for the term's translation
			resolveDocs: async () => [doc('lg-eng', 'A coin.', [read]), doc('lg-spa', '', [term, read])],
			recordTitle: async () => TITLE,
		});
		expect(await indexer.indexRecord({ sectionTipo: SECTION, sectionId: 10 })).toBe(true);
		expect(store.emptyMarks).toEqual([false]);
		expect(store.waits).toEqual([[term, read]]);
	});

	test('a record born and indexed while the stores are read is no orphan (RDA-1766)', async () => {
		const store = new FakeStore();
		const matrix = [1];
		store.listSectionIds = async () => {
			matrix.push(2); // created and indexed by the cron drain at this moment
			return [1, 2];
		};
		const asked: string[] = [];
		await buildIndexer(store, new SpyProvider(8), new Map()).reconcileSection(
			SECTION,
			async () => [...matrix],
			async (locator, op) => {
				asked.push(`${op} ${locator.sectionId}`);
				return true;
			},
		);
		expect(asked.filter((marker) => marker.startsWith('delete'))).toEqual([]);
	});

	test('missing = text not indexed by the active model; orphan = anything stored without a record', async () => {
		const store = new FakeStore();
		store.sectionIds = [1, 2, 9]; // 2: image row only · 9: a deleted record
		store.indexedTextIds = [1, 3]; // 3: nothing to embed
		const asked: string[] = [];
		await buildIndexer(store, new SpyProvider(8), new Map()).reconcileSection(
			SECTION,
			async () => [1, 2, 3],
			async (locator, op) => {
				asked.push(`${op} ${locator.sectionId}`);
				return true;
			},
		);
		expect(asked).toEqual(['index 2', 'delete 9']);
	});
});

describe('groupChunkHash: what the row stores beside its text (RDA-463/547)', () => {
	test('another timecode, page or dependency over the same words is another row', () => {
		const at = (meta: object, dependsOn: EmbedDoc['dependsOn'] = []) =>
			groupChunkHash('text', CONTRIBUTORS, { meta: meta as never, dependsOn });
		const keys = [
			at({}),
			at({ tcIn: '00:00:10' }),
			at({ page: 4 }),
			at({}, [{ sectionTipo: SECTION, sectionId: 7 }]),
		];
		expect(new Set(keys).size).toBe(keys.length);
	});
});

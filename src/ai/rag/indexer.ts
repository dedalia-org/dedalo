/**
 * Full-record RAG indexer — TEXT and IMAGE halves. indexRecord(locator) runs
 * both, independently (indexRecordText, indexRecordImages: the record succeeds
 * only when both do, so either failing keeps the queue marker). Text: since
 * 2026-07-22 extraction is GROUP-based — the section_map `rag.embed` descriptor
 * (config.ts) names ddo_map GROUPS, and embed_source.ts resolves each into ONE
 * composite document per (group, lang) through the read path's request_config
 * machinery (deep relation resolution included), under the system index-time
 * context. Images: one vector per declared media component, in the multimodal
 * model's own partition (image_source.ts; see indexRecordImages).
 *
 * The TEXT half (indexRecordText):
 *   1. gate on the section's descriptor (RagConfig.getEmbedGroups — virtual-aware),
 *   2. RESOLVE each group's per-lang document (embed_source.resolveEmbedDocs),
 *   3. chunk (structure-aware semantic; chunker.ts) under the group's config,
 *   4. hash-diff against the stored source_hash — skip unchanged chunks,
 *   5. embed only the changed chunks (injected provider; on failure the group's
 *      stored chunks are kept whole — write nothing, prune nothing — RCY-241),
 *   6. atomic upsert (store.upsertEmbeddingRows), then prune stale tails AND
 *      whole groups the descriptor no longer declares.
 *
 * Chunks store component_tipo = `rag:<group>` (the facet unit retrieval's group
 * filter and record-level ACL key on) and chunk_meta.contributors (which
 * components/sections fed the doc — the ask-path egress input).
 *
 * All failures are SOFT: a read/embed/store error returns false so the queue
 * retries, and the stored vectors of what could not be read or embedded stay
 * (RCY-241, RCZ-175: "could not read" is never "no content" — read_failure.ts);
 * nothing throws into the caller. No module-global mutable state — every
 * dependency is injected; `buildRagIndexer()` wires the production defaults.
 */

import { createHash } from 'node:crypto';
import { config } from '../../config/config.ts';
import { readString } from '../../config/readers.ts';
import { incrementCounter } from '../../core/api/counter_store.ts';
import {
	isDedaloError,
	type Readout,
	readOk,
	readUnavailable,
	readValueOrThrow,
	specOf,
} from '../../core/errors/index.ts';
import { reportDegraded } from '../../core/errors/swallow.ts';
import { getTermByTipo } from '../../core/ontology/resolver.ts';
import {
	CLOSED_EGRESS_POLICY,
	defaultRagEgressEnv,
	type EgressPolicy,
	egressDecision,
	imageEgressPolicy,
	ragEgressPolicy,
} from '../egress_decision.ts';
import { type Chunk, type ChunkMeta, type ChunkOpts, chunk } from './chunker.ts';
import {
	type ComponentRagConfig,
	defaultOntologyPort,
	type OntologyPort,
	RAG_GROUP_PREFIX,
	RagConfig,
	type RagEmbedGroup,
} from './config.ts';
import { type EmbedDoc, type ResolveEmbedDocsInput, resolveEmbedDocs } from './embed_source.ts';
import { type EmbeddingProvider, getEmbeddingProvider } from './embedding_provider.ts';
import {
	buildImageContextSummary,
	type ExtractedImage,
	extractImageForEmbedding,
	type ImageContextSummary,
	imageSourceHash,
} from './image_source.ts';
import {
	buildMultimodalProvider,
	isMediaEnabled,
	multimodalConfigFromEnv,
} from './multimodal_config.ts';
import type { MultimodalEmbeddingProvider } from './multimodal_embedding_provider.ts';
import type { EmbeddingRow, RecordLocator } from './types.ts';
import {
	deleteRecordModality,
	deleteStale,
	diffHashes,
	listDependentRecords,
	listIndexedTextIds,
	listSectionIds,
	setRecordEmpty,
	deleteRecord as storeDeleteRecord,
	upsertEmbeddingRows,
} from './vector_store.ts';

/** Rows one page of dependents reads. */
const DEPENDENTS_PAGE = 500;

/** The vector-store surface the indexer needs (injectable for unit tests). */
export interface RagStore {
	diffHashes(
		locator: RecordLocator,
		model: string,
		modality?: string,
	): Promise<Map<string, string>>;
	upsertEmbeddingRows(rows: EmbeddingRow[]): Promise<void>;
	deleteStale(
		locator: RecordLocator,
		componentTipo: string,
		lang: string,
		model: string,
		validCount: number,
		modality?: string,
	): Promise<number>;
	deleteRecordModality(locator: RecordLocator, modality: string): Promise<void>;
	deleteRecord(locator: RecordLocator): Promise<void>;
	listSectionIds(sectionTipo: string): Promise<number[]>;
	/** The ids whose text the active model indexed, "nothing to embed" included (RDA-564). */
	listIndexedTextIds(sectionTipo: string, model: string): Promise<number[]>;
	/** Record whether a finished text pass stored nothing, and what its unstored documents wait on. */
	setRecordEmpty(
		locator: RecordLocator,
		model: string,
		empty: boolean,
		waitsOn?: readonly RecordLocator[],
	): Promise<void>;
}

export interface RagIndexerDeps {
	config: RagConfig;
	provider: EmbeddingProvider;
	ontology: OntologyPort;
	store: RagStore;
	/** Data langs a lang-sensitive group resolves in. */
	langs: readonly string[];
	/** No-lang code for lang-independent groups (DEDALO_DATA_NOLAN). */
	nolan: string;
	/**
	 * Resolve the record's embed documents (embed_source.resolveEmbedDocs in
	 * production — the ddo_map/system-scope resolution seam; a stub in tests).
	 */
	resolveDocs: (input: ResolveEmbedDocsInput) => Promise<EmbedDoc[]>;
	/** Best-effort record display label for the chunker's contextual header. */
	recordTitle: (sectionTipo: string, lang: string) => Promise<string>;
	/**
	 * The institution's egress statement for TEXT (the never-egress list + the RAG
	 * external opt-in), judged by egress_decision before EVERY embed call that would
	 * hand repository text to an off-premises embedder (audit P1-1). Absent ⇒ the
	 * closed policy: no list, no opt-in — an off-premises embedder receives nothing.
	 */
	egressPolicy?: EgressPolicy;
	/**
	 * The IMAGE half. Absent when media indexing is switched off, in which case
	 * the image pass is a no-op that touches nothing. Injected (rather than read
	 * from env here) so the indexer stays env-free and unit-testable.
	 */
	image?: RagImageDeps;
}

/**
 * One read a pass depends on; null = it could not be read. The pass then answers a retryable
 * `false` and touches nothing stored: "declares none" and "no text" are answers, this is not
 * (RDA-400). The cause is reported here, because the queue marker keeps none.
 */
async function readForPass<T extends object>(
	locator: RecordLocator,
	read: () => Promise<T>,
): Promise<T | null> {
	try {
		return await read();
	} catch (error) {
		const record = `${locator.sectionTipo}/${locator.sectionId}`;
		reportDegraded('rag', 'indexer.record_read', error, { record });
		return null;
	}
}

/** Everything the image pass needs, all injectable. */
export interface RagImageDeps {
	provider: MultimodalEmbeddingProvider;
	extract: (input: {
		componentTipo: string;
		sectionTipo: string;
		sectionId: number;
		maxPx: number;
	}) => Promise<ExtractedImage | null>;
	contextSummary: (input: {
		sectionTipo: string;
		sectionId: number;
		metadata: Record<string, string>;
		dataLang: string;
	}) => Promise<ImageContextSummary>;
	/** Longest-side cap for the encoder input. */
	maxPx: number;
	/**
	 * The institution's egress statement for IMAGES: the never-egress section list
	 * and DEDALO_RAG_IMAGE_EGRESS_POLICY as the opt-in (egress_decision.imageEgressPolicy).
	 */
	egressPolicy: EgressPolicy;
}

export class RagIndexer {
	constructor(private readonly deps: RagIndexerDeps) {}

	/**
	 * Index one record: text and images are INDEPENDENT halves, both always
	 * attempted, and the record only succeeds when both do. A failing image
	 * embedder must not stop text from converging, and vice versa — but either
	 * failing must keep the queue marker so the record is retried.
	 */
	async indexRecord(locator: RecordLocator): Promise<boolean> {
		// A half that THROWS (a non-retryable store refusal, audit P3-22) does not stop
		// the other half: it is held, the other half runs, then it is thrown to the drain.
		let thrown: { error: unknown } | null = null;
		const hold = (error: unknown): false => {
			thrown ??= { error };
			return false;
		};
		const textOk = await this.indexRecordText(locator).catch(hold);
		const imageOk = await this.indexRecordImages(locator).catch(hold);
		if (thrown !== null) throw (thrown as { error: unknown }).error;
		return textOk && imageOk;
	}

	/**
	 * Index one record's IMAGES: one vector per declared media component, in the
	 * multimodal model's own partition. Returns true on success or a clean no-op,
	 * false on a RETRYABLE failure.
	 *
	 * Structurally the twin of {@link indexRecordText}: embed OUTSIDE any
	 * transaction, then one short flush. The two never collide because their
	 * models differ, and `model` is the partition key.
	 */
	async indexRecordImages(locator: RecordLocator): Promise<boolean> {
		if (locator.sectionId < 1 || locator.sectionTipo === '') return false;

		const image = this.deps.image;
		// Media off: leave whatever is stored alone. Toggling a feature flag must
		// never be a destructive operation on someone's index.
		if (image === undefined) return true;

		const optIn = await readForPass(locator, async () => ({
			declared: await this.deps.config.getContextImages(locator.sectionTipo),
			metadata: await this.deps.config.getContextMetadata(locator.sectionTipo),
		}));
		if (optIn === null) return false;
		const { declared, metadata } = optIn;
		if (declared.length === 0) {
			// Not opted in — or the descriptor lost its images. Converge by pruning.
			try {
				await this.deps.store.deleteRecordModality(locator, 'image');
				return true;
			} catch {
				return false;
			}
		}

		const model = image.provider.model();

		const current = await readForPass(locator, async () => ({
			existingHashes: await this.deps.store.diffHashes(locator, model, 'image'),
			context: await image.contextSummary({
				sectionTipo: locator.sectionTipo,
				sectionId: locator.sectionId,
				metadata,
				dataLang: this.deps.langs[0] ?? this.deps.nolan,
			}),
		}));
		if (current === null) return false;
		const { existingHashes, context } = current;

		// Phase 1: extract + embed (slow) OUTSIDE any transaction.
		const pendingUpserts: EmbeddingRow[] = [];
		const pendingStale: Array<[string, string, number]> = [];
		const liveKeys = new Set<string>();
		let embedFailure = false;

		for (const declaredImage of declared) {
			const componentTipo = declaredImage.tipo;
			const lang = this.deps.nolan; // an image has no language
			liveKeys.add(`${componentTipo}|${lang}`);

			let extracted: ExtractedImage | null;
			try {
				extracted = await image.extract({
					componentTipo,
					sectionTipo: locator.sectionTipo,
					sectionId: locator.sectionId,
					maxPx: image.maxPx,
				});
			} catch {
				// Could not READ the picture (logged by the extractor): the keepStored
				// rule — write nothing, prune nothing, the queue retries (RCZ-175).
				embedFailure = true;
				continue;
			}
			if (extracted === null) {
				// No picture — prune anything stored for it before. The
				// extractor logs the cases that are misconfiguration rather than
				// bad luck (master-only tier, non-image tipo, translatable media),
				// because this prune cannot distinguish them and must not be the
				// only trace a component left.
				pendingStale.push([componentTipo, lang, 0]);
				continue;
			}

			const sourceHash = imageSourceHash(extracted.bytesHash, context, {
				thumbPath: extracted.thumbPath,
				view: declaredImage.view ?? null,
			});
			const key = `${componentTipo}|${lang}|0`;
			if (existingHashes.get(key) === sourceHash) {
				// Unchanged: no provider call, no write — just keep it alive.
				pendingStale.push([componentTipo, lang, 1]);
				continue;
			}

			// Withheld (P1-1): nothing is sent. Only a CHANGED image reaches here, so the
			// stored vector no longer matches the record: prune it (deleting leaks nothing;
			// an opt-in re-index rebuilds it). An unchanged one was kept just above.
			if (!(await imageMayLeave(image, locator, this.deps.ontology))) {
				pendingStale.push([componentTipo, lang, 0]);
				continue;
			}
			const vectors = await image.provider.embedImage([extracted.base64]);
			const vector = vectors[0];
			if (vectors.length !== 1 || vector === undefined || vector.length === 0) {
				// The provider returns [] rather than a partial batch on any failure.
				embedFailure = true; // retry the record; write nothing, prune nothing
				continue;
			}

			pendingUpserts.push({
				sectionTipo: locator.sectionTipo,
				sectionId: locator.sectionId,
				componentTipo,
				lang,
				chunkIndex: 0, // one vector per image component
				provider: image.provider.provider(),
				model,
				dimension: vector.length,
				embedding: vector,
				sourceHash,
				// The only text an image row carries — the hybrid lexical leg.
				sourceText: context.text,
				tokenCount: null,
				modality: 'image',
				sourceKind: 'image_visual',
				egressClass: 'public',
				parentKey: `${locator.sectionTipo}_${locator.sectionId}`,
				// snake_case: these keys are read back by the retrieval and API
				// layers (chunk_meta.view; chunk_meta.thumb_path through
				// image_source.storedThumbUrl). The thumb is stored as its IDENTITY
				// (media-root-relative path), never as a URL: the URL is derived at
				// read on the current media web base (T2-D03-c).
				chunkMeta: {
					media_tipo: componentTipo,
					view: declaredImage.view ?? null,
					quality: extracted.quality,
					thumb_path: extracted.thumbPath,
					width: extracted.width,
					height: extracted.height,
					// RCD-08: the role components whose values wrote source_text, in
					// the group-chunk contributor shape — the ACL gate requires ≥1 on
					// each before the row (and so its context) reaches a caller.
					contributors: context.contributors,
					depends_on: context.dependsOn,
				},
			});
			pendingStale.push([componentTipo, lang, 1]);
		}

		// Orphan sweep: image components dropped from the descriptor.
		for (const storedKey of existingHashes.keys()) {
			const [ct, lg] = storedKey.split('|', 2) as [string, string];
			if (!liveKeys.has(`${ct}|${lg}`)) pendingStale.push([ct, lg, 0]);
		}

		if (pendingUpserts.length === 0 && pendingStale.length === 0) {
			return !embedFailure;
		}

		// Phase 2: flush.
		try {
			if (pendingUpserts.length > 0) {
				await this.deps.store.upsertEmbeddingRows(pendingUpserts);
			}
			for (const [ct, lg, cnt] of pendingStale) {
				await this.deps.store.deleteStale(locator, ct, lg, model, cnt, 'image');
			}
		} catch (error) {
			return storeWriteFailed(error);
		}

		return !embedFailure;
	}

	/**
	 * Index one record's text. Returns true on success (or a clean no-op when the
	 * section is not RAG-enabled), false on a RETRYABLE failure.
	 */
	async indexRecordText(locator: RecordLocator): Promise<boolean> {
		if (locator.sectionId < 1 || locator.sectionTipo === '') return false;

		const optIn = await readForPass(locator, async () => {
			const groups = await this.deps.config.getEmbedGroups(locator.sectionTipo);
			return { groups, chunkConfigs: await this.groupConfigs(locator.sectionTipo, groups) };
		});
		if (optIn === null) return false;
		const { groups, chunkConfigs } = optIn;
		if (groups.length === 0) {
			// Not opted in — or the descriptor was removed. Prune any prior text
			// vectors so an edited-out section converges (no-op when none exist).
			try {
				await this.deps.store.deleteRecordModality(locator, 'text');
				return true;
			} catch {
				return false;
			}
		}

		const model = this.deps.provider.model;

		const current = await readForPass(locator, async () => ({
			docs: await this.deps.resolveDocs({
				sectionTipo: locator.sectionTipo,
				sectionId: locator.sectionId,
				groups,
				langs: this.deps.langs,
				nolan: this.deps.nolan,
			}),
			existingHashes: await this.deps.store.diffHashes(locator, model, 'text'),
		}));
		if (current === null) return false;
		const { docs, existingHashes } = current;

		const documentTitle = await this.recordTitle(locator);

		// Phase 1: chunk + hash-diff + embed (slow) OUTSIDE any transaction.
		const pendingUpserts: EmbeddingRow[] = [];
		const pendingStale: Array<[string, string, number]> = []; // [componentTipo, lang, validCount]
		// Every (component_tipo|lang) this pass produced or pruned — the survivors.
		const liveKeys = new Set<string>();
		let embedFailure = false;

		for (const doc of docs) {
			const storageTipo = `${RAG_GROUP_PREFIX}${doc.group}`;
			const ragCfg = chunkConfigs.get(doc.group) ?? { embed: false };
			const chunks = chunk(doc.text, {
				...(ragCfg.chunk?.maxTokens !== undefined ? { maxTokens: ragCfg.chunk.maxTokens } : {}),
				...(ragCfg.chunk?.minTokens !== undefined ? { minTokens: ragCfg.chunk.minTokens } : {}),
				// the group's authored chunking mode/strategy (auto-detect when absent)
				...(ragCfg.mode !== undefined ? { mode: ragCfg.mode as ChunkOpts['mode'] } : {}),
				...(ragCfg.strategy !== undefined
					? { strategy: ragCfg.strategy as ChunkOpts['strategy'] }
					: {}),
				documentTitle,
			});

			if (chunks.length === 0) {
				// doc became empty → prune all chunks for this group/lang
				pendingStale.push([storageTipo, doc.lang, 0]);
				liveKeys.add(`${storageTipo}|${doc.lang}`);
				continue;
			}

			// determine which chunks changed (hash differs from stored). The stored
			// hash covers the chunk text AND the doc's contributors (RCY-087): the
			// ACL reads them from chunk_meta, so a changed record of WHO fed the
			// text must rewrite the row even when the text is unchanged.
			const storedHash = (c: Chunk) =>
				groupChunkHash(c.sourceHash, doc.contributors, {
					meta: c.chunkMeta,
					dependsOn: doc.dependsOn,
				});
			const toEmbedIdx: number[] = [];
			for (let i = 0; i < chunks.length; i++) {
				const c = chunks[i] as Chunk;
				const key = `${storageTipo}|${doc.lang}|${c.chunkIndex}`;
				if (existingHashes.get(key) === storedHash(c)) continue; // unchanged: skip
				toEmbedIdx.push(i);
			}

			if (toEmbedIdx.length > 0) {
				// A FAILED embed keeps the stored group exactly as it was (RCY-241):
				// its key stays live, so the orphan sweep below does not read it as a
				// removed facet and delete every stored chunk — write nothing, prune
				// nothing, the queue retries (the image half's rule).
				const keepStored = () => liveKeys.add(`${storageTipo}|${doc.lang}`);
				// Withheld (P1-1): nothing sent; this CHANGED group no longer matches the record, so
				// prune it (leaks nothing). An unchanged one never gets here: a toggle prunes nothing.
				if (!(await this.textMayLeave(locator, doc))) {
					pendingStale.push([storageTipo, doc.lang, 0]);
					liveKeys.add(`${storageTipo}|${doc.lang}`);
					continue;
				}
				const embedTexts = toEmbedIdx.map((i) => (chunks[i] as Chunk).embedText);
				const vectors = await this.deps.provider.embed(embedTexts);
				if (vectors.length !== toEmbedIdx.length) {
					embedFailure = true; // do not write garbage; queue retries the record
					keepStored();
					continue;
				}
				const dimension = vectors[0]?.length ?? 0;
				// The COUNT matching is not enough: a provider can return a
				// right-length batch with a hole in it (a sidecar that partially
				// failed), and a hole reaching the store is not a bad vector but a
				// NULL one — it violates the embedding not-null constraint and takes
				// the whole record's flush down with it. Every vector must be a
				// full-width row or the record is retried.
				const usable = vectors.every(
					(vector) => Array.isArray(vector) && vector.length === dimension && dimension > 0,
				);
				if (!usable) {
					embedFailure = true;
					keepStored();
					continue;
				}
				for (let v = 0; v < toEmbedIdx.length; v++) {
					const c = chunks[toEmbedIdx[v] as number] as Chunk;
					pendingUpserts.push({
						sectionTipo: locator.sectionTipo,
						sectionId: locator.sectionId,
						componentTipo: storageTipo,
						lang: doc.lang,
						chunkIndex: c.chunkIndex,
						provider: this.deps.provider.name,
						model,
						dimension,
						embedding: vectors[v] as number[],
						sourceHash: storedHash(c),
						sourceText: c.text,
						tokenCount: c.tokenCount,
						modality: 'text',
						sourceKind: c.sourceKind,
						egressClass: 'public',
						parentKey: c.parentKey,
						// contributors ride on every chunk: which components and sections fed
						// this group's doc — the ask-path egress gate's input.
						chunkMeta: {
							...(c.chunkMeta as Record<string, unknown>),
							contributors: doc.contributors,
							depends_on: doc.dependsOn ?? [],
						},
					});
				}
			}

			pendingStale.push([storageTipo, doc.lang, chunks.length]);
			liveKeys.add(`${storageTipo}|${doc.lang}`);
		}

		// Orphan sweep: stored (component_tipo|lang) pairs this pass did NOT
		// produce — groups renamed/removed in the descriptor, langs dropped from
		// config, and any pre-group-era rows. Without this, editing the descriptor
		// would leave stale facets forever retrievable.
		pendingStale.push(...orphanPairs(existingHashes, liveKeys));

		const flushed = await this.flushText(locator, model, {
			upserts: pendingUpserts,
			stale: pendingStale,
			finished: !embedFailure,
			waitsOn: unstoredDependencies(docs, pendingStale),
		});
		return flushed === true && !embedFailure;
	}

	/** Write one record's text pass (embedding already done); null = retryable store failure. */
	private async flushText(
		locator: RecordLocator,
		model: string,
		pass: {
			upserts: EmbeddingRow[];
			stale: Array<[string, string, number]>;
			finished: boolean;
			waitsOn: RecordLocator[];
		},
	): Promise<true | null> {
		try {
			if (pass.upserts.length > 0) await this.deps.store.upsertEmbeddingRows(pass.upserts);
			for (const [ct, lg, cnt] of pass.stale) {
				await this.deps.store.deleteStale(locator, ct, lg, model, cnt, 'text');
			}
			// A pass that FINISHED with nothing stored says so, or the presence reconcile
			// would find the record "missing" for ever. A failed embed finished nothing.
			if (pass.finished) {
				const stored = pass.stale.some(([, , count]) => count > 0);
				await this.deps.store.setRecordEmpty(locator, model, !stored, pass.waitsOn);
			}
			return true;
		} catch (error) {
			// swallow:probe a refusal is rethrown; null = not stored, the queue backs off and retries
			storeWriteFailed(error);
			return null;
		}
	}

	/** Each group's chunking config, read before anything is judged from it. */
	private async groupConfigs(
		sectionTipo: string,
		groups: readonly RagEmbedGroup[],
	): Promise<Map<string, ComponentRagConfig>> {
		const out = new Map<string, ComponentRagConfig>();
		for (const group of groups) {
			out.set(group.id, await this.deps.config.getGroupRagConfig(sectionTipo, group.id));
		}
		return out;
	}

	/**
	 * THE EGRESS DECISION for one text document, before any byte of it leaves (P1-1):
	 * the host section AND every section whose text was resolved into it. Withheld is a
	 * POLICY outcome, not a failure — counted (`rag_index_egress_withheld`), never retried.
	 */
	private async textMayLeave(locator: RecordLocator, doc: EmbedDoc): Promise<boolean> {
		const policy = this.deps.egressPolicy ?? CLOSED_EGRESS_POLICY;
		const sections = await expandWithRealSections(
			docSections(locator.sectionTipo, doc),
			this.deps.ontology,
			policy.forbiddenSections.size > 0,
		);
		const verdict = egressDecision({
			egress: this.deps.provider.egress,
			content: { kind: 'records', sections },
			policy,
		});
		if (!verdict.allowed) incrementCounter('rag_index_egress_withheld');
		return verdict.allowed;
	}

	/** The records whose stored documents were resolved through `target`, one page (RDA-463). */
	async dependentsOf(target: RecordLocator, after: RecordLocator | null): Promise<RecordLocator[]> {
		return listDependentRecords(target, after, DEPENDENTS_PAGE);
	}

	/** Remove every vector for a record. Returns false on a retryable failure. */
	async deleteRecord(locator: RecordLocator): Promise<boolean> {
		return (await storeWritten(() => this.deps.store.deleteRecord(locator))) === true;
	}

	/**
	 * Reconcile a section: detect record-id PRESENCE drift between the matrix and
	 * the vector store and enqueue corrections. Ids whose text the ACTIVE model has not
	 * indexed → index (a record that had nothing to embed was indexed: RDA-564); ids the
	 * store holds in ANY model or modality without a matrix record → delete. The matrix id source is injected (no @dedalo/search coupling).
	 *
	 * Both reads are AUTHORITATIVE (they feed index and delete markers): a vector
	 * store that cannot be read is `rag.store_unavailable`, THROWN — never an empty
	 * id set, which made every matrix record "missing" and queued a full re-embed
	 * (audit P2-9). `enqueue` answers whether it WROTE a marker: only those count as
	 * `enqueued`; a marker write that throws counts as `failed` (its first error is
	 * returned for the report) and the sweep goes on — never "applied" on faith.
	 */
	async reconcileSection(
		sectionTipo: string,
		matrixIds: () => Promise<number[]>,
		enqueue: (locator: RecordLocator, op: RagCorrection) => Promise<boolean>,
	): Promise<ReconcileSectionOutcome> {
		const out: ReconcileSectionOutcome = {
			missing: 0,
			orphan: 0,
			enqueued: 0,
			failed: 0,
			firstFailure: null,
		};
		if (!(await this.deps.config.sectionIsRagEnabled(sectionTipo))) return out;

		const { store, provider } = this.deps;
		const storedSet = new Set(readValueOrThrow(await readVectorSectionIds(store, sectionTipo)));
		const indexedSet = new Set(
			readValueOrThrow(
				await readStore(() => store.listIndexedTextIds(sectionTipo, provider.model)),
			),
		);
		// The matrix LAST: a record born while the stores were read is then at worst indexed
		// once more, never an "orphan" whose vectors go (RDA-1766).
		const matrixSet = new Set(await matrixIds());
		for (const [sectionId, op] of presenceCorrections(matrixSet, indexedSet, storedSet)) {
			if (op === 'index') out.missing++;
			else out.orphan++;
			try {
				if (await enqueue({ sectionTipo, sectionId }, op)) out.enqueued++;
			} catch (error) {
				out.failed++;
				out.firstFailure ??= error;
			}
		}
		return out;
	}

	/** Best-effort record display label for the chunker's contextual header. */
	private async recordTitle(locator: RecordLocator): Promise<string> {
		try {
			return await this.deps.recordTitle(
				locator.sectionTipo,
				this.deps.langs[0] ?? this.deps.nolan,
			);
		} catch {
			return '';
		}
	}
}

/** Each record that a document this pass stored no row for was read through, once (RDA-832). */
function unstoredDependencies(
	docs: readonly EmbedDoc[],
	pruned: ReadonlyArray<readonly [string, string, number]>,
): RecordLocator[] {
	const empty = new Set(
		pruned.filter(([, , count]) => count === 0).map(([tipo, lang]) => `${tipo}|${lang}`),
	);
	const waitsOn = docs
		.filter((doc) => empty.has(`${RAG_GROUP_PREFIX}${doc.group}|${doc.lang}`))
		.flatMap((doc) => doc.dependsOn ?? []);
	return [...new Map(waitsOn.map((at) => [`${at.sectionTipo}|${at.sectionId}`, at])).values()];
}

/**
 * A failed vector-store write. One the registry marks NOT retryable
 * (`rag.dimension_mismatch`: the model's index was built for another vector width) is
 * THROWN to the drain, which parks the marker under its code for the operator — never
 * counted a transient failure and re-embedded on every pass (audit P3-22). Anything
 * else is a retryable `false`: the queue backs off and retries.
 */
function storeWriteFailed(error: unknown): false {
	if (isDedaloError(error) && !specOf(error.code).retryable) throw error;
	return false;
}

/** One vector-store write: true, or null for a failure worth a retry (a refusal is thrown). */
async function storeWritten(write: () => Promise<unknown>): Promise<true | null> {
	try {
		await write();
		return true;
	} catch (error) {
		// swallow:probe a refusal is rethrown; null = not written, the queue backs off and retries
		storeWriteFailed(error);
		return null;
	}
}

/** A presence correction: index a matrix-only record, delete a vector-only id. */
export type RagCorrection = 'index' | 'delete';

/** What one section's presence reconcile found and really queued (reconcileSection). */
export interface ReconcileSectionOutcome {
	/** Matrix records with no vector (an `index` correction each). */
	missing: number;
	/** Vector-only ids (a `delete` correction each). */
	orphan: number;
	/** Corrections whose marker was CONFIRMED written. */
	enqueued: number;
	/** Corrections whose marker write threw. */
	failed: number;
	/** The first of those errors, for the operator's report; null when none failed. */
	firstFailure: unknown;
}

/** Matrix ids whose text is not indexed → index, then stored ids with no record → delete. */
function presenceCorrections(
	matrixSet: ReadonlySet<number>,
	indexedSet: ReadonlySet<number>,
	storedSet: ReadonlySet<number>,
): Array<[number, RagCorrection]> {
	const index = [...matrixSet].filter((id) => !indexedSet.has(id));
	const orphans = [...storedSet].filter((id) => !matrixSet.has(id));
	return [
		...index.map((id): [number, RagCorrection] => [id, 'index']),
		...orphans.map((id): [number, RagCorrection] => [id, 'delete']),
	];
}

/**
 * AUTHORITATIVE READER (engineering/authoritative_readers.json): the ids of one section
 * that hold at least one vector. A store that cannot be read answers `unavailable`
 * carrying its error — never `[]`, which a presence reconcile reads as "no record is
 * indexed" (audit P2-9).
 */
export async function readVectorSectionIds(
	store: Pick<RagStore, 'listSectionIds'>,
	sectionTipo: string,
): Promise<Readout<number[]>> {
	return readStore(() => store.listSectionIds(sectionTipo));
}

/** One id read of the vector store, its outage answered as `rag.store_unavailable`. */
async function readStore(read: () => Promise<number[]>): Promise<Readout<number[]>> {
	try {
		return readOk(await read());
	} catch (error) {
		return readUnavailable('rag.store_unavailable', error);
	}
}

/**
 * The institution's egress decision for one record's images, applied where bytes would
 * actually leave the host — the provider's ADDRESS-derived locality, the record's section
 * against the never-egress list, the image opt-in. Withheld is counted, never retried.
 */
/**
 * Expand a section set with each virtual section's real backing section
 * (SEC7-029) so listing a real section on the never-egress list also blocks
 * every virtual sibling inheriting its section_map.
 */
async function tryResolveRealSection(
	ontology: OntologyPort,
	section: string,
): Promise<string | null> {
	try {
		return (await ontology.getRealSectionTipo?.(section)) ?? null;
	} catch (error) {
		// Unavailable ontology in pure unit tests: keep exact tipo.
		reportDegraded('rag', 'indexer.resolve_real_section', error);
		return null;
	}
}

async function expandWithRealSections(
	sections: Iterable<string>,
	ontology: OntologyPort,
	needed: boolean,
): Promise<Set<string>> {
	const out = new Set<string>(sections);
	if (!needed || ontology.getRealSectionTipo === undefined) return out;
	for (const section of [...out]) {
		const real = await tryResolveRealSection(ontology, section);
		if (real !== null && real !== '' && real !== section) out.add(real);
	}
	return out;
}

async function imageMayLeave(
	image: RagImageDeps,
	locator: RecordLocator,
	ontology: OntologyPort,
): Promise<boolean> {
	const sections = await expandWithRealSections(
		[locator.sectionTipo],
		ontology,
		image.egressPolicy.forbiddenSections.size > 0,
	);
	const verdict = egressDecision({
		egress: image.provider.egress(),
		content: { kind: 'records', sections },
		policy: image.egressPolicy,
	});
	if (!verdict.allowed) incrementCounter('rag_index_egress_withheld');
	return verdict.allowed;
}

/**
 * The stored (component_tipo|lang) pairs a pass did NOT produce, each as a prune-all
 * stale entry — the indexRecordText orphan sweep.
 */
function orphanPairs(
	existingHashes: ReadonlyMap<string, string>,
	liveKeys: ReadonlySet<string>,
): Array<[string, string, number]> {
	const orphanKeys = new Set<string>();
	for (const key of existingHashes.keys()) {
		const [ct, lg] = key.split('|', 2) as [string, string];
		const pairKey = `${ct}|${lg}`;
		if (!liveKeys.has(pairKey)) orphanKeys.add(pairKey);
	}
	return [...orphanKeys].map((pairKey) => {
		const [ct, lg] = pairKey.split('|', 2) as [string, string];
		return [ct, lg, 0];
	});
}

/**
 * Every section a group document's text came from: the host, each contributor's
 * sections, the sections of its declared nested ddos (RCY-087 `gated`), and those
 * whose terms it printed as its own text (`resolvedFrom`).
 */
export function docSections(hostSectionTipo: string, doc: EmbedDoc): Set<string> {
	const sections = new Set<string>([hostSectionTipo]);
	for (const contributor of doc.contributors) {
		for (const sectionTipo of contributor.sectionTipos) sections.add(sectionTipo);
		for (const pair of contributor.gated ?? []) sections.add(pair.sectionTipo);
		for (const sectionTipo of contributor.resolvedFrom ?? []) sections.add(sectionTipo);
	}
	return sections;
}

/** The production vector-store bundle (functional exports as one object). */
export function defaultRagStore(): RagStore {
	return {
		diffHashes,
		upsertEmbeddingRows,
		deleteStale,
		deleteRecordModality,
		deleteRecord: storeDeleteRecord,
		listSectionIds,
		listIndexedTextIds,
		setRecordEmpty,
	};
}

/**
 * Wire the production RagIndexer: ontology port + config over the resolver,
 * the ddo_map/system-scope resolution seam (embed_source), the
 * deterministic/env-selected embedder, and the live vector store. Data langs
 * and nolan come from config (env-overridable).
 */
export function buildRagIndexer(): RagIndexer {
	const ontology = defaultOntologyPort();
	// The SAME bug the rsc92 picker fix killed in core/resolve/component_data.ts (2026-07-09):
	// 'APPLICATION_LANGS' is not a key this engine has — nothing sets it, the installer never
	// writes it, and it is absent from every .env. The real UI-language key is
	// DEDALO_APPLICATION_LANGS and it is a JSON MAP, so a CSV split of it produces garbage.
	// The read therefore ALWAYS fell through to a hardcoded 'lg-spa,lg-cat,lg-eng' literal —
	// i.e. any install whose languages are not Spanish/Catalan/English was silently indexed
	// and searched in the wrong ones. These are DATA languages (they pair with DEDALO_DATA_NOLAN), so
	// they come from config, like every other language list (owner rule, 2026-07-09).
	const langs = config.menu.projectsDefaultLangs;
	const nolan = readString('DEDALO_DATA_NOLAN');
	const provider = getEmbeddingProvider();
	const egressPolicy = ragEgressPolicy(defaultRagEgressEnv());
	return new RagIndexer({
		config: new RagConfig(ontology),
		provider,
		ontology,
		store: defaultRagStore(),
		langs,
		nolan,
		resolveDocs: resolveEmbedDocs,
		recordTitle: async (sectionTipo, lang) => (await getTermByTipo(sectionTipo, lang)) ?? '',
		egressPolicy: withheldTextWarning(provider, egressPolicy),
		...(buildImageDeps() ?? {}),
	});
}

/**
 * The operator-visible trace of a STANDING withhold (the counter alone lives in the
 * process that indexed): an embedding service off the premises with the opt-in off
 * withholds every document, so the indexer says so once, where it is built.
 */
function withheldTextWarning(provider: EmbeddingProvider, policy: EgressPolicy): EgressPolicy {
	const verdict = egressDecision({
		egress: provider.egress,
		content: { kind: 'records', sections: [] },
		policy,
	});
	if (!verdict.allowed) {
		console.warn(
			`[rag] indexing: record text is WITHHELD from the embedding service — ${verdict.reason}. Set DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT=true if your institution allows it, or name an on-premises service by its address.`,
		);
	}
	return policy;
}

/**
 * The image half of the indexer, or nothing when media indexing is off. Spread
 * into the deps so a disabled install carries no image dependency at all rather
 * than a half-built one.
 */
function buildImageDeps(): { image: RagImageDeps } | null {
	if (!isMediaEnabled()) return null;
	const cfg = multimodalConfigFromEnv();

	let provider: MultimodalEmbeddingProvider;
	try {
		// Throws when the configured provider is external but the institution's
		// policy is local_only — a configuration error, stated loudly.
		provider = buildMultimodalProvider(cfg);
	} catch (error) {
		// Disable the IMAGE half only. A misconfigured image policy must not
		// stop text indexing: that would turn a narrow config mistake into a
		// silent, total loss of search.
		console.error(`[rag] image indexing disabled — ${String(error)}`);
		return null;
	}

	return {
		image: {
			provider,
			extract: extractImageForEmbedding,
			contextSummary: buildImageContextSummary,
			maxPx: cfg.imageMaxPx,
			// The institution's decision, not ours. Judged per record too: the
			// build-time assert only sees the CONFIGURED provider, and this is the
			// last gate before bytes are handed over — where a never-egress
			// section's photographs are withheld under allow_external.
			egressPolicy: imageEgressPolicy(
				ragEgressPolicy(defaultRagEgressEnv()).forbiddenSections,
				cfg.imageEgressPolicy,
			),
		},
	};
}

/**
 * The version of what a group chunk's chunk_meta records for the ACL (RCY-087:
 * `contributors[].gated`; SEC7-026/028: emitted own-config pairs + `targetRecords`).
 * gmeta_v3 (RDA-463/547): `depends_on`, and the position keys a passage is cited by.
 * Part of the stored hash, so a version bump re-indexes every group chunk on its
 * record's next pass; until then the gate withholds pre-v2 cross-section rows.
 */
export const GROUP_META_VERSION = 'gmeta_v3';

/**
 * A group chunk's stored staleness key: its text hash, the contributors the ACL reads, the
 * records it was resolved through, and where it stands in its source. A corrected timecode
 * with the same words must rewrite the row, or the citation would keep the old one.
 */
export function groupChunkHash(
	sourceHash: string,
	contributors: EmbedDoc['contributors'],
	stored: { meta?: ChunkMeta; dependsOn?: EmbedDoc['dependsOn'] } = {},
): string {
	const { tcIn = null, tcOut = null, page = null } = stored.meta ?? {};
	const row = [contributors, stored.dependsOn ?? [], [tcIn, tcOut, page]];
	return createHash('sha256')
		.update(`${GROUP_META_VERSION}|${sourceHash}|${JSON.stringify(row)}`)
		.digest('hex');
}

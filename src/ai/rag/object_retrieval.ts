/**
 * MULTIMODAL object-image retrieval (port of the image parts of
 * core/rag/class.retrieval.php; reference `src/ai/rag2/src/object_retrieval.ts`,
 * Brick 5), adapted to this branch's functional store + principal-based ACL.
 *
 *  findSimilarObjects — visual object similarity by the seed's STORED image vectors
 *    (no re-embedding): PER-VIEW RRF (each face is its own ranked list, so an object
 *    close on BOTH faces ranks higher), optional HYBRID lexical leg over the stored
 *    context summary, explicit ACL BEFORE any score is returned, near-dup floor, and
 *    best-per-object collapse.
 *  searchByTextImage — a TEXT query into the IMAGE space via the JOINT tower
 *    (embedTextForImageSearch → image ANN). No per-view, no hybrid.
 *
 * Dependencies are INJECTED (multimodal provider); the store + ACL are this branch's
 * functional modules. ACL is enforced per-record (a vector hit is never an oracle).
 */

import type { Principal } from '../../core/security/permissions.ts';
import { assertRagQueryBound, similarSeedLimit } from '../bounds.ts';
import { collapseToRecords, DEFAULT_ID_KEYS, fuse, tagScore } from './fusion.ts';
import { type CandidateWindow, gatedWindow, type RetrievalReport } from './gated_window.ts';
import type { MultimodalEmbeddingProvider } from './multimodal_embedding_provider.ts';
import { aclFilterCandidates, assertQueryVector, gateSeedVectors } from './retrieval.ts';
import type { Candidate, RecordLocator } from './types.ts';
import { getRecordVectors, lexicalQuery, queryDense } from './vector_store.ts';

export type SimilarityMode = 'visual' | 'hybrid';

export interface ObjectSearchScope {
	/** Sections to compare against (the compare scope). */
	sectionTipos?: string[];
	/** 'visual' (image only) or 'hybrid' (image + lexical-over-context). Default hybrid. */
	mode?: SimilarityMode;
	/** Restrict the query side to a single face (e.g. 'obverse'); null = all faces. */
	view?: string | null;
	topK?: number; // default 8
	/** Rows the FIRST window reads per list (gated_window.ts). Default max(40, topK*4). */
	candidates?: number;
	/** Near-dup floor on best visual similarity (1 - distance). null = no floor. */
	minSimilarity?: number | null;
	rrfK?: number; // default 60
	/** Filled by the run: whether the row ceiling cut the answer short. */
	report?: RetrievalReport;
}

/** Whether a candidate is a chunk of the seed itself. */
const isSeed = (locator: RecordLocator) => (h: Candidate) =>
	h.sectionTipo === locator.sectionTipo && h.sectionId === locator.sectionId;

/** Visual similarity of a hit (1 - cosine distance); 0 when only the lexical leg found it. */
const similarityOf = (h: Candidate): number => 1 - (h.distance ?? 1);

/** A distance-ordered list a wider window cannot improve: short, or already under the floor. */
function listExhausted(hits: Candidate[], window: number, floor: number | null): boolean {
	if (hits.length < window) return true;
	const last = hits[hits.length - 1];
	return floor !== null && last !== undefined && similarityOf(last) < floor;
}

const DEFAULT_TOP_K = 8;
const DEFAULT_RRF_K = 60;

export class ObjectRetrieval {
	constructor(private readonly multimodal: MultimodalEmbeddingProvider) {}

	/**
	 * Find objects visually similar to a seed record by its stored image vectors.
	 * Per-view RRF + optional hybrid lexical-over-context + ACL + near-dup collapse.
	 */
	async findSimilarObjects(
		principal: Principal,
		locator: RecordLocator,
		scope: ObjectSearchScope,
	): Promise<Candidate[]> {
		const model = this.multimodal.model();
		// The seed is gated BEFORE its vectors (or its context text, the hybrid
		// lexical query) are used — RCD-07, retrieval.ts gateSeedVectors. A seed
		// the caller may not read answers like an unindexed one: [].
		// The view is filtered IN the query, before its bound — a filter after
		// LIMIT would judge only the first vectors and miss a later-stored view.
		const selfVectors = await gateSeedVectors(
			principal,
			locator,
			await getRecordVectors(locator, model, {
				modality: 'image',
				...(scope.view ? { view: scope.view } : {}),
				limit: similarSeedLimit(),
			}),
		);
		if (selfVectors.length === 0) return [];

		const mode = scope.mode ?? 'hybrid';
		const sectionTipos = scope.sectionTipos ?? [];
		const topK = scope.topK ?? DEFAULT_TOP_K;
		const candidates = scope.candidates ?? Math.max(40, topK * 4);
		const minSimilarity = scope.minSimilarity ?? null;
		const rrfK = scope.rrfK ?? DEFAULT_RRF_K;
		const filters = { sectionTipos, modality: 'image', maxDistance: null };
		const contextSummary = selfVectors.find((v) => v.sourceText !== '')?.sourceText ?? '';
		const seeds = selfVectors.filter((v) => v.embedding.length > 0);
		const useContext = mode === 'hybrid' && contextSummary !== '';
		const notSeed = (h: Candidate) => !isSeed(locator)(h);

		const readWindow = async (window: number): Promise<CandidateWindow> => {
			// PER-VIEW: one ranked list per self image (obverse+reverse both contribute).
			const visual: Candidate[][] = [];
			for (const seed of seeds) {
				visual.push(await queryDense(model, seed.embedding, window, filters));
			}
			const visualDone = visual.every((hits) => listExhausted(hits, window, minSimilarity));
			const lists = visual.map((hits) => hits.filter(notSeed)).filter((hits) => hits.length > 0);
			if (lists.length === 0) return { candidates: [], exhausted: visualDone };
			// HYBRID: a lexical leg over the stored context summary (typology/material/period).
			// Under a similarity floor it only re-ranks: a hit it alone finds has no distance.
			let contextDone = true;
			if (useContext) {
				const lex = await lexicalQuery(contextSummary, window, {
					sectionTipos,
					modality: 'image',
					model,
				});
				contextDone = minSimilarity !== null || lex.length < window;
				const others = lex.filter(notSeed);
				if (others.length > 0) lists.push(others);
			}
			const fused =
				lists.length > 1 ? fuse(lists, DEFAULT_ID_KEYS, rrfK) : tagScore(lists[0] as Candidate[]);
			return {
				candidates:
					minSimilarity === null ? fused : fused.filter((h) => similarityOf(h) >= minSimilarity),
				exhausted: visualDone && contextDone,
			};
		};
		return gatedWindow({
			firstWindow: candidates,
			readWindow,
			gate: (window) => readableObjects(principal, window, topK),
			limit: topK,
			...(scope.report === undefined ? {} : { report: scope.report }),
		});
	}

	/**
	 * Text → image search via the JOINT text tower: embed the query with
	 * embedTextForImageSearch, ANN over the image partition, ACL, collapse.
	 */
	async searchByTextImage(
		principal: Principal,
		query: string,
		scope: ObjectSearchScope,
	): Promise<Candidate[]> {
		const trimmed = query.trim();
		if (trimmed === '') return [];
		assertRagQueryBound(trimmed);
		const model = this.multimodal.model();
		// The SAME refusal as the text leg (RCY-408): an encoder that answered
		// nothing, or a zero-width / non-finite row, is `rag.embedding_unavailable`
		// — never an empty result a curator reads as "nothing matched", never an
		// opaque pgvector dimension error.
		const queryVector = assertQueryVector(
			await this.multimodal.embedTextForImageSearch([trimmed]),
			this.multimodal.dimension() ?? 0,
		);

		const topK = scope.topK ?? DEFAULT_TOP_K;
		const candidates = scope.candidates ?? Math.max(40, topK * 4);
		const filters = {
			sectionTipos: scope.sectionTipos ?? [],
			modality: 'image',
			maxDistance: null,
		};
		return gatedWindow({
			firstWindow: candidates,
			readWindow: async (window) => {
				const hits = await queryDense(model, queryVector, window, filters);
				return { candidates: tagScore(hits), exhausted: hits.length < window };
			},
			gate: (window) => readableObjects(principal, window, topK),
			limit: topK,
			...(scope.report === undefined ? {} : { report: scope.report }),
		});
	}
}

/** The readable objects of one window, best first: ACL per chunk, THEN one row per object. */
async function readableObjects(
	principal: Principal,
	candidates: Candidate[],
	topK: number,
): Promise<Candidate[]> {
	const accessible = await aclFilterCandidates(principal, candidates);
	const scoreKey = accessible.some((p) => p.rrfScore !== undefined) ? 'rrfScore' : 'score';
	return collapseToRecords(accessible, scoreKey).slice(0, topK);
}

/**
 * ACL-GATED hybrid retrieval (spec §8; DoD: "AI tools denied exactly where
 * humans are denied").
 *
 * INDEXING lives in indexer.ts (buildRagIndexer — the queue/CLI door). This
 * module is the READ half only: it never embeds anything but the query. A
 * second, test-only indexing door used to live here (indexComponentText); it
 * had no production caller and its own unchecked embed() cast, and was deleted
 * 2026-08-30 with P1-14 — index through RagIndexer, which is the gated path.
 *
 * RETRIEVE (hybrid): dense (pgvector cosine) + lexical (Postgres FTS) run in
 * parallel and merge via Reciprocal Rank Fusion; every merged hit then passes
 * the SAME authorization the human API applies before it is returned:
 * 1. schema ACL — getPermissions(principal, section_tipo, component_tipo) >= 1;
 * 2. per-record projects ACL — a principal-scoped existence search
 *    (buildSearchSql with filter_by_locators), so a non-admin outside the
 *    record's project scope never sees the hit — or even that it exists.
 */

import { sanitizeClientSqo } from '../../core/concepts/sqo.ts';
import { DedaloError } from '../../core/errors/dedalo_error.ts';
import { runSearch } from '../../core/search/search_statement.ts';
import { buildSearchSql } from '../../core/search/sql_assembler.ts';
import {
	ddoIsAuthorized,
	getPermissions,
	type Principal,
} from '../../core/security/permissions.ts';
import { noteScopeConsulted } from '../../core/security/scope_ledger.ts';
import {
	assertRagQueryBound,
	mapBounded,
	RAG_VISIBILITY_BATCH,
	SIMILAR_SCAN_CONCURRENCY,
	similarSeedLimit,
} from '../bounds.ts';
import { CLOSED_EGRESS_POLICY, egressDecision } from '../egress_decision.ts';
import { RAG_GROUP_PREFIX } from './config.ts';
import { getEmbeddingProvider } from './embedding_provider.ts';
import { fuse } from './fusion.ts';
import { type CandidateWindow, gatedWindow, type RetrievalReport } from './gated_window.ts';
import { activeMultimodalModel } from './multimodal_config.ts';
import type { Candidate, RecordLocator } from './types.ts';
import {
	denseSearch,
	getRecordVectors,
	lexicalSearch,
	parseChunkMeta,
	type RagHit,
	type StoredRecordVector,
} from './vector_store.ts';

/** A store hit → fusion Candidate (fills provenance the store doesn't carry). */
function hitToCandidate(hit: RagHit): Candidate {
	return {
		sectionTipo: hit.section_tipo,
		sectionId: hit.section_id,
		componentTipo: hit.component_tipo,
		lang: hit.lang,
		chunkIndex: hit.chunk_index,
		sourceText: hit.source_text,
		sourceKind: null,
		modality: null,
		egressClass: null,
		parentKey: null,
		chunkMeta: parseChunkMeta(hit.chunk_meta),
	};
}

/** The stored key of a group facet — `rag:<group>` (validated at the API layer). */
function groupStorageTipo(group: string | undefined): string | undefined {
	return group === undefined ? undefined : `${RAG_GROUP_PREFIX}${group}`;
}

/**
 * The distinct section tipos that CONTRIBUTED text to a group chunk (from
 * chunk_meta.contributors, written by the indexer). Empty for pre-group chunks.
 */
function contributorSectionTipos(chunkMeta: Record<string, unknown> | null): string[] {
	const raw = chunkMeta?.contributors;
	if (!Array.isArray(raw)) return [];
	const out = new Set<string>();
	for (const entry of raw) {
		const rec = entry as { sectionTipos?: unknown; gated?: unknown } | null;
		if (Array.isArray(rec?.sectionTipos)) {
			for (const tipo of rec.sectionTipos) {
				if (typeof tipo === 'string' && tipo !== '') out.add(tipo);
			}
		}
		// SEC7-029: mirror indexer.ts docSections — union gated[].sectionTipo so
		// ask- and agent-side egress checks cannot miss a declared nested section.
		if (Array.isArray(rec?.gated)) {
			for (const pair of rec.gated) {
				const sectionTipo = (pair as { sectionTipo?: unknown } | null)?.sectionTipo;
				if (typeof sectionTipo === 'string' && sectionTipo !== '') out.add(sectionTipo);
			}
		}
	}
	return [...out];
}

/**
 * {@link contributorSectionTipos} plus the sections whose terms a component printed as its
 * own text (`resolvedFrom`): what an EGRESS decision judges, never the ACL.
 */
export function contributorEgressSections(chunkMeta: Record<string, unknown> | null): string[] {
	const out = new Set(contributorSectionTipos(chunkMeta));
	const raw = Array.isArray(chunkMeta?.contributors) ? chunkMeta.contributors : [];
	for (const entry of raw) {
		const from = (entry as { resolvedFrom?: unknown } | null)?.resolvedFrom;
		for (const tipo of Array.isArray(from) ? from : []) out.add(String(tipo));
	}
	return [...out];
}

/**
 * The host-section COMPONENT tipos that composed a group chunk (the top-level
 * ddo entries of the group, from chunk_meta.contributors). Each is a component
 * of the chunk's host section, so it gates via getPermissions(principal,
 * sectionTipo, componentTipo) — the per-ddo parity of the human read
 * (ddoIsAuthorized). RAG-01. An image row records here the role components
 * that wrote its context (RCD-08); empty for pre-group chunks.
 */
export function contributorComponentTipos(chunkMeta: Record<string, unknown> | null): string[] {
	const raw = chunkMeta?.contributors;
	if (!Array.isArray(raw)) return [];
	const out = new Set<string>();
	for (const entry of raw) {
		const tipo = (entry as { componentTipo?: unknown } | null)?.componentTipo;
		if (typeof tipo === 'string' && tipo !== '') out.add(tipo);
	}
	return [...out];
}

/**
 * The nested (section, component) pairs a GROUP chunk's text depends on (RCY-087,
 * chunk_meta.contributors[].gated — embed_source.ts declaredNestedPairs). null
 * when ANY contributor lacks the record: a row indexed before the law, withheld
 * until its record is indexed again (the group hash changed with it).
 */
export function contributorGatedPairs(
	chunkMeta: Record<string, unknown> | null,
): Array<{ sectionTipo: string; componentTipo: string }> | null {
	const raw = chunkMeta?.contributors;
	if (!Array.isArray(raw)) return null;
	const pairs: Array<{ sectionTipo: string; componentTipo: string }> = [];
	for (const entry of raw) {
		const gated = (entry as { gated?: unknown } | null)?.gated;
		if (!Array.isArray(gated)) return null;
		for (const pair of gated) {
			const { sectionTipo, componentTipo } = (pair ?? {}) as Record<string, unknown>;
			if (typeof sectionTipo !== 'string' || typeof componentTipo !== 'string') return null;
			if (sectionTipo === '' || componentTipo === '') return null;
			pairs.push({ sectionTipo, componentTipo });
		}
	}
	return pairs;
}

/**
 * Non-host target records deep-resolved into a GROUP chunk (SEC7-026/028).
 * Returns `null` when ANY contributor lacks a valid `targetRecords` array
 * (pre-gmeta_v2 or malformed). Callers fail closed only when the chunk also
 * carries cross-section contributors, preserving single-section unit fixtures.
 */
function contributorTargetRecords(
	chunkMeta: Record<string, unknown> | null,
): Array<{ sectionTipo: string; sectionId: number }> | null {
	const raw = chunkMeta?.contributors;
	if (!Array.isArray(raw)) return null;
	const targets: Array<{ sectionTipo: string; sectionId: number }> = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const list = (entry as { targetRecords?: unknown } | null)?.targetRecords;
		if (!Array.isArray(list)) return null;
		for (const item of list) {
			const { sectionTipo, sectionId } = (item ?? {}) as Record<string, unknown>;
			if (
				typeof sectionTipo !== 'string' ||
				sectionTipo === '' ||
				typeof sectionId !== 'number' ||
				!Number.isInteger(sectionId) ||
				sectionId <= 0
			) {
				return null;
			}
			const key = `${sectionTipo}|${sectionId}`;
			if (seen.has(key)) continue;
			seen.add(key);
			targets.push({ sectionTipo, sectionId });
		}
	}
	return targets;
}

/** Where a chunk stands in its source: the spoken moment, or the document page. */
export interface ChunkPosition {
	/** `HH:MM:SS(.mmm)` of the first / after the last word; absent on untimed text. */
	tc_in?: string;
	tc_out?: string;
	/** The physical page of a PDF text; absent on unpaged text. */
	page?: number;
}

/** The position a chunk's meta records, only the parts it has. */
function chunkPosition(meta: Record<string, unknown> | null): ChunkPosition {
	const out: ChunkPosition = {};
	if (typeof meta?.tcIn === 'string') out.tc_in = meta.tcIn;
	if (typeof meta?.tcOut === 'string') out.tc_out = meta.tcOut;
	if (typeof meta?.page === 'number') out.page = meta.page;
	return out;
}

export interface RagSearchHit extends ChunkPosition {
	section_tipo: string;
	section_id: number;
	component_tipo: string;
	lang: string;
	snippet: string | null;
	score: number;
	/** Section tipos whose text CONTRIBUTED to this chunk (deep resolution).
	 * The agent egress gate checks these beside the host section — a group
	 * chunk's snippet carries deep-resolved text from OTHER sections, so the
	 * host-only check alone would leak a forbidden section's text through a
	 * public host record (sec review 4a, 2026-07-22). Empty for pre-group and
	 * image-path chunks. */
	contributors?: string[];
}

/** A passage-level hit (retrieve / get_agent_context) — carries the chunk index. */
export interface RagPassageHit extends RagSearchHit {
	chunk_index: number;
	/** Section tipos whose text CONTRIBUTED to this chunk (deep resolution) — the
	 * ask-path egress gate checks these beside the host section. Absent on
	 * pre-group chunks and test fakes. */
	contributors?: string[];
}

/**
 * The ACL gate — the single security chokepoint (module header). Filters ordered
 * candidates to those the principal may read, up to `limit`, memoising both the
 * schema ACL (per section|component) and the per-record projects ACL. Optionally
 * narrows to a `scope` of section tipos first (a relevance filter, not security).
 */
/** Check memoized read grant (>= 1) for a (section, component) pair. */
async function hasSchemaReadGrant(
	principal: Principal,
	sectionTipo: string,
	componentTipo: string,
	schemaLevel: Map<string, number>,
): Promise<boolean> {
	const schemaKey = `${sectionTipo}|${componentTipo}`;
	let level = schemaLevel.get(schemaKey);
	if (level === undefined) {
		level = await getPermissions(principal, sectionTipo, componentTipo);
		schemaLevel.set(schemaKey, level);
	}
	return level >= 1;
}

/** Check memoized per-record visibility for a principal. */
async function isMemoizedRecordVisible(
	principal: Principal,
	sectionTipo: string,
	sectionId: number,
	recordVisible: Map<string, boolean>,
): Promise<boolean> {
	const recordKey = `${sectionTipo}|${sectionId}`;
	let visible = recordVisible.get(recordKey);
	if (visible === undefined) {
		visible = await recordVisibleToPrincipal(principal, sectionTipo, sectionId);
		recordVisible.set(recordKey, visible);
	}
	return visible;
}

/** Check section + every gate component read grant for one candidate. */
async function candidateSchemaAdmits(
	principal: Principal,
	candidate: Candidate,
	gateTipos: readonly string[],
	schemaLevel: Map<string, number>,
): Promise<boolean> {
	for (const gateTipo of [candidate.sectionTipo, ...gateTipos]) {
		if (!(await hasSchemaReadGrant(principal, candidate.sectionTipo, gateTipo, schemaLevel))) {
			return false;
		}
	}
	return true;
}

/** SEC7-005 secondary gap: every contributing section of a group chunk must be readable. */
async function contributingSectionsAdmit(
	principal: Principal,
	candidate: Candidate,
	schemaLevel: Map<string, number>,
): Promise<boolean> {
	for (const secTipo of contributorSectionTipos(candidate.chunkMeta)) {
		if (secTipo === candidate.sectionTipo) continue;
		if (!(await hasSchemaReadGrant(principal, secTipo, secTipo, schemaLevel))) return false;
	}
	return true;
}

/**
 * SEC7-026/028: re-check per-record project ACL + dd478 allow-list on every
 * deep-resolved non-host target record. A cross-section group chunk lacking
 * valid targetRecords metadata fails closed.
 */
async function targetRecordsAdmit(
	principal: Principal,
	candidate: Candidate,
	recordVisible: Map<string, boolean>,
): Promise<boolean> {
	const targets = contributorTargetRecords(candidate.chunkMeta);
	if (targets === null) {
		const hasCrossSection = contributorSectionTipos(candidate.chunkMeta).some(
			(sec) => sec !== candidate.sectionTipo,
		);
		return !hasCrossSection;
	}
	for (const target of targets) {
		if (
			!(await isMemoizedRecordVisible(
				principal,
				target.sectionTipo,
				target.sectionId,
				recordVisible,
			))
		) {
			return false;
		}
	}
	return true;
}

/** One request's memoised gate decisions (shared by every window it reads). */
interface GateCaches {
	schemaLevel: Map<string, number>;
	recordVisible: Map<string, boolean>;
	nestedDecisions: Map<string, boolean>;
}

function newGateCaches(): GateCaches {
	return { schemaLevel: new Map(), recordVisible: new Map(), nestedDecisions: new Map() };
}

async function candidateAdmitted(
	principal: Principal,
	candidate: Candidate,
	caches: GateCaches,
	extraFilter?: (candidate: Candidate) => Promise<boolean>,
): Promise<boolean> {
	// 1. Schema ACL (RAG-01) + section read grant (P1-3 / SEC-11).
	const gateTipos = chunkGateTipos(candidate);
	if (gateTipos === null) return false; // fail closed
	if (!(await candidateSchemaAdmits(principal, candidate, gateTipos, caches.schemaLevel))) {
		return false;
	}
	// 1b. Declared nested ddos + emitted own-config pairs (RCY-087 / SEC7-028).
	if (!(await nestedPairsAdmit(principal, candidate, caches.nestedDecisions))) return false;
	// 1c. Every contributing section must be readable (SEC7-005): a group chunk's, and
	//     an image row's whose context holds a linked term (RDA-518).
	if (!(await contributingSectionsAdmit(principal, candidate, caches.schemaLevel))) return false;
	// 2. Per-record projects ACL — principal-scoped existence check.
	if (
		!(await isMemoizedRecordVisible(
			principal,
			candidate.sectionTipo,
			candidate.sectionId,
			caches.recordVisible,
		))
	) {
		return false;
	}
	// 2b. Deep-resolved non-host target records (SEC7-026/028).
	if (!(await targetRecordsAdmit(principal, candidate, caches.recordVisible))) return false;
	// 3. Caller-supplied pre-limit filter (SEC7-027: external-egress filtering
	//    runs BEFORE limit truncation so restricted hits never consume slots).
	return extraFilter === undefined || (await extraFilter(candidate));
}

/** What one gate run asks for beside the principal and the candidates. */
interface GateRequest {
	limit: number;
	scope?: string[] | undefined;
	extraFilter?: ((candidate: Candidate) => Promise<boolean>) | undefined;
	/**
	 * One hit per RECORD: the first ADMITTED chunk of each, in rank order. The collapse is
	 * part of the gate because doing it first dropped a record whose best chunk the caller
	 * may not read although they may read another one (RDA-500).
	 */
	perRecord?: boolean;
	/** Decisions already made for this request (a wider window repeats its rows). */
	caches?: GateCaches;
}

async function aclGate(
	principal: Principal,
	candidates: Candidate[],
	request: GateRequest,
): Promise<Candidate[]> {
	const { limit, scope, extraFilter } = request;
	// THE RAG doors' record-scope decision (security/scope_ledger.ts): every
	// candidate passes the section + component grants and the record predicate.
	noteScopeConsulted();
	const scopeSet = scope && scope.length > 0 ? new Set(scope) : null;
	const out: Candidate[] = [];
	const caches = request.caches ?? newGateCaches();
	const admittedRecords = new Set<string>();
	const inScope = candidates.filter((c) => scopeSet === null || scopeSet.has(c.sectionTipo));
	for (const [index, candidate] of inScope.entries()) {
		if (out.length >= limit) break;
		const recordKey = `${candidate.sectionTipo}|${candidate.sectionId}`;
		if (request.perRecord === true && admittedRecords.has(recordKey)) continue;
		if (!caches.recordVisible.has(recordKey)) {
			await judgeRecordsAhead(principal, inScope.slice(index), caches.recordVisible);
		}
		if (!(await candidateAdmitted(principal, candidate, caches, extraFilter))) continue;
		admittedRecords.add(recordKey);
		out.push(candidate);
	}
	return out;
}

/**
 * Judge the next RAG_VISIBILITY_BATCH unjudged records of the ranking in ONE query per
 * section, so a wide window costs a few statements, not one per record.
 */
async function judgeRecordsAhead(
	principal: Principal,
	ahead: readonly Candidate[],
	recordVisible: Map<string, boolean>,
): Promise<void> {
	const bySection = new Map<string, Set<number>>();
	let taken = 0;
	for (const { sectionTipo, sectionId } of ahead) {
		if (taken >= RAG_VISIBILITY_BATCH) break;
		const ids = bySection.get(sectionTipo) ?? new Set<number>();
		if (recordVisible.has(`${sectionTipo}|${sectionId}`) || ids.has(sectionId)) continue;
		bySection.set(sectionTipo, ids.add(sectionId));
		taken++;
	}
	for (const [sectionTipo, ids] of bySection) {
		const visible = await visibleRecordIds(principal, sectionTipo, [...ids]);
		for (const id of ids) recordVisible.set(`${sectionTipo}|${id}`, visible.has(id));
	}
}

/**
 * The COMPONENT tipos a chunk is authorized on (beside its section), or null
 * when the chunk cannot say what fed it (fail closed).
 *
 *  - a `rag:<group>` chunk: every contributing host-section component (RAG-01);
 *    none recorded is anomalous → null.
 *  - any other chunk: its own component, plus every contributor it records. An
 *    IMAGE row records the role components whose values wrote its context
 *    (`source_text`, composed under the system principal — RCD-08): without
 *    them a role allowed the image but holding 0 on a role received that
 *    role's value as `context` / a lexical `snippet`, and could probe it through
 *    the lexical legs. A row that is all or nothing is the group-chunk law: the
 *    context is one text, so a caller who may not read every part of it does
 *    not get the row.
 *  - an image row written before that law (media_tipo + context text, no
 *    contributors key) cannot say which roles wrote its text → null until the
 *    next index pass rewrites it (IMAGE_HASH_VERSION img_v3).
 */
function chunkGateTipos(candidate: Candidate): string[] | null {
	const contributors = contributorComponentTipos(candidate.chunkMeta);
	if (candidate.componentTipo.startsWith(RAG_GROUP_PREFIX)) {
		return contributors.length > 0 ? contributors : null;
	}
	if (isPreLawImageContext(candidate)) return null;
	return [candidate.componentTipo, ...contributors];
}

/**
 * Every declared nested pair of a GROUP chunk passes ddoIsAuthorized (all or
 * nothing, like the host components); a group row without the record fails
 * closed. A per-component chunk that records none has none: admitted here.
 */
async function nestedPairsAdmit(
	principal: Principal,
	candidate: Candidate,
	decisions: Map<string, boolean>,
): Promise<boolean> {
	const pairs = contributorGatedPairs(candidate.chunkMeta);
	// Only a group chunk must carry the record; an image row's literal roles have no
	// nested ddo, and one resolved through a link records its pairs like a group's.
	if (pairs === null) return !candidate.componentTipo.startsWith(RAG_GROUP_PREFIX);
	for (const { sectionTipo, componentTipo } of pairs) {
		const key = `${sectionTipo}|${componentTipo}`;
		let admitted = decisions.get(key);
		if (admitted === undefined) {
			admitted = await ddoIsAuthorized(principal, sectionTipo, componentTipo);
			decisions.set(key, admitted);
		}
		if (!admitted) return false;
	}
	return true;
}

/** An image row carrying context text but no contributors record (pre-RCD-08). */
function isPreLawImageContext(candidate: Candidate): boolean {
	const meta = candidate.chunkMeta;
	return (
		typeof meta?.media_tipo === 'string' &&
		!Array.isArray(meta.contributors) &&
		(candidate.sourceText ?? '') !== ''
	);
}

/**
 * Filter candidates to those the principal may read (schema ACL + per-record
 * projects ACL), preserving order and keeping ALL accessible ones (no cap). The
 * reusable chokepoint for the object-retrieval / characterizer paths.
 */
export async function aclFilterCandidates(
	principal: Principal,
	candidates: Candidate[],
	scope?: string[],
): Promise<Candidate[]> {
	return aclGate(principal, candidates, { limit: candidates.length, scope });
}

/**
 * THE SEED GATE (RCD-07). A similarity search reads a caller-named record's
 * STORED vectors as its query, so the seed is a record read and passes the
 * SAME gate as every hit: each seed chunk becomes a candidate and goes through
 * {@link aclGate} — section read grant, the chunk's own component(s) (a group
 * chunk: every contributing component), and the per-record projects ACL. Only
 * the chunks the caller could have read survive; none ⇒ `[]`, which every
 * caller already answers exactly like an unindexed record (no existence oracle).
 *
 * Before this gate only the NEIGHBOURS were filtered: naming a record outside
 * the caller's scope returned its neighbours, proving it exists and disclosing
 * what it is about through them (and, in hybrid image mode, its context text
 * became the lexical query). Order-preserving.
 */
export async function gateSeedVectors(
	principal: Principal,
	seed: RecordLocator,
	vectors: StoredRecordVector[],
): Promise<StoredRecordVector[]> {
	const candidates = vectors.map((vector) => seedCandidate(seed, vector));
	const readable = new Set(await aclFilterCandidates(principal, candidates));
	return vectors.filter((_, index) => readable.has(candidates[index] as Candidate));
}

/** One stored seed chunk as an ACL candidate (only the gate-relevant fields matter). */
function seedCandidate(seed: RecordLocator, vector: StoredRecordVector): Candidate {
	return {
		sectionTipo: seed.sectionTipo,
		sectionId: seed.sectionId,
		componentTipo: vector.componentTipo,
		lang: '',
		chunkIndex: vector.chunkIndex,
		// The seed's context text is its hybrid lexical query: the gate must see
		// it to fail a pre-law image row closed (chunkGateTipos).
		sourceText: vector.sourceText,
		sourceKind: null,
		modality: null,
		egressClass: null,
		parentKey: null,
		chunkMeta: vector.chunkMeta,
	};
}

/** Per-record projects-ACL existence check (never an existence oracle). */
async function recordVisibleToPrincipal(
	principal: Principal,
	sectionTipo: string,
	sectionId: number,
): Promise<boolean> {
	return (await visibleRecordIds(principal, sectionTipo, [sectionId])).has(sectionId);
}

/** Which of `ids` the principal's project scope reaches, in one search. */
async function visibleRecordIds(
	principal: Principal,
	sectionTipo: string,
	ids: readonly number[],
): Promise<Set<number>> {
	const scopeSqo = sanitizeClientSqo({
		section_tipo: [sectionTipo],
		filter_by_locators: ids.map((id) => ({ section_tipo: sectionTipo, section_id: id })),
		limit: ids.length,
	});
	// The principal for EVERY caller (RCY-163 review fold): a global admin is scoped by
	// their own dd478 allow-list only — the assembler's one admin clause.
	const scopeQuery = await buildSearchSql(scopeSqo, { principal });
	const rows = (await runSearch(scopeQuery)) as { section_id: number }[];
	return new Set(rows.map((row) => Number(row.section_id)));
}

function toSearchHit(candidate: Candidate): RagSearchHit {
	return {
		section_tipo: candidate.sectionTipo,
		section_id: candidate.sectionId,
		component_tipo: candidate.componentTipo,
		lang: candidate.lang,
		snippet: candidate.sourceText,
		score: candidate.rrfScore ?? candidate.score ?? 0,
		contributors: contributorEgressSections(candidate.chunkMeta),
		...chunkPosition(candidate.chunkMeta),
	};
}

/**
 * A vector this engine may hand to pgvector: present, non-empty, and every
 * coordinate a finite number. ONE definition, deliberately shared by the two
 * places a vector enters a query — the freshly embedded query
 * ({@link assertQueryVector}) and the STORED seed vectors of {@link similarTo}
 * — because a hole is a hole whichever side it arrived from, and two spellings
 * of "usable" is how one of them silently loses the finiteness check.
 */
function isUsableVector(vector: number[] | undefined): boolean {
	return (
		Array.isArray(vector) &&
		vector.length > 0 &&
		vector.every((value) => typeof value === 'number' && Number.isFinite(value))
	);
}

/**
 * The query vector, or a REFUSAL. This is the whole reason the function exists;
 * do not "simplify" it back into a destructure.
 *
 * `EmbeddingProvider.embed()` returns EITHER exactly `texts.length` vectors OR
 * `[]` — the documented fail-closed answer, returned by
 * SidecarEmbeddingProvider on EVERY ordinary hiccup: a non-ok HTTP response, a
 * body whose `embeddings` is not an array, a row that is not all numbers, a
 * fetch throw, or an AbortController timeout. So "no sidecar today" is not an
 * exception here — it is an empty array.
 *
 * Before this guard (AIX-01, audit 2026-08-26) the caller destructured that
 * empty array, `undefined` survived an `as number[]` cast, and denseSearch's
 * `JSON.stringify(queryEmbedding)` — `JSON.stringify(undefined)` is the JS
 * value `undefined` — bound SQL NULL into `$1::vector`. That path DOES NOT
 * ERROR. `1 - (embedding <=> NULL::vector)` is NULL for every row, an ORDER BY
 * over all-NULL orders nothing, and Reciprocal Rank Fusion scores by POSITION
 * and never reads the null score — so ARBITRARY records entered at the top
 * dense ranks and were presented to a curator, or to an agent that then WRITES,
 * as the answer. Silent, plausible, wrong: the worst shape a search can fail in.
 *
 * The second check mirrors the indexer's (indexer.ts, the embed guard there): a
 * COUNT match is not enough, because a partially-failed provider can return a
 * right-length batch with a hole in it. A hole here is a zero-width or
 * non-numeric row, which pgvector rejects with an opaque dimension error deep
 * inside the query — refuse it up front, named, instead.
 */
export function assertQueryVector(vectors: number[][], expectedDimension: number): number[] {
	const vector = vectors[0];
	if (vectors.length !== 1 || !isUsableVector(vector)) {
		// Operator-facing: the only actionable fact is that the embedding
		// service did not answer. Coordinates are log-only (ERRORS_SPEC §2.2).
		throw new DedaloError('rag.embedding_unavailable', {
			coordinates: {
				provider_returned: vectors.length,
				expected_dimension: expectedDimension,
			},
		});
	}
	return vector as number[];
}

/** Prepare the hybrid (dense+lexical) legs: the query is embedded ONCE, each window reads them wider.
 * `group` narrows both legs to one facet's chunks (`rag:<group>`); `scope` is
 * PUSHED DOWN into both store legs (2026-07-22) — as a post-filter only, a
 * dominant section starved scoped searches into false-empty results. The
 * aclGate still re-applies scope (harmless) and the full ACL. */
async function hybridWindows(
	query: string,
	group?: string,
	scope?: string[],
): Promise<(window: number) => Promise<CandidateWindow>> {
	assertRagQueryBound(query);
	const provider = getEmbeddingProvider();
	// THE EGRESS DECISION (Q5.4, audit P1-1): the query is the USER's own words, so
	// it may reach the configured embedder wherever it runs — stated here, where it
	// leaves, not assumed. Repository text never takes this path (a similarity seed
	// reuses STORED vectors, similarTo below).
	const verdict = egressDecision({
		egress: provider.egress,
		content: { kind: 'user_input' },
		policy: CLOSED_EGRESS_POLICY,
	});
	if (!verdict.allowed) {
		throw new DedaloError('internal.invariant', {
			message: `rag query embedding refused by the egress decision: ${verdict.reason}`,
		});
	}
	const embedded = await provider.embed([query]);
	const queryEmbedding = assertQueryVector(embedded, provider.dimension);
	const facetTipo = groupStorageTipo(group);
	const models = { text: provider.model, image: activeMultimodalModel() };
	return async (window) => {
		const [dense, lexical] = await Promise.all([
			denseSearch(provider.model, queryEmbedding, window, facetTipo, scope),
			lexicalSearch(query, window, facetTipo, scope, models),
		]);
		return {
			candidates: fuse([dense.map(hitToCandidate), lexical.map(hitToCandidate)]),
			exhausted: dense.length < window && lexical.length < window,
		};
	};
}

/** The rows per leg a retrieval of `limit` hits starts with. */
function firstWindow(limit: number): number {
	return Math.max(limit * 4, 20);
}

/**
 * Hybrid semantic search, ACL-gated, returning each record's best READABLE chunk.
 * `limit` caps the returned records; the window grows past what the ACL drops
 * (gated_window.ts), and `report.partial` says when its ceiling cut the answer short.
 * `group` scopes the search to one embed facet ("only transcriptions").
 */
export async function semanticSearch(
	principal: Principal,
	query: string,
	limit = 10,
	scope?: string[],
	group?: string,
	extraFilter?: (candidate: Candidate) => Promise<boolean>,
	report?: RetrievalReport,
): Promise<RagSearchHit[]> {
	const caches = newGateCaches();
	const gated = await gatedWindow({
		firstWindow: firstWindow(limit),
		readWindow: await hybridWindows(query, group, scope),
		gate: (candidates) =>
			aclGate(principal, candidates, { limit, scope, extraFilter, perRecord: true, caches }),
		limit,
		...(report === undefined ? {} : { report }),
	});
	return gated.map(toSearchHit);
}

/**
 * Hybrid retrieval returning PASSAGES (chunks, not collapsed) — the grounding
 * context for retrieve / get_agent_context / ask. ACL-gated per passage.
 */
export async function retrievePassages(
	principal: Principal,
	query: string,
	limit = 10,
	scope?: string[],
	group?: string,
	extraFilter?: (candidate: Candidate) => Promise<boolean>,
	report?: RetrievalReport,
): Promise<RagPassageHit[]> {
	const caches = newGateCaches();
	const gated = await gatedWindow({
		firstWindow: firstWindow(limit),
		readWindow: await hybridWindows(query, group, scope),
		gate: (candidates) => aclGate(principal, candidates, { limit, scope, extraFilter, caches }),
		limit,
		...(report === undefined ? {} : { report }),
	});
	return gated.map((candidate) => ({
		...toSearchHit(candidate), // carries contributors
		chunk_index: candidate.chunkIndex,
	}));
}

/**
 * Records visually/semantically similar to a SEED record: fetch the seed's stored
 * vectors, ANN each (excluding the seed), fuse, ACL-gate, one hit per record.
 * No re-embedding — uses the stored vectors. `group` narrows BOTH the seed's
 * vectors and the neighbours to one facet ("similar by profession").
 */
export async function similarTo(
	principal: Principal,
	sectionTipo: string,
	sectionId: number,
	limit = 10,
	scope?: string[],
	group?: string,
	report?: RetrievalReport,
): Promise<RagSearchHit[]> {
	const provider = getEmbeddingProvider();
	const facetTipo = groupStorageTipo(group);
	const seed = { sectionTipo, sectionId };
	// The seed is gated BEFORE its vectors are used (RCD-07, gateSeedVectors).
	const seedVectors = await gateSeedVectors(
		principal,
		seed,
		await getRecordVectors(seed, provider.model, {
			componentTipo: facetTipo,
			limit: similarSeedLimit(),
		}),
	);
	// This path does NOT embed — it reuses the seed's STORED vectors, so the
	// AIX-01 hazard (an absent query vector binding SQL NULL) cannot arise here.
	// It has a smaller cousin though. getRecordVectors parses `embedding::text`
	// through parseVectorText (vector_store.ts), which splits on commas and maps
	// a plain `Number()` over the pieces: it returns [] only for an EMPTY
	// literal; anything else it cannot read comes back at FULL WIDTH with NaN in
	// the coordinates it could not parse. Both shapes reach pgvector as a broken
	// literal — `'[]'::vector`, or (JSON.stringify writes NaN as null)
	// `'[null,…]'::vector` — and reject the WHOLE Promise.all with an opaque
	// pgvector error instead of degrading. So
	// the seeds are filtered by the same usability test the embedded query gets,
	// finiteness included: a length check alone passes exactly the NaN rows it is
	// meant to stop. If that leaves nothing, there is no seed to be similar TO,
	// which is the same answer as an unindexed record: empty.
	const usableSeeds = seedVectors.filter((vector) => isUsableVector(vector.embedding));
	if (usableSeeds.length === 0) return [];
	// scope pushdown (devil #5): without it the neighbours are the GLOBAL
	// nearest and a dominant section starves the scoped ones out of the top-K.
	// BOUNDED (RCX-033): the seeds are capped at the door (getRecordVectors(limit),
	// similarSeedLimit) and scanned SIMILAR_SCAN_CONCURRENCY at a time — never a
	// seed-sized Promise.all on the small RAG pool.
	const readWindow = async (window: number): Promise<CandidateWindow> => {
		const perVector = await mapBounded(usableSeeds, SIMILAR_SCAN_CONCURRENCY, (vector) =>
			denseSearch(provider.model, vector.embedding, window, facetTipo, scope),
		);
		const lists = perVector.map((hits) =>
			hits
				.map(hitToCandidate)
				// exclude the seed record itself
				.filter((c) => !(c.sectionTipo === sectionTipo && c.sectionId === sectionId)),
		);
		return { candidates: fuse(lists), exhausted: perVector.every((hits) => hits.length < window) };
	};
	const caches = newGateCaches();
	const gated = await gatedWindow({
		firstWindow: firstWindow(limit) + 1,
		readWindow,
		gate: (candidates) => aclGate(principal, candidates, { limit, scope, perRecord: true, caches }),
		limit,
		...(report === undefined ? {} : { report }),
	});
	return gated.map(toSearchHit);
}

export const __test = { contributorSectionTipos, contributorTargetRecords };

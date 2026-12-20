/**
 * RAG vector store — greenfield TS access to the SEPARATE pgvector database
 * (spec §8; plan Phase 8). The store uses the SAME schema the PHP rag
 * subsystem installed (rag_embeddings, LIST-partitioned by model, pgvector +
 * unaccent + a lexical GIN index) so the two servers could share an index —
 * but the TS pipeline is a fresh implementation, not a port.
 *
 * Design:
 * - one row per CHUNK of one component's text on one record, keyed
 *   (section_tipo, section_id, component_tipo, lang, chunk_index, model,
 *   dimension) — re-indexing a record replaces its chunks;
 * - DENSE search: pgvector cosine distance over the query embedding;
 * - LEXICAL search: Postgres full-text (simple config + unaccent) over
 *   source_text via the GIN index;
 * - HYBRID: both run and merge via Reciprocal Rank Fusion in retrieval.ts.
 *
 * The store holds NO ACL logic — retrieval.ts gates every hit through the
 * same permission machinery as human reads (never expose the store directly).
 *
 * WHERE THE SUITE MAY WRITE (P1-16, 2026-08-30). This pool is SEPARATE from the
 * matrix pool, so it is outside `assertTestDatabase()` and outside the media
 * marker: until this change the unit suite's rag gates wrote — upserts,
 * partition DDL, `DELETE FROM rag_embeddings` — straight into the INSTALLATION's
 * vector database (measured: `RAG_DB_NAME` → `dedalo7_rag`, repointed by no
 * preload). `test_rag_db.ts` now gives this database the same "it says what it
 * is" guarantee the matrix and the media tree have, and EVERY WRITE DOOR below
 * asks it first. Read doors are deliberately NOT gated, and the reason is the
 * law itself rather than convenience: the marker answers "may the suite WRITE
 * here", and a SELECT cannot corrupt the index it reads. That is the whole
 * reason, and it is deliberately the ONLY one given.
 *
 * In particular do NOT reach for "armed implies repointed, so an armed process
 * cannot reach a real index anyway". `buildRagSqlOptions` below does let the one
 * test key outrank both operator spellings — but `ragSql` is built ONCE at module
 * scope, so a key set AFTER that (a gate may legitimately set one mid-run) leaves
 * the pool on the installation's index with the guard ARMED. Writes refuse there;
 * reads do not. The reads are ungated because reads cannot corrupt, not because
 * they cannot arrive.
 */

import { SQL } from 'bun';
import { config } from '../../config/config.ts';
import { readEnv } from '../../config/env.ts';
import {
	bunSqlTransportOptions,
	type PgEndpointInput,
	resolvePgTransport,
} from '../../config/pg_transport.ts';
import { readString } from '../../config/readers.ts';
import { suitePoolRefusal } from '../../config/suite_database.ts';
import { pgLiteral } from '../../core/db/pg_quote.ts';
import { DedaloError } from '../../core/errors/index.ts';
import { currentDataLang } from '../../core/resolve/request_lang.ts';
import { boundedRowLimit } from '../bounds.ts';
import { assertTestRagDatabase, testRagDatabaseName } from './test_rag_db.ts';
import type { Candidate, EmbeddingRow, RecordLocator } from './types.ts';

/**
 * Separate RAG database (never the matrix DB — vectors are rebuildable).
 * Connection facts default to the matrix DB server; the PHP rag-catalog keys
 * (DEDALO_RAG_DB_HOSTNAME_CONN / PORT / USERNAME / PASSWORD / SOCKET_CONN)
 * override them when the pgvector database lives on a DIFFERENT server.
 */
function buildRagSqlOptions(): ConstructorParameters<typeof SQL>[0] {
	// The test seam outranks both operator spellings — ONE key that repoints the
	// pool AND arms the marker refusal (src/ai/rag/test_rag_db.ts). It is read
	// HERE, in the one place the vector database is decided, so a process cannot
	// be armed at the installation's index nor repointed with the guard asleep.
	const database = (testRagDatabaseName() ??
		readEnv('DEDALO_RAG_DB_NAME') ??
		readString('RAG_DB_NAME')) as string;
	// A TEST process opens no vector database the suite preload did not arm
	// (src/config/suite_database.ts): unarmed, this is the installation's index.
	const suiteRefusal = suitePoolRefusal('vector database', database);
	if (suiteRefusal !== null) {
		throw new DedaloError('internal.invariant', {
			message: suiteRefusal,
			coordinates: { database },
		});
	}
	const user = (readEnv('DEDALO_RAG_DB_USERNAME_CONN') ?? config.db.user) as string;
	const password = (readEnv('DEDALO_RAG_DB_PASSWORD_CONN') ?? config.db.password) as string;
	const commonOptions = { database, username: user, password: password || undefined, max: 4 };
	return { ...commonOptions, ...bunSqlTransportOptions(resolvePgTransport(ragEndpoint())) };
}

/**
 * The vector database's endpoint: its own socket wins, then its own host; with
 * neither it inherits the MAIN database's whole route (DB_SOCKET included — a
 * main install reached only over a socket would otherwise send the index to
 * DB_HOST). The port falls back to the main port. Decided by the same rule as
 * the matrix pool (src/config/pg_transport.ts).
 */
export function ragEndpoint(): PgEndpointInput {
	const portRaw = Number(readString('DEDALO_RAG_DB_PORT_CONN'));
	const port = Number.isFinite(portRaw) && portRaw > 0 ? Math.trunc(portRaw) : config.db.port;
	const socket = readString('DEDALO_RAG_DB_SOCKET_CONN').trim();
	if (socket !== '') return { host: '', port, socket };
	const host = readEnv('DEDALO_RAG_DB_HOSTNAME_CONN');
	if (host !== undefined) return { host, port };
	return { host: config.db.host, port, socket: config.db.socket };
}

/** The RAG pool (module-level like the matrix pool — holds no request state). */
export const ragSql = new SQL(buildRagSqlOptions());

/** One chunk to store. */
export interface RagChunk {
	section_tipo: string;
	section_id: number;
	component_tipo: string;
	lang: string;
	chunk_index: number;
	source_text: string;
	source_hash: string;
	embedding: number[];
}

/** A retrieval hit before ACL gating. */
export interface RagHit {
	section_tipo: string;
	section_id: number;
	component_tipo: string;
	lang: string;
	chunk_index: number;
	source_text: string | null;
	/** Raw chunk_meta (jsonb) — carries `contributors` for group docs. */
	chunk_meta?: unknown;
	score: number;
}

/** Identifier grammar for the partition name derived from the model. */
function partitionNameFor(model: string): string {
	const slug = model.toLowerCase().replace(/[^a-z0-9]+/g, '_');
	return `rag_embeddings_${slug}`;
}

/**
 * Ensure the per-model LIST partition exists (the parent is partitioned BY
 * LIST (model); a new embedding model gets its own partition).
 */
export async function ensureModelPartition(model: string): Promise<void> {
	// INJ-05 guard: the partition-value literal is single-quote-escaped, but the
	// model must stay server/config-derived. Assert a safe grammar so a future
	// client-influenced model can never carry SQL into the DDL (which cannot take
	// a bind parameter). Embedding model ids are plain slugs (e.g. 'text-embedding-3-small').
	if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(model)) {
		throw new Error(`rag: refusing unsafe embedding model id '${model}' (partition DDL guard)`);
	}
	// WRITE DOOR (partition DDL): a CREATE TABLE is a write, and a stray partition
	// on an installation's index is exactly the kind of debris a suite leaves.
	await assertTestRagDatabase(ragSql, 'ensureModelPartition');
	const partition = partitionNameFor(model);
	await ragSql.unsafe(
		`CREATE TABLE IF NOT EXISTS "${partition}" PARTITION OF rag_embeddings FOR VALUES IN (${pgLiteral(model)})`,
	);
}

/**
 * Replace one record's chunks for a provider/model (delete + insert — the
 * chunk set is derived state, atomically rebuilt per record).
 */
export async function replaceRecordChunks(
	provider: string,
	model: string,
	dimension: number,
	chunks: RagChunk[],
): Promise<void> {
	if (chunks.length === 0) return;
	// WRITE DOOR (DELETE + INSERT). Asked here as well as inside
	// ensureModelPartition: a door refuses under its OWN name, so the refusal
	// names the call the developer made, not the helper it happened to reach.
	await assertTestRagDatabase(ragSql, 'replaceRecordChunks');
	await ensureModelPartition(model);
	const first = chunks[0] as RagChunk;
	await ragSql.begin(async (transaction) => {
		await transaction.unsafe(
			`DELETE FROM rag_embeddings
			 WHERE section_tipo = $1 AND section_id = $2 AND component_tipo = $3 AND model = $4`,
			[first.section_tipo, first.section_id, first.component_tipo, model],
		);
		for (const chunk of chunks) {
			await transaction.unsafe(
				`INSERT INTO rag_embeddings
					(section_tipo, section_id, component_tipo, lang, chunk_index,
					 provider, model, dimension, embedding, source_hash, source_text, token_count)
				 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::vector,$10,$11,$12)`,
				[
					chunk.section_tipo,
					chunk.section_id,
					chunk.component_tipo,
					chunk.lang,
					chunk.chunk_index,
					provider,
					model,
					dimension,
					JSON.stringify(chunk.embedding),
					chunk.source_hash,
					chunk.source_text,
					chunk.source_text.split(/\s+/).length,
				],
			);
		}
	});
}

/** Remove every chunk of one record (record deletion hook). */
export async function deleteRecordChunks(sectionTipo: string, sectionId: number): Promise<void> {
	// WRITE DOOR (DELETE): the whole of one record's index, in any model.
	await assertTestRagDatabase(ragSql, 'deleteRecordChunks');
	await ragSql.unsafe('DELETE FROM rag_embeddings WHERE section_tipo = $1 AND section_id = $2', [
		sectionTipo,
		sectionId,
	]);
}

/** The halfvec threshold rag_create_model_partition uses (install/db/rag_embeddings.sql). */
const HALFVEC_ABOVE_DIMENSION = 2000;

/**
 * The cosine-distance expression the partition's HNSW index is built ON
 * (RCX-158). The index is an EXPRESSION index — `(embedding::vector(D))`, or
 * `halfvec(D)` above 2000 dims — and the planner uses it only when the query
 * spells that same expression; a bare `embedding <=> $1::vector` is a full
 * scan + sort of the partition. D is the query vector's own length (an
 * integer, checked), so the cast both matches the index and refuses a vector
 * of the wrong size.
 */
export function cosineDistanceSql(dimension: number): string {
	if (!Number.isInteger(dimension) || dimension < 1) {
		throw new DedaloError('request.invalid', {
			publicMessage: 'a query vector needs at least one dimension',
		});
	}
	const type = dimension > HALFVEC_ABOVE_DIMENSION ? 'halfvec' : 'vector';
	return `(embedding::${type}(${dimension}) <=> $1::${type}(${dimension}))`;
}

/** A parameterised statement (the dense queries are built, then run or EXPLAINed). */
export interface BuiltQuery {
	text: string;
	params: (string | number | null)[];
	/** The LIMIT the statement asks for (sizes the index scan). */
	limit: number;
}

/** pgvector's default (and floor here) for the HNSW candidate list. */
const HNSW_EF_SEARCH_FLOOR = 40;

/**
 * Run a dense statement the way the HNSW index can answer it WHOLE: an index
 * scan returns at most `hnsw.ef_search` candidates and filters (scope, modality,
 * max distance) AFTER that — a scoped query whose section is a minority came back
 * false-empty. So, per transaction: `ef_search` covers the LIMIT (the row ceiling
 * is 1000, pgvector's own maximum), and `iterative_scan = strict_order`
 * (pgvector ≥ 0.8) keeps scanning until the LIMIT is met in exact distance order.
 */
export async function runDense<T>(query: BuiltQuery): Promise<T[]> {
	return ragSql.begin(async (transaction) => {
		await applyDenseScanSettings(transaction, query.limit);
		return (await transaction.unsafe(query.text, query.params)) as T[];
	});
}

/**
 * pgvector's first release with `hnsw.iterative_scan` — the setting that keeps a
 * scoped dense query's recall (a minority scope came back empty without it).
 * Below it the vector store is UNSUPPORTED, refused loudly: an older pgvector
 * would answer every scoped search short, silently. The predicate is SQL over
 * the installed `extversion`, compared numerically (0.10 > 0.8); exported for
 * its gate.
 */
export const PGVECTOR_MIN_VERSION = '0.8';
export const PGVECTOR_ITERATIVE_SCAN_SQL = "string_to_array(extversion, '.')::int[] >= ARRAY[0, 8]";

/**
 * The transaction-local HNSW scan settings runDense applies (exported for its
 * gate). ONE round trip: the version check rides the same statement, and the
 * iterative scan is set only when the installed pgvector knows it; otherwise
 * nothing is queried and the store is refused (rag.store_unsupported).
 */
export async function applyDenseScanSettings(
	transaction: { unsafe(text: string, params?: unknown[]): Promise<unknown> },
	limit: number,
): Promise<void> {
	const efSearch = String(Math.max(HNSW_EF_SEARCH_FLOOR, Math.trunc(limit)));
	const rows = (await transaction.unsafe(
		`SELECT extversion,
			set_config('hnsw.ef_search', $1, true) AS ef_search,
			CASE WHEN ${PGVECTOR_ITERATIVE_SCAN_SQL}
				THEN set_config('hnsw.iterative_scan', 'strict_order', true) END AS iterative_scan
		FROM pg_extension WHERE extname = 'vector'`,
		[efSearch],
	)) as { extversion: string; iterative_scan: string | null }[];
	const installed = rows[0];
	if (installed?.iterative_scan !== 'strict_order') {
		throw new DedaloError('rag.store_unsupported', {
			message: `pgvector ${installed?.extversion ?? '(not installed)'} in the vector database is older than ${PGVECTOR_MIN_VERSION}: upgrade it (ALTER EXTENSION vector UPDATE)`,
			coordinates: { extversion: installed?.extversion ?? 'not installed' },
		});
	}
}

/** DENSE search: cosine distance KNN for one model. Score = 1 - distance.
 * `componentTipo` narrows to one stored key (the `rag:<group>` facet filter);
 * `sectionTipos` is the SCOPE PUSHDOWN (2026-07-22) — without it scope was a
 * post-filter over a global top-K, and a section dominating the embedding
 * space starved scoped searches into false-empty results. */
export async function denseSearch(
	model: string,
	queryEmbedding: number[],
	limit: number,
	componentTipo?: string,
	sectionTipos?: readonly string[],
): Promise<RagHit[]> {
	const query = buildDenseSearch(model, queryEmbedding, limit, componentTipo, sectionTipos);
	const rows = await runDense<RagHit>(query);
	return rows.map((row) => ({ ...row, score: Number(row.score) }));
}

/** denseSearch's statement (exported for the index-use gate). */
export function buildDenseSearch(
	model: string,
	queryEmbedding: number[],
	limit: number,
	componentTipo?: string,
	sectionTipos?: readonly string[],
): BuiltQuery {
	const distance = cosineDistanceSql(queryEmbedding.length);
	const params: (string | number)[] = [JSON.stringify(queryEmbedding), model];
	let where = 'model = $2';
	if (componentTipo !== undefined) {
		params.push(componentTipo);
		where += ` AND component_tipo = $${params.length}`;
	}
	if (sectionTipos !== undefined && sectionTipos.length > 0) {
		// per-element placeholders — the queryDense idiom in this file
		const placeholders = sectionTipos.map((_, i) => `$${params.length + 1 + i}`).join(',');
		params.push(...sectionTipos);
		where += ` AND section_tipo IN (${placeholders})`;
	}
	const rowLimit = boundedRowLimit(limit);
	params.push(rowLimit);
	return {
		limit: rowLimit,
		text: `SELECT section_tipo, section_id, component_tipo, lang, chunk_index, source_text, chunk_meta,
			1 - ${distance} AS score
		 FROM rag_embeddings
		 WHERE ${where}
		 ORDER BY ${distance}
		 LIMIT $${params.length}`,
		params,
	};
}

/** LEXICAL search over source_text (simple + unaccent, the installed GIN index).
 * `componentTipo` narrows to one stored key (the `rag:<group>` facet filter);
 * `sectionTipos` is the scope pushdown (see denseSearch). */
export async function lexicalSearch(
	query: string,
	limit: number,
	componentTipo?: string,
	sectionTipos?: readonly string[],
): Promise<RagHit[]> {
	const params: (string | number)[] = [query];
	let where = `to_tsvector('simple', f_unaccent(COALESCE(source_text, '')))
			@@ plainto_tsquery('simple', f_unaccent($1))`;
	if (componentTipo !== undefined) {
		params.push(componentTipo);
		where += ` AND component_tipo = $${params.length}`;
	}
	if (sectionTipos !== undefined && sectionTipos.length > 0) {
		// per-element placeholders — the queryDense idiom in this file
		const placeholders = sectionTipos.map((_, i) => `$${params.length + 1 + i}`).join(',');
		params.push(...sectionTipos);
		where += ` AND section_tipo IN (${placeholders})`;
	}
	params.push(boundedRowLimit(limit));
	const rows = (await ragSql.unsafe(
		`SELECT section_tipo, section_id, component_tipo, lang, chunk_index, source_text, chunk_meta,
			ts_rank(
				to_tsvector('simple', f_unaccent(COALESCE(source_text, ''))),
				plainto_tsquery('simple', f_unaccent($1))
			) AS score
		 FROM rag_embeddings
		 WHERE ${where}
		 ORDER BY score DESC
		 LIMIT $${params.length}`,
		params,
	)) as RagHit[];
	return rows.map((row) => ({ ...row, score: Number(row.score) }));
}

// ─────────────────────────── full-record indexer surface ───────────────────────────
// The richer EmbeddingRow-based methods used by the full-record RagIndexer
// (Brick 2). They write the full column set (modality, source_kind, egress_class,
// parent_key, chunk_meta) and diff by source_hash so unchanged chunks are never
// re-embedded. Vectors are bound as parameters, cast `::vector` — never
// interpolated. chunk_meta binds `$17::text::jsonb` (S1-08): a bare jsonb-typed
// param makes Bun JSON-encode the already-stringified value AGAIN (still true on
// 1.4.0, re-probed 2026-08-25), landing
// a jsonb STRING scalar — PHP readers of the shared store then json_decode to a
// string and `$meta['view']`/`chunk_meta['thumb_url']` silently null. The
// parseChunkMeta string-tolerance branch below stays: it shields reads of any
// rows written before this fix (re-index repairs them). No ACL here — retrieval
// gates every read.

const UPSERT_ROW_SQL = `INSERT INTO rag_embeddings (
		section_tipo, section_id, component_tipo, lang, chunk_index,
		provider, model, dimension, embedding, source_hash, source_text,
		token_count, modality, source_kind, egress_class, parent_key, chunk_meta, updated_at
	) VALUES (
		$1,$2,$3,$4,$5,$6,$7,$8,$9::vector,$10,$11,$12,$13,$14,$15,$16,$17::text::jsonb,now()
	)
	ON CONFLICT (section_tipo, section_id, component_tipo, lang, chunk_index, model, dimension)
	DO UPDATE SET
		provider = EXCLUDED.provider,
		embedding = EXCLUDED.embedding,
		source_hash = EXCLUDED.source_hash,
		source_text = EXCLUDED.source_text,
		token_count = EXCLUDED.token_count,
		modality = EXCLUDED.modality,
		source_kind = EXCLUDED.source_kind,
		egress_class = EXCLUDED.egress_class,
		parent_key = EXCLUDED.parent_key,
		chunk_meta = EXCLUDED.chunk_meta,
		updated_at = now()`;

function upsertRowParams(row: EmbeddingRow): (string | number | null)[] {
	return [
		row.sectionTipo,
		row.sectionId,
		row.componentTipo,
		row.lang,
		row.chunkIndex,
		row.provider,
		row.model,
		row.dimension,
		JSON.stringify(row.embedding),
		row.sourceHash,
		row.sourceText,
		row.tokenCount,
		row.modality ?? 'text',
		row.sourceKind ?? 'text',
		row.egressClass ?? 'public',
		row.parentKey,
		row.chunkMeta !== null ? JSON.stringify(row.chunkMeta) : null,
	];
}

/** Idempotently provision a per-model partition + its typed column & HNSW index. */
export async function ensureModelPartitionTyped(model: string, dimension: number): Promise<void> {
	// WRITE DOOR (partition DDL, via the stored procedure).
	await assertTestRagDatabase(ragSql, 'ensureModelPartitionTyped');
	await ragSql.unsafe('SELECT rag_create_model_partition($1, $2)', [model, dimension]);
}

/**
 * Atomic flush: upsert every chunk of a record under ONE transaction — either
 * all rows land or none do. Ensures each row's model partition first. A failure
 * here never touches the matrix (separate DB/pool).
 */
export async function upsertEmbeddingRows(rows: EmbeddingRow[]): Promise<void> {
	if (rows.length === 0) return;
	// WRITE DOOR (the indexer's flush — upserts plus partition DDL). Asked BEFORE
	// `begin`, so a refusal costs no transaction and the "nothing was written"
	// sentence in the message is literally true.
	await assertTestRagDatabase(ragSql, 'upsertEmbeddingRows');
	const ensured = new Set<string>();
	await ragSql.begin(async (transaction) => {
		for (const row of rows) {
			const key = `${row.model}|${row.dimension}`;
			if (!ensured.has(key)) {
				await transaction.unsafe('SELECT rag_create_model_partition($1, $2)', [
					row.model,
					row.dimension,
				]);
				ensured.add(key);
			}
			await transaction.unsafe(UPSERT_ROW_SQL, upsertRowParams(row));
		}
	});
}

/**
 * Stored source_hash per chunk for a record under one model, keyed
 * "componentTipo|lang|chunkIndex". Drives the indexer's hash-diff (skip a chunk
 * whose recomputed hash matches). Model-scoped.
 */
export async function diffHashes(
	locator: RecordLocator,
	model: string,
	modality?: string,
): Promise<Map<string, string>> {
	// MODALITY SCOPING IS LOAD-BEARING, not a convenience. The indexer's text and
	// image passes each treat "stored keys I did not produce" as orphans to
	// delete. Without this filter, the two halves see each other's rows and each
	// deletes the other's — and since both then report success, the queue marks
	// the record converged and never retries. That is invisible until the index
	// is empty. Model names are NOT a reliable separator: a joint image+text
	// model (CLIP, jina-clip) is a single name by design.
	const rows = (await ragSql.unsafe(
		`SELECT component_tipo, lang, chunk_index, source_hash
		 FROM rag_embeddings
		 WHERE section_tipo = $1 AND section_id = $2 AND model = $3
		   AND ($4::text IS NULL OR modality = $4)`,
		[locator.sectionTipo, locator.sectionId, model, modality ?? null],
	)) as {
		component_tipo: string;
		lang: string;
		chunk_index: number | string;
		source_hash: string | null;
	}[];
	const out = new Map<string, string>();
	for (const row of rows) {
		// source_hash is char(64) (fixed-length) — trim the space padding so the
		// stored value compares equal to a freshly computed hash of any length.
		out.set(
			`${row.component_tipo}|${row.lang}|${Number(row.chunk_index)}`,
			(row.source_hash ?? '').trimEnd(),
		);
	}
	return out;
}

/**
 * Prune chunks for one (component, lang, model) whose chunk_index >= validCount —
 * the tail left when a value shrank (validCount=0 removes all). Returns rows removed.
 */
export async function deleteStale(
	locator: RecordLocator,
	componentTipo: string,
	lang: string,
	model: string,
	validCount: number,
	modality?: string,
): Promise<number> {
	// Same reasoning as diffHashes: a prune must never reach across modalities.
	// WRITE DOOR (DELETE … RETURNING — a delete is a delete however it reports).
	await assertTestRagDatabase(ragSql, 'deleteStale');
	const rows = (await ragSql.unsafe(
		`DELETE FROM rag_embeddings
		 WHERE section_tipo = $1 AND section_id = $2 AND component_tipo = $3 AND lang = $4
		   AND model = $5 AND chunk_index >= $6
		   AND ($7::text IS NULL OR modality = $7)
		 RETURNING section_id`,
		[
			locator.sectionTipo,
			locator.sectionId,
			componentTipo,
			lang,
			model,
			Math.max(0, validCount),
			modality ?? null,
		],
	)) as unknown[];
	return rows.length;
}

/** Remove a record's chunks for one modality (e.g. clear 'text' when no text components remain). */
export async function deleteRecordModality(
	locator: RecordLocator,
	modality: string,
): Promise<void> {
	// WRITE DOOR (DELETE).
	await assertTestRagDatabase(ragSql, 'deleteRecordModality');
	await ragSql.unsafe(
		'DELETE FROM rag_embeddings WHERE section_tipo = $1 AND section_id = $2 AND modality = $3',
		[locator.sectionTipo, locator.sectionId, modality],
	);
}

/** Remove every vector for a record (all models/modalities).
 * WRITE DOOR, gated by the delegate: it adds no statement of its own, so the
 * refusal correctly names `deleteRecordChunks`, the door that would have run
 * the DELETE. */
export async function deleteRecord(locator: RecordLocator): Promise<void> {
	await deleteRecordChunks(locator.sectionTipo, locator.sectionId);
}

/** One stored raw vector of a record (used by similar_to / object retrieval). */
export interface StoredRecordVector {
	chunkIndex: number;
	/** The chunk's component (`rag:<group>` for a group chunk) — the seed gate
	 * (retrieval.ts gateSeedVectors) authorizes each seed chunk on it. */
	componentTipo: string;
	/** Parsed chunk_meta (group contributors, image view) — read by the same gate. */
	chunkMeta: Record<string, unknown> | null;
	view: string | null;
	sourceText: string;
	embedding: number[];
}

/**
 * A record's stored raw vectors for a model + modality — used by similar_to and
 * object retrieval to find neighbours WITHOUT re-embedding the seed. Carries the
 * chunk_meta.view + source_text (image context summary). `componentTipo`
 * narrows the SEED to one facet (`rag:<group>`); `view` keeps only the image
 * vectors of that view, filtered BEFORE the limit (a filter after it would
 * judge only the first `limit` vectors and miss a view stored later).
 *
 * BOUNDED (RCX-033): every seed is one dense scan downstream, and a long
 * transcription indexed in several langs holds hundreds of chunks. The CALLER
 * names its bound (`limit`, clamped to the row ceiling) — similar_to passes
 * `similarSeedLimit()`. The rows come back: the request's data lang first, then the
 * FIRST chunk of every stored text before any second chunk (round-robin over
 * component x lang by chunk_index), so the seeds cover the record rather than
 * the head of its longest field.
 */
export interface RecordVectorQuery {
	/** Default 'text'. */
	modality?: string;
	componentTipo?: string;
	/** Image view (`chunk_meta.view`), applied before the limit. */
	view?: string;
	/** The caller's seed bound; clamped to VECTOR_QUERY_ROW_CEILING. */
	limit: number;
}

export async function getRecordVectors(
	locator: RecordLocator,
	model: string,
	query: RecordVectorQuery,
): Promise<StoredRecordVector[]> {
	const modality = query.modality ?? 'text';
	const params: (string | number)[] = [locator.sectionTipo, locator.sectionId, model, modality];
	let where = 'section_tipo = $1 AND section_id = $2 AND model = $3 AND modality = $4';
	if (query.componentTipo !== undefined) {
		params.push(query.componentTipo);
		where += ` AND component_tipo = $${params.length}`;
	}
	if (query.view !== undefined) {
		params.push(query.view);
		where += ` AND chunk_meta->>'view' = $${params.length}`;
	}
	params.push(currentDataLang());
	const langParam = params.length;
	params.push(boundedRowLimit(query.limit));
	const rows = (await ragSql.unsafe(
		`SELECT chunk_index, component_tipo, chunk_meta, source_text, emb FROM (
			SELECT chunk_index, component_tipo, chunk_meta, source_text, embedding::text AS emb,
				(lang IS DISTINCT FROM $${langParam}) AS other_lang,
				ROW_NUMBER() OVER (PARTITION BY component_tipo, lang ORDER BY chunk_index) AS nth
			FROM rag_embeddings
			WHERE ${where}
		 ) seeds
		 ORDER BY other_lang, nth, component_tipo, chunk_index
		 LIMIT $${params.length}`,
		params,
	)) as {
		chunk_index: number | string;
		component_tipo: string;
		chunk_meta: unknown;
		source_text: string | null;
		emb: string | null;
	}[];
	return rows.map((row) => {
		const meta = parseChunkMeta(row.chunk_meta);
		return {
			chunkIndex: Number(row.chunk_index),
			componentTipo: row.component_tipo,
			chunkMeta: meta,
			view: meta && typeof meta.view === 'string' ? meta.view : null,
			sourceText: row.source_text ?? '',
			embedding: parseVectorText(row.emb ?? ''),
		};
	});
}

/** postgres jsonb arrives as an object; tolerate a string too. */
export function parseChunkMeta(raw: unknown): Record<string, unknown> | null {
	if (raw === null || raw === undefined) return null;
	if (typeof raw === 'object') return raw as Record<string, unknown>;
	if (typeof raw === 'string') {
		try {
			return JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return null;
		}
	}
	return null;
}

/**
 * Cosine ANN over one model's partition returning rich Candidates (with modality +
 * chunk_meta + distance), optionally filtered by modality / section scope /
 * max-distance. The image path uses modality:'image'; text uses 'text'. No ACL
 * here — retrieval gates every hit.
 */
export async function queryDense(
	model: string,
	queryVector: number[],
	limit: number,
	filters: DenseFilters = {},
): Promise<Candidate[]> {
	const query = buildQueryDense(model, queryVector, limit, filters);
	const rows = await runDense<RawCandidateRow>(query);
	return rows.map(toCandidate);
}

/** queryDense's filters. */
export interface DenseFilters {
	sectionTipos?: string[];
	modality?: string;
	maxDistance?: number | null;
}

/** queryDense's statement (exported for the index-use gate). */
export function buildQueryDense(
	model: string,
	queryVector: number[],
	limit: number,
	filters: DenseFilters = {},
): BuiltQuery {
	const distance = cosineDistanceSql(queryVector.length);
	const params: (string | number | null)[] = [JSON.stringify(queryVector), model];
	let where = 'model = $2';
	let next = 3;
	const modality = filters.modality ?? 'text';
	where += ` AND modality = $${next}`;
	params.push(modality);
	next++;
	if (filters.sectionTipos && filters.sectionTipos.length > 0) {
		const placeholders = filters.sectionTipos.map((_, i) => `$${next + i}`).join(',');
		where += ` AND section_tipo IN (${placeholders})`;
		params.push(...filters.sectionTipos);
		next += filters.sectionTipos.length;
	}
	let having = '';
	if (filters.maxDistance !== undefined && filters.maxDistance !== null) {
		having = ` AND ${distance} <= $${next}`;
		params.push(filters.maxDistance);
		next++;
	}
	const rowLimit = boundedRowLimit(limit);
	params.push(rowLimit);
	return {
		limit: rowLimit,
		text: `SELECT section_tipo, section_id, component_tipo, lang, chunk_index,
			source_text, source_kind, modality, egress_class, parent_key, chunk_meta,
			${distance} AS distance
		 FROM rag_embeddings
		 WHERE ${where}${having}
		 ORDER BY ${distance}
		 LIMIT $${next}`,
		params,
	};
}

/** Lexical FTS over source_text returning rich Candidates, filterable by section/modality. */
export async function lexicalQuery(
	query: string,
	limit: number,
	filters: { sectionTipos?: string[]; modality?: string } = {},
): Promise<Candidate[]> {
	const params: (string | number)[] = [query];
	let where = `to_tsvector('simple', f_unaccent(COALESCE(source_text, ''))) @@ plainto_tsquery('simple', f_unaccent($1))`;
	let next = 2;
	if (filters.modality) {
		where += ` AND modality = $${next}`;
		params.push(filters.modality);
		next++;
	}
	if (filters.sectionTipos && filters.sectionTipos.length > 0) {
		const placeholders = filters.sectionTipos.map((_, i) => `$${next + i}`).join(',');
		where += ` AND section_tipo IN (${placeholders})`;
		params.push(...filters.sectionTipos);
		next += filters.sectionTipos.length;
	}
	params.push(boundedRowLimit(limit));
	const rows = (await ragSql.unsafe(
		`SELECT section_tipo, section_id, component_tipo, lang, chunk_index,
			source_text, source_kind, modality, egress_class, parent_key, chunk_meta,
			ts_rank(to_tsvector('simple', f_unaccent(COALESCE(source_text, ''))),
				plainto_tsquery('simple', f_unaccent($1))) AS lex_rank
		 FROM rag_embeddings
		 WHERE ${where}
		 ORDER BY lex_rank DESC
		 LIMIT $${next}`,
		params,
	)) as RawCandidateRow[];
	return rows.map(toCandidate);
}

interface RawCandidateRow {
	section_tipo: string;
	/** rag_embeddings.section_id is `integer` — the address arrives typed
	 * (WC-2026-08-10-section-id-int-canonical). The numeric siblings below stay
	 * union-typed: pgvector distances / ts_rank come back as text. */
	section_id: number;
	component_tipo: string;
	lang: string;
	chunk_index: number | string;
	source_text: string | null;
	source_kind: string | null;
	modality: string | null;
	egress_class: string | null;
	parent_key: string | null;
	chunk_meta: unknown;
	distance?: number | string;
	lex_rank?: number | string;
}

/** Map a raw DB row to a Candidate (shared by dense + lexical). */
function toCandidate(row: RawCandidateRow): Candidate {
	const candidate: Candidate = {
		sectionTipo: row.section_tipo,
		sectionId: Number(row.section_id),
		componentTipo: row.component_tipo,
		lang: row.lang,
		chunkIndex: Number(row.chunk_index),
		sourceText: row.source_text,
		sourceKind: row.source_kind,
		modality: row.modality,
		egressClass: row.egress_class,
		parentKey: row.parent_key,
		chunkMeta: parseChunkMeta(row.chunk_meta),
	};
	if (row.distance !== undefined) candidate.distance = Number(row.distance);
	if (row.lex_rank !== undefined) candidate.lexRank = Number(row.lex_rank);
	return candidate;
}

/** Parse a pgvector text literal '[a,b,c]' into a number[]. Lenient by design:
 * `[]` yields [], and any coordinate `Number()` cannot read yields NaN at full
 * width — so a caller that is about to hand the result BACK to pgvector must
 * test usability itself (retrieval.ts `isUsableVector`), not just the length. */
function parseVectorText(text: string): number[] {
	const trimmed = text.trim().replace(/^\[/, '').replace(/\]$/, '');
	if (trimmed === '') return [];
	return trimmed.split(',').map((value) => Number(value));
}

/** Distinct section_ids with at least one vector in a section (reconcile drift). */
export async function listSectionIds(sectionTipo: string): Promise<number[]> {
	// `integer` column — the address arrives typed (WC-2026-08-10-section-id-int-canonical).
	const rows = (await ragSql.unsafe(
		'SELECT DISTINCT section_id FROM rag_embeddings WHERE section_tipo = $1',
		[sectionTipo],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/** Close the RAG pool (tests/shutdown). */
export async function closeRagPool(): Promise<void> {
	await ragSql.end();
}

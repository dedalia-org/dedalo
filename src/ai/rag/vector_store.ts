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
 * test key outrank both operator spellings — and since Q2.4 the pool is built
 * lazily on first use (`ragPool()`), while a key set AFTER that first use leaves
 * the pool on the installation's index with the guard ARMED. Writes refuse there;
 * reads do not. The reads are ungated because reads cannot corrupt, not because
 * they cannot arrive.
 */

import { resolve } from 'node:path';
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
import { sqlStateOf } from '../../core/db/sql_state.ts';
import { DedaloError } from '../../core/errors/index.ts';
import {
	CREATE_DATABASE_ENCODING_CLAUSE,
	databaseEncodingProblem,
} from '../../core/install/database_encoding.ts';
import { currentDataLang } from '../../core/resolve/request_lang.ts';
import { boundedRowLimit } from '../bounds.ts';
import { assertTestRagDatabase, testRagDatabaseName } from './test_rag_db.ts';
import type { Candidate, EmbeddingRow, RecordLocator } from './types.ts';
import {
	boundVectorPool,
	type VectorPool,
	type VectorPoolLimits,
	type VectorStatements,
} from './vector_pool.ts';

/** PostgreSQL's `sslmode` words, which Bun.sql takes for `tls` (DEDALO_RAG_DB_SSLMODE, DB_SSLMODE). */
type RagTlsMode = 'disable' | 'allow' | 'prefer' | 'require' | 'verify-ca' | 'verify-full';

/** The vector pool's bounds: four connections, the matrix pools' two timeouts. */
const RAG_POOL_LIMITS: VectorPoolLimits = {
	max: 4,
	acquireTimeoutMs: config.ops.dbAcquireTimeoutMs,
	statementTimeoutMs: config.ops.dbStatementTimeoutMs,
};

/**
 * Separate RAG database (never the matrix DB — vectors are rebuildable).
 * Connection facts default to the matrix DB server; the PHP rag-catalog keys
 * (DEDALO_RAG_DB_HOSTNAME_CONN / PORT / USERNAME / PASSWORD / SOCKET_CONN, and
 * DEDALO_RAG_DB_SSLMODE)
 * override them when the pgvector database lives on a DIFFERENT server.
 */
function buildRagSqlOptions(limits: VectorPoolLimits): ConstructorParameters<typeof SQL>[0] {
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
	const commonOptions = {
		database,
		username: user,
		password: password || undefined,
		// ALWAYS explicit, as on the matrix pools (core/db/pool.ts): without `tls` Bun
		// reads the ambient PGSSLMODE. This database has its own mode, because it may live
		// on another host; unset, the key's default is DB_SSLMODE (RDA-872).
		tls: readString('DEDALO_RAG_DB_SSLMODE') as RagTlsMode,
		max: limits.max,
		...startupCeiling(limits.statementTimeoutMs),
	};
	return { ...commonOptions, ...bunSqlTransportOptions(resolvePgTransport(ragEndpoint())) };
}

/** The request ceiling, in the startup packet (RDA-1427; vector_pool.ts); 0 = no ceiling. */
function startupCeiling(ms: number): { connection?: { statement_timeout: string } } {
	return ms > 0 ? { connection: { statement_timeout: String(ms) } } : {};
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

/** Lazily built RAG pool (holds connections only — no request state; ended by closeRagPool). */
let cachedRagPool: VectorPool | null = null;

/** Return the shared RAG pool, constructing it lazily on first use (Q2.4). */
function ragPool(): VectorPool {
	if (cachedRagPool === null) cachedRagPool = openRagPool(RAG_POOL_LIMITS);
	return cachedRagPool;
}

/** A pool on the vector database, behind its bounds (vector_pool.ts). */
function openRagPool(limits: VectorPoolLimits): VectorPool {
	return boundVectorPool(new SQL(buildRagSqlOptions(limits)), limits);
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

/** Remove every chunk of one record (record deletion hook). */
export async function deleteRecordChunks(sectionTipo: string, sectionId: number): Promise<void> {
	// WRITE DOOR (DELETE): the whole of one record's index, in any model.
	await assertTestRagDatabase(ragPool(), 'deleteRecordChunks');
	await ensureRagSchema();
	await clearRecordEmpty({ sectionTipo, sectionId });
	await ragPool().unsafe('DELETE FROM rag_embeddings WHERE section_tipo = $1 AND section_id = $2', [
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
	/** The model and query-vector width a dense statement casts to (checked against the registry). */
	vector?: { model: string; dimension: number };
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
 * It keeps scanning only up to pgvector's own caps ({@link denseRows}).
 */
export async function runDense<T>(query: BuiltQuery): Promise<T[]> {
	return ragPool().begin(async (transaction) => {
		const { registry } = await applyDenseScanSettings(transaction, query.limit);
		if (registry && query.vector !== undefined) {
			await assertRegisteredDimension(transaction, query.vector);
		}
		return denseRows<T>(transaction, query);
	});
}

/**
 * The statement's rows, a SHORT answer confirmed (RDA-831). The iterative scan stops at
 * `hnsw.max_scan_tuples` (20000 by default) or its memory cap, so a filter that keeps a
 * minority of a large partition can come back short with matching rows farther along — and
 * every caller reads "short" as "the store has nothing more". A short answer is therefore
 * asked again with index scans off: an exact scan, over rows the filter leaves few of
 * (the scope's btree still serves it as a bitmap). Exported for its gate.
 */
async function denseRows<T>(transaction: VectorStatements, query: BuiltQuery): Promise<T[]> {
	const rows = (await transaction.unsafe(query.text, query.params)) as T[];
	if (rows.length >= query.limit) return rows;
	// Sort and sequential scan on: a server tuned with either off would keep the index.
	await transaction.unsafe(
		`SELECT set_config('enable_indexscan', 'off', true), set_config('enable_sort', 'on', true),
			set_config('enable_seqscan', 'on', true)`,
	);
	// Its own statement text: the prepared one may hold a cached plan over the index.
	return (await transaction.unsafe(`${query.text} /* exact */`, query.params)) as T[];
}

/**
 * A query vector whose width differs from the one the model's index was built for
 * (rag_model_partition) is `rag.dimension_mismatch` — never the cast error the index
 * expression would raise, classified `internal.unexpected` (audit P3-22).
 */
async function assertRegisteredDimension(
	transaction: VectorStatements,
	vector: { model: string; dimension: number },
): Promise<void> {
	const rows = (await transaction.unsafe(
		'SELECT dimension FROM rag_model_partition WHERE model = $1',
		[vector.model],
	)) as { dimension: number }[];
	const registered = rows[0]?.dimension;
	if (registered === undefined || Number(registered) === vector.dimension) return;
	throw new DedaloError('rag.dimension_mismatch', {
		coordinates: {
			model: vector.model,
			dimension: vector.dimension,
			registered: Number(registered),
		},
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
): Promise<{ registry: boolean }> {
	const efSearch = String(Math.max(HNSW_EF_SEARCH_FLOOR, Math.trunc(limit)));
	const rows = (await transaction.unsafe(
		`SELECT extversion,
			set_config('hnsw.ef_search', $1, true) AS ef_search,
			CASE WHEN ${PGVECTOR_ITERATIVE_SCAN_SQL}
				THEN set_config('hnsw.iterative_scan', 'strict_order', true) END AS iterative_scan,
			to_regclass('rag_model_partition') IS NOT NULL AS registry
		FROM pg_extension WHERE extname = 'vector'`,
		[efSearch],
	)) as { extversion: string; iterative_scan: string | null; registry: boolean }[];
	const installed = rows[0];
	if (installed?.iterative_scan !== 'strict_order') {
		throw new DedaloError('rag.store_unsupported', {
			message: `pgvector ${installed?.extversion ?? '(not installed)'} in the vector database is older than ${PGVECTOR_MIN_VERSION}: upgrade it (ALTER EXTENSION vector UPDATE)`,
			coordinates: { extversion: installed?.extversion ?? 'not installed' },
		});
	}
	// A database not yet upgraded to the partition registry (a read before any write).
	return { registry: installed.registry === true };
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
		vector: { model, dimension: queryEmbedding.length },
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
 * `sectionTipos` is the scope pushdown (see denseSearch). `models` names the partitions
 * that count: text rows of the active text model, image context rows of the active image
 * model (null = the image layer is off: none). A retired model's rows keep the text of the
 * day they were written, so they are never searched (SEC7-122, RDA-464). */
export async function lexicalSearch(
	query: string,
	limit: number,
	componentTipo?: string,
	sectionTipos?: readonly string[],
	models?: { text: string; image: string | null },
): Promise<RagHit[]> {
	const params: (string | number)[] = [query];
	let where = `to_tsvector('simple', f_unaccent(COALESCE(source_text, '')))
			@@ plainto_tsquery('simple', f_unaccent($1))`;
	if (models !== undefined) {
		params.push(models.text);
		const legs = [`(modality = 'text' AND model = $${params.length})`];
		if (models.image !== null) {
			params.push(models.image);
			legs.push(`(modality = 'image' AND model = $${params.length})`);
		}
		where += ` AND (${legs.join(' OR ')})`;
	}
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
	const rows = (await ragPool().unsafe(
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

/**
 * The sha256 of install/db/rag_embeddings.sql: the schema IDENTITY a vector database is
 * stamped with (`rag_schema_meta.sha256`) once the file is applied. Any edit of the file
 * reds test/unit/rag_partition_registry_native until this is updated — and updating it
 * is all an upgrade takes: every install whose stamp differs re-applies the file on its
 * next write. No version number exists to forget to bump.
 */
export const RAG_SCHEMA_SHA256 = 'c9bfa16226c7765bb309cca1c7ebb3aa8c4fff6f45af293826f17c5e0bd6ebb5';

/** The vendored schema, applied by ensureRagSchema (the install ships install/db/). */
const RAG_SCHEMA_FILE = resolve(
	import.meta.dir,
	'..',
	'..',
	'..',
	'install',
	'db',
	'rag_embeddings.sql',
);

/** How long a schema upgrade waits for a lock before failing (retried on the next write). */
const RAG_SCHEMA_LOCK_TIMEOUT = '5s';

/** The SQLSTATE rag_create_model_partition raises for a dimension other than the registered one. */
const DIMENSION_MISMATCH_STATE = 'DRD01';

/** The schema a vector database is stamped with; null before any stamp (or any table). */
async function stampedSchema(db: VectorStatements): Promise<string | null> {
	const present = (await db.unsafe(
		"SELECT to_regclass('rag_schema_meta') IS NOT NULL AS present",
	)) as Array<{ present: boolean }>;
	if (present[0]?.present !== true) return null;
	// Read through to_jsonb: the column is absent on a table an earlier file created.
	const rows = (await db.unsafe(
		"SELECT to_jsonb(m) ->> 'sha256' AS sha256 FROM rag_schema_meta m",
	)) as Array<{
		sha256: string | null;
	}>;
	return rows[0]?.sha256 ?? null;
}

/**
 * The database encoding policy (core/install/database_encoding.ts) at this database's
 * door (RDA-1745): under SQL_ASCII the word search misses text silently, under LATIN1 a
 * record with any other letter fails its insert on every attempt. Not retryable: the
 * drain parks the marker under the code and logs these words.
 */
async function refuseNonUtf8Store(db: VectorStatements): Promise<void> {
	const [measured] = (await db.unsafe(
		`SELECT current_database() AS database, pg_encoding_to_char(encoding) AS encoding
			FROM pg_database WHERE datname = current_database()`,
	)) as Array<{ database: string; encoding: string }>;
	const database = measured?.database ?? '(unknown)';
	const encoding = measured?.encoding ?? null;
	const problem = databaseEncodingProblem(database, encoding);
	if (problem === null) return;
	throw new DedaloError('rag.store_unsupported', {
		message: `${problem}. Drop this vector database, create it again (CREATE DATABASE ${database} ${CREATE_DATABASE_ENCODING_CLAUSE}) and re-index: its content is rebuilt from the records`,
		coordinates: { database, encoding: encoding ?? 'unread' },
	});
}

/**
 * THE UPGRADE PATH of an existing vector database (audit P3-22): a database whose stamp
 * is not RAG_SCHEMA_SHA256 gets the vendored schema re-applied and stamped — idempotent
 * DDL, ONE transaction, serialized by an advisory lock and re-checked under it, so two
 * writers upgrade once. Every write door that provisions a partition calls it first; an
 * up-to-date database costs two catalog reads. A database that is not UTF8 is refused
 * before anything is applied, so it is never stamped.
 */
export async function ensureRagSchema(): Promise<void> {
	// WRITE DOOR (schema DDL).
	await assertTestRagDatabase(ragPool(), 'ensureRagSchema');
	if ((await stampedSchema(ragPool())) === RAG_SCHEMA_SHA256) return;
	await refuseNonUtf8Store(ragPool());
	const ddl = await Bun.file(RAG_SCHEMA_FILE).text();
	await ragPool().begin(
		async (transaction) => {
			// Bounded: a contended upgrade (another upgrader, or the parent index DDL queued
			// behind a long writer) fails fast as a retryable write failure, never a stall.
			await transaction.unsafe(`SET LOCAL lock_timeout = '${RAG_SCHEMA_LOCK_TIMEOUT}'`);
			await transaction.unsafe("SELECT pg_advisory_xact_lock(hashtext('rag_schema'))");
			if ((await stampedSchema(transaction)) === RAG_SCHEMA_SHA256) return;
			// One simple-protocol batch: the file carries dollar-quoted function bodies.
			await transaction.unsafe(ddl);
			await transaction.unsafe('UPDATE rag_schema_meta SET sha256 = $1', [RAG_SCHEMA_SHA256]);
		},
		{ unbounded: true },
	);
}

/**
 * A provisioning failure, typed: the registry's dimension refusal is the operator's
 * `rag.dimension_mismatch` (rebuild the model's index), anything else propagates as is.
 */
function partitionFailure(error: unknown, model: string, dimension: number): unknown {
	if (sqlStateOf(error) !== DIMENSION_MISMATCH_STATE) return error;
	return new DedaloError('rag.dimension_mismatch', {
		coordinates: { model, dimension },
		cause: error,
	});
}

/** One `rag_create_model_partition` call, its dimension refusal typed. */
async function provisionPartition(
	db: VectorStatements,
	model: string,
	dimension: number,
): Promise<void> {
	try {
		await db.unsafe('SELECT rag_create_model_partition($1, $2)', [model, dimension]);
	} catch (error) {
		throw partitionFailure(error, model, dimension);
	}
}

/** Idempotently provision a per-model partition + its typed column & HNSW index. */
export async function ensureModelPartitionTyped(model: string, dimension: number): Promise<void> {
	// WRITE DOOR (partition DDL, via the stored procedure).
	await assertTestRagDatabase(ragPool(), 'ensureModelPartitionTyped');
	await ensureRagSchema();
	await ragPool().begin((transaction) => provisionPartition(transaction, model, dimension), {
		unbounded: true,
	});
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
	await assertTestRagDatabase(ragPool(), 'upsertEmbeddingRows');
	await ensureRagSchema();
	const ensured = new Set<string>();
	await ragPool().begin(
		async (transaction) => {
			for (const row of rows) {
				const key = `${row.model}|${row.dimension}`;
				if (!ensured.has(key)) {
					await provisionPartition(transaction, row.model, row.dimension);
					ensured.add(key);
				}
				await transaction.unsafe(UPSERT_ROW_SQL, upsertRowParams(row));
			}
		},
		{ unbounded: true },
	);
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
	const rows = (await ragPool().unsafe(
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
	await assertTestRagDatabase(ragPool(), 'deleteStale');
	const rows = (await ragPool().unsafe(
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
	await assertTestRagDatabase(ragPool(), 'deleteRecordModality');
	await ensureRagSchema();
	// The section no longer declares text: "nothing to embed" stops being an answer too.
	if (modality === 'text') await clearRecordEmpty(locator);
	await ragPool().unsafe(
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
	const rows = (await ragPool().unsafe(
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
		vector: { model, dimension: queryVector.length },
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
	filters: { sectionTipos?: string[]; modality?: string; model?: string } = {},
): Promise<Candidate[]> {
	const params: (string | number)[] = [query];
	let where = `to_tsvector('simple', f_unaccent(COALESCE(source_text, ''))) @@ plainto_tsquery('simple', f_unaccent($1))`;
	let next = 2;
	// SEC7-122: scope lexical object retrieval to the active model partition when provided.
	if (filters.model) {
		where += ` AND model = $${next}`;
		params.push(filters.model);
		next++;
	}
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
	const rows = (await ragPool().unsafe(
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

/** Forget that a record had nothing to embed, in every model. */
async function clearRecordEmpty(locator: RecordLocator): Promise<void> {
	// WRITE DOOR (DELETE).
	await assertTestRagDatabase(ragPool(), 'clearRecordEmpty');
	await ragPool().unsafe(
		'DELETE FROM rag_record_empty WHERE section_tipo = $1 AND section_id = $2',
		[locator.sectionTipo, locator.sectionId],
	);
}

/**
 * State whether a finished text pass of `model` left the record with nothing stored
 * (`rag_record_empty`): such a record is indexed, not missing (RDA-564). `waitsOn`: the
 * records its UNSTORED documents were read through — a record with other rows keeps a mark
 * for them too, or a linked term written later would never reach it (RDA-832).
 */
export async function setRecordEmpty(
	locator: RecordLocator,
	model: string,
	empty: boolean,
	waitsOn: readonly RecordLocator[] = [],
): Promise<void> {
	// WRITE DOOR.
	await assertTestRagDatabase(ragPool(), 'setRecordEmpty');
	await ensureRagSchema();
	const address = [locator.sectionTipo, locator.sectionId, model];
	if (!empty && waitsOn.length === 0) {
		await ragPool().unsafe(
			'DELETE FROM rag_record_empty WHERE section_tipo = $1 AND section_id = $2 AND model = $3',
			address,
		);
		return;
	}
	await ragPool().unsafe(
		`INSERT INTO rag_record_empty (section_tipo, section_id, model, depends_on)
			VALUES ($1, $2, $3, $4::text::jsonb)
			ON CONFLICT (section_tipo, section_id, model)
			DO UPDATE SET depends_on = EXCLUDED.depends_on, updated_at = now()`,
		[...address, JSON.stringify(waitsOn)],
	);
}

/** Whether this database already holds `rag_record_empty` (a read before the first write). */
async function hasEmptyRecordTable(): Promise<boolean> {
	const rows = (await ragPool().unsafe(
		"SELECT to_regclass('rag_record_empty') IS NOT NULL AS present",
	)) as { present: boolean }[];
	return rows[0]?.present === true;
}

/**
 * Distinct section_ids of a section the store holds ANYTHING about, in any model or
 * modality: the reconcile's orphan side (a deleted record's image row is an orphan too).
 */
export async function listSectionIds(sectionTipo: string): Promise<number[]> {
	const empties = (await hasEmptyRecordTable())
		? ' UNION SELECT section_id FROM rag_record_empty WHERE section_tipo = $1'
		: '';
	// `integer` column — the address arrives typed (WC-2026-08-10-section-id-int-canonical).
	const rows = (await ragPool().unbounded(
		`SELECT DISTINCT section_id FROM rag_embeddings WHERE section_tipo = $1${empties}`,
		[sectionTipo],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/**
 * The section_ids whose TEXT the active model has indexed: a text row of `model`, or a
 * finished pass that had nothing to store. The reconcile's missing side (RDA-564).
 */
export async function listIndexedTextIds(sectionTipo: string, model: string): Promise<number[]> {
	const empties = (await hasEmptyRecordTable())
		? ' UNION SELECT section_id FROM rag_record_empty WHERE section_tipo = $1 AND model = $2'
		: '';
	const rows = (await ragPool().unbounded(
		`SELECT DISTINCT section_id FROM rag_embeddings
		 WHERE section_tipo = $1 AND model = $2 AND modality = 'text'${empties}`,
		[sectionTipo, model],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/**
 * The records whose documents were resolved THROUGH `target` — the stored ones
 * (chunk_meta.depends_on) and those that had no text to store (rag_record_empty) — one page in address order after `after`: what a write to `target` makes stale.
 */
export async function listDependentRecords(
	target: RecordLocator,
	after: RecordLocator | null,
	limit: number,
): Promise<RecordLocator[]> {
	// An older vector database has no `depends_on` there until its next write.
	await ensureRagSchema();
	const rows = (await ragPool().unbounded(
		`SELECT section_tipo, section_id FROM (
			SELECT section_tipo, section_id FROM rag_embeddings
			 WHERE (chunk_meta -> 'depends_on') @> $1::text::jsonb
			UNION
			SELECT section_tipo, section_id FROM rag_record_empty
			 WHERE depends_on @> $1::text::jsonb
		 ) host
		 WHERE (section_tipo, section_id) > ($2, $3::integer)
		   AND (section_tipo, section_id) <> ($5, $6::integer)
		 ORDER BY section_tipo, section_id
		 LIMIT $4`,
		[
			JSON.stringify([{ sectionTipo: target.sectionTipo, sectionId: target.sectionId }]),
			after?.sectionTipo ?? '',
			after?.sectionId ?? 0,
			boundedRowLimit(limit),
			target.sectionTipo,
			target.sectionId,
		],
	)) as { section_tipo: string; section_id: number }[];
	return rows.map((row) => ({
		sectionTipo: row.section_tipo,
		sectionId: Number(row.section_id),
	}));
}

/** Close the RAG pool if it was constructed (tests/shutdown, Q2.4). */
export async function closeRagPool(): Promise<void> {
	if (cachedRagPool === null) return;
	const pool = cachedRagPool;
	cachedRagPool = null;
	await pool.end();
}

export const __test = { ragPool, openRagPool, denseRows };

/**
 * RAG dirty-marker queue (TS port of core/rag/class.rag_queue.php; reference
 * `src/ai/rag2/src/rag_queue.ts`, Brick 3), on this branch's matrix Bun.sql pool.
 *
 * The marker table `rag_index_queue` lives in the MATRIX database (dedalo7_mib),
 * so enqueue runs on the SAME connection as the editor save and a DOWN vector
 * store can never block a save. The vectors live in dedalo7_rag; the two are
 * NEVER joined.
 *
 * A record's documents may hold text READ THROUGH other records (a linked term's
 * label, RDA-463). So a processed 'index'/'delete' marker also queues the records whose
 * stored rows depend on that one, as 'host' markers: an index pass that queues nobody
 * further, so a cycle of links ends. They run after every directly edited record. A
 * host whose document had no text yet is found by the targets its last pass read
 * (rag_record_empty.depends_on, RDA-832).
 *
 * A 'delete' marker is a claim about the matrix, and the matrix is asked again when it
 * runs: a record that stands is indexed instead (RDA-1766). A reconcile's marker rests on
 * an id snapshot, so it never replaces one that waits: that one is newer truth.
 *
 * enqueue() is BEST-EFFORT (swallows every error). drain() is single-flighted
 * with a Postgres advisory lock and deletes only the row whose observed
 * enqueued_at is unchanged, so an edit landing mid-drain is preserved. Failed
 * records back off exponentially; past the attempt cap a marker is PARKED —
 * kept, retried at the backoff cap, counted by stats().parked and logged — and
 * NEVER dropped (RCX-157: a dropped 'index' marker left the record's vectors
 * stale forever with no trace; only a later save of the record re-queued it).
 *
 * No module-global mutable state: the matrix queryer is INJECTED.
 */

import { sql } from '../../core/db/postgres.ts';
import { type DedaloError, isDedaloError, specOf } from '../../core/errors/index.ts';
import { findRecordTable } from '../../core/ontology/resolver.ts';
import { buildRagIndexer } from './indexer.ts';
import type { RecordLocator } from './types.ts';

/** The desired action recorded against a queued record. */
export type RagQueueOp = 'index' | 'delete' | 'host';

/** The stored `op` (varchar(8)); a value this engine does not know re-indexes. */
function queueOp(stored: string): RagQueueOp {
	return stored === 'delete' || stored === 'host' ? stored : 'index';
}

/**
 * The minimal matrix-DB read/write surface the queue needs — a parameterised
 * `query(text, params)` returning rows. Kept as a narrow interface so the queue
 * is unit-testable with an in-memory fake.
 */
export interface MatrixQueryer {
	query<T = unknown>(text: string, params?: unknown[]): Promise<T[]>;
	/**
	 * Reserve a single dedicated connection (optional). The drain uses it so its
	 * advisory lock/unlock and all its statements run on ONE session — a pooled
	 * lock+unlock could otherwise land on different connections and leak the lock.
	 * Absent on the in-memory test fake (which is inherently single-session).
	 */
	reserve?(): Promise<MatrixSession>;
}

/** A reserved single-connection session (release it when done). */
export interface MatrixSession extends MatrixQueryer {
	release(): void;
}

/**
 * A record-indexing engine the drain dispatches to. `indexRecord` returns true on
 * success (or a clean no-op), false on a RETRYABLE failure (so the queue retries
 * with backoff). `deleteRecord` removes a record's vectors.
 */
export interface RagIndexerLike {
	indexRecord(locator: RecordLocator): Promise<boolean>;
	deleteRecord(locator: RecordLocator): Promise<boolean>;
	/** One page of the records whose stored rows were resolved through `target`. */
	dependentsOf?(target: RecordLocator, after: RecordLocator | null): Promise<RecordLocator[]>;
}

export interface DrainOptions {
	/** Max markers to claim in one drain pass. Default 100. */
	batch?: number;
	/** Attempts after which a failing marker is PARKED (kept, never dropped). Default 5. */
	maxAttempts?: number;
}

export interface QueueStats {
	pending: number;
	ready: number;
	blocked: number;
	failed: number;
	/** Markers past the attempt cap: still queued, retried at the backoff cap. */
	parked: number;
	oldestAgeSec: number | null;
}

/** Operational snapshot of one drain pass. */
export interface DrainResult {
	processed: number;
	failed: number;
	/** Markers that reached the attempt cap in this pass (kept, never dropped). */
	parked: number;
	/** false when another worker held the advisory lock (this pass was a no-op). */
	ranSingleFlight: boolean;
}

/** Advisory-lock key that single-flights the drain across workers (matches PHP). */
const DRAIN_LOCK_KEY = 918273645;
const DEFAULT_BATCH = 100;
const DEFAULT_MAX_ATTEMPTS = 5;
/** Backoff cap in minutes (matches PHP). */
const BACKOFF_CAP_MIN = 30;

export class RagQueue {
	constructor(private readonly db: MatrixQueryer) {}

	/**
	 * Mark a record dirty (best-effort; NEVER throws). `op` defaults to 'index'.
	 * The save/delete hook also guards + try/catches this, but the swallow here is
	 * the load-bearing guarantee: a queue write must never fail a save.
	 */
	async enqueue(locator: RecordLocator, op: RagQueueOp = 'index'): Promise<void> {
		try {
			await this.enqueueOrThrow(locator, op);
		} catch {
			// Never propagate — a queue failure must not fail the save.
		}
	}

	/**
	 * The same marker write, for an OPERATOR job that must report what it really
	 * queued (rag_drain --reindex / --reconcile, the rag_index reconcile): a failed
	 * write rejects instead of vanishing, and the answer says whether a marker was
	 * WRITTEN — false for a locator that addresses no record (section_id < 1, no
	 * tipo), which writes nothing and must not be counted as queued (audit P2-9).
	 * `waiting: 'keep'` (the presence reconcile) leaves the op and the age of a marker that
	 * waits already and only makes it due now; it counts as written, for it will run.
	 * Never call it from a save path — that is what `enqueue` is for.
	 */
	async enqueueOrThrow(
		locator: RecordLocator,
		op: RagQueueOp = 'index',
		waiting: 'replace' | 'keep' = 'replace',
	): Promise<boolean> {
		if (locator.sectionId < 1 || locator.sectionTipo === '') return false;
		await this.db.query(
			`INSERT INTO rag_index_queue
						(section_tipo, section_id, op, attempts, last_error, next_attempt_at, enqueued_at)
					VALUES ($1, $2, $3, 0, NULL, now(), now())
					ON CONFLICT (section_tipo, section_id)
					DO UPDATE SET
						op = CASE WHEN $4::boolean THEN rag_index_queue.op ELSE EXCLUDED.op END,
						attempts = 0,
						last_error = NULL,
						next_attempt_at = now(),
						enqueued_at = CASE WHEN $4::boolean THEN rag_index_queue.enqueued_at ELSE now() END`,
			[locator.sectionTipo, locator.sectionId, op, waiting === 'keep'],
		);
		return true;
	}

	/**
	 * Drain up to `batch` ready markers oldest-first, single-flighted via a Postgres
	 * advisory lock. On success deletes the marker only if its observed enqueued_at
	 * is unchanged (an edit that re-enqueued mid-drain survives). On a retryable
	 * failure applies exponential backoff (2^attempt minutes, capped) and bumps
	 * attempts; past maxAttempts the row is PARKED at the backoff cap — retried
	 * slowly, visible in stats(), never dropped.
	 */
	async drain(opts: DrainOptions = {}): Promise<DrainResult> {
		const batch = Math.max(1, opts.batch ?? DEFAULT_BATCH);
		const maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
		const result: DrainResult = {
			processed: 0,
			failed: 0,
			parked: 0,
			ranSingleFlight: false,
		};

		// Run the whole pass on ONE connection when the queryer supports it, so the
		// advisory lock/unlock and every statement share a session (see MatrixQueryer).
		const session = this.db.reserve ? await this.db.reserve() : null;
		const db: MatrixQueryer = session ?? this.db;
		try {
			// single-flight: bail if another drain holds the lock
			const lock = await db.query<{ got: boolean }>('SELECT pg_try_advisory_lock($1) AS got', [
				DRAIN_LOCK_KEY,
			]);
			if (!toBool(lock[0]?.got)) return result;
			result.ranSingleFlight = true;

			try {
				const rows = await db.query<RawQueueRow>(
					// Fresh work FIRST: a parked marker (past the cap, retried at the backoff
					// cap) is claimed only when the batch has room left — otherwise a
					// collection's permanently failing records would hold the head of
					// the queue and starve every new edit behind them.
					`SELECT section_tipo, section_id, op, attempts, enqueued_at::text AS enqueued_at
						FROM rag_index_queue
						WHERE next_attempt_at <= now()
						ORDER BY (attempts >= $2) ASC, (op = 'host') ASC, enqueued_at ASC
						LIMIT $1`,
					[batch, maxAttempts],
				);

				for (const r of rows) {
					const locator: RecordLocator = {
						sectionTipo: String(r.section_tipo),
						sectionId: Number(r.section_id),
					};
					const op = queueOp(r.op);
					const attempts = Number(r.attempts);
					const observedTs = String(r.enqueued_at);

					let ok = false;
					let refusal: DedaloError | null = null;
					try {
						ok = await this.runMarker(db, locator, op);
					} catch (error) {
						// A thrown indexer is a retryable failure — unless the registry says
						// the refusal is not: then it is parked at once under its code.
						refusal = nonRetryable(error);
					}

					if (ok) {
						// delete only if not re-enqueued meanwhile (newer enqueued_at survives)
						await db.query(
							`DELETE FROM rag_index_queue
								WHERE section_tipo=$1 AND section_id=$2 AND enqueued_at=$3::timestamptz`,
							[locator.sectionTipo, locator.sectionId, observedTs],
						);
						result.processed++;
					} else {
						result.failed++;
						const marker = { locator, op, attempts, observedTs, refusal };
						if (await parkOrBackOff(db, marker, maxAttempts)) result.parked++;
					}
				}
			} finally {
				await db.query('SELECT pg_advisory_unlock($1)', [DRAIN_LOCK_KEY]);
			}
		} finally {
			session?.release();
		}

		return result;
	}

	/**
	 * Operational snapshot for monitoring — queue depth, ready/blocked counts, failed
	 * (attempts>0), oldest pending age. Cheap; safe to expose via an API.
	 */
	async stats(maxAttempts: number = DEFAULT_MAX_ATTEMPTS): Promise<QueueStats> {
		const rows = await this.db.query<RawStatsRow>(
			`SELECT
					count(*) AS pending,
					count(*) FILTER (WHERE next_attempt_at <= now()) AS ready,
					count(*) FILTER (WHERE next_attempt_at > now()) AS blocked,
					count(*) FILTER (WHERE attempts > 0) AS failed,
					count(*) FILTER (WHERE attempts >= $1) AS parked,
					EXTRACT(EPOCH FROM (now() - min(enqueued_at)))::int AS oldest_age_sec
				FROM rag_index_queue`,
			[Math.max(1, maxAttempts)],
		);
		const row = rows[0];
		return {
			pending: Number(row?.pending ?? 0),
			ready: Number(row?.ready ?? 0),
			blocked: Number(row?.blocked ?? 0),
			failed: Number(row?.failed ?? 0),
			parked: Number(row?.parked ?? 0),
			oldestAgeSec:
				row?.oldest_age_sec === null || row?.oldest_age_sec === undefined
					? null
					: Number(row.oldest_age_sec),
		};
	}

	// The drain dispatch points are injected via setIndexer(); kept private so the
	// queue owns the dispatch protocol (op → method).
	private indexer: RagIndexerLike | null = null;

	/** Bind the record-indexing engine the drain dispatches to. Returns this. */
	setIndexer(indexer: RagIndexerLike): this {
		this.indexer = indexer;
		return this;
	}

	/** One marker's work; false = retry it (a fan-out that failed included). */
	private async runMarker(
		db: MatrixQueryer,
		locator: RecordLocator,
		op: RagQueueOp,
	): Promise<boolean> {
		const done =
			op === 'delete' ? await this.indexerDelete(locator) : await this.indexerIndex(locator);
		if (done && op !== 'host') await this.enqueueHosts(db, locator);
		return done;
	}

	/** Queue every record whose stored rows were resolved through `target` (header). */
	private async enqueueHosts(db: MatrixQueryer, target: RecordLocator): Promise<void> {
		if (this.indexer?.dependentsOf === undefined) return;
		let after: RecordLocator | null = null;
		for (;;) {
			const hosts: RecordLocator[] = await this.indexer.dependentsOf(target, after);
			const last = hosts.at(-1);
			if (last === undefined) return;
			// DO NOTHING: a marker already waiting does at least this much.
			await db.query(
				`INSERT INTO rag_index_queue (section_tipo, section_id, op)
					SELECT host."sectionTipo", host."sectionId", 'host'
					FROM jsonb_to_recordset($1::text::jsonb) AS host("sectionTipo" varchar, "sectionId" integer)
					ON CONFLICT (section_tipo, section_id) DO NOTHING`,
				[JSON.stringify(hosts)],
			);
			after = last;
		}
	}

	private async indexerIndex(locator: RecordLocator): Promise<boolean> {
		if (this.indexer === null) return false;
		return this.indexer.indexRecord(locator);
	}

	private async indexerDelete(locator: RecordLocator): Promise<boolean> {
		if (this.indexer === null) return false;
		return this.indexer.deleteRecord(locator);
	}
}

/** One failed marker as the drain observed it. */
interface FailedMarker {
	locator: RecordLocator;
	op: RagQueueOp;
	attempts: number;
	observedTs: string;
	/** A refusal the registry marks not retryable (parks at once), else null. */
	refusal: DedaloError | null;
}

/** The error when it is a DedaloError whose code the registry marks NOT retryable. */
function nonRetryable(error: unknown): DedaloError | null {
	return isDedaloError(error) && !specOf(error.code).retryable ? error : null;
}

/** The attempts a failed marker is recorded at: a non-retryable refusal jumps to the cap. */
function nextAttempts(marker: FailedMarker, maxAttempts: number): number {
	return marker.refusal === null ? marker.attempts + 1 : Math.max(marker.attempts + 1, maxAttempts);
}

/**
 * Record a failed attempt: back off (2^attempts minutes, capped), or — at the
 * attempt cap — PARK the marker at the cap: kept, retried slowly, logged,
 * never dropped (RCX-157). Returns whether it parked.
 */
async function parkOrBackOff(
	db: MatrixQueryer,
	marker: FailedMarker,
	maxAttempts: number,
): Promise<boolean> {
	const { locator, op, attempts, observedTs, refusal } = marker;
	const next = nextAttempts(marker, maxAttempts);
	const parked = next >= maxAttempts;
	// Logged ONCE, on the transition into parked; after that stats().parked
	// carries it (a per-retry line every 30 min per marker is noise, not signal).
	if (attempts < maxAttempts && parked) {
		console.error(
			`[rag] queue: ${op} ${locator.sectionTipo}/${locator.sectionId} ${refusal === null ? `failed ${next} times` : `refused (${refusal.code}: ${refusal.message})`} — parked (retried every ${BACKOFF_CAP_MIN} min after fresh work, never dropped)`,
		);
	}
	const backoffMin = parked ? BACKOFF_CAP_MIN : Math.min(BACKOFF_CAP_MIN, 2 ** (attempts + 1));
	await db.query(
		`UPDATE rag_index_queue
			SET attempts = $6,
					last_error = $4,
					next_attempt_at = now() + ($5 || ' minutes')::interval
			WHERE section_tipo=$1 AND section_id=$2 AND enqueued_at=$3::timestamptz`,
		[
			locator.sectionTipo,
			locator.sectionId,
			observedTs,
			refusal === null ? `indexer returned false (op=${op})` : `${refusal.code} (op=${op})`,
			String(backoffMin),
			next,
		],
	);
	return parked;
}

interface RawQueueRow {
	section_tipo: string;
	/** rag_index_queue.section_id is `integer` (QUEUE_DDL below) — the address
	 * arrives typed (WC-2026-08-10-section-id-int-canonical). */
	section_id: number;
	op: string;
	attempts: number | string;
	enqueued_at: string;
}

interface RawStatsRow {
	pending: number | string;
	ready: number | string;
	blocked: number | string;
	failed: number | string;
	parked: number | string;
	oldest_age_sec: number | string | null;
}

/** Tolerate the 't'/'f'/1 forms a bool can arrive as. */
function toBool(v: unknown): boolean {
	return v === true || v === 't' || v === 'true' || v === 1 || v === '1';
}

// ─────────────────────────────── production wiring ───────────────────────────────

/** The production MatrixQueryer over the matrix Bun.sql pool (dedalo7_mib). */
export function defaultMatrixQueryer(): MatrixQueryer {
	return {
		query: <T = unknown>(text: string, params: unknown[] = []) =>
			sql.unsafe(text, params as (string | number | null)[]) as unknown as Promise<T[]>,
		reserve: async (): Promise<MatrixSession> => {
			const reserved = await sql.reserve();
			return {
				query: <T = unknown>(text: string, params: unknown[] = []) =>
					reserved.unsafe(text, params as (string | number | null)[]) as unknown as Promise<T[]>,
				release: () => reserved.release(),
			};
		},
	};
}

/** DDL for the dirty-marker queue (idempotent). Lives in the matrix DB. */
const QUEUE_DDL = `CREATE TABLE IF NOT EXISTS rag_index_queue (
		section_tipo	varchar(64)		NOT NULL,
		section_id		integer			NOT NULL,
		op				varchar(8)		NOT NULL DEFAULT 'index',
		attempts		integer			NOT NULL DEFAULT 0,
		last_error		text,
		next_attempt_at	timestamptz		NOT NULL DEFAULT now(),
		enqueued_at		timestamptz		NOT NULL DEFAULT now(),
		PRIMARY KEY (section_tipo, section_id)
	)`;
const QUEUE_INDEX_DDL = `CREATE INDEX IF NOT EXISTS rag_index_queue_ready_idx
	ON rag_index_queue (next_attempt_at, enqueued_at)`;

/** Idempotently provision the queue table + ready-order index in the matrix DB. */
export async function ensureRagQueueTable(): Promise<void> {
	await sql.unsafe(QUEUE_DDL);
	await sql.unsafe(QUEUE_INDEX_DDL);
}

/** Whether the matrix holds the record now; a read that fails throws, and the drain retries. */
async function recordStands({ sectionTipo, sectionId }: RecordLocator): Promise<boolean> {
	const table = await findRecordTable(sectionTipo);
	if (table === null) return false;
	const rows = (await sql.unsafe(
		`SELECT 1 FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId],
	)) as unknown[];
	return rows.length > 0;
}

/**
 * Build the production queue bound to the full-record indexer. Used by the drain
 * CLI and the save-hook bootstrap. The indexer's boundary (ontology, get_value,
 * store) is wired by buildRagIndexer(); the queue reads/writes the matrix DB.
 */
export function buildRagQueue(): RagQueue {
	const indexer = buildRagIndexer();
	return new RagQueue(defaultMatrixQueryer()).setIndexer({
		indexRecord: (locator) => indexer.indexRecord(locator),
		deleteRecord: async (locator) =>
			(await recordStands(locator)) ? indexer.indexRecord(locator) : indexer.deleteRecord(locator),
		dependentsOf: (target, after) => indexer.dependentsOf(target, after),
	});
}

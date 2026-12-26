/**
 * WHAT A THESAURUS RESET OWES THE PUBLIC TIER (RCY-056).
 *
 * A reset (hierarchy_import.ts, `replace`) DELETEs every `<tld>N` record and
 * re-copies the vendored files. A term it removes and does NOT re-create (an
 * operator addition, a term a later release dropped) is gone from the matrix —
 * and, when the diffusion map publishes its section, still served by the public
 * tier: the publish writer only upserts, and nothing else withdraws a record
 * (public_tier reconcile: "GHOSTS served indefinitely"). The record delete door
 * owes exactly that unpublish and records it as DEBT: dd1758 unpublish_pending
 * rows written INSIDE its transaction (delete_record.ts step 5b,
 * diffusion_delete.ts ledgerUnpublishIntent), settled after the commit, retried
 * by the queue until the target confirms. The reset deleted through psql,
 * outside that door, and recorded nothing — then told the operator to
 * "re-publish", which upserts the shipped terms and leaves the removed ones
 * public for good.
 *
 * THE SAME DEBT, THE SAME WRITER, FAIL CLOSED. The reset runs in one psql
 * session, and a psql-channel file may not also hold the pool
 * (sql_confinement_tripwire: one channel per file), while the ledger's ONE
 * writer (ledgerUnpublishIntent) writes through the pool. So the debt is
 * written FIRST and the unit is made unable to commit without it:
 *   1. BEFORE the unit — `ledgerResetDebt`: the `<tld>N` sections the diffusion
 *      map publishes; the records they hold now, minus those the files re-create
 *      (the row heads of the listed files, streamed); one ledgerUnpublishIntent
 *      per record left — the delete door's own rows (one per element), committed.
 *   2. INSIDE the unit — `resetDebtUnitSql`, three statements:
 *      - FIRST, the dd1758 DRAIN'S OWN LOCK (PENDING_RETRY_LOCK_KEY through the
 *        diffusion facade, as a transaction lock), then a temp table for what the DELETE removes. The
 *        step-1 rows are visible while their records are still live, and the
 *        retry queue's settle is a read-then-stamp with no row lock: a drain that
 *        read 'live' before the unit's COMMIT would stamp `superseded` after the
 *        guard — the debt gone, the term gone, its public copy served for good
 *        (RCY-056 review #1/#2). Holding the drain's lock, the unit cannot run
 *        beside a drain: it waits out a running one (whose stamps are committed
 *        before it lets go, so the guard sees them), and a drain that starts
 *        while the unit is open does not run (pg_try_advisory_lock). A drain
 *        after the COMMIT reads the records gone.
 *      - THE DELETE captures (resetDeleteSql's `capture`): every record it
 *        removes from a published section, in the same statement — so a term
 *        added after step 1 is in scope too.
 *      - after the COPY, before COMMIT, the GUARD: every captured record not live
 *        again must have one of STEP 1's OWN rows still OWED (owedUnpublishClause
 *        — the one debt predicate — over the row ids step 1 wrote). Any other owed
 *        row at the address does not count: a dead generation's terminal row
 *        cannot discharge this removal (RCY-056 review r2 #15). One without it (a
 *        term added after step 1, a row a drain superseded before the unit took
 *        the lock; a direct unit, which wrote none) RAISES: the whole reset rolls
 *        back, nothing changed.
 *   3. AFTER the unit — a COMMITTED unit: `settleResetDebt`, settleUnpublishIntent
 *      on every row, the delete door's own post-commit step: a removed record is
 *      withdrawn (or stays pending, stamped, for the queue). A unit KNOWN not to
 *      have committed (and a step 1 that failed part-way): `withdrawResetDebt`,
 *      the ledger's withdrawUnpublishIntent — every row retired with
 *      ROLLED_BACK_REASON, never the restore verdict (the record never left;
 *      RCY-056 review #14). A killed unit whose outcome could not be read settles
 *      NOTHING: the rows wait for the queue, whose probe then sees the truth.
 * Refused before anything is written: a diffusion map that cannot be resolved
 * (what the tier owes is unknowable), and a reset of a published thesaurus into
 * a database that is not the engine's (the ledger can only be written in the
 * engine's database). A map with no target for the tld owes nothing (the
 * fresh-install posture of the delete door). Gate:
 * test/unit/hierarchy_reset_unpublish_debt_native.test.ts.
 */

import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { config } from '../../config/config.ts';
import { pgIdent, pgLiteral, pgLiteralList } from '../db/pg_quote.ts';
import {
	activityTable,
	assertPublicationsKnown,
	ensureDiffusionActivityTable,
	ledgerUnpublishIntent,
	owedUnpublishClause,
	settleUnpublishIntent,
	type UnpublishIntent,
	withdrawUnpublishIntent,
} from '../diffusion_bridge/diffusion_delete.ts';
import { getAllSectionDiffusionTargets } from '../diffusion_bridge/diffusion_map.ts';
import { withUnansweredTargets } from '../diffusion_bridge/unanswered_targets.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { type DbConnDescriptor, runPsqlScript } from './pg_exec.ts';

/** The table a thesaurus import forces (hierarchy_import.ts HIERARCHY_TABLE). */
const HIERARCHY_TABLE = 'matrix_hierarchy';

/** The unit's temp table: the published records its DELETE removed (dropped at COMMIT). */
const REMOVED_TABLE = 'reset_debt_removed';

/** A section tipo safe to inline as a SQL literal (`<tld><digits>`). */
const SECTION_TIPO = /^[a-z]+[0-9]+$/;

/** The debt one reset wrote before its unit: the guard's scope and the rows to settle. */
export interface ResetDebt {
	/** The `<tld>N` sections the diffusion map publishes (sorted) — the guard's scope. */
	sections: readonly string[];
	/** One per removed-and-not-re-created record of those sections. */
	intents: UnpublishIntent[];
}

/**
 * What settling a reset's debt did, per RECORD. `withdrawn`: every row of the
 * record settled — unpublished, or superseded because the record is publishable
 * again (record_verdict.ts); `pending`: a row is still owed (retried by the queue).
 */
export interface ResetDebtSummary {
	records: number;
	withdrawn: number;
	pending: number;
}

/** A refusal before anything of the reset was written. */
export interface ResetDebtProblem {
	problem: string;
}

/** A listed data file as the import verified it (its path on disk). */
export interface ResetDebtFile {
	path: string;
}

/**
 * The `<tld>N` sections the diffusion map publishes (at least one target).
 * THROWS when the map cannot be resolved — callers refuse (fail closed).
 */
export async function publishedResetSections(tld: string): Promise<string[]> {
	// `<tld>` then digits only — a prefix + a static digits test, never a regex built
	// from the TLD (the ReDoS lint: no dynamic pattern on the server tree).
	const isTldSection = (section: string) =>
		section.startsWith(tld) && /^[0-9]+$/.test(section.slice(tld.length));
	await assertPublicationsKnown(); // an unresolved domain's empty map is not "nothing published"
	const map = await getAllSectionDiffusionTargets();
	return [...map]
		.filter(([section, targets]) => isTldSection(section) && targets.length > 0)
		.map(([section]) => section)
		.sort();
}

/**
 * STEP 1 (see the header): write the reset's debt before its unit runs. Answers
 * the debt (possibly empty) or the refusal; a refusal after some rows were
 * written settles those (their records are still live: superseded).
 */
export async function ledgerResetDebt(
	conn: DbConnDescriptor,
	tld: string,
	files: readonly ResetDebtFile[],
	actorId: number,
): Promise<ResetDebt | ResetDebtProblem> {
	const sections = await resolvedSections(tld);
	if (!Array.isArray(sections)) return sections;
	if (sections.length === 0) return { sections, intents: [] };
	if (conn.database !== config.db.database) return foreignTargetProblem(conn, sections);
	const owed = await liveRecords(conn, sections);
	if (owed === null) {
		return { problem: `reading the terms of ${sections.join(', ')} failed — nothing changed` };
	}
	await dropRecreated(owed, files);
	return writeIntents(sections, owed, actorId);
}

/** publishedResetSections, its failure a refusal. */
async function resolvedSections(tld: string): Promise<string[] | ResetDebtProblem> {
	try {
		return await publishedResetSections(tld);
	} catch (error) {
		console.error('[install:hierarchy_reset_debt] diffusion map resolution failed:', error);
		return {
			problem:
				'the publication map could not be resolved, so the reset cannot tell which removed terms the public tier still serves — refused, nothing changed (see the server log)',
		};
	}
}

/** A published thesaurus reset into another database: its debt cannot be ledgered there. */
function foreignTargetProblem(
	conn: DbConnDescriptor,
	sections: readonly string[],
): ResetDebtProblem {
	return {
		problem: `${sections.join(', ')} are published, and the debt of the terms a reset removes is recorded in the engine's database ('${config.db.database}'), not in '${conn.database}' — refused, nothing changed`,
	};
}

/** The section_ids each published section holds now (psql read), or null when the read failed. */
async function liveRecords(
	conn: DbConnDescriptor,
	sections: readonly string[],
): Promise<Map<string, Set<number>> | null> {
	const res = await runPsqlScript(
		conn,
		`SELECT section_tipo, section_id FROM ${HIERARCHY_TABLE} WHERE section_tipo IN (${sectionList(sections)})`,
		{ flags: ['-tAF', '\t'] },
	).catch(() => null);
	if (res === null || res.exitCode !== 0) return null;
	const live = new Map(sections.map((section) => [section, new Set<number>()]));
	for (const line of res.stdout.split('\n')) {
		const [section, id] = line.split('\t');
		live.get(section ?? '')?.add(Number(id));
	}
	return live;
}

/** The sections as an SQL list of literals, each refused unless it is safe to inline. */
function sectionList(sections: readonly string[]): string {
	return pgLiteralList(sections.map(checkedSection));
}

/** A section tipo, refused unless it is safe to inline (cannot happen: map keys are tipos). */
function checkedSection(section: string): string {
	if (!SECTION_TIPO.test(section)) {
		throw new DedaloError('internal.invariant', {
			message: `hierarchy_reset_debt: '${section}' is not a section tipo`,
			coordinates: { section },
		});
	}
	return section;
}

/** Remove from `owed` every record a listed file re-creates (the COPY writes it back). */
async function dropRecreated(
	owed: Map<string, Set<number>>,
	files: readonly ResetDebtFile[],
): Promise<void> {
	for (const file of files) {
		for await (const address of copyRowAddresses(file.path)) {
			owed.get(address.sectionTipo)?.delete(address.sectionId);
		}
	}
}

/** One ledgerUnpublishIntent per owed record; on a failed write the rows so far are withdrawn. */
async function writeIntents(
	sections: readonly string[],
	owed: ReadonlyMap<string, ReadonlySet<number>>,
	actorId: number,
): Promise<ResetDebt | ResetDebtProblem> {
	const intents: UnpublishIntent[] = [];
	try {
		for (const [section, ids] of owed) {
			for (const id of ids) intents.push(await ledgerUnpublishIntent(section, id, actorId));
		}
	} catch (error) {
		console.error('[install:hierarchy_reset_debt] writing the unpublish debt failed:', error);
		await withdrawResetDebt({ sections, intents });
		return {
			problem:
				'the unpublish debt of the terms the reset would remove could not be recorded — refused, nothing changed (see the server log)',
		};
	}
	return { sections, intents };
}

/** The (section_tipo, section_id) head of one COPY row. */
interface CopyRowAddress {
	sectionTipo: string;
	sectionId: number;
}

/** The first two fields of a row head (`<id>\t<tipo>\t…`), or null while incomplete / malformed. */
function addressOfHead(head: string): CopyRowAddress | null {
	const fields = head.split('\t');
	if (fields.length < 3) return null;
	const sectionId = Number(fields[0]);
	return Number.isSafeInteger(sectionId) ? { sectionTipo: fields[1] as string, sectionId } : null;
}

/** Bytes kept of a row's head: far more than `<id>\t<tipo>\t` ever takes. */
const HEAD_BYTES = 256;

/** Row-head scanner state across chunks: the head so far, and whether the row's rest is skipped. */
interface HeadScan {
	head: string;
	skipping: boolean;
}

/** Feed buf[from, end) of the current row; answers its address once its head is complete. */
function feedHead(scan: HeadScan, chunk: Buffer, from: number, end: number): CopyRowAddress | null {
	if (scan.skipping) return null;
	scan.head += chunk.toString('latin1', from, Math.min(end, from + HEAD_BYTES));
	const address = addressOfHead(scan.head);
	if (address !== null || scan.head.length >= HEAD_BYTES) scan.skipping = true;
	return address;
}

/** The row addresses of one chunk, the scan carried to the next. */
function* chunkAddresses(scan: HeadScan, chunk: Buffer): Generator<CopyRowAddress> {
	let at = 0;
	while (at < chunk.length) {
		const newline = chunk.indexOf(0x0a, at);
		const end = newline === -1 ? chunk.length : newline;
		const address = feedHead(scan, chunk, at, end);
		if (address !== null) yield address;
		if (newline === -1) return;
		scan.head = '';
		scan.skipping = false;
		at = newline + 1;
	}
}

/**
 * Every row's (section_tipo, section_id) of a gzip COPY file, STREAMED: a chunk
 * and one row head held, never the file (a listed file can be ~1 GB
 * decompressed). The COPY loads these two columns verbatim (integer + plain
 * tipo), so they are exactly the addresses the unit re-creates.
 */
export async function* copyRowAddresses(path: string): AsyncGenerator<CopyRowAddress> {
	const source = createReadStream(path);
	const gunzip = createGunzip();
	source.on('error', (error) => gunzip.destroy(error));
	const scan: HeadScan = { head: '', skipping: false };
	for await (const chunk of source.pipe(gunzip) as AsyncIterable<Buffer>) {
		yield* chunkAddresses(scan, chunk);
	}
}

/** What a reset unit runs for its debt (see the header, step 2). */
export interface ResetDebtUnitSql {
	/** After BEGIN, before the DELETE: the drain's lock, the capture table. */
	prelude: string;
	/** A CTE for resetDeleteSql (after its `removed`): the published records it removed. */
	capture: string;
	/** After the COPY, before COMMIT: RAISES on a removal with no owed row. */
	guard: string;
}

/**
 * STEP 2 (see the header): the unit's debt statements, null when no section of
 * the tld is published. Every inlined value is checked: the section tipos
 * (`<tld><digits>`), the ledger table (activityTable's own guard), the debt
 * predicate's payloads (JSON built from numeric constants, quotes doubled).
 */
export function resetDebtUnitSql(
	sections: readonly string[],
	ledger: PreparedLedger,
	owedRowIds: readonly number[],
): ResetDebtUnitSql | null {
	if (sections.length === 0) return null;
	return {
		prelude: [
			`SELECT pg_advisory_xact_lock(${checkedInteger(ledger.drainLockKey)});`,
			`CREATE TEMP TABLE ${REMOVED_TABLE} (section_tipo text NOT NULL, section_id bigint NOT NULL) ON COMMIT DROP;`,
		].join('\n'),
		capture: ` captured AS (INSERT INTO pg_temp.${REMOVED_TABLE} (section_tipo, section_id) SELECT section_tipo, section_id FROM removed WHERE section_tipo IN (${sectionList(sections)}))`,
		guard: resetDebtGuardSql(ledger.table, owedRowIds),
	};
}

/** An integer safe to inline (a lock key, a ledger row id), refused otherwise (cannot happen). */
function checkedInteger(value: number): number {
	if (!Number.isSafeInteger(value)) {
		throw new DedaloError('internal.invariant', {
			message: `hierarchy_reset_debt: '${String(value)}' is not an integer`,
			coordinates: { value: String(value) },
		});
	}
	return value;
}

/** The guard DO block over the capture table and step 1's row ids (see ResetDebtUnitSql.guard). */
function resetDebtGuardSql(ledgerTable: string, owedRowIds: readonly number[]): string {
	const rowIds = owedRowIds.map(checkedInteger).join(',');
	const owed = owedUnpublishClause('debt.relation', pgLiteral);
	return [
		'DO $reset_debt$ DECLARE unowed text; BEGIN',
		" SELECT string_agg(gone.section_tipo || '/' || gone.section_id, ', ' ORDER BY gone.section_tipo, gone.section_id) INTO unowed FROM (",
		`  SELECT removed.section_tipo, removed.section_id FROM pg_temp.${REMOVED_TABLE} removed`,
		`   WHERE NOT EXISTS (SELECT 1 FROM ${HIERARCHY_TABLE} live WHERE live.section_tipo = removed.section_tipo AND live.section_id = removed.section_id)`,
		`     AND NOT EXISTS (SELECT 1 FROM ${pgIdent(ledgerTable)} debt WHERE debt.section_tipo = 'dd1758' AND debt.section_id = ANY(${pgLiteral(`{${rowIds}}`)}::bigint[]) AND ${owed}`,
		`       AND debt.relation->'dd1763'->0->>'section_tipo' = removed.section_tipo AND debt.relation->'dd1763'->0->>'section_id' = removed.section_id::text)`,
		'   ORDER BY 1, 2 LIMIT 20) gone;',
		' IF unowed IS NOT NULL THEN',
		"  RAISE EXCEPTION 'the reset removes published terms whose unpublish is not recorded in the publication ledger (%) — refused, nothing changed; run the reset again', unowed;",
		' END IF;',
		'END $reset_debt$;',
	].join('\n');
}

/**
 * The debt statements of a reset of `tld` over the debt step 1 wrote (its
 * sections: the guard's scope; its rows: the only ones that discharge a
 * removal). A caller that passes none (a direct unit) resolves the sections here
 * and has no rows — every published removal is refused. The ledger table is
 * ensured first. Never throws: a map that cannot be resolved, or a ledger that
 * cannot be prepared, is a refusal (fail closed, nothing written).
 */
export async function resetDebtUnitFor(
	tld: string,
	debt?: ResetDebt,
): Promise<ResetDebtUnitSql | ResetDebtProblem | null> {
	const scope = debt?.sections ?? (await resolvedSections(tld));
	if ('problem' in scope) return scope;
	if (scope.length === 0) return null;
	const ledger = await preparedLedger();
	if (ledger === null) {
		return {
			problem:
				'the publication ledger could not be prepared, so the reset cannot record what it owes the public tier — refused, nothing changed (see the server log)',
		};
	}
	const rowIds = (debt?.intents ?? []).flatMap((intent) => intent.rows.map((row) => row.rowId));
	return resetDebtUnitSql(scope, ledger, rowIds);
}

/** The dd1758 ledger as a unit needs it: its table (ensured) and the drain's lock key. */
export interface PreparedLedger {
	table: string;
	drainLockKey: number;
}

/**
 * The ledger, prepared; null when its DDL or the facade failed (logged). The
 * drain's lock key is the diffusion FACADE's (src/diffusion/api/actions.ts
 * PENDING_RETRY_LOCK_KEY — every drain door holds it, RCX-204), imported lazily:
 * core reaches diffusion only through the facade, and only when a published
 * thesaurus is reset (test/unit/diffusion_boundaries.test.ts seam).
 */
async function preparedLedger(): Promise<PreparedLedger | null> {
	try {
		await ensureDiffusionActivityTable();
		const { PENDING_RETRY_LOCK_KEY } = await import('../../diffusion/api/actions.ts');
		return { table: activityTable(), drainLockKey: PENDING_RETRY_LOCK_KEY };
	} catch (error) {
		console.error('[install:hierarchy_reset_debt] preparing the publication ledger failed:', error);
		return null;
	}
}

/**
 * STEP 3 (see the header): settle every intent row by the delete door's own
 * rule (settleUnpublishIntent never throws). Per record: withdrawn when every
 * row settled, else pending.
 */
export async function settleResetDebt(debt: ResetDebt): Promise<ResetDebtSummary> {
	const summary: ResetDebtSummary = { records: debt.intents.length, withdrawn: 0, pending: 0 };
	await withUnansweredTargets(async () => {
		for (const intent of debt.intents) {
			const settled = await settleUnpublishIntent(intent);
			if (settled.pending === 0) summary.withdrawn++;
			else summary.pending++;
		}
	});
	return summary;
}

/**
 * STEP 3 of a unit KNOWN not to have committed (or a step 1 that failed part-way):
 * every intent row retired by the ledger's own door with ROLLED_BACK_REASON
 * (withdrawUnpublishIntent never throws). Nothing was removed, so nothing is
 * withdrawn from the public tier and nothing is pending.
 */
export async function withdrawResetDebt(debt: ResetDebt): Promise<ResetDebtSummary> {
	for (const intent of debt.intents) await withdrawUnpublishIntent(intent);
	return { records: debt.intents.length, withdrawn: 0, pending: 0 };
}

/** The operator's sentence for a reset that owed unpublishes; null when it owed none. */
export function resetDebtSentence(summary: ResetDebtSummary | undefined): string | null {
	if (summary === undefined || summary.records === 0) return null;
	return `${summary.records} removed published term(s) owed an unpublish: ${summary.withdrawn} withdrawn from the public tier, ${summary.pending} pending in the publication ledger (retried by the pending-unpublish queue)`;
}

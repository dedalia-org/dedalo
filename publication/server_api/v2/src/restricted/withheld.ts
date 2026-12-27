/**
 * WHICH RECORDS a question about a column leaves out (RESTRICTED_TERMS): those whose text in it holds
 * a restricted passage. They are found beforehand, whatever is asked later, and then named by their
 * key: a test of the text beside the searched word ran on the rows that hold the word only, and its
 * time told a hidden word from an absent one (29 ms against 0.2 ms on eight tapes).
 *
 * THE SCAN IS A JOB OF THE PROCESS, not of the request that needs it: one pass over a table for all its
 * text columns, one at a time in a database, on its own connection and under its own time limit (db/pool.ts).
 * A request waits for it a few seconds and is then told to come back; the scan goes on.
 *   - One begins when a table is asked about, and never within 30 seconds of the last one.
 *   - Of THE SAME passages, the last list answers while the next is read, up to MAX_LIST_AGE_MS.
 *   - Of other passages, or with no list: no answer (503), never a clear one.
 *   - In the transcription column the passages name their own records, so those are withheld, listed or
 *     not: a text published after its term is never asked about. The list says if they can be named.
 */

import { COLUMNS } from '../constants';
import type { DbRow } from '../db/types';
import { RestrictedNotReadyError } from '../errors';
import { remainingRequestMs } from '../security/request-deadline';
import { KEY_COLUMNS, mayHoldText, restrictedCellSql } from './guard';
import {
	ownRecordsOf,
	quotedName,
	type RawRead,
	type RestrictedPassages,
	type TableRestriction,
	type Withheld,
} from './passages';

/** The most keys a statement names. Over it the column answers nothing, for any record. */
const MAX_WITHHELD_KEYS = 20_000;
/** The most records one scan brings back. Over it no text column of the table answers. */
const MAX_SCANNED_RECORDS = 200_000;
const SCAN_INTERVAL_MS = 30_000;
/** The oldest list that answers: in any other column, a record published since that scan began is not in it. */
const MAX_LIST_AGE_MS = 10 * 60_000;
/** The longest a request waits, and the part of the time it has left. */
const MAX_WAIT_MS = 5000;
const WAIT_SHARE = 0.8;

/** The records each column withholds (null = none), by lower-case name. */
type ColumnLists = ReadonlyMap<string, Withheld | null>;

interface TableScan {
	begun: number;
	running: Promise<void> | null;
	/** What the last scan found, for which passages, and when it ended. */
	found: { state: string; at: number; lists: ColumnLists } | null;
	failure: unknown;
}

/** `db` and table → its scan. One that has no table behind it is dropped. */
const tableScans = new Map<string, TableScan>();
/** The end of the last scan of each database: the next one begins there. */
const queues = new Map<string, Promise<void>>();
let isStopped = false;

/** No scan begins from here on: the process is going (index.ts; the pool cuts the one running). */
export function stopWithheldScans(): void {
	isStopped = true;
}

/** TEST SEAM: as a process just started. */
export function resetWithheldScans(): void {
	isStopped = false;
	tableScans.clear();
	queues.clear();
}

export interface ScannedTable {
	readonly db: string;
	readonly table: string;
	readonly passages: RestrictedPassages;
	/** Runs a statement for the process: outside the request, under the limit of a scan. */
	readonly read: RawRead;
}

/** The records `column` withholds; null when it withholds none. Throws while that is not known. */
export async function withheldRecords(
	target: ScannedTable,
	column: string,
): Promise<Withheld | null> {
	const restriction = target.passages.of(target.table);
	if (restriction === null || KEY_COLUMNS.has(column)) return null;
	const scan = scanOf(target);
	if (isDue(scan)) begin(scan, target, restriction);
	const lists = usableLists(scan, target) ?? (await awaitedLists(scan, target));
	const listed = lists.get(column.toLowerCase());
	// A column the scan did not see: added since, or a name the client made up.
	if (listed === undefined || listed === 'every') return 'every';
	const own = ownRecordsOf(restriction, column);
	return own === null ? listed : withheldKeys([...own.keys()]);
}

/** The records of these keys: none, all of them, or every record when they are too many to list. */
function withheldKeys(keys: number[]): Withheld | null {
	if (keys.length === 0) return null;
	return keys.length <= MAX_WITHHELD_KEYS && keys.every(Number.isSafeInteger) ? keys : 'every';
}

const keyOf = ({ db, table }: ScannedTable): string => `${db}.${table}`;

function scanOf(target: ScannedTable): TableScan {
	const known = tableScans.get(keyOf(target));
	if (known !== undefined) return known;
	const scan: TableScan = { begun: 0, running: null, found: null, failure: undefined };
	tableScans.set(keyOf(target), scan);
	return scan;
}

function isDue({ running, begun }: TableScan): boolean {
	return running === null && Date.now() - begun >= SCAN_INTERVAL_MS;
}

function usableLists({ found }: TableScan, { passages }: ScannedTable): ColumnLists | null {
	if (found === null || found.state !== passages.state) return null;
	return Date.now() - found.at <= MAX_LIST_AGE_MS ? found.lists : null;
}

async function awaitedLists(scan: TableScan, target: ScannedTable): Promise<ColumnLists> {
	if (scan.running !== null) await settledWithin(scan.running, waitMs());
	const lists = usableLists(scan, target);
	if (lists === null) throw new RestrictedNotReadyError(target.table, scan.failure);
	return lists;
}

function waitMs(): number {
	const remaining = remainingRequestMs();
	return remaining === null ? MAX_WAIT_MS : Math.min(MAX_WAIT_MS, remaining * WAIT_SHARE);
}

async function settledWithin(work: Promise<void>, ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, ms);
	});
	await Promise.race([work, expired]);
	clearTimeout(timer);
}

function begin(scan: TableScan, target: ScannedTable, restriction: TableRestriction): void {
	scan.begun = Date.now();
	const run = async (): Promise<void> => {
		try {
			if (isStopped) return;
			const lists = await scanTable(restriction, target);
			if (lists.size === 0) tableScans.delete(keyOf(target));
			scan.found = { state: target.passages.state, at: Date.now(), lists };
			scan.failure = undefined;
		} catch (error) {
			// Told to whoever asks (RestrictedNotReadyError, logged with this cause).
			scan.failure = error;
		} finally {
			scan.running = null;
		}
	};
	scan.running = (queues.get(target.db) ?? Promise.resolve()).then(run);
	queues.set(target.db, scan.running);
}

/** One pass over the table; empty when there is no such table. */
async function scanTable(
	restriction: TableRestriction,
	{ table, read }: ScannedTable,
): Promise<ColumnLists> {
	const columns = await read(
		'SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
		[table],
	);
	const names = columns.map((column) => String(column.COLUMN_NAME));
	const lists = new Map<string, Withheld | null>(names.map((name) => [name.toLowerCase(), null]));
	const texts = columns
		.filter((column) => mayHoldText(String(column.COLUMN_NAME), String(column.DATA_TYPE)))
		.map((column) => String(column.COLUMN_NAME));
	if (texts.length === 0) return lists;
	const rows = await read(
		scanSql(restriction, table, texts, names.includes(COLUMNS.SECTION_ID)),
		[],
	);
	texts.forEach((name, i) => {
		lists.set(name.toLowerCase(), withheldIn(rows, `w${i}`));
	});
	return lists;
}

/** The records with a restricted passage in any of `texts`, and in which of them. One row without a record key. */
function scanSql(
	restriction: TableRestriction,
	table: string,
	texts: readonly string[],
	isKeyed: boolean,
): string {
	const flags = texts.map((name, i) => `MAX(${restrictedCellSql(restriction, name)}) AS w${i}`);
	const key = isKeyed ? `\`${COLUMNS.SECTION_ID}\`` : 'NULL';
	const groups = isKeyed ? ` GROUP BY ${key}` : '';
	const any = texts.map((_, i) => `w${i} = 1`).join(' OR ');
	return `SELECT ${key} AS \`${COLUMNS.SECTION_ID}\`, ${flags.join(', ')} FROM ${quotedName(table)}${groups} HAVING ${any} LIMIT ${MAX_SCANNED_RECORDS + 1}`;
}

/** The keys flagged; every record when they are too many, or one is not an integer. */
function withheldIn(rows: readonly DbRow[], flag: string): Withheld | null {
	if (rows.length > MAX_SCANNED_RECORDS) return 'every';
	const flagged = rows.filter((row) => Number(row[flag]) === 1);
	return withheldKeys(flagged.map((row) => Number(row[COLUMNS.SECTION_ID] ?? Number.NaN)));
}

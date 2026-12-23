/**
 * BULK-PROCESS ATTRIBUTION (P0-7 — audit DATA-20).
 *
 * A bulk run is revertable as ONE operation only because every Time Machine row
 * it writes carries the run's dd800 `bulk_process_id`: `bulk_revert_process` is
 * keyed on exactly that column. The shared MARC21/Zotero/RDF executor wrote its
 * TM rows with NULL there — no `withTransaction`, no bulk id, no try/catch — so
 * a 10 000-record import through that door could not be undone at all, and the
 * mitigation the far worse DATA-01 (wrong write language) leaned on did not
 * exist on those doors.
 *
 * TWO RULES, one census:
 *
 *   1. Every bulk executor's DATA writes carry a non-null bulk_process_id.
 *   2. A bulk door whose dd800 create FAILED must REFUSE, not proceed: an
 *      unattributable run is worse than no run, because nothing can take it
 *      back. The mint is ATOMIC — a failed label leaves no orphan row in the
 *      operator's Processes list — and a run with NOTHING to write mints no
 *      dd800 at all: an empty run is not an event.
 *
 * CENSUS IS TOTAL and DERIVED: the door list is every file that mints a dd800
 * record, found by scanning `src/` and `tools/`. A new bulk door is RED until it
 * declares which of the two failure postures it takes.
 *
 * The behavioural half drives the executor against the suite database on a
 * scratch `test3` record in the reserved ≥ 900000 band, removed at both ends.
 */

import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import { config } from '../../src/config/config.ts';
import { BULK_PROCESS_TIPOS } from '../../src/core/concepts/section.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { isReportIssue } from '../../src/core/errors/report_issue.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { readComponentItems } from '../../src/core/resolve/component_data.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import * as create_record from '../../src/core/section/record/create_record.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import * as save_component from '../../src/core/section/record/save_component.ts';
import {
	createBulkProcessRecord,
	importMappedRecords,
} from '../../src/core/tools/import_execute.ts';
import {
	bulkRunMark,
	bulkRunsSince,
	countRecordActivityRows,
	sweepBulkRuns,
} from '../helpers/activity_rows.ts';
import { buildWriterClosure, toolServerHome } from '../helpers/matrix_writer_closure.ts';

/**
 * The REAL module, snapshotted at import time. `mock.module` is process-GLOBAL
 * and `mock.restore()` does NOT revert it, so the failed-mint case below
 * re-installs these exports in an afterEach — otherwise every file that runs
 * after this one in the same bun process inherits a broken createSectionRecord.
 */
const REAL_CREATE_RECORD = { ...create_record };
/** Same treatment for the write engine — the atomic-mint case below fails ONE save. */
const REAL_SAVE_COMPONENT = { ...save_component };

const SECTION = 'test3';
const TEXT = 'test52'; // test3's own component_input_text
const TABLE = 'matrix_test';
const USER = 987673;
/** The importing PRINCIPAL (req 10: the executor asks the write door as it) — the superuser, so the door is not this gate's subject. */
const IMPORTER = { userId: -1, isGlobalAdmin: true, isDeveloper: true } as const;
/** Scratch ids owned by THIS gate (reserved ≥ 900000 band). */
const IMPORT_ID = 941721;
const CREATED_MARKER_ID = 941722;
const ROLLBACK_ID = 941723;

const REPO_ROOT = join(import.meta.dir, '..', '..');
const bulkProcessIds: number[] = [];

/** Remember a run's dd800 for the sweep. Null = the run minted none (empty run). */
function rememberBulkProcess(id: number | null): void {
	if (id !== null) bulkProcessIds.push(id);
}
let ready = false;
/** Why the setup failed, verbatim, so the readiness case can name the cause. */
let setupError = '';

/**
 * REFUSE TO RUN VACUOUSLY (2026-08-27 review). `if (!ready) return;` reports a
 * PASS with zero assertions — bun cannot tell it from a case that ran — so the
 * closure of a BLOCKING attribution defect was silently green on a DB-less box.
 * Every DB-touching case below calls this instead and goes RED.
 */
function requireReady(): void {
	if (!ready) {
		throw new Error(
			`the suite database is unavailable (${setupError}) — this case proves a bulk-attribution rule and cannot be skipped into green. Build the suite database with \`bun run test:db:setup\`.`,
		);
	}
}

beforeAll(async () => {
	try {
		await createSectionRecord(SECTION, USER, new Date(), IMPORT_ID, { conflictTolerant: true });
		await createSectionRecord(SECTION, USER, new Date(), CREATED_MARKER_ID, {
			conflictTolerant: true,
		});
		await createSectionRecord(SECTION, USER, new Date(), ROLLBACK_ID, { conflictTolerant: true });
		ready = true;
	} catch (error) {
		ready = false;
		setupError = error instanceof Error ? error.message : String(error);
	}
});

/**
 * FIRST, AND IT FAILS RATHER THAN SKIPS: a run where the database never answered
 * has proved nothing about attribution. Reported as its own case so the reason
 * is visible once instead of as N identical failures.
 */
test('the suite database is reachable (else every case in this file is vacuous)', () => {
	expect(ready ? 'ready' : `suite database unavailable: ${setupError}`).toBe('ready');
});

afterAll(async () => {
	if (!ready) return;
	for (const id of [IMPORT_ID, CREATED_MARKER_ID, ROLLBACK_ID]) {
		await sql.unsafe(`DELETE FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`, [
			SECTION,
			id,
		]);
		await sql.unsafe(
			`DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, id],
		);
	}
	await sweepBulkRuns(bulkProcessIds);
});

/* ══════════════════════════ THE CENSUS ══════════════════════════ */

/**
 * Every file that mints a dd800 bulk-process record, with the posture it takes
 * when that mint FAILS.
 *
 *   'refuse'  — the failure propagates and no data row is touched. The rule.
 *   'proceed' — the failure is swallowed and the run continues UNATTRIBUTABLE.
 *               An OPEN defect, enumerated so it cannot spread quietly.
 */
const BULK_DOORS: ReadonlyMap<string, { onCreateFailure: 'refuse' | 'proceed'; reason: string }> =
	new Map([
		[
			'src/core/tools/import_execute.ts',
			{
				onCreateFailure: 'refuse',
				reason:
					'The shared MARC21/Zotero/RDF executor. createBulkProcessRecord runs before the record loop and its throw propagates out of importMappedRecords, so a run that cannot be attributed writes nothing (audit DATA-20). The mint is ONE transaction (row + label + file), so a failure leaves no orphan dd800; a run with no mapped records mints nothing at all.',
			},
		],
		[
			'tools/tool_import_dedalo_csv/server/index.ts',
			{
				onCreateFailure: 'refuse',
				reason:
					'The CSV door: createBulkProcessRecord is awaited before the plan is executed and is not caught, so a failed mint fails the file.',
			},
		],
		[
			'tools/tool_update_cache/server/index.ts',
			{
				onCreateFailure: 'refuse',
				reason:
					'The regenerate sweep awaits createSectionRecord(dd800) uncaught before the row loop; a failure aborts the run.',
			},
		],
		[
			'tools/tool_propagate_component_data/server/index.ts',
			{
				onCreateFailure: 'refuse',
				reason:
					'The propagation door (closed 2026-09-27, WC-2026-09-27-bulk-revert-undo-log): createBulkProcess() mints the dd800 row AND its label in ONE transaction and lets any failure propagate, before the record loop — a propagation that could not be attributed writes nothing. Behaviourally measured below (the mint fault case drives the real handler).',
			},
		],
		[
			'tools/tool_time_machine/server/bulk_revert.ts',
			{
				onCreateFailure: 'refuse',
				reason:
					'The revert door: createRevertBulkProcess() throws tool.action_failed when the dd800 mint fails, BEFORE the row loop, so a revert that could not be undone never starts (P1-9 / DATA-31). Behaviourally gated by bulk_operation_atomicity_native (a DB-injected mint fault: no dd800 row, no TM row, live values untouched).',
			},
		],
	]);

/**
 * Doors still allowed to proceed unattributably. FROZEN — this list may only
 * shrink, and it is EMPTY since the propagation door closed (2026-09-27): no
 * door may re-enter it.
 */
const OPEN_PROCEED_DOORS = new Set<string>();

function censusBulkDoors(): string[] {
	const glob = new Glob('**/*.ts');
	const doors: string[] = [];
	for (const [root, prefix] of [
		[join(REPO_ROOT, 'src'), 'src/'],
		[join(REPO_ROOT, 'tools'), 'tools/'],
	] as [string, string][]) {
		for (const rel of glob.scanSync(root)) {
			const path = `${prefix}${rel}`;
			if (path.endsWith('.test.ts')) continue;
			const lines = readFileSync(join(root, rel), 'utf8').split('\n');
			// A dd800 MINT: createSectionRecord() addressed at the bulk-process
			// section, however the tipo is spelled (the constant, or a file-local
			// alias of it). Comment lines are prose, not a mint.
			const mints = lines.some((line) => {
				const trimmed = line.trim();
				if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
					return false;
				}
				return /createSectionRecord\(\s*BULK_PROCESS_(?:TIPOS\.section|SECTION_TIPO)/.test(line);
			});
			if (mints) doors.push(path);
		}
	}
	return doors.sort();
}

describe('census — every dd800 bulk door declares its create-failure posture', () => {
	const doors = censusBulkDoors();

	test('the census is TOTAL: no undeclared bulk door', () => {
		const undeclared = doors.filter((path) => !BULK_DOORS.has(path));
		if (undeclared.length > 0) {
			throw new Error(
				`File(s) mint a dd800 bulk-process record with no declared failure posture:\n  ${undeclared.join('\n  ')}\nA bulk run is revertable ONLY through its dd800 id (bulk_revert_process keys on matrix_time_machine.bulk_process_id). A door whose mint failed must REFUSE — an unattributable bulk write cannot be taken back. Add an entry to BULK_DOORS.`,
			);
		}
		expect(undeclared).toEqual([]);
	});

	test('the census stays honest — no entry for a file that no longer mints one', () => {
		expect([...BULK_DOORS.keys()].filter((path) => !doors.includes(path))).toEqual([]);
	});

	test('no NEW door may swallow a failed dd800 mint (the open list is frozen)', () => {
		const proceeding = [...BULK_DOORS.entries()]
			.filter(([, entry]) => entry.onCreateFailure === 'proceed')
			.map(([path]) => path);
		const unexpected = proceeding.filter((path) => !OPEN_PROCEED_DOORS.has(path));
		if (unexpected.length > 0) {
			throw new Error(
				`Bulk door(s) proceed after a FAILED dd800 mint:\n  ${unexpected.join('\n  ')}\nThe run's TM rows then carry NULL bulk_process_id and the whole operation becomes irreversible. Refuse instead.`,
			);
		}
		expect(unexpected).toEqual([]);
		// Shrink-only: an entry fixed upstream must be removed from the open list.
		expect([...OPEN_PROCEED_DOORS].filter((path) => !proceeding.includes(path))).toEqual([]);
	});
});

/* ═══════════ BACKGROUND-RUNNABLE WRITERS MINT A RUN (RCX-146) ═══════════ */

/**
 * A tool action that runs in the background and WRITES records is a bulk run,
 * whatever it is called: the acquisition commits created and saved hundreds of
 * records per batch with no dd800, so `bulk_revert_process` had nothing to key
 * on and the batch could only be undone record by record.
 *
 * DERIVED census: every tool whose `server/index.ts` declares `backgroundRunnable`
 * and whose server tree calls a record writer must mint a run in that tree
 * (`createBulkProcessRecord`, the shared executor `importMappedRecords`, or a
 * door-local dd800 mint) — or stand in {@link PENDING_BACKGROUND_WRITERS} with a
 * reason. Shrink-only. The behavioural half for the acquisition commits is
 * `tool_numisdata_acquisition_commit_native` (f) and
 * `tool_bibliography_acquisition_commit_native` (one run, every TM row, revert), and
 * for the file import `tool_import_files_bounds_native` (the same three).
 */
const PENDING_BACKGROUND_WRITERS: ReadonlyMap<string, string> = new Map([
	// tools/tool_import_files left 2026-12-06: it mints its run at the first write
	// (behavioural half: tool_import_files_bounds_native 'one dd800 run').
]);

/**
 * A tool that runs a background action and writes ONE record per job — not a
 * batch: the write is a component save, revertable from that record's own Time
 * Machine history, and a dd800 run of one record would add a Processes-list
 * entry for every job. Shrink-only; each entry is still a derived background
 * writer (or it is stale).
 */
const SINGLE_RECORD_BACKGROUND_WRITERS: ReadonlyMap<string, string> = new Map([
	[
		'tools/tool_media_versions',
		'build_version (the one background action) rebuilds one media component’s derivative and writes that record’s files_info back — a single-record media write per job, never a batch.',
	],
	[
		'tools/tool_transcription',
		'its background poll/download/repair actions land ONE record’s transcript (the text_area of the record automatic_transcription was enqueued for) — a single-record save per job, never a batch.',
	],
]);

/**
 * The census SIZE FLOOR (shrink-only by intent, raised by hand when a writer is
 * added): the derivation below must keep seeing at least this many
 * background-runnable writers, or it has gone blind.
 */
const BACKGROUND_WRITER_FLOOR = 10;

/**
 * A tool's server tree WRITES RECORDS when any of its units is a member of the
 * matrix writer closure (test/helpers/matrix_writer_closure.ts — every unit that
 * reaches a matrix write primitive, however many wrappers deep). DERIVED: the
 * old name regex (createSectionRecord|saveComponentData|…) missed a writer that
 * reached the matrix through any other door (W5 review #9/#11).
 */
function closureWritingTools(): Set<string> {
	const tools = new Set<string>();
	for (const key of buildWriterClosure().members.keys()) {
		const home = toolServerHome(key.slice(0, key.indexOf('#')));
		if (home !== null) tools.add(home.replace(/\/$/, ''));
	}
	return tools;
}

/** A run mint in a tool's server tree (the shared executor mints its own). */
const RUN_MINT =
	/\b(?:createBulkProcessRecord|importMappedRecords|createBulkProcess|createRevertBulkProcess|withRunMintedOnFirstWrite)\(|createSectionRecord\(\s*BULK_PROCESS_(?:TIPOS\.section|SECTION_TIPO)/;

/** Every tool's server-tree sources, by tool dir (`tools/<tool>`) — ONE walk of `tools/`. */
function serverTreeSourcesByTool(): Map<string, string[]> {
	const byTool = new Map<string, string[]>();
	for (const rel of new Glob('*/server/**/*.ts').scanSync(join(REPO_ROOT, 'tools'))) {
		if (rel.endsWith('.test.ts')) continue;
		const tool = `tools/${rel.split('/')[0]}`;
		const sources = byTool.get(tool) ?? [];
		sources.push(readFileSync(join(REPO_ROOT, 'tools', rel), 'utf8'));
		byTool.set(tool, sources);
	}
	return byTool;
}

function censusBackgroundWriters(): { tool: string; mints: boolean }[] {
	const writing = closureWritingTools();
	const trees = serverTreeSourcesByTool();
	const out: { tool: string; mints: boolean; background: boolean }[] = [];
	for (const [tool, sources] of trees) {
		const index =
			sources.length > 0 ? readFileSync(join(REPO_ROOT, tool, 'server', 'index.ts'), 'utf8') : '';
		out.push({
			tool,
			mints: sources.some((source) => RUN_MINT.test(source)),
			background: /\bbackgroundRunnable\s*:/.test(index),
		});
	}
	// the closure's verdict and the background flag narrow the RESULTS, never the
	// walk (census_derivation reads a guard on the root inside the loop as opaque)
	return out
		.filter((entry) => entry.background && writing.has(entry.tool))
		.map(({ tool, mints }) => ({ tool, mints }))
		.sort((a, b) => a.tool.localeCompare(b.tool));
}

describe('census — a background-runnable writer mints its run (RCX-146)', () => {
	const writers = censusBackgroundWriters();

	test('FLOOR: the census sees the known writers, and at least its banked size', () => {
		const tools = writers.map((w) => w.tool);
		expect(tools).toContain('tools/tool_numisdata_acquisition');
		expect(tools).toContain('tools/tool_bibliography_acquisition');
		expect(tools).toContain('tools/tool_import_dedalo_csv');
		expect(tools.length).toBeGreaterThanOrEqual(BACKGROUND_WRITER_FLOOR);
	});

	test('every background writer mints a dd800 run (or is a reasoned PENDING / single-record)', () => {
		const unminted = writers
			.filter(
				(w) =>
					!w.mints &&
					!PENDING_BACKGROUND_WRITERS.has(w.tool) &&
					!SINGLE_RECORD_BACKGROUND_WRITERS.has(w.tool),
			)
			.map((w) => w.tool);
		if (unminted.length > 0) {
			throw new Error(
				`Background-runnable tool(s) write records with no dd800 run:\n  ${unminted.join('\n  ')}\nMint one with createBulkProcessRecord before the first write, wrap the run in withLiveBulkRun, and thread its id into every create/save/delete — or the batch cannot be reverted as one.`,
			);
		}
		expect(unminted).toEqual([]);
	});

	test('PENDING is shrink-only: an entry that now mints (or no longer writes) is removed', () => {
		const stillPending = new Set(writers.filter((w) => !w.mints).map((w) => w.tool));
		expect([...PENDING_BACKGROUND_WRITERS.keys()].filter((t) => !stillPending.has(t))).toEqual([]);
	});

	test('SINGLE-RECORD entries are live: each is still an unminted background writer', () => {
		const unminted = new Set(writers.filter((w) => !w.mints).map((w) => w.tool));
		expect([...SINGLE_RECORD_BACKGROUND_WRITERS.keys()].filter((t) => !unminted.has(t))).toEqual(
			[],
		);
	});
});

/**
 * EVERY WRITE OF A MINTING TOOL NAMES ITS RUN (review fold d8173b887b #1-#3). One mint
 * anywhere in a tree satisfied the census above while any create/save of that tree
 * could still drop `bulkProcessId` — its TM rows then fall outside the run and the
 * revert misses them. DERIVED: in every tool server tree that mints, each call of a
 * record writer passes `bulkProcessId` with a value that is not a `null`/`undefined`
 * literal — or the acquisition's `...runBirth(` spread (its tuple type carries the
 * run), or is the dd800 record's OWN write (`BULK_PROCESS_TIPOS.section` /
 * `BULK_PROCESS_SECTION_TIPO` in its arguments). Comments and quoted strings are blanked.
 * Lexical: a writer called through another name is not seen (the behavioural half per
 * mode is tool_import_files_bounds_native + the acquisition commit gates).
 */
const STAMPED_WRITER =
	/\b(createSectionRecord|saveComponentData|setComponentsData|deleteSectionRecord|duplicateSectionRecord)\s*\(/g;
const RUN_NAMED =
	/\bbulkProcessId\b(?!\s*:\s*(?:undefined|null)\b)|\.\.\.runBirth\(|\bBULK_PROCESS_(?:TIPOS\.section|SECTION_TIPO)\b/;

function blankCommentsAndStrings(source: string): string {
	return (
		source
			.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
			.replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length))
			// quoted strings only: a template literal may nest `${…}` code with its own backticks
			.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, (m) => m.replace(/[^\n]/g, ' '))
	);
}

function callArgumentsAt(code: string, open: number): string {
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		const ch = code[i] as string;
		if ('([{'.includes(ch)) depth += 1;
		else if (')]}'.includes(ch)) {
			depth -= 1;
			if (depth === 0) return code.slice(open, i + 1);
		}
	}
	return code.slice(open);
}

/** The record-writer calls of one source that name no run (`<label>:<line> <writer>`). */
function unstampedWritesIn(label: string, source: string, writers = STAMPED_WRITER): string[] {
	const code = blankCommentsAndStrings(source);
	const out: string[] = [];
	for (const match of code.matchAll(writers)) {
		const at = match.index ?? 0;
		if (/function\s+$/.test(code.slice(Math.max(0, at - 10), at))) continue;
		const args = callArgumentsAt(code, at + match[0].length - 1);
		if (RUN_NAMED.test(args)) continue;
		out.push(`${label}:${code.slice(0, at).split('\n').length} ${match[1]}`);
	}
	return out;
}

describe('census — every record write of a minting tool names the run (RCX-146 review)', () => {
	const trees = serverTreeSourcesByTool();
	const minting = [...trees].filter(([, sources]) =>
		sources.some((source) => RUN_MINT.test(source)),
	);

	test('FLOOR: the minting trees are seen, with their writes', () => {
		const tools = minting.map(([tool]) => tool);
		expect(tools).toContain('tools/tool_import_files');
		expect(tools).toContain('tools/tool_numisdata_acquisition');
		expect(tools.length).toBeGreaterThanOrEqual(6);
		const writes = minting.flatMap(([, sources]) =>
			sources.flatMap((source) => [...blankCommentsAndStrings(source).matchAll(STAMPED_WRITER)]),
		);
		expect(writes.length).toBeGreaterThanOrEqual(30);
	});

	test('no create/save/delete of a minting tool drops its run', () => {
		const unstamped = minting.flatMap(([tool, sources]) =>
			sources.flatMap((source, index) => unstampedWritesIn(`${tool}#${index}`, source)),
		);
		expect(unstamped).toEqual([]);
	});

	test('the media ingest names the run on every record write it makes (RDA-602)', () => {
		// The ingest door runs INSIDE an importer's run: its own writers and the calls that
		// reach them (companions, PDF text) pass the run on, or the revert misses them.
		const writers =
			/\b(saveComponentData|writeMediaCompanions|transcribePdf|persistUploadedMedia)\s*\(/g;
		const home = join(REPO_ROOT, 'src/core/media/ingest');
		const sources = [...new Glob('*.ts').scanSync({ cwd: home })].sort();
		const seen = sources.flatMap((file) => {
			const code = readFileSync(join(home, file), 'utf8');
			return [...blankCommentsAndStrings(code).matchAll(writers)];
		});
		expect(seen.length, 'FLOOR').toBeGreaterThanOrEqual(5);
		expect(
			sources.flatMap((file) =>
				unstampedWritesIn(file, readFileSync(join(home, file), 'utf8'), writers),
			),
		).toEqual([]);
	});

	test('planted control: an unstamped or literal-null write is seen; a stamped, spread or dd800 write is not', () => {
		const planted = `
await saveComponentData({ componentTipo: t, sectionId: id }); // bulkProcessId in a comment
await createSectionRecord(s, user, new Date(), undefined, { bulkProcessId: undefined });
await setComponentsData({ ddoMap, label: 'bulkProcessId' });
await saveComponentData({ componentTipo: t, sectionId: id, bulkProcessId: await runId() });
await createSectionRecord(s, ...runBirth(context));
await createSectionRecord(BULK_PROCESS_TIPOS.section, userId);
await saveComponentData({ sectionTipo: BULK_PROCESS_TIPOS.section, sectionId: bulkId });
`;
		expect(unstampedWritesIn('p', planted)).toEqual([
			'p:2 saveComponentData',
			'p:3 createSectionRecord',
			'p:4 setComponentsData',
		]);
	});
});

/* ═════════════════ THE TM ROWS, MEASURED ON THE SUITE DB ═════════════════ */

async function tmRows(sectionId: number): Promise<{ tipo: string; bulk: number | null }[]> {
	const rows = (await sql.unsafe(
		`SELECT tipo, bulk_process_id FROM matrix_time_machine
		  WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	)) as { tipo: string; bulk_process_id: number | null }[];
	return rows.map((row) => ({ tipo: row.tipo, bulk: row.bulk_process_id }));
}

describe('the shared import executor attributes every TM row it writes', () => {
	test('an UPDATE run stamps the run id on the record’s TM rows', async () => {
		requireReady();
		const report = await importMappedRecords(
			[{ sectionId: IMPORT_ID, fields: [{ component_tipo: TEXT, values: ['attributed'] }] }],
			SECTION,
			IMPORTER,
			{ bulkLabel: 'bulk_process_id_tripwire update run' },
		);
		rememberBulkProcess(report.bulkProcessId);
		expect(report.failed).toEqual([]);
		expect(Number.isFinite(report.bulkProcessId)).toBe(true);

		const rows = await tmRows(IMPORT_ID);
		expect(rows.length).toBeGreaterThan(0);
		// EVERY row, not "some": a single NULL row is a hole in the revert.
		expect(rows.filter((row) => row.bulk === null)).toEqual([]);
		expect([...new Set(rows.map((row) => row.bulk))]).toEqual([report.bulkProcessId]);
	});

	test('a CREATE run’s TM rows carry the same run id', async () => {
		requireReady();
		const report = await importMappedRecords(
			[{ sectionId: null, fields: [{ component_tipo: TEXT, values: ['created row'] }] }],
			SECTION,
			IMPORTER,
			{ bulkLabel: 'bulk_process_id_tripwire create run' },
		);
		rememberBulkProcess(report.bulkProcessId);
		expect(report.created).toBe(1);
		const createdId = report.createdIds[0] as number;
		try {
			const rows = (await sql.unsafe(
				`SELECT tipo, tm_role, bulk_process_id FROM matrix_time_machine
				  WHERE section_tipo = $1 AND section_id = $2 ORDER BY id ASC`,
				[SECTION, createdId],
			)) as { tipo: string; tm_role: number | null; bulk_process_id: number | null }[];
			expect(rows.length).toBeGreaterThan(0);
			expect(rows.filter((row) => row.bulk_process_id === null)).toEqual([]);
			expect([...new Set(rows.map((row) => row.bulk_process_id))]).toEqual([report.bulkProcessId]);
			// The record the run CREATED carries exactly one BIRTH marker (role 3,
			// tipo = the section), FIRST — what lets the revert delete it again
			// (WC-2026-09-27-bulk-revert-undo-log, decision D2).
			expect(rows.filter((row) => row.tm_role === 3).map((row) => row.tipo)).toEqual([SECTION]);
			expect(rows[0]?.tm_role).toBe(3);
		} finally {
			await sql.unsafe(`DELETE FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`, [
				SECTION,
				createdId,
			]);
			await sql.unsafe(
				`DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2`,
				[SECTION, createdId],
			);
		}
	});

	test('a per-record failure is REPORTED, not thrown away with the whole run', async () => {
		requireReady();
		// A field the mapper refused: the record itself still writes, and the run
		// keeps its report — the executor used to let a per-record fault escape and
		// discard createdIds with it. (An UNKNOWN tipo no longer reaches the record
		// loop: it is not a member of the section, so the whole run is refused
		// before the dd800 mint — RCD-50, import_section_membership_native.)
		const report = await importMappedRecords(
			[
				{
					sectionId: IMPORT_ID,
					fields: [{ component_tipo: TEXT, values: ['x'], refusal: 'refused by the gate mapper' }],
				},
				{ sectionId: CREATED_MARKER_ID, fields: [{ component_tipo: TEXT, values: ['survivor'] }] },
			],
			SECTION,
			IMPORTER,
		);
		rememberBulkProcess(report.bulkProcessId);
		expect(report.failed.map((entry) => entry.msg).join('\n')).toContain('IGNORED');
		// The SECOND record still landed, attributed.
		const rows = await tmRows(CREATED_MARKER_ID);
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.filter((row) => row.bulk === null)).toEqual([]);
	});
});

/* ═══════════ A FAILED dd800 MINT REFUSES, MEASURED ═══════════ */

describe('a run whose dd800 mint FAILS writes nothing', () => {
	afterEach(() => {
		mock.module('../../src/core/section/record/create_record.ts', () => REAL_CREATE_RECORD);
	});

	test('the executor propagates the mint failure and touches no data row', async () => {
		requireReady();
		const before = await tmRows(IMPORT_ID);
		// Non-vacuous: the earlier runs left rows here, so "unchanged" is a real claim.
		expect(before.length).toBeGreaterThan(0);
		mock.module('../../src/core/section/record/create_record.ts', () => ({
			...REAL_CREATE_RECORD,
			createSectionRecord: async () => {
				throw new Error('dd800 mint unavailable (gate)');
			},
		}));
		const attempt = importMappedRecords(
			[{ sectionId: IMPORT_ID, fields: [{ component_tipo: TEXT, values: ['must not land'] }] }],
			SECTION,
			IMPORTER,
		);
		await expect(attempt).rejects.toThrow('dd800 mint unavailable (gate)');
		mock.module('../../src/core/section/record/create_record.ts', () => REAL_CREATE_RECORD);
		// NOT "the run reported a failure" — the run must not have HAPPENED. An
		// unattributable bulk write cannot be taken back, so it must never exist.
		expect(await tmRows(IMPORT_ID)).toEqual(before);
	});

	test('the PROPAGATION door refuses too: the mint failure propagates, no record is touched', async () => {
		requireReady();
		const readText = async (): Promise<unknown> => {
			const rows = (await sql.unsafe(
				`SELECT string->$3 AS v FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
				[SECTION, IMPORT_ID, TEXT],
			)) as { v: unknown }[];
			return rows[0]?.v ?? null;
		};
		const before = await tmRows(IMPORT_ID);
		const valueBefore = await readText();
		const { getLoadedTool } = await import('../../src/core/tools/loader.ts');
		const loaded = await getLoadedTool('tool_propagate_component_data');
		const handler = loaded?.module.apiActions.propagate_component_data?.handler;
		expect(typeof handler).toBe('function');
		mock.module('../../src/core/section/record/create_record.ts', () => ({
			...REAL_CREATE_RECORD,
			createSectionRecord: async () => {
				throw new Error('dd800 mint unavailable (propagate gate)');
			},
		}));
		const attempt = (handler as NonNullable<typeof handler>)({
			principal: { userId: -1, isGlobalAdmin: true, isDeveloper: true },
			userId: -1,
			background: false,
			options: {
				section_tipo: SECTION,
				component_tipo: TEXT,
				action: 'replace',
				lang: 'lg-spa',
				total: 1,
				propagate_data_value: [{ lang: 'lg-spa', value: 'must not land' }],
				sqo: {
					section_tipo: [SECTION],
					filter_by_locators: [{ section_tipo: SECTION, section_id: String(IMPORT_ID) }],
				},
			},
		} as Parameters<NonNullable<typeof handler>>[0]);
		await expect(attempt).rejects.toThrow('dd800 mint unavailable (propagate gate)');
		mock.module('../../src/core/section/record/create_record.ts', () => REAL_CREATE_RECORD);
		expect(await tmRows(IMPORT_ID)).toEqual(before);
		expect(await readText()).toEqual(valueBefore);
	});
});

/* ═══════════ ONE TRANSACTION PER RECORD, MEASURED ═══════════ */

describe('a mid-record failure leaves NO half-written record', () => {
	/** test3's component_geolocation — NOT translatable, so it writes under lg-nolan. */
	const GEO = 'test100';

	test('a field that throws rolls back the fields written before it in the same record', async () => {
		requireReady();
		// The second field throws for a REAL reason: the run's data language is one
		// this installation does not declare, so the translatable field's save is
		// refused at the chokepoint (P0-7). The FIRST field is non-translatable and
		// writes under lg-nolan, which is always accepted — so if the record were
		// not transaction-wrapped, its coordinate would survive the failure.
		const report = await runWithRequestLangs(
			{ applicationLang: config.menu.applicationLang, dataLang: 'lg-zzz' },
			() =>
				importMappedRecords(
					[
						{
							sectionId: ROLLBACK_ID,
							fields: [
								{ component_tipo: GEO, values: ['41.3874, 2.1686'] },
								{ component_tipo: TEXT, values: ['never lands'] },
							],
						},
					],
					SECTION,
					IMPORTER,
				),
		);
		rememberBulkProcess(report.bulkProcessId);
		expect(report.failed.map((entry) => entry.msg)).toContain(
			'IGNORED: the record was not written',
		);
		// P2-23: the rollback's cause rides the line as its report issue, never in `msg`.
		const rolledBack = report.failed.find(
			(entry) => entry.msg === 'IGNORED: the record was not written',
		);
		expect(isReportIssue(rolledBack?.error)).toBe(true);

		const table = (await getMatrixTableFromTipo(SECTION)) ?? TABLE;
		const record = await readMatrixRecord(table, SECTION, ROLLBACK_ID);
		const geo = record === null ? null : readComponentItems(record, GEO, 'component_geolocation');
		// THE POINT: the coordinate the first field wrote is gone with the record's
		// transaction. Before P0-7 this executor had no withTransaction at all.
		expect(geo ?? []).toEqual([]);
		expect(await tmRows(ROLLBACK_ID)).toEqual([]);
	});
});

/* ═══════ AN EMPTY RUN MINTS NOTHING ═══════ */

describe('a run with NOTHING to write files no bulk process', () => {
	test('no mapped records → no dd800, and nothing to revert', async () => {
		requireReady();
		// Every caller can reach the executor with an empty set: a MARC21 batch
		// whose files all failed to parse, a Zotero/RDF export with no subjects.
		// A dd800 minted for that is an event that never happened, sitting in the
		// operator's Processes list forever — and the one bulk id no revert can
		// ever be about.
		const bulkTable = (await getMatrixTableFromTipo('dd800')) ?? 'matrix_dd';
		const countRows = async (): Promise<number> => {
			const rows = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM ${bulkTable} WHERE section_tipo = $1`,
				['dd800'],
			)) as { n: number }[];
			return rows[0]?.n ?? 0;
		};
		const before = await countRows();
		const report = await importMappedRecords([], SECTION, IMPORTER, { bulkLabel: 'empty run' });
		rememberBulkProcess(report.bulkProcessId);
		expect(report.bulkProcessId).toBeNull();
		expect(report).toMatchObject({ created: 0, updated: 0, failed: [], createdIds: [] });
		expect(await countRows()).toBe(before);
	});
});

/* ═══════ THE MINT IS ATOMIC ═══════ */

describe('a dd800 whose label save FAILS leaves no orphan', () => {
	afterEach(() => {
		mock.module('../../src/core/section/record/save_component.ts', () => REAL_SAVE_COMPONENT);
	});

	test('the row the failed mint created is rolled back with it', async () => {
		requireReady();
		// The mint is: create the dd800 row, then save its label. Failing the LABEL
		// correctly refuses the run — but without the transaction it left the row
		// behind: an unlabelled process record, attributed to nothing, that no
		// revert will ever name.
		let mintedId: number | null = null;
		mock.module('../../src/core/section/record/save_component.ts', () => ({
			...REAL_SAVE_COMPONENT,
			saveComponentData: async (request: { componentTipo: string; sectionId: number }) => {
				if (request.componentTipo === BULK_PROCESS_TIPOS.label) {
					mintedId = request.sectionId;
					throw new Error('dd800 label save unavailable (gate)');
				}
				return await REAL_SAVE_COMPONENT.saveComponentData(
					request as Parameters<typeof REAL_SAVE_COMPONENT.saveComponentData>[0],
				);
			},
		}));
		const attempt = importMappedRecords(
			[{ sectionId: IMPORT_ID, fields: [{ component_tipo: TEXT, values: ['must not land'] }] }],
			SECTION,
			IMPORTER,
		);
		await expect(attempt).rejects.toThrow('dd800 label save unavailable (gate)');
		mock.module('../../src/core/section/record/save_component.ts', () => REAL_SAVE_COMPONENT);

		// The id is captured from the mint itself, so this is immune to anything
		// else writing dd800 rows concurrently.
		expect(mintedId).not.toBeNull();
		const bulkTable = (await getMatrixTableFromTipo('dd800')) ?? 'matrix_dd';
		const rows = (await sql.unsafe(
			`SELECT section_id FROM ${bulkTable} WHERE section_tipo = $1 AND section_id = $2`,
			['dd800', mintedId],
		)) as { section_id: number }[];
		expect(rows).toEqual([]);
	});
});

describe('a test removes its bulk run with sweepBulkRuns', () => {
	test('the door removes the three, whether or not the record is still there', async () => {
		const mark = await bulkRunMark();
		const whole = await createBulkProcessRecord('test3', -1, {});
		const bare = await createBulkProcessRecord('test3', -1, {});
		const runs = [whole, bare];
		const history = async (): Promise<number> => {
			const rows = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id > $1`,
				[mark],
			)) as { n: number }[];
			return rows[0]?.n ?? 0;
		};
		expect(await history()).toBeGreaterThan(0);
		expect(await countRecordActivityRows('dd800', runs)).toBeGreaterThanOrEqual(2);
		// one record alone deleted, as 60 teardowns did: its run still shows
		expect(await deleteMatrixRecord('matrix_notes', 'dd800', bare)).toBe(1);
		expect(await bulkRunsSince(mark)).toEqual(runs);
		expect(await sweepBulkRuns(runs)).toBeGreaterThanOrEqual(2);
		expect(await countRecordActivityRows('dd800', runs)).toBe(0);
		expect(await history()).toBe(0);
		// no record, no history, no activity row
		expect(await bulkRunsSince(mark)).toEqual([]);
	});
});

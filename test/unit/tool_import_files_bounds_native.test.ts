/**
 * tool_import_files — the bounds of its two user-input doors (RC deep audit W11).
 *
 * RCX-080 — THE FREE-NAME MATCHER NEVER SCANS THE SECTION. A filename outside
 * `[A-Za-z0-9 ._,-]` (an accent, parentheses, a leading '_' — ordinary in a
 * Spanish, Catalan or Greek collection) switched the search to not-empty ('*')
 * with limit 'all': every record of the target section, all ten jsonb columns,
 * into the heap, once per file. Now ONE exact-anchored narrowing in the record
 * store's read home (db/matrix.ts readFirstItemBasenameCandidates) selects the
 * id and the first filename item of the records that CAN carry the basename,
 * at most CLIENT_MAX_LIMIT of them (a full window is refused, never cut); the
 * exact comparison (basenamesMatch) still decides.
 *
 * RCX-230 / RCX-079 — AN ENUMERATED FILENAME IS USER INPUT. Its leading digits
 * must be a record number (the shared record-id grammar: 1..INT4_MAX — `0-x.jpg`
 * created an unaddressable record 0), and may not raise the section's record
 * counter by more than EXPLICIT_ID_MAX_GAP (explicit_id_guard.ts — W5's counter
 * door; `2147483647-a.jpg` ended every later create in the section).
 *
 * RCX-233 (the wire matcher reports only records in the reader's scope) is gated
 * in action_scope_binding_native, where the two disjoint-scope personas live.
 *
 * Builds its own test3 records (test162: non-translatable input_text, the
 * filename carrier; test99: the fixture's media component), swept after.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { INT4_MAX } from '../../src/core/concepts/section_id.ts';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { currentCounterFloor, EXPLICIT_ID_MAX_GAP } from '../../src/core/db/explicit_id_guard.ts';
import {
	type CandidateRowScope,
	readFirstItemBasenameCandidates,
	readMatrixRecord,
} from '../../src/core/db/matrix.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { resolveMagick } from '../../src/core/media/engine/binaries.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import {
	enumeratedRecordId,
	freeNameCandidates,
} from '../../tools/tool_import_files/server/index.ts';
import { toolTimeMachineBulkRevert } from '../../tools/tool_time_machine/server/bulk_revert.ts';
import {
	countRecordActivityRows,
	sweepActivityRows,
	sweepBulkRuns,
	sweepRecordActivityRows,
} from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import {
	CRAWL_EDITOR_USER_ID,
	installCrawlPersonaFixture,
	removeCrawlPersonaFixture,
} from '../helpers/crawl_persona_fixture.ts';
import { magickTestEnv } from '../helpers/magick_test_env.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const FILENAME = 'test162';
const MEDIA = 'test99';
const RUN = `w11f${Date.now().toString(36)}`;
const SLOW = 120_000;
/** zz scratch alias of FILENAME (review fold 72cdbc1a9b #2: the matcher's alias read). */
const ALIAS_TLD = 'zzifal';
const FILENAME_ALIAS = `${ALIAS_TLD}1`;
/** The pinned candidate window of the cap legs (never the host's CLIENT_MAX_LIMIT). */
const CAP = 5;

/** Every id a leg mints OR TRIES (refusals included): a regression that creates is swept. */
const created: number[] = [];
/** Every dd800 run an import (or a revert) minted — swept after. */
const runs: number[] = [];
let root: Principal;
let editor: Principal;

async function mint(firstItems: unknown[]): Promise<number> {
	const id = await insertMatrixRecordWithCounter(TABLE, SECTION, {
		string: { [FILENAME]: firstItems },
	});
	created.push(id);
	return id;
}

const ctx = (options: Record<string, unknown>, principal: Principal = root): ToolActionContext =>
	({ principal, userId: principal.userId, options, background: false }) as ToolActionContext;

async function action(name: string) {
	const loaded = await getLoadedTool('tool_import_files');
	return mustGet(loaded?.module.apiActions[name], name);
}

async function wireMatch(fullName: string, tipo = FILENAME): Promise<number[]> {
	const matcher = await action('get_media_section_match');
	const res = await matcher.handler(
		ctx({ full_name: fullName, target_filename: { section_tipo: SECTION, tipo } }),
	);
	return [...(res.data as number[])].sort((a, b) => a - b);
}

interface ImportReport {
	errors: string[];
	bulk_process_id: number | null;
}

/** import_files in enumerate mode over `fileNames` (no staged upload: the ingest
 * fails per file, AFTER the record and its role writes). Registers the run. */
async function enumerateFiles(
	fileNames: readonly string[],
	principal: Principal = root,
	extra: Record<string, unknown> = {},
	roles: Record<string, unknown>[] = [],
): Promise<ImportReport> {
	const importFiles = await action('import_files');
	const res = await importFiles.handler(
		ctx(
			{
				...extra,
				section_tipo: SECTION,
				tipo: MEDIA,
				key_dir: `${RUN}_enum`,
				tool_config: {
					import_mode: 'section_resource',
					import_file_name_mode: 'enumerate',
					ddo_map: [{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION }, ...roles],
				},
				files_data: fileNames.map((name) => ({ name })),
			},
			principal,
		),
	);
	const report = res.data as ImportReport;
	if (report.bulk_process_id !== null) runs.push(report.bulk_process_id);
	return report;
}

const enumerate = (
	fileName: string,
	principal: Principal = root,
	extra: Record<string, unknown> = {},
): Promise<ImportReport> => enumerateFiles([fileName], principal, extra);

beforeAll(async () => {
	await assertTestDatabase('tool_import_files_bounds_native');
	await installCrawlPersonaFixture();
	root = await resolvePrincipal(-1);
	editor = await resolvePrincipal(CRAWL_EDITOR_USER_ID);
	await deleteTldNodes(ALIAS_TLD);
	await upsertDdOntologyNode({
		tipo: FILENAME_ALIAS,
		parent: 'test34',
		model: 'component_alias',
		tld: ALIAS_TLD,
		term: { 'lg-spa': `scratch import filename alias of ${FILENAME}` },
		is_model: false,
		is_translatable: false,
		is_main: false,
		properties: { alias_of: FILENAME },
	});
	await clearOntologyDerivedCaches();
}, SLOW);

afterAll(async () => {
	await deleteTldNodes(ALIAS_TLD);
	await clearOntologyDerivedCaches();
	await removeCrawlPersonaFixture();
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
	await sweepBulkRuns(runs);
	expect(await countRecordActivityRows('dd800', runs)).toBe(0);
	await sweepActivityRows(SECTION);
	await sweepRecordActivityRows(SECTION, created);
	const residue = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM ${TABLE} WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[SECTION, `{${created.join(',')}}`],
	)) as { n: number }[];
	expect(residue[0]?.n).toBe(0);
}, SLOW);

describe('RCX-080: the free-name matcher narrows exactly, whatever the basename', () => {
	const base = `${RUN}_moneda ñ (1)`;
	/** A non-string first item: unique digits, so `<n>.jpg` names only it. */
	const number = Number(Date.now().toString().slice(-9));
	let holder = 0;
	let holderInDir = 0;
	let holderBackslash = 0;
	let numeric = 0;
	let extended = 0;
	let lookalike = 0;
	let deepLookalike = 0;
	let secondItem = 0;
	let leading = 0;
	const noise: number[] = [];
	/**
	 * The always-candidates the suite DB held BEFORE this describe minted (records
	 * whose first item is not a string): every candidate set is this baseline ∪ the
	 * records minted here — never "exactly what we minted" (review fold
	 * 17be5efb3e..79bfb54068 #9).
	 */
	let baseline: number[] = [];
	/** The store's narrowing ALONE (no read scope): what this describe measures. */
	const unscoped: CandidateRowScope = async (rows) => rows;
	const ascending = (ids: number[]) => [...ids].sort((a, b) => a - b);
	const candidateIds = async (basename: string) =>
		ascending(
			(
				await readFirstItemBasenameCandidates(
					TABLE,
					SECTION,
					'string',
					FILENAME,
					basename,
					50,
					unscoped,
				)
			).map((row) => row.section_id),
		);

	beforeAll(async () => {
		baseline = await candidateIds(`${RUN}_absent_baseline`);
		holder = await mint([{ value: `${base}.jpg`, lang: 'lg-nolan' }]);
		holderInDir = await mint([{ value: `img/${base}.tif`, lang: 'lg-nolan' }]);
		holderBackslash = await mint([{ value: `C:\\fotos\\${base}.jpg`, lang: 'lg-nolan' }]);
		numeric = await mint([{ value: number, lang: 'lg-nolan' }]);
		extended = await mint([{ value: `${base}.jpg.bak`, lang: 'lg-nolan' }]);
		lookalike = await mint([{ value: `${base}2.jpg`, lang: 'lg-nolan' }]);
		deepLookalike = await mint([{ value: `scans/${base}_0001.jpg`, lang: 'lg-nolan' }]);
		secondItem = await mint([
			{ value: `${RUN}_other.jpg`, lang: 'lg-nolan' },
			{ value: `${base}.jpg`, lang: 'lg-nolan' },
		]);
		leading = await mint([{ value: `_${RUN}_lead.png`, lang: 'lg-nolan' }]);
		for (let k = 0; k < 6; k++) noise.push(await mint([{ value: `${RUN}_noise_${k}.jpg` }]));
	}, SLOW);

	test('the SQL narrowing reads only the records whose LAST segment can carry the basename', async () => {
		// exact, '/'-dir, '\\'-dir, and the non-string first item (always a candidate)
		// — not '<base>.jpg.bak' (its basename is '<base>.jpg'), not 'scans/<base>_0001.jpg'.
		// the read window (50) holds the baseline with room for this leg's holders
		expect(baseline.length).toBeLessThan(40);
		expect(await candidateIds(base)).toEqual(
			ascending([...baseline, holder, holderInDir, holderBackslash, numeric]),
		);
		const ids = await candidateIds(base);
		for (const id of [extended, lookalike, deepLookalike, secondItem, ...noise]) {
			expect(ids).not.toContain(id);
		}
		// the first item rides along verbatim (no other column is read)
		const [first] = await readFirstItemBasenameCandidates(
			TABLE,
			SECTION,
			'string',
			FILENAME,
			`${base}`,
			50,
			unscoped,
		).then((rows) => rows.filter((row) => row.section_id === holder));
		expect(first?.item).toEqual({ value: `${base}.jpg`, lang: 'lg-nolan' });
	});

	test('the wire matcher answers the exact basename holders (accents, parentheses, both dir forms)', async () => {
		expect(await wireMatch(`${base}.png`)).toEqual(
			ascending([holder, holderInDir, holderBackslash]),
		);
		expect(await wireMatch(`${number}.jpg`)).toEqual([numeric]);
	});

	test('a leading underscore narrows IN SQL (the candidate set, not only the answer)', async () => {
		expect(await candidateIds(`_${RUN}_lead`)).toEqual(ascending([...baseline, leading, numeric]));
		expect(await wireMatch(`_${RUN}_lead.jpg`)).toEqual([leading]);
	});

	test('an ALIAS target_filename is read under its data tipo (look-alike: none)', async () => {
		expect(await wireMatch(`${base}.png`, FILENAME_ALIAS)).toEqual(
			ascending([holder, holderInDir, holderBackslash]),
		);
		expect(await wireMatch(`${base}2.png`, FILENAME_ALIAS)).toEqual([lookalike]);
		expect(await wireMatch(`${RUN}_absent.png`, FILENAME_ALIAS)).toEqual([]);
	});

	test(
		'more than the window of candidates is REFUSED, never cut (cap pinned)',
		async () => {
			const shared = `${RUN}_cap`;
			// the always-candidates now (the baseline + this describe's non-string item)
			const always = await candidateIds(`${RUN}_absent_cap`);
			for (let k = 0; k <= CAP; k++) await mint([{ value: `${shared}.jpg` }]);
			let code = '';
			try {
				await freeNameCandidates(`${shared}.jpg`, FILENAME, SECTION, root, CAP);
			} catch (error) {
				code = (error as { code?: string }).code ?? '';
			}
			expect(code).toBe('resource.conflict');
			// control: a window that fits them all (the shared holders + the always-candidates)
			// answers them all.
			const fits = CAP + 1 + always.length;
			expect(await freeNameCandidates(`${shared}.jpg`, FILENAME, SECTION, root, fits)).toHaveLength(
				fits,
			);
		},
		SLOW,
	);

	test(
		'deep-tree look-alikes past the window do not fill it: the exact holder is found',
		async () => {
			const name = `${RUN}_coin`;
			for (let k = 0; k <= CAP; k++) {
				await mint([{ value: `scans/${name}_${String(k).padStart(4, '0')}.jpg` }]);
			}
			const exact = await mint([{ value: `${name}.jpg` }]);
			const found = await freeNameCandidates(`${name}.jpg`, FILENAME, SECTION, root, CAP);
			expect(found.map((row) => row.section_id)).toContain(exact);
		},
		SLOW,
	);
});

describe('RCX-230 / RCX-079: an enumerated filename id is a bounded record number', () => {
	test('the grammar: digits naming 1..INT4_MAX only', () => {
		expect(enumeratedRecordId('7')).toBe(7);
		expect(enumeratedRecordId('007')).toBe(7);
		expect(enumeratedRecordId(String(INT4_MAX))).toBe(INT4_MAX);
		for (const digits of ['0', '000', '', null, String(INT4_MAX + 1), '99999999999999999999']) {
			expect(enumeratedRecordId(digits)).toBeNull();
		}
	});

	test("'0-x.jpg' and '000.jpg' create nothing (was: an unaddressable record 0)", async () => {
		created.push(0); // a regression would bear record 0: swept and seen
		for (const name of ['0-x.jpg', '000.jpg']) {
			const report = await enumerate(name);
			expect(report.errors).toHaveLength(1);
			expect(report.errors[0]).toContain('is not a record number');
		}
		expect(await readMatrixRecord(TABLE, SECTION, 0)).toBeNull();
	});

	test('an id past the counter headroom is refused and raises nothing', async () => {
		const before = await currentCounterFloor(TABLE, SECTION);
		for (const id of [before + EXPLICIT_ID_MAX_GAP + 1, INT4_MAX]) {
			// Registered before the try (a raised counter cannot be undone: a red run
			// here needs `bun run test:db:setup`).
			created.push(id);
			// The operator line names THIS door (the census ties the door to this
			// gate); since RCZ-152 it is the LOG's — the report carries the public
			// sentence without the door.
			const warned: string[] = [];
			const warn = spyOn(console, 'warn').mockImplementation((...parts: unknown[]) => {
				warned.push(parts.map(String).join(' '));
			});
			let report: Awaited<ReturnType<typeof enumerate>>;
			try {
				report = await enumerate(`${id}-a.jpg`);
			} finally {
				warn.mockRestore();
			}
			expect(report.errors).toHaveLength(1);
			expect(report.errors[0]).toContain('would raise the record counter');
			expect(report.errors[0]).not.toContain('tool_import_files.import_files');
			expect(warned.join('\n')).toContain('tool_import_files.import_files: section_id');
			expect(await readMatrixRecord(TABLE, SECTION, id)).toBeNull();
			// refused before the run is minted: no empty dd800 behind
			expect(report.bulk_process_id).toBeNull();
		}
		expect(await currentCounterFloor(TABLE, SECTION)).toBe(before);
	});

	test('names chained by the gap are bounded over the batch (RDA-1727)', async () => {
		const start = await currentCounterFloor(TABLE, SECTION);
		const ids = [1, 2].map((step) => start + step * EXPLICIT_ID_MAX_GAP);
		created.push(...ids);
		const report = await enumerateFiles(
			ids.map((id) => `${id}-chain.jpg`),
			root,
		);
		expect(report.errors.filter((line) => line.includes('would raise the record counter'))).toEqual(
			[expect.stringContaining(`${ids[1]}`)],
		);
		expect(await readMatrixRecord(TABLE, SECTION, ids[1] as number)).toBeNull();
		expect(await currentCounterFloor(TABLE, SECTION)).toBe(ids[0] as number);
	});

	test('control: an id inside the headroom still reaches the ingest', async () => {
		const id = (await currentCounterFloor(TABLE, SECTION)) + 1;
		created.push(id);
		const report = await enumerate(`${id}-a.jpg`);
		expect(report.errors).toHaveLength(1);
		expect(report.errors[0]).toContain('Staged upload not found');
		expect(await readMatrixRecord(TABLE, SECTION, id)).not.toBeNull();
		expect(report.bulk_process_id).toBeGreaterThan(0);
	});
});

describe('RCX-146: an import_files batch is ONE dd800 run — minted once, on every TM row, reverted whole', () => {
	/** The bulk_process_id of every TM row of one record. */
	async function tmRuns(sectionId: number): Promise<(number | null)[]> {
		const rows = (await sql.unsafe(
			`SELECT bulk_process_id FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, sectionId],
		)) as { bulk_process_id: number | null }[];
		return rows.map((row) => (row.bulk_process_id === null ? null : Number(row.bulk_process_id)));
	}

	test(
		'two enumerated files + a form value: one run, every TM row of both records carries it, the revert deletes both',
		async () => {
			const floor = await currentCounterFloor(TABLE, SECTION);
			const ids = [floor + 1, floor + 2];
			created.push(...ids);
			const value = `${RUN} run leg`;
			const report = await enumerateFiles(
				ids.map((id) => `${id}-run.jpg`),
				root,
				{ components_temp_data: [{ tipo: FILENAME, section_tipo: SECTION, entries: [{ value }] }] },
				[{ role: 'input_component', tipo: FILENAME, section_tipo: SECTION }],
			);
			const run = report.bulk_process_id as number;
			expect(run).toBeGreaterThan(0);
			const bulkTable = (await getMatrixTableFromTipo('dd800')) as string;
			const minted = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM "${bulkTable}" WHERE section_tipo = 'dd800' AND section_id = $1`,
				[run],
			)) as { n: number }[];
			expect(minted[0]?.n).toBe(1);
			for (const id of ids) {
				const record = await readMatrixRecord(TABLE, SECTION, id);
				expect(record, `${id} created`).not.toBeNull();
				// FLOOR: the role write landed (the save the run must carry)
				expect(JSON.stringify(record)).toContain(value);
				const tm = await tmRuns(id);
				expect(tm.length, `${id} has TM rows`).toBeGreaterThan(0);
				expect(
					tm.every((one) => one === run),
					`${id}: ${tm}`,
				).toBe(true);
			}
			const reverted = await toolTimeMachineBulkRevert(ctx({ bulk_process_id: run }));
			expect(reverted.ok, JSON.stringify(reverted)).toBe(true);
			runs.push(Number((reverted.data as { bulk_process_id: number }).bulk_process_id));
			for (const id of ids) {
				expect(await readMatrixRecord(TABLE, SECTION, id), `${id} reverted`).toBeNull();
			}
		},
		SLOW,
	);

	/**
	 * review fold d8173b887b #1-#3 — EVERY create/save site of the batch carries the run,
	 * per mode (the failing-ingest technique: no staged upload, so each file fails at the
	 * ingest, AFTER its record, portal and role writes). The section's counter names the
	 * records a leg created (one process writes this lane's test3 at a time).
	 */
	const PORTAL = 'test80'; // test3 → test3 component_portal (self-target)
	const inputRole = { role: 'input_component', tipo: FILENAME, section_tipo: SECTION };
	const formValue = (value: string) => ({
		components_temp_data: [{ tipo: FILENAME, section_tipo: SECTION, entries: [{ value }] }],
	});

	async function importBatch(
		files: Record<string, unknown>[],
		toolConfig: Record<string, unknown>,
		extra: Record<string, unknown> = {},
	): Promise<{ run: number; born: number[] }> {
		const floor = await currentCounterFloor(TABLE, SECTION);
		const importFiles = await action('import_files');
		const res = await importFiles.handler(
			ctx({
				section_tipo: SECTION,
				tipo: MEDIA,
				key_dir: `${RUN}_modes`,
				...extra,
				tool_config: toolConfig,
				files_data: files,
			}),
		);
		const report = res.data as ImportReport;
		if (report.bulk_process_id !== null) runs.push(report.bulk_process_id);
		const after = await currentCounterFloor(TABLE, SECTION);
		const born = Array.from({ length: after - floor }, (_, index) => floor + 1 + index);
		created.push(...born);
		expect(report.errors.length, JSON.stringify(report.errors)).toBe(files.length);
		for (const error of report.errors) expect(error).toContain('Staged upload not found');
		return { run: report.bulk_process_id as number, born };
	}

	async function expectAllStamped(ids: number[], run: number): Promise<void> {
		for (const id of ids) {
			expect(await readMatrixRecord(TABLE, SECTION, id), `${id} created`).not.toBeNull();
			const tm = await tmRuns(id);
			expect(tm.length, `${id} has TM rows`).toBeGreaterThan(0);
			expect(
				tm.every((one) => one === run),
				`${id}: ${tm}`,
			).toBe(true);
		}
	}

	async function revert(run: number): Promise<void> {
		const reverted = await toolTimeMachineBulkRevert(ctx({ bulk_process_id: run }));
		expect(reverted.ok, JSON.stringify(reverted)).toBe(true);
		runs.push(Number((reverted.data as { bulk_process_id: number }).bulk_process_id));
	}

	test(
		'named mode: two files sharing a base name → ONE record, every TM row carries the run',
		async () => {
			const value = `${RUN} named leg`;
			const { run, born } = await importBatch(
				[{ name: `${RUN}coin-a.jpg` }, { name: `${RUN}coin-b.jpg` }],
				{
					import_mode: 'section_resource',
					import_file_name_mode: 'named',
					ddo_map: [{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION }, inputRole],
				},
				formValue(value),
			);
			expect(born).toHaveLength(1);
			expect(JSON.stringify(await readMatrixRecord(TABLE, SECTION, born[0] as number))).toContain(
				value,
			);
			await expectAllStamped(born, run);
			await revert(run);
			expect(await readMatrixRecord(TABLE, SECTION, born[0] as number)).toBeNull();
		},
		SLOW,
	);

	test(
		'"Add images" (section mode, no caller record): a fresh host per file + its portal-born media record — all four stamped, the revert deletes all',
		async () => {
			const { run, born } = await importBatch(
				[
					{ name: `${RUN}add-1.jpg`, component_option: PORTAL },
					{ name: `${RUN}add-2.jpg`, component_option: PORTAL },
				],
				{
					import_mode: 'section',
					ddo_map: [
						{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION },
						{ role: 'component_option', tipo: PORTAL, section_tipo: SECTION },
						inputRole,
					],
				},
				formValue(`${RUN} add leg`),
			);
			// host, born, host, born
			expect(born).toHaveLength(4);
			await expectAllStamped(born, run);
			await revert(run);
			for (const id of born) {
				expect(await readMatrixRecord(TABLE, SECTION, id), `${id} reverted`).toBeNull();
			}
		},
		SLOW,
	);

	test(
		"a portal import onto an EXISTING host: the born record and the host's portal save carry the run; the revert removes the born record and the locator",
		async () => {
			const host = await mint([{ value: `${RUN}_host.jpg`, lang: 'lg-nolan' }]);
			const lastTm = (await sql.unsafe(
				'SELECT coalesce(max(id), 0)::int AS id FROM matrix_time_machine',
			)) as {
				id: number;
			}[];
			const { run, born } = await importBatch(
				[{ name: `${RUN}portal-1.jpg` }],
				{
					import_mode: 'default',
					ddo_map: [{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION }, inputRole],
				},
				{ ...formValue(`${RUN} portal leg`), tipo: PORTAL, section_id: host },
			);
			expect(born).toHaveLength(1);
			const child = born[0] as number;
			const portalOf = async () =>
				JSON.stringify((await readMatrixRecord(TABLE, SECTION, host))?.columns.relation ?? null);
			expect(await portalOf()).toContain(`"section_id":${child}`);
			await expectAllStamped(born, run);
			const hostRows = (
				(await sql.unsafe(
					`SELECT tipo, bulk_process_id, data FROM matrix_time_machine
					  WHERE section_tipo = $1 AND section_id = $2 AND id > $3`,
					[SECTION, host, lastTm[0]?.id ?? 0],
				)) as { tipo: string; bulk_process_id: number | null; data: unknown }[]
			).filter(
				// the save-before BACKFILL of the host's pre-existing value (minted raw, so it
				// had no history): the prior state recorded, not a write of the run
				(row) =>
					!(row.bulk_process_id === null && JSON.stringify(row.data).includes(`${RUN}_host.jpg`)),
			);
			expect(hostRows.map((row) => row.tipo)).toContain(PORTAL);
			expect(
				hostRows.every((row) => Number(row.bulk_process_id) === run),
				JSON.stringify(hostRows),
			).toBe(true);
			await revert(run);
			expect(await readMatrixRecord(TABLE, SECTION, child)).toBeNull();
			expect(await readMatrixRecord(TABLE, SECTION, host)).not.toBeNull();
			expect(await portalOf()).not.toContain(`"section_id":${child}`);
		},
		SLOW,
	);

	test(
		'a media-only import into an EXISTING record whose ingest FAILS mints no run: bulk_process_id null, no dd800 left',
		async () => {
			// review fold d8173b887b #4, restated by 679979e65a S3 #7: the existing record is
			// not created and the ingest FAILS (nothing staged), so NOTHING is written and the
			// lazy run is never asked — a run here would be an EMPTY Processes entry. A
			// SUCCESSFUL media-only import does mint one: since the owner ruling 2026-12-06
			// the media write-back is an audited edit in the run (the REAL staged leg below).
			const existing = await mint([{ value: `${RUN}_existing.jpg`, lang: 'lg-nolan' }]);
			const bulkTable = (await getMatrixTableFromTipo('dd800')) as string;
			const floor = await currentCounterFloor(bulkTable, 'dd800');
			const report = await enumerate(`${existing}-media.jpg`);
			// FLOOR: the file reached the ingest (past the create and the run decision)
			expect(report.errors).toHaveLength(1);
			expect(report.errors[0]).toContain('Staged upload not found');
			expect(report.bulk_process_id).toBeNull();
			expect(await currentCounterFloor(bulkTable, 'dd800')).toBe(floor);
			expect(await readMatrixRecord(TABLE, SECTION, existing)).not.toBeNull();
		},
		SLOW,
	);

	test(
		'a re-import into an EXISTING record whose target_filename is filled and whose ingest FAILS mints no run',
		async () => {
			// review fold ba5db4eb54..cc70e0e665 #4: the role found the component filled only
			// AFTER minting the lazy run — an EMPTY dd800 behind a write that never happened.
			// The ingest FAILS here (nothing staged), so the role skip is the only write
			// decision left; a successful ingest would mint the run for its media write-back.
			const stored = `${RUN}_kept.jpg`;
			const existing = await mint([{ value: stored, lang: 'lg-nolan' }]);
			const bulkTable = (await getMatrixTableFromTipo('dd800')) as string;
			const floor = await currentCounterFloor(bulkTable, 'dd800');
			const report = await enumerateFiles([`${existing}-again.jpg`], root, {}, [
				{ role: 'target_filename', tipo: FILENAME, section_tipo: SECTION },
			]);
			// FLOOR: the file reached the ingest (past the role writes)
			expect(report.errors).toHaveLength(1);
			expect(report.errors[0]).toContain('Staged upload not found');
			expect(report.bulk_process_id).toBeNull();
			expect(await currentCounterFloor(bulkTable, 'dd800')).toBe(floor);
			const record = await readMatrixRecord(TABLE, SECTION, existing);
			expect(JSON.stringify(record)).toContain(stored);
		},
		SLOW,
	);

	test(
		'a record deleted between the existence read and the create is refused: no birth outside the run',
		async () => {
			// review fold ba5db4eb54..cc70e0e665 #3/#5/#8 — a REAL interleave, no mock: a
			// transaction holds the record's DELETE uncommitted, so the import's unlocked
			// existence read still sees it (no run minted) while its create waits on the
			// row; the delete commits, the create BEARS the record — refused, rolled back.
			const existing = await mint([{ value: `${RUN}_vanishing.jpg`, lang: 'lg-nolan' }]);
			const bulkTable = (await getMatrixTableFromTipo('dd800')) as string;
			const floor = await currentCounterFloor(bulkTable, 'dd800');
			let release: () => void = () => {};
			let deleted: (pid: number) => void = () => {};
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			const deletedNow = new Promise<number>((resolve) => {
				deleted = resolve;
			});
			const holder = withTransaction(async () => {
				await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
					SECTION,
					existing,
				]);
				const pid = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
				deleted(Number(pid[0]?.pid ?? 0));
				await released;
			});
			// raced against the holder: a DELETE that fails rejects here, never hangs
			const holderPid = await Promise.race([
				deletedNow,
				holder.then(() => {
					throw new Error('the holder ended without deleting');
				}),
			]);
			expect(holderPid).toBeGreaterThan(0);
			let pending: Promise<ImportReport> | null = null;
			try {
				pending = enumerate(`${existing}-race.jpg`);
				// wait until the import's create is blocked on the held delete
				const deadline = Date.now() + 30_000;
				for (;;) {
					const waiting = (await sql.unsafe(
						`SELECT count(*)::int AS n FROM pg_stat_activity
						 WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
						[holderPid],
					)) as { n: number }[];
					if ((waiting[0]?.n ?? 0) > 0) break;
					if (Date.now() > deadline) throw new Error('the import never waited on the delete');
					await Bun.sleep(20);
				}
			} finally {
				release();
				await holder;
				// settle the import even when the wait threw: a record a regression bore
				// sits at `existing`, already in `created` (mint), so afterAll sweeps it
				await (pending as Promise<ImportReport> | null)?.catch(() => {});
			}
			const report = await mustGet(pending, 'import started');
			expect(report.errors).toHaveLength(1);
			expect(report.errors[0]).toContain(`record ${existing} was deleted while the import ran`);
			expect(report.bulk_process_id).toBeNull();
			expect(await currentCounterFloor(bulkTable, 'dd800')).toBe(floor);
			expect(await readMatrixRecord(TABLE, SECTION, existing)).toBeNull();
		},
		SLOW,
	);

	/** A real jpeg staged for `keyDir` in the SUITE media root (the import's own staging dir). */
	async function stageJpeg(keyDir: string, name: string, draw: string[]): Promise<void> {
		mkdirSync(stagingDir(-1, keyDir), { recursive: true });
		await runBinary([resolveMagick(), ...draw, join(stagingDir(-1, keyDir), name)], {
			nice: false,
			env: magickTestEnv(),
		});
	}

	/** The staging dir and every media file of `ids` (test99 on test3) removed from the suite root. */
	function sweepMedia(keyDir: string, ids: number[]): void {
		rmSync(stagingDir(-1, keyDir), { recursive: true, force: true });
		const root = mustGet(config.media.rootPath, 'the suite media root');
		for (const id of ids) {
			for (const file of new Bun.Glob(`**/${MEDIA}_${SECTION}_${id}.*`).scanSync({ cwd: root })) {
				rmSync(join(root, file), { force: true });
			}
		}
	}

	async function tmFloor(): Promise<number> {
		const rows = (await sql.unsafe(
			'SELECT coalesce(max(id), 0)::bigint AS id FROM matrix_time_machine',
		)) as { id: number }[];
		return Number(rows[0]?.id ?? 0);
	}

	/** The VISIBLE media-key (test99) TM rows written for `id` after `floor`: their bulk ids. */
	async function mediaRunsSince(id: number, floor: number): Promise<(number | null)[]> {
		const rows = (await sql.unsafe(
			`SELECT bulk_process_id FROM matrix_time_machine
			 WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 AND id > $4 AND tm_role IS NULL`,
			[SECTION, id, MEDIA, floor],
		)) as { bulk_process_id: number | null }[];
		return rows.map((row) => (row.bulk_process_id === null ? null : Number(row.bulk_process_id)));
	}

	/** The bulk ids of the TM rows written for `id` after `floor`. */
	async function tmRunsSince(id: number, floor: number): Promise<(number | null)[]> {
		const rows = (await sql.unsafe(
			`SELECT bulk_process_id FROM matrix_time_machine
			 WHERE section_tipo = $1 AND section_id = $2 AND id > $3`,
			[SECTION, id, floor],
		)) as { bulk_process_id: number | null }[];
		return rows.map((row) => (row.bulk_process_id === null ? null : Number(row.bulk_process_id)));
	}

	test(
		'multi-match (REAL staged upload): both matched records ingest, every TM row the import wrote carries the run, the revert removes the role writes',
		async () => {
			// review fold ba5db4eb54..cc70e0e665 #6: the multi-match role writes run AFTER the
			// ingest, so the failing-ingest technique never reaches them — stage a real jpeg in
			// the SUITE media root (marked; config.media.rootPath under the test-media seam)
			const ROLE = 'test166'; // test3 input_text, empty on the minted records (no backfill)
			const name = `${RUN}_mm.jpg`;
			const value = `${RUN} multi-match leg`;
			const matched = [
				await mint([{ value: name, lang: 'lg-nolan' }]),
				await mint([{ value: name, lang: 'lg-nolan' }]),
			];
			const keyDir = `${RUN}_mm`;
			await stageJpeg(keyDir, name, ['-size', '16x16', 'xc:red']);
			const floor = await tmFloor();
			const importFiles = await action('import_files');
			try {
				const res = await importFiles.handler(
					ctx({
						// the CALLER is another section: a role ddo in the caller section writes
						// the calling record (destinationSectionIdFor) — the matched ones are test3
						section_tipo: 'test65',
						tipo: MEDIA,
						key_dir: keyDir,
						tool_config: {
							import_mode: 'section_resource',
							import_file_name_mode: 'match_freename',
							ddo_map: [
								{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION },
								{ role: 'target_filename', tipo: FILENAME, section_tipo: SECTION },
								{ role: 'input_component', tipo: ROLE, section_tipo: SECTION },
							],
						},
						components_temp_data: [{ tipo: ROLE, section_tipo: SECTION, entries: [{ value }] }],
						files_data: [{ name, tmp_name: name, extension: 'jpg' }],
					}),
				);
				const report = res.data as ImportReport;
				if (report.bulk_process_id !== null) runs.push(report.bulk_process_id);
				expect(report.errors, JSON.stringify(report.errors)).toEqual([]);
				const run = mustGet(report.bulk_process_id, 'the run');
				for (const id of matched) {
					expect(JSON.stringify(await readMatrixRecord(TABLE, SECTION, id)), `${id}`).toContain(
						value,
					);
					const written = await tmRunsSince(id, floor);
					expect(written.length, `${id} has the import's TM rows`).toBeGreaterThan(0);
					expect(written, `${id}`).toEqual(written.map(() => run));
					// owner ruling 2026-12-06: the media write-back is audited, in the run
					expect(await mediaRunsSince(id, floor), `${id} media row`).toEqual([run]);
				}
				await revert(run);
				for (const id of matched) {
					const after = await readMatrixRecord(TABLE, SECTION, id);
					expect(JSON.stringify(after)).not.toContain(value);
					// the revert undoes the media write-back too: the key is back to absent
					expect(JSON.stringify(after?.columns.media ?? {})).not.toContain(`"${MEDIA}"`);
				}
			} finally {
				sweepMedia(keyDir, matched);
			}
		},
		SLOW,
	);

	test(
		'a SUCCESSFUL media-only import into an EXISTING record mints ONE run: its media row carries it, the revert restores the key and keeps the record',
		async () => {
			// review fold 679979e65a S3 #7/#9: no record is born and no role writes — the media
			// write-back is the batch's ONLY write, and (owner ruling 2026-12-06) an audited
			// edit in the run: exactly one dd800, asked lazily after the ingest succeeded
			const existing = await mint([{ value: `${RUN}_media_only.jpg`, lang: 'lg-nolan' }]);
			const name = `${existing}-media.jpg`;
			const keyDir = `${RUN}_media_only`;
			await stageJpeg(keyDir, name, ['-size', '16x16', 'xc:blue']);
			const bulkTable = (await getMatrixTableFromTipo('dd800')) as string;
			const counterFloor = await currentCounterFloor(bulkTable, 'dd800');
			const floor = await tmFloor();
			const importFiles = await action('import_files');
			try {
				const res = await importFiles.handler(
					ctx({
						section_tipo: SECTION,
						tipo: MEDIA,
						key_dir: keyDir,
						tool_config: {
							import_mode: 'section_resource',
							import_file_name_mode: 'enumerate',
							ddo_map: [{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION }],
						},
						files_data: [{ name, tmp_name: name, extension: 'jpg' }],
					}),
				);
				const report = res.data as ImportReport;
				if (report.bulk_process_id !== null) runs.push(report.bulk_process_id);
				expect(report.errors, JSON.stringify(report.errors)).toEqual([]);
				const run = mustGet(report.bulk_process_id, 'a successful media-only import mints a run');
				expect(await currentCounterFloor(bulkTable, 'dd800'), 'exactly ONE dd800').toBe(
					counterFloor + 1,
				);
				const stored = await readMatrixRecord(TABLE, SECTION, existing);
				expect(JSON.stringify(stored?.columns.media ?? {})).toContain(`"${MEDIA}"`); // FLOOR
				expect(await mediaRunsSince(existing, floor), 'the media row').toEqual([run]);
				await revert(run);
				const after = await readMatrixRecord(TABLE, SECTION, existing);
				expect(after, 'the existing record stays alive').not.toBeNull();
				// the media key is back to its prior state: absent
				expect(JSON.stringify(after?.columns.media ?? {})).not.toContain(`"${MEDIA}"`);
				expect(JSON.stringify(after)).toContain(`${RUN}_media_only.jpg`);
			} finally {
				sweepMedia(keyDir, [existing]);
			}
		},
		SLOW,
	);

	test(
		'crop pair (REAL staged two-coin photo): both crops born through the portal, every TM row the import wrote (media included) carries the run, the revert removes them whole',
		async () => {
			// review fold ba5db4eb54..cc70e0e665 #6: crop_50's outputs and their role writes
			// run AFTER the processor — only a real photo reaches them
			const ROLE = 'test166';
			const value = `${RUN} crop leg`;
			const host = await mint([{ value: `${RUN}_crophost.jpg`, lang: 'lg-nolan' }]);
			const keyDir = `${RUN}_crop`;
			const name = `${RUN}coin.jpg`;
			await stageJpeg(keyDir, name, [
				'-size',
				'520x260',
				'xc:white',
				'-fill',
				'black',
				'-draw',
				'circle 130,130 130,20',
				'-draw',
				'circle 390,130 390,20',
			]);
			const floor = await tmFloor();
			const counter = await currentCounterFloor(TABLE, SECTION);
			const born: number[] = [];
			const importFiles = await action('import_files');
			try {
				const res = await importFiles.handler(
					ctx({
						section_tipo: SECTION,
						section_id: host,
						tipo: PORTAL,
						key_dir: keyDir,
						tool_config: {
							import_mode: 'default',
							file_processor: [
								{ function_name: 'crop_50', custom_arguments: { a: PORTAL, b: PORTAL } },
							],
							ddo_map: [
								{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION },
								{ role: 'input_component', tipo: ROLE, section_tipo: SECTION },
							],
						},
						components_temp_data: [{ tipo: ROLE, section_tipo: SECTION, entries: [{ value }] }],
						files_data: [{ name, tmp_name: name, extension: 'jpg', file_processor: 'crop_50' }],
					}),
				);
				const report = res.data as ImportReport;
				if (report.bulk_process_id !== null) runs.push(report.bulk_process_id);
				const after = await currentCounterFloor(TABLE, SECTION);
				born.push(...Array.from({ length: after - counter }, (_, index) => counter + 1 + index));
				created.push(...born);
				expect(report.errors, JSON.stringify(report.errors)).toEqual([]);
				const run = mustGet(report.bulk_process_id, 'the run');
				// exactly the two crops (the photo itself lands on the host), each a portal child
				expect(born).toHaveLength(2);
				const portal = JSON.stringify(
					(await readMatrixRecord(TABLE, SECTION, host))?.columns.relation,
				);
				for (const id of born) expect(portal).toContain(`"section_id":${id}`);
				for (const id of [host, ...born]) {
					const written = await tmRunsSince(id, floor);
					expect(written.length, `${id} has the import's TM rows`).toBeGreaterThan(0);
					expect(written, `${id}`).toEqual(written.map(() => run));
				}
				// owner ruling 2026-12-06: each crop's media write-back is audited, in the run
				for (const id of born) expect(await mediaRunsSince(id, floor), `${id}`).toEqual([run]);
				const reverted = await toolTimeMachineBulkRevert(ctx({ bulk_process_id: run }));
				expect(reverted.ok, JSON.stringify(reverted)).toBe(true);
				const outcome = reverted.data as {
					bulk_process_id: number;
					skipped: { reason: string; section_id: number }[];
				};
				runs.push(Number(outcome.bulk_process_id));
				const hostAfter = JSON.stringify(await readMatrixRecord(TABLE, SECTION, host));
				expect(hostAfter).not.toContain(value);
				for (const id of born) expect(hostAfter).not.toContain(`"section_id":${id}`);
				// the run-born crops hold only the run's values (the media write-back is the run's
				// own, attributed): D2 deletes them — nothing kept, nothing skipped
				expect(outcome.skipped).toEqual([]);
				for (const id of born) expect(await readMatrixRecord(TABLE, SECTION, id)).toBeNull();
			} finally {
				sweepMedia(keyDir, [host, ...born]);
			}
		},
		SLOW,
	);

	test(
		'crop_50 of a BMP: both tif faces are imported, each under its own format (RDA-1707)',
		async () => {
			const host = await mint([{ value: `${RUN}_bmphost.jpg`, lang: 'lg-nolan' }]);
			const keyDir = `${RUN}_cropbmp`;
			const name = `${RUN}coin.bmp`;
			const discs = ['circle 130,130 130,20', 'circle 390,130 390,20'];
			await stageJpeg(keyDir, name, [
				...['-size', '520x260', 'xc:white', '-fill', 'black'],
				...discs.flatMap((disc) => ['-draw', disc]),
			]);
			const counter = await currentCounterFloor(TABLE, SECTION);
			const born: number[] = [];
			try {
				const importFiles = await action('import_files');
				const res = await importFiles.handler(
					ctx({
						section_tipo: SECTION,
						section_id: host,
						tipo: PORTAL,
						key_dir: keyDir,
						tool_config: {
							import_mode: 'default',
							file_processor: [
								{ function_name: 'crop_50', custom_arguments: { a: PORTAL, b: PORTAL } },
							],
							ddo_map: [{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION }],
						},
						files_data: [{ name, tmp_name: name, extension: 'bmp', file_processor: 'crop_50' }],
					}),
				);
				const report = res.data as ImportReport;
				if (report.bulk_process_id !== null) runs.push(report.bulk_process_id);
				const after = await currentCounterFloor(TABLE, SECTION);
				born.push(...Array.from({ length: after - counter }, (_, index) => counter + 1 + index));
				created.push(...born);
				expect(report.errors, JSON.stringify(report.errors)).toEqual([]);
				expect(born).toHaveLength(2);
				const root = mustGet(config.media.rootPath, 'the suite media root');
				for (const id of born) {
					const stored = [
						...new Bun.Glob(`**/original/**/${MEDIA}_${SECTION}_${id}.tif`).scanSync({ cwd: root }),
					];
					expect(stored, `${id}`).toHaveLength(1);
				}
				expect(readdirSync(stagingDir(-1, keyDir)).filter((f) => !f.startsWith('.'))).toEqual([]);
			} finally {
				sweepMedia(keyDir, [host, ...born]);
			}
		},
		SLOW,
	);

	test('a batch that writes nothing mints no run', async () => {
		const report = await enumerateFiles(['0-x.jpg', '000.jpg']);
		expect(report.errors).toHaveLength(2);
		expect(report.bulk_process_id).toBeNull();
	});
});

describe("RCX-079: the enumerate door honours a GLOBAL ADMIN's large-raise confirmation only", () => {
	test('an editor confirming is refused; a global admin confirming reaches the ingest', async () => {
		expect(editor.isGlobalAdmin).toBe(false);
		const before = await currentCounterFloor(TABLE, SECTION);
		const id = before + EXPLICIT_ID_MAX_GAP + 1;
		created.push(id);
		const refused = await enumerate(`${id}-a.jpg`, editor, { confirm_large_raise: true });
		expect(refused.errors.join(' ')).toContain('would raise the record counter');
		expect(await readMatrixRecord(TABLE, SECTION, id)).toBeNull();
		expect(await currentCounterFloor(TABLE, SECTION)).toBe(before);
		const admitted = await enumerate(`${id}-a.jpg`, root, { confirm_large_raise: true });
		expect(admitted.errors.join(' ')).toContain('Staged upload not found');
		expect(await readMatrixRecord(TABLE, SECTION, id)).not.toBeNull();
	});
});

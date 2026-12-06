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

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { INT4_MAX } from '../../src/core/concepts/section_id.ts';
import { CLIENT_MAX_LIMIT } from '../../src/core/concepts/sqo.ts';
import { currentCounterFloor, EXPLICIT_ID_MAX_GAP } from '../../src/core/db/explicit_id_guard.ts';
import { readFirstItemBasenameCandidates, readMatrixRecord } from '../../src/core/db/matrix.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import { enumeratedRecordId } from '../../tools/tool_import_files/server/index.ts';
import { mustGet } from '../helpers/assert.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const FILENAME = 'test162';
const MEDIA = 'test99';
const RUN = `w11f${Date.now().toString(36)}`;
const SLOW = 120_000;

const created: number[] = [];
let root: Principal;

async function mint(firstItems: unknown[]): Promise<number> {
	const id = await insertMatrixRecordWithCounter(TABLE, SECTION, {
		string: { [FILENAME]: firstItems },
	});
	created.push(id);
	return id;
}

const ctx = (options: Record<string, unknown>): ToolActionContext =>
	({ principal: root, userId: -1, options, background: false }) as ToolActionContext;

async function action(name: string) {
	const loaded = await getLoadedTool('tool_import_files');
	return mustGet(loaded?.module.apiActions[name], name);
}

async function wireMatch(fullName: string): Promise<number[]> {
	const matcher = await action('get_media_section_match');
	const res = await matcher.handler(
		ctx({ full_name: fullName, target_filename: { section_tipo: SECTION, tipo: FILENAME } }),
	);
	return [...(res.data as number[])].sort((a, b) => a - b);
}

async function enumerate(fileName: string): Promise<{ errors: string[] }> {
	const importFiles = await action('import_files');
	const res = await importFiles.handler(
		ctx({
			section_tipo: SECTION,
			tipo: MEDIA,
			key_dir: `${RUN}_enum`,
			tool_config: {
				import_mode: 'section_resource',
				import_file_name_mode: 'enumerate',
				ddo_map: [{ role: 'target_component', tipo: MEDIA, section_tipo: SECTION }],
			},
			files_data: [{ name: fileName }],
		}),
	);
	return res.data as { errors: string[] };
}

beforeAll(async () => {
	await assertTestDatabase('tool_import_files_bounds_native');
	root = await resolvePrincipal(-1);
});

afterAll(async () => {
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
	const residue = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM ${TABLE} WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[SECTION, `{${created.join(',')}}`],
	)) as { n: number }[];
	expect(residue[0]?.n).toBe(0);
}, SLOW);

describe('RCX-080: the free-name matcher narrows exactly, whatever the basename', () => {
	const base = `${RUN}_moneda ñ (1)`;
	let holder = 0;
	let holderInDir = 0;
	let extended = 0;
	let lookalike = 0;
	let secondItem = 0;
	let leading = 0;
	const noise: number[] = [];

	beforeAll(async () => {
		holder = await mint([{ value: `${base}.jpg`, lang: 'lg-nolan' }]);
		holderInDir = await mint([{ value: `img/${base}.tif`, lang: 'lg-nolan' }]);
		extended = await mint([{ value: `${base}.jpg.bak`, lang: 'lg-nolan' }]);
		lookalike = await mint([{ value: `${base}2.jpg`, lang: 'lg-nolan' }]);
		secondItem = await mint([
			{ value: `${RUN}_other.jpg`, lang: 'lg-nolan' },
			{ value: `${base}.jpg`, lang: 'lg-nolan' },
		]);
		leading = await mint([{ value: `_${RUN}_lead.png`, lang: 'lg-nolan' }]);
		for (let k = 0; k < 6; k++) noise.push(await mint([{ value: `${RUN}_noise_${k}.jpg` }]));
	}, SLOW);

	test('the SQL narrowing reads only the records that CAN carry the basename', async () => {
		const candidates = await readFirstItemBasenameCandidates(
			TABLE,
			SECTION,
			'string',
			FILENAME,
			base,
			CLIENT_MAX_LIMIT + 1,
		);
		const ids = candidates.map((row) => row.section_id).sort((a, b) => a - b);
		// exact, dir-prefixed, and `<base>.` prefixed — nothing else of the section.
		expect(ids).toEqual([holder, holderInDir, extended].sort((a, b) => a - b));
		for (const id of [lookalike, secondItem, ...noise]) expect(ids).not.toContain(id);
		// the first item rides along verbatim (no other column is read)
		expect(candidates.find((row) => row.section_id === holder)?.item).toEqual({
			value: `${base}.jpg`,
			lang: 'lg-nolan',
		});
	});

	test('the wire matcher answers the exact basename holders (accents + parentheses)', async () => {
		expect(await wireMatch(`${base}.png`)).toEqual([holder, holderInDir].sort((a, b) => a - b));
	});

	test('a leading underscore narrows too', async () => {
		expect(await wireMatch(`_${RUN}_lead.jpg`)).toEqual([leading]);
	});

	test('more than CLIENT_MAX_LIMIT candidates is REFUSED, never cut', async () => {
		const shared = `${RUN}_cap`;
		for (let k = 0; k <= CLIENT_MAX_LIMIT; k++) await mint([{ value: `${shared}.jpg` }]);
		const matcher = await action('get_media_section_match');
		let code = '';
		try {
			await matcher.handler(
				ctx({
					full_name: `${shared}.jpg`,
					target_filename: { section_tipo: SECTION, tipo: FILENAME },
				}),
			);
		} catch (error) {
			code = (error as { code?: string }).code ?? '';
		}
		expect(code).toBe('resource.conflict');
	}, SLOW);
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
			const report = await enumerate(`${id}-a.jpg`);
			expect(report.errors).toHaveLength(1);
			expect(report.errors[0]).toContain('would raise the record counter');
			expect(await readMatrixRecord(TABLE, SECTION, id)).toBeNull();
		}
		expect(await currentCounterFloor(TABLE, SECTION)).toBe(before);
	});

	test('control: an id inside the headroom still reaches the ingest', async () => {
		const id = (await currentCounterFloor(TABLE, SECTION)) + 1;
		created.push(id);
		const report = await enumerate(`${id}-a.jpg`);
		expect(report.errors).toHaveLength(1);
		expect(report.errors[0]).toContain('Staged upload not found');
		expect(await readMatrixRecord(TABLE, SECTION, id)).not.toBeNull();
	});
});

/**
 * A TOOL-DECLARED RICH-TEXT STORE IS SANITIZED AT THE SAVE DOOR (owner ruling
 * 2026-11-27, rulings sheet row SUBTITLES; WC-2026-11-27-subtitles-store-sanitized).
 *
 * THE DEFECT. tool_subtitles keeps its subtitle model in the component_json
 * its `ddo_map` names by role `subtitles_component`. The client renders every
 * non-'tc' block of it (`case 'text': default:`) through the transcription's
 * `html` render class — markup passed through unescaped, then handed to
 * CKEditor as initial data. A component_json's render class is 'text', so the
 * write engine stored the value VERBATIM: any client posting `set_data` to the
 * save door (or a Time Machine replay of such a row) planted stored XSS.
 *
 * WHAT IS ASSERTED — outcomes:
 *   S1 hostile blocks are stored with no handler/script/js: scheme, each block
 *      BYTE-EQUAL to what the save door stores into a text_area for the same
 *      raw string (cross-door parity, media src relativized included);
 *   S2 a block of another type, of no type, and a 'tc' block carrying markup
 *      are sanitized too (the client's `default:` html branch — fail closed);
 *   S3 an array-valued block and a non-array lang slot (`{length, '0':…}`, which
 *      the client iterates) are sanitized at every depth;
 *   S4 benign rich text + timecodes are stored byte-identical; a re-save of the
 *      stored value is unchanged (non-vacuity, idempotence);
 *   S5 a component_json NOT named by the role stores hostile markup VERBATIM
 *      (the arm is keyed on the declared role, never on the model);
 *   S6 the pure collector reads only the tool_subtitles / subtitles_component
 *      pair, from either bag shape; S6b a dd996 override naming a store is
 *      honoured by the real save door, and stops being so when it is removed
 *      (the tool-config generation stamp);
 *   S7 a hostile TM row replayed through the component restore door stores the
 *      sanitized form, and the restore's own TM row holds the gated value;
 *   S8 a tool_config added to a node mid-run takes effect on the next save
 *      (the index is rebuilt by the ontology cache invalidation).
 *
 * Situation: scratch TLD `zzsub` (section, a text_area declaring the tool, the
 * store, an unnamed control json), built and torn down on the marked suite DB.
 * Records are minted at runtime through the counter and swept with their TM
 * and activity rows.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readDdOntologyRow, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithCounter,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { recordTimeMachine } from '../../src/core/db/time_machine.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { toolTimeMachineApplyValue } from '../../tools/tool_time_machine/server/tool_time_machine.ts';
import { installScratchToolConfig } from '../helpers/tool_config_fixture.ts';

const SECTION = 'zzsub1';
/** component_text_area (html render class) — declares the tool; the cross-door reference. */
const TEXT_AREA = 'zzsub2';
/** component_json named by role subtitles_component — the store. */
const STORE = 'zzsub3';
/** component_json named by nothing — the control. */
const CONTROL = 'zzsub4';
const NOLAN = 'lg-nolan';
const ENG = 'lg-eng';
const ADMIN: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

const SITUATION = situation({
	name: 'zzsub subtitles store sanitize',
	tld: 'zzsub',
	nodes: [
		{ tipo: SECTION, model: 'section', parent: 'dd14' },
		{
			tipo: TEXT_AREA,
			model: 'component_text_area',
			parent: SECTION,
			is_translatable: true,
			properties: {
				tool_config: {
					tool_subtitles: {
						ddo_map: [
							{
								role: 'subtitles_component',
								tipo: STORE,
								section_tipo: 'self',
								section_id: 'self',
							},
						],
					},
				},
			},
		},
		{ tipo: STORE, model: 'component_json', parent: SECTION },
		{ tipo: CONTROL, model: 'component_json', parent: SECTION },
	],
});

const HOSTILE = '<p onmouseover=alert(1)>x<img src=x onerror=alert(1)><script>a()</script></p>';
const HOSTILE_LINK = '<p><a href="javascript:alert(2)">y</a></p>';
const BENIGN = '<p><strong>a</strong> <em>b</em></p>';

let table = 'matrix';
const minted: number[] = [];

beforeAll(async () => {
	await assertTestDatabase('subtitles_store_sanitize_native');
	await ensureSituation(SITUATION);
	table = (await getMatrixTableFromTipo(SECTION)) ?? 'matrix';
});

afterAll(async () => {
	await assertTestDatabase('subtitles_store_sanitize_native');
	for (const id of minted) {
		await deleteMatrixRecord(table, SECTION, id);
		await sql`DELETE FROM matrix_time_machine WHERE section_tipo = ${SECTION} AND section_id = ${id}`;
		await sql`
			DELETE FROM matrix_activity WHERE section_tipo = 'dd542'
			  AND misc->'dd551'->0->'value'->>'section_tipo' = ${SECTION}
			  AND misc->'dd551'->0->'value'->>'section_id' = ${String(id)}
		`;
	}
	await dropSituation(SITUATION);
});

async function mint(): Promise<number> {
	const id = await insertMatrixRecordWithCounter(table, SECTION, {});
	minted.push(id);
	return id;
}

/** Save `value` (one JSON document) into `tipo` of a fresh record through the real door. */
async function saveJson(tipo: string, value: unknown, id?: number): Promise<number> {
	const recordId = id ?? (await mint());
	const outcome = await saveComponentData({
		componentTipo: tipo,
		sectionTipo: SECTION,
		sectionId: recordId,
		lang: NOLAN,
		changedData: [{ action: 'set_data', id: null, value: [{ value, lang: NOLAN }] }],
		userId: -1,
	});
	expect(outcome.ok).toBe(true);
	return recordId;
}

async function storedJson(id: number, tipo: string): Promise<unknown> {
	const record = await readMatrixRecord(table, SECTION, id);
	const items = ((record?.columns.misc ?? {}) as Record<string, unknown>)[tipo];
	expect(Array.isArray(items)).toBe(true);
	return (items as { value: unknown }[])[0]?.value;
}

/** What the save door stores into the text_area for `raw`. */
async function textAreaStored(raw: string): Promise<string> {
	const id = await mint();
	const outcome = await saveComponentData({
		componentTipo: TEXT_AREA,
		sectionTipo: SECTION,
		sectionId: id,
		lang: ENG,
		changedData: [{ action: 'set_data', id: null, value: [{ value: raw, lang: ENG }] }],
		userId: -1,
	});
	expect(outcome.ok).toBe(true);
	const record = await readMatrixRecord(table, SECTION, id);
	const items = ((record?.columns.string ?? {}) as Record<string, unknown>)[TEXT_AREA] as {
		value: string;
		lang: string;
	}[];
	const value = items.find((item) => item.lang === ENG)?.value;
	expect(typeof value).toBe('string');
	return value as string;
}

/** Every string leaf of a structure. */
function leaves(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	if (value === null || typeof value !== 'object') return [];
	return Object.values(value as Record<string, unknown>).flatMap(leaves);
}

function expectClean(value: unknown): void {
	const strings = leaves(value);
	expect(strings.length).toBeGreaterThan(0);
	for (const leaf of strings) {
		expect(leaf).not.toMatch(/\son\w+\s*=/i);
		expect(leaf).not.toMatch(/<script/i);
		expect(leaf).not.toMatch(/javascript:/i);
	}
}

/**
 * S9's child: the suite preload pins DEDALO_MEDIA_WEB_BASE to '' and config
 * freezes at first import, so a split-origin webBase exists only in a fresh
 * process (precedent: text_area_media_src_split_origin.test.ts). It saves an
 * editor-shaped `<img src="<webBase>/…">` block into the store (the parent's
 * live zzsub situation) and prints the stored src; its record is swept.
 */
const MEDIA_CHILD = `
// the master ontology's retired-property notices (an author's report about shipped
// data, ontology/retired_property_notice.ts) are no output of the transform under test
(await import('./src/core/ontology/retired_property_notice.ts')).divertRetiredPropertyNotices(() => {});
const { config } = await import('./src/config/config.ts');
const { insertMatrixRecordWithCounter, deleteMatrixRecord } = await import('./src/core/db/matrix_write.ts');
const { readMatrixRecord } = await import('./src/core/db/matrix.ts');
const { getMatrixTableFromTipo } = await import('./src/core/ontology/resolver.ts');
const { saveComponentData } = await import('./src/core/section/record/save_component.ts');
const { sql } = await import('./src/core/db/postgres.ts');
const table = (await getMatrixTableFromTipo('${SECTION}')) || 'matrix';
const id = await insertMatrixRecordWithCounter(table, '${SECTION}', {});
try {
  const sent = '<p><img src="' + config.media.webBase + '/image/web/pic.jpg"></p>';
  const outcome = await saveComponentData({ componentTipo: '${STORE}', sectionTipo: '${SECTION}', sectionId: id,
    lang: 'lg-nolan', userId: -1,
    changedData: [{ action: 'set_data', id: null, value: [{ value: { 'lg-eng': [{ type: 'text', value: sent }] }, lang: 'lg-nolan' }] }] });
  if (outcome.ok !== true) throw new Error('save refused: ' + JSON.stringify(outcome));
  const record = await readMatrixRecord(table, '${SECTION}', id);
  const stored = record.columns.misc['${STORE}'][0].value['lg-eng'][0].value;
  console.log(JSON.stringify({ webBase: config.media.webBase, mediaDir: config.mediaDir, stored }));
} finally {
  await deleteMatrixRecord(table, '${SECTION}', id);
  await sql\`DELETE FROM matrix_time_machine WHERE section_tipo = '${SECTION}' AND section_id = \${id}\`;
  await sql\`DELETE FROM matrix_activity WHERE section_tipo = 'dd542'
    AND misc->'dd551'->0->'value'->>'section_tipo' = '${SECTION}'
    AND misc->'dd551'->0->'value'->>'section_id' = \${String(id)}\`;
}
process.exit(0);
`;

describe('tool_subtitles store — sanitized at the save door', () => {
	test('S1 hostile blocks stored sanitized, byte-equal to the text_area save', async () => {
		const id = await saveJson(STORE, {
			[ENG]: [
				{ type: 'tc', value: '00:00:01.000' },
				{ type: 'text', value: HOSTILE },
				{ type: 'text', value: HOSTILE_LINK },
			],
		});
		const stored = (await storedJson(id, STORE)) as Record<
			string,
			{ type: string; value: string }[]
		>;
		const blocks = stored[ENG] ?? [];
		expect(blocks.length).toBe(3);
		expect(blocks[0]).toEqual({ type: 'tc', value: '00:00:01.000' });
		expectClean(stored);
		expect(blocks[1]?.value).toBe(await textAreaStored(HOSTILE));
		expect(blocks[2]?.value).toBe(await textAreaStored(HOSTILE_LINK));
		// the sanitizer kept the benign part of the markup
		expect(blocks[1]?.value).toContain('x');
	});

	test('S2 other type, no type, and a markup-carrying tc block are sanitized', async () => {
		const id = await saveJson(STORE, {
			[ENG]: [
				{ type: 'other', value: HOSTILE },
				{ value: HOSTILE },
				{ type: 'tc', value: HOSTILE_LINK },
			],
		});
		const stored = await storedJson(id, STORE);
		expectClean(stored);
	});

	test('S3 array-valued blocks and a non-array lang slot are sanitized at depth', async () => {
		const id = await saveJson(STORE, {
			[ENG]: [{ type: 'text', value: [HOSTILE, [HOSTILE_LINK]] }],
			'lg-spa': { length: 1, '0': { type: 'text', value: HOSTILE } },
		});
		const stored = (await storedJson(id, STORE)) as Record<string, unknown>;
		expectClean(stored);
		expect(leaves(stored).length).toBe(5); // structure kept: 3 hostile + 2 type strings
		expect((stored['lg-spa'] as { length: number }).length).toBe(1);
	});

	test('S4 benign content + timecodes stored byte-identical; re-save unchanged', async () => {
		const benign = {
			[ENG]: [
				{ type: 'tc', value: '00:00:01.000' },
				{ type: 'text', value: BENIGN },
				{ type: 'tc', value: '00:00:02.500' },
			],
		};
		const id = await saveJson(STORE, benign);
		const stored = await storedJson(id, STORE);
		expect(stored).toEqual(benign);
		const hostileId = await saveJson(STORE, { [ENG]: [{ type: 'text', value: HOSTILE }] });
		const once = await storedJson(hostileId, STORE);
		await saveJson(STORE, once, hostileId);
		expect(await storedJson(hostileId, STORE)).toEqual(once);
	});

	test('S5 an unnamed component_json stores hostile markup verbatim (role-keyed arm)', async () => {
		const raw = { [ENG]: [{ type: 'text', value: HOSTILE }] };
		const id = await saveJson(CONTROL, raw);
		expect(await storedJson(id, CONTROL)).toEqual(raw);
	});

	test('S6 the role index reads the ontology bag AND the override source', async () => {
		const { collectRichTextRoleTipos } = await import('../../src/core/tools/rich_text_roles.ts');
		const found = collectRichTextRoleTipos([
			{
				toolName: 'tool_subtitles',
				ddoMap: [{ role: 'subtitles_component', tipo: STORE, section_tipo: 'self' }],
			},
			{ toolName: 'tool_subtitles', ddoMap: [{ role: 'subtitles_component', tipo: CONTROL }] },
			{ toolName: 'tool_other', ddoMap: [{ role: 'subtitles_component', tipo: 'zzsubx1' }] },
			{
				toolName: 'tool_subtitles',
				ddoMap: [{ role: 'transcription_component', tipo: 'zzsubx2' }],
			},
			{ toolName: 'tool_subtitles', ddoMap: [{ role: 'subtitles_component', tipo: 'self' }] },
		]);
		expect([...found].sort()).toEqual([STORE, CONTROL].sort());
		const { isToolRichTextStore } = await import('../../src/core/tools/rich_text_roles.ts');
		expect(await isToolRichTextStore(STORE)).toBe(true);
		expect(await isToolRichTextStore(CONTROL)).toBe(false);
	});

	test('S6b a dd996 override naming a store is honoured by the save door, and only while it stands', async () => {
		const raw = { [ENG]: [{ type: 'text', value: HOSTILE }] };
		const teardown = await installScratchToolConfig('tool_subtitles', {
			properties: {
				tool_config: [
					{
						tipo: TEXT_AREA,
						section_tipo: SECTION,
						ddo_map: [{ role: 'subtitles_component', tipo: CONTROL, section_tipo: SECTION }],
					},
				],
			},
		});
		try {
			expectClean(await storedJson(await saveJson(CONTROL, raw), CONTROL));
		} finally {
			await teardown();
		}
		// the override gone (resetConfigCache bumps the tool-config generation): verbatim again
		expect(await storedJson(await saveJson(CONTROL, raw), CONTROL)).toEqual(raw);
	});

	test('S7 a hostile TM row replayed by the component restore is stored sanitized', async () => {
		const id = await saveJson(STORE, { [ENG]: [{ type: 'text', value: BENIGN }] });
		const rawImage = [{ value: { [ENG]: [{ type: 'text', value: HOSTILE }] }, lang: NOLAN }];
		await recordTimeMachine(
			{
				sectionTipo: SECTION,
				sectionId: id,
				componentTipo: STORE,
				lang: NOLAN,
				userId: -1,
				data: rawImage,
			},
			'2017-01-18 10:00:01',
		);
		const rows = (await sql`
			SELECT id FROM matrix_time_machine
			 WHERE section_tipo = ${SECTION} AND section_id = ${id} AND tipo = ${STORE}
			 ORDER BY id DESC LIMIT 1
		`) as { id: number }[];
		const matrixId = Number(rows[0]?.id ?? 0);
		expect(matrixId).toBeGreaterThan(0);
		await toolTimeMachineApplyValue({
			principal: ADMIN,
			userId: ADMIN.userId,
			options: {
				section_tipo: SECTION,
				section_id: id,
				tipo: STORE,
				lang: NOLAN,
				matrix_id: matrixId,
			},
			background: false,
		} as never);
		const stored = (await storedJson(id, STORE)) as Record<string, { value: string }[]>;
		expectClean(stored);
		expect(stored[ENG]?.[0]?.value).toBe(await textAreaStored(HOSTILE));
		const latest = (await sql`
			SELECT id, data FROM matrix_time_machine
			 WHERE section_tipo = ${SECTION} AND section_id = ${id} AND tipo = ${STORE}
			 ORDER BY id DESC LIMIT 1
		`) as { id: number; data: unknown }[];
		expect(Number(latest[0]?.id ?? 0)).toBeGreaterThan(matrixId);
		expectClean(latest[0]?.data);
	});

	test('S9 a media src on a split-origin webBase is persisted relative (the shared transform)', () => {
		const run = Bun.spawnSync(['bun', '-e', MEDIA_CHILD], {
			cwd: `${import.meta.dir}/../..`,
			env: {
				...process.env,
				DEDALO_MEDIA_WEB_BASE: 'http://media.example.test:8080/dedalo/media/',
			},
		});
		const stdout = run.stdout.toString();
		expect(`exit ${run.exitCode}\n${run.stderr.toString()}`).toBe('exit 0\n');
		const result = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as {
			webBase: string;
			mediaDir: string;
			stored: string;
		};
		expect(result.webBase).toBe('http://media.example.test:8080/dedalo/media');
		expect(result.stored).toBe(`<p><img src="/dedalo/${result.mediaDir}/image/web/pic.jpg"></p>`);
	});

	test('S8 a tool_config declared mid-run takes effect on the next save', async () => {
		const row = await readDdOntologyRow(CONTROL);
		expect(row).not.toBeNull();
		const raw = { [ENG]: [{ type: 'text', value: HOSTILE }] };
		try {
			await upsertDdOntologyNode({
				...(row as NonNullable<typeof row>),
				properties: {
					tool_config: {
						tool_subtitles: { ddo_map: [{ role: 'subtitles_component', tipo: CONTROL }] },
					},
				},
			});
			const id = await saveJson(CONTROL, raw);
			expectClean(await storedJson(id, CONTROL));
		} finally {
			await upsertDdOntologyNode(row as NonNullable<typeof row>);
		}
		const after = await saveJson(CONTROL, raw);
		expect(await storedJson(after, CONTROL)).toEqual(raw);
	});
});

/**
 * SAVE SECTION MEMBERSHIP — TS-native door gate (RCD-50 sibling,
 * WC-2026-11-28-save-section-membership).
 *
 * RCD-50 made the import doors refuse a tipo that is not a component of the
 * target section ("a foreign key is data of nothing"). The general write doors
 * still wrote one: the level system cannot catch it (a global admin holds
 * level 3 on every tipo), so a crafted dd_core_api.save, or a
 * tool_propagate_component_data run, landed an invisible foreign key in every
 * record it reached. The engine save chokepoint (saveComponentData) now asks
 * stored_members.ts; propagate also refuses its declared target up front,
 * before the dd800 mint.
 *
 * Driven through the REAL doors as the superuser:
 *  A. dd_core_api.save of a foreign component on a test3 record → refused,
 *     nothing stored;
 *  B. saveComponentData direct (the MCP / tool door) → refused; a member
 *     ALIAS door onto that same foreign node still writes (its data tipo);
 *  C. propagate with a foreign declared component → refused before the dd800
 *     mint, nothing stored, no run record;
 *  D. propagate whose SQO rows reach ANOTHER section than the declared one
 *     (test65 rows, declared test3/test52) → the foreign rows refused per row,
 *     nothing stored on them;
 *  E. controls: a member, a box-parked member, a member's FIXED dataframe slot
 *     (dd560 of the test140 component_iri), the section-info dd199 — all
 *     stored-key answers of the predicate; a member save and a member
 *     propagate still write;
 *  F. a virtual section stores its real section's keys, its excluded ones
 *     included; a composed form (test2's own request_config) stores what it
 *     names; a nested section's component is no key of its parent;
 *  F save. OUTCOME of F's ruling (owner, 2026-12-06): a save of an EXCLUDED
 *     element (test52 under the excluded grouper test45) on a record of the
 *     virtual is ACCEPTED and STORED — a later tightening (exclude_elements
 *     subtracted at the save door) is red here;
 *  G. a dataframe slot its main anchors on another section (ddo section_tipo)
 *     is a key of that section.
 *
 * Scratch: test3/test2 records at runtime, a zz section with one component
 * (FOREIGN), a zz virtual of test3, a zz section nesting another. Swept after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { isSectionStoredTipo } from '../../src/core/section/record/stored_members.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import { mustGet } from '../helpers/assert.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

registerSessionCleanup();

const SECTION = 'test3';
const OTHER_SECTION = 'test65'; // a real section that does not carry test52
const TABLE = 'matrix_test';
const TEXT = 'test52'; // component_input_text of test3 (a member)
const BOXED = 'test162'; // box-parked under test34 (a stored key)
const IRI = 'test140'; // component_iri of test3 (declares the fixed dd560 slot)
const IRI_LABEL_SLOT = 'dd560';
const CREATED_DATE = 'dd199'; // section-info audit component
const EXCLUDED_GROUPER = 'test45';
const LANG = 'lg-spa';
const TLD = 'zzsvm';
/** A scratch section of its own and its one component: FOREIGN to test3. */
const FOREIGN_SECTION = `${TLD}1`;
const FOREIGN = `${TLD}2`;
/** A scratch VIRTUAL of test3 whose exclude_elements names test45 (TEXT's grouper). */
const VIRTUAL = `${TLD}10`;
/** A scratch real section nesting a section with its own component. */
const OUTER = `${TLD}20`;
const OUTER_TEXT = `${TLD}21`;
const NESTED = `${TLD}22`;
const NESTED_TEXT = `${TLD}23`;
/** A portal of OUTER whose dataframe slot its config ANCHORS on FOREIGN_SECTION records. */
const ANCHOR_MAIN = `${TLD}24`;
const ANCHORED_SLOT = `${TLD}25`;
/** A NON-dataframe child of ANCHOR_MAIN its ddo also names on FOREIGN_SECTION. */
const ANCHOR_NAMED_TEXT = `${TLD}26`;
/** A component_alias box-parked in test3 whose TARGET is FOREIGN (another section's node). */
const ALIAS = `${TLD}30`;

const created: { section: string; id: number }[] = [];
const bulkProcessIds: number[] = [];
let superuser: Principal;

async function newRecord(section = SECTION): Promise<number> {
	const id = await createSectionRecord(section, -1);
	created.push({ section, id });
	return id;
}

/** The whole stored row as text — a foreign key anywhere in it is a write. */
async function rowText(section: string, sectionId: number): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT row_to_json(t)::text AS j FROM ${TABLE} t WHERE section_tipo = $1 AND section_id = $2`,
		[section, sectionId],
	)) as { j: string }[];
	return rows[0]?.j ?? '';
}

async function storedText(section: string, sectionId: number, tipo: string): Promise<unknown> {
	const rows = (await sql.unsafe(
		`SELECT string->$3 AS v FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[section, sectionId, tipo],
	)) as { v: unknown }[];
	return rows[0]?.v ?? null;
}

/** dd_core_api.save of one set_data through the real dispatcher, as the superuser. */
async function coreSave(
	tipo: string,
	sectionId: number,
): Promise<{ status: number; code: string | null }> {
	const token = createSession(-1, 'save_section_membership', true);
	const session = getSession(token);
	const source = {
		typo: 'source',
		type: 'component',
		model: 'component_input_text',
		tipo,
		section_tipo: SECTION,
		section_id: String(sectionId),
		mode: 'edit',
		lang: LANG,
		action: null,
	};
	const dispatched = await dispatchRqo(
		{
			action: 'save',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			source,
			data: {
				section_id: String(sectionId),
				section_tipo: SECTION,
				tipo,
				lang: LANG,
				changed_data: [{ action: 'set_data', id: null, value: [{ lang: LANG, value: 'X' }] }],
			},
		} as never,
		{
			requestId: 'save_section_membership_gate',
			clientIp: '127.0.0.1',
			session,
			csrfCandidate: session?.csrfToken ?? null,
			principal: superuser,
		} as never,
	);
	const body = dispatched.body as { error?: { code?: string } };
	return { status: dispatched.status, code: body.error?.code ?? null };
}

/** One propagate run (replace) over `rows`, declared on (SECTION, `tipo`). */
async function propagate(
	tipo: string,
	rows: { section: string; id: number }[],
	value: string,
): Promise<Record<string, unknown>> {
	const loaded = await getLoadedTool('tool_propagate_component_data');
	const run = mustGet(loaded?.module.apiActions.propagate_component_data, 'propagate').handler;
	const res = await run({
		principal: superuser,
		userId: -1,
		background: false,
		options: {
			section_tipo: SECTION,
			component_tipo: tipo,
			action: 'replace',
			lang: LANG,
			total: rows.length,
			propagate_data_value: [{ lang: LANG, value }],
			sqo: {
				section_tipo: [...new Set(rows.map((row) => row.section))],
				filter_by_locators: rows.map((row) => ({
					section_tipo: row.section,
					section_id: String(row.id),
				})),
			},
		},
	} as ToolActionContext);
	const data = res.data as Record<string, unknown>;
	if (typeof data.bulk_process_id === 'number') bulkProcessIds.push(data.bulk_process_id);
	return data;
}

/** dd800 run records labelled `label`. */
async function bulkRunsLabelled(label: string): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_notes
		 WHERE section_tipo = 'dd800' AND string::text LIKE $1`,
		[`%${label}%`],
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

async function node(tipo: string, parent: string, model: string, extra = {}): Promise<void> {
	await upsertDdOntologyNode({
		tipo,
		parent,
		model,
		tld: TLD,
		term: { 'lg-spa': `scratch save membership ${model}` },
		is_model: false,
		is_translatable: false,
		is_main: false,
		...extra,
	});
}

beforeAll(async () => {
	await assertTestDatabase('save_section_membership_native');
	superuser = await resolvePrincipal(-1);
	await deleteTldNodes(TLD);
	await node(FOREIGN_SECTION, `${TLD}999999`, 'section');
	await node(FOREIGN, FOREIGN_SECTION, 'component_input_text');
	await node(VIRTUAL, `${TLD}999999`, 'section', { relations: [{ tipo: SECTION }] });
	await node(`${TLD}11`, VIRTUAL, 'exclude_elements', { relations: [{ tipo: EXCLUDED_GROUPER }] });
	await node(OUTER, `${TLD}999999`, 'section');
	await node(OUTER_TEXT, OUTER, 'component_input_text');
	await node(NESTED, OUTER, 'section');
	await node(NESTED_TEXT, NESTED, 'component_input_text');
	await node(ANCHOR_MAIN, OUTER, 'component_portal', {
		properties: {
			source: {
				request_config: [
					{
						sqo: { section_tipo: [{ value: [SECTION], source: 'section' }] },
						show: {
							ddo_map: [ANCHORED_SLOT, ANCHOR_NAMED_TEXT].map((tipo) => ({
								tipo,
								parent: 'self',
								section_tipo: FOREIGN_SECTION,
							})),
						},
					},
				],
			},
		},
	});
	await node(ANCHORED_SLOT, ANCHOR_MAIN, 'component_dataframe');
	await node(ANCHOR_NAMED_TEXT, ANCHOR_MAIN, 'component_input_text');
	await node(ALIAS, 'test34', 'component_alias', { properties: { alias_of: FOREIGN } });
	await clearOntologyDerivedCaches();
}, 30000);

afterAll(async () => {
	await deleteTldNodes(TLD);
	await clearOntologyDerivedCaches();
	for (const { section, id } of created) await cleanScratchRecord(section, id, TABLE);
	for (const id of bulkProcessIds) {
		await sql.unsafe(`DELETE FROM matrix_notes WHERE section_tipo = 'dd800' AND section_id = $1`, [
			id,
		]);
		await sql.unsafe(
			`DELETE FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id = $1`,
			[id],
		);
	}
	for (const { section, id } of created) {
		const residue = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
			[section, id],
		)) as { n: number }[];
		expect(residue[0]?.n).toBe(0);
	}
});

describe('the save door refuses a component its section does not store', () => {
	test('A. dd_core_api.save of a foreign component: refused, nothing stored', async () => {
		const id = await newRecord();
		const before = await rowText(SECTION, id);
		const answer = await coreSave(FOREIGN, id);
		expect(answer.code).toBe('request.invalid_data');
		expect(answer.status).toBe(400);
		const after = await rowText(SECTION, id);
		expect(after).not.toContain(FOREIGN);
		expect(after).toBe(before);
	});

	test('A control. dd_core_api.save of a member still writes', async () => {
		const id = await newRecord();
		expect(await coreSave(TEXT, id)).toEqual({ status: 200, code: null });
		expect(JSON.stringify(await storedText(SECTION, id, TEXT))).toContain('"X"');
	});

	test('B. saveComponentData direct (MCP / tool door): refused with the sentence', async () => {
		const id = await newRecord();
		const refusal = await refusalOf(
			saveComponentData({
				componentTipo: FOREIGN,
				sectionTipo: SECTION,
				sectionId: id,
				lang: LANG,
				changedData: [{ action: 'set_data', id: null, value: [{ lang: LANG, value: 'B' }] }],
				userId: -1,
				principal: superuser,
			}),
		);
		expect(refusal.code).toBe('request.invalid_data');
		expect(refusal.message).toContain(`'${FOREIGN}' is not a component of section '${SECTION}'`);
		expect(await rowText(SECTION, id)).not.toContain(FOREIGN);
	});

	test('B alias. a save through a member ALIAS lands its foreign target key', async () => {
		const id = await newRecord();
		const outcome = await saveComponentData({
			componentTipo: ALIAS,
			sectionTipo: SECTION,
			sectionId: id,
			lang: LANG,
			changedData: [{ action: 'set_data', id: null, value: [{ lang: LANG, value: 'AL' }] }],
			userId: -1,
			principal: superuser,
		});
		expect(outcome.ok).toBe(true);
		expect(JSON.stringify(await storedText(SECTION, id, FOREIGN))).toContain('"AL"');
		expect(await isSectionStoredTipo(SECTION, ALIAS)).toBe(true);
		// the direct door onto the same target stays refused (B)
		expect(await isSectionStoredTipo(SECTION, FOREIGN)).toBe(false);
	});

	test('C. propagate a foreign declared component: refused before the dd800 mint', async () => {
		const ids = [await newRecord(), await newRecord()];
		const label = `Propagate replace to ${FOREIGN}`;
		const runsBefore = await bulkRunsLabelled(label);
		const loaded = await getLoadedTool('tool_propagate_component_data');
		const run = mustGet(loaded?.module.apiActions.propagate_component_data, 'propagate').handler;
		const refusal = await refusalOf(
			run({
				principal: superuser,
				userId: -1,
				background: false,
				options: {
					section_tipo: SECTION,
					component_tipo: FOREIGN,
					action: 'replace',
					lang: LANG,
					total: ids.length,
					propagate_data_value: [{ lang: LANG, value: 'C' }],
					sqo: {
						section_tipo: [SECTION],
						filter_by_locators: ids.map((id) => ({
							section_tipo: SECTION,
							section_id: String(id),
						})),
					},
				},
			} as ToolActionContext),
		);
		expect(refusal.code).toBe('request.invalid_data');
		expect(refusal.message).toContain(`'${FOREIGN}' is not a component of section '${SECTION}'`);
		for (const id of ids) expect(await rowText(SECTION, id)).not.toContain(FOREIGN);
		expect(await bulkRunsLabelled(label)).toBe(runsBefore);
	});

	test('D. propagate rows of ANOTHER section: those rows refused, members written', async () => {
		const member = await newRecord();
		const foreignRow = await newRecord(OTHER_SECTION);
		expect(await isSectionStoredTipo(OTHER_SECTION, TEXT)).toBe(false);
		const result = await propagate(
			TEXT,
			[
				{ section: SECTION, id: member },
				{ section: OTHER_SECTION, id: foreignRow },
			],
			'D',
		);
		const errors = result.errors as string[];
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain(`section_id ${foreignRow}:`);
		expect(errors[0]).toContain(`'${TEXT}' is not a component of section '${OTHER_SECTION}'`);
		expect(await storedText(OTHER_SECTION, foreignRow, TEXT)).toBeNull();
		expect(JSON.stringify(await storedText(SECTION, member, TEXT))).toContain('"D"');
	});
});

describe('the stored-key predicate (stored_members.ts)', () => {
	test('G. a slot its main ANCHORS on another section is a key of THAT section only', async () => {
		expect(await isSectionStoredTipo(FOREIGN_SECTION, ANCHORED_SLOT)).toBe(true);
		expect(await isSectionStoredTipo(OUTER, ANCHORED_SLOT)).toBe(true); // its main's own walk
		expect(await isSectionStoredTipo(SECTION, ANCHORED_SLOT)).toBe(false);
		// a non-dataframe named by an anchoring ddo is not let in by it
		expect(await isSectionStoredTipo(FOREIGN_SECTION, ANCHOR_NAMED_TEXT)).toBe(false);
		expect(await isSectionStoredTipo(FOREIGN_SECTION, ANCHOR_MAIN)).toBe(false);
	});

	test('E. members, box-parked, a member main fixed slot, section info', async () => {
		for (const tipo of [TEXT, BOXED, IRI, IRI_LABEL_SLOT, CREATED_DATE]) {
			expect({ tipo, stored: await isSectionStoredTipo(SECTION, tipo) }).toEqual({
				tipo,
				stored: true,
			});
		}
		expect(await isSectionStoredTipo(SECTION, FOREIGN)).toBe(false);
		// a grouper / the section itself is no stored key
		expect(await isSectionStoredTipo(SECTION, EXCLUDED_GROUPER)).toBe(false);
		expect(await isSectionStoredTipo(SECTION, SECTION)).toBe(false);
		// the fixed slot is a key only where a member main declares it
		expect(await isSectionStoredTipo(FOREIGN_SECTION, IRI_LABEL_SLOT)).toBe(false);
		expect(await isSectionStoredTipo(FOREIGN_SECTION, FOREIGN)).toBe(true);
	});

	test('F. a virtual stores its real keys (excluded included); a nested section is not entered', async () => {
		expect(await isSectionStoredTipo(VIRTUAL, TEXT)).toBe(true);
		expect(await isSectionStoredTipo(VIRTUAL, BOXED)).toBe(true);
		expect(await isSectionStoredTipo(VIRTUAL, FOREIGN)).toBe(false);
		// a COMPOSED form: test2's own request_config shows test52 (a test3 node) on its record
		expect(await isSectionStoredTipo('test2', TEXT)).toBe(true);
		expect(await isSectionStoredTipo(OUTER, OUTER_TEXT)).toBe(true);
		expect(await isSectionStoredTipo(OUTER, NESTED_TEXT)).toBe(false);
		expect(await isSectionStoredTipo(OUTER, NESTED)).toBe(false);
		expect(await isSectionStoredTipo(NESTED, NESTED_TEXT)).toBe(true);
	});

	test('F save. an EXCLUDED element of a virtual is saved and stored (owner ruling 2026-12-06)', async () => {
		const id = await newRecord(VIRTUAL);
		const outcome = await saveComponentData({
			componentTipo: TEXT,
			sectionTipo: VIRTUAL,
			sectionId: id,
			lang: LANG,
			changedData: [{ action: 'set_data', id: null, value: [{ lang: LANG, value: 'EXCL' }] }],
			userId: -1,
			principal: superuser,
		});
		expect(outcome.ok, outcome.message).toBe(true);
		expect(JSON.stringify(await storedText(VIRTUAL, id, TEXT))).toContain('"EXCL"');
	});
});

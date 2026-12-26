/**
 * GATE (suite DB) — a dd1244 layout preset is JUDGED AT USE (owner 2026-12-13:
 * "Yes, judge at use"). Every name its payload carries is judged against the
 * user APPLYING it, like a client-sent request config; who wrote it decides
 * nothing (src/core/relations/request_config/preset_judge.ts).
 *
 * The identities are the shared ACL fixture's (test/helpers/acl_identity_fixture.ts):
 * the reader profile grants test3 = 1, test3.test92 = 1 and nothing on test91
 * (ACL_DENIED_COMPONENT) or on any other section. The control is root (-1).
 *
 *   1. COLUMNS: a ddo is narrowed to the sections where the reader may read it (RDA-211,
 *      owner decision 2026-12-23) and dropped when none is left, with its descendants
 *      (listed before or after it); the readable column stays; root and an
 *      internal build (no principal) keep every ddo.
 *   2. SECTIONS: sqo.section_tipo names the reader may not read are dropped
 *      (plain names and `{source:'section'}` values); a non-naming source entry
 *      stays; names given and none left → the preset does not apply (null).
 *   3. FILTER NAMES: a component a filter names that the reader may not read →
 *      the preset does not apply (never a widened filter); the readable control
 *      applies.
 *   Also: a ddo's source array is judged at the sections it resolves to (RDA-211);
 *      a tipo under two parents is judged per entry, not per tipo (RDA-212).
 *   4. END TO END: a PUBLIC, ACTIVE dd1244 record naming the denied column,
 *      resolved by resolvePresetRequestConfig in the reader's request scope,
 *      comes back without it; root's scope gets the payload as stored.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
} from '../../src/core/ontology/resolver.ts';
import { buildRequestConfigForElement } from '../../src/core/relations/request_config/build.ts';
import { judgePresetAtUse } from '../../src/core/relations/request_config/preset_judge.ts';
import {
	clearRequestConfigPresetsCache,
	REQUEST_CONFIG_PRESETS_SECTION_TIPO,
	resolvePresetRequestConfig,
} from '../../src/core/relations/request_config/presets.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	ACL_DENIED_COMPONENT,
	ACL_GRANTED_COMPONENT,
	ACL_GRANTED_SECTION,
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const SECTION = ACL_GRANTED_SECTION; // test3: reader 1
const GRANTED = ACL_GRANTED_COMPONENT; // test92: reader 1
const DENIED = ACL_DENIED_COMPONENT; // test91: reader 0
const FOREIGN_SECTION = 'test2'; // no reader grant
/** A component no grant names: a `q` the owner section does not hold. */
const ACL_GRANTED_SECTION_ONLY_HOP = 'test1002';
/** A mode no real preset uses: the record this file plants matches nothing else. */
const MODE = 'zz_preset_judge';

const READER: Principal = {
	userId: ACL_NON_ADMIN_USER_ID,
	isGlobalAdmin: false,
	isDeveloper: false,
};
/** The control: root reads everything (a global admin's grants are still its profile's). */
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

const column = (tipo: string, extra: Record<string, unknown> = {}) => ({
	tipo,
	section_tipo: SECTION,
	parent: SECTION,
	...extra,
});
const tiposOf = (data: unknown[] | null): string[] =>
	((data?.[0] as { show?: { ddo_map?: { tipo: string }[] } } | undefined)?.show?.ddo_map ?? []).map(
		(ddo) => ddo.tipo,
	);
/** Where the first column of the show map is read. */
const sectionsOf = (data: unknown[] | null): unknown =>
	(data?.[0] as { show?: { ddo_map?: { section_tipo?: unknown }[] } } | undefined)?.show
		?.ddo_map?.[0]?.section_tipo;
const sqoOf = (data: unknown[] | null): Record<string, unknown> | undefined =>
	(data?.[0] as { sqo?: Record<string, unknown> } | undefined)?.sqo;

let presetId: number | null = null;

describe.skipIf(!DB_READY)('a dd1244 preset is judged at use (owner 2026-12-13)', () => {
	beforeAll(installAclIdentityFixture);
	afterAll(async () => {
		if (presetId !== null)
			await deleteSectionRecord(REQUEST_CONFIG_PRESETS_SECTION_TIPO, presetId, -1);
		clearRequestConfigPresetsCache();
		await removeAclIdentityFixture();
	});

	test('columns: an unreadable ddo is dropped with its descendants; root and internal keep all', async () => {
		const map = (ddoMap: unknown[]) => [{ show: { ddo_map: ddoMap } }];
		// the readable column, alone
		expect(tiposOf(await judgePresetAtUse(map([column(GRANTED)]), SECTION, READER))).toEqual([
			GRANTED,
		]);
		// the SAME readable column as a descendant of a refused one — listed BEFORE
		// its parent — is dropped for its parent alone, its own child with it
		const nested = map([
			column(GRANTED, { parent: DENIED }),
			column(DENIED),
			column('test1002', { parent: GRANTED }),
		]);
		expect(tiposOf(nested)).toHaveLength(3); // floor: the map the `[]` verdict empties
		expect(tiposOf(await judgePresetAtUse(nested, SECTION, READER))).toEqual([]);
		expect(tiposOf(await judgePresetAtUse(nested, SECTION, ROOT))).toEqual([
			GRANTED,
			DENIED,
			'test1002',
		]);
		expect(await judgePresetAtUse(nested, SECTION, undefined)).toEqual(nested);
		// a GRANDCHILD the reader could read (the section node itself, level 1), listed
		// before the child that links it to the refused column: the walk reaches it
		const deep = map([
			column(SECTION, { parent: GRANTED }),
			column(GRANTED, { parent: DENIED }),
			column(DENIED),
		]);
		expect(tiposOf(deep)).toHaveLength(3);
		expect(tiposOf(await judgePresetAtUse(deep, SECTION, READER))).toEqual([]);
		expect(tiposOf(await judgePresetAtUse(deep, SECTION, ROOT))).toEqual([
			SECTION,
			GRANTED,
			DENIED,
		]);
	});

	test('sections: unreadable names dropped, a non-naming source kept, none left = not applied', async () => {
		const narrowed = await judgePresetAtUse(
			[
				{
					sqo: {
						section_tipo: [
							SECTION,
							FOREIGN_SECTION,
							{ source: 'section', value: [SECTION, FOREIGN_SECTION] },
							{ source: 'self' },
						],
					},
				},
			],
			SECTION,
			READER,
		);
		expect(sqoOf(narrowed)?.section_tipo).toEqual([
			SECTION,
			{ source: 'section', value: [SECTION] },
			{ source: 'self' },
		]);
		expect(
			await judgePresetAtUse([{ sqo: { section_tipo: [FOREIGN_SECTION] } }], SECTION, READER),
		).toBeNull();
		expect(
			await judgePresetAtUse(
				[{ sqo: { section_tipo: [{ source: 'section', value: [FOREIGN_SECTION] }] } }],
				SECTION,
				READER,
			),
		).toBeNull();
		// control: root keeps every name
		expect(
			sqoOf(await judgePresetAtUse([{ sqo: { section_tipo: [FOREIGN_SECTION] } }], SECTION, ROOT))
				?.section_tipo,
		).toEqual([FOREIGN_SECTION]);
	});

	test('filter names: an unreadable filter component = not applied; the readable control applies', async () => {
		const filtered = (componentTipo: string) => [
			{
				sqo: {
					section_tipo: [SECTION],
					fixed_filter: [
						{
							$and: [{ q: 'x', path: [{ section_tipo: SECTION, component_tipo: componentTipo }] }],
						},
					],
				},
			},
		];
		expect(await judgePresetAtUse(filtered(DENIED), SECTION, READER)).toBeNull();
		expect(await judgePresetAtUse(filtered(GRANTED), SECTION, READER)).toEqual(filtered(GRANTED));
		expect(await judgePresetAtUse(filtered(DENIED), SECTION, ROOT)).toEqual(filtered(DENIED));
		// filter_by_list names a component too (no section_tipo: the owner's)
		expect(
			await judgePresetAtUse(
				[{ sqo: { filter_by_list: [{ component_tipo: DENIED, value: [] }] } }],
				SECTION,
				READER,
			),
		).toBeNull();
		// an order path names a component
		const ordered = (componentTipo: string) => [
			{
				sqo: {
					order: [
						{ direction: 'ASC', path: [{ section_tipo: SECTION, component_tipo: componentTipo }] },
					],
				},
			},
		];
		expect(await judgePresetAtUse(ordered(DENIED), SECTION, READER)).toBeNull();
		expect(await judgePresetAtUse(ordered(GRANTED), SECTION, READER)).toEqual(ordered(GRANTED));
	});

	// Review fold: a component_data fixed_filter names its component by `q` and
	// its ddo_map `tipo` (filters.ts), a hierarchy_terms one names term SECTIONS —
	// keys the `{component_tipo}` walk does not read.
	test('fixed_filter sources: component_data q / ddo_map and hierarchy_terms sections are judged', async () => {
		const componentData = (value: Record<string, unknown>) => [
			{ sqo: { fixed_filter: [{ source: 'component_data', value: [value] }] } },
		];
		expect(await judgePresetAtUse(componentData({ q: DENIED }), SECTION, READER)).toBeNull();
		expect(await judgePresetAtUse(componentData({ q: GRANTED }), SECTION, READER)).toEqual(
			componentData({ q: GRANTED }),
		);
		const walked = componentData({
			q: GRANTED,
			ddo_map: [
				{ tipo: DENIED, parent: 'self', section_tipo: SECTION },
				{ tipo: GRANTED, parent: DENIED, section_tipo: SECTION },
			],
		});
		expect(await judgePresetAtUse(walked, SECTION, READER)).toBeNull();
		expect(await judgePresetAtUse(walked, SECTION, ROOT)).toEqual(walked);
		// a step that addresses the ROW names no component: its section is judged (RDA-677)
		const byRow = (sectionTipo: string) =>
			componentData({
				q: 'section_id',
				ddo_map: [
					{ tipo: GRANTED, parent: 'self', section_tipo: SECTION },
					{ tipo: 'section_id', parent: GRANTED, section_tipo: sectionTipo },
				],
			});
		expect(await judgePresetAtUse(byRow(SECTION), SECTION, READER)).toEqual(byRow(SECTION));
		expect(await judgePresetAtUse(byRow(FOREIGN_SECTION), SECTION, READER)).toBeNull();
		// with a map, `q` is a component of the map's last section, not of the owner's
		const hopped = componentData({
			q: ACL_GRANTED_SECTION_ONLY_HOP,
			ddo_map: [{ tipo: GRANTED, parent: 'self', section_tipo: SECTION }],
		});
		expect(await judgePresetAtUse(hopped, SECTION, READER)).toEqual(hopped);
		const terms = (sectionTipo: string) => [
			{
				sqo: {
					fixed_filter: [
						{ source: 'hierarchy_terms', value: [{ section_tipo: sectionTipo, section_id: 1 }] },
					],
				},
			},
		];
		expect(await judgePresetAtUse(terms(FOREIGN_SECTION), SECTION, READER)).toBeNull();
		expect(await judgePresetAtUse(terms(SECTION), SECTION, READER)).toEqual(terms(SECTION));
		expect(await judgePresetAtUse(terms(FOREIGN_SECTION), SECTION, ROOT)).toEqual(
			terms(FOREIGN_SECTION),
		);
	});

	test('the hide slot is judged like show; a multi-section ddo is narrowed to its readable sections', async () => {
		const hidden = [{ hide: { ddo_map: [column(DENIED), column(GRANTED, { parent: DENIED })] } }];
		const hideTipos = (data: unknown[] | null) =>
			(
				(data?.[0] as { hide?: { ddo_map?: { tipo: string }[] } } | undefined)?.hide?.ddo_map ?? []
			).map((ddo) => ddo.tipo);
		expect(hideTipos(hidden)).toHaveLength(2);
		expect(hideTipos(await judgePresetAtUse(hidden, SECTION, READER))).toEqual([]);
		expect(hideTipos(await judgePresetAtUse(hidden, SECTION, ROOT))).toEqual([DENIED, GRANTED]);
		// a ddo naming several sections keeps those where the component is readable
		const both = [FOREIGN_SECTION, SECTION];
		const multi = (tipo: string) => [
			{
				show: {
					ddo_map: [column(tipo, { section_tipo: both }), column(SECTION, { parent: tipo })],
				},
			},
		];
		const narrowed = await judgePresetAtUse(multi(GRANTED), SECTION, READER);
		expect(tiposOf(narrowed)).toEqual([GRANTED, SECTION]);
		expect(sectionsOf(narrowed)).toEqual([SECTION]);
		expect(await judgePresetAtUse(multi(GRANTED), SECTION, ROOT)).toEqual(multi(GRANTED));
		// readable at none of them: dropped, its descendant with it
		expect(tiposOf(await judgePresetAtUse(multi(DENIED), SECTION, READER))).toEqual([]);
	});

	test('a ddo’s source array is judged at the sections it resolves to (RDA-211)', async () => {
		const judge = (sectionTipo: unknown, principal: Principal, sqoTipo = SECTION) =>
			judgePresetAtUse(
				[
					{
						sqo: { section_tipo: [sqoTipo] },
						show: { ddo_map: [column(GRANTED, { section_tipo: sectionTipo })] },
					},
				],
				SECTION,
				principal,
			);
		const judged = async (sectionTipo: unknown, principal: Principal, sqoTipo = SECTION) =>
			tiposOf(await judge(sectionTipo, principal, sqoTipo));
		for (const own of [[{ source: 'self' }], [{ source: 'section', value: [SECTION] }], 'self']) {
			expect(await judged(own, ROOT)).toEqual([GRANTED]);
			expect(await judged(own, READER)).toEqual([GRANTED]);
		}
		const hierarchies = [{ source: 'hierarchy_types', value: [2] }];
		expect(await judged(hierarchies, ROOT)).toEqual([GRANTED]);
		// a section the reader may not read, and 'self' over a target they may not read
		const foreign = [{ source: 'section', value: [SECTION, FOREIGN_SECTION] }];
		expect(await judged(foreign, ROOT)).toEqual([GRANTED]);
		expect(await judged(foreign, READER)).toEqual([GRANTED]);
		// …as plain names: the source left in place would resolve to the refused one again
		expect(sectionsOf(await judge(foreign, READER))).toEqual([SECTION]);
		expect(sectionsOf(await judge(foreign, ROOT))).toEqual(foreign);
		const withSelf = [{ source: 'self' }, { source: 'section', value: [FOREIGN_SECTION] }];
		expect(sectionsOf(await judge(withSelf, READER))).toEqual([SECTION]);
		expect(await judged([{ source: 'section', value: [FOREIGN_SECTION] }], READER)).toEqual([]);
		expect(await judged([{ source: 'self' }], ROOT, FOREIGN_SECTION)).toEqual([GRANTED]);
	});

	test('a column under two parents stays under the readable one, in either order (RDA-212)', async () => {
		const readableBranch = [
			column(SECTION, { parent: 'self' }),
			column(GRANTED, { parent: SECTION }),
		];
		const refusedBranch = [column(DENIED, { parent: 'self' }), column(GRANTED, { parent: DENIED })];
		const pairs = (data: unknown[] | null) =>
			(
				(data?.[0] as { show: { ddo_map: { tipo: string; parent: string }[] } }).show.ddo_map ?? []
			).map((ddo) => `${ddo.parent}>${ddo.tipo}`);
		for (const ddoMap of [
			[...readableBranch, ...refusedBranch],
			[...refusedBranch, ...readableBranch],
		]) {
			const item = [{ show: { ddo_map: ddoMap } }];
			expect(pairs(await judgePresetAtUse(item, SECTION, READER))).toEqual([
				`self>${SECTION}`,
				`${SECTION}>${GRANTED}`,
			]);
			expect(pairs(await judgePresetAtUse(item, SECTION, ROOT))).toHaveLength(4);
		}
	});

	test('end to end: a public active dd1244 record is judged against the reader applying it', async () => {
		const table = await getMatrixTableFromTipo(REQUEST_CONFIG_PRESETS_SECTION_TIPO);
		expect(table).not.toBeNull();
		presetId = await createSectionRecord(REQUEST_CONFIG_PRESETS_SECTION_TIPO, -1);
		const several = [{ source: 'section', value: [FOREIGN_SECTION, SECTION] }];
		const payload = [
			{ show: { ddo_map: [column(GRANTED, { section_tipo: several }), column(DENIED)] } },
		];
		const values: Record<string, unknown[]> = {
			dd1242: [{ id: 1, lang: 'lg-nolan', value: SECTION }],
			dd642: [{ id: 1, lang: 'lg-nolan', value: SECTION }],
			dd1246: [{ id: 1, lang: 'lg-nolan', value: MODE }],
			dd640: [{ type: 'dd151', section_tipo: 'dd64', section_id: 1, from_component_tipo: 'dd640' }],
			dd1566: [
				{ type: 'dd151', section_tipo: 'dd64', section_id: 1, from_component_tipo: 'dd1566' },
			],
			dd625: [{ id: 1, lang: 'lg-nolan', value: payload }],
		};
		for (const [tipo, items] of Object.entries(values)) {
			const model = await getModelByTipo(tipo);
			const columnName = model === null ? null : getColumnNameByModel(model);
			expect(columnName, `${tipo} column`).not.toBeNull();
			await sql.unsafe(
				`UPDATE "${table}" SET "${columnName}" = jsonb_set(COALESCE("${columnName}", '{}'::jsonb), $3::text[], $4::text::jsonb)
				 WHERE section_tipo = $1 AND section_id = $2`,
				[REQUEST_CONFIG_PRESETS_SECTION_TIPO, presetId, `{${tipo}}`, encodeForJsonb(items)],
			);
		}
		clearRequestConfigPresetsCache();
		const resolveAs = (principal: Principal) =>
			runWithRequestContext(
				{ principal, session: null, requestId: 'preset_judge', clientIp: '127.0.0.1' },
				() => resolvePresetRequestConfig(SECTION, SECTION, MODE),
			);
		// non-vacuous: the planted record IS the active public preset
		expect(tiposOf(await resolveAs(ROOT))).toEqual([GRANTED, DENIED]);
		expect(tiposOf(await resolveAs(READER))).toEqual([GRANTED]);
		// and what the engine builds from it, and then reads, is the narrowed list
		const builtAs = (principal: Principal) =>
			runWithRequestContext(
				{ principal, session: null, requestId: 'preset_judge', clientIp: '127.0.0.1' },
				() =>
					buildRequestConfigForElement(null, {
						ownerTipo: SECTION,
						ownerSectionTipo: SECTION,
						mode: MODE,
						ownerIsSection: true,
					}),
			);
		expect(sectionsOf(await builtAs(ROOT))).toEqual([FOREIGN_SECTION, SECTION]);
		expect(sectionsOf(await builtAs(READER))).toEqual([SECTION]);
	});
});

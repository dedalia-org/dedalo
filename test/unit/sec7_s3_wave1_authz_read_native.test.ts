/**
 * Wave S3-1 regression gate — SEC7-081..SEC7-095 (B02_authz_read).
 *
 * Covers the 15 reconciled S3 AuthZ read-scoping findings:
 * - SEC7-081: searchPickAdmission uses sourceComponentLevel + section read grant
 * - SEC7-082: get_ontology_update_info gates 'localhost' pseudo-code on local/global-admin;
 *   behaviour: utils_update_manifest_native *what each door accepts*
 * - SEC7-083: dashboard activity scoping;
 *   behaviour: scope_records_native *a row about a record out of the reader’s scope*
 * - SEC7-084: expandFixedFilter + readStoredComponentData ACL/scope/secretValue redaction;
 *   the redaction: secret_value_never_raw_native *a stored slice inside a resolved answer*
 * - SEC7-085: resolveLocatorLabels: a label the link's own config names is served to
 *   whoever reads the link (the edit portal's floor); one it does not name still asks
 *   the section and component grants; the record rule is the reader's dd478 list
 *   (owner ruling 2026-12-30, WC-2026-12-30-link-targets-not-project-scoped — a target
 *   of another project is shown, not marked)
 * - SEC7-086: preset_judge normalizes scalar sources + judges aliases/field_value/hierarchy_terms/dynamic
 * - SEC7-087: preset_judge componentPairs/ddoMapPairs check ALL sections in multi-section arrays
 * - SEC7-088: buildDdInfoChain enforces section/component grants, record scope, and secretValue redaction;
 *   the redaction: secret_value_never_raw_native, as SEC7-084's
 * - SEC7-089: configChildrenArePerTarget covers relation_children; relation_list judges a
 *   forward target by the reader's dd478 list (same ruling), an inverse pointer as before
 * - SEC7-090: indexation_grid redacts secretValue models before extracting atoms;
 *   behaviour: secret_value_never_raw_native, as SEC7-084's
 * - SEC7-091: external_source IRI reads check ddoIsAuthorized
 * - SEC7-092: reversed — the tree badge counts every pointer (WC-2026-11-11 D2/D6, owner rule);
 *   behaviour: tool_export_value_relation_native *the tree badge*
 * - SEC7-093: ts_object getComponentDataLang/resolveModelValue/relatedInverseReferences scope & redact;
 *   behaviour: *a tree node named by a portal* below, ts_object_related_inverse_icon_native
 * - SEC7-094: ts_object childKinds scopes childAddresses before probing descriptor flags;
 *   behaviour: ts_node_children_affordance_bound_native
 * - SEC7-095: non-fixed component_dataframe direct get_data binds main-component grant;
 *   behaviour: frame_sibling_scope_native *a frame is served to its main's reader*
 *
 * WHAT A DOOR SERVES A SCOPED READER (RDA-132): the second describe reads through the
 * doors on a built situation (zzazr), each leg beside an unscoped control. SEC7-084's
 * outcome gate is fixed_filter_expansion_native, SEC7-094's
 * ts_node_children_affordance_bound_native, SEC7-093's ts_object_related_inverse_icon_native.
 * Mutants, each red: checkLocatorLabelAccess answering 'allow' → 085 (its dd478 twin);
 * canCrossInteractiveTarget returning true → 089 (its dd478 twin); inDdInfoScope returning true, every
 * record a thesaurus one or none, the start gate gone, the label closing a cut chain, the walk memo dropped, the emission's memo not handed down →
 * 088; externalSourceTipo without its media fallback, or without its refusal → 091.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as budget from '../../src/core/api/request_budget.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getLabels } from '../../src/core/labels/catalog.ts';
import { getNode } from '../../src/core/ontology/resolver.ts';
import { configChildrenArePerTarget } from '../../src/core/relations/config_children.ts';
import { resolveLocatorLabels } from '../../src/core/relations/datalist.ts';
import { judgePresetAtUse } from '../../src/core/relations/request_config/preset_judge.ts';
import { buildDdInfoChain, __test as ddInfoTest } from '../../src/core/resolve/dd_info.ts';
import { resolveCellValue } from '../../src/core/resolve/relation_list.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import { findSectionChildByModel } from '../../src/core/section/list_definitions/node_find.ts';
import { readSection } from '../../src/core/section/read.ts';
import {
	ddoIsAuthorized,
	getPermissions,
	getSectionPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import {
	principalCanAccessRecord,
	rowScopeFor,
	scopeRecords,
	storedTargetInScope,
} from '../../src/core/security/record_scope.ts';
import { searchPickAdmission } from '../../src/core/security/search_element_grant.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { getNodeData } from '../../src/core/ts_object/ts_api.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import {
	asPrincipal,
	clearSecurityCaches,
	type Grant,
	profileIdentities,
} from '../helpers/profile_identities.ts';

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7 S3 Wave 1 — B02_authz_read source & behavioral invariants', () => {
	test('SEC7-081: searchPickAdmission requires section read grant + sourceComponentLevel', () => {
		const src = read('src/core/security/search_element_grant.ts');
		const fn = src.slice(src.indexOf('export async function searchPickAdmission'));
		expect(fn).toContain('sourceComponentLevel(principal, source, door)');
	});

	test.if(DB_READY)(
		'SEC7-081: searchPickAdmission denies unprivileged caller with no section grant',
		async () => {
			const unpriv: Principal = {
				userId: 999_999_942,
				isGlobalAdmin: false,
				isDeveloper: false,
			};
			expect(await getPermissions(unpriv, 'test3', 'test3')).toBe(0);
			expect(
				await searchPickAdmission(
					unpriv,
					{ section_tipo: 'test3', tipo: 'test3', section_id: 1 },
					'sec7_081_probe',
				),
			).toEqual({ admitted: false });
		},
	);

	test.if(DB_READY)(
		'SEC7-082: resolvePrincipal returns live admin flags (superuser true, unknown user false)',
		async () => {
			const superuser = await resolvePrincipal(-1);
			expect(superuser.isGlobalAdmin).toBe(true);
			const unknown = await resolvePrincipal(999_999_942);
			expect(unknown.isGlobalAdmin).toBe(false);
			expect(unknown.isDeveloper).toBe(false);
		},
	);

	test('SEC7-084 / SEC7-087: fixed_filter withholds what the reader may not read', () => {
		const walk = read('src/core/relations/component_data_walk.ts');
		const filters = read('src/core/relations/request_config/filters.ts');
		// The ACL is the EMITTING consumer's (a calculation totals every record, owner
		// C7). Outcome gate: fixed_filter_expansion_native 'a withheld value'.
		expect(filters).toContain('principalMayReadComponent(reader, address, ddo.tipo)');
		expect(filters).toContain("audience === 'server' ? undefined : currentPrincipal()");
		expect(walk).not.toContain('currentPrincipal');
	});

	test.if(DB_READY)(
		'SEC7-083..085 / SEC7-088..094: read-side authz helpers deny unprivileged caller and non-positive ids',
		async () => {
			const unpriv: Principal = {
				userId: 999_999_942,
				isGlobalAdmin: false,
				isDeveloper: false,
			};
			const admin: Principal = {
				userId: -1,
				isGlobalAdmin: true,
				isDeveloper: true,
			};
			expect(await getSectionPermissions(unpriv, 'test3')).toBe(0);
			expect(await ddoIsAuthorized(unpriv, 'test3', 'test3')).toBe(false);
			expect(await ddoIsAuthorized(unpriv, '', 'test3')).toBe(false);
			expect(await principalCanAccessRecord('test3', 0, admin)).toBe(false);
			expect(await principalCanAccessRecord('test3', -1, admin)).toBe(false);
			expect(await principalCanAccessRecord('test3', 1, unpriv)).toBe(false);
			const adminScoped = await scopeRecords(admin, [{ section_tipo: 'test3', section_id: 1 }]);
			expect(adminScoped.length).toBeGreaterThanOrEqual(1);
			const unprivScoped = await scopeRecords(unpriv, [{ section_tipo: 'test3', section_id: 1 }]);
			expect(unprivScoped.length).toBe(0);
			const adminRowScope = await rowScopeFor(admin)({
				sql: "SELECT 'test3'::text AS section_tipo, 1::int AS section_id",
				params: [],
			});
			const adminRows = await sql.unsafe(
				adminRowScope.sql,
				adminRowScope.params as (string | number | null)[],
			);
			expect(adminRows.length).toBeGreaterThanOrEqual(1);
			const scoped = await rowScopeFor(unpriv)({
				sql: "SELECT 'test3'::text AS section_tipo, 1::int AS section_id",
				params: [],
			});
			const rows = await sql.unsafe(scoped.sql, scoped.params as (string | number | null)[]);
			expect(rows.length).toBe(0);
		},
	);

	test('SEC7-086 / SEC7-087: preset_judge inspects all sections in arrays and scalar/alias sources', async () => {
		const src = read('src/core/relations/request_config/preset_judge.ts');
		expect(src).toContain('for (const sectionTipo of namedSections(node.section_tipo, owner))');
		expect(src).toContain('namedSections(ddo.section_tipo, owner).map');
		expect(src).toContain("if (entry.source === 'field_value')");
		expect(src).toContain("if (entry.source === 'hierarchy_terms')");
		expect(src).toContain('asValueList(entry.value)');

		// Behavioral check: unprivileged principal cannot apply preset naming an unreadable section via scalar or second array element
		const unpriv = {
			userId: 999999,
			isGlobalAdmin: false,
			projectIds: [],
		} as unknown as Principal;
		const scalarPreset = [
			{
				sqo: {
					section_tipo: [{ source: 'section_tipo', value: 'dd128' }],
				},
			},
		];
		expect(await judgePresetAtUse(scalarPreset, 'test3', unpriv)).toBeNull();

		const multiSectionPreset = [
			{
				sqo: {
					filter: [
						{
							path: [{ section_tipo: ['self', 'dd128'], component_tipo: 'dd133' }],
						},
					],
				},
			},
		];
		expect(await judgePresetAtUse(multiSectionPreset, 'test3', unpriv)).toBeNull();
	});

	test('SEC7-089: configChildrenArePerTarget includes relation_children; its cells are judged below', async () => {
		const cfg = read('src/core/relations/config_children.ts');
		expect(cfg).toContain("resolver === 'relation_index' || resolver === 'relation_children'");
		// Sanity call on unknown tipo returns false
		expect(await configChildrenArePerTarget('__nonexistent_tipo_999__')).toBe(false);
	});
});

const TLD = 'zzazr';
const S = `${TLD}1`;
const SF = `${TLD}2`;
const SP = `${TLD}3`; // portal → T, shows TN
const SI = `${TLD}4`; // portal → D, shows the image DI
const SH = `${TLD}5`; // autocomplete_hi → H, with parents
const T = `${TLD}6`;
const TF = `${TLD}7`;
const TN = `${TLD}8`;
const D = `${TLD}9`; // the media section: `reader` holds nothing on it
const DI = `${TLD}10`; // image whose URL comes from DU
const DU = `${TLD}11`; // the IRI
const H = `${TLD}12`; // a thesaurus-shaped section
const HF = `${TLD}13`;
const HN = `${TLD}14`;
const HP = `${TLD}15`;
const HC = `${TLD}16`;
const HM = `${TLD}17`;
const SL = `${TLD}18`; // the tree row of S: its term is the portal SP
const SG = `${TLD}21`; // autocomplete_hi → G, with parents
const G = `${TLD}22`; // a thesaurus in matrix_hierarchy: nobody holds a grant on it
const GN = `${TLD}23`;
const GP = `${TLD}24`;
const GM = `${TLD}25`;
const SB = `${TLD}26`; // the 'M' badge of that row: a portal → T with its own one-hop map
const SW = `${TLD}19`; // a password, shown as a text element of that row
const SIM = `${TLD}27`; // a select → T with NO config of its own: its label is implicit
const LANG = 'lg-nolan';
const IN = 975_611;
const OUT = 975_612;
const REGISTRY_ID = 975_620;
const REGISTRY_G_ID = 975_621;
/** The matrix_table node naming matrix_hierarchy. */
const THESAURUS_TABLE = 'dd425';
const IMAGE_URL = 'https://media.test/zzazr.jpg';
const ADMIN: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

const SECTION_NODE = { model: 'section', parent: 'test1', relations: [{ tipo: 'test24' }] };
const link = (tipo: string, section: string, id: number, type = 'dd151', at = 1) => ({
	id: at,
	type,
	section_tipo: section,
	section_id: id,
	from_component_tipo: tipo,
});
const text = (value: string) => [{ id: 1, lang: LANG, value }];
const relationTo = (section: string, shown: Record<string, unknown>) => ({
	source: {
		request_config: [
			{
				sqo: { section_tipo: [{ value: [section], source: 'section' }] },
				show: { ddo_map: [{ parent: 'self', section_tipo: section, ...shown }] },
			},
		],
	},
});
/** H/<id>, a term `n<id>` of `project` filed under `parent`. */
const termRow = (id: number, project: number, parent?: number) => ({
	section_tipo: H,
	section_id: id,
	columns: {
		string: { [HN]: text(`n${id}`) },
		relation: {
			[HF]: [link(HF, 'dd153', project)],
			...(parent === undefined ? {} : { [HP]: [link(HP, H, parent, 'dd47')] }),
		},
	},
});

/** G/<id>, a term `g<id>` filed under the one before it. */
const thesaurusRow = (id: number) => ({
	section_tipo: G,
	section_id: id,
	columns: {
		string: { [GN]: text(`g${id}`) },
		relation: id === 1 ? {} : { [GP]: [link(GP, G, id - 1, 'dd47')] },
	},
});

const SITUATION = situation({
	name: 'what a door serves a scoped reader',
	tld: TLD,
	nodes: [
		{ tipo: S, ...SECTION_NODE },
		{ tipo: SF, parent: S, model: 'component_filter' },
		{ tipo: SP, parent: S, model: 'component_portal', properties: relationTo(T, { tipo: TN }) },
		{
			tipo: SB,
			parent: S,
			model: 'component_portal',
			properties: { source: { request_config: [{ show: { ddo_map: [{ tipo: TN }] } }] } },
		},
		{ tipo: SIM, parent: S, model: 'component_select', relations: [{ tipo: T }, { tipo: TN }] },
		{ tipo: SI, parent: S, model: 'component_portal', properties: relationTo(D, { tipo: DI }) },
		{
			tipo: SH,
			parent: S,
			model: 'component_autocomplete_hi',
			properties: relationTo(H, { tipo: HN, value_with_parents: true }),
		},
		{
			tipo: SG,
			parent: S,
			model: 'component_autocomplete_hi',
			properties: relationTo(G, { tipo: GN, value_with_parents: true }),
		},
		{ tipo: G, model: 'section', parent: 'test1', relations: [{ tipo: THESAURUS_TABLE }] },
		{ tipo: GN, parent: G, model: 'component_input_text' },
		{
			tipo: GP,
			parent: G,
			model: 'component_relation_parent',
			properties: relationTo(G, { tipo: GN }),
		},
		{
			tipo: GM,
			parent: G,
			model: 'section_map',
			properties: { thesaurus: { term: GN, parent: GP } },
		},
		{
			tipo: SL,
			parent: S,
			model: 'section_list_thesaurus',
			properties: {
				show: {
					ddo_map: [
						{ tipo: SP, type: 'term' },
						{ tipo: SW, type: 'text' },
						{ tipo: SB, type: 'icon', icon: 'M' },
					],
				},
			},
		},
		{ tipo: SW, parent: S, model: 'component_password' },
		{ tipo: T, ...SECTION_NODE },
		{ tipo: TF, parent: T, model: 'component_filter' },
		{ tipo: TN, parent: T, model: 'component_input_text' },
		{
			tipo: `${TLD}20`,
			parent: T,
			model: 'section_map',
			properties: { main: { term: TN } },
		},
		{ tipo: D, ...SECTION_NODE },
		{ tipo: DI, parent: D, model: 'component_image', properties: { external_source: DU } },
		{ tipo: DU, parent: D, model: 'component_iri' },
		{ tipo: H, ...SECTION_NODE },
		{ tipo: HF, parent: H, model: 'component_filter' },
		{ tipo: HN, parent: H, model: 'component_input_text' },
		{
			tipo: HP,
			parent: H,
			model: 'component_relation_parent',
			relations: [{ tipo: HC }],
			properties: relationTo(H, { tipo: HN }),
		},
		{
			tipo: HC,
			parent: H,
			model: 'component_relation_children',
			relations: [{ tipo: HP }],
			properties: relationTo(H, { tipo: HN }),
		},
		{
			tipo: HM,
			parent: H,
			model: 'section_map',
			properties: { thesaurus: { term: HN, parent: HP, children: HC } },
		},
	],
	records: [
		...[1, 2, 3].map((id) => ({
			section_tipo: S,
			section_id: id,
			columns: {
				string: { [SW]: text('zz stored hash') },
				relation: {
					[SF]: [link(SF, 'dd153', IN)],
					// 3: the target is outside IN alone; 9 does not exist
					[SP]:
						id === 3
							? [link(SP, T, 2), link(SP, T, 9, 'dd151', 2)]
							: [link(SP, T, 1), link(SP, T, 2, 'dd151', 2)],
					[SI]: [link(SI, D, 1)],
					[SH]: [link(SH, H, 7)],
					[SG]: [link(SG, G, 4)],
				},
			},
		})),
		// 10, 11: a padded id on a LOCAL section names no record (RDA-582); 12: its canonical text does
		...['02', '01', '1'].map((padded, index) => ({
			section_tipo: S,
			section_id: 10 + index,
			columns: {
				relation: {
					[SF]: [link(SF, 'dd153', IN)],
					[SP]: [{ ...link(SP, T, 1), section_id: padded }],
					[SB]: [{ ...link(SB, T, 1), section_id: padded }],
				},
			},
		})),
		...[IN, OUT].map((project, index) => ({
			section_tipo: T,
			section_id: index + 1,
			columns: {
				string: { [TN]: text(index === 0 ? 'mine' : 'theirs') },
				relation: { [TF]: [link(TF, 'dd153', project)] },
			},
		})),
		{
			section_tipo: D,
			section_id: 1,
			columns: {
				media: { [DI]: [{ id: 1, lang: LANG, files_info: [] }] },
				iri: { [DU]: [{ id: 1, iri: IMAGE_URL, dataframe: [{ id_key: 1 }] }] },
			},
		},
		// 1 (theirs) ← 2 ← 3 ← 4, and 2 ← 5 (theirs); a whole readable branch 6 ← 7
		termRow(1, OUT),
		termRow(2, IN, 1),
		termRow(3, IN, 2),
		termRow(4, IN, 3),
		termRow(5, OUT, 2),
		termRow(6, IN),
		termRow(7, IN, 6),
		...[1, 2, 3, 4].map(thesaurusRow),
	],
});

const READ_ALL: Grant[] = [
	...[S, SF, SP, SB, SI, SH].map((tipo): Grant => [S, tipo, 1]),
	...[T, TN].map((tipo): Grant => [T, tipo, 1]),
	...[H, HN, HP, HC].map((tipo): Grant => [H, tipo, 1]),
];
const REGISTRY: Grant[] = ['hierarchy1', 'hierarchy5', 'hierarchy53'].map(
	(tipo): Grant => ['hierarchy1', tipo, 1],
);
const IDENTITIES = profileIdentities('zzazr', {
	reader: { userId: 975_601, project: IN, grants: READ_ALL },
	/** The registry too, and the image column of D without its IRI. */
	registry: {
		userId: 975_602,
		project: IN,
		grants: [...READ_ALL, ...REGISTRY, [D, D, 1], [D, DI, 1]],
	},
	/** Writes the thesaurus reference, holds nothing on the thesaurus. */
	picker: {
		userId: 975_603,
		project: IN,
		grants: [
			[S, S, 2],
			[S, SH, 2],
			[S, SG, 2],
		],
	},
});

describe.if(DB_READY)('what a door serves a scoped reader (RDA-132)', () => {
	let RESTRICTED = '';
	let who: Record<'reader' | 'registry' | 'picker' | 'admin', Principal>;

	beforeAll(async () => {
		await ensureSituation(SITUATION);
		RESTRICTED = (await getLabels('lg-eng')).restricted as string;
		expect(RESTRICTED.length).toBeGreaterThan(0);
		who = { ...(await IDENTITIES.install()), admin: ADMIN };
		const filter =
			(await findSectionChildByModel('hierarchy1', 'component_filter'))?.tipo ?? 'none';
		for (const [id, name, section] of [
			[REGISTRY_ID, 'registry name', H],
			[REGISTRY_G_ID, 'registry of G', G],
		] as const) {
			await sql.unsafe(
				`INSERT INTO matrix_hierarchy_main (section_tipo, section_id, string, relation)
			 VALUES ('hierarchy1', $1, $2::text::jsonb, $3::text::jsonb)`,
				[
					id,
					JSON.stringify({ hierarchy5: text(name), hierarchy53: text(section) }),
					JSON.stringify({ [filter]: [link(filter, 'dd153', IN)] }),
				],
			);
		}
	}, 60_000);

	afterAll(async () => {
		await sql.unsafe(
			"DELETE FROM matrix_hierarchy_main WHERE section_tipo = 'hierarchy1' AND section_id IN ($1, $2)",
			[REGISTRY_ID, REGISTRY_G_ID],
		);
		await IDENTITIES.sweep();
		expect(await dropSituation(SITUATION)).toBe(0);
	}, 60_000);

	const as = <R>(principal: Principal, work: () => Promise<R>): Promise<R> =>
		asPrincipal(principal, () =>
			runWithRequestLangs({ applicationLang: 'lg-eng', dataLang: 'lg-eng' }, work),
		);

	/** Run `work` while `principal`'s own dd478 list names exactly `ids` of `section`. */
	const withRecordList = async (
		principal: Principal,
		section: string,
		ids: number[],
		work: () => Promise<void>,
	): Promise<void> => {
		const write = async (list: Record<string, unknown>) => {
			await sql.unsafe(
				`UPDATE matrix_users SET misc = (COALESCE(misc, '{}'::jsonb) - 'dd478') || $2::text::jsonb
				  WHERE section_tipo = 'dd128' AND section_id = $1`,
				[principal.userId, JSON.stringify(list)],
			);
			clearSecurityCaches();
		};
		await write({ dd478: [{ id: 1, tipo: section, value: ids }] });
		try {
			await work();
		} finally {
			await write({});
		}
	};
	/** The same user as a global admin: their dd478 list binds them all the same (RCY-163). */
	const asAdmin = (principal: Principal): Principal => ({ ...principal, isGlobalAdmin: true });

	test('SEC7-085: a label of a record of another project is shown; one the dd478 list withholds is the restricted marker', async () => {
		const properties = (await getNode(SP))?.properties;
		const labels = (principal: Principal) =>
			as(principal, () =>
				resolveLocatorLabels(SP, properties, S, LANG, [link(SP, T, 1), link(SP, T, 2)]),
			);
		expect(await labels(who.admin)).toEqual(['mine', 'theirs']);
		// T/2 is of a project the reader does not hold: a link they read shows it
		expect(await labels(who.reader)).toEqual(['mine', 'theirs']);
		await withRecordList(who.reader, T, [1], async () => {
			for (const listed of [who.reader, asAdmin(who.reader)]) {
				const seen = await labels(listed);
				expect(seen).toHaveLength(2);
				expect(seen).toContain('mine');
				expect(seen).toContain(RESTRICTED);
				expect(seen).not.toContain('theirs');
			}
		});
	});

	test('SEC7-085: a label the link’s config NAMES asks no grant on the target; an implicit one does', async () => {
		const picks = (tipo: string) => [link(tipo, T, 1), link(tipo, T, 2)];
		const labels = async (principal: Principal, tipo: string) => {
			const properties = (await getNode(tipo))?.properties ?? null;
			return as(principal, () => resolveLocatorLabels(tipo, properties, S, LANG, picks(tipo)));
		};
		// the picker holds nothing on T (FLOOR: the situation is what the test says)
		expect(await getSectionPermissions(who.picker, T)).toBe(0);
		// SP's own request_config names TN: served at the edit portal's floor
		expect(await labels(who.picker, SP)).toEqual(['mine', 'theirs']);
		// SIM has no config of its own: TN is an implicit label, and it asks the grants
		expect(await labels(who.reader, SIM)).toEqual(['mine', 'theirs']);
		expect(await labels(who.picker, SIM)).toEqual([]);
	});

	test('SEC7-089: a cell reads a forward target of another project, never one the dd478 list withholds', async () => {
		const cell = (principal: Principal, section: string, id: number, tipo: string) =>
			as(principal, () => resolveCellValue(section, id, tipo, LANG, []));
		expect(await cell(who.admin, S, 1, SP)).toBe('mine | theirs');
		expect(await cell(who.reader, S, 1, SP)).toBe('mine | theirs');
		// …and a target that no longer exists stays blank (S/3 links T/2 and the missing T/9)
		expect(await cell(who.reader, S, 3, SP)).toBe('theirs');
		await withRecordList(who.reader, T, [1], async () => {
			for (const listed of [who.reader, asAdmin(who.reader)]) {
				// RDA-303: withheld is said (the restricted marker, C6), never read as "nothing recorded"
				expect(await cell(listed, S, 1, SP)).toBe(`mine | ${RESTRICTED}`);
				expect(await cell(listed, S, 3, SP)).toBe(RESTRICTED);
			}
		});
		expect(await cell(who.admin, H, 2, HC)).toBe('n3 | n5');
		// an inverse pointer keeps its own ruling (T0-9 D6): complete, and the child of
		// another project is its section's label and id
		expect(await cell(who.reader, H, 2, HC)).toBe(`n3 | ${H} 5`);
	});

	test('SEC7-093 / RDA-304: a tree node named by a portal says when the name is withheld; a secret is never served', async () => {
		const node = async (principal: Principal, id: number) => {
			const outcome = await as(principal, () =>
				getNodeData({ source: { section_tipo: S, section_id: id } } as unknown as Rqo, principal),
			);
			const elements = (
				outcome.data as { ar_elements: { type: string; tipo: unknown; value: unknown }[] }
			).ar_elements;
			expect(JSON.stringify(elements)).not.toContain('zz stored hash');
			return elements.find((element) => element.type === 'term')?.value;
		};
		expect(await node(who.admin, 3)).toBe('theirs');
		// the name is a record of another project: shown to whoever reads the node
		expect(await node(who.reader, 3)).toBe('theirs');
		expect(await node(who.reader, 1)).toBe('mine');
		await withRecordList(who.reader, T, [1], async () => {
			for (const listed of [who.reader, asAdmin(who.reader)]) {
				expect(await node(listed, 3)).toBe(RESTRICTED);
				expect(await node(listed, 1)).toBe('mine');
			}
		});
		// no grant at all on the target section: the marker, not an unnamed node — the
		// term is the target's own, which the portal's config does not name
		expect(await node(who.picker, 1)).toBe(RESTRICTED);
	});

	test('RDA-582: a padded target id names no record of a local section — term and M badge serve no name', async () => {
		const served = async (principal: Principal, id: number) => {
			const outcome = await as(principal, () =>
				getNodeData({ source: { section_tipo: S, section_id: id } } as unknown as Rqo, principal),
			);
			const { ar_elements: elements } = outcome.data as {
				ar_elements: { type: string; value: unknown; model_value?: unknown }[];
			};
			return {
				term: elements.find((element) => element.type === 'term')?.value,
				badge: elements.find((element) => element.model_value !== undefined)?.model_value,
			};
		};
		// the gate itself: the section decides, a padded id of a local one is refused
		expect(await storedTargetInScope(who.reader, T, '01')).toBe(false);
		expect(await storedTargetInScope(who.reader, T, '1')).toBe(true);
		// control: the readable target is named by both elements
		expect(await served(who.reader, 12)).toEqual({ term: 'mine', badge: 'mine' });
		// the badge shows the field its OWN config names (TN): it asks no grant on T, as
		// the edit portal; the term is T's own, so the picker (nothing on T) gets the marker
		expect(await served(who.picker, 12)).toEqual({ term: RESTRICTED, badge: 'mine' });
		// the dd478 list withholds both: the term says so, the badge (a decoration) is left out
		await withRecordList(who.reader, T, [2], async () => {
			const { term, badge } = await served(who.reader, 12);
			expect({ term, badge: badge ?? '' }).toEqual({ term: RESTRICTED, badge: '' });
		});
		for (const principal of [who.reader, who.admin]) {
			for (const id of [10, 11]) {
				const { term, badge } = await served(principal, id);
				expect({ term: term ?? '', badge: badge ?? '' }).toEqual({ term: '', badge: '' });
			}
		}
	});

	describe('SEC7-088: the breadcrumb', () => {
		const chain = (principal: Principal, id: number, options = {}) =>
			as(principal, () => buildDdInfoChain(H, id, LANG, options));

		test('stops at the first refused ancestor, and a cut chain is not closed by the registry name', async () => {
			expect(await chain(who.admin, 4)).toEqual(['n3', 'n2', 'n1', 'registry name']);
			expect(await chain(who.registry, 4)).toEqual(['n3', 'n2']);
			// the control: this reader does get the name of a chain that reached its root
			expect(await chain(who.registry, 7)).toEqual(['n6', 'registry name']);
		});

		test('the registry name is an ancestor label: it asks no registry grant (RDA-179)', async () => {
			expect(await chain(who.reader, 7)).toEqual(['n6', 'registry name']);
		});

		test('nothing for a target the reader may not read', async () => {
			expect(await chain(who.reader, 5)).toEqual([]);
			expect(await chain(who.admin, 5)).toEqual(['n2', 'n1', 'registry name']);
		});

		test('RDA-179: a writer without the thesaurus grant is served the ancestors’ labels of the picked term', async () => {
			const { data } = await as(who.picker, () => list(who.picker, SG));
			const items = data as { tipo?: string; section_id?: unknown; value?: unknown }[];
			expect(JSON.stringify(items.filter((item) => item.tipo === GN))).toContain('g4');
			const crumbs = items.filter((item) => item.tipo === 'ddinfo');
			expect(crumbs).toHaveLength(3); // one per row of S
			for (const crumb of crumbs) {
				expect(crumb.value).toEqual(['g3', 'g2', 'g1', 'registry of G']);
				expect(crumb.section_id).toBe(4); // the picked term's own address, no ancestor's
			}
		});

		test('RDA-179: labels only, of a target the reader was served, inside the record scope', async () => {
			const g = (options = {}) =>
				as(who.picker, () => buildDdInfoChain(G, 4, LANG, { principal: who.picker, ...options }));
			// a target neither granted nor served has no breadcrumb
			expect(await g()).toEqual([]);
			expect(await g({ targetServed: true })).toEqual(['g3', 'g2', 'g1', 'registry of G']);
			const allow = async (value: number[] | null) => {
				await sql.unsafe(
					`UPDATE matrix_users SET misc = (COALESCE(misc, '{}'::jsonb) - 'dd478') || $2::text::jsonb
					  WHERE section_tipo = 'dd128' AND section_id = $1`,
					[
						who.picker.userId,
						JSON.stringify(value === null ? {} : { dd478: [{ id: 1, tipo: G, value }] }),
					],
				);
				clearSecurityCaches();
			};
			try {
				// 2 is not in the reader's own record list: cut there, and not closed by the name
				await allow([1, 3, 4]);
				expect(await g({ targetServed: true })).toEqual(['g3']);
				await allow([1, 2, 3]); // nor is the target itself
				expect(await g({ targetServed: true })).toEqual([]);
			} finally {
				await allow(null);
			}
		});

		test('a hierarchy kept outside the thesaurus tables still asks the grant', async () => {
			const { data } = await as(who.picker, () => list(who.picker, SH));
			const items = data as { tipo?: string; value?: unknown; entries?: unknown }[];
			expect(JSON.stringify(items.filter((item) => item.tipo === HN))).toContain('n7');
			const crumbs = items.filter((item) => item.tipo === 'ddinfo');
			expect(crumbs.length).toBeGreaterThan(0);
			expect(JSON.stringify(crumbs)).not.toContain('n6');
		});

		test('one memo: every record of the walk is judged, read and charged once (RDA-125)', async () => {
			const weight = new budget.RequestBudget();
			const memo = ddInfoTest.newDdInfoMemo();
			await budget.runWithRequestBudget(weight, async () => {
				for (let row = 0; row < 20; row += 1) await chain(who.admin, 4, { memo });
			});
			// 4, 3, 2, 1 and the registry's name
			expect(weight.spent).toBe(5 * ddInfoTest.DDINFO_NODE_UNITS);
		});

		test('the rows of ONE list read share it', async () => {
			const charged = spyOn(budget, 'chargeRequestBudget');
			try {
				const { data } = await as(who.registry, () => list(who.registry, SH));
				const crumbs = (data as { tipo?: string; value?: unknown }[]).filter(
					(item) => item.tipo === 'ddinfo',
				);
				expect(crumbs).toHaveLength(3);
				expect(JSON.stringify(crumbs[0])).toContain('n6');
				const nodes = charged.mock.calls.filter((call) => call[1] === 'dd_info.node');
				expect(nodes).toHaveLength(3); // 7, 6, the name — for three rows
			} finally {
				charged.mockRestore();
			}
		});
	});

	/** The list of S with one column. */
	const list = (principal: Principal, tipo: string) =>
		readSection(
			{
				action: 'read',
				source: { action: 'search', model: 'section', tipo: S, section_tipo: S, mode: 'list' },
				sqo: { section_tipo: [S], limit: 10 },
				show: { ddo_map: [{ tipo, parent: 'self', section_tipo: S }] },
			} as never,
			principal,
		);

	test('SEC7-091 / RDA-157: an image shown by a portal brings its external URL; its own column needs the IRI grant', async () => {
		const urls = async (principal: Principal) => {
			const { data } = await as(principal, () => list(principal, SI));
			const images = (data as { tipo?: string; external_source?: unknown }[]).filter(
				(item) => item.tipo === DI,
			);
			expect(images.length).toBeGreaterThan(0); // FLOOR: the image itself is served
			return [...new Set(images.map((item) => item.external_source))];
		};
		expect(await urls(who.admin)).toEqual([IMAGE_URL]);
		expect(await urls(who.reader)).toEqual([IMAGE_URL]);
		// holds the image column and 0 on the IRI: the profile hides the address
		expect(await urls(who.registry)).toEqual([null]);
	});
});

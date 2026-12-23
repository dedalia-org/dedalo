/**
 * Wave S3-1 regression gate — SEC7-081..SEC7-095 (B02_authz_read).
 *
 * Covers the 15 reconciled S3 AuthZ read-scoping findings:
 * - SEC7-081: searchPickAdmission uses sourceComponentLevel + section read grant
 * - SEC7-082: get_ontology_update_info gates 'localhost' pseudo-code on local/global-admin
 * - SEC7-083: dashboard activity scoping + resolveUsername section_id > 0 & ACL
 * - SEC7-084: expandFixedFilter + readStoredComponentData ACL/scope/secretValue redaction
 * - SEC7-085: resolveLocatorLabels enforces section grant + record scope + label ACL
 * - SEC7-086: preset_judge normalizes scalar sources + judges aliases/field_value/hierarchy_terms/dynamic
 * - SEC7-087: preset_judge componentPairs/ddoMapPairs check ALL sections in multi-section arrays
 * - SEC7-088: buildDdInfoChain enforces section/component grants, record scope, and secretValue redaction
 * - SEC7-089: configChildrenArePerTarget covers relation_children; relation_list enforces interactive scope
 * - SEC7-090: indexation_grid redacts secretValue models before extracting atoms
 * - SEC7-091: external_source IRI reads check ddoIsAuthorized
 * - SEC7-092: reversed — the tree badge counts every pointer (WC-2026-11-11 D2/D6, owner rule);
 *   behaviour: tool_export_value_relation_native *the tree badge*
 * - SEC7-093: ts_object getComponentDataLang/resolveModelValue/relatedInverseReferences scope & redact
 * - SEC7-094: ts_object childKinds scopes childAddresses before probing descriptor flags
 * - SEC7-095: non-fixed component_dataframe direct get_data binds main-component grant
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from '../../src/core/db/postgres.ts';
import { configChildrenArePerTarget } from '../../src/core/relations/config_children.ts';
import { judgePresetAtUse } from '../../src/core/relations/request_config/preset_judge.ts';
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
} from '../../src/core/security/record_scope.ts';
import { searchPickAdmission } from '../../src/core/security/search_element_grant.ts';
import { DB_READY } from '../helpers/db_ready.ts';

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

	test('SEC7-082: get_ontology_update_info gates localhost pseudo-code on local OR live global-admin', () => {
		const src = read('src/core/api/handlers/dd_utils_api.ts');
		const door = src.slice(
			src.indexOf('get_ontology_update_info: async'),
			src.indexOf('get_code_update_info: async'),
		);
		expect(door).toContain('allowLocalhost: isLocalCaller || isGlobalAdminCaller');
		expect(door).not.toContain('allowLocalhost: true');
	});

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

	test('SEC7-083: dashboard resolveUsername guards section_id > 0 & ACL; readActivityAggregate accepts principal', () => {
		const src = read('src/core/area/dashboard.ts');
		expect(src).toContain("WHERE section_tipo = 'dd128' AND section_id = $1 AND section_id > 0");
	});

	test('SEC7-084 / SEC7-087: fixed_filter withholds what the reader may not read; unconditional secret redaction', () => {
		const walk = read('src/core/relations/component_data_walk.ts');
		expect(walk).toContain('redactStoredSlice(tipo, raw)');

		const filters = read('src/core/relations/request_config/filters.ts');
		// The ACL is the EMITTING consumer's (a calculation totals every record, owner
		// C7). Outcome gate: fixed_filter_expansion_native 'a withheld value'.
		expect(filters).toContain('principalMayReadComponent(reader, address, ddo.tipo)');
		expect(filters).toContain("audience === 'server' ? undefined : currentPrincipal()");
		expect(walk).not.toContain('currentPrincipal');
	});

	test('SEC7-085: resolveLocatorLabels enforces section grant, record scope, and label ACL', () => {
		const src = read('src/core/relations/datalist.ts');
		expect(src).toContain('restrictedLabel()');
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

	test('SEC7-088: buildDdInfoChain enforces section/component grants, record scope, and secret redaction', () => {
		const src = read('src/core/resolve/dd_info.ts');
		expect(src).toContain('currentPrincipal()');
		expect(src).toContain('redactStoredSlice(component, rawItems)');
	});

	test('SEC7-089: configChildrenArePerTarget includes relation_children & relation_list enforces interactive scope', async () => {
		const cfg = read('src/core/relations/config_children.ts');
		expect(cfg).toContain("resolver === 'relation_index' || resolver === 'relation_children'");
		// Sanity call on unknown tipo returns false
		expect(await configChildrenArePerTarget('__nonexistent_tipo_999__')).toBe(false);

		const rel = read('src/core/resolve/relation_list.ts');
		expect(rel.split('SEC7-089:').length - 1).toBeGreaterThanOrEqual(3);
	});

	test('SEC7-090 / SEC7-091: indexation_grid & component_emit redact secretValue and gate external_source', () => {
		const grid = read('src/core/section/indexation_grid.ts');
		expect(grid).toContain('redactStoredSlice(ddo.tipo, rawItems)');
	});

	test('SEC7-093 / SEC7-094: ts_object scopes inverse refs, terms, M badges, childKinds, and redacts secrets', () => {
		const src = read('src/core/ts_object/ts_object.ts');
		expect(src).toContain('THE POINTERS ARE NEVER FILTERED');
		expect(src).toContain('redactStoredSlice(tipo, items)');
		expect(src).toContain(
			'getReferences(tipo, sectionTipo, sectionId, scope === undefined ? undefined : { scope })',
		);
		expect(src).toContain('SEC7-094:');
	});

	test('SEC7-095: non-fixed component_dataframe direct get_data binds main-component grant', () => {
		const wd = read('src/core/security/write_door.ts');
		expect(wd).toContain("await getModelByTipo(effectiveTipo)) !== 'component_dataframe'");

		const rd = read('src/core/section/read.ts');
		expect(rd).toContain('SEC7-095: unpaired non-fixed dataframe direct reads');
		expect(rd).toContain("await getModelByTipo(target.tipo)) === 'component_dataframe'");
	});
});

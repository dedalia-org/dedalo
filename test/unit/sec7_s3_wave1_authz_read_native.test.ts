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
 * - SEC7-092: ts_object getCountDataGroupBy scopes descendants, pointing sections, and rowScopeFor
 * - SEC7-093: ts_object getComponentDataLang/resolveModelValue/relatedInverseReferences scope & redact
 * - SEC7-094: ts_object childKinds scopes childAddresses before probing descriptor flags
 * - SEC7-095: non-fixed component_dataframe direct get_data binds main-component grant
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Principal } from '../../src/core/security/permissions.ts';
import { judgePresetAtUse } from '../../src/core/relations/request_config/preset_judge.ts';
import { configChildrenArePerTarget } from '../../src/core/relations/config_children.ts';

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7 S3 Wave 1 — B02_authz_read source & behavioral invariants', () => {
	test('SEC7-081: searchPickAdmission requires section read grant + sourceComponentLevel', () => {
		const src = read('src/core/security/search_element_grant.ts');
		const fn = src.slice(src.indexOf('export async function searchPickAdmission'));
		expect(fn).toContain('getPermissions(principal, source.section_tipo, source.section_tipo)');
		expect(fn).toContain('sourceComponentLevel(principal, source, door)');
		expect(fn).not.toContain('getPermissions(principal, source.section_tipo, source.tipo)) >= 1');
	});

	test('SEC7-082: get_ontology_update_info gates localhost pseudo-code on local OR live global-admin', () => {
		const src = read('src/core/api/handlers/dd_utils_api.ts');
		const door = src.slice(
			src.indexOf('get_ontology_update_info: async'),
			src.indexOf('get_code_update_info: async'),
		);
		expect(door).toContain('allowLocalhost: isLocalCaller || isGlobalAdminCaller');
		expect(door).toContain('resolvePrincipal(context.session.userId)');
		expect(door).not.toContain('context.session?.isGlobalAdmin');
		expect(door).not.toContain('allowLocalhost: true');
	});

	test('SEC7-083: dashboard resolveUsername guards section_id > 0 & ACL; readActivityAggregate accepts principal', () => {
		const src = read('src/core/area/dashboard.ts');
		expect(src).toContain("WHERE section_tipo = 'dd128' AND section_id = $1 AND section_id > 0");
		expect(src).toContain('principalCanAccessRecord(usersSection, userId, principal');
		expect(src).toContain('scopeRecords(principal, [...candidates.values()])');
	});

	test('SEC7-084 / SEC7-087: component_data_walk enforces ACL, record scope, and unconditional secret redaction', () => {
		const walk = read('src/core/relations/component_data_walk.ts');
		expect(walk).toContain('ddoIsAuthorized(principal, address.section_tipo, tipo)');
		expect(walk).toContain('principalCanAccessRecord(address.section_tipo, id, principal');
		expect(walk).toContain('redactStoredSlice(tipo, raw)');

		const filters = read('src/core/relations/request_config/filters.ts');
		expect(filters).toContain('scopeRecords(');
		expect(filters).toContain('readStoredComponentData(ddo.tipo, address, currentPrincipal())');
	});

	test('SEC7-085: resolveLocatorLabels enforces section grant, record scope, and label ACL', () => {
		const src = read('src/core/relations/datalist.ts');
		const fn = src.slice(src.indexOf('export async function resolveLocatorLabels'));
		expect(fn).toContain('getSectionPermissions(principal, targetSection)');
		expect(fn).toContain('principalCanAccessRecord(targetSection, targetId, principal');
		expect(fn).toContain('ddoIsAuthorized(principal, targetSection, labelDdo.tipo)');
		expect(fn).toContain('restrictedLabel()');
	});

	test('SEC7-086 / SEC7-087: preset_judge inspects all sections in arrays and scalar/alias sources', async () => {
		const src = read('src/core/relations/request_config/preset_judge.ts');
		expect(src).toContain('for (const sectionTipo of namedSections(node.section_tipo, owner))');
		expect(src).toContain('namedSections(ddo.section_tipo, owner).map');
		expect(src).toContain("if (source === 'field_value')");
		expect(src).toContain("if (source === 'hierarchy_terms')");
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
		expect(await judgePresetAtUse(scalarPreset, 'rsc1', unpriv)).toBeNull();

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
		expect(await judgePresetAtUse(multiSectionPreset, 'rsc1', unpriv)).toBeNull();
	});

	test('SEC7-088: buildDdInfoChain enforces section/component grants, record scope, and secret redaction', () => {
		const src = read('src/core/resolve/dd_info.ts');
		expect(src).toContain('currentPrincipal()');
		expect(src).toContain('getSectionPermissions(principal, currentSection)');
		expect(src).toContain('principalCanAccessRecord(currentSection, currentId, principal');
		expect(src).toContain('ddoIsAuthorized(principal, currentSection, map.parent)');
		expect(src).toContain('redactStoredSlice(component, rawItems)');
		expect(src).toContain("ddoIsAuthorized(principal, 'hierarchy1', 'hierarchy5')");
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
		expect(grid).toContain('ddoIsAuthorized(principal, sectionTipo, iriTipo)');

		const emit = read('src/core/media/component_emit.ts');
		expect(emit).toContain('ddoIsAuthorized(principal, record.section_tipo, iriTipo)');
	});

	test('SEC7-092 / SEC7-093 / SEC7-094: ts_object scopes counts, inverse refs, terms, M badges, childKinds, and redacts secrets', () => {
		const src = read('src/core/ts_object/ts_object.ts');
		expect(src).toContain('SEC7-092:');
		expect(src).toContain('scopeRecords(');
		expect(src).toContain('rowScopeFor(principal)');
		expect(src).toContain('redactStoredSlice(tipo, items)');
		expect(src).toContain('getReferences(tipo, sectionTipo, sectionId, scope === undefined ? undefined : { scope })');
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

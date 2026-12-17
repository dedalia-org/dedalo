/**
 * THE RECORD-SCOPE DOOR CENSUS — RC deep audit W2 (G1b).
 * WC-2026-12-06-record-scope-primitive.
 *
 * `security/record_scope_doors.ts` classifies every HTTP door by the records it
 * emits. This tripwire keeps that map honest, DERIVED from the live dispatch
 * registry (never a hand list):
 *
 *  1. TOTAL: every registered `<dd_api>:<action>` is classified; no stale key.
 *  2. WELL-FORMED: every posture names its mechanism (`via` / `reason` / `to`).
 *  3. MEASURED: every `scoped` door names a behavioural gate in
 *     SCOPED_DOOR_GATES below — a test file that exists, drives that action and
 *     does so as a NON-ADMIN principal (root hides scope bugs). A new scoped
 *     door without a gate is red here.
 *  4. The runtime half (the dispatch door check + the emitter check) is MEASURED
 *     by scope_records_native's probes, which this file requires to exist.
 *  5. The emitters that call the emitter check are EXACTLY
 *     scope_ledger.ts SCOPE_CHECKED_EMITTERS (RCY-429): the call sites in src/ + tools/
 *     are collected and must equal the set — a documented emitter without its
 *     call, or a call outside the set, is red.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { discoverFiles } from '../../scripts/lib/throw_census.ts';
import { listRegisteredActions } from '../../src/core/api/dispatch.ts';
import { RECORD_SCOPE_POSTURE } from '../../src/core/security/record_scope_doors.ts';
import { SCOPE_CHECKED_EMITTERS } from '../../src/core/security/scope_ledger.ts';
import { stripComments } from '../helpers/strip_comments.ts';

const REPO = join(import.meta.dir, '..', '..');

/** Every `scoped` door → the gate(s) that measure it as a non-admin. */
const SCOPED_DOOR_GATES: Readonly<Record<string, readonly string[]>> = {
	'dd_core_api:read': ['test/unit/read_door_acl_native.test.ts'],
	'dd_core_api:start': ['test/unit/start_record_scope_native.test.ts'],
	'dd_core_api:read_raw': ['test/unit/referenced_by_filter_native.test.ts'],
	'dd_core_api:relation_targets': ['test/unit/relation_targets_native.test.ts'],
	'dd_core_api:count': ['test/unit/component_get_data_target_grant_native.test.ts'],
	'dd_core_api:get_section_terms': ['test/unit/section_terms_read_door_native.test.ts'],
	'dd_core_api:get_indexation_grid': ['test/unit/indexation_grid_read_door_native.test.ts'],
	'dd_component_text_area_api:get_tags_info': ['test/unit/tags_info_read_door_native.test.ts'],
	'dd_component_av_api:get_media_streams': ['test/unit/read_door_acl_native.test.ts'],
	'dd_component_av_api:download_fragment': ['test/unit/read_door_acl_native.test.ts'],
	'dd_component_info:get_widget_data': ['test/unit/scope_records_native.test.ts'],
	'dd_ts_api:get_node_data': ['test/unit/subdatum_permission_native.test.ts'],
	'dd_ts_api:get_children_data': ['test/unit/subdatum_permission_native.test.ts'],
	'dd_utils_api:get_record_info': ['test/unit/record_info_native.test.ts'],
	'dd_utils_api:get_record_jobs': ['test/unit/scope_records_native.test.ts'],
	'dd_utils_api:get_lock_status': ['test/unit/scope_records_native.test.ts'],
	'dd_rag_api:semantic_search': ['test/unit/rag_api.test.ts'],
	'dd_rag_api:retrieve': ['test/unit/rag_api.test.ts'],
	'dd_rag_api:get_agent_context': ['test/unit/rag_api.test.ts'],
	'dd_rag_api:similar_to': ['test/unit/rag_api.test.ts'],
	'dd_rag_api:ask': ['test/unit/rag_ask.test.ts'],
	'dd_rag_api:similar_objects': ['test/unit/rag_image_context_acl_native.test.ts'],
	'dd_rag_api:search_by_text_image': ['test/unit/rag_image_context_acl_native.test.ts'],
	'dd_rag_api:characterize_object': ['test/unit/rag_multimodal.test.ts'],
	// identify_scope_native drives the PRODUCTION scope defaults with an
	// out-of-project candidate + a root control (RCY-428; resolve_type_link and the
	// get_proposals multi-hop target since RCZ-290). identify_api.test.ts only NAMED
	// these two in its registration list — it reaches neither (RCZ-290).
	'dd_identify_api:get_proposals': ['test/unit/identify_scope_native.test.ts'],
	'dd_identify_api:resolve_type_link': ['test/unit/identify_scope_native.test.ts'],
	'dd_identify_api:find_matches': [
		'test/unit/identify_api.test.ts',
		'test/unit/identify_scope_native.test.ts',
	],
	'dd_identify_api:identify_by_image': [
		'test/unit/identify_by_image.test.ts',
		'test/unit/identify_scope_native.test.ts',
	],
};

/**
 * A gate drives a non-admin principal — a CONSTRUCT in its CODE: comments AND
 * string/template/regex literal contents blanked first (review folds: the bare
 * word "persona" in a header, then a test NAME spelling the literal, both
 * passed): a principal literal built non-admin (`isGlobalAdmin: false`), the
 * persona fixture's identity builder (`profileIdentities(`), or a resolved
 * principal the gate ASSERTS is not a global admin
 * (`toMatchObject({ isGlobalAdmin: false })`, the same literal).
 *
 * LIMIT, named: this is a SPELLING FLOOR (defence in depth), not an outcome —
 * a gate that builds a non-admin principal for a helper and drives the door
 * only as root still passes it. The OUTCOME is each door's own behavioural
 * matrix (scope_records_native and the gates mapped in SCOPED_DOOR_GATES),
 * whose non-admin legs are reviewed per door; a runtime census recording
 * (door, isGlobalAdmin) per dispatched answer across the DB tier is the
 * stronger form, not built (a tripwire file cannot see the later files of
 * the run).
 */
const NON_ADMIN = /isGlobalAdmin:\s*false|profileIdentities\(/;

/** The census predicate over a gate's source (code only: comments and literal contents blanked). */
function drivesNonAdmin(source: string): boolean {
	return NON_ADMIN.test(stripComments(source, { blankStrings: true, blankRegexBodies: true }));
}

/**
 * Does a gate REACH the door's action in its CODE (comments stripped) — not merely name
 * it (RCZ-290: a registration list and a header comment counted as MEASURED)? One of:
 *   - a call of its handler or builder: an identifier ending in the action's PascalCase
 *     form, or its camelCase form, called (`buildResolveTypeLink(`, `readRaw(`,
 *     `findSimilarObjects(`), or the action table's member called (`ragApiActions.retrieve(`);
 *   - an RQO naming it: `action: '<action>'`;
 *   - a door constant it dispatches: `= '<action>'`;
 *   - an action TABLE indexed by a variable (`componentAvApiActions[action]`) in a file
 *     whose code holds the action as a literal (the loop's list).
 * LIMIT, named: a regex over code, not a call graph — a gate that calls the builder and
 * asserts nothing still passes; the outcome is each gate's own legs.
 */
function reachesDoor(source: string, action: string): boolean {
	const code = stripComments(source);
	const pascal = action
		.split('_')
		.map((word) => (word[0] ?? '').toUpperCase() + word.slice(1))
		.join('');
	const camel = (pascal[0] ?? '').toLowerCase() + pascal.slice(1);
	const quoted = `['"\`]${action}['"\`]`;
	return [
		new RegExp(`(?:\\w${pascal}|\\b${pascal}|\\b${camel})\\s*\\(`),
		new RegExp(`\\.${action}\\s*\\(`),
		new RegExp(`\\baction\\s*:\\s*${quoted}`),
		new RegExp(`=\\s*${quoted}`),
	].some((pattern) => pattern.test(code))
		? true
		: new RegExp(quoted).test(code) && /\w(?:Actions|Handlers)\[[a-z_]\w*\]/.test(code);
}

const registered = listRegisteredActions().map(({ apiClass, action }) => `${apiClass}:${action}`);

describe('record_scope_doors — the census is total, well-formed and measured', () => {
	test('non-vacuous: the registry and the map are both populated', () => {
		expect(registered.length).toBeGreaterThan(50);
		expect(RECORD_SCOPE_POSTURE.size).toBeGreaterThan(50);
	});

	test('TOTAL: every registered action is classified', () => {
		const missing = registered.filter((door) => !RECORD_SCOPE_POSTURE.has(door));
		expect(missing).toEqual([]);
	});

	test('NO STALE KEY: every classified door is registered', () => {
		const live = new Set(registered);
		const stale = [...RECORD_SCOPE_POSTURE.keys()].filter((door) => !live.has(door));
		expect(stale).toEqual([]);
	});

	test('WELL-FORMED: every posture names its mechanism', () => {
		const blank: string[] = [];
		for (const [door, posture] of RECORD_SCOPE_POSTURE) {
			const text =
				'via' in posture ? posture.via : 'reason' in posture ? posture.reason : posture.to;
			if (typeof text !== 'string' || text.trim().length < 8) blank.push(door);
		}
		expect(blank).toEqual([]);
	});

	test('MEASURED: every scoped door names an existing non-admin gate that drives it', () => {
		const scoped = [...RECORD_SCOPE_POSTURE]
			.filter(([, posture]) => posture.records === 'scoped')
			.map(([door]) => door);
		expect(scoped.length).toBeGreaterThan(10);
		const problems: string[] = [];
		for (const door of scoped) {
			const gates = SCOPED_DOOR_GATES[door];
			if (gates === undefined || gates.length === 0) {
				problems.push(`${door}: no gate`);
				continue;
			}
			const action = door.slice(door.indexOf(':') + 1);
			for (const gate of gates) {
				const path = join(REPO, gate);
				if (!existsSync(path)) {
					problems.push(`${door}: ${gate} missing`);
					continue;
				}
				const source = readFileSync(path, 'utf8');
				if (!reachesDoor(source, action))
					problems.push(`${door}: ${gate} never reaches '${action}'`);
				if (!drivesNonAdmin(source)) problems.push(`${door}: ${gate} drives no non-admin`);
			}
		}
		expect(problems).toEqual([]);
	});

	test('the reach predicate reads a CALL, never a name in a list or a comment (planted controls, RCZ-290)', () => {
		const reach = (source: string) => reachesDoor(source, 'resolve_type_link');
		// a registration list, a comment, a test name: named, not reached
		expect(reach("expect(Object.keys(identifyApiActions)).toEqual(['resolve_type_link']);")).toBe(
			false,
		);
		expect(reach('// resolve_type_link is gated elsewhere\nconst x = 1;')).toBe(false);
		expect(reach("test('resolve_type_link refuses', () => {});")).toBe(false);
		// reached
		expect(reach('await buildResolveTypeLink(deps)(rqo, ctx);')).toBe(true);
		expect(reach('await resolveTypeLink(input);')).toBe(true);
		expect(
			reach("await dispatch({ dd_api: 'dd_identify_api', action: 'resolve_type_link' });"),
		).toBe(true);
		expect(reach("const DOOR = 'resolve_type_link';")).toBe(true);
		expect(reach('await identifyApiActions.resolve_type_link(rqo, ctx);')).toBe(true);
		expect(
			reach(
				"const READS = ['resolve_type_link'] as const;\nfor (const a of READS) identifyApiActions[a](rqo, ctx);",
			),
		).toBe(true);
	});

	test('the non-admin predicate reads CODE, never prose (planted controls)', () => {
		expect(
			drivesNonAdmin('// the persona is a non-admin\nconst p = await resolvePrincipal(5);'),
		).toBe(false);
		expect(drivesNonAdmin('/* isGlobalAdmin: false */ resolvePrincipal(5);')).toBe(false);
		expect(drivesNonAdmin("const s = 'persona';")).toBe(false);
		expect(drivesNonAdmin("const t = 'isGlobalAdmin: false';")).toBe(false);
		expect(drivesNonAdmin("test('as isGlobalAdmin: false', () => resolvePrincipal(-1));")).toBe(
			false,
		);
		expect(drivesNonAdmin('const t = `profileIdentities(${x})`;')).toBe(false);
		expect(
			drivesNonAdmin(
				'const p = await resolvePrincipal(5);\nexpect(p).toMatchObject({ isGlobalAdmin: false });',
			),
		).toBe(true);
		expect(drivesNonAdmin('const p = { userId: 5, isGlobalAdmin: false };')).toBe(true);
		expect(drivesNonAdmin('await profileIdentities(fixture);')).toBe(true);
	});

	test('NO STALE GATE: every gate entry names a door the map classifies scoped', () => {
		const stale = Object.keys(SCOPED_DOOR_GATES).filter(
			(door) => RECORD_SCOPE_POSTURE.get(door)?.records !== 'scoped',
		);
		expect(stale).toEqual([]);
	});

	test('the runtime checks have their probe gate', () => {
		const probe = readFileSync(join(REPO, 'test/unit/scope_records_native.test.ts'), 'utf8');
		expect(probe).toContain('assertEmissionScoped');
		expect(probe).toContain('the dispatch door refuses an unconsulted');
	});

	test('the emitter check is called by EXACTLY the documented emitters (RCY-429)', () => {
		// src/ AND tools/ (a tool's server is engine code too — review fold A6), and every
		// call counted: a door named by anything but a string literal is reported as such,
		// never skipped by the pattern.
		// the engine corpus is the registered lister's (scripts/lib/throw_census.ts:
		// src + tools, every .ts but tests and declarations), not a private walk
		const called: string[] = [];
		for (const file of discoverFiles()) {
			if (file === 'src/core/security/scope_ledger.ts') continue;
			const code = stripComments(readFileSync(join(REPO, file), 'utf8'));
			for (const call of code.matchAll(/\bassertEmissionScoped\(\s*([^,)]*)/g)) {
				const literal = /^'([^']+)'$/.exec((call[1] as string).trim());
				called.push(literal === null ? `<non-literal in ${file}>` : (literal[1] as string));
			}
		}
		expect(called.length, 'non-vacuous').toBeGreaterThan(0);
		expect([...new Set(called)].sort()).toEqual([...SCOPE_CHECKED_EMITTERS].sort());
		// one call per emitter: a second site under one name hides which point is checked
		expect(called.length).toBe(SCOPE_CHECKED_EMITTERS.length);
	});
});

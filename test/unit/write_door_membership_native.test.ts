/**
 * THE WRITE DOOR ASKS THE SECTION-MEMBERSHIP LAW (step 4b) — every door, not
 * only the save chokepoint.
 *
 * WHAT WAS WRONG: `authorizeRecordAccess` (src/core/security/write_door.ts)
 * checked grammar, section floor, pair and scope, but never that the named
 * component BELONGS to the record's section. A door whose effect does not reach
 * the save chokepoint's own membership check (media actions, tool kinds, MCP
 * writes) authorized a write of a component of ANOTHER section, or of a tipo
 * that is no component at all, on any record the caller could write.
 *
 * THE LAW is the save door's (section/record/stored_members.ts
 * isSectionStoredTipo, WC-2026-11-28-save-section-membership): virtual-aware,
 * an alias passes by its data tipo, and NO exclude_elements subtraction — a
 * virtual section's records share the real section's keys, so an EXCLUDED
 * component of a virtual section is SERVED (asserted below as the documented
 * control, not an oversight).
 *
 * ORDER: asked AFTER the pair and the scope, so a caller without the grant gets
 * the permission verdict, never an ontology answer (the media door's ORDER leg
 * in media_action_context_native pins that side).
 *
 * Situation (scratch TLD zzwdm, built through the engine's write path, torn
 * down after):
 *   zzwdm1   section (REAL)
 *     zzwdm2   input_text  MEMBER
 *     zzwdm3   input_text  EXCLUDED by the virtual
 *     zzwdm4   component_alias → zzwdm2
 *   zzwdm10  section (OTHER)
 *     zzwdm11  input_text  a component of ANOTHER section
 *   zzwdm20  VIRTUAL of zzwdm1
 *     zzwdm21  exclude_elements → [zzwdm3]
 *
 * DELEGATED (W5 checkpoint 071c84322e): a door in MEMBERSHIP_BY_CALLER_DOORS
 * (the TM key restores, whose own law serves a removal / shrink of a foreign
 * key and resolves aliases the TM way) passes `membership: 'caller'` and step
 * 4b is not asked; the list is CLOSED and pinned here, and any other door
 * naming the delegation is `internal.invariant` before anything is read.
 *
 * CENSUS of the delegating CALL SITES (W5 checkpoint review #2): every object
 * literal of the write-path corpus carrying a `membership` property beside a
 * `door`, `level` or `sectionFloor` (the record-access-options shape) is found (Babel AST, no error
 * recovery); each must be `'caller'` beside a literal `door` that the list
 * names, and the sites are pinned EXACTLY (file → doors): a new delegating
 * site, a moved one or a computed value is red. HONEST LIMIT: options built
 * in pieces (a spread of an object holding `membership` alone) are not seen.
 *
 * Gate: RED with step 4b removed (every refusal below is served).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	authorizeRecordAccess,
	isMembershipRefusal,
	isRecordDoorRefusal,
	MEMBERSHIP_BY_CALLER_DOORS,
} from '../../src/core/security/write_door.ts';
import {
	dropSituation,
	ensureSituation,
	residueOf,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { type AstNode, literalSpecifier, nameOf, walkAst } from '../helpers/ast_walk.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import {
	REPO_ROOT,
	WRITE_PATH_CORPUS_FLOOR,
	writePathSourceFiles,
} from '../helpers/write_path_corpus.ts';

const REAL = 'zzwdm1';
const MEMBER = 'zzwdm2';
const EXCLUDED = 'zzwdm3';
const ALIAS = 'zzwdm4';
const OTHER = 'zzwdm10';
const FOREIGN = 'zzwdm11';
const VIRTUAL = 'zzwdm20';
const RECORD_ID = 1;
const DOOR = 'write_door_membership_native';

const term = (text: string) => ({ 'lg-spa': text, 'lg-eng': text });

const s = situation({
	tld: 'zzwdm',
	name: 'write door membership',
	nodes: [
		{
			tipo: REAL,
			parent: 'test1',
			model: 'section',
			term: term('Real'),
			relations: [{ tipo: 'test24' }],
		},
		{
			tipo: MEMBER,
			parent: REAL,
			model: 'component_input_text',
			order_number: 1,
			term: term('Member'),
		},
		{
			tipo: EXCLUDED,
			parent: REAL,
			model: 'component_input_text',
			order_number: 2,
			term: term('Excluded'),
		},
		{
			tipo: ALIAS,
			parent: REAL,
			model: 'component_alias',
			order_number: 3,
			term: term('Alias'),
			properties: { alias_of: MEMBER },
		},
		{
			tipo: OTHER,
			parent: 'test1',
			model: 'section',
			term: term('Other'),
			relations: [{ tipo: 'test24' }],
		},
		{
			tipo: FOREIGN,
			parent: OTHER,
			model: 'component_input_text',
			order_number: 1,
			term: term('Foreign'),
		},
		{
			tipo: VIRTUAL,
			parent: 'test1',
			model: 'section',
			term: term('Virtual'),
			relations: [{ tipo: REAL }],
		},
		{
			tipo: 'zzwdm21',
			parent: VIRTUAL,
			model: 'exclude_elements',
			order_number: 1,
			term: term('excluir'),
			relations: [{ tipo: EXCLUDED }],
		},
	],
	records: [
		{ section_tipo: REAL, section_id: RECORD_ID, columns: { data: {} } },
		{ section_tipo: OTHER, section_id: RECORD_ID, columns: { data: {} } },
		{ section_tipo: VIRTUAL, section_id: RECORD_ID, columns: { data: {} } },
	],
});

let superuser: Principal;

const write = (sectionTipo: string, componentTipo: string) =>
	authorizeRecordAccess(
		superuser,
		{ section_tipo: sectionTipo, component_tipo: componentTipo, section_id: RECORD_ID },
		{ mode: 'write', level: 2, sectionFloor: 1, door: DOOR },
	);

async function refusalOf(work: Promise<unknown>): Promise<DedaloError> {
	try {
		await work;
	} catch (error) {
		if (error instanceof DedaloError) return error;
		throw error;
	}
	throw new Error('expected the write door to refuse, it served');
}

describe.if(DB_READY)('the write door asks the section-membership law (step 4b)', () => {
	beforeAll(async () => {
		await dropSituation(s);
		await ensureSituation(s);
		superuser = await resolvePrincipal(-1);
	}, 60000);

	afterAll(async () => {
		expect(await dropSituation(s)).toBe(0);
		expect(await residueOf(s)).toBe(0);
	});

	// ── refused: the grant is total (superuser), membership is the only verdict ──
	const REFUSED: [string, string, string][] = [
		['a component of ANOTHER section', REAL, FOREIGN],
		['the other section’s component on the virtual', VIRTUAL, FOREIGN],
		['a SECTION tipo named as the component', REAL, OTHER],
		['a tipo with no node at all', REAL, 'zzwdm99'],
		['the real section’s component on the OTHER section', OTHER, MEMBER],
	];
	for (const [label, sectionTipo, componentTipo] of REFUSED) {
		test(`refused: ${label} (${sectionTipo}/${componentTipo})`, async () => {
			const refusal = await refusalOf(write(sectionTipo, componentTipo));
			expect(refusal.code).toBe('request.invalid_data');
			expect(refusal.publicMessage).toBe(
				`'${componentTipo}' is not a component of section '${sectionTipo}'`,
			);
			// the batch doors' classifiers: a per-row refusal, and step 4b's own
			expect(isRecordDoorRefusal(refusal)).toBe(true);
			expect(isMembershipRefusal(refusal)).toBe(true);
			expect(refusal.coordinates).toMatchObject({
				door: DOOR,
				section_tipo: sectionTipo,
				tipo: componentTipo,
			});
		});
	}

	// ── served twins (anti-vacuity: a door refusing everything reddens here) ──
	const SERVED: [string, string, string][] = [
		['a member of the real section', REAL, MEMBER],
		['a member through the VIRTUAL section', VIRTUAL, MEMBER],
		['an alias door (its data tipo is the member)', REAL, ALIAS],
		['the section itself (no component named)', REAL, REAL],
		// documented control — WC-2026-11-28-save-section-membership: NO
		// exclude_elements subtraction; the virtual's records share the real keys
		['an EXCLUDED element of the virtual (stored key, by ruling)', VIRTUAL, EXCLUDED],
	];
	for (const [label, sectionTipo, componentTipo] of SERVED) {
		test(`served: ${label} (${sectionTipo}/${componentTipo})`, async () => {
			const grant = await write(sectionTipo, componentTipo);
			expect(grant.sectionTipo).toBe(sectionTipo);
			expect(grant.componentTipo).toBe(componentTipo);
			expect(grant.mode).toBe('write');
		});
	}

	test('a grammar refusal is a door refusal but NOT the membership law', async () => {
		const refusal = await refusalOf(
			authorizeRecordAccess(
				superuser,
				{ section_tipo: REAL, component_tipo: MEMBER, section_id: 1.5 },
				{ mode: 'write', level: 2, sectionFloor: 1, door: DOOR },
			),
		);
		expect(refusal.code.startsWith('request.invalid')).toBe(true);
		expect(isRecordDoorRefusal(refusal)).toBe(true);
		expect(isMembershipRefusal(refusal)).toBe(false);
		expect(isRecordDoorRefusal(new Error('db down'))).toBe(false);
	});

	test('a DELEGATED membership: a closed list of doors, every other door refused loudly', async () => {
		expect([...MEMBERSHIP_BY_CALLER_DOORS].sort()).toEqual(
			['tool_time_machine.apply_value', 'tool_time_machine.bulk_revert_process'].sort(),
		);
		const delegated = (door: string) =>
			authorizeRecordAccess(
				superuser,
				{ section_tipo: REAL, component_tipo: FOREIGN, section_id: RECORD_ID },
				{ mode: 'write', level: 2, sectionFloor: 1, door, membership: 'caller' },
			);
		for (const door of MEMBERSHIP_BY_CALLER_DOORS) {
			// the caller asks its own law: the door does not refuse the foreign tipo
			expect((await delegated(door)).componentTipo).toBe(FOREIGN);
			// without the delegation, the same listed door asks step 4b
			const refusal = await refusalOf(
				authorizeRecordAccess(
					superuser,
					{ section_tipo: REAL, component_tipo: FOREIGN, section_id: RECORD_ID },
					{ mode: 'write', level: 2, sectionFloor: 1, door },
				),
			);
			expect(isMembershipRefusal(refusal)).toBe(true);
		}
		expect((await refusalOf(delegated(DOOR))).code).toBe('internal.invariant');
	});

	test('read mode is not asked (the read door owns its own law)', async () => {
		const grant = await authorizeRecordAccess(
			superuser,
			{ section_tipo: REAL, component_tipo: FOREIGN, section_id: RECORD_ID },
			{ mode: 'read', level: 1, sectionFloor: 1, door: DOOR },
		);
		expect(grant.mode).toBe('read');
	});
});

/** The delegating call sites, file → their doors, EXACT (W5 checkpoint review #2). */
const DELEGATING_SITES: Readonly<Record<string, readonly string[]>> = {
	// two sites, both a WHOLE-RECORD image (exempt from the key membership law by the
	// TM decision, restore_common.ts header): the re-insert, and SEC7-011's per-key
	// grant judgement of an undeleted record
	'tools/tool_time_machine/server/bulk_revert_records.ts': [
		'tool_time_machine.bulk_revert_process',
		'tool_time_machine.bulk_revert_process',
	],
	'tools/tool_time_machine/server/bulk_revert_undo.ts': ['tool_time_machine.bulk_revert_process'],
	'tools/tool_time_machine/server/tool_time_machine.ts': ['tool_time_machine.apply_value'],
};

/** Every object literal with a `membership` key in `source`: its value and its sibling door. */
function delegationsIn(source: string): string[] {
	const ast = parse(source, {
		sourceType: 'module',
		plugins: ['typescript'],
	}) as unknown as AstNode;
	const found: string[] = [];
	walkAst(ast.program as AstNode, [], (node) => {
		if (node.type !== 'ObjectExpression') return;
		const properties = node.properties as AstNode[];
		const keyed = (key: string) =>
			properties.find((p) => p.type === 'ObjectProperty' && nameOf(p.key) === key);
		const membership = keyed('membership');
		// the record-access-options shape only (a `door`, `level` or `sectionFloor`
		// beside it): other `membership` keys of the corpus (a create access's
		// target_sections / structural rule) are another vocabulary
		if (membership === undefined) return;
		if (!['door', 'level', 'sectionFloor'].some((key) => keyed(key) !== undefined)) return;
		const value = literalSpecifier(membership.value);
		const door = keyed('door');
		const doorName = door === undefined ? null : literalSpecifier(door.value);
		found.push(
			value === 'caller' && doorName !== null ? doorName : `<unresolved ${value}/${doorName}>`,
		);
	});
	return found;
}

/**
 * One corpus file's delegations, EXACTLY as the census reads it: the cheap
 * pre-filter, then the AST walk. The pre-filter matches the bare WORD, so a
 * shorthand `{ door, membership }` and a quoted `'membership': …` key reach the
 * walk (W5 review bf7af50147 S3: a `membership\s*:` filter skipped both).
 */
function censusOf(source: string): string[] {
	if (!/\bmembership\b/.test(source)) return [];
	return delegationsIn(source);
}

describe('the delegated membership: every call site censused (W5 checkpoint review #2)', () => {
	test('PLANTED: a literal site is read, a computed one is unresolved', () => {
		expect(delegationsIn(`f({ door: 'x.y', membership: 'caller' });`)).toEqual(['x.y']);
		expect(delegationsIn(`f({ door: d, membership: 'caller' });`)).toEqual([
			'<unresolved caller/null>',
		]);
		expect(delegationsIn(`f({ door: 'x', membership: m });`)).toEqual(['<unresolved null/x>']);
		expect(delegationsIn(`f({ level: 2, membership: 'caller' });`)).toEqual([
			'<unresolved caller/null>',
		]);
		// another vocabulary: a create access's membership rule
		expect(delegationsIn(`f({ mode: 'create', membership: 'structural' });`)).toEqual([]);
		expect(() => delegationsIn('function broken( {')).toThrow();
		// through the census's own path (pre-filter + walk): the other spellings
		expect(censusOf(`f({ door, level: 2, membership });`)).toEqual(['<unresolved null/null>']);
		expect(censusOf(`f({ 'door': 'x.y', 'membership': 'caller' });`)).toEqual(['x.y']);
		expect(censusOf(`f({ door: 'x.y', "membership": 'caller' });`)).toEqual(['x.y']);
		expect(censusOf(`f({ door: 'x.y' });`)).toEqual([]); // no delegation: nothing
	});

	test('the delegating sites are exactly the pinned ones, each on a listed door', () => {
		const files = writePathSourceFiles();
		expect(files.length).toBeGreaterThanOrEqual(WRITE_PATH_CORPUS_FLOOR);
		const sites: Record<string, string[]> = {};
		for (const path of files) {
			if (path === 'src/core/security/write_door.ts') continue; // the declaration itself
			const source = readFileSync(join(REPO_ROOT, path), 'utf8');
			const doors = censusOf(source);
			if (doors.length > 0) sites[path] = doors.sort();
		}
		expect(sites).toEqual(DELEGATING_SITES as Record<string, string[]>);
		const used = new Set(Object.values(sites).flat());
		for (const door of MEMBERSHIP_BY_CALLER_DOORS) expect(used.has(door), door).toBe(true);
		for (const door of used) expect(MEMBERSHIP_BY_CALLER_DOORS).toContain(door);
	});
});

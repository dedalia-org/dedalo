/**
 * RCD-30 sibling sinks — the write-section scope bounds the INVERSE-REFERENCE
 * rewrite of a record delete and the DATAFRAME delete policy
 * (WC-2026-11-28-write-scope-inverse-frames).
 *
 * THE DEFECTS. runTool checks the section an MCP write NAMES; the scope
 * (security/write_section_scope.ts) carries the allowlist to the doors that
 * DISCOVER other records. Two such doors did not ask it:
 *  - deleteSectionRecord → removeAllInverseReferences rewrites every OWNER
 *    record that points at the deleted one, in ANY section. With allowlist [C],
 *    deleting a C record rewrote the portal of a host in excluded section A.
 *  - applyDataframeDeletePolicy (`delete_target`) empties the frame TARGET
 *    records, in the slot's target section B, which no request names. With
 *    allowlist [A], removing a framed main item (or deleting the host) emptied
 *    a B record.
 *
 * THE LAW: under a scope, every owner the inverse rewrite touches and every
 * frame target the policy empties must be in it — asked inside the caller's
 * transaction, so a refusal rolls the whole write back. Outside a scope nothing
 * narrows (controls).
 *
 * SITUATION (built on the reserved scratch TLD `zzwsif`, dropped whole): host
 * section A with a portal main (items → section C) carrying a `delete_target`
 * dataframe slot (frames → section B, one literal). Every judgement reads the
 * seeded records by id — never a global count (sibling lanes write).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { getToolSpec, type RegistryGates, runTool } from '../../src/ai/mcp/registry.ts';
import { updateMatrixKeyData } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import {
	clearOntologyCaches,
	getMatrixTableFromTipo,
	getModelByTipo,
} from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	type Principal,
	resolvePrincipal,
	SUPERUSER_ID,
} from '../../src/core/security/permissions.ts';
import { runWithWritableSections } from '../../src/core/security/write_section_scope.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { mustGet } from '../helpers/assert.ts';

const TLD = 'zzwsif';
const HOST = 'zzwsif1'; // section A
const MAIN = 'zzwsif2'; // component_portal → C
const SLOT = 'zzwsif3'; // component_dataframe, delete_target → B
const FRAME_SECTION = 'zzwsif4'; // section B
const FRAME_NOTE = 'zzwsif5'; // component_input_text on B
const PORTAL_TARGET = 'zzwsif6'; // section C
const USER_ID = SUPERUSER_ID;

const SITUATION = situation({
	tld: TLD,
	name: 'write scope: inverse rewrite + dataframe policy',
	nodes: [
		{ tipo: HOST, model: 'section', parent: 'dd14' },
		{ tipo: PORTAL_TARGET, model: 'section', parent: 'dd14' },
		{ tipo: FRAME_SECTION, model: 'section', parent: 'dd14' },
		{
			tipo: FRAME_NOTE,
			model: 'component_input_text',
			parent: FRAME_SECTION,
			is_translatable: false,
			order_number: 1,
		},
		{
			tipo: MAIN,
			model: 'component_portal',
			parent: HOST,
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: [PORTAL_TARGET], source: 'section' }] },
							show: {
								ddo_map: [
									{ tipo: SLOT, mode: 'edit', view: 'line', parent: 'self', section_tipo: HOST },
								],
							},
						},
					],
				},
			},
		},
		{
			tipo: SLOT,
			model: 'component_dataframe',
			parent: MAIN,
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: [FRAME_SECTION], source: 'section' }] },
							show: {
								ddo_map: [
									{
										tipo: FRAME_NOTE,
										mode: 'edit',
										view: 'line',
										parent: 'self',
										section_tipo: 'self',
									},
								],
								sqo_config: { limit: 1 },
							},
						},
					],
				},
				dataframe: { delete_policy: 'delete_target' },
			},
		},
	],
});

let TABLE = '';
let principal: Principal;

interface Seeded {
	hostId: number;
	portalTargetId: number;
	frameId: number;
}

/**
 * A host whose ONE main item (id 1) points at a fresh C record, framed by a
 * fresh B record — or UNFRAMED (`framed: false`), so the inverse rewrite is the
 * only foreign write a C delete makes (the frame cascade cannot mask it).
 */
async function seed(framed = true): Promise<Seeded> {
	const portalTargetId = await createSectionRecord(PORTAL_TARGET, USER_ID);
	const hostId = await createSectionRecord(HOST, USER_ID);
	const frameId = await createSectionRecord(FRAME_SECTION, USER_ID);
	const saved = await saveComponentData({
		componentTipo: FRAME_NOTE,
		sectionTipo: FRAME_SECTION,
		sectionId: frameId,
		lang: 'lg-nolan',
		changedData: [{ action: 'insert', id: null, value: { value: 'framed' } }],
		userId: USER_ID,
	});
	expect(saved.ok).toBe(true);
	await updateMatrixKeyData(TABLE, HOST, hostId, 'relation', MAIN, [
		{
			id: 1,
			type: 'dd151',
			section_id: portalTargetId,
			section_tipo: PORTAL_TARGET,
			from_component_tipo: MAIN,
		},
	]);
	const frames = [
		{
			id: 1,
			type: 'dd490',
			section_id: frameId,
			section_tipo: FRAME_SECTION,
			from_component_tipo: SLOT,
			main_component_tipo: MAIN,
			id_key: 1,
		},
	];
	if (framed) await updateMatrixKeyData(TABLE, HOST, hostId, 'relation', SLOT, frames);
	const seeded = { hostId, portalTargetId, frameId };
	// Anti-vacuity: every premise the refusals are judged against holds.
	expect(await state(seeded)).toEqual({
		mainItems: 1,
		frames: framed ? 1 : 0,
		frameNote: true,
		portalTarget: true,
		host: true,
	});
	return seeded;
}

/** The seeded records as the judgements read them. */
async function state(s: Seeded) {
	const rows = (await sql.unsafe(
		`SELECT section_tipo, section_id, relation->$1 AS main, relation->$2 AS slot, string->$3 AS note
		 FROM "${TABLE}"
		 WHERE (section_tipo = $4 AND section_id = $5)
			OR (section_tipo = $6 AND section_id = $7)
			OR (section_tipo = $8 AND section_id = $9)`,
		[
			MAIN,
			SLOT,
			FRAME_NOTE,
			HOST,
			s.hostId,
			PORTAL_TARGET,
			s.portalTargetId,
			FRAME_SECTION,
			s.frameId,
		],
	)) as { section_tipo: string; main: unknown[] | null; slot: unknown[] | null; note: unknown }[];
	const host = rows.find((row) => row.section_tipo === HOST);
	const frame = rows.find((row) => row.section_tipo === FRAME_SECTION);
	return {
		mainItems: host?.main?.length ?? 0,
		frames: host?.slot?.length ?? 0,
		frameNote: frame?.note !== null && frame?.note !== undefined,
		portalTarget: rows.some((row) => row.section_tipo === PORTAL_TARGET),
		host: host !== undefined,
	};
}

/** The code a promise is refused with, or null when it resolves. */
async function refusal(run: () => Promise<unknown>): Promise<string | null> {
	try {
		await run();
		return null;
	} catch (error) {
		return isDedaloError(error) ? error.code : String(error);
	}
}

function tool(name: string, input: Record<string, unknown>, gates: RegistryGates) {
	return runTool(mustGet(getToolSpec(name), name), principal, input, {
		allowWrite: true,
		...gates,
	}) as Promise<{ ok: boolean; error?: { code?: string } }>;
}

function removeMainItem(s: Seeded) {
	return saveComponentData({
		componentTipo: MAIN,
		sectionTipo: HOST,
		sectionId: s.hostId,
		lang: 'lg-nolan',
		changedData: [{ action: 'remove', id: 1, value: null }],
		userId: USER_ID,
	});
}

const ALL = new Set([HOST, PORTAL_TARGET, FRAME_SECTION]);

beforeAll(async () => {
	await assertTestDatabase('mcp_write_scope_inverse_frames_native');
	await ensureSituation(SITUATION);
	clearOntologyCaches();
	TABLE = mustGet(await getMatrixTableFromTipo(HOST), 'host table');
	expect(await getMatrixTableFromTipo(FRAME_SECTION)).toBe(TABLE);
	expect(await getModelByTipo(SLOT)).toBe('component_dataframe');
	principal = await resolvePrincipal(SUPERUSER_ID);
});

afterAll(async () => {
	expect(await dropSituation(SITUATION)).toBe(0);
	clearOntologyCaches();
});

describe('RCD-30 sibling: the dataframe delete policy asks the scope', () => {
	test('dedalo_save_component remove under [A, C] refuses — frame kept, target not emptied', async () => {
		const s = await seed();
		const envelope = await tool(
			'dedalo_save_component',
			{ section_tipo: HOST, tipo: MAIN, section_id: s.hostId, action: 'remove', item_id: 1 },
			{ writableSections: new Set([HOST, PORTAL_TARGET]) },
		);
		expect(envelope.ok).toBe(false);
		expect(envelope.error?.code).toBe('perm.section_not_writable');
		expect(await state(s)).toEqual({
			mainItems: 1,
			frames: 1,
			frameNote: true,
			portalTarget: true,
			host: true,
		});
	});

	test('the sink refuses under any scope: whole-host delete under [A] keeps everything', async () => {
		const s = await seed();
		const code = await refusal(() =>
			runWithWritableSections(new Set([HOST]), () => deleteSectionRecord(HOST, s.hostId, USER_ID)),
		);
		expect(code).toBe('perm.section_not_writable');
		expect((await state(s)).host).toBe(true);
		expect((await state(s)).frameNote).toBe(true);
	});

	test('control: [A, B, C] removes the item and empties the frame target', async () => {
		const s = await seed();
		const outcome = await runWithWritableSections(ALL, () => removeMainItem(s));
		expect(outcome.ok).toBe(true);
		expect(await state(s)).toEqual({
			mainItems: 0,
			frames: 0,
			frameNote: false,
			portalTarget: true,
			host: true,
		});
	});
});

describe('RCD-30 sibling: the inverse-reference rewrite asks the scope', () => {
	test('dedalo_delete_record of a C record under [B, C] refuses — the unframed A owner is not rewritten', async () => {
		const s = await seed(false);
		const envelope = await tool(
			'dedalo_delete_record',
			{ section_tipo: PORTAL_TARGET, section_id: s.portalTargetId },
			{ writableSections: new Set([PORTAL_TARGET, FRAME_SECTION]) },
		);
		expect(envelope.ok).toBe(false);
		expect(envelope.error?.code).toBe('perm.section_not_writable');
		expect(await state(s)).toEqual({
			mainItems: 1,
			frames: 0,
			frameNote: true,
			portalTarget: true,
			host: true,
		});
	});

	test('the sink refuses under any scope: deleteSectionRecord under [C], unframed owner', async () => {
		const s = await seed(false);
		const code = await refusal(() =>
			runWithWritableSections(new Set([PORTAL_TARGET]), () =>
				deleteSectionRecord(PORTAL_TARGET, s.portalTargetId, USER_ID),
			),
		);
		expect(code).toBe('perm.section_not_writable');
		expect((await state(s)).portalTarget).toBe(true);
		expect((await state(s)).mainItems).toBe(1);
	});

	test('the owner rewrite cascades into the frame policy: [A, C] still refuses (B unwritable)', async () => {
		const s = await seed();
		const code = await refusal(() =>
			runWithWritableSections(new Set([HOST, PORTAL_TARGET]), () =>
				deleteSectionRecord(PORTAL_TARGET, s.portalTargetId, USER_ID),
			),
		);
		expect(code).toBe('perm.section_not_writable');
		expect((await state(s)).portalTarget).toBe(true);
		expect((await state(s)).frameNote).toBe(true);
	});

	test("control: [A, C] deletes an unframed owner's target and strips its locator", async () => {
		const s = await seed(false);
		const outcome = await runWithWritableSections(new Set([HOST, PORTAL_TARGET]), () =>
			deleteSectionRecord(PORTAL_TARGET, s.portalTargetId, USER_ID),
		);
		expect(outcome).toBeDefined();
		expect((await state(s)).portalTarget).toBe(false);
		expect((await state(s)).mainItems).toBe(0);
	});

	test('control: [A, B, C] deletes, strips the owner locator, empties the frame target', async () => {
		const s = await seed();
		const envelope = await tool(
			'dedalo_delete_record',
			{ section_tipo: PORTAL_TARGET, section_id: s.portalTargetId },
			{ writableSections: ALL },
		);
		expect(envelope.ok).toBe(true);
		expect(await state(s)).toEqual({
			mainItems: 0,
			frames: 0,
			frameNote: false,
			portalTarget: false,
			host: true,
		});
	});

	test('control: no allowlist — the delete is not narrowed', async () => {
		const s = await seed();
		const envelope = await tool(
			'dedalo_delete_record',
			{ section_tipo: PORTAL_TARGET, section_id: s.portalTargetId },
			{},
		);
		expect(envelope.ok).toBe(true);
		expect((await state(s)).portalTarget).toBe(false);
		expect((await state(s)).mainItems).toBe(0);
	});
});

/**
 * RCD-30 review — the write-section scope bounds a DUPLICATE's frame-target
 * re-mint (WC-2026-11-28-write-scope-duplicate-frames).
 *
 * THE DEFECT: `dedalo_duplicate_record` names the HOST section; runTool checks
 * that one against the allowlist. The duplicate re-mints every dataframe frame
 * target (duplicate_record.ts remintDataframeTargets) — it BIRTHS a record in
 * the frame slot's target section, which no request names. With allowlist
 * [host], the duplicate minted a row in the excluded frame section.
 *
 * THE LAW: under a scope, every frame target's section must be in it, asked in
 * the pre-flight (assertFrameTargetDuplicable) before the first mint, so a
 * refusal mints nothing. Outside a scope nothing narrows.
 *
 * SITUATION (built, swept): a fresh test6099 host whose main test6117 item is
 * framed through the engine's own write path (dispatchRqo save on slot
 * test6744) at a fresh target in the slot's declared target section rsc1242
 * (seed-shipped `rsc` carve-out, same as duplicate_record_dataframe_native),
 * the target carrying a note unique to this file — every copy of the target is
 * counted by that note, never by a global row count (sibling lanes write here).
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { getToolSpec, type RegistryGates, runTool } from '../../src/ai/mcp/registry.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { isDataframeEntry } from '../../src/core/concepts/subdatum.ts';
import { MATRIX_JSONB_COLUMNS } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { duplicateSectionRecord } from '../../src/core/section/record/duplicate_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	type Principal,
	resolvePrincipal,
	SUPERUSER_ID,
} from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { runWithWritableSections } from '../../src/core/security/write_section_scope.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { mustGet } from '../helpers/assert.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

registerSessionCleanup();

/** Seed-shipped ontology, spelled out of the install-TLD census's token grammar. */
const seed = <T extends string, N extends number>(tld: T, id: N): `${T}${N}` => `${tld}${id}`;

const HOST = 'test6099';
const MAIN = 'test6117'; // component_autocomplete
const SLOT = 'test6744'; // its component_dataframe slot
const MAIN_TARGET = 'test6810';
const FRAME_SECTION = seed('rsc', 1242); // test6744's declared target section
const FRAME_NOTE = seed('rsc', 1248); // component_text_area, non-translatable
const NOTE = `wsdupf-${process.pid}-${Date.now()}`;

let principal: Principal;
let tsContext: Record<string, unknown>;
let hostTable = '';
let frameTable = '';
let noteColumn = '';
let hostId = 0;
let targetId = 0;
/** Every record minted here, swept in afterAll: [section_tipo, section_id, table]. */
const minted: [string, number, string][] = [];

async function readRow(table: string, sectionTipo: string, sectionId: number) {
	const columns = MATRIX_JSONB_COLUMNS.map((column) => `"${column}"`).join(', ');
	const rows = (await sql.unsafe(
		`SELECT ${columns} FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId],
	)) as Record<string, unknown>[];
	return rows[0];
}

/** Records of the frame section carrying this file's note (the target + its copies). */
async function noteCopies(): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${frameTable}"
		 WHERE section_tipo = $1 AND "${noteColumn}"->($2::text) @> $3::text::jsonb
		 ORDER BY section_id`,
		[FRAME_SECTION, FRAME_NOTE, JSON.stringify([{ value: NOTE }])],
	)) as { section_id: number }[];
	return rows.map((row) => row.section_id);
}

/** dd490 frames stored on a host record. */
async function framesOf(sectionId: number): Promise<Record<string, unknown>[]> {
	const row = await readRow(hostTable, HOST, sectionId);
	const items = (row?.relation as Record<string, unknown[]> | null)?.[SLOT] ?? [];
	return (items as Record<string, unknown>[]).filter((entry) => isDataframeEntry(entry));
}

/** Sweep a duplicate the gate did not expect to exist (red run) or a control's. */
function track(sectionId: number): void {
	minted.push([HOST, sectionId, hostTable]);
}

/** Sweep every copy of the target the engine minted (all but the original). */
async function sweepCopies(): Promise<void> {
	for (const id of await noteCopies()) {
		if (id !== targetId) await cleanScratchRecord(FRAME_SECTION, id, frameTable);
	}
}

function duplicateTool(gates: RegistryGates) {
	return runTool(
		mustGet(getToolSpec('dedalo_duplicate_record'), 'dedalo_duplicate_record spec'),
		principal,
		{ section_tipo: HOST, section_id: hostId },
		{ allowWrite: true, ...gates },
	);
}

function outcome(envelope: unknown): { code: string | null; newId: number | null } {
	const e = envelope as { ok: boolean; error?: { code?: string }; data?: unknown };
	if (!e.ok) return { code: e.error?.code ?? 'unknown', newId: null };
	const data = e.data as { section_id?: unknown } | undefined;
	const id = Number(data?.section_id ?? Number.NaN);
	return { code: null, newId: Number.isSafeInteger(id) ? id : null };
}

beforeAll(async () => {
	await assertTestDatabase('mcp_write_scope_duplicate_frames_native');
	principal = await resolvePrincipal(SUPERUSER_ID);
	const token = createSession(SUPERUSER_ID, 'root', true);
	const session = getSession(token);
	tsContext = {
		requestId: 'mcp_write_scope_duplicate_frames_test',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	};
	hostTable = mustGet(await getMatrixTableFromTipo(HOST), 'host table');
	frameTable = mustGet(await getMatrixTableFromTipo(FRAME_SECTION), 'frame table');
	// The premise: the frame section is a DIFFERENT section from the host.
	expect(FRAME_SECTION).not.toBe(HOST);

	targetId = await createSectionRecord(FRAME_SECTION, SUPERUSER_ID);
	minted.push([FRAME_SECTION, targetId, frameTable]);
	const saved = await saveComponentData({
		componentTipo: FRAME_NOTE,
		sectionTipo: FRAME_SECTION,
		sectionId: targetId,
		lang: 'lg-nolan',
		changedData: [{ action: 'insert', id: null, value: { value: NOTE } }],
		userId: SUPERUSER_ID,
	});
	expect(saved.ok).toBe(true);
	const probe = await readRow(frameTable, FRAME_SECTION, targetId);
	noteColumn =
		MATRIX_JSONB_COLUMNS.find(
			(column) => (probe?.[column] as Record<string, unknown> | null)?.[FRAME_NOTE] !== undefined,
		) ?? '';
	expect(noteColumn).not.toBe('');

	hostId = await createSectionRecord(HOST, SUPERUSER_ID);
	minted.push([HOST, hostId, hostTable]);
	await sql.unsafe(
		`UPDATE "${hostTable}" SET relation = COALESCE(relation, '{}'::jsonb)
			|| jsonb_build_object($1::text, $2::text::jsonb)
		 WHERE section_tipo = $3 AND section_id = $4`,
		[
			MAIN,
			JSON.stringify([
				{
					id: 1,
					type: 'dd151',
					section_id: 1,
					section_tipo: MAIN_TARGET,
					from_component_tipo: MAIN,
				},
			]),
			HOST,
			hostId,
		],
	);
	const rqo = {
		action: 'save',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		source: {
			typo: 'source',
			type: 'component',
			model: 'component_dataframe',
			tipo: SLOT,
			section_tipo: HOST,
			section_id: String(hostId),
			mode: 'edit',
			lang: 'lg-nolan',
			action: null,
			caller_dataframe: {
				section_tipo: HOST,
				section_id: String(hostId),
				main_component_tipo: MAIN,
				id_key: 1,
			},
		},
		data: {
			section_id: String(hostId),
			section_tipo: HOST,
			tipo: SLOT,
			lang: 'lg-nolan',
			from_component_tipo: SLOT,
			changed_data: [
				{
					action: 'insert',
					id: null,
					value: { section_id: targetId, section_tipo: FRAME_SECTION, paginated_key: 0 },
				},
			],
		},
	} as unknown as Rqo;
	const dispatched = await dispatchRqo(rqo, tsContext as never);
	expect(dispatched.status).toBe(200);
	// Anti-vacuity: the host really frames the target in the OTHER section.
	const frames = await framesOf(hostId);
	expect(frames.length).toBe(1);
	expect(frames[0]?.section_tipo).toBe(FRAME_SECTION);
	expect(Number(frames[0]?.section_id)).toBe(targetId);
	expect(await noteCopies()).toEqual([targetId]);
});

// Each test starts from ONE copy (the original) — also after a red test, whose
// expect() throws before any inline sweep would run.
afterEach(sweepCopies);

afterAll(async () => {
	await sweepCopies();
	for (const [sectionTipo, sectionId, table] of minted.reverse()) {
		await cleanScratchRecord(sectionTipo, sectionId, table);
	}
});

describe('RCD-30 review: the write allowlist bounds a duplicate frame-target re-mint', () => {
	test('dedalo_duplicate_record under [host] refuses — no row minted in the frame section', async () => {
		const result = outcome(await duplicateTool({ writableSections: new Set([HOST]) }));
		if (result.newId !== null) track(result.newId);
		expect(result.code).toBe('perm.section_not_writable');
		expect(await noteCopies()).toEqual([targetId]);
	});

	test('the sink refuses under any scope, not only through runTool', async () => {
		let caught: unknown = null;
		try {
			const id = await runWithWritableSections(new Set([HOST]), () =>
				duplicateSectionRecord(HOST, hostId, SUPERUSER_ID),
			);
			track(id);
		} catch (error) {
			caught = error;
		}
		expect(isDedaloError(caught) ? caught.code : caught).toBe('perm.section_not_writable');
		expect(await noteCopies()).toEqual([targetId]);
	});

	test('control: [host, frame section] duplicates and re-mints the target', async () => {
		const result = outcome(
			await duplicateTool({ writableSections: new Set([HOST, FRAME_SECTION]) }),
		);
		if (result.newId !== null) track(result.newId);
		expect(result.code).toBeNull();
		const copies = await noteCopies();
		expect(copies.length).toBe(2);
		const frames = await framesOf(mustGet(result.newId, 'duplicate id'));
		expect(Number(frames[0]?.section_id)).not.toBe(targetId);
	});

	test('control: no allowlist — the duplicate is not narrowed', async () => {
		const result = outcome(await duplicateTool({}));
		if (result.newId !== null) track(result.newId);
		expect(result.code).toBeNull();
		expect((await noteCopies()).length).toBe(2);
	});
});

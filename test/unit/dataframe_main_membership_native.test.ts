/**
 * THE FRAME-MAIN MEMBERSHIP LAW at the one write chokepoint (RCY-171 — the save-door
 * half of RCX-235 / RCD-50): a dataframe write names only mains that are stored
 * components of the record's OWN section, for EVERY slot — not only the fixed dd560 the
 * write door bounds by its main.
 *
 * Before: a non-fixed slot's `source.caller_dataframe.main_component_tipo` was a shape
 * check only, so any slot editor could store a frame paired to another section's
 * component (or a section, a removed node) — stored where no read pairs it (reads filter
 * by the REQUESTING main), deletable by no UI (a remove strips by its own main), and filed
 * in the Time Machine under a tipo the section does not have.
 *
 * Situation: the suite's `test6099` record twin, main `test6117`, non-fixed slot
 * `test6744` (dataframe_write_contract_native's fixture); a scratch record created and
 * swept. Legs: the save door with a member main (control) / another section's component
 * / a section tipo; the write engine's whole-slot write (no caller pairing — import, MCP,
 * change-plan) naming a foreign main / a member main.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	getMatrixTableFromTipo,
	tipoInSectionContainment,
} from '../../src/core/ontology/resolver.ts';
import {
	assertFrameMainsInSection,
	mainStorage,
} from '../../src/core/relations/dataframe_slots.ts';
import { getElementTargetSectionTipos } from '../../src/core/relations/request_config/build.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { sectionStoredTipos } from '../../src/core/section/record/stored_members.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const HOST_SECTION = 'test6099';
const MAIN = 'test6117'; // component_autocomplete 'Denomination' — a member main
const FRAME = 'test6744'; // its NON-fixed component_dataframe slot
/** The slot's own target section, READ from its definition (beforeAll) — never named here. */
let FRAME_TARGET = '';
/** A stored component of ANOTHER section (test3's image). */
const FOREIGN_MAIN = 'test99';

let table = '';
let twin = 0;
let context: Record<string, unknown>;

function frameSaveRqo(mainTipo: string, targetId: number): Rqo {
	return {
		action: 'save',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		source: {
			typo: 'source',
			type: 'component',
			model: 'component_dataframe',
			tipo: FRAME,
			section_tipo: HOST_SECTION,
			section_id: String(twin),
			mode: 'edit',
			lang: 'lg-nolan',
			action: null,
			caller_dataframe: {
				section_tipo: HOST_SECTION,
				section_id: String(twin),
				main_component_tipo: mainTipo,
				id_key: 1,
			},
		},
		data: {
			section_id: String(twin),
			section_tipo: HOST_SECTION,
			tipo: FRAME,
			lang: 'lg-nolan',
			from_component_tipo: FRAME,
			changed_data: [
				{
					action: 'insert',
					id: null,
					value: { section_id: targetId, section_tipo: FRAME_TARGET },
				},
			],
		},
	} as unknown as Rqo;
}

async function storedFrames(): Promise<Record<string, unknown>[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$1 AS frames FROM ${table} WHERE section_tipo = $2 AND section_id = $3`,
		[FRAME, HOST_SECTION, twin],
	)) as { frames: Record<string, unknown>[] | null }[];
	return rows[0]?.frames ?? [];
}

async function historyRowsUnder(tipo: string): Promise<number> {
	const rows = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3',
		[HOST_SECTION, twin, tipo],
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

function codeOf(body: unknown): string | null {
	const error = (body as { error?: { code?: unknown } }).error;
	return typeof error?.code === 'string' ? error.code : null;
}

/** A whole-slot frame (the shape an import / MCP write carries, no caller pairing). */
function wholeSlotFrame(mainTipo: string, targetId: number): Record<string, unknown> {
	return {
		type: 'dd490',
		id_key: 1,
		section_id: targetId,
		section_tipo: FRAME_TARGET,
		from_component_tipo: FRAME,
		main_component_tipo: mainTipo,
	};
}

beforeAll(async () => {
	await assertTestDatabase('dataframe_main_membership_native');
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	context = {
		requestId: 'dataframe_main_membership_native',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal: await resolvePrincipal(-1),
	};
	table = (await getMatrixTableFromTipo(HOST_SECTION)) ?? '';
	expect(table).not.toBe('');
	FRAME_TARGET = (await getElementTargetSectionTipos(FRAME, HOST_SECTION))[0] ?? '';
	expect(FRAME_TARGET, 'the slot declares a target section').not.toBe('');
	twin = await createSectionRecord(HOST_SECTION, -1);
	// the situation, proven: the foreign main IS storable, and NOT of this section
	expect(await mainStorage(FOREIGN_MAIN)).not.toBeNull();
	expect(await tipoInSectionContainment(FOREIGN_MAIN, HOST_SECTION)).toBe(false);
	expect(await tipoInSectionContainment(MAIN, HOST_SECTION)).toBe(true);
}, 60000);

afterAll(async () => {
	if (twin === 0) return;
	await sql.unsafe(`DELETE FROM ${table} WHERE section_tipo = $1 AND section_id = $2`, [
		HOST_SECTION,
		twin,
	]);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2', [
		HOST_SECTION,
		twin,
	]);
	await sql.unsafe(
		`DELETE FROM matrix_activity
		 WHERE section_tipo = 'dd542'
		   AND string->'dd546'->0->>'value' = $1
		   AND misc->'dd551'->0->'value'->>'section_id' = $2`,
		[FRAME, String(twin)],
	);
});

describe('RCY-171 — the save door: a non-fixed slot pairs only with a main of its own section', () => {
	test('control: a member main is stored', async () => {
		const answer = await dispatchRqo(frameSaveRqo(MAIN, 501), context as never);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect((await storedFrames()).some((frame) => frame.main_component_tipo === MAIN)).toBe(true);
	});

	test('another section’s component is refused: nothing stored, no history under it', async () => {
		const before = await storedFrames();
		const answer = await dispatchRqo(frameSaveRqo(FOREIGN_MAIN, 502), context as never);
		expect(codeOf(answer.body)).toBe('request.invalid_source');
		expect(await storedFrames()).toEqual(before);
		expect(await historyRowsUnder(FOREIGN_MAIN)).toBe(0);
	});

	test('a tipo that is no stored component (the section itself) is refused', async () => {
		const before = await storedFrames();
		const answer = await dispatchRqo(frameSaveRqo(HOST_SECTION, 503), context as never);
		expect(codeOf(answer.body)).toBe('request.invalid_source');
		expect(await storedFrames()).toEqual(before);
	});
});

describe('RCY-171 — the write engine: a whole-slot write names only member mains', () => {
	const save = (mainTipo: string, targetId: number) =>
		saveComponentData({
			componentTipo: FRAME,
			sectionTipo: HOST_SECTION,
			sectionId: twin,
			lang: 'lg-nolan',
			userId: -1,
			changedData: [
				{ action: 'set_data', value: [...[], wholeSlotFrame(mainTipo, targetId)] } as never,
			],
		});

	test('a frame naming a foreign main is refused, nothing written', async () => {
		const before = await storedFrames();
		let code: string | null = null;
		try {
			await save(FOREIGN_MAIN, 504);
		} catch (error) {
			code = (error as { code?: string }).code ?? null;
		}
		expect(code).toBe('request.invalid_source');
		expect(await storedFrames()).toEqual(before);
		expect(await historyRowsUnder(FOREIGN_MAIN)).toBe(0);
	});

	test('control: the same whole-slot write naming the member main is written', async () => {
		const result = await save(MAIN, 505);
		expect(result.ok, JSON.stringify(result)).toBe(true);
		expect(
			(await storedFrames()).some(
				(frame) => frame.main_component_tipo === MAIN && Number(frame.section_id) === 505,
			),
		).toBe(true);
	});
});

// Review fold (D1 / D5): the law's predicate, at the function the chokepoint calls.
describe('RCY-171 review fold — a main the save door stores is a main; an empty main names none', () => {
	/** test2's own show ddo_map names test52, a node parented under test3 (the composed form). */
	const COMPOSED_SECTION = 'test2';
	const COMPOSED_MAIN = 'test52';

	const verdict = (sectionTipo: string, callerMain: string | null, changes: unknown[] = []) =>
		assertFrameMainsInSection(FRAME, sectionTipo, callerMain, changes).then(
			() => 'admitted',
			(error: unknown) => (error as { code?: string }).code ?? 'thrown',
		);

	test('a COMPOSED-FORM member (outside the containment walk) is admitted as a main', async () => {
		// the situation: stored by the save door, NOT under the section node
		expect((await sectionStoredTipos(COMPOSED_SECTION)).has(COMPOSED_MAIN)).toBe(true);
		expect(await tipoInSectionContainment(COMPOSED_MAIN, COMPOSED_SECTION)).toBe(false);
		expect(await verdict(COMPOSED_SECTION, COMPOSED_MAIN)).toBe('admitted');
		// control: a component neither stored nor anchoring stays refused
		expect(await verdict(COMPOSED_SECTION, FOREIGN_MAIN)).toBe('request.invalid_source');
	});

	test('a whole-slot frame with an EMPTY main names none (an unstamped legacy frame), as isOwnFrame reads it', async () => {
		const frame = (main: unknown) => ({
			value: [
				{ type: 'dd151', section_tipo: FRAME_TARGET, section_id: 1, main_component_tipo: main },
			],
		});
		expect(await verdict(HOST_SECTION, null, [frame('')])).toBe('admitted');
		expect(await verdict(HOST_SECTION, null, [frame(null)])).toBe('admitted');
		// control: a foreign main in the same shape is refused
		expect(await verdict(HOST_SECTION, null, [frame(FOREIGN_MAIN)])).toBe('request.invalid_source');
	});
});

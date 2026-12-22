/**
 * A NEW FRAME IS ONE SAVE (P1-3, WC-2026-12-20-dataframe-new-frame-one-save).
 *
 * The dataframe "+" used to be two requests: `create` a record in the frame
 * target section, then an `insert` save pairing it. A refused second request
 * left the record behind, unpaired and invisible to every reader — and the
 * client opened the editor on it. Now the slot sends ONE save carrying
 * `add_new_element` with its source.caller_dataframe: the server creates the
 * record AND stores its frame locator (forced dd490, id_key + main_component_tipo
 * from the caller context) inside the save's transaction.
 *
 * What this gate proves, each on the wire + the stored rows (never the code path):
 *  1. the stored link IS a canonical frame — readable by the paired reader —
 *     and the answer names the created record (created_section_id);
 *  2. a refusal AFTER the create, in the same save — thrown or returned —
 *     leaves NO record behind (the transaction holds the create);
 *  3. a refused caller context creates nothing;
 *  4. the new frame's item id obeys P3-29: an id the same save names is absorbed
 *     before the frame is minted one.
 * Red before the fix: add_new_element ignored the pairing, so (1) stored a plain
 * dd151 link no frame reader matches.
 *
 * Scratch hygiene: a fresh test6099 twin; every record created in the frame
 * target is deleted in afterAll with its TM + activity rows.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { dataframeEntryMatches } from '../../src/core/concepts/subdatum.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

/** Seed-shipped ontology, spelled out of the install-TLD census's token grammar. */
const seed = <T extends string, N extends number>(tld: T, id: N): `${T}${N}` => `${tld}${id}`;

const HOST_SECTION = 'test6099';
const MAIN = 'test6117'; // component_autocomplete 'Denomination'
const FRAME = 'test6744'; // its component_dataframe slot
/** The frame slot's declared target section — test6744's own request_config. */
const FRAME_TARGET = seed('rsc', 1242);
const MAIN_TARGET = 'test6810';

const MAIN_SEED = [
	{ id: 1, type: 'dd151', section_id: '1', section_tipo: MAIN_TARGET, from_component_tipo: MAIN },
	{ id: 2, type: 'dd151', section_id: '2', section_tipo: MAIN_TARGET, from_component_tipo: MAIN },
	{ id: 3, type: 'dd151', section_id: '3', section_tipo: MAIN_TARGET, from_component_tipo: MAIN },
];

let twin = 0;
let TWIN_TABLE = '';
let TARGET_TABLE = '';
let tsContext: Record<string, unknown>;
/** Every record this file made in the frame target — swept in afterAll. */
const created = new Set<number>();
/** The frame target's ids before this file ran: afterAll sweeps back to exactly these. */
let targetBefore = new Set<number>();

function frameSave(idKey: number, changedData: Record<string, unknown>[]): Rqo {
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
				main_component_tipo: MAIN,
				id_key: idKey,
			},
		},
		data: {
			section_id: String(twin),
			section_tipo: HOST_SECTION,
			tipo: FRAME,
			lang: 'lg-nolan',
			from_component_tipo: FRAME,
			changed_data: changedData,
		},
	} as unknown as Rqo;
}

const addNewFrame = { action: 'add_new_element', id: null, value: FRAME_TARGET };

async function dispatch(rqo: Rqo) {
	const answer = await dispatchRqo(rqo, tsContext as never);
	const createdId = (answer.body as { data?: { created_section_id?: number } }).data
		?.created_section_id;
	if (typeof createdId === 'number') created.add(createdId);
	return answer;
}

async function storedFrames(): Promise<Record<string, unknown>[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$1 AS frames FROM ${TWIN_TABLE} WHERE section_tipo = $2 AND section_id = $3`,
		[FRAME, HOST_SECTION, twin],
	)) as { frames: Record<string, unknown>[] | null }[];
	return rows[0]?.frames ?? [];
}

/** The ids of every frame-target record, to see what a save created. */
async function targetIds(): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM ${TARGET_TABLE} WHERE section_tipo = $1 ORDER BY section_id`,
		[FRAME_TARGET],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

beforeAll(async () => {
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	tsContext = {
		requestId: 'dataframe_new_frame_one_save_test',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal: await resolvePrincipal(-1),
	};
	TWIN_TABLE = (await getMatrixTableFromTipo(HOST_SECTION)) ?? '';
	expect(TWIN_TABLE).toBe('matrix_test');
	TARGET_TABLE = (await getMatrixTableFromTipo(FRAME_TARGET)) ?? '';
	expect(TARGET_TABLE.startsWith('matrix')).toBe(true);
	targetBefore = new Set(await targetIds());
	twin = await createSectionRecord(HOST_SECTION, -1);
	await sql.unsafe(
		`UPDATE ${TWIN_TABLE} SET relation = COALESCE(relation, '{}'::jsonb)
			|| jsonb_build_object($1::text, $2::text::jsonb)
		 WHERE section_tipo = $3 AND section_id = $4`,
		[MAIN, JSON.stringify(MAIN_SEED), HOST_SECTION, twin],
	);
}, 60000);

afterAll(async () => {
	// a record the answer never named (the regression this file catches: a
	// refused save that still created one) is swept too
	for (const id of await targetIds()) if (!targetBefore.has(id)) created.add(id);
	for (const id of created) {
		await sql.unsafe(`DELETE FROM ${TARGET_TABLE} WHERE section_tipo = $1 AND section_id = $2`, [
			FRAME_TARGET,
			id,
		]);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[FRAME_TARGET, id],
		);
		await sql.unsafe(
			`DELETE FROM matrix_activity
			 WHERE misc->'dd551'->0->'value'->>'section_tipo' = $1
			   AND misc->'dd551'->0->'value'->>'section_id' = $2`,
			[FRAME_TARGET, String(id)],
		);
	}
	if (twin === 0) return;
	await sql.unsafe(`DELETE FROM ${TWIN_TABLE} WHERE section_tipo = $1 AND section_id = $2`, [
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
	// zero residue: the frame target is back to what this file found
	expect(await targetIds()).toEqual([...targetBefore].sort((a, b) => a - b));
});

describe('a new frame is ONE save — record and pairing commit together (P1-3)', () => {
	test('1. the stored link IS the canonical frame, and the answer names the new record', async () => {
		const before = await targetIds();
		const answer = await dispatch(frameSave(1, [addNewFrame]));
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const newId = (answer.body as { data?: { created_section_id?: number } }).data
			?.created_section_id;
		expect(typeof newId).toBe('number');
		// exactly one record was born, and it is the one named
		expect((await targetIds()).filter((id) => !before.includes(id))).toEqual([newId as number]);
		const frame = (await storedFrames()).find((entry) => Number(entry.id_key) === 1);
		// toEqual: the server stamped the pairing — the client sent only the target tipo
		expect(frame).toEqual({
			id: expect.any(Number),
			type: 'dd490',
			id_key: 1,
			section_id: newId,
			section_tipo: FRAME_TARGET,
			from_component_tipo: FRAME,
			main_component_tipo: MAIN,
		});
		// the write and read predicates agree: the paired reader sees it
		expect(dataframeEntryMatches(frame as never, MAIN, 1, FRAME)).toBe(true);
	});

	// The create runs, THEN the next change of the same save is refused: both kinds
	// of refusal — a typed throw (a sort key out of range) and a returned one (a
	// sort whose locator no longer matches) — must take the new record with them.
	const laterRefusals: [string, Record<string, unknown>][] = [
		['a typed throw', { action: 'sort_data', value: null, source_key: 5, target_key: 0 }],
		[
			'a returned refusal',
			{
				action: 'sort_data',
				value: { section_id: 999999, section_tipo: FRAME_TARGET },
				source_key: 0,
				target_key: 0,
			},
		],
	];
	for (const [kind, refusedChange] of laterRefusals) {
		test(`2. ${kind} LATER in the same save leaves no record behind (one transaction)`, async () => {
			const before = await targetIds();
			const framesBefore = await storedFrames();
			const answer = await dispatch(frameSave(2, [addNewFrame, refusedChange]));
			expect(answer.status, JSON.stringify(answer.body)).toBeGreaterThanOrEqual(400);
			expect((answer.body as { ok?: boolean }).ok).toBe(false);
			expect(await targetIds()).toEqual(before);
			expect(await storedFrames()).toEqual(framesBefore);
		});
	}

	test('3. a refused caller context creates nothing', async () => {
		const before = await targetIds();
		const answer = await dispatch(frameSave(0, [addNewFrame]));
		expect((answer.body as { ok?: boolean }).ok).toBe(false);
		expect(await targetIds()).toEqual(before);
	});

	test('4. the new frame is never minted an id the same save names (P3-29)', async () => {
		const stored = await storedFrames();
		const named = Math.max(0, ...stored.map((entry) => Number(entry.id))) + 1;
		const answer = await dispatch(
			frameSave(3, [
				addNewFrame,
				{
					action: 'insert',
					id: null,
					value: { id: named, section_id: 500, section_tipo: FRAME_TARGET },
				},
			]),
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const forThree = (await storedFrames()).filter((entry) => Number(entry.id_key) === 3);
		expect(forThree.length).toBe(2);
		const ids = (await storedFrames()).map((entry) => Number(entry.id));
		expect(new Set(ids).size).toBe(ids.length);
		expect(forThree.find((entry) => Number(entry.section_id) === 500)?.id).toBe(named);
		expect(forThree.find((entry) => Number(entry.section_id) !== 500)?.id).not.toBe(named);
	});
});

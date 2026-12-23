/**
 * THE TM PREVIEW IS HISTORY, AND A TEMPORAL SOURCE ADDRESSES NO RECORD (RC deep
 * audit W1: RCX-018, RCX-019; src/core/section/read.ts resolveTmPreview +
 * readComponentData).
 *
 * RCX-018: a component get_data with `data_source:'tm'` + `matrix_id` served the
 * row's value as the requested component's — with no Time Machine grant
 * (SECTION_SPEC §7.4: history needs the time_machine_list grant, distinct from
 * the read grant) and for a row of ANY component of the record. Now the row
 * must be the requested component's own (its data tipo; a dataframe keeps its
 * main-row rule) and the principal must hold the ROW's section's
 * time_machine_list grant and the row component's value grant there (the
 * history read is the row's — a sibling-anchored dataframe slot asks them of
 * its main's section, review of 4325c76a47 S2); otherwise the empty preview.
 *
 * RCX-019: `is_temporal:true` exempts a source from the record gate because its
 * sentinel section_id "addresses no record" — but the TM preview and the
 * relation_index branch still used it as one. Now a temporal source carries no
 * record id into either: the preview answers empty, the index page is empty.
 *
 * Situation (zztmp, built and torn down here): X with fields A, B, a
 * time_machine_list node TML and a relation_index I; Y with portal P → X;
 * records X/1 (A, B), X/2 (A), Y/1 (P → X/1, an index locator dd96 — what I computes); one TM
 * row each for A and B of X/1, one for A of X/2.
 * Principals: READER (X, A — no TML), HISTORIAN (X, A, TML), FULL (everything).
 *
 * Mutants (all measured red): the whole RCX-018 check off → READER + both
 * cross-row legs; the grant check off → READER; the tipo match off → FULL's
 * cross-row leg (HISTORIAN's is held twice: it has no value grant on B); a
 * temporal source keeping its id → the temporal preview leg; the
 * relation_index temporal guard off → the index leg; the ADDRESS equality in
 * tmRowBelongsToRecord dropped (RCY-394 — the epoch fence alone admits a row of
 * ANOTHER living record of the section) → the X/2 leg. NOT discriminated HERE:
 * the row component's value grant (canReadTimeMachineValue) — with the tipo
 * match the row IS the requested component, whose read level the door already
 * demands. It bites on a dataframe preview of its main's row: held by
 * tm_preview_frame_as_of_native (c') — the NON-ADMIN sibling-slot legs (value
 * grant off → its NOMAIN leg red; grants judged at the request's section → its
 * HISTORIAN leg red).
 *
 * RDA-226: the history LIST answers for a frame as the preview does. M is a main of slot
 * F on X; SLOTONLY holds F and the history, not M. Mutant: models/portal.ts slotAsColumn
 * returning the record → the SLOTONLY leg.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dbTimestamp } from '../../src/core/db/db_timestamp.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { recordTimeMachine } from '../../src/core/db/time_machine.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import { readComponentData, readSection } from '../../src/core/section/read.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { asPrincipal, type Grant, profileIdentities } from '../helpers/profile_identities.ts';

const TLD = 'zztmp';
const X = `${TLD}1`;
const A = `${TLD}2`;
const B = `${TLD}3`;
const TML = `${TLD}4`;
const Y = `${TLD}5`;
const P = `${TLD}6`;
const I = `${TLD}7`;
const M = `${TLD}8`;
const F = `${TLD}9`;
const NOLAN = 'lg-nolan';
const A_PAST = 'zztmp alpha past';
const B_PAST = 'zztmp beta past';
const OTHER_PAST = 'zztmp alpha of X2 past';

const SECTION_NODE = { model: 'section', parent: 'dd14', relations: [{ tipo: 'test24' }] };

const SITUATION = situation({
	name: 'tm preview grant + temporal address',
	tld: TLD,
	nodes: [
		{ tipo: X, ...SECTION_NODE },
		{ tipo: A, parent: X, model: 'component_input_text' },
		{ tipo: B, parent: X, model: 'component_input_text' },
		{ tipo: TML, parent: X, model: 'time_machine_list' },
		{ tipo: I, parent: X, model: 'component_relation_index' },
		{ tipo: M, parent: X, model: 'component_input_text', properties: { has_dataframe: true } },
		{
			tipo: F,
			parent: M,
			model: 'component_dataframe',
			properties: {
				source: {
					request_config: [{ sqo: { section_tipo: [{ source: 'section', value: [Y] }] } }],
				},
			},
		},
		{ tipo: Y, ...SECTION_NODE },
		{
			tipo: P,
			parent: Y,
			model: 'component_portal',
			properties: {
				source: {
					request_config: [{ sqo: { section_tipo: [{ source: 'section', value: [X] }] } }],
				},
			},
		},
	],
	records: [
		{
			section_tipo: X,
			section_id: 1,
			columns: {
				string: {
					[A]: [{ id: 1, lang: NOLAN, value: 'zztmp alpha now' }],
					[B]: [{ id: 1, lang: NOLAN, value: 'zztmp beta now' }],
				},
			},
		},
		{
			section_tipo: X,
			section_id: 2,
			columns: { string: { [A]: [{ id: 1, lang: NOLAN, value: 'zztmp alpha of X2 now' }] } },
		},
		{
			section_tipo: Y,
			section_id: 1,
			columns: {
				relation: {
					[P]: [{ id: 1, type: 'dd96', section_tipo: X, section_id: 1, from_component_tipo: P }],
				},
			},
		},
	],
});

const READ_X: Grant[] = [
	[X, X, 1],
	[X, A, 1],
];
const SLOT_HISTORY: Grant[] = [
	[X, X, 1],
	[X, TML, 1],
	[X, F, 1],
	[Y, Y, 1],
];
const PROJECT = 945321;
const IDENTITIES = profileIdentities('tm_preview_grant_native', {
	reader: { userId: 945301, project: PROJECT, grants: READ_X },
	historian: { userId: 945302, project: PROJECT, grants: [...READ_X, [X, TML, 1]] },
	full: {
		userId: 945303,
		project: PROJECT,
		grants: [...READ_X, [X, TML, 1], [X, B, 1], [X, I, 1], [Y, Y, 1], [Y, P, 1]],
	},
	slotonly: { userId: 945304, project: PROJECT, grants: [...SLOT_HISTORY] },
	mainandslot: { userId: 945305, project: PROJECT, grants: [...SLOT_HISTORY, [X, M, 1]] },
});
type Who = 'reader' | 'historian' | 'full' | 'slotonly' | 'mainandslot';

let principals: Record<Who, Principal>;
const rowOf = {} as Record<'a' | 'b' | 'other', number>;

async function newestRow(tipo: string, sectionId = 1): Promise<number> {
	const rows = (await sql.unsafe(
		'SELECT max(id)::int AS id FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $3 AND tipo = $2',
		[X, tipo, sectionId],
	)) as { id: number }[];
	return rows[0]?.id ?? Number.NaN;
}

beforeAll(async () => {
	await assertTestDatabase('tm_preview_grant_native');
	await ensureSituation(SITUATION);
	principals = await IDENTITIES.install();
	for (const [tipo, value, sectionId] of [
		[A, A_PAST, 1],
		[B, B_PAST, 1],
		[A, OTHER_PAST, 2],
	] as const) {
		await recordTimeMachine(
			{
				sectionTipo: X,
				sectionId,
				componentTipo: tipo,
				lang: NOLAN,
				userId: 945303,
				data: [{ id: 1, lang: NOLAN, value }],
			},
			dbTimestamp(),
		);
	}
	await recordTimeMachine(
		{
			sectionTipo: X,
			sectionId: 1,
			componentTipo: M,
			lang: NOLAN,
			userId: 945303,
			data: [
				{ id: 1, lang: NOLAN, value: 'zztmp framed past' },
				{
					id: 1,
					type: 'dd490',
					section_tipo: Y,
					section_id: 1,
					from_component_tipo: F,
					main_component_tipo: M,
					id_key: 1,
				},
			],
		},
		dbTimestamp(),
	);
	rowOf.a = await newestRow(A);
	rowOf.b = await newestRow(B);
	rowOf.other = await newestRow(A, 2);
}, 60000);

afterAll(async () => {
	// The marker FIRST: afterAll runs even when beforeAll refused (review S3 #4).
	await assertTestDatabase('tm_preview_grant_native.afterAll');
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1', [X]);
	await IDENTITIES.sweep();
	expect(await dropSituation(SITUATION)).toBe(0);
}, 60000);

/** A get_data of `tipo` on X/1 as `who`; the emitted data as text. */
async function getData(who: Who, tipo: string, model: string, extra: Record<string, unknown>) {
	const principal = principals[who];
	const rqo = {
		action: 'read',
		source: {
			action: 'get_data',
			tipo,
			model,
			section_tipo: X,
			section_id: 1,
			mode: 'edit',
			lang: NOLAN,
			...extra,
		},
	};
	const items = await asPrincipal(principal, () =>
		runWithRequestLangs({ applicationLang: 'lg-eng', dataLang: 'lg-eng' }, () =>
			readComponentData(rqo as never),
		),
	);
	return JSON.stringify(items);
}

const preview = (who: Who, tipo: string, row: number, extra: Record<string, unknown> = {}) =>
	getData(who, tipo, 'component_input_text', { data_source: 'tm', matrix_id: row, ...extra });

describe("RCX-018: the preview is the component's own history, behind the TM grant", () => {
	test("control: HISTORIAN previews A's row as A", async () => {
		expect(await preview('historian', A, rowOf.a)).toContain(A_PAST);
	});

	test('READER (read grant, no time_machine_list grant) previews nothing', async () => {
		expect(await preview('reader', A, rowOf.a)).not.toContain(A_PAST);
	});

	for (const who of ['historian', 'full'] as const) {
		test(`${who}: B's row requested as A previews nothing`, async () => {
			expect(await preview(who, A, rowOf.b)).not.toContain(B_PAST);
		});
	}

	// RCY-394: the address half of the record identity — a row of ANOTHER living
	// record of the same section (same tipo, both generations alive) under X/1's name
	test("control: FULL previews X/2's own row at X/2", async () => {
		expect(await preview('full', A, rowOf.other, { section_id: 2 })).toContain(OTHER_PAST);
	});

	test("FULL: X/2's row requested on X/1 previews nothing", async () => {
		expect(await preview('full', A, rowOf.other)).not.toContain(OTHER_PAST);
	});
});

describe('RCX-019: a temporal source addresses no record', () => {
	test("control: FULL reads I's inverse page of X/1", async () => {
		expect(await getData('full', I, 'component_relation_index', {})).toContain(Y);
	});

	test('a temporal TM preview serves nothing', async () => {
		expect(await preview('full', A, rowOf.a, { is_temporal: true })).not.toContain(A_PAST);
	});

	test('a temporal relation_index read serves no inverse page', async () => {
		expect(
			await getData('full', I, 'component_relation_index', { is_temporal: true }),
		).not.toContain(Y);
	});
});

describe('RDA-226: a listed history row serves a frame to its main’s reader', () => {
	/** The mains of the frames the history list of X/1 shows under F. */
	const listedMains = async (who: Who) => {
		const principal = principals[who];
		const { data } = await asPrincipal(principal, () =>
			runWithRequestLangs({ applicationLang: 'lg-eng', dataLang: 'lg-eng' }, () =>
				readSection(
					{
						action: 'read',
						source: { action: 'search', model: 'section', tipo: 'dd15', section_tipo: 'dd15' },
						sqo: {
							section_tipo: ['dd15'],
							mode: 'tm',
							limit: 10,
							filter_by_locators: [{ section_tipo: X, section_id: 1 }],
						},
						show: { ddo_map: [{ tipo: F, section_tipo: 'dd15' }] },
					} as never,
					principal,
				),
			),
		);
		return (data as { tipo?: string; entries?: { main_component_tipo?: string }[] }[])
			.filter((item) => item.tipo === F)
			.flatMap((item) => item.entries ?? [])
			.map((entry) => entry.main_component_tipo);
	};

	test('control: who reads the main and the slot sees the frame of the row', async () => {
		expect(await listedMains('mainandslot')).toEqual([M]);
	});

	test('SLOTONLY (main at 0) sees none', async () => {
		expect(await listedMains('slotonly')).toEqual([]);
	});
});

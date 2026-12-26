/**
 * get_indexation_grid — a TOP-LEVEL text_area column is judged like any column
 * (WC-2026-12-06-indexation-grid-column-gate addendum; review 4 of ab052a0e6f
 * S3 #2/#4: the removed exemption had no leg).
 *
 * gridColumnReadable used to wave every `component_text_area` in
 * `indexation_list` mode through the column gate, on the theory that it is the
 * row's tagged quote (already judged by withholdUnquotableRows). A row map may
 * also carry a text_area that is NOT the tagged quote — the group top's own
 * text. It is now a plain column: unreadable ⇒ DROPPED (as in the section
 * read), the row still served.
 *
 * Situation (zzigt, built and torn down here): top section T (zzigt1) whose
 * indexation_list (zzigt5) row map is [code zzigt2, text_area zzigt3], with a
 * projects filter zzigt4; ONE indexing record test3/945731 quoting its rsc36
 * transcription, indexed to GRID_TERM with section_top T/1. Two personas,
 * identical but for T.zzigt3: CONTROL = 1, TEXT_COLUMN_DENIED = 0.
 *
 *   control             → the row (code ZZIGT-1) + the zzigt3 cell, nothing withheld
 *   TEXT_COLUMN_DENIED  → the row (code ZZIGT-1), NO zzigt3 cell, nothing withheld
 *
 * Mutant: the exemption line restored in gridColumnReadable → the zzigt3 cell
 * reaches textAreaIndexationCell, whose quote gate refuses it and WITHHOLDS the
 * whole row (withheld_rows 1, no code) → the denied leg is red.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type ApiRequestContext, dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { profileIdentities } from '../helpers/profile_identities.ts';
import { GRID_TERM } from '../helpers/terms_grid_door_fixture.ts';

const TLD = 'zzigt';
const TOP = `${TLD}1`;
const CODE = `${TLD}2`;
const TEXT_COLUMN = `${TLD}3`;
const TOP_FILTER = `${TLD}4`;
const INDEXATION_LIST = `${TLD}5`;
const TOP_ID = 1;
const PROJECT = 945721;
const NOLAN = 'lg-nolan';
/** The top record's own zzigt3 text — the value the denied persona must never see. */
const TOP_OWN_TEXT = 'zzigt top own text';

/** The indexing record: a test3 row (the suite's real playground section). */
const ROW_SECTION = 'test3';
const ROW_FILTER = 'test101';
const ROW_ID = 945731;
const seed = <T extends string, N extends number>(tld: T, id: N): `${T}${N}` => `${tld}${id}`;
const ROW_TEXT_AREA = seed('rsc', 36);
const ROW_INDEX = seed('rsc', 860);

/** component_alias of CODE: stores nothing under its own tipo (WC-020). */
const CODE_ALIAS = `${TLD}90`;

/** One column per flat family whose items hold no `value` text (RDA-1351, RDA-1396). */
const IRI = `${TLD}6`;
const MAP = `${TLD}7`;
const JSON_COLUMN = `${TLD}8`;
const INFO = `${TLD}9`;
const FAMILY_MODELS: Record<string, string> = {
	[IRI]: 'component_iri',
	[MAP]: 'component_geolocation',
	[JSON_COLUMN]: 'component_json',
	[INFO]: 'component_info',
};
const FAMILY_COLUMNS = Object.keys(FAMILY_MODELS);

const SITUATION = situation({
	name: 'indexation grid top-level text_area column',
	tld: TLD,
	nodes: [
		{ tipo: TOP, model: 'section', parent: 'dd14', relations: [{ tipo: 'test24' }] },
		{ tipo: CODE, parent: TOP, model: 'component_input_text' },
		{ tipo: TEXT_COLUMN, parent: TOP, model: 'component_text_area' },
		{
			tipo: CODE_ALIAS,
			parent: TOP,
			model: 'component_alias',
			properties: { alias_of: CODE },
		},
		{ tipo: TOP_FILTER, parent: TOP, model: 'component_filter' },
		...FAMILY_COLUMNS.map((tipo) => ({
			tipo,
			parent: TOP,
			model: FAMILY_MODELS[tipo] as string,
			...(tipo === INFO && {
				properties: {
					widgets: [
						{
							ipo: [{ output: [{ id: 'main', label: 'Main' }] }],
							path: '/test/test_info',
							widget_name: 'test_info',
						},
					],
				},
			}),
		})),
		{
			tipo: INDEXATION_LIST,
			parent: TOP,
			model: 'indexation_list',
			properties: {
				row: {
					show: {
						ddo_map: [
							{ tipo: CODE, section_tipo: TOP, parent: TOP },
							{ tipo: TEXT_COLUMN, section_tipo: TOP, parent: TOP },
							{ tipo: CODE_ALIAS, section_tipo: TOP, parent: TOP },
							...FAMILY_COLUMNS.map((tipo) => ({ tipo, section_tipo: TOP, parent: TOP })),
						],
					},
				},
			},
		},
	],
	records: [
		{
			section_tipo: TOP,
			section_id: TOP_ID,
			columns: {
				string: {
					[CODE]: [{ id: 1, lang: NOLAN, value: 'ZZIGT-1' }],
					[TEXT_COLUMN]: [{ id: 1, lang: 'lg-spa', value: `<p>${TOP_OWN_TEXT}</p>` }],
				},
				iri: { [IRI]: [{ id: 1, iri: 'https://example.org/zzigt' }] },
				geo: { [MAP]: [{ id: 1, lat: 41.5, lon: 2.25, zoom: 9 }] },
				misc: { [JSON_COLUMN]: [{ id: 1, value: { zzigt_key: 'zzigt json' } }] },
				relation: {
					[TOP_FILTER]: [
						{
							id: 1,
							type: 'dd151',
							section_tipo: 'dd153',
							section_id: PROJECT,
							from_component_tipo: TOP_FILTER,
						},
					],
				},
			},
		},
	],
});

const BASE_GRANTS: [string, string, number][] = [
	[GRID_TERM.section_tipo, GRID_TERM.section_tipo, 1],
	[ROW_SECTION, ROW_SECTION, 1],
	[ROW_SECTION, ROW_FILTER, 1],
	[ROW_SECTION, ROW_TEXT_AREA, 1],
	[TOP, TOP, 1],
	[TOP, CODE, 1],
	[TOP, CODE_ALIAS, 1],
	[TOP, TOP_FILTER, 1],
	...FAMILY_COLUMNS.map((tipo): [string, string, number] => [TOP, tipo, 1]),
];
const IDENTITIES = profileIdentities('indexation_grid_text_area_column_native', {
	control: { userId: 945701, project: PROJECT, grants: [...BASE_GRANTS, [TOP, TEXT_COLUMN, 1]] },
	textColumnDenied: {
		userId: 945702,
		project: PROJECT,
		grants: [...BASE_GRANTS, [TOP, TEXT_COLUMN, 0]],
	},
});

let control: Principal;
let textColumnDenied: Principal;

/** The indexing row: its tagged rsc36 quote + the dd96 index locator (section_top = T/1). */
async function insertIndexingRecord(): Promise<void> {
	const relation = {
		[ROW_FILTER]: [
			{
				id: 1,
				type: 'dd151',
				section_tipo: 'dd153',
				section_id: PROJECT,
				from_component_tipo: ROW_FILTER,
			},
		],
		[ROW_INDEX]: [
			{
				id: 1,
				type: 'dd96',
				tag_id: '1',
				section_id: String(GRID_TERM.section_id),
				section_tipo: GRID_TERM.section_tipo,
				section_top_id: String(TOP_ID),
				section_top_tipo: TOP,
				tag_component_tipo: ROW_TEXT_AREA,
				from_component_tipo: ROW_INDEX,
			},
		],
	};
	const string = {
		[ROW_TEXT_AREA]: [
			{
				id: 1,
				lang: 'lg-spa',
				value:
					'<p>Antes [index-n-1-zzigt-data::data]fragmento zzigt indexado[/index-n-1-zzigt-data::data] despu&eacute;s</p>',
			},
		],
	};
	await sql.unsafe(
		`INSERT INTO matrix_test (section_tipo, section_id, string, relation)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[ROW_SECTION, ROW_ID, encodeForJsonb(string), encodeForJsonb(relation)],
	);
}

async function removeIndexingRecord(): Promise<void> {
	await sql.unsafe('DELETE FROM matrix_test WHERE section_tipo = $1 AND section_id = $2', [
		ROW_SECTION,
		ROW_ID,
	]);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2', [
		ROW_SECTION,
		ROW_ID,
	]);
}

function contextFor(principal: Principal): ApiRequestContext {
	return {
		requestId: 'indexation-grid-text-area-column',
		clientIp: '127.0.0.1',
		session: {
			userId: principal.userId,
			username: `user_${principal.userId}`,
			isGlobalAdmin: principal.isGlobalAdmin,
			csrfToken: 'tok',
			applicationLang: null,
			dataLang: null,
		},
		csrfCandidate: 'tok',
		principal,
	} as unknown as ApiRequestContext;
}

interface GridBody {
	ok: boolean;
	data: unknown[];
	withheld_rows?: number;
}

/** The exact rqo the client builds (ts_object.js show_indexations). */
async function gridOutcome(principal: Principal) {
	const source = {
		section_tipo: GRID_TERM.section_tipo,
		section_id: String(GRID_TERM.section_id),
		tipo: 'hierarchy40',
	};
	return await runWithRequestLangs({ applicationLang: 'lg-spa', dataLang: 'lg-spa' }, () =>
		dispatchRqo(
			{
				action: 'get_indexation_grid',
				dd_api: 'dd_core_api',
				prevent_lock: true,
				source: { ...source, value: null },
				sqo: {
					mode: 'related',
					section_tipo: ['all'],
					total: null,
					limit: 200,
					offset: 0,
					filter_by_locators: [source],
				},
			} as unknown as Rqo,
			contextFor(principal),
		),
	);
}

async function grid(principal: Principal): Promise<GridBody> {
	const outcome = await gridOutcome(principal);
	expect(outcome.status).toBe(200);
	const body = outcome.body as unknown as GridBody;
	expect(body.ok).toBe(true);
	return body;
}

beforeAll(async () => {
	await assertTestDatabase('indexation_grid_text_area_column_native');
	await removeIndexingRecord();
	await ensureSituation(SITUATION);
	await insertIndexingRecord();
	({ control, textColumnDenied } = await IDENTITIES.install());
}, 60000);

afterAll(async () => {
	await assertTestDatabase('indexation_grid_text_area_column_native');
	try {
		await IDENTITIES.sweep();
	} finally {
		try {
			await removeIndexingRecord();
		} finally {
			expect(await dropSituation(SITUATION)).toBe(0);
		}
	}
}, 60000);

describe('get_indexation_grid — a top-level text_area that is NOT the tagged quote is a plain column', () => {
	test('control: the row (its code) and the zzigt3 column, nothing withheld', async () => {
		const body = await grid(control);
		const json = JSON.stringify(body.data);
		expect(json).toContain('ZZIGT-1');
		expect(json).toContain(`${TOP}_${TEXT_COLUMN}`);
		expect(json).toContain(TOP_OWN_TEXT); // the column's VALUE, not only its id
		expect(body.withheld_rows ?? 0).toBe(0);
	});

	test('an alias column shows its target’s value, under its own id (RDA-665)', async () => {
		const json = JSON.stringify((await grid(control)).data);
		expect(json).toContain(`${TOP}_${CODE_ALIAS}`);
		expect(json.split('ZZIGT-1').length - 1).toBe(2); // the code column and its alias
	});

	test('TEXT_COLUMN_DENIED: the row is served, the zzigt3 column dropped, nothing withheld', async () => {
		const body = await grid(textColumnDenied);
		const json = JSON.stringify(body.data);
		expect(json).toContain('ZZIGT-1');
		expect(json).not.toContain(`${TOP}_${TEXT_COLUMN}`);
		expect(json).not.toContain(TOP_OWN_TEXT); // nor its value, under any other key
		expect(body.withheld_rows ?? 0).toBe(0);
	});
});

describe('get_indexation_grid — a column of any flat family shows its value (RDA-1351, RDA-1396)', () => {
	/** The cell of one top column, wherever the grid nests it. */
	function cellOf(node: unknown, column: string): Record<string, unknown> | undefined {
		if (node === null || typeof node !== 'object') return undefined;
		const own = node as { type?: unknown; ar_columns_obj?: { id?: unknown }[] };
		if (own.type === 'column' && own.ar_columns_obj?.[0]?.id === `${TOP}_${column}`) {
			return node as Record<string, unknown>;
		}
		for (const child of Object.values(node)) {
			const found = cellOf(child, column);
			if (found !== undefined) return found;
		}
		return undefined;
	}

	test('an iri its address, a map and a JSON value their JSON text, a widget its live output', async () => {
		const { data } = await grid(control);
		const textOf = (column: string) => cellOf(data, column)?.value as string[];
		expect(textOf(IRI)).toEqual(['https://example.org/zzigt']);
		expect(textOf(MAP).map((text) => JSON.parse(text))).toEqual([
			{ id: 1, lat: 41.5, lon: 2.25, zoom: 9 },
		]);
		expect(textOf(JSON_COLUMN).map((text) => JSON.parse(text))).toEqual([
			{ id: 1, value: { zzigt_key: 'zzigt json' } },
		]);
		expect(textOf(INFO)).toEqual([`test_info widget value for section ${TOP} - ${TOP_ID}`]);
	});

	test('a model with no flat form is refused, never a blank column', async () => {
		const setModel = async (model: string) => {
			await sql.unsafe('UPDATE dd_ontology SET model = $1 WHERE tipo = $2', [model, IRI]);
			clearOntologyDerivedCaches();
		};
		await setModel('component_not_of_this_version');
		try {
			const { status, body } = await gridOutcome(control);
			const { error } = body as { error?: { code?: string } };
			expect({ status, code: error?.code }).toEqual({
				status: 503,
				code: 'engine.uncovered_scope',
			});
		} finally {
			await setModel(FAMILY_MODELS[IRI] as string);
		}
	});
});

/**
 * RCY-290 (server half) — a component_geolocation layer id is an IDENTIFIER,
 * judged at the one save door every writer meets.
 *
 * THE DEFECT. `lib_data[].layer_id` is record data the map client files a
 * layer's features under AND shows as the layer's name in Leaflet's layer
 * control, which writes the name as markup. The geo_entry item gate judged only
 * `sources` / `legend`; any editor could store `layer_id: '<iframe …>'` through a
 * plain save (or a CSV/JSON import cell: the conform step only asks that the id
 * be present), and every viewer's map parsed it.
 *
 * THE LAW (src/core/geo/entry_gate.ts, header step 5): a layer id is a
 * non-negative integer or its decimal-digit string; anything else is refused
 * `request.invalid_data`, the save rolls back, nothing is stored. The refusal
 * names the position, never the value.
 *
 *   P. PURE: markup / word / float / negative / object / absent → refused; 1, 0
 *      and '2' accepted; the reason does not echo the value; a layer stored
 *      byte-identical is trusted (a legacy odd id does not lock the component),
 *      an edited one is judged.
 *   L. THE TRUSTED SET is canonicalized at most once per run: N vs 4N refusable
 *      layers read the stored ones 4x, not 16x (RCZ-050; mutant: a scan of the
 *      stored layers per incoming one); a well-formed save reads none.
 *   (NOT the history doors — TM restore / revert / archive / duplicate copy
 *   stored bytes by design; WC entry.)
 *   S. THE SAVE DOOR (test3 / test100, a fresh record): a markup layer id is
 *      refused and the record stores nothing; an integer id saves (control).
 *   I. THE IMPORT: the conform step lets the markup cell through, the save door
 *      it feeds refuses it.
 *
 * MUTANT (red here, recorded in the commit): gateLayerIds answering pass for
 * every value → P, S and I red.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { gateGeoEntries } from '../../src/core/geo/entry_gate.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { conformImportData } from '../../src/core/tools/import_data.ts';
import { sweepActivityRows } from '../helpers/activity_rows.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const GEO = 'test100'; // component_geolocation (not translatable, monovalue)
const USER_ID = -1;
const ROOT: Principal = { userId: USER_ID, isGlobalAdmin: true, isDeveloper: true };
const MARKUP = '<iframe src="/x"></iframe><b style="position:fixed">';

const created: number[] = [];

const layer = (layerId: unknown) => ({
	layer_id: layerId,
	layer_data: { type: 'FeatureCollection', features: [] },
	user_layer_name: 'layer_1',
});
const entry = (layers: unknown[]) => ({
	lat: 41.38,
	lon: 2.17,
	zoom: 12,
	alt: 16,
	lib_data: layers,
});

async function gate(layers: unknown[], storedLayers: unknown[] = []): Promise<string | null> {
	let minted = 0;
	const mint = async (count: number) => Array.from({ length: count }, () => ++minted);
	const stored = storedLayers.length > 0 ? [entry(storedLayers)] : [];
	try {
		await gateGeoEntries([entry(layers)], stored, mint, { test: 'rcy290' });
		return null;
	} catch (error) {
		expect(error).toBeInstanceOf(DedaloError);
		expect((error as DedaloError).code).toBe('request.invalid_data');
		return (error as DedaloError).message;
	}
}

async function newRecord(): Promise<number> {
	const id = await createSectionRecord(SECTION, USER_ID);
	created.push(id);
	return id;
}

async function save(sectionId: number, value: unknown[]) {
	return saveComponentData({
		componentTipo: GEO,
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		userId: USER_ID,
		principal: ROOT,
		changedData: [{ action: 'set_data', id: null, value }] as never,
	});
}

async function storedGeo(sectionId: number): Promise<unknown> {
	const rows = (await sql.unsafe(
		`SELECT geo->$3 AS value FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, GEO],
	)) as { value: unknown }[];
	return rows[0]?.value ?? null;
}

async function refusedCode(run: () => Promise<unknown>): Promise<string | null> {
	try {
		await run();
		return null;
	} catch (error) {
		return error instanceof DedaloError ? error.code : String(error);
	}
}

beforeAll(async () => {
	await assertTestDatabase('geo_layer_id_gate_native');
});

afterAll(async () => {
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
	await sweepActivityRows(SECTION, created);
});

describe('L. the trusted set is built once (RCZ-050)', () => {
	/** N odd-id layers, stored and sent back unchanged; how often a stored layer was read. */
	async function storedReads(count: number): Promise<number> {
		let reads = 0;
		const odd = (i: number) => layer(`road-${i}`);
		const counted = Array.from({ length: count }, (_, i) =>
			Object.defineProperty({ ...odd(i) }, 'layer_id', {
				enumerable: true,
				get: () => {
					reads++;
					return `road-${i}`;
				},
			}),
		);
		expect(
			await gate(
				Array.from({ length: count }, (_, i) => odd(i)),
				counted,
			),
		).toBeNull();
		return reads;
	}

	test('N vs 4N refusable layers against as many stored: the stored reads grow 4x, never 16x', async () => {
		const few = await storedReads(50);
		const many = await storedReads(200);
		expect(few).toBeGreaterThanOrEqual(50); // the trusted set was really consulted
		expect(many).toBe(4 * few);
	});

	test('a well-formed save reads no stored layer at all (its GeoJSON may be large, under the row lock)', async () => {
		let reads = 0;
		const stored = Object.defineProperty({ ...layer(1) }, 'layer_data', {
			enumerable: true,
			get: () => ++reads,
		});
		expect(await gate([layer(1), layer(2)], [stored])).toBeNull();
		expect(reads).toBe(0);
	});

	test('a component storing more layers than a call may take arguments is still gated', async () => {
		const stored = Array.from({ length: 300_000 }, () => layer(1));
		expect(await gate([layer('odd')], stored)).toContain('lib_data[0].layer_id');
	}, 60_000);
});

describe('P. the layer id law (pure)', () => {
	test('anything but a non-negative integer (or its digit string) is refused', async () => {
		for (const bad of [MARKUP, 'roads', 1.5, -1, { id: 1 }, undefined, '1e3', ' 1']) {
			expect(await gate([layer(bad)]), JSON.stringify(bad)).not.toBeNull();
		}
		// a non-object layer is refused too, and the position is named
		expect(await gate([layer(1), 'x'])).toContain('lib_data[1].layer_id');
	});

	test('integers and digit strings pass; the reason never echoes the value', async () => {
		expect(await gate([layer(1), layer(0), layer('2')])).toBeNull();
		expect(await gate([])).toBeNull();
		const reason = (await gate([layer(MARKUP)])) ?? '';
		expect(reason).toContain('lib_data[0].layer_id');
		expect(reason).not.toContain('iframe');
	});

	test('a layer stored byte-identical is trusted (a legacy record stays editable); an edit of it is judged', async () => {
		const legacy = layer(null);
		expect(await gate([legacy, layer(1)], [legacy])).toBeNull();
		expect(await gate([{ ...legacy, user_layer_name: 'renamed' }], [legacy])).not.toBeNull();
		expect(await gate([layer(MARKUP)], [legacy])).not.toBeNull();
	});
});

describe('S/I. every writer meets the law at the save door', () => {
	test('S. a markup layer id is refused and nothing is stored; an integer id saves', async () => {
		const host = await newRecord();
		expect(await refusedCode(() => save(host, [entry([layer(MARKUP)])]))).toBe(
			'request.invalid_data',
		);
		expect(await storedGeo(host)).toBeNull();

		const outcome = await save(host, [entry([layer(1)])]);
		expect(outcome.ok).toBe(true);
		const stored = (await storedGeo(host)) as { lib_data: { layer_id: unknown }[] }[];
		expect(stored[0]?.lib_data[0]?.layer_id).toBe(1);
	}, 60000);

	test('I. the import conform lets the cell through; the save it feeds refuses it', async () => {
		const host = await newRecord();
		const conformed = await conformImportData({
			model: 'component_geolocation',
			importValue: JSON.stringify([entry([layer(MARKUP)])]),
			columnName: GEO,
			sectionTipo: SECTION,
			sectionId: host,
			componentTipo: GEO,
			lang: 'lg-nolan',
		});
		expect(conformed.errors).toEqual([]);
		// floor: the conform DID produce the cell (an empty conform has no errors either)
		expect(conformed.result as unknown[]).toHaveLength(1);
		expect(await refusedCode(() => save(host, conformed.result as unknown[]))).toBe(
			'request.invalid_data',
		);
		expect(await storedGeo(host)).toBeNull();
	}, 60000);
});

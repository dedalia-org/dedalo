/**
 * RCD-43 — save_order's dd_ontology mirror (ontology_write.ts
 * syncOrderToDdOntology) obeys the projection ADDRESSING RULE (INV-A): only a
 * governed record `<tld>0/<id>` addresses the node `<tld><id>`. A thesaurus
 * record `<tld>1/<id>` (e.g. `es1/3`, a term of the Spain hierarchy) composes
 * the SAME string `<tld><id>` (`es3`) as an ontology node — and the vendored
 * `es0/3`, `es0/5` nodes have dd_ontology parent `es1`, which is what the
 * thesaurus root `es1/1` composes too. Before the fix, reordering the Spain
 * root's children overwrote those ontology nodes' order_number.
 *
 * Situation: scratch dd_ontology rows of the unique tld `zzomx` (no matrix
 * record needed — the mirror reads only addresses and dd_ontology), swept
 * after. Suite DB only.
 *
 * A  thesaurus children `zzomx1/3,5` under `zzomx1/1` → nothing written
 *    (nodes zzomx3/zzomx5, parent zzomx1, keep their order).
 * B  an ontology parent with thesaurus children (`zzomx0/1` + `zzomx1/3`) → nothing.
 * C  thesaurus parent with ontology children (`zzomx1/1` + `zzomx0/3`) → nothing.
 * D  control: ontology children `zzomx0/3,5` under `zzomx0/1` → both mirrored.
 *
 * RCX-262 — who and when:
 * E  a NON-developer global admin's reorder mirrors nothing (the projection's
 *    developer-only law; the node stays `stale` drift for tool_ontology).
 * F  the mirror takes the tld's PROJECTION LOCK: while a re-derive holds it,
 *    the mirror waits, and writes only once it is released.
 *
 * G (THE DOOR, ts_api saveOrder — review fold): a real `<tld>0` thesaurus
 *    situation (`zzomd0`, term/parent/children/order/section_map; records
 *    30 ← 31, 32; dd_ontology nodes zzomd30/31/32). A non-developer global
 *    admin is refused at the door (a `<tld>0` section is developer-only, so
 *    E's in-mirror check is the backstop); a developer's reorder mirrors; and while a re-derive holds the projection lock the
 *    door's records are NOT yet committed — the mirror rides the tree
 *    transaction (a post-commit mirror would leave them committed while it waits).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	type DdOntologyNode,
	deleteDdOntologyNode,
	deleteTldNodes,
	lockOntologyProjection,
	readDdOntologyRow,
	upsertDdOntologyNode,
} from '../../src/core/db/dd_ontology.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { syncOrderToDdOntology } from '../../src/core/ontology/ontology_write.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { addParent } from '../../src/core/relations/parent.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { saveOrder } from '../../src/core/ts_object/ts_api.ts';

const TLD = 'zzomx';
const ONTOLOGY_SECTION = `${TLD}0`; // the governed node section
const THESAURUS_SECTION = `${TLD}1`; // a thesaurus section whose ids collide
const TIPOS = [`${TLD}1`, `${TLD}3`, `${TLD}5`];
const DEVELOPER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const ADMIN: Principal = { userId: 958899, isGlobalAdmin: true, isDeveloper: false };

function node(tipo: string, parent: string | null, order: number): DdOntologyNode {
	return {
		tipo,
		parent,
		term: null,
		model: 'section',
		order_number: order,
		relations: null,
		tld: TLD,
		properties: null,
		model_tipo: null,
		is_model: false,
		is_translatable: false,
		is_main: false,
		propiedades: null,
		machine_name: null,
		use_machine_name: false,
	};
}

async function seed(): Promise<void> {
	await upsertDdOntologyNode(node(`${TLD}1`, null, 1));
	await upsertDdOntologyNode(node(`${TLD}3`, `${TLD}1`, 1));
	await upsertDdOntologyNode(node(`${TLD}5`, `${TLD}1`, 2));
}

async function orderOf(tipo: string): Promise<number | null | undefined> {
	return (await readDdOntologyRow(tipo))?.order_number;
}

const reorder = (section: string) => [
	{ value: 2, locator: { section_tipo: section, section_id: 3 } },
	{ value: 1, locator: { section_tipo: section, section_id: 5 } },
];

async function sweep(): Promise<void> {
	await deleteTldNodes(TLD);
	for (const tipo of TIPOS) await deleteDdOntologyNode(tipo);
}

beforeAll(async () => {
	await assertTestDatabase('ontology_order_mirror_address_native');
	await sweep();
});

afterAll(sweep);

describe('RCD-43 save_order mirror writes only governed ontology node addresses', () => {
	test('A: thesaurus children under a thesaurus parent touch no ontology node', async () => {
		await seed();
		const updated = await syncOrderToDdOntology(
			reorder(THESAURUS_SECTION),
			THESAURUS_SECTION,
			1,
			DEVELOPER,
		);
		expect(updated).toBe(0);
		expect(await orderOf(`${TLD}3`)).toBe(1);
		expect(await orderOf(`${TLD}5`)).toBe(2);
	});

	test('B: thesaurus children under an ontology parent touch nothing', async () => {
		await seed();
		const updated = await syncOrderToDdOntology(
			reorder(THESAURUS_SECTION),
			ONTOLOGY_SECTION,
			1,
			DEVELOPER,
		);
		expect(updated).toBe(0);
		expect(await orderOf(`${TLD}3`)).toBe(1);
		expect(await orderOf(`${TLD}5`)).toBe(2);
	});

	test('C: ontology children under a thesaurus parent touch nothing', async () => {
		await seed();
		const updated = await syncOrderToDdOntology(
			reorder(ONTOLOGY_SECTION),
			THESAURUS_SECTION,
			1,
			DEVELOPER,
		);
		expect(updated).toBe(0);
		expect(await orderOf(`${TLD}3`)).toBe(1);
		expect(await orderOf(`${TLD}5`)).toBe(2);
	});

	test('D: control — ontology children under an ontology parent are mirrored', async () => {
		await seed();
		const updated = await syncOrderToDdOntology(
			reorder(ONTOLOGY_SECTION),
			ONTOLOGY_SECTION,
			1,
			DEVELOPER,
		);
		expect(updated).toBe(2);
		expect(await orderOf(`${TLD}3`)).toBe(2);
		expect(await orderOf(`${TLD}5`)).toBe(1);
	});

	test('E (RCX-262): a non-developer admin’s reorder mirrors nothing', async () => {
		await seed();
		const updated = await syncOrderToDdOntology(
			reorder(ONTOLOGY_SECTION),
			ONTOLOGY_SECTION,
			1,
			ADMIN,
		);
		expect(updated).toBe(0);
		expect(await orderOf(`${TLD}3`)).toBe(1);
		expect(await orderOf(`${TLD}5`)).toBe(2);
	});

	test('F (RCX-262): the mirror waits on the tld projection lock a re-derive holds', async () => {
		await seed();
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let locked: () => void = () => undefined;
		const lockTaken = new Promise<void>((resolve) => {
			locked = resolve;
		});
		const holder = withTransaction(async () => {
			await lockOntologyProjection([TLD]);
			locked();
			await held;
		});
		await lockTaken;
		let settled = false;
		const mirror = syncOrderToDdOntology(
			reorder(ONTOLOGY_SECTION),
			ONTOLOGY_SECTION,
			1,
			DEVELOPER,
		).then((updated) => {
			settled = true;
			return updated;
		});
		// observed while held, ASSERTED after the release: a red leg never leaves
		// the holder transaction (and its advisory lock) open
		let settledWhileHeld = true;
		let orderWhileHeld: unknown = null;
		try {
			await Bun.sleep(300);
			settledWhileHeld = settled;
			orderWhileHeld = await orderOf(`${TLD}3`);
		} finally {
			release();
			await holder;
		}
		expect(settledWhileHeld).toBe(false); // blocked behind the re-derive's lock
		expect(orderWhileHeld).toBe(1);
		expect(await mirror).toBe(2);
		expect(await orderOf(`${TLD}3`)).toBe(2);
	});
});

// ---------------------------------------------------------------------------
// G. the save_order DOOR (ts_api saveOrder) — who mirrors, and in which transaction
// ---------------------------------------------------------------------------

const DOOR_TLD = 'zzomd';
const DOOR_SECTION = `${DOOR_TLD}0`;
const DOOR_PARENT = `${DOOR_TLD}3`;
const DOOR_ORDER = `${DOOR_TLD}5`;
const ROOT_ID = 30;
const FIRST_ID = 31;
const SECOND_ID = 32;

function doorSelfConfig(term: string): Record<string, unknown> {
	return {
		source: {
			records_mode: 'list',
			request_config: [
				{
					sqo: { section_tipo: [{ source: 'self' }] },
					show: { ddo_map: [{ tipo: term, parent: 'self', section_tipo: 'self' }] },
				},
			],
		},
	};
}

const DOOR_SITUATION = situation({
	tld: DOOR_TLD,
	name: 'save_order dd_ontology mirror door (RCX-262)',
	nodes: [
		{ tipo: DOOR_SECTION, parent: 'test1', model: 'section', term: { 'lg-eng': 'zzomd nodes' } },
		{
			tipo: `${DOOR_TLD}2`,
			parent: DOOR_SECTION,
			model: 'component_input_text',
			is_translatable: true,
			order_number: 1,
		},
		{
			tipo: DOOR_PARENT,
			parent: DOOR_SECTION,
			model: 'component_relation_parent',
			relations: [{ tipo: `${DOOR_TLD}4` }],
			properties: doorSelfConfig(`${DOOR_TLD}2`),
			order_number: 2,
		},
		{
			tipo: `${DOOR_TLD}4`,
			parent: DOOR_SECTION,
			model: 'component_relation_children',
			relations: [{ tipo: DOOR_PARENT }],
			properties: doorSelfConfig(`${DOOR_TLD}2`),
			order_number: 3,
		},
		{ tipo: DOOR_ORDER, parent: DOOR_SECTION, model: 'component_number', order_number: 4 },
		{
			tipo: `${DOOR_TLD}6`,
			parent: DOOR_SECTION,
			model: 'section_map',
			order_number: 5,
			properties: {
				thesaurus: {
					term: `${DOOR_TLD}2`,
					parent: DOOR_PARENT,
					children: `${DOOR_TLD}4`,
					order: DOOR_ORDER,
				},
			},
		},
	] as never,
	records: [
		{ section_tipo: DOOR_SECTION, section_id: ROOT_ID, columns: {} },
		{ section_tipo: DOOR_SECTION, section_id: FIRST_ID, columns: {} },
		{ section_tipo: DOOR_SECTION, section_id: SECOND_ID, columns: {} },
	],
});

function doorNode(id: number, parent: string | null, order: number): DdOntologyNode {
	return { ...node(`${DOOR_TLD}${id}`, parent, order), tld: DOOR_TLD };
}

/** The record's stored order (the tree's own column), read COMMITTED from another connection. */
async function recordOrder(sectionId: number): Promise<unknown> {
	const table = (await getMatrixTableFromTipo(DOOR_SECTION)) as string;
	const record = await readMatrixRecord(table, DOOR_SECTION, sectionId);
	const numbers = (record?.columns.number ?? null) as Record<string, { value?: unknown }[]> | null;
	return numbers?.[DOOR_ORDER]?.[0]?.value ?? null;
}

const doorRequest = (ids: number[]) =>
	({
		source: {
			section_tipo: DOOR_SECTION,
			ar_locators: ids.map((section_id) => ({ section_tipo: DOOR_SECTION, section_id })),
			parent_section_tipo: DOOR_SECTION,
			parent_section_id: ROOT_ID,
		},
	}) as never;

describe('G (RCX-262) the save_order door mirrors as a developer, inside the tree transaction', () => {
	beforeAll(async () => {
		await assertTestDatabase('ontology_order_mirror_address_native door');
		await dropSituation(DOOR_SITUATION);
		await ensureSituation(DOOR_SITUATION);
		for (const child of [FIRST_ID, SECOND_ID]) {
			const linked = await withTransaction(() =>
				addParent(
					DOOR_SECTION,
					child,
					DOOR_PARENT,
					{
						section_tipo: DOOR_SECTION,
						section_id: ROOT_ID,
						from_component_tipo: DOOR_PARENT,
						type: 'dd47',
					},
					DEVELOPER.userId,
				),
			);
			if (!linked) throw new Error(`fixture link ${child} → ${ROOT_ID} failed`);
		}
	});

	afterAll(async () => {
		await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1', [DOOR_SECTION]);
		await dropSituation(DOOR_SITUATION);
	});

	const seedNodes = async () => {
		await upsertDdOntologyNode(doorNode(ROOT_ID, null, 1));
		await upsertDdOntologyNode(doorNode(FIRST_ID, `${DOOR_TLD}${ROOT_ID}`, 1));
		await upsertDdOntologyNode(doorNode(SECOND_ID, `${DOOR_TLD}${ROOT_ID}`, 2));
	};

	test('a non-developer global admin is refused AT THE DOOR (an ontology section is developer-only): nothing moves', async () => {
		await seedNodes();
		await saveOrder(doorRequest([FIRST_ID, SECOND_ID]), DEVELOPER); // a known start
		const refused = await saveOrder(doorRequest([SECOND_ID, FIRST_ID]), ADMIN).catch(
			(error: { code?: string }) => error.code,
		);
		expect(refused).toBe('perm.denied');
		expect(await recordOrder(FIRST_ID)).toBe(1);
		expect(await orderOf(`${DOOR_TLD}${FIRST_ID}`)).toBe(1);
		expect(await orderOf(`${DOOR_TLD}${SECOND_ID}`)).toBe(2);
	});

	test('a developer: the records commit WITH the mirror, behind the projection lock', async () => {
		await seedNodes();
		await saveOrder(doorRequest([FIRST_ID, SECOND_ID]), DEVELOPER); // a known start
		expect(await orderOf(`${DOOR_TLD}${FIRST_ID}`)).toBe(1);

		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let locked: () => void = () => undefined;
		const lockTaken = new Promise<void>((resolve) => {
			locked = resolve;
		});
		const holder = withTransaction(async () => {
			await lockOntologyProjection([DOOR_TLD]);
			locked();
			await held;
		});
		await lockTaken;
		let settled = false;
		const door = saveOrder(doorRequest([SECOND_ID, FIRST_ID]), DEVELOPER).then((outcome) => {
			settled = true;
			return outcome;
		});
		let settledWhileHeld = true;
		let recordWhileHeld: unknown = null;
		try {
			await Bun.sleep(300);
			settledWhileHeld = settled;
			recordWhileHeld = await recordOrder(SECOND_ID);
		} finally {
			release();
			await holder;
		}
		await door;
		expect(settledWhileHeld).toBe(false); // the door waits on the re-derive
		// the reorder is NOT committed while the mirror waits: one transaction
		expect(recordWhileHeld).toBe(2);
		expect(await recordOrder(SECOND_ID)).toBe(1);
		expect(await orderOf(`${DOOR_TLD}${SECOND_ID}`)).toBe(1);
		expect(await orderOf(`${DOOR_TLD}${FIRST_ID}`)).toBe(2);
	});
});

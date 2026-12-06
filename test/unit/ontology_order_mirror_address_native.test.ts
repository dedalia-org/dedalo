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
import { withTransaction } from '../../src/core/db/postgres.ts';
import { syncOrderToDdOntology } from '../../src/core/ontology/ontology_write.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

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
		await Bun.sleep(300);
		expect(settled).toBe(false); // blocked behind the re-derive's lock
		expect(await orderOf(`${TLD}3`)).toBe(1);
		release();
		await holder;
		expect(await mirror).toBe(2);
		expect(await orderOf(`${TLD}3`)).toBe(2);
	});
});

/**
 * RCD-01 — a config-less component_relation_index get_data emits each pool
 * record's related_list children ONCE (linear in the page), never PHP's
 * per-locator full pool re-dump (≈N²/2 × columns items, N ≤ CLIENT_MAX_LIMIT:
 * a 1000-pointer term stalled / OOM'd the one Bun process).
 * Contract: WC-2026-11-28-relation-index-pool-dump-linear.
 *
 *   items = [index item, …each pool record's related_list children once]
 *   pool  = offset 0: each pointing section's CONTEXT SEED (its first pointer
 *           the reader's scope admits) first, then the page hits in section_id
 *           order (a seed that is also a hit is emitted once); offset > 0: the
 *           page hits. PHP seeded offset 0 with each section's MIN(section_id)
 *           "representative" — a record that need not point at the host (RC
 *           deep audit RCX-126, WC-2026-12-06-relation-index-context-seed): the
 *           MIN test3 record is asserted ABSENT from every offset-0 answer.
 *   the index item's entries (the page) and pagination {total, limit, offset}
 *   are unchanged.
 *
 * THE SITUATION IS BUILT HERE (suite DB, marked; scratch rows swept before and
 * after): config-less index test25 on test3 (the hierarchy40 twin). Pointers
 * are scratch test3 rows carrying a dd96 locator in slot test54 (column test52
 * — one cell per record) and scratch test1068 rows (slot test1083, column
 * test1071). The suite DB holds no dd96 reference to the scratch hosts and no
 * test1068 record of its own (both preconditions asserted, loudly, before the
 * pointers are written), so every count is ours.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { readRelationIndexData } from '../../src/core/relations/models/relation_index.ts';
import type { EmitDdoFn } from '../../src/core/relations/registry.ts';
import { emitDdoData } from '../../src/core/section/read.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

registerSessionCleanup();

const INDEX = 'test25';
const HOST_SECTION = 'test3';
const TEST3_SLOT = 'test54';
const TEST3_COLUMN = 'test52';
const SECOND_SECTION = 'test1068';
const SECOND_SLOT = 'test1083';
const SECOND_COLUMN = 'test1071';

/** Scratch ids (explicit; the suite DB is the isolation, never an id band). */
const HOST_A = 943500; // ← 12 test3 pointers (cases A, B)
const HOST_C = 943501; // ← 3 test3 + 2 test1068 pointers (case C)
const HOST_D = 943502; // ← 300 test3 pointers (case D)
const POINTERS_A = Array.from({ length: 12 }, (_, i) => 943510 + i);
const TEST3_POINTERS_C = [943530, 943531, 943532];
/** Higher than every test3 pointer of C: the page order (section_id) is then t3…, s2…. */
const SECOND_POINTERS_C = [943540, 943541];
const POINTERS_D = Array.from({ length: 300 }, (_, i) => 943600 + i);

interface Row {
	readonly sectionTipo: string;
	readonly sectionId: number;
}
let secondTable = 'matrix_test';
const scratchRows: Row[] = [
	...[HOST_A, HOST_C, HOST_D, ...POINTERS_A, ...TEST3_POINTERS_C, ...POINTERS_D].map(
		(sectionId) => ({ sectionTipo: HOST_SECTION, sectionId }),
	),
	...SECOND_POINTERS_C.map((sectionId) => ({ sectionTipo: SECOND_SECTION, sectionId })),
];
const tableOf = (row: Row): string =>
	row.sectionTipo === SECOND_SECTION ? secondTable : 'matrix_test';

async function sweep(): Promise<void> {
	for (const row of scratchRows)
		await cleanScratchRecord(row.sectionTipo, row.sectionId, tableOf(row));
}

function dd96Pointer(slot: string, targetId: number): Record<string, unknown> {
	return {
		[slot]: [
			{
				id: 1,
				type: 'dd96',
				section_id: targetId,
				section_tipo: HOST_SECTION,
				from_component_tipo: slot,
			},
		],
	};
}

/** test3's MIN(section_id) — PHP's "representative"; measured, never assumed. */
let representative = 0;

async function minSectionId(table: string, sectionTipo: string): Promise<number | null> {
	const rows = (await sql.unsafe(
		`SELECT MIN(section_id) AS id FROM "${table}" WHERE section_tipo = $1`,
		[sectionTipo],
	)) as { id: number | string | null }[];
	const id = rows[0]?.id;
	return id === null || id === undefined ? null : Number(id);
}

beforeAll(async () => {
	await assertTestDatabase('relation_index_get_data_linear_native');
	secondTable = (await getMatrixTableFromTipo(SECOND_SECTION)) ?? 'matrix_test';
	await sweep(); // a crashed run's leftovers
	// Precondition: test1068 holds no record but ours.
	expect(await minSectionId(secondTable, SECOND_SECTION)).toBeNull();
	for (const host of [HOST_A, HOST_C, HOST_D]) await createScratchRecord(HOST_SECTION, host, {});
	// Precondition: no ambient dd96 reference to any scratch host (before ours).
	for (const host of [HOST_A, HOST_C, HOST_D]) {
		// An empty page answers no items at all (not even the index item).
		expect(await read(host, 10, 0)).toEqual([]);
	}
	const point = async (ids: number[], host: number): Promise<void> => {
		for (const id of ids)
			await createScratchRecord(HOST_SECTION, id, { relation: dd96Pointer(TEST3_SLOT, host) });
	};
	await point(POINTERS_A, HOST_A);
	await point(TEST3_POINTERS_C, HOST_C);
	await point(POINTERS_D, HOST_D);
	for (const id of SECOND_POINTERS_C) {
		await createScratchRecord(
			SECOND_SECTION,
			id,
			{ relation: dd96Pointer(SECOND_SLOT, HOST_C) },
			{ table: secondTable },
		);
	}
	representative = (await minSectionId('matrix_test', HOST_SECTION)) ?? 0;
	// Precondition: the MIN test3 record is a canonical record, not a pointer —
	// so its absence below is the RCX-126 outcome, not an accident.
	expect(representative).toBeGreaterThan(0);
	expect(scratchRows.some((row) => row.sectionId === representative)).toBe(false);
}, 120000);

afterAll(async () => {
	await sweep();
	for (const row of scratchRows) {
		expect(await readMatrixRecord(tableOf(row), row.sectionTipo, row.sectionId)).toBeNull();
	}
});

type Item = Record<string, unknown> & {
	tipo?: string;
	section_tipo?: string;
	section_id?: unknown;
	entries?: unknown[];
	pagination?: { total?: number; limit?: number; offset?: number };
};

/**
 * A COUNTING emitDdo: delegates to the real one and refuses past `cap` calls,
 * so the quadratic shape fails fast and legibly instead of timing out.
 */
function countingEmitDdo(cap: number): { emit: EmitDdoFn; calls: () => number } {
	let calls = 0;
	const emit: EmitDdoFn = (...args) => {
		calls++;
		if (calls > cap) throw new Error(`quadratic emission: > ${cap} emitDdo calls`);
		return emitDdoData(...args);
	};
	return { emit, calls: () => calls };
}

async function read(host: number, limit: number, offset: number, emit: EmitDdoFn = emitDdoData) {
	return (await readRelationIndexData(
		INDEX,
		HOST_SECTION,
		String(host),
		limit,
		offset,
		'lg-eng',
		emit,
		'list',
	)) as Item[];
}

/** The pool record a related_list child item belongs to. */
const recordKey = (item: Item): string => `${item.section_tipo}/${Number(item.section_id)}`;

/** Splits items into [index item, children]; asserts no two children are identical. */
function split(items: Item[]): { index: Item; children: Item[] } {
	const [index, ...children] = items;
	expect(index?.tipo).toBe(INDEX);
	expect(index?.section_tipo).toBe(HOST_SECTION);
	const serialized = children.map((child) => JSON.stringify(child));
	expect(new Set(serialized).size).toBe(serialized.length);
	return { index: index as Item, children };
}

/** Every child is one related_list cell: (column of its section) × (one pool record), each once. */
function expectOneCellPerRecord(children: Item[], records: string[]): void {
	expect(children.map(recordKey)).toEqual(records);
	for (const child of children) {
		expect(child.tipo).toBe(child.section_tipo === SECOND_SECTION ? SECOND_COLUMN : TEST3_COLUMN);
	}
}

const t3 = (id: number): string => `${HOST_SECTION}/${id}`;
const s2 = (id: number): string => `${SECOND_SECTION}/${id}`;

describe('relation_index get_data: each pool record emitted once (RCD-01)', () => {
	test('A offset 0: the 12 hits only (no MIN-id representative, RCX-126), one cell each, pagination unchanged', async () => {
		const { index, children } = split(await read(HOST_A, 12, 0));
		expect(index.entries?.length).toBe(12);
		expect(index.pagination).toEqual({ total: 12, limit: 12, offset: 0 });
		// quadratic (PHP pool dump) = Σ_{i=1..12} i = 78
		expect(children.length).toBe(12);
		expectOneCellPerRecord(children, POINTERS_A.map(t3));
		expect(children.map(recordKey)).not.toContain(t3(representative));
	});

	test('B offset > 0: the page hits only (no representative), pagination unchanged', async () => {
		const { index, children } = split(await read(HOST_A, 5, 5));
		expect(index.entries?.length).toBe(5);
		expect(index.pagination).toEqual({ total: 12, limit: 5, offset: 5 });
		// quadratic = 1 + (1+2+3+4+5) = 16
		expect(children.length).toBe(5);
		expectOneCellPerRecord(children, POINTERS_A.slice(5, 10).map(t3));
	});

	test('C two pointing sections: the page hits of both, each once, no representative', async () => {
		const { index, children } = split(await read(HOST_C, 10, 0));
		expect(index.entries?.length).toBe(5);
		expect(index.pagination).toEqual({ total: 5, limit: 10, offset: 0 });
		// Each pointing section's CONTEXT SEED (its first pointer the reader's
		// scope admits) leads, in totals_group order; then the remaining page
		// hits in section_id order — every record once.
		const keys = children.map(recordKey);
		expect(new Set(keys.slice(0, 2))).toEqual(
			new Set([t3(TEST3_POINTERS_C[0] as number), s2(SECOND_POINTERS_C[0] as number)]),
		);
		expectOneCellPerRecord(children.slice(2), [
			t3(TEST3_POINTERS_C[1] as number),
			t3(TEST3_POINTERS_C[2] as number),
			s2(SECOND_POINTERS_C[1] as number),
		]);
		expect(keys).not.toContain(t3(representative));
		expect(children.length).toBe(5);
	});

	test('D scale (300 pointers): emitDdo calls linear in the pool', async () => {
		const pool = POINTERS_D.length;
		const counter = countingEmitDdo(2 * pool);
		const { index, children } = split(await read(HOST_D, 300, 0, counter.emit));
		// one column per pool record → one emitDdo call each (quadratic ≈ 45.5k)
		expect(counter.calls()).toBe(pool);
		expect(index.pagination).toEqual({ total: 300, limit: 300, offset: 0 });
		expectOneCellPerRecord(children, POINTERS_D.map(t3));
	}, 60000);

	test('D door: get_data through dispatch (clampClientPage route) answers the linear shape', async () => {
		const token = createSession(-1, 'root', true);
		const session = getSession(token);
		const result = await dispatchRqo(
			{
				action: 'read',
				dd_api: 'dd_core_api',
				prevent_lock: true,
				options: {},
				source: {
					typo: 'source',
					model: 'component_relation_index',
					tipo: INDEX,
					section_tipo: HOST_SECTION,
					section_id: HOST_D,
					mode: 'list',
					lang: 'lg-eng',
					action: 'get_data',
				},
				sqo: { section_tipo: [HOST_SECTION], limit: 300, offset: 0 },
			} as never,
			{
				requestId: 'relation_index_get_data_linear_native',
				clientIp: '127.0.0.1',
				session,
				csrfCandidate: session?.csrfToken ?? null,
				principal: await resolvePrincipal(-1),
			} as never,
		);
		const body = result.body as { error?: unknown; data?: { data?: Item[] } };
		expect(body.error ?? null).toBeNull();
		const { index, children } = split(body.data?.data ?? []);
		expect(index.entries?.length).toBe(300);
		expect(index.pagination).toEqual({ total: 300, limit: 300, offset: 0 });
		expectOneCellPerRecord(children, POINTERS_D.map(t3));
	}, 120000);
});

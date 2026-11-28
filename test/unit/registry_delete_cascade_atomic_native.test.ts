/**
 * THE REGISTRY-RECORD DELETE CASCADE IS ONE TRANSACTION (RCD-44,
 * WC-2026-11-28-registry-delete-cascade-atomic).
 *
 * WHAT WAS WRONG: `deleteOntologyMain` (the dd_core_api / MCP delete of a
 * hierarchy1 / ontology35 record, through delete_door.ts) ran the TLD teardown
 * as a chain of SEPARATE commits — `retractOntology` committed the dd_ontology
 * purge first, the tld's ontology35 row and every `<tld>0` record were each
 * deleted in their own transaction, the registry record last — and took none
 * of the rebuild's locks. A failure on record N left the TLD half-uninstalled:
 * nodes gone, ontology35 gone, records 1..N-1 gone, the registry record still
 * present (a shape Force rebuild refuses as an ontology package).
 *
 * THE CONTRACT pinned here:
 *   A1  a deleteRecord failure on the Nth call rolls EVERYTHING back — the
 *       tld's dd_ontology nodes, its ontology35 row, every `<tld>0` record and
 *       the registry record are byte-identical to before; the error surfaces.
 *   A2  joined to a caller's transaction, the failure is re-thrown and the
 *       rollback is the caller's (nothing committed of the half teardown).
 *   A3  the control: an unfailing cascade removes all of it (nodes, ontology35,
 *       `<tld>0` records, the registry record).
 *   A4  the lock order: while the cascade runs, the registry record is held
 *       FOR UPDATE — a concurrent hierarchy6 rewrite waits for the cascade
 *       (it cannot move the tld under the teardown).
 *   B   the ONTOLOGY35 caller (the same tld declared by a hierarchy1 AND an
 *       ontology35 record — the normal thesaurus shape; both are admitted, the
 *       sole-declarer check is per registry):
 *   B1  a failure on its LAST delete (the ontology35 record itself, the 4th
 *       call: 3 node records + itself, the by-tld sweep skips it) rolls back.
 *   B2  control: nodes, `<tld>0` records and the ontology35 row go; the
 *       hierarchy1 record stays.
 *   B3  ONE global lock order (review of RCD-44): the ontology35 row is locked
 *       AFTER the `<tld>0` rows, as the rebuild / hierarchy1 cascade lock them
 *       (registry hierarchy1 row, `<tld>0` rows, ontology35 rows). A holder in
 *       the rebuild's order (hierarchy1 row, `<tld>0` rows, then — once the
 *       ontology35 cascade is waiting — the ontology35 row) completes and the
 *       cascade then succeeds; the old order (ontology35 row first) was a
 *       cycle Postgres broke with 40P01.
 *
 * THE SITUATION, built here through the engine's own writers (never the ambient
 * DB): a hierarchy1 record at an explicit id in matrix_hierarchy_main declaring
 * the scratch TLD `zzrcdff`, the tld's ontology35 row (ensureMainSection), its
 * `<tld>0` root node (createDdOntologyRootNode) and three `<tld>0` node
 * records projected into dd_ontology (insertDdOntologyRecord). Swept before and
 * after: the tld's nodes, records, ontology35 row, the registry record and the
 * time-machine / counter rows of all of them.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { deleteTldNodes } from '../../src/core/db/dd_ontology.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { insertMatrixRecordWithExplicitId } from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { deleteOntologyMain } from '../../src/core/ontology/ontology_delete.ts';
import {
	createDdOntologyRootNode,
	ensureMainSection,
	insertDdOntologyRecord,
} from '../../src/core/ontology/ontology_write.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { modelTipoFor } from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const ROOT = -1;
const TLD = 'zzrcdff';
const NODES_SECTION = `${TLD}0`;
const REGISTRY = 'hierarchy1';
const REGISTRY_TABLE = 'matrix_hierarchy_main';
const REGISTRY_ID = 944401;
const ONTOLOGY_MAIN = 'ontology35';
const ONTOLOGY_MAIN_TABLE = 'matrix_ontology_main';
const NODE_TABLE = 'matrix_ontology';
const EXTRA_NODE_IDS = [1, 2, 3];
const mainIdsSeen = new Set<number>();

/** Everything the cascade could touch, as text (ids included: a re-insert shows). */
async function snapshot(): Promise<string> {
	const nodes = await sql.unsafe(
		'SELECT id, tipo, parent, model, term::text AS term FROM dd_ontology WHERE tld = $1 ORDER BY tipo',
		[TLD],
	);
	const records = await sql.unsafe(
		`SELECT section_id, relation::text AS relation, string::text AS string
		   FROM "${NODE_TABLE}" WHERE section_tipo = $1 ORDER BY section_id`,
		[NODES_SECTION],
	);
	const main = (await sql.unsafe(
		`SELECT section_id, string::text AS string FROM "${ONTOLOGY_MAIN_TABLE}"
		  WHERE section_tipo = $1 AND string @> $2::text::jsonb ORDER BY section_id`,
		[ONTOLOGY_MAIN, encodeForJsonb({ hierarchy6: [{ value: TLD }] })],
	)) as { section_id: number }[];
	for (const row of main) mainIdsSeen.add(Number(row.section_id));
	const registry = await sql.unsafe(
		`SELECT string::text AS string FROM "${REGISTRY_TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[REGISTRY, REGISTRY_ID],
	);
	return JSON.stringify({ nodes, records, main, registry });
}

async function counts(): Promise<{
	nodes: number;
	records: number;
	main: number;
	registry: number;
}> {
	const one = async (query: string, params: unknown[]) =>
		Number(((await sql.unsafe(query, params as never[])) as { n: number }[])[0]?.n ?? 0);
	return {
		nodes: await one('SELECT count(*)::int AS n FROM dd_ontology WHERE tld = $1', [TLD]),
		records: await one(`SELECT count(*)::int AS n FROM "${NODE_TABLE}" WHERE section_tipo = $1`, [
			NODES_SECTION,
		]),
		main: await one(
			`SELECT count(*)::int AS n FROM "${ONTOLOGY_MAIN_TABLE}"
			  WHERE section_tipo = $1 AND string @> $2::text::jsonb`,
			[ONTOLOGY_MAIN, encodeForJsonb({ hierarchy6: [{ value: TLD }] })],
		),
		registry: await one(
			`SELECT count(*)::int AS n FROM "${REGISTRY_TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[REGISTRY, REGISTRY_ID],
		),
	};
}

async function sweep(): Promise<void> {
	await assertTestDatabase('registry_delete_cascade_atomic_native: sweep');
	await snapshot(); // records the ontology35 ids still present (their TM rows)
	await deleteTldNodes(TLD);
	await sql.unsafe(`DELETE FROM "${NODE_TABLE}" WHERE section_tipo = $1`, [NODES_SECTION]);
	await sql.unsafe(
		`DELETE FROM "${ONTOLOGY_MAIN_TABLE}" WHERE section_tipo = $1 AND string @> $2::text::jsonb`,
		[ONTOLOGY_MAIN, encodeForJsonb({ hierarchy6: [{ value: TLD }] })],
	);
	await sql.unsafe(`DELETE FROM "${REGISTRY_TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
		REGISTRY,
		REGISTRY_ID,
	]);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1', [NODES_SECTION]);
	await sql.unsafe('DELETE FROM matrix_counter WHERE tipo = $1', [NODES_SECTION]);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2', [
		REGISTRY,
		REGISTRY_ID,
	]);
	for (const mainId of mainIdsSeen) {
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[ONTOLOGY_MAIN, mainId],
		);
	}
	await clearOntologyDerivedCaches();
}

/** The registry record, the ontology35 row, the `<tld>0` root and two projected node records. */
async function build(): Promise<void> {
	await sweep();
	await assertTestDatabase('registry_delete_cascade_atomic_native: build');
	await insertMatrixRecordWithExplicitId(REGISTRY_TABLE, REGISTRY, REGISTRY_ID, {
		string: { hierarchy6: [{ id: 1, lang: 'lg-nolan', value: TLD }] },
	});
	await ensureMainSection(
		{ tld: TLD, typology_id: 2, name_data: [{ id: 1, lang: 'lg-eng', value: 'zzrcdff cascade' }] },
		ROOT,
	);
	await createDdOntologyRootNode({ tld: TLD }, ROOT);
	const modelTipo = await modelTipoFor('section');
	for (const id of EXTRA_NODE_IDS) {
		await insertMatrixRecordWithExplicitId(NODE_TABLE, NODES_SECTION, id, {
			data: { label: TLD, section_id: id, section_tipo: NODES_SECTION },
			relation: {
				ontology15: [
					{
						id: 1,
						type: 'dd47',
						section_id: 0,
						section_tipo: NODES_SECTION,
						from_component_tipo: 'ontology15',
					},
				],
				ontology6: [
					{
						id: 1,
						type: 'dd151',
						section_id: Number(modelTipo.replace(/^[a-z]+/, '')),
						section_tipo: `${modelTipo.replace(/\d+$/, '')}0`,
						from_component_tipo: 'ontology6',
					},
				],
			},
			string: {
				ontology5: [{ id: 1, lang: 'lg-spa', value: `${TLD}${id} section` }],
				ontology7: [{ id: 1, lang: 'lg-nolan', value: TLD }],
			},
		});
		const projected = await insertDdOntologyRecord(NODES_SECTION, id);
		if (projected !== `${TLD}${id}`)
			throw new Error(`setup: ${NODES_SECTION}/${id} did not project`);
	}
	await clearOntologyDerivedCaches();
	const built = await counts();
	// Setup preconditions, asserted apart from the behaviour.
	expect(built.nodes).toBeGreaterThanOrEqual(EXTRA_NODE_IDS.length + 1);
	expect(built.records).toBe(EXTRA_NODE_IDS.length);
	expect(built.main).toBe(1);
	expect(built.registry).toBe(1);
}

/** deleteSectionRecord, failing on the `failOn`-th call (after the earlier ones really deleted). */
function failingDeleteRecord(failOn: number) {
	let calls = 0;
	return async (sectionTipo: string, sectionId: number) => {
		calls++;
		if (calls === failOn) throw new Error(`injected failure on delete #${failOn}`);
		return deleteSectionRecord(sectionTipo, sectionId, ROOT);
	};
}

const realDelete = (sectionTipo: string, sectionId: number) =>
	deleteSectionRecord(sectionTipo, sectionId, ROOT);

/** The ontology35 record the situation built for the tld. */
async function ontologyMainId(): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${ONTOLOGY_MAIN_TABLE}"
		  WHERE section_tipo = $1 AND string @> $2::text::jsonb ORDER BY section_id`,
		[ONTOLOGY_MAIN, encodeForJsonb({ hierarchy6: [{ value: TLD }] })],
	)) as { section_id: number }[];
	if (rows.length !== 1) throw new Error(`setup: expected one ontology35 row, got ${rows.length}`);
	return Number(rows[0]?.section_id);
}

describe.if(DB_READY)('registry-record delete cascade — one transaction (RCD-44)', () => {
	beforeEach(build);
	afterAll(sweep);

	test('A1 a failure on the 3rd record delete rolls the whole cascade back — nothing changed', async () => {
		const before = await snapshot();
		const run = deleteOntologyMain(REGISTRY, REGISTRY_ID, failingDeleteRecord(3));
		await expect(run).rejects.toThrow('injected failure on delete #3');
		await clearOntologyDerivedCaches();
		expect(await snapshot()).toBe(before);
	});

	test('A1b a failure on the LAST delete (the registry record) rolls the whole cascade back', async () => {
		const before = await snapshot();
		// 1 ontology35 + 3 node records + the registry record = the 5th call.
		const run = deleteOntologyMain(REGISTRY, REGISTRY_ID, failingDeleteRecord(5));
		await expect(run).rejects.toThrow('injected failure on delete #5');
		await clearOntologyDerivedCaches();
		expect(await snapshot()).toBe(before);
	});

	test('A2 joined to a caller transaction, the failure re-throws and nothing of the half teardown commits', async () => {
		const before = await snapshot();
		const run = withTransaction(() =>
			deleteOntologyMain(REGISTRY, REGISTRY_ID, failingDeleteRecord(2)),
		);
		await expect(run).rejects.toThrow('injected failure on delete #2');
		await clearOntologyDerivedCaches();
		expect(await snapshot()).toBe(before);
	});

	test('A3 control: an unfailing cascade removes nodes, ontology35, every <tld>0 record and the registry record', async () => {
		const outcome = await deleteOntologyMain(REGISTRY, REGISTRY_ID, realDelete);
		expect(outcome.ok).toBe(true);
		expect(outcome.deletedRecords).toBe(5);
		expect(await counts()).toEqual({ nodes: 0, records: 0, main: 0, registry: 0 });
	});

	test('A4 the registry record is held FOR UPDATE for the whole cascade — a concurrent hierarchy6 rewrite waits', async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered: () => void = () => {};
		const inside = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let calls = 0;
		// Pause INSIDE the cascade on its 2nd record delete (the teardown is under way).
		const pausing = async (sectionTipo: string, sectionId: number) => {
			calls++;
			if (calls === 2) {
				entered();
				await gate;
			}
			return realDelete(sectionTipo, sectionId);
		};
		const cascade = deleteOntologyMain(REGISTRY, REGISTRY_ID, pausing);
		await inside;
		let rewroteAt = 0;
		const rewrite = sql
			.unsafe(
				`UPDATE "${REGISTRY_TABLE}" SET string = $3::text::jsonb
				  WHERE section_tipo = $1 AND section_id = $2`,
				[
					REGISTRY,
					REGISTRY_ID,
					encodeForJsonb({ hierarchy6: [{ id: 1, lang: 'lg-nolan', value: 'zzrcdffx' }] }),
				],
			)
			.then(() => {
				rewroteAt = performance.now();
			});
		let stillBlocked = false;
		let releasedAt = 0;
		try {
			await Bun.sleep(300);
			stillBlocked = rewroteAt === 0;
		} finally {
			releasedAt = performance.now();
			release();
		}
		// It was still blocked: the cascade holds the row.
		expect(stillBlocked).toBe(true);
		const outcome = await cascade;
		await rewrite;
		expect(outcome.ok).toBe(true);
		expect(rewroteAt).toBeGreaterThan(releasedAt);
		// The rewrite found the row deleted (0 rows): the tld never moved under the teardown.
		expect((await counts()).registry).toBe(0);
	});

	test('A5 lock order: before the first record delete returns, every <tld>0 record and the registry record are already row-locked', async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered: () => void = () => {};
		const inside = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let calls = 0;
		// Pause on the FIRST delete call: only the locks taken up front can be held now.
		const pausing = async (sectionTipo: string, sectionId: number) => {
			calls++;
			if (calls === 1) {
				entered();
				await gate;
			}
			return realDelete(sectionTipo, sectionId);
		};
		const cascade = deleteOntologyMain(REGISTRY, REGISTRY_ID, pausing);
		await inside;
		const nowait = (table: string, sectionTipo: string, sectionId: number) =>
			sql
				.unsafe(
					`SELECT section_id FROM "${table}" WHERE section_tipo = $1 AND section_id = $2 FOR UPDATE NOWAIT`,
					[sectionTipo, sectionId],
				)
				.then(
					() => 'free',
					(error: unknown) =>
						String((error as { errno?: string }).errno ?? (error as Error).message),
				);
		const probes: string[] = [];
		try {
			const lastNode = EXTRA_NODE_IDS[EXTRA_NODE_IDS.length - 1] as number;
			probes.push(await nowait(NODE_TABLE, NODES_SECTION, lastNode));
			probes.push(await nowait(REGISTRY_TABLE, REGISTRY, REGISTRY_ID));
		} finally {
			release();
		}
		const outcome = await cascade;
		expect(outcome.ok).toBe(true);
		// 55P03 lock_not_available: both rows were held by the cascade.
		expect(probes).toEqual(['55P03', '55P03']);
	});

	test('B1 ontology35 caller: a failure on its last delete (itself, the 4th call) rolls the whole cascade back', async () => {
		const mainId = await ontologyMainId();
		const before = await snapshot();
		const run = deleteOntologyMain(ONTOLOGY_MAIN, mainId, failingDeleteRecord(4));
		await expect(run).rejects.toThrow('injected failure on delete #4');
		await clearOntologyDerivedCaches();
		expect(await snapshot()).toBe(before);
	});

	test('B2 ontology35 caller control: nodes, <tld>0 records and the ontology35 row go; hierarchy1 stays', async () => {
		const mainId = await ontologyMainId();
		const outcome = await deleteOntologyMain(ONTOLOGY_MAIN, mainId, realDelete);
		expect(outcome.ok).toBe(true);
		expect(outcome.deletedRecords).toBe(4);
		expect(await counts()).toEqual({ nodes: 0, records: 0, main: 0, registry: 1 });
	});

	test('B3 ontology35 caller locks in the rebuild order — a rebuild-order holder does not deadlock with it', async () => {
		const mainId = await ontologyMainId();
		const holder = await sql.reserve();
		let holderResult = 'pending';
		let cascadeResult = 'pending';
		let cascade: Promise<unknown> = Promise.resolve();
		try {
			await holder.unsafe('BEGIN');
			await holder.unsafe("SET LOCAL lock_timeout = '8s'");
			// The rebuild's order (hierarchy_state.ts lockAndAdmitRebuild): registry row, <tld>0 rows…
			await holder.unsafe(
				`SELECT section_id FROM "${REGISTRY_TABLE}" WHERE section_tipo = $1 AND section_id = $2 FOR NO KEY UPDATE`,
				[REGISTRY, REGISTRY_ID],
			);
			await holder.unsafe(
				`SELECT section_id FROM "${NODE_TABLE}" WHERE section_tipo = $1 ORDER BY section_id FOR UPDATE`,
				[NODES_SECTION],
			);
			cascade = deleteOntologyMain(ONTOLOGY_MAIN, mainId, realDelete).then(
				(outcome) => {
					cascadeResult = outcome.ok ? 'ok' : 'not ok';
				},
				(error: unknown) => {
					cascadeResult = `error ${String((error as { errno?: string }).errno ?? (error as Error).message)}`;
				},
			);
			// Let the cascade reach its first blocked lock.
			await Bun.sleep(400);
			// …then the tld's ontology35 row(s): the cascade must not be holding it.
			holderResult = await holder
				.unsafe(
					`SELECT section_id FROM "${ONTOLOGY_MAIN_TABLE}"
					  WHERE section_tipo = $1 AND string @> $2::text::jsonb ORDER BY section_id FOR UPDATE`,
					[ONTOLOGY_MAIN, encodeForJsonb({ hierarchy6: [{ value: TLD }] })],
				)
				.then(
					() => 'locked',
					(error: unknown) =>
						`error ${String((error as { errno?: string }).errno ?? (error as Error).message)}`,
				);
		} finally {
			await holder.unsafe('ROLLBACK').catch(() => {});
			holder.release();
		}
		await cascade;
		expect({ holderResult, cascadeResult }).toEqual({
			holderResult: 'locked',
			cascadeResult: 'ok',
		});
		expect(await counts()).toEqual({ nodes: 0, records: 0, main: 0, registry: 1 });
	});
});

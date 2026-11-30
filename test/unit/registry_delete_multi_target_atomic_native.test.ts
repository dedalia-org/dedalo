/**
 * A MULTI-TARGET REGISTRY DELETE IS ONE TRANSACTION (RCD-44 residual,
 * WC-2026-11-28-registry-delete-multi-target-atomic).
 *
 * WHAT WAS WRONG: delete_door.ts cascadeRegistryRecords ran one
 * `deleteOntologyMain` transaction PER TARGET. Each target's cascade was atomic,
 * the set was not: a multi-target delete of hierarchy1 / ontology35 records that
 * failed at target K left targets 1..K-1 committed (TLDs uninstalled) and K..
 * kept, and the request answered an error. Admission ran up front, but a
 * failure it cannot see (an unresolvable tld, a record delete that throws, a SQL
 * error) still split the set.
 *
 * THE CONTRACT pinned here (`deleteOntologyMains`, and the door that calls it):
 *   M1  the door: targets [A, broken] (a registry record with no tld) refuse
 *       whole — `record.delete_failed`, and A's TLD is byte-identical.
 *   M2  an injected failure at TARGET 2 (its first `<tld>0` record delete, after
 *       target 1's teardown ran) rolls BOTH targets back, byte-identical.
 *   M3  ontology35 callers: the same failure at target 2 rolls both back; the
 *       hierarchy1 records are untouched either way.
 *   M4  lock order: before target 1's first record delete returns, target 2's
 *       registry row and `<tld>0` record are already row-locked (every lock is
 *       taken before the first write, never per target mid-teardown).
 *   M5  control: the door deletes both targets — nodes, ontology35 rows,
 *       `<tld>0` records and both registry records gone.
 *   M6  control: ontology35 callers — both TLDs' ontology go, hierarchy1 stays.
 *   M7  a REFUSED cascade (not_sole_declarer: a second hierarchy1 record
 *       declares A's tld) refuses BEFORE locking the tld's teardown rows — with
 *       A's `<tld>0` record held by another connection it answers within the
 *       budget, never waiting on that holder (review nit on d8b4dfe2b9).
 *   M8  the fail-fast admission is not the last word: a cascade admitted, then
 *       waiting on that holder, while a second declarer of A's tld commits —
 *       refuses under the locks, nothing written.
 *
 * THE SITUATION, built through the engine's own writers: two hierarchy1 records
 * (explicit ids) declaring the scratch TLDs `zzrcmta` / `zzrcmtb`, each tld's
 * ontology35 row, `<tld>0` root and one projected node record, plus a third
 * hierarchy1 record with no tld. Swept before and after (records, nodes,
 * time-machine and counter rows).
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { deleteTldNodes } from '../../src/core/db/dd_ontology.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { insertMatrixRecordWithExplicitId } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { deleteOntologyMains } from '../../src/core/ontology/ontology_delete.ts';
import {
	createDdOntologyRootNode,
	ensureMainSection,
	insertDdOntologyRecord,
} from '../../src/core/ontology/ontology_write.ts';
import { deleteRecordsThroughDoor } from '../../src/core/section/record/delete_door.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { modelTipoFor } from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const ROOT = -1;
const TLDS = ['zzrcmta', 'zzrcmtb'] as const;
const REGISTRY = 'hierarchy1';
const REGISTRY_TABLE = 'matrix_hierarchy_main';
/** Target ids, ascending = the cascade's order: A (zzrcmta), B (zzrcmtb), then the tld-less one. */
const REGISTRY_IDS = { A: 944411, B: 944412, BROKEN: 944413 } as const;
/** M7 only: a second hierarchy1 record declaring A's tld (built in M7, swept with the rest). */
const DUPLICATE_ID = 944414;
const SWEPT_REGISTRY_IDS = [...Object.values(REGISTRY_IDS), DUPLICATE_ID];
/** M7: a refusal must answer well inside this while the holder keeps A's `<tld>0` row. */
const REFUSAL_BUDGET_MS = 2_000;
const M7_TIMEOUT_MS = 8_000;
const ONTOLOGY_MAIN = 'ontology35';
const ONTOLOGY_MAIN_TABLE = 'matrix_ontology_main';
const NODE_TABLE = 'matrix_ontology';
const NODE_ID = 1;
const ADMIN = { userId: ROOT, isGlobalAdmin: true, isDeveloper: false };
const mainIdsSeen = new Set<number>();

const tldFilter = (tld: string) => encodeForJsonb({ hierarchy6: [{ value: tld }] });

/** Everything a cascade of `tld` could touch, as text (ids included: a re-insert shows). */
async function snapshotTld(tld: string): Promise<string> {
	const nodes = await sql.unsafe(
		'SELECT id, tipo, parent, model, term::text AS term FROM dd_ontology WHERE tld = $1 ORDER BY tipo',
		[tld],
	);
	const records = await sql.unsafe(
		`SELECT section_id, relation::text AS relation, string::text AS string
		   FROM "${NODE_TABLE}" WHERE section_tipo = $1 ORDER BY section_id`,
		[`${tld}0`],
	);
	const main = (await sql.unsafe(
		`SELECT section_id, string::text AS string FROM "${ONTOLOGY_MAIN_TABLE}"
		  WHERE section_tipo = $1 AND string @> $2::text::jsonb ORDER BY section_id`,
		[ONTOLOGY_MAIN, tldFilter(tld)],
	)) as { section_id: number }[];
	for (const row of main) mainIdsSeen.add(Number(row.section_id));
	return JSON.stringify({ nodes, records, main });
}

/** Both TLDs and all three registry records. */
async function snapshot(): Promise<string> {
	const registry = await sql.unsafe(
		`SELECT section_id, string::text AS string FROM "${REGISTRY_TABLE}"
		  WHERE section_tipo = $1 AND section_id = ANY($2::int[]) ORDER BY section_id`,
		[REGISTRY, Object.values(REGISTRY_IDS)],
	);
	const tlds = [];
	for (const tld of TLDS) tlds.push(await snapshotTld(tld));
	return JSON.stringify({ registry, tlds });
}

async function countOf(query: string, params: unknown[]): Promise<number> {
	return Number(((await sql.unsafe(query, params as never[])) as { n: number }[])[0]?.n ?? 0);
}

/** Per tld: nodes, `<tld>0` records, ontology35 rows; plus the surviving registry ids. */
async function counts(): Promise<Record<string, unknown>> {
	const out: Record<string, unknown> = {};
	for (const tld of TLDS) {
		out[tld] = {
			nodes: await countOf('SELECT count(*)::int AS n FROM dd_ontology WHERE tld = $1', [tld]),
			records: await countOf(
				`SELECT count(*)::int AS n FROM "${NODE_TABLE}" WHERE section_tipo = $1`,
				[`${tld}0`],
			),
			main: await countOf(
				`SELECT count(*)::int AS n FROM "${ONTOLOGY_MAIN_TABLE}"
				  WHERE section_tipo = $1 AND string @> $2::text::jsonb`,
				[ONTOLOGY_MAIN, tldFilter(tld)],
			),
		};
	}
	const registry = (await sql.unsafe(
		`SELECT section_id FROM "${REGISTRY_TABLE}"
		  WHERE section_tipo = $1 AND section_id = ANY($2::int[]) ORDER BY section_id`,
		[REGISTRY, Object.values(REGISTRY_IDS)],
	)) as { section_id: number }[];
	out.registry = registry.map((row) => Number(row.section_id));
	return out;
}

async function sweep(): Promise<void> {
	await assertTestDatabase('registry_delete_multi_target_atomic_native: sweep');
	await snapshot(); // records the ontology35 ids still present (their TM rows)
	for (const tld of TLDS) {
		await deleteTldNodes(tld);
		await sql.unsafe(`DELETE FROM "${NODE_TABLE}" WHERE section_tipo = $1`, [`${tld}0`]);
		await sql.unsafe(
			`DELETE FROM "${ONTOLOGY_MAIN_TABLE}" WHERE section_tipo = $1 AND string @> $2::text::jsonb`,
			[ONTOLOGY_MAIN, tldFilter(tld)],
		);
		await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1', [`${tld}0`]);
		await sql.unsafe('DELETE FROM matrix_counter WHERE tipo = $1', [`${tld}0`]);
	}
	await sql.unsafe(
		`DELETE FROM "${REGISTRY_TABLE}" WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[REGISTRY, SWEPT_REGISTRY_IDS],
	);
	await sql.unsafe(
		'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
		[REGISTRY, SWEPT_REGISTRY_IDS],
	);
	await sql.unsafe(
		'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
		[ONTOLOGY_MAIN, [...mainIdsSeen]],
	);
	await clearOntologyDerivedCaches();
}

/** One tld: its hierarchy1 record, ontology35 row, `<tld>0` root and one projected node record. */
async function buildTld(tld: string, registryId: number, modelTipo: string): Promise<void> {
	const nodesSection = `${tld}0`;
	await insertMatrixRecordWithExplicitId(REGISTRY_TABLE, REGISTRY, registryId, {
		string: { hierarchy6: [{ id: 1, lang: 'lg-nolan', value: tld }] },
	});
	await ensureMainSection(
		{ tld, typology_id: 2, name_data: [{ id: 1, lang: 'lg-eng', value: `${tld} multi` }] },
		ROOT,
	);
	await createDdOntologyRootNode({ tld }, ROOT);
	await insertMatrixRecordWithExplicitId(NODE_TABLE, nodesSection, NODE_ID, {
		data: { label: tld, section_id: NODE_ID, section_tipo: nodesSection },
		relation: {
			ontology15: [
				{
					id: 1,
					type: 'dd47',
					section_id: 0,
					section_tipo: nodesSection,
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
			ontology5: [{ id: 1, lang: 'lg-spa', value: `${tld}${NODE_ID} section` }],
			ontology7: [{ id: 1, lang: 'lg-nolan', value: tld }],
		},
	});
	const projected = await insertDdOntologyRecord(nodesSection, NODE_ID);
	if (projected !== `${tld}${NODE_ID}`) throw new Error(`setup: ${nodesSection} did not project`);
}

async function build(): Promise<void> {
	await sweep();
	await assertTestDatabase('registry_delete_multi_target_atomic_native: build');
	const modelTipo = await modelTipoFor('section');
	await buildTld(TLDS[0], REGISTRY_IDS.A, modelTipo);
	await buildTld(TLDS[1], REGISTRY_IDS.B, modelTipo);
	// The tld-less registry record (an unresolvable cascade: ok:false).
	await insertMatrixRecordWithExplicitId(REGISTRY_TABLE, REGISTRY, REGISTRY_IDS.BROKEN, {
		string: { hierarchy6: [{ id: 1, lang: 'lg-nolan', value: '' }] },
	});
	await clearOntologyDerivedCaches();
	// Setup preconditions, asserted apart from the behaviour.
	const built = await counts();
	for (const tld of TLDS) {
		const perTld = built[tld] as { nodes: number; records: number; main: number };
		expect(perTld.nodes).toBeGreaterThanOrEqual(2);
		expect(perTld.records).toBe(1);
		expect(perTld.main).toBe(1);
	}
	expect(built.registry).toEqual(Object.values(REGISTRY_IDS));
}

const realDelete = (sectionTipo: string, sectionId: number) =>
	deleteSectionRecord(sectionTipo, sectionId, ROOT);

/** Calls made so far, then a throw on target 2's FIRST `<tld>0` record delete. */
function failingAtTargetTwo(calls: string[]) {
	return async (sectionTipo: string, sectionId: number) => {
		calls.push(`${sectionTipo}/${sectionId}`);
		if (sectionTipo === `${TLDS[1]}0`) throw new Error('injected failure at target 2');
		return realDelete(sectionTipo, sectionId);
	};
}

async function ontologyMainIds(): Promise<number[]> {
	const ids: number[] = [];
	for (const tld of TLDS) {
		const rows = (await sql.unsafe(
			`SELECT section_id FROM "${ONTOLOGY_MAIN_TABLE}"
			  WHERE section_tipo = $1 AND string @> $2::text::jsonb`,
			[ONTOLOGY_MAIN, tldFilter(tld)],
		)) as { section_id: number }[];
		if (rows.length !== 1) throw new Error(`setup: ${tld} has ${rows.length} ontology35 rows`);
		ids.push(Number(rows[0]?.section_id));
	}
	return ids;
}

function doorRequest(targets: readonly number[]) {
	return {
		principal: ADMIN,
		sectionTipo: REGISTRY,
		targets,
		mode: 'delete_record' as const,
		deleteWithChildren: false,
		clientIp: null,
		revocationReason: 'registry_delete_multi_target_atomic_native',
	};
}

describe.if(DB_READY)(
	'registry delete — a multi-target cascade is one transaction (RCD-44)',
	() => {
		beforeEach(build);
		afterAll(sweep);

		test('M1 door: [A, tld-less] refuses whole — record.delete_failed, A untouched', async () => {
			const before = await snapshot();
			const run = deleteRecordsThroughDoor(doorRequest([REGISTRY_IDS.A, REGISTRY_IDS.BROKEN]));
			await expect(run).rejects.toMatchObject({ code: 'record.delete_failed' });
			await clearOntologyDerivedCaches();
			expect(await snapshot()).toBe(before);
		});

		test('M2 an injected failure at target 2 (after target 1 tore down) rolls BOTH back', async () => {
			const before = await snapshot();
			const calls: string[] = [];
			const run = deleteOntologyMains(
				REGISTRY,
				[REGISTRY_IDS.B, REGISTRY_IDS.A],
				failingAtTargetTwo(calls),
			);
			await expect(run).rejects.toThrow('injected failure at target 2');
			// Target 1 really ran its whole teardown (ontology35, its record, itself) first.
			expect(calls.slice(0, 3)).toEqual([
				expect.stringMatching(/^ontology35\/\d+$/),
				`${TLDS[0]}0/${NODE_ID}`,
				`${REGISTRY}/${REGISTRY_IDS.A}`,
			]);
			await clearOntologyDerivedCaches();
			expect(await snapshot()).toBe(before);
		});

		test('M3 ontology35 callers: a failure at target 2 rolls both back, hierarchy1 untouched', async () => {
			const mainIds = await ontologyMainIds();
			const before = await snapshot();
			const calls: string[] = [];
			const run = deleteOntologyMains(ONTOLOGY_MAIN, mainIds, failingAtTargetTwo(calls));
			await expect(run).rejects.toThrow('injected failure at target 2');
			expect(calls[0]).toBe(`${TLDS[0]}0/${NODE_ID}`);
			await clearOntologyDerivedCaches();
			expect(await snapshot()).toBe(before);
		});

		test("M4 every target's rows are locked before target 1's first record delete returns", async () => {
			let release: () => void = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered: () => void = () => {};
			const inside = new Promise<void>((resolve) => {
				entered = resolve;
			});
			let calls = 0;
			const pausing = async (sectionTipo: string, sectionId: number) => {
				calls++;
				if (calls === 1) {
					entered();
					await gate;
				}
				return realDelete(sectionTipo, sectionId);
			};
			const cascade = deleteOntologyMains(REGISTRY, [REGISTRY_IDS.A, REGISTRY_IDS.B], pausing);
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
				probes.push(await nowait(REGISTRY_TABLE, REGISTRY, REGISTRY_IDS.B));
				probes.push(await nowait(NODE_TABLE, `${TLDS[1]}0`, NODE_ID));
			} finally {
				release();
			}
			const outcome = await cascade;
			expect(outcome.ok).toBe(true);
			// 55P03 lock_not_available: target 2's rows were already held.
			expect(probes).toEqual(['55P03', '55P03']);
		});

		test('M5 door control: both targets deleted, both TLDs uninstalled', async () => {
			const outcome = await deleteRecordsThroughDoor(
				doorRequest([REGISTRY_IDS.A, REGISTRY_IDS.B, REGISTRY_IDS.A]),
			);
			expect(outcome).toEqual({
				deleted: [REGISTRY_IDS.A, REGISTRY_IDS.B],
				notDeleted: [],
				refused: new Map(),
			});
			expect(await counts()).toEqual({
				zzrcmta: { nodes: 0, records: 0, main: 0 },
				zzrcmtb: { nodes: 0, records: 0, main: 0 },
				registry: [REGISTRY_IDS.BROKEN],
			});
		});

		test('M6 ontology35 control: both TLDs lose their ontology, hierarchy1 records stay', async () => {
			const outcome = await deleteOntologyMains(ONTOLOGY_MAIN, await ontologyMainIds(), realDelete);
			expect(outcome.ok).toBe(true);
			// Per target: its <tld>0 record + itself (the by-tld sweep skips the caller).
			expect(outcome.deletedRecords).toBe(4);
			expect(await counts()).toEqual({
				zzrcmta: { nodes: 0, records: 0, main: 0 },
				zzrcmtb: { nodes: 0, records: 0, main: 0 },
				registry: Object.values(REGISTRY_IDS),
			});
		});

		test(
			'M7 a refused cascade answers before locking the teardown rows (no wait on a holder)',
			async () => {
				await insertMatrixRecordWithExplicitId(REGISTRY_TABLE, REGISTRY, DUPLICATE_ID, {
					string: { hierarchy6: [{ id: 1, lang: 'lg-nolan', value: TLDS[0] }] },
				});
				await clearOntologyDerivedCaches();
				const before = await snapshot();
				const holder = await sql.reserve();
				let held = false;
				try {
					await holder.unsafe('BEGIN');
					const locked = (await holder.unsafe(
						`SELECT section_id FROM "${NODE_TABLE}" WHERE section_tipo = $1 AND section_id = $2 FOR UPDATE`,
						[`${TLDS[0]}0`, NODE_ID],
					)) as unknown[];
					expect(locked.length).toBe(1);
					held = true;
					const run = deleteOntologyMains(REGISTRY, [REGISTRY_IDS.A], realDelete).then(
						() => 'deleted',
						(error: unknown) =>
							String((error as { code?: string }).code ?? (error as Error).message),
					);
					const answer = await Promise.race([
						run,
						Bun.sleep(REFUSAL_BUDGET_MS).then(() => 'waited on the holder'),
					]);
					// Release, then let a waiting cascade finish (it refuses too, under the lock).
					await holder.unsafe('ROLLBACK');
					held = false;
					expect(await run).toBe('ontology.teardown_refused');
					expect(answer).toBe('ontology.teardown_refused');
				} finally {
					if (held) await holder.unsafe('ROLLBACK');
					holder.release();
				}
				await clearOntologyDerivedCaches();
				expect(await snapshot()).toBe(before);
			},
			M7_TIMEOUT_MS,
		);

		test(
			'M8 admission re-runs under the locks: a declarer committed while the cascade waited refuses it',
			async () => {
				const before = await snapshot();
				const holder = await sql.reserve();
				let held = false;
				try {
					await holder.unsafe('BEGIN');
					const holderPid = Number(
						((await holder.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[])[0]?.pid,
					);
					await holder.unsafe(
						`SELECT section_id FROM "${NODE_TABLE}" WHERE section_tipo = $1 AND section_id = $2 FOR UPDATE`,
						[`${TLDS[0]}0`, NODE_ID],
					);
					held = true;
					const run = deleteOntologyMains(REGISTRY, [REGISTRY_IDS.A], realDelete).then(
						() => 'deleted',
						(error: unknown) =>
							String((error as { code?: string }).code ?? (error as Error).message),
					);
					// Wait until the cascade (admitted: A was sole declarer) blocks on the holder.
					let blocked = 0;
					for (let poll = 0; poll < 100 && blocked === 0; poll++) {
						blocked = await countOf(
							'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))',
							[holderPid],
						);
						if (blocked === 0) await Bun.sleep(50);
					}
					expect(blocked).toBe(1);
					await insertMatrixRecordWithExplicitId(REGISTRY_TABLE, REGISTRY, DUPLICATE_ID, {
						string: { hierarchy6: [{ id: 1, lang: 'lg-nolan', value: TLDS[0] }] },
					});
					await holder.unsafe('ROLLBACK');
					held = false;
					expect(await run).toBe('ontology.teardown_refused');
				} finally {
					if (held) await holder.unsafe('ROLLBACK');
					holder.release();
				}
				await clearOntologyDerivedCaches();
				expect(await snapshot()).toBe(before);
			},
			M7_TIMEOUT_MS,
		);
	},
);

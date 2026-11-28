/**
 * THE WRITE-SECTION SCOPE BOUNDS THE TLD-UNINSTALL CASCADE (RCD-30 residual,
 * WC-2026-11-28-mcp-write-scope-children, addendum 2026-11-28 registry cascade).
 *
 * WHAT WAS WRONG: `dedalo_delete_record` on a hierarchy1 / ontology35 record
 * runs delete_door.ts cascadeRegistryRecords → ontology_delete.ts
 * deleteOntologyMains, which deletes the tld's ontology35 row, every `<tld>0`
 * node record and the dd_ontology nodes — none of them asked the write-section
 * scope. With allowlist [hierarchy1] and a global admin, one delete removed
 * records in sections outside the allowlist.
 *
 * THE CONTRACT (the cascade's footprint is asserted AS DECLARED — the caller
 * section, ontology35, `<tld>0` per target — before the first row lock):
 *   S1  MCP door, allowlist [hierarchy1]: refused perm.section_not_writable,
 *       byte-identical.
 *   S2  [hierarchy1, ontology35]: refused on `<tld>0`, byte-identical.
 *   S3  [hierarchy1, `<tld>0`]: refused on ontology35, byte-identical.
 *   S4  ontology35 caller, scope [ontology35]: refused on `<tld>0`.
 *   S5  caller section outside the scope: refused on the caller section,
 *       BEFORE its row lock (a holder of the registry row never waits it out).
 *   S6  scope refusal BEFORE the teardown row locks (a holder of the `<tld>0`
 *       record never waits it out).
 *   S7  control: the full footprint listed → the TLD is uninstalled.
 *   S8  control: no scope (human API) → the TLD is uninstalled.
 *
 * SITUATION: one hierarchy1 record (explicit id) declaring scratch TLD `zzrdws`,
 * its ontology35 row, `<tld>0` root + one projected node record. Built through
 * the engine's writers, swept before and after.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { getToolSpec, runTool } from '../../src/ai/mcp/registry.ts';
import { deleteTldNodes } from '../../src/core/db/dd_ontology.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { insertMatrixRecordWithExplicitId } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { deleteOntologyMains } from '../../src/core/ontology/ontology_delete.ts';
import {
	createDdOntologyRootNode,
	ensureMainSection,
	insertDdOntologyRecord,
} from '../../src/core/ontology/ontology_write.ts';
import { deleteRecordsThroughDoor } from '../../src/core/section/record/delete_door.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import {
	type Principal,
	resolvePrincipal,
	SUPERUSER_ID,
} from '../../src/core/security/permissions.ts';
import { runWithWritableSections } from '../../src/core/security/write_section_scope.ts';
import { modelTipoFor } from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { mustGet } from '../helpers/assert.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const ROOT = SUPERUSER_ID;
const TLD = 'zzrdws';
const NODES_SECTION = `${TLD}0`;
const REGISTRY = 'hierarchy1';
const REGISTRY_TABLE = 'matrix_hierarchy_main';
const REGISTRY_ID = 944421;
const ONTOLOGY_MAIN = 'ontology35';
const ONTOLOGY_MAIN_TABLE = 'matrix_ontology_main';
const NODE_TABLE = 'matrix_ontology';
const NODE_ID = 1;
/** A refusal must answer well inside this while a holder keeps a row. */
const REFUSAL_BUDGET_MS = 2_000;
const HOLDER_TIMEOUT_MS = 8_000;
const mainIdsSeen = new Set<number>();
let principal: Principal;

const tldFilter = () => encodeForJsonb({ hierarchy6: [{ value: TLD }] });

async function mainIds(): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${ONTOLOGY_MAIN_TABLE}"
		  WHERE section_tipo = $1 AND string @> $2::text::jsonb ORDER BY section_id`,
		[ONTOLOGY_MAIN, tldFilter()],
	)) as { section_id: number }[];
	const ids = rows.map((row) => Number(row.section_id));
	for (const id of ids) mainIdsSeen.add(id);
	return ids;
}

/** Everything the cascade could touch, as text (ids included). */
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
	const main = await sql.unsafe(
		`SELECT section_id, string::text AS string FROM "${ONTOLOGY_MAIN_TABLE}"
		  WHERE section_tipo = $1 AND string @> $2::text::jsonb ORDER BY section_id`,
		[ONTOLOGY_MAIN, tldFilter()],
	);
	const registry = await sql.unsafe(
		`SELECT section_id, string::text AS string FROM "${REGISTRY_TABLE}"
		  WHERE section_tipo = $1 AND section_id = $2`,
		[REGISTRY, REGISTRY_ID],
	);
	await mainIds();
	return JSON.stringify({ nodes, records, main, registry });
}

async function countOf(query: string, params: unknown[]): Promise<number> {
	return Number(((await sql.unsafe(query, params as never[])) as { n: number }[])[0]?.n ?? 0);
}

async function counts(): Promise<Record<string, number>> {
	return {
		nodes: await countOf('SELECT count(*)::int AS n FROM dd_ontology WHERE tld = $1', [TLD]),
		records: await countOf(
			`SELECT count(*)::int AS n FROM "${NODE_TABLE}" WHERE section_tipo = $1`,
			[NODES_SECTION],
		),
		main: (await mainIds()).length,
		registry: await countOf(
			`SELECT count(*)::int AS n FROM "${REGISTRY_TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[REGISTRY, REGISTRY_ID],
		),
	};
}

async function sweep(): Promise<void> {
	await assertTestDatabase('registry_delete_write_scope_native: sweep');
	await mainIds();
	await deleteTldNodes(TLD);
	await sql.unsafe(`DELETE FROM "${NODE_TABLE}" WHERE section_tipo = $1`, [NODES_SECTION]);
	await sql.unsafe(
		`DELETE FROM "${ONTOLOGY_MAIN_TABLE}" WHERE section_tipo = $1 AND string @> $2::text::jsonb`,
		[ONTOLOGY_MAIN, tldFilter()],
	);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1', [NODES_SECTION]);
	await sql.unsafe('DELETE FROM matrix_counter WHERE tipo = $1', [NODES_SECTION]);
	await sql.unsafe(`DELETE FROM "${REGISTRY_TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
		REGISTRY,
		REGISTRY_ID,
	]);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2', [
		REGISTRY,
		REGISTRY_ID,
	]);
	await sql.unsafe(
		'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
		[ONTOLOGY_MAIN, [...mainIdsSeen]],
	);
	await clearOntologyDerivedCaches();
}

async function build(): Promise<void> {
	await sweep();
	await assertTestDatabase('registry_delete_write_scope_native: build');
	const modelTipo = await modelTipoFor('section');
	await insertMatrixRecordWithExplicitId(REGISTRY_TABLE, REGISTRY, REGISTRY_ID, {
		string: { hierarchy6: [{ id: 1, lang: 'lg-nolan', value: TLD }] },
	});
	await ensureMainSection(
		{ tld: TLD, typology_id: 2, name_data: [{ id: 1, lang: 'lg-eng', value: `${TLD} scope` }] },
		ROOT,
	);
	await createDdOntologyRootNode({ tld: TLD }, ROOT);
	await insertMatrixRecordWithExplicitId(NODE_TABLE, NODES_SECTION, NODE_ID, {
		data: { label: TLD, section_id: NODE_ID, section_tipo: NODES_SECTION },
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
			ontology5: [{ id: 1, lang: 'lg-spa', value: `${TLD}${NODE_ID} section` }],
			ontology7: [{ id: 1, lang: 'lg-nolan', value: TLD }],
		},
	});
	if ((await insertDdOntologyRecord(NODES_SECTION, NODE_ID)) !== `${TLD}${NODE_ID}`) {
		throw new Error(`setup: ${NODES_SECTION} did not project`);
	}
	await clearOntologyDerivedCaches();
	const built = await counts();
	expect(built.nodes).toBeGreaterThanOrEqual(2);
	expect([built.records, built.main, built.registry]).toEqual([1, 1, 1]);
}

function doorRequest(sectionTipo: string, targets: readonly number[]) {
	return {
		principal,
		sectionTipo,
		targets,
		mode: 'delete_record' as const,
		deleteWithChildren: false,
		clientIp: null,
		revocationReason: 'registry_delete_write_scope_native',
	};
}

/** The door inside a write-section scope: the refusal's section, or null when it ran. */
async function scopedDoor(
	sectionTipo: string,
	targets: number[],
	sections: string[],
): Promise<{ code: string; section: unknown } | null> {
	try {
		await runWithWritableSections(new Set(sections), () =>
			deleteRecordsThroughDoor(doorRequest(sectionTipo, targets)),
		);
		return null;
	} catch (error) {
		if (!isDedaloError(error)) throw error;
		return { code: error.code, section: error.coordinates?.section_tipo };
	}
}

const refusedOn = (section: string) => ({ code: 'perm.section_not_writable', section });

/** Hold `table`/`sectionTipo`/`sectionId` FOR UPDATE on another connection while `run` races a budget. */
async function whileHeld(
	table: string,
	sectionTipo: string,
	sectionId: number,
	run: () => Promise<unknown>,
): Promise<unknown> {
	const holder = await sql.reserve();
	try {
		await holder.unsafe('BEGIN');
		const locked = (await holder.unsafe(
			`SELECT section_id FROM "${table}" WHERE section_tipo = $1 AND section_id = $2 FOR UPDATE`,
			[sectionTipo, sectionId],
		)) as unknown[];
		expect(locked.length).toBe(1);
		const timeout = new Promise((resolve) =>
			setTimeout(() => resolve('waited on the holder'), REFUSAL_BUDGET_MS),
		);
		return await Promise.race([run(), timeout]);
	} finally {
		await holder.unsafe('ROLLBACK');
		holder.release();
	}
}

describe.if(DB_READY)('registry delete — the write-section scope bounds the TLD cascade', () => {
	beforeEach(async () => {
		principal = await resolvePrincipal(SUPERUSER_ID);
		expect(principal.isGlobalAdmin).toBe(true);
		await build();
	});
	afterAll(sweep);

	test('S1 MCP dedalo_delete_record under [hierarchy1]: refused, nothing deleted', async () => {
		const before = await snapshot();
		const answer = (await runTool(
			mustGet(getToolSpec('dedalo_delete_record'), 'dedalo_delete_record'),
			principal,
			{ section_tipo: REGISTRY, section_id: REGISTRY_ID },
			{ allowWrite: true, writableSections: new Set([REGISTRY]) },
		)) as { ok: boolean; error?: { code?: string } };
		expect(answer.ok).toBe(false);
		expect(answer.error?.code).toBe('perm.section_not_writable');
		await clearOntologyDerivedCaches();
		expect(await snapshot()).toBe(before);
	});

	test('S2 [hierarchy1, ontology35]: refused on <tld>0, byte-identical', async () => {
		const before = await snapshot();
		expect(await scopedDoor(REGISTRY, [REGISTRY_ID], [REGISTRY, ONTOLOGY_MAIN])).toEqual(
			refusedOn(NODES_SECTION),
		);
		await clearOntologyDerivedCaches();
		expect(await snapshot()).toBe(before);
	});

	test('S3 [hierarchy1, <tld>0]: refused on ontology35, byte-identical', async () => {
		const before = await snapshot();
		expect(await scopedDoor(REGISTRY, [REGISTRY_ID], [REGISTRY, NODES_SECTION])).toEqual(
			refusedOn(ONTOLOGY_MAIN),
		);
		await clearOntologyDerivedCaches();
		expect(await snapshot()).toBe(before);
	});

	test('S4 ontology35 caller under [ontology35]: refused on <tld>0, byte-identical', async () => {
		const ids = await mainIds();
		expect(ids.length).toBe(1);
		const before = await snapshot();
		expect(await scopedDoor(ONTOLOGY_MAIN, ids, [ONTOLOGY_MAIN])).toEqual(refusedOn(NODES_SECTION));
		await clearOntologyDerivedCaches();
		expect(await snapshot()).toBe(before);
	});

	test(
		'S5 caller section outside the scope: refused before its row lock',
		async () => {
			const before = await snapshot();
			const outcome = await whileHeld(REGISTRY_TABLE, REGISTRY, REGISTRY_ID, () =>
				scopedDoor(REGISTRY, [REGISTRY_ID], [ONTOLOGY_MAIN, NODES_SECTION]),
			);
			expect(outcome).toEqual(refusedOn(REGISTRY));
			await clearOntologyDerivedCaches();
			expect(await snapshot()).toBe(before);
		},
		HOLDER_TIMEOUT_MS,
	);

	test(
		'S6 a scope refusal answers before the teardown row locks',
		async () => {
			const before = await snapshot();
			const outcome = await whileHeld(NODE_TABLE, NODES_SECTION, NODE_ID, () =>
				scopedDoor(REGISTRY, [REGISTRY_ID], [REGISTRY, ONTOLOGY_MAIN]),
			);
			expect(outcome).toEqual(refusedOn(NODES_SECTION));
			await clearOntologyDerivedCaches();
			expect(await snapshot()).toBe(before);
		},
		HOLDER_TIMEOUT_MS,
	);

	test('S7 control: the full footprint listed — the TLD is uninstalled', async () => {
		expect(
			await scopedDoor(REGISTRY, [REGISTRY_ID], [REGISTRY, ONTOLOGY_MAIN, NODES_SECTION]),
		).toBeNull();
		expect(await counts()).toEqual({ nodes: 0, records: 0, main: 0, registry: 0 });
	});

	test('S8 control: no scope (the human API) — the TLD is uninstalled', async () => {
		const outcome = await deleteOntologyMains(REGISTRY, [REGISTRY_ID], (st, id) =>
			deleteSectionRecord(st, id, ROOT),
		);
		expect(outcome.ok).toBe(true);
		expect(await counts()).toEqual({ nodes: 0, records: 0, main: 0, registry: 0 });
	});
});

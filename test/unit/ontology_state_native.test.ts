/**
 * ontology_state — inspect / rebuild. TS-NATIVE write-path contract.
 *
 * `dd_ontology` is a projection of `matrix_ontology` (one node per record). The PHP-inherited
 * `regenerate` enforced that by WIPING every node for the TLD and rebuilding, with a leftover
 * `dd_ontology_bk` table as its only, untested, rollback. `ontology_state` keeps the wipe but
 * makes it TRANSACTIONAL, and adds the DIFF that says why you would run one (`inspectOntology`).
 *
 * The incremental `ensureOntology` companion this file also used to gate was removed
 * 2026-08-11 (module header): a transactional rebuild publishes atomically, so every case
 * below is now asserted against `rebuildOntology` — the ONE writer.
 *
 * Scratch: TLD 'zzo'. Its matrix_ontology records are seeded DIRECTLY (section 'zzo0',
 * ontology7=tld, ontology5=term) so each test starts from a known source, independent of the
 * hierarchy provisioning machinery. Everything 'zzo' is swept afterwards.
 *
 * HELD NODES (2026-12-07, staged machine-name config D1–D3): a record whose machine-name
 * configuration is incomplete is held — the rebuild keeps its last good row (never an
 * orphan), writes none when it had none, reports it in `state.held` (never drift, so
 * `inSync` converges), and projects it again once the record is complete. Mutations: the
 * orphan exclusion dropped → the kept-row leg red; the drift exclusion dropped → `inSync` red.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
	alignDdOntologyIdSequence,
	deleteTldNodes,
	upsertDdOntologyNode,
} from '../../src/core/db/dd_ontology.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { inspectOntology, rebuildOntology } from '../../src/core/ontology/ontology_state.ts';

const TLD = 'zzo';
const SECTION = `${TLD}0`; // matrix_ontology section for this tld
const USER_ID = -1;

const drift = (state: Awaited<ReturnType<typeof inspectOntology>>, kind: string) =>
	state.drift.filter((d) => d.kind === kind).map((d) => d.tipo);

async function seedRecord(sectionId: number, term: string): Promise<void> {
	await sql.unsafe(
		`INSERT INTO matrix_ontology (section_id, section_tipo, string)
		 VALUES ($1, $2, $3::text::jsonb)`,
		[
			sectionId,
			SECTION,
			JSON.stringify({
				ontology7: [{ id: 1, lang: 'lg-spa', value: TLD }],
				ontology5: [{ id: 1, lang: 'lg-eng', value: term }],
			}),
		],
	);
	await clearOntologyDerivedCaches();
}

async function storedTerm(tipo: string): Promise<string | null> {
	const rows = (await sql.unsafe("SELECT term->>'lg-eng' AS t FROM dd_ontology WHERE tipo = $1", [
		tipo,
	])) as { t: string | null }[];
	return rows[0]?.t ?? null;
}

async function backupTableExists(): Promise<boolean> {
	const rows = (await sql.unsafe("SELECT to_regclass('dd_ontology_bk') AS reg")) as {
		reg: string | null;
	}[];
	return rows[0]?.reg != null;
}

// A FOREIGN tld's row planted ahead of the id sequence (the sequence-lag gate).
const AHEAD_TLD = 'zzp';

async function sweep(): Promise<void> {
	await deleteTldNodes(TLD);
	await deleteTldNodes(AHEAD_TLD);
	await sql.unsafe('DELETE FROM matrix_ontology WHERE section_tipo = $1', [SECTION]);
	await sql.unsafe(
		`DELETE FROM matrix_ontology_main WHERE section_tipo = 'ontology35' AND string @> $1::text::jsonb`,
		[JSON.stringify({ hierarchy6: [{ value: TLD }] })],
	);
	await clearOntologyDerivedCaches();
}

beforeEach(async () => {
	await sweep();
	await seedRecord(1, 'First');
	await seedRecord(2, 'Second');
});

afterAll(sweep);

describe('inspectOntology', () => {
	test('reports every parsed record as MISSING when dd_ontology is empty', async () => {
		const state = await inspectOntology(TLD);

		expect(state.inSync).toBe(false);
		expect(state.matrixNodes).toBe(2);
		expect(drift(state, 'missing').sort()).toEqual(['zzo1', 'zzo2']);
		expect(state.mainNodeOk).toBe(false);
		// pure read — it created nothing
		expect(state.storedNodes).toBe(0);
	});
});

describe('rebuildOntology', () => {
	test('builds every parsed node + the main node, and becomes in sync', async () => {
		const outcome = await rebuildOntology(TLD, USER_ID);

		expect(outcome.ok).toBe(true);
		expect(outcome.state.inSync).toBe(true);
		expect(outcome.state.mainNodeOk).toBe(true);
		expect(await storedTerm('zzo1')).toBe('First');
		expect(outcome.applied).toContain('rebuilt 2 node(s)');
	});

	test('is idempotent — the second rebuild lands the same projection', async () => {
		await rebuildOntology(TLD, USER_ID);
		const again = await rebuildOntology(TLD, USER_ID);

		expect(again.ok).toBe(true);
		expect(again.state.inSync).toBe(true);
		expect(again.state.storedNodes).toBe(3); // zzo0 (main) + zzo1 + zzo2
		expect(await storedTerm('zzo1')).toBe('First');
	});

	test('re-creates a node deleted out from under it (missing drift)', async () => {
		await rebuildOntology(TLD, USER_ID);
		await sql.unsafe("DELETE FROM dd_ontology WHERE tipo = 'zzo1'");
		await clearOntologyDerivedCaches();

		const before = await inspectOntology(TLD);
		expect(drift(before, 'missing')).toEqual(['zzo1']);

		const outcome = await rebuildOntology(TLD, USER_ID);
		expect(outcome.state.inSync).toBe(true);
		expect(await storedTerm('zzo1')).toBe('First');
	});

	test('drops an ORPHANED node the matrix source no longer produces', async () => {
		await rebuildOntology(TLD, USER_ID);
		// A node with this tld but no backing matrix record (e.g. a record was deleted).
		await upsertDdOntologyNode({
			tipo: 'zzo9',
			parent: null,
			term: { 'lg-eng': 'ghost' },
			model: 'section',
			order_number: null,
			relations: null,
			tld: TLD,
			properties: null,
			model_tipo: null,
			is_model: false,
			is_translatable: false,
			is_main: false,
			propiedades: null,
		});
		await clearOntologyDerivedCaches();

		const before = await inspectOntology(TLD);
		expect(drift(before, 'orphaned')).toEqual(['zzo9']);

		const outcome = await rebuildOntology(TLD, USER_ID);
		expect(outcome.state.inSync).toBe(true);
		expect(drift(outcome.state, 'orphaned')).toEqual([]);
	});

	test('fixes a STALE node when the matrix source changed', async () => {
		await rebuildOntology(TLD, USER_ID);
		// Edit the matrix record without updating dd_ontology (the drift scenario).
		await sql.unsafe(
			`UPDATE matrix_ontology SET string = jsonb_set(string, '{ontology5,0,value}', '"Renamed"')
			 WHERE section_tipo = $1 AND section_id = 1`,
			[SECTION],
		);
		await clearOntologyDerivedCaches();

		const before = await inspectOntology(TLD);
		const stale = before.drift.find((d) => d.tipo === 'zzo1');
		expect(stale?.kind).toBe('stale');
		expect(stale?.diffColumns).toContain('term');

		const outcome = await rebuildOntology(TLD, USER_ID);
		expect(outcome.state.inSync).toBe(true);
		expect(await storedTerm('zzo1')).toBe('Renamed');
	});

	test('re-derives the bootstrap main node — the wipe never leaves the tld rootless', async () => {
		const outcome = await rebuildOntology(TLD, USER_ID);
		// zzo0 is created by the bootstrap, not parsed from a matrix record. deleteTldNodes
		// takes it with the rest, so the rebuild MUST put it back or the tld loses its
		// runtime root.
		expect(outcome.state.mainNodeOk).toBe(true);
		expect(outcome.applied).toContain(`main node ${TLD}0`);

		const again = await rebuildOntology(TLD, USER_ID);
		expect(again.state.mainNodeOk).toBe(true);
	});

	test('rebuilds transactionally and leaves NO backup table behind', async () => {
		await rebuildOntology(TLD, USER_ID);

		const outcome = await rebuildOntology(TLD, USER_ID);

		expect(outcome.ok).toBe(true);
		expect(outcome.state.inSync).toBe(true);
		expect(await storedTerm('zzo1')).toBe('First');
		// The new rebuild uses a transaction, NOT the old fragile dd_ontology_bk protocol.
		expect(await backupTableExists()).toBe(false);
	});
});

describe('dd_ontology id sequence — lag healing (alignDdOntologyIdSequence)', () => {
	type SeqRow = { last_value: string; is_called: boolean };
	const readSeq = async (): Promise<SeqRow> =>
		(
			(await sql.unsafe('SELECT last_value, is_called FROM dd_ontology_id_seq')) as SeqRow[]
		)[0] as SeqRow;
	const nextSeqValue = async (): Promise<number> => {
		const seq = await readSeq();
		return Number(seq.last_value) + (seq.is_called ? 1 : 0);
	};
	/** Explicit-id INSERT = what a dump/COPY restore does: the row lands, the sequence stays. */
	const plantAhead = async (id: number, n = 1): Promise<void> => {
		await sql.unsafe(
			`INSERT INTO dd_ontology (id, tipo, tld, model) VALUES ($1, $2, $3, 'section')`,
			[id, `${AHEAD_TLD}${n}`, AHEAD_TLD],
		);
		await clearOntologyDerivedCaches();
	};

	test('rebuild: a row planted at the next sequence id does not collide on the pkey', async () => {
		const aheadId = await nextSeqValue();
		await plantAhead(aheadId);

		const result = await rebuildOntology(TLD, USER_ID);

		expect(result.errors).toEqual([]);
		expect(result.ok).toBe(true);
		expect(await storedTerm('zzo1')).toBe('First');
		expect(await nextSeqValue()).toBeGreaterThan(aheadId);
	});

	test('incremental door: upsertDdOntologyNode heals the lag too', async () => {
		const aheadId = await nextSeqValue();
		await plantAhead(aheadId);

		const id = await upsertDdOntologyNode({
			tipo: `${AHEAD_TLD}2`,
			tld: AHEAD_TLD,
			model: 'section',
		});

		expect(id).toBeGreaterThan(aheadId);
	});

	test('is_called=false at MAX(id): the next value is taken, so it IS lagging', async () => {
		await plantAhead(await nextSeqValue());
		const maxRows = (await sql.unsafe('SELECT MAX(id) AS m FROM dd_ontology')) as { m: string }[];
		const maxId = Number(maxRows[0]?.m);
		await sql.unsafe(`SELECT setval('dd_ontology_id_seq', $1, false)`, [maxId]);

		expect(await alignDdOntologyIdSequence()).toBe(true);
		expect(await nextSeqValue()).toBe(maxId + 1);
		const result = await rebuildOntology(TLD, USER_ID);
		expect(result.errors).toEqual([]);
	});

	test('RAISE-ONLY: a healthy sequence above MAX(id) is never moved', async () => {
		// burn values so the sequence sits strictly above MAX(id)
		await sql.unsafe(`SELECT nextval('dd_ontology_id_seq') FROM generate_series(1, 3)`);
		const before = await readSeq();

		expect(await alignDdOntologyIdSequence()).toBe(false);
		expect(await readSeq()).toEqual(before);
	});
});

// ---------------------------------------------------------------------------
// HELD nodes (staged machine-name config, 2026-12-07, owner decisions D1–D3;
// WC-2026-10-21-ontology-update-rebuild addendum): a record whose machine-name
// configuration is incomplete is HELD — its own channel, never drift.
// ---------------------------------------------------------------------------

/**
 * Stage an incomplete machine-name configuration on a seeded record, as an editor's
 * one-component saves may leave it (D4): a name (ontology43) on a label-class node whose
 * flag (ontology44) is No — `without_flag`. Undone by `completeRecord`.
 */
async function stageDefect(sectionId: number): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_ontology
		    SET string = string || $3::text::jsonb,
		        relation = COALESCE(relation, '{}'::jsonb) || $4::text::jsonb
		  WHERE section_tipo = $1 AND section_id = $2`,
		[
			SECTION,
			sectionId,
			JSON.stringify({
				ontology43: [{ id: 1, lang: 'lg-nolan', value: `zzo_staged_${sectionId}` }],
			}),
			JSON.stringify({
				ontology44: [
					{
						id: 1,
						type: 'dd151',
						section_id: '2',
						section_tipo: 'dd64',
						from_component_tipo: 'ontology44',
					},
				],
			}),
		],
	);
	await clearOntologyDerivedCaches();
}

/** The editor's last save: the flag set to Yes — the staged name is now a valid machine name. */
async function completeRecord(sectionId: number): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_ontology SET relation = jsonb_set(relation, '{ontology44,0,section_id}', '"1"')
		  WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	);
	await clearOntologyDerivedCaches();
}

async function wholeRow(tipo: string): Promise<unknown> {
	const rows = (await sql.unsafe('SELECT to_jsonb(d) AS row FROM dd_ontology d WHERE tipo = $1', [
		tipo,
	])) as { row: unknown }[];
	return rows[0]?.row ?? null;
}

describe('held nodes (staged machine-name config)', () => {
	test('the rebuild KEEPS a held node’s last good row (no orphan delete), reports it, is in sync', async () => {
		await rebuildOntology(TLD, USER_ID);
		const row = await wholeRow('zzo2');
		expect(row).not.toBeNull();
		await stageDefect(2);

		const before = await inspectOntology(TLD);
		expect(before.held).toEqual([
			{ tipo: 'zzo2', source: `${SECTION}/2`, defects: [{ kind: 'without_flag' }], hasRow: true },
		]);
		// Its own channel: not stale (the parse differs), not orphaned (it is not written).
		expect(before.drift).toEqual([]);
		expect(before.inSync).toBe(true);
		expect(before.matrixNodes).toBe(2);

		const outcome = await rebuildOntology(TLD, USER_ID);
		expect(outcome.ok).toBe(true);
		expect(outcome.errors).toEqual([]);
		expect(outcome.state.held.map((item) => item.tipo)).toEqual(['zzo2']);
		expect(outcome.msg).toContain('1 node(s) held');
		expect(outcome.applied).toContain('rebuilt 1 node(s)');
		expect(await wholeRow('zzo2')).toEqual(row);
		expect(outcome.state.inSync).toBe(true);
	});

	test('a held node with NO prior row gets none (D3)', async () => {
		await stageDefect(2);
		const outcome = await rebuildOntology(TLD, USER_ID);
		expect(outcome.ok).toBe(true);
		expect(outcome.state.held).toEqual([
			{ tipo: 'zzo2', source: `${SECTION}/2`, defects: [{ kind: 'without_flag' }], hasRow: false },
		]);
		expect(await wholeRow('zzo2')).toBeNull();
		expect(await storedTerm('zzo1')).toBe('First');
		expect(outcome.state.inSync).toBe(true);
	});

	test('once the record is complete, the next rebuild projects it again (same row id)', async () => {
		await rebuildOntology(TLD, USER_ID);
		const before = (await wholeRow('zzo2')) as { id: number };
		await stageDefect(2);
		await rebuildOntology(TLD, USER_ID);
		await completeRecord(2);

		const stale = await inspectOntology(TLD);
		expect(stale.held).toEqual([]);
		expect(stale.drift.find((item) => item.tipo === 'zzo2')?.kind).toBe('stale');

		const outcome = await rebuildOntology(TLD, USER_ID);
		expect(outcome.state.held).toEqual([]);
		expect(outcome.state.inSync).toBe(true);
		expect(await wholeRow('zzo2')).toMatchObject({
			id: before.id,
			use_machine_name: true,
			machine_name: 'zzo_staged_2',
		});
	});
});

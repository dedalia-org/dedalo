/**
 * SEC-18 on the ontology / hierarchy failure reports — TS-NATIVE gate (RCZ-140).
 *
 * The reports these doors build reach the wire: tool_hierarchy's failure envelope
 * extends with `errors`, the ontology update / rebuild reports are the admin's
 * panel. ERRORS_SPEC reserves a thrown error's text (driver SQL fragments, table
 * and door names, a DedaloError's log-only `.message`) for the server log. Each
 * door is DRIVEN TO THROW here, with a raw error carrying a marker, and its report
 * must carry the deliberate sentence (failure_sentence.ts) — never the marker:
 *
 *  A. restoreAfterThrow (the ontology update / staged import catch) — a raw
 *     Error → the fixed sentence; a DedaloError → its wire text + code, never
 *     its log-only `.message`.
 *  B. rebuildOntology — the throw inside its try (the id-sequence alignment).
 *  C. generateVirtualSection — the throw inside the provisioning rollback scope
 *     (ensureMainSection), on a scratch hierarchy1 row.
 *  D. rebuildHierarchy — a raw throw from the teardown (the caller's
 *     deleteRecord) → rolledBackOutcome's msg and errors.
 *
 * Scratch hygiene: one hierarchy1 row (TLD 'zzfs', id 900031), its provisioned
 * nodes / records / ontology_main row — swept before and after (tld-scoped).
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as ddOntologyModule from '../../src/core/db/dd_ontology.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { generateVirtualSection } from '../../src/core/ontology/hierarchy_provision.ts';
import { rebuildHierarchy } from '../../src/core/ontology/hierarchy_state.ts';
import { deleteOntologyByTld } from '../../src/core/ontology/ontology_delete.ts';
import { rebuildOntology } from '../../src/core/ontology/ontology_state.ts';
import { restoreAfterThrow } from '../../src/core/ontology/ontology_update.ts';
import * as ontologyWriteModule from '../../src/core/ontology/ontology_write.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const RAW =
	'relation "zz_secret_table" violates constraint zz_fk — SELECT rolpassword FROM pg_authid';
const SENTENCE = 'an internal error occurred (see the server log)';
const SECTION_TIPO = 'hierarchy1';
const TABLE = 'matrix_hierarchy_main';
const SCRATCH_ID = 900031;
const TLD = 'zzfs';
const USER_ID = -1;

const spies: { mockRestore: () => void }[] = [];
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});

function rawThrow(): never {
	throw new Error(RAW);
}

/** Every string of a report, flattened: what the wire would carry. */
function reportText(report: { msg?: string; errors?: readonly string[] }): string {
	return [report.msg ?? '', ...(report.errors ?? [])].join('\n');
}

async function sweep(): Promise<void> {
	await deleteOntologyByTld(TLD, (st, sid) => deleteSectionRecord(st, sid, USER_ID));
	await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
		SECTION_TIPO,
		SCRATCH_ID,
	]);
	await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [TLD]);
	await sql.unsafe('DELETE FROM matrix_hierarchy WHERE section_tipo IN ($1, $2)', [
		`${TLD}1`,
		`${TLD}2`,
	]);
	await sql.unsafe(
		`DELETE FROM matrix_time_machine
		 WHERE section_tipo IN ($1, $2, $3) OR (section_tipo = $4 AND section_id = $5)`,
		[`${TLD}0`, `${TLD}1`, `${TLD}2`, SECTION_TIPO, SCRATCH_ID],
	);
	await clearOntologyDerivedCaches();
}

beforeAll(async () => {
	await assertTestDatabase('ontology_failure_sentence_native');
	await sweep();
	await sql.unsafe(
		`INSERT INTO "${TABLE}" (section_id, section_tipo, string, relation)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			SCRATCH_ID,
			SECTION_TIPO,
			JSON.stringify({
				hierarchy5: [{ id: 1, lang: 'lg-eng', value: 'ZZFS Scratch' }],
				hierarchy6: [{ id: 1, lang: 'lg-nolan', value: TLD }],
				hierarchy109: [{ id: 1, lang: 'lg-nolan', value: 'hierarchy20' }],
			}),
			JSON.stringify({
				hierarchy4: [{ id: 1, section_id: '1', section_tipo: 'dd64' }],
				hierarchy9: [
					{
						id: 1,
						type: 'dd151',
						section_id: '2',
						section_tipo: 'hierarchy13',
						from_component_tipo: 'hierarchy9',
					},
				],
			}),
		],
	);
	await clearOntologyDerivedCaches();
});

afterAll(async () => {
	await sweep();
});

describe('SEC-18 — the ontology/hierarchy failure reports carry a sentence, never the thrown text (RCZ-140)', () => {
	test('A. restoreAfterThrow: a raw Error → the fixed sentence; a DedaloError → its wire text + code', async () => {
		const ctx = { conn: {} as never, recoveryDir: '/nonexistent' };
		const raw: string[] = [];
		await restoreAfterThrow(
			new Error(RAW),
			{ mutated: [], provisioned: [], errors: raw, landed: false },
			ctx,
		);
		expect(raw).toEqual([SENTENCE]);

		const typed: string[] = [];
		await restoreAfterThrow(
			new DedaloError('internal.invariant', { message: RAW }),
			{ mutated: [], provisioned: [], errors: typed, landed: false },
			ctx,
		);
		expect(typed.length).toBe(1);
		expect(typed[0]).toContain('(internal.invariant)');
		expect(typed[0]).not.toContain('zz_secret_table');
	});

	test('B. rebuildOntology: a throw inside the rebuild → the report names no raw text', async () => {
		spies.push(spyOn(ddOntologyModule, 'alignDdOntologyIdSequence').mockImplementation(rawThrow));
		const outcome = await rebuildOntology(TLD, USER_ID);
		expect(outcome.ok).toBe(false);
		expect(outcome.errors).toContain(SENTENCE);
		expect(reportText(outcome)).not.toContain('zz_secret_table');
	});

	test('C. generateVirtualSection: a throw in the rollback scope → rolled back, the sentence, no raw text', async () => {
		spies.push(spyOn(ontologyWriteModule, 'ensureMainSection').mockImplementation(rawThrow));
		const response = await generateVirtualSection({
			section_tipo: SECTION_TIPO,
			section_id: SCRATCH_ID,
			userId: USER_ID,
		});
		expect(response.ok).toBe(false);
		expect(response.msg).toContain('rolled back');
		expect(response.errors).toContain(SENTENCE);
		expect(reportText(response)).not.toContain('zz_secret_table');
	});

	test('D. rebuildHierarchy: a raw throw from the teardown → rolledBackOutcome carries the sentence', async () => {
		// Provision first (no spy), so the teardown has <tld>0 records to delete.
		const provisioned = await generateVirtualSection({
			section_tipo: SECTION_TIPO,
			section_id: SCRATCH_ID,
			userId: USER_ID,
		});
		expect(provisioned.errors).toEqual([]);
		expect(provisioned.ok).toBe(true);
		let teardownCalls = 0;
		const outcome = await rebuildHierarchy(SCRATCH_ID, USER_ID, async () => {
			teardownCalls++;
			rawThrow();
		});
		expect(teardownCalls).toBeGreaterThan(0);
		expect(outcome.ok).toBe(false);
		expect(outcome.errors).toEqual([SENTENCE]);
		expect(outcome.msg).toContain(SENTENCE);
		expect(reportText(outcome)).not.toContain('zz_secret_table');
	});
});

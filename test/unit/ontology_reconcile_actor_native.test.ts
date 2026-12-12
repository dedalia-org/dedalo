/**
 * GATE — AN OPERATOR'S ONTOLOGY RECONCILE APPLY IS AUTHORED BY THE OPERATOR, ALL THE WAY
 * DOWN (RCY-070, review DE0/DE7). maintenance_write_actor_native pins the DOORS (the
 * handler threads `actorUserId`, the apply refuses without one); this gate pins the
 * WRITES below them, by their Time Machine rows, on a `zzrca` scratch TLD:
 *
 *   M. ontology_machine_names (class L) applied with an actor → every TM row of the
 *      converted record names that actor (machine_name_reconcile runClass → applyClass →
 *      the save door), never the converter's system principal.
 *   S. ontology_machine_names_strays (class S) — the same, on the strays record.
 *   O. ontology applied with an actor on the drifted TLD (no main node: the rebuild mints
 *      its registry row) → the minted registry row's TM rows name the actor
 *      (ONTOLOGY_RECONCILE → rebuildOntology → ensureMainSection), never -1.
 *
 * The actor is a NON-ROOT global admin (the ACL identity fixture), never the superuser:
 * a write that fell back to -1 is visibly someone else. ontology_identifiers is held by
 * census D of maintenance_write_actor_native (its repair needs identifier-grammar
 * violators the validated CHECKs of the suite DB refuse to hold).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import {
	ONTOLOGY_MACHINE_NAMES_RECONCILE,
	ONTOLOGY_MACHINE_NAMES_STRAYS_RECONCILE,
} from '../../src/core/ontology/machine_name_reconcile.ts';
import { ONTOLOGY_RECONCILE } from '../../src/core/ontology/ontology_state.ts';
import { registerAllReconciles } from '../../src/core/reconcile/catalog.ts';
import {
	ACL_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import {
	modelTipoNamed,
	seedMachineNameScratch,
	sweepMachineNameScratch,
} from '../helpers/machine_name_scratch.ts';

const TLD = 'zzrca';
const SECTION = `${TLD}0`;
const ACTOR = String(ACL_ADMIN_USER_ID);
const item = (id: number, lang: string, value: string) => ({ id, lang, value });

/** The DISTINCT authors of the TM rows of `<section>/<id>` (as text). */
async function tmAuthors(sectionTipo: string, sectionId: number): Promise<string[]> {
	const rows = (await sql.unsafe(
		`SELECT DISTINCT user_id::text AS user_id FROM matrix_time_machine
		  WHERE section_tipo = $1 AND section_id = $2 ORDER BY 1`,
		[sectionTipo, sectionId],
	)) as { user_id: string }[];
	return rows.map((row) => row.user_id);
}

/** The scratch TLD's registry row id (null = none). */
async function registryRowId(): Promise<number | null> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM matrix_ontology_main
		  WHERE section_tipo = 'ontology35' AND string @> $1::text::jsonb`,
		[JSON.stringify({ hierarchy6: [{ value: TLD }] })],
	)) as { section_id: number }[];
	return rows[0]?.section_id ?? null;
}

async function sweep(): Promise<void> {
	const row = await registryRowId();
	if (row !== null) {
		await sql.unsafe(
			`DELETE FROM matrix_time_machine WHERE section_tipo = 'ontology35' AND section_id = $1`,
			[row],
		);
	}
	await sweepMachineNameScratch(TLD);
}

beforeAll(async () => {
	await installAclIdentityFixture();
	await registerAllReconciles();
	await sweep();
	const table = await modelTipoNamed('table');
	await seedMachineNameScratch(TLD, [
		{ sectionId: 1, modelTipo: table, term: [item(1, 'lg-spa', 'zzrca_lossless')] },
		{
			sectionId: 2,
			modelTipo: table,
			term: [item(1, 'lg-eus', 'Berria'), item(2, 'lg-spa', 'zzrca_strays')],
		},
	]);
}, 60_000);

afterAll(async () => {
	await sweep();
	await removeAclIdentityFixture();
}, 60_000);

describe('an operator’s ontology reconcile apply writes as the operator', () => {
	test('M. ontology_machine_names: the converted record’s TM rows name the actor', async () => {
		const report = await ONTOLOGY_MACHINE_NAMES_RECONCILE.run({
			apply: true,
			scope: [TLD],
			actorUserId: ACL_ADMIN_USER_ID,
		});
		expect(report.applied).toBe(1); // FLOOR: the apply wrote
		expect(await tmAuthors(SECTION, 1)).toEqual([ACTOR]);
	}, 60_000);

	test('S. ontology_machine_names_strays: the moved record’s TM rows name the actor', async () => {
		const report = await ONTOLOGY_MACHINE_NAMES_STRAYS_RECONCILE.run({
			apply: true,
			scope: [TLD],
			actorUserId: ACL_ADMIN_USER_ID,
		});
		expect(report.applied).toBe(1);
		expect(await tmAuthors(SECTION, 2)).toEqual([ACTOR]);
	}, 60_000);

	test('O. ontology: the rebuild’s minted registry row is authored by the actor', async () => {
		expect(await registryRowId()).toBeNull(); // FLOOR: no registry row yet
		// The drift: a projected node row lost (the rebuild re-derives it, minting the
		// registry row its main node needs on the way).
		await sql.unsafe('DELETE FROM dd_ontology WHERE tipo = $1', [`${TLD}1`]);
		await clearOntologyDerivedCaches();
		const report = await ONTOLOGY_RECONCILE.run({
			apply: true,
			scope: [TLD],
			actorUserId: ACL_ADMIN_USER_ID,
		});
		expect(report.drift).toBeGreaterThan(0);
		const row = await registryRowId();
		expect(row).not.toBeNull();
		// createSectionRecord's created-by stamp (dd200) names the actor.
		const creator = (await sql.unsafe(
			`SELECT relation->'dd200'->0->>'section_id' AS user_id FROM matrix_ontology_main
			  WHERE section_tipo = 'ontology35' AND section_id = $1`,
			[row],
		)) as { user_id: string | null }[];
		expect(creator[0]?.user_id).toBe(ACTOR);
		const authors = await tmAuthors('ontology35', row as number);
		expect(authors.filter((author) => author !== ACTOR)).toEqual([]);
	}, 60_000);
});

/**
 * GATE — ENSURE NAMES A ROOT IT DOES NOT OWN ONLY UNDER THE ACTOR'S WRITE GRANT
 * (RCX-111; ontology/hierarchy_state.ts nameEnsuredRoot,
 * WC-2026-11-30-hierarchy-root-name-write-grant).
 *
 * hierarchy53 / hierarchy58 are editor data: they may name ANY section. When
 * ensure LINKS that section's only parentless record as the root, it then fills
 * its empty term with the hierarchy's name — a raw write, no grant asked, no
 * Time Machine row. Now a section that is not the hierarchy's own provisioned
 * one is named only when the acting principal may write that term on that
 * record, through the save door.
 *
 *   N. a non-admin with no grant on the declared section: the root is linked,
 *      its term stays EMPTY, the outcome says why.
 *   R. CONTROL — root: the term gets the name, and the save door left its TM row.
 *
 * Situation: a scratch registry row (hierarchy1/900020, TLD `zzhn`), its
 * provisioned zzhn0/1/2, and the scratch `zzhrn` section (records in
 * matrix_test) the row declares as its model target; the ACL identity fixture
 * for the non-admin. All swept after.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { ensureHierarchy } from '../../src/core/ontology/hierarchy_state.ts';
import { deleteOntologyByTld } from '../../src/core/ontology/ontology_delete.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import {
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';

const TLD = 'zzhn';
const REGISTRY = 'hierarchy1';
const REGISTRY_TABLE = 'matrix_hierarchy_main';
const SCRATCH_ID = 900020;
const TARGET = 'zzhrn1';
const TERM = 'zzhrn2';
const ROOT_ID = 1;

/** A section the registry row may declare: a term component + a parent, via section_map. */
const S = situation({
	tld: 'zzhrn',
	name: 'hierarchy root name grant',
	nodes: [
		{ tipo: TARGET, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: TERM, parent: TARGET, model: 'component_input_text', is_translatable: true },
		{ tipo: 'zzhrn3', parent: TARGET, model: 'component_relation_parent' },
		{
			tipo: 'zzhrn4',
			parent: TARGET,
			model: 'section_map',
			properties: { thesaurus: { term: TERM, parent: 'zzhrn3' } },
		},
	],
	records: [{ section_tipo: TARGET, section_id: ROOT_ID }],
});

async function sweepRegistry(): Promise<void> {
	await deleteOntologyByTld(TLD, (st, sid) => deleteSectionRecord(st, sid, -1));
	await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [TLD]);
	await sql.unsafe(`DELETE FROM "${REGISTRY_TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
		REGISTRY,
		SCRATCH_ID,
	]);
	await sql.unsafe('DELETE FROM matrix_hierarchy WHERE section_tipo IN ($1, $2)', [
		`${TLD}1`,
		`${TLD}2`,
	]);
	await sql.unsafe(
		`DELETE FROM matrix_time_machine WHERE section_tipo IN ($1, $2, $3, $4)
		   OR (section_tipo = $5 AND section_id = $6)`,
		[`${TLD}0`, `${TLD}1`, `${TLD}2`, TARGET, REGISTRY, SCRATCH_ID],
	);
	await clearOntologyDerivedCaches();
}

/** Provision the hierarchy as root, then point its MODEL root at the scratch section. */
async function declareForeignModelTarget(): Promise<void> {
	await sql.unsafe(
		`INSERT INTO "${REGISTRY_TABLE}" (section_id, section_tipo, string, relation)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			SCRATCH_ID,
			REGISTRY,
			JSON.stringify({
				hierarchy5: [{ id: 1, lang: 'lg-eng', value: 'ZZHN Scratch' }],
				hierarchy6: [{ id: 1, lang: 'lg-nolan', value: 'ZZHN' }],
			}),
			JSON.stringify({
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
	expect((await ensureHierarchy(SCRATCH_ID, -1)).ok).toBe(true); // provisioned zzhn0/1/2
	await sql.unsafe(
		`UPDATE "${REGISTRY_TABLE}"
		    SET string = string || $3::text::jsonb, relation = relation - 'hierarchy59'
		  WHERE section_tipo = $1 AND section_id = $2`,
		[
			REGISTRY,
			SCRATCH_ID,
			JSON.stringify({ hierarchy58: [{ id: 1, lang: 'lg-nolan', value: TARGET }] }),
		],
	);
	await clearOntologyDerivedCaches();
}

async function termOfRoot(): Promise<unknown[]> {
	const rows = (await sql.unsafe(
		`SELECT string->$3 AS v FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
		[TARGET, ROOT_ID, TERM],
	)) as { v: unknown[] | null }[];
	return rows[0]?.v ?? [];
}

async function termTmRows(): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_time_machine
		  WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3`,
		[TARGET, ROOT_ID, TERM],
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

describe('ensure names a foreign root only under the actor’s write grant (RCX-111)', () => {
	beforeAll(async () => {
		await installAclIdentityFixture();
	});
	beforeEach(async () => {
		await sweepRegistry();
		await dropSituation(S);
		await ensureSituation(S);
		await declareForeignModelTarget();
		expect(await termOfRoot()).toEqual([]); // FLOOR: an unnamed root
	});
	afterAll(async () => {
		await sweepRegistry();
		expect(await dropSituation(S)).toBe(0);
		await removeAclIdentityFixture();
	});

	test('N. a non-admin without a grant on the declared section: linked, NOT named', async () => {
		const outcome = await ensureHierarchy(SCRATCH_ID, ACL_NON_ADMIN_USER_ID);
		expect(outcome.applied.join(' ')).toContain(`linked the existing root ${TARGET}/${ROOT_ID}`);
		expect(outcome.applied.join(' ')).toContain('root left unnamed');
		expect(await termOfRoot()).toEqual([]);
		expect(await termTmRows()).toBe(0);
	}, 60_000);

	test('R. CONTROL — root: named through the save door (a TM row)', async () => {
		const outcome = await ensureHierarchy(SCRATCH_ID, -1);
		expect(outcome.applied.join(' ')).toContain(`named the root ${TARGET}/${ROOT_ID}`);
		expect(await termOfRoot()).toEqual([
			expect.objectContaining({ lang: 'lg-eng', value: 'ZZHN Scratch' }),
		]);
		expect(await termTmRows()).toBeGreaterThan(0);
	}, 60_000);
});

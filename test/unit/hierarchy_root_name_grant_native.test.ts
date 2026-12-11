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
 *   N. a non-admin with no grant on the declared section: NOTHING is probed or
 *      written there (RCY-222 — the section is not theirs to read): the root key
 *      stays as it is, the outcome says why, the term stays EMPTY.
 *   L1. READ-only (level 1) on the section and its term (RCY-413): the root is
 *      linked (they can see it), its term stays EMPTY, no TM row — the write
 *      grant, not a read grant, names it.
 *   L2. the positive non-admin control: WRITE (level 2) → named through the save
 *      door, the TM row carries THAT user.
 *   R. CONTROL — root: the term gets the name, and the save door left its TM row.
 *   I. inspect AS the non-admin without a grant answers 'not inspected' — no
 *      emptiness, no id, no DANGLING per-id line about the section (RCY-222).
 *   C. the maintenance reconcile apply (reconcile_status.run_reconcile), pressed
 *      by the non-admin: ensure runs AS THEM — no grant → untouched; level 2 →
 *      named, and the TM row names them, never the superuser (RCY-070).
 *
 * Situation: a scratch registry row (hierarchy1/900020, TLD `zzhn`), its
 * provisioned zzhn0/1/2, and the scratch `zzhrn` section (records in
 * matrix_test) the row declares as its model target; the ACL identity fixture
 * for the non-admin. All swept after.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { widget as reconcileStatusWidget } from '../../src/core/area_maintenance/widgets/reconcile_status.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { ensureHierarchy, inspectHierarchy } from '../../src/core/ontology/hierarchy_state.ts';
import { deleteOntologyByTld } from '../../src/core/ontology/ontology_delete.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import {
	ACL_NON_ADMIN_PROFILE_ID,
	ACL_NON_ADMIN_USER_ID,
	clearAclIdentityCaches,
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
	return (await termTmAuthors()).length;
}

/** The user_id of every TM row of the root's term (the save door's actor). */
async function termTmAuthors(): Promise<string[]> {
	const rows = (await sql.unsafe(
		`SELECT user_id FROM matrix_time_machine
		  WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 ORDER BY id`,
		[TARGET, ROOT_ID, TERM],
	)) as { user_id: string }[];
	return rows.map((row) => String(row.user_id));
}

/** The model root key of the registry row (hierarchy59). */
async function modelRootKey(): Promise<unknown[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->'hierarchy59' AS v FROM "${REGISTRY_TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[REGISTRY, SCRATCH_ID],
	)) as { v: unknown[] | null }[];
	return rows[0]?.v ?? [];
}

/** Grant the non-admin's profile `level` on the scratch section + its term (null = none). */
async function grantTarget(level: 1 | 2 | null): Promise<void> {
	const own = (entry: { tipo?: string }) => entry.tipo === TARGET || entry.tipo === TERM;
	const rows = (await sql.unsafe(
		`SELECT misc->'dd774' AS v FROM matrix_profiles WHERE section_tipo = 'dd234' AND section_id = $1`,
		[ACL_NON_ADMIN_PROFILE_ID],
	)) as { v: { tipo?: string }[] | null }[];
	const kept = (rows[0]?.v ?? []).filter((entry) => !own(entry));
	const added =
		level === null
			? []
			: [
					{ id: 880, tipo: TARGET, section_tipo: TARGET, value: level },
					{ id: 881, tipo: TERM, section_tipo: TARGET, value: level },
				];
	await sql.unsafe(
		`UPDATE matrix_profiles SET misc = jsonb_set(misc, '{dd774}', $2::text::jsonb)
		  WHERE section_tipo = 'dd234' AND section_id = $1`,
		[ACL_NON_ADMIN_PROFILE_ID, JSON.stringify([...kept, ...added])],
	);
	clearAclIdentityCaches();
}

describe('ensure names a foreign root only under the actor’s write grant (RCX-111)', () => {
	beforeAll(async () => {
		await installAclIdentityFixture();
	});
	beforeEach(async () => {
		await grantTarget(null);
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

	test('N. a non-admin without a grant on the declared section: untouched, NOT probed, NOT named', async () => {
		const outcome = await ensureHierarchy(SCRATCH_ID, ACL_NON_ADMIN_USER_ID);
		expect(outcome.errors.join(' ')).toContain(`${TARGET} is not this hierarchy’s own section`);
		expect(outcome.applied.join(' ')).not.toContain(`${TARGET}/${ROOT_ID}`);
		expect(await modelRootKey()).toEqual([]);
		expect(await termOfRoot()).toEqual([]);
		expect(await termTmRows()).toBe(0);
	}, 60_000);

	test('L1. READ-only (level 1): linked (they can see it), NOT named, no TM row', async () => {
		await grantTarget(1);
		const outcome = await ensureHierarchy(SCRATCH_ID, ACL_NON_ADMIN_USER_ID);
		expect(outcome.applied.join(' ')).toContain(`linked the existing root ${TARGET}/${ROOT_ID}`);
		expect(outcome.applied.join(' ')).toContain('root left unnamed');
		expect(await termOfRoot()).toEqual([]);
		expect(await termTmRows()).toBe(0);
	}, 60_000);

	test('L2. WRITE (level 2): named through the save door, the TM row is THIS user', async () => {
		await grantTarget(2);
		const outcome = await ensureHierarchy(SCRATCH_ID, ACL_NON_ADMIN_USER_ID);
		expect(outcome.applied.join(' ')).toContain(`named the root ${TARGET}/${ROOT_ID}`);
		expect(await termOfRoot()).toEqual([
			expect.objectContaining({ lang: 'lg-eng', value: 'ZZHN Scratch' }),
		]);
		const authors = await termTmAuthors();
		expect(authors.length).toBeGreaterThan(0);
		expect(new Set(authors)).toEqual(new Set([String(ACL_NON_ADMIN_USER_ID)]));
	}, 60_000);

	test('R. CONTROL — root: named through the save door (a TM row)', async () => {
		const outcome = await ensureHierarchy(SCRATCH_ID, -1);
		expect(outcome.applied.join(' ')).toContain(`named the root ${TARGET}/${ROOT_ID}`);
		expect(await termOfRoot()).toEqual([
			expect.objectContaining({ lang: 'lg-eng', value: 'ZZHN Scratch' }),
		]);
		expect(await termTmRows()).toBeGreaterThan(0);
	}, 60_000);

	test('I. inspect AS a non-admin without a grant: nothing about the section is disclosed', async () => {
		const viewer = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
		const asViewer = (await inspectHierarchy(SCRATCH_ID, viewer)).checks.find(
			(check) => check.id === 'root_model',
		);
		expect(asViewer?.detail).toContain('not inspected');
		expect(asViewer?.detail).not.toContain(`${TARGET}/${ROOT_ID}`);
		expect(asViewer?.detail).not.toContain('creates the root');
		// CONTROL — the system's view of the same row still names the candidate.
		const asSystem = (await inspectHierarchy(SCRATCH_ID)).checks.find(
			(check) => check.id === 'root_model',
		);
		expect(asSystem?.detail).toContain(`ensure links ${TARGET}/${ROOT_ID}`);
	}, 60_000);

	test('C. the maintenance reconcile apply runs AS the person who pressed it', async () => {
		const operator = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
		const press = () =>
			reconcileStatusWidget.apiActions?.run_reconcile?.(
				{ name: 'hierarchy', apply: true, scope: [String(SCRATCH_ID)] },
				operator,
			);
		await press(); // no grant: untouched — never named as the superuser
		expect(await termOfRoot()).toEqual([]);
		expect(await termTmRows()).toBe(0);
		await grantTarget(2);
		await clearOntologyDerivedCaches();
		await press(); // write grant: named, authored by the operator
		expect(await termOfRoot()).toEqual([
			expect.objectContaining({ lang: 'lg-eng', value: 'ZZHN Scratch' }),
		]);
		expect(new Set(await termTmAuthors())).toEqual(new Set([String(ACL_NON_ADMIN_USER_ID)]));
	}, 60_000);
});

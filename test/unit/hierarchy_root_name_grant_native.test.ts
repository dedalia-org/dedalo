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
 *   D. the same, through the REAL door (review DE1/DE5): tool_hierarchy
 *      inspect_hierarchy via dispatchRqo → dd_tools_api tool_request, the
 *      non-admin holding the tool and the registry row but not the section.
 *   T. a TERMS target (hierarchy53) declaring the section: root_term discloses
 *      nothing either (review DE1).
 *   U. a stored root locator the asker cannot see (a record outside their
 *      projects) is LEFT AS IT IS — never dropped as dangling (review DE6).
 *   H. the root link rule is decided over the WHOLE section, never the asker's
 *      partial view (review DE4): a hidden root beside a visible orphan links
 *      nothing (no repoint of the shared registry); a hidden root alone mints
 *      nothing (no duplicate root); both answer ONE neutral sentence.
 *   E. the ONE disclosure the rule keeps (review R2-2): to a scoped asker an
 *      empty section reads "ensure creates the root", a section whose only
 *      records they cannot see reads the withheld sentence — that existence bit,
 *      no id, no count.
 *   C. the maintenance reconcile apply (reconcile_status.run_reconcile), pressed
 *      by the non-admin: ensure runs AS THEM — no grant → untouched; level 2 →
 *      named, and the TM row names them, never the superuser (RCY-070).
 *   P. ALL LANGUAGES OR NONE (RCY-391 review): a name whose SECOND language the
 *      save door refuses leaves the term EMPTY — the first language's save and
 *      its TM row roll back with it — and the outcome names the refusal.
 *      Mutant (the per-language loop un-wrapped, refusal returned) → P red.
 *
 * Situation: a scratch registry row (hierarchy1/900020, TLD `zzhn`), its
 * provisioned zzhn0/1/2, and the scratch `zzhrn` section (records in
 * matrix_test, under a component_filter — record 1 in the non-admin's project)
 * the row declares as its model target; the ACL identity fixture for the
 * non-admin. All swept after.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { ApiRequestContext } from '../../src/core/api/dispatch.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { widget as reconcileStatusWidget } from '../../src/core/area_maintenance/widgets/reconcile_status.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { ensureHierarchy, inspectHierarchy } from '../../src/core/ontology/hierarchy_state.ts';
import { deleteOntologyByTld } from '../../src/core/ontology/ontology_delete.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import * as saveComponentModule from '../../src/core/section/record/save_component.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession, type Session } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { getActiveToolMetaBySectionId } from '../../src/core/tools/registry.ts';
import {
	ACL_NON_ADMIN_PROFILE_ID,
	ACL_NON_ADMIN_USER_ID,
	ACL_PROJECT_ID,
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
/** The section's projects filter: a record outside the non-admin's project is out of their view. */
const FILTER = 'zzhrn5';
/** A project the non-admin is NOT in (any id but ACL_PROJECT_ID: never read, only compared). */
const OTHER_PROJECT = 1;

const projectOf = (projectId: number) => [
	{
		id: 1,
		type: 'dd675',
		section_id: String(projectId),
		section_tipo: 'dd153',
		from_component_tipo: FILTER,
	},
];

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
		{ tipo: FILTER, parent: TARGET, model: 'component_filter' },
	],
	records: [
		{
			section_tipo: TARGET,
			section_id: ROOT_ID,
			columns: { relation: { [FILTER]: projectOf(ACL_PROJECT_ID) } },
		},
	],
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

/** Move a record of the section into `projectId` (out of the non-admin's view unless theirs). */
async function moveToProject(sectionId: number, projectId: number): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_test SET relation = COALESCE(relation, '{}'::jsonb) || jsonb_build_object($3::text, $4::text::jsonb)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[TARGET, sectionId, FILTER, JSON.stringify(projectOf(projectId))],
	);
}

/** A second, parentless record of the section in the non-admin's project (an orphan term). */
async function plantVisibleOrphan(sectionId: number): Promise<void> {
	await sql.unsafe(
		`INSERT INTO matrix_test (section_tipo, section_id, data, relation)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			TARGET,
			sectionId,
			JSON.stringify({ section_tipo: TARGET, section_id: sectionId }),
			JSON.stringify({ [FILTER]: projectOf(ACL_PROJECT_ID) }),
		],
	);
}

async function targetRecordIds(): Promise<number[]> {
	const rows = (await sql.unsafe(
		'SELECT section_id FROM matrix_test WHERE section_tipo = $1 ORDER BY section_id',
		[TARGET],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/** Store `locators` as the registry row's model root key (hierarchy59). */
async function setModelRootKey(sectionIds: readonly number[]): Promise<void> {
	await sql.unsafe(
		`UPDATE "${REGISTRY_TABLE}" SET relation = COALESCE(relation, '{}'::jsonb) || jsonb_build_object('hierarchy59', $3::text::jsonb)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[
			REGISTRY,
			SCRATCH_ID,
			JSON.stringify(
				sectionIds.map((id, index) => ({
					id: index + 1,
					type: 'dd151',
					section_id: String(id),
					section_tipo: TARGET,
					from_component_tipo: 'hierarchy59',
				})),
			),
		],
	);
	await clearOntologyDerivedCaches();
}

/** Declare the section as the row's TERMS target too (hierarchy53), its root key unset. */
async function declareForeignTermsTarget(): Promise<void> {
	await sql.unsafe(
		`UPDATE "${REGISTRY_TABLE}"
		    SET string = string || $3::text::jsonb, relation = relation - 'hierarchy45'
		  WHERE section_tipo = $1 AND section_id = $2`,
		[
			REGISTRY,
			SCRATCH_ID,
			JSON.stringify({ hierarchy53: [{ id: 1, lang: 'lg-nolan', value: TARGET }] }),
		],
	);
	await clearOntologyDerivedCaches();
}

/** The detail of one check of inspect as `viewer` (null = the system). */
async function checkDetail(id: string, viewer: Principal | null): Promise<string> {
	const state = await inspectHierarchy(SCRATCH_ID, viewer);
	return String(state.checks.find((check) => check.id === id)?.detail ?? '');
}

/**
 * Open the tool door to the non-admin WITHOUT the declared section: the profile
 * authorizes tool_hierarchy (dd1067) and reads the registry (dd774 hierarchy1 at
 * level 1), and the registry row sits in their project (hierarchy54).
 */
async function openInspectDoor(): Promise<void> {
	const tools = await getActiveToolMetaBySectionId();
	const toolId = [...tools.entries()].find(([, meta]) => meta.name === 'tool_hierarchy')?.[0];
	if (toolId === undefined) throw new Error('setup: tool_hierarchy is not in the active registry');
	await sql.unsafe(
		`UPDATE matrix_profiles
		    SET relation = jsonb_set(COALESCE(relation, '{}'::jsonb), '{dd1067}',
		          COALESCE(relation->'dd1067', '[]'::jsonb) || $2::text::jsonb),
		        misc = jsonb_set(misc, '{dd774}', COALESCE(misc->'dd774', '[]'::jsonb) || $3::text::jsonb)
		  WHERE section_tipo = 'dd234' AND section_id = $1`,
		[
			ACL_NON_ADMIN_PROFILE_ID,
			JSON.stringify([
				{
					id: 882,
					type: 'dd151',
					section_id: toolId,
					section_tipo: 'dd1324',
					from_component_tipo: 'dd1067',
				},
			]),
			JSON.stringify([{ id: 883, tipo: REGISTRY, section_tipo: REGISTRY, value: 1 }]),
		],
	);
	await sql.unsafe(
		`UPDATE "${REGISTRY_TABLE}" SET relation = COALESCE(relation, '{}'::jsonb) || jsonb_build_object('hierarchy54', $3::text::jsonb)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[
			REGISTRY,
			SCRATCH_ID,
			JSON.stringify([
				{
					id: 1,
					type: 'dd675',
					section_id: String(ACL_PROJECT_ID),
					section_tipo: 'dd153',
					from_component_tipo: 'hierarchy54',
				},
			]),
		],
	);
	clearAclIdentityCaches();
}

/** Remove what openInspectDoor added to the profile (the registry row is swept per test). */
async function closeInspectDoor(): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_profiles
		    SET relation = jsonb_set(COALESCE(relation, '{}'::jsonb), '{dd1067}', COALESCE(
		          (SELECT jsonb_agg(e) FROM jsonb_array_elements(relation->'dd1067') e WHERE (e->>'id')::int <> 882),
		          '[]'::jsonb)),
		        misc = jsonb_set(misc, '{dd774}', COALESCE(
		          (SELECT jsonb_agg(e) FROM jsonb_array_elements(misc->'dd774') e WHERE (e->>'id')::int <> 883),
		          '[]'::jsonb))
		  WHERE section_tipo = 'dd234' AND section_id = $1`,
		[ACL_NON_ADMIN_PROFILE_ID],
	);
	clearAclIdentityCaches();
}

const sessions = new Map<number, Session>();

function contextFor(principal: Principal): ApiRequestContext {
	let session = sessions.get(principal.userId);
	if (session === undefined) {
		const token = createSession(
			principal.userId,
			`zzhrn_${principal.userId}`,
			principal.isGlobalAdmin,
		);
		session = getSession(token) as Session;
		sessions.set(principal.userId, session);
	}
	return {
		requestId: crypto.randomUUID(),
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session.csrfToken,
		principal,
	} as ApiRequestContext;
}

describe('ensure names a foreign root only under the actor’s write grant (RCX-111)', () => {
	beforeAll(async () => {
		await installAclIdentityFixture();
	});
	beforeEach(async () => {
		await closeInspectDoor();
		await grantTarget(null);
		await sweepRegistry();
		await dropSituation(S);
		await ensureSituation(S);
		await declareForeignModelTarget();
		expect(await termOfRoot()).toEqual([]); // FLOOR: an unnamed root
	});
	afterAll(async () => {
		await closeInspectDoor();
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

	test('P. a name refused in its second language writes NO language (all or none)', async () => {
		await sql.unsafe(
			`UPDATE "${REGISTRY_TABLE}" SET string = string || $3::text::jsonb
			  WHERE section_tipo = $1 AND section_id = $2`,
			[
				REGISTRY,
				SCRATCH_ID,
				JSON.stringify({
					hierarchy5: [
						{ id: 1, lang: 'lg-eng', value: 'ZZHN Scratch' },
						{ id: 2, lang: 'lg-spa', value: 'ZZHN Prueba' },
					],
				}),
			],
		);
		await clearOntologyDerivedCaches();
		// The save door refuses (ok:false) the SECOND language only; the first is
		// the real save (its row + TM row must roll back with the refusal).
		const real = saveComponentModule.saveComponentData;
		const save = spyOn(saveComponentModule, 'saveComponentData').mockImplementation((request) =>
			request.lang === 'lg-spa'
				? Promise.resolve({ ok: false, message: 'zz refused', data: [] } as never)
				: real(request),
		);
		let outcome: Awaited<ReturnType<typeof ensureHierarchy>>;
		let saves: string[];
		try {
			outcome = await ensureHierarchy(SCRATCH_ID, -1);
		} finally {
			saves = save.mock.calls.map(([request]) => String(request.lang));
			save.mockRestore();
		}
		expect(saves).toEqual(['lg-eng', 'lg-spa']); // non-vacuity: lg-eng saved, lg-spa refused
		expect(JSON.stringify(outcome)).toContain('refused by the save door (zz refused)');
		expect(await termOfRoot()).toEqual([]);
		expect(await termTmRows()).toBe(0);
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

	test('D. inspect_hierarchy through the REAL tool door, as the non-admin without the section: nothing disclosed', async () => {
		await openInspectDoor();
		const viewer = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
		const answer = (await dispatchRqo(
			{
				action: 'tool_request',
				dd_api: 'dd_tools_api',
				source: { model: 'tool_hierarchy', action: 'inspect_hierarchy' },
				options: { section_tipo: REGISTRY, section_id: SCRATCH_ID },
			} as unknown as Rqo,
			contextFor(viewer),
		)) as {
			body?: { ok?: boolean; data?: { state?: { checks?: { id: string; detail: string }[] } } };
		};
		// FLOOR: the door let them in — the answer is the inspect, not a refusal.
		expect(answer.body?.ok).toBe(true);
		const rootModel = answer.body?.data?.state?.checks?.find((check) => check.id === 'root_model');
		expect(rootModel?.detail).toContain('not inspected');
		expect(JSON.stringify(answer.body)).not.toContain(`${TARGET}/${ROOT_ID}`);
	}, 60_000);

	test('T. a TERMS target (hierarchy53) declaring the section: root_term discloses nothing either', async () => {
		await declareForeignTermsTarget();
		const viewer = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
		const asViewer = await checkDetail('root_term', viewer);
		expect(asViewer).toContain('not inspected');
		expect(asViewer).not.toContain(`${TARGET}/`);
		// CONTROL — the system names the candidate on the same check.
		expect(await checkDetail('root_term', null)).toContain(`ensure links ${TARGET}/${ROOT_ID}`);
	}, 60_000);

	test('U. a stored root the asker cannot see is LEFT AS IT IS — never dropped as dangling', async () => {
		await grantTarget(1);
		await setModelRootKey([ROOT_ID]);
		await moveToProject(ROOT_ID, OTHER_PROJECT); // exists, outside their projects
		const before = await modelRootKey();
		const outcome = await ensureHierarchy(SCRATCH_ID, ACL_NON_ADMIN_USER_ID);
		expect(outcome.applied.join(' ')).not.toContain('dropped');
		expect(await modelRootKey()).toEqual(before);
		expect(await termOfRoot()).toEqual([]);
		expect(await termTmRows()).toBe(0);
		const viewer = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
		const asViewer = await checkDetail('root_model', viewer);
		expect(asViewer).toContain('left as it is');
		expect(asViewer).not.toContain('DANGLING');
	}, 60_000);

	test('H. the root link rule is decided over the WHOLE section — one neutral answer, nothing written', async () => {
		await grantTarget(2); // read + create: the old partial-view rule would act
		const viewer = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
		await moveToProject(ROOT_ID, OTHER_PROJECT); // the real root, hidden from them

		// (b) a hidden root alone: their view is EMPTY — never a second root minted.
		const alone = await ensureHierarchy(SCRATCH_ID, ACL_NON_ADMIN_USER_ID);
		expect(await targetRecordIds()).toEqual([ROOT_ID]);
		expect(await modelRootKey()).toEqual([]);
		const aloneSaid = alone.errors.join(' ');
		expect(aloneSaid).toContain('an administrator must link it');
		const aloneInspect = await checkDetail('root_model', viewer);

		// (a) + a visible orphan: their view holds ONE parentless record — never linked
		// as the root of the shared registry row.
		await plantVisibleOrphan(2);
		const orphan = await ensureHierarchy(SCRATCH_ID, ACL_NON_ADMIN_USER_ID);
		expect(await modelRootKey()).toEqual([]);
		expect(await targetRecordIds()).toEqual([ROOT_ID, 2]);
		// ONE answer for both (and for an ambiguous section): no oracle on what they cannot see.
		expect(orphan.errors.join(' ')).toBe(aloneSaid);
		expect(await checkDetail('root_model', viewer)).toBe(aloneInspect);
		expect(aloneInspect).not.toContain(`${TARGET}/`);

		// CONTROL — the system's view of the same section: ambiguous, also nothing written.
		expect(await checkDetail('root_model', null)).toContain('ambiguous');
	}, 60_000);

	test('E. the ONE accepted disclosure: to a scoped asker, "empty" means no record at all — a hidden one reads withheld', async () => {
		await grantTarget(1);
		const viewer = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
		// A section holding no record at all: the mint is offered (their create rule decides it).
		await sql.unsafe('DELETE FROM matrix_test WHERE section_tipo = $1', [TARGET]);
		expect(await checkDetail('root_model', viewer)).toContain('ensure creates the root');
		// One record they cannot see: the SAME view of theirs (nothing visible) now reads
		// withheld — the existence of out-of-scope records is what tells the two apart, and
		// nothing else (no id, no count).
		await plantVisibleOrphan(ROOT_ID);
		await moveToProject(ROOT_ID, OTHER_PROJECT);
		const hidden = await checkDetail('root_model', viewer);
		expect(hidden).toContain('an administrator must link it');
		expect(hidden).not.toContain(`${TARGET}/`);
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

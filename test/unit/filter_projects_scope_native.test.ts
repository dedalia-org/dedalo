/**
 * AUTHZ-06 behaviourally — the two per-user narrowings the 2026-07-23 audit
 * named under one id, driven with a REAL non-admin and a REAL global admin:
 *
 *   (1) `getUserAuthorizedProjects` (src/core/relations/filter_projects.ts) —
 *       the component_filter PROJECTS datalist. Before the fix every
 *       authenticated non-admin got the full dd153 catalog: the datalist leaked
 *       every tenant's project names, order and parentage. The rule is
 *       `principal.isGlobalAdmin ? all : getUserProjects(principal.userId)`,
 *       intersected into the SELECT; unanchored ⇒ [] (ISO-01 polarity).
 *   (2) the component `get_data` facade (src/core/section/read_facade.ts) —
 *       it SELF-GATES on `ddoIsAuthorized(principal, section_tipo, tipo)` and
 *       answers the PHP empty shell for a component the caller holds level 0
 *       on, independent of the `read` handler's Gate A (the synthetic
 *       search_<n> path skips the record gate above it).
 *
 * WHY THIS FILE EXISTS (S-2 clause 4 / P0-15 — the SEC-01 lesson). Both
 * decisions were asserted in the tree ONLY as source substrings
 * (`security_audit_2026_07_23_tripwire`: `toContain('getUserProjects(principal.userId)')`,
 * `toMatch(/principal\.isGlobalAdmin\s*\?\s*null/)`,
 * `toMatch(/ddoIsAuthorized\(principal, source\.section_tipo, source\.tipo\)/)`),
 * and the only behavioural drives of (1) anchored a global admin. Measured: a
 * `|| true` on the allowed-ids filter — every non-admin sees every project,
 * spelling preserved — stayed green across the whole suite. This file is the
 * twin those pins are credited with in `authz_substring_gate_tripwire`.
 *
 * THE SITUATION IS BUILT, NOT BORROWED. The principals are the synthetic ACL
 * fixture's reader (dd170 → exactly ONE project, 930021; read = 1 on `test3`,
 * `test3.test92` = 1, `test3.test91` = 0) and its admin. A SECOND project
 * (`ensureSuiteProjectsFixture`, 930031) guarantees the catalog is wider than
 * the reader's set, so "narrowed" is a strict subset and never empty-vs-empty.
 * The `get_data` target is this file's OWN `test3` record (931601), carrying
 * the fixture project on `test101` so the reader passes the RECORD gate — the
 * granted component then answers data and the denied one the shell, and the
 * only difference between the two reads is the component's level.
 *
 * (3) P2-4 — the dd478 RECORD allow-list binds the picker too. The datalist
 *     enumerated dd153 itself and never asked the caller's dd478 list, so a
 *     project the list excludes (every scoped door refuses the record) was still
 *     offered by label, id and tree position; the cache key did not carry the
 *     list either. The legs set a dd478 entry for dd153 on the fixture user
 *     (restored after) and read through a dispatched-shape request context, so
 *     the scope ledger's emitter check (scope_ledger.ts, armed in a test
 *     process) judges every emitted project — against the picker's own
 *     admission, so a scope that lost its narrowing is refused. The write door
 *     (added_relation_locators.ts project_not_member) reads the same scope: a
 *     project the list excludes cannot be added either.
 *
 * NOT HERMETIC: resolves the fixture principals through matrix_users /
 * matrix_profiles, reads matrix_projects, mints/sweeps one matrix_test row and
 * sets/restores the fixture users' dd478 datum.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getParentTipo } from '../../src/core/relations/children.ts';
import {
	clearFilterProjectsCache,
	emitAuthorizedProjects,
	getFilterDatalist,
	getFilterListValue,
	getUserAuthorizedProjects,
} from '../../src/core/relations/filter_projects.ts';
import { routeSectionRead } from '../../src/core/section/read_facade.ts';
import { fireSaveEvent } from '../../src/core/section_record/save_event.ts';
import { refuseAddedRelationLocator } from '../../src/core/security/added_relation_locators.ts';
import {
	clearUserFilterRecordsCache,
	FILTER_RECORDS_COMPONENT,
} from '../../src/core/security/filter_records.ts';
import {
	ddoIsAuthorized,
	getUserProjects,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	admitForEmitter,
	admitRecords,
	assertEmissionScoped,
	isRestrictedAdmin,
	newRecordScopeLedger,
	type RecordScopeLedger,
} from '../../src/core/security/scope_ledger.ts';
import {
	ensureSuiteProjectsFixture,
	removeSuiteProjectsFixture,
	SUITE_SECOND_PROJECT_ID,
} from '../../src/core/test_data/projects_fixture.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	ACL_ADMIN_USER_ID,
	ACL_DENIED_COMPONENT,
	ACL_GRANTED_COMPONENT,
	ACL_GRANTED_SECTION,
	ACL_NON_ADMIN_USER_ID,
	ACL_PROJECT_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const SECTION = ACL_GRANTED_SECTION;
const SECTION_TABLE = 'matrix_test';
/** test3's `component_filter` — the per-record projects gate the reader passes. */
const FILTER_COMPONENT = 'test101';
const PROJECTS_SECTION = 'dd153';
/** dd64 — the yes/no list both test91 and test92 point into on a real record. */
const YES_NO_SECTION = 'dd64';
/**
 * This file's OWN scratch record. Isolation is the SUITE DATABASE and its
 * marker (asserted before the write), never an id band — a heritage section
 * may legitimately hold any id, so no range is "clear of genuine records".
 */
const SCRATCH_RECORD_ID = 931601;

const locator = (componentTipo: string, sectionTipo: string, sectionId: number) => ({
	id: 1,
	type: 'dd151',
	section_id: sectionId,
	section_tipo: sectionTipo,
	from_component_tipo: componentTipo,
});

async function installScratchRecord(): Promise<void> {
	await assertTestDatabase('filter_projects_scope_native');
	await removeScratchRecord({ strict: false });
	const relation = {
		[FILTER_COMPONENT]: [locator(FILTER_COMPONENT, PROJECTS_SECTION, ACL_PROJECT_ID)],
		[ACL_GRANTED_COMPONENT]: [locator(ACL_GRANTED_COMPONENT, YES_NO_SECTION, 1)],
		[ACL_DENIED_COMPONENT]: [locator(ACL_DENIED_COMPONENT, YES_NO_SECTION, 1)],
	};
	await sql.unsafe(
		`INSERT INTO "${SECTION_TABLE}" ("section_tipo", "section_id", "relation", "data")
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			SECTION,
			SCRATCH_RECORD_ID,
			encodeForJsonb(relation),
			encodeForJsonb({ label: 'zzfps01 filter projects scope', section_tipo: SECTION }),
		],
	);
}

async function removeScratchRecord({ strict = true }: { strict?: boolean } = {}): Promise<void> {
	const deleted = (await sql.unsafe(
		`DELETE FROM "${SECTION_TABLE}" WHERE section_tipo = $1 AND section_id = $2 RETURNING section_id`,
		[SECTION, SCRATCH_RECORD_ID],
	)) as unknown[];
	if (strict && deleted.length === 0) {
		throw new Error(
			`filter_projects_scope_native: the sweep deleted 0 rows for ${SECTION}/${SCRATCH_RECORD_ID} — the filter is wrong, so the suite database keeps scratch residue`,
		);
	}
}

/** Run `fn` anchored as `principal`, the way the authenticated dispatch path does. */
const as = <T>(principal: Principal, fn: () => Promise<T>): Promise<T> =>
	runWithRequestContext(
		{ principal, session: null, requestId: 'filter_projects_scope_native', clientIp: '127.0.0.1' },
		fn,
	);

/**
 * Run `fn` as `principal` with a fresh scope ledger — the shape the dispatch door
 * gives a handler, so the emitter check judges what `fn` emits.
 */
const asDispatched = async <T>(
	principal: Principal,
	fn: () => Promise<T>,
	ledger: RecordScopeLedger = newRecordScopeLedger(),
): Promise<T> => {
	// as api/dispatch.ts arms it: a global admin bound by their own dd478 is judged
	ledger.restrictedAdmin = await isRestrictedAdmin(principal);
	return runWithRequestContext(
		{
			principal,
			session: null,
			requestId: 'filter_projects_scope_native:p2-4',
			clientIp: '127.0.0.1',
			recordScope: ledger,
		},
		fn,
	);
};

/** test3's component_filter — a projects bag the write door judges (added_relation_locators.ts). */
const projectsBag = (actor: Principal) => ({
	componentTipo: 'test101',
	hostSectionTipo: 'test3',
	actor,
});

/** What the write door answers to ADDING project `id` to a projects bag as `actor`. */
const addProject = async (actor: Principal, id: number): Promise<string | null> =>
	(
		await refuseAddedRelationLocator(
			{
				type: 'dd675',
				section_tipo: PROJECTS_SECTION,
				section_id: id,
				from_component_tipo: 'test101',
			},
			projectsBag(actor),
		)
	)?.code ?? null;

/**
 * Run `fn` with the user's dd478 allow-list naming ONLY `projectIds` in dd153,
 * then restore the user's datum exactly (absent stays absent).
 */
async function withProjectsAllowList<T>(
	userId: number,
	projectIds: number[],
	fn: () => Promise<T>,
): Promise<T> {
	await assertTestDatabase('filter_projects_scope_native');
	const [row] = (await sql.unsafe(
		`SELECT misc->$2 AS entries FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
		[userId, FILTER_RECORDS_COMPONENT],
	)) as { entries: unknown }[];
	expect(row).toBeDefined(); // the fixture user exists
	const entries = [{ id: 1, tipo: PROJECTS_SECTION, value: projectIds }];
	await sql.unsafe(
		`UPDATE matrix_users SET misc = jsonb_set(COALESCE(misc, '{}'::jsonb), ARRAY[$2::text], $3::text::jsonb)
		 WHERE section_tipo = 'dd128' AND section_id = $1`,
		[userId, FILTER_RECORDS_COMPONENT, encodeForJsonb(entries)],
	);
	clearUserFilterRecordsCache(userId);
	try {
		return await fn();
	} finally {
		await sql.unsafe(
			row?.entries === null || row?.entries === undefined
				? `UPDATE matrix_users SET misc = misc - $2::text WHERE section_tipo = 'dd128' AND section_id = $1`
				: `UPDATE matrix_users SET misc = jsonb_set(misc, ARRAY[$2::text], $3::text::jsonb)
				   WHERE section_tipo = 'dd128' AND section_id = $1`,
			row?.entries === null || row?.entries === undefined
				? [userId, FILTER_RECORDS_COMPONENT]
				: [userId, FILTER_RECORDS_COMPONENT, encodeForJsonb(row.entries)],
		);
		clearUserFilterRecordsCache(userId);
	}
}

const projectIds = (projects: readonly { locator: { section_id: number } }[]): number[] =>
	projects.map((project) => project.locator.section_id).sort((a, b) => a - b);

/** One component `get_data` read of the scratch record, as `principal`. */
async function getDataRows(principal: Principal, componentTipo: string): Promise<unknown[]> {
	const rqo = {
		dd_api: 'dd_core_api',
		action: 'read',
		source: {
			action: 'get_data',
			tipo: componentTipo,
			section_tipo: SECTION,
			section_id: SCRATCH_RECORD_ID,
			lang: 'lg-nolan',
		},
	} as unknown as Parameters<typeof routeSectionRead>[0];
	const result = await as(principal, () => routeSectionRead(rqo, principal));
	expect(result.status).toBe(200);
	return (result.body as { data?: { data?: unknown[] } }).data?.data ?? [];
}

describe.if(DB_READY)(
	'AUTHZ-06 — per-user narrowing is decided by the principal, not spelled',
	() => {
		let reader: Principal;
		let admin: Principal;

		beforeAll(async () => {
			await installAclIdentityFixture();
			await ensureSuiteProjectsFixture();
			await installScratchRecord();
			reader = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
			admin = await resolvePrincipal(ACL_ADMIN_USER_ID);
			// The fixture project rows were minted by raw INSERT: drop any projection
			// another file in this process may have cached before they existed.
			clearFilterProjectsCache();
		});
		afterAll(async () => {
			await removeScratchRecord();
			await removeSuiteProjectsFixture();
			await removeAclIdentityFixture();
			clearFilterProjectsCache();
		});

		test('the contrast is non-degenerate: the reader holds ONE project, the catalog holds more', async () => {
			expect(reader.isGlobalAdmin).toBe(false);
			expect(admin.isGlobalAdmin).toBe(true);
			expect(await getUserProjects(reader.userId)).toEqual([ACL_PROJECT_ID]);
			// Two distinct projects exist, so "narrowed" below is a strict subset.
			expect(SUITE_SECOND_PROJECT_ID).not.toBe(ACL_PROJECT_ID);
			// The component pair: granted at read, denied at 0 — for the reader.
			expect(await ddoIsAuthorized(reader, SECTION, ACL_GRANTED_COMPONENT)).toBe(true);
			expect(await ddoIsAuthorized(reader, SECTION, ACL_DENIED_COMPONENT)).toBe(false);
		});

		test('(1) a non-admin gets EXACTLY their dd170 projects — the second project is withheld', async () => {
			const ids = projectIds(await as(reader, getUserAuthorizedProjects));
			expect(ids).toEqual([ACL_PROJECT_ID]);
			expect(ids).not.toContain(SUITE_SECOND_PROJECT_ID);
		});

		test('(1) CONTROL — a global admin keeps the full catalog, both projects included', async () => {
			const ids = projectIds(await as(admin, getUserAuthorizedProjects));
			expect(ids).toContain(ACL_PROJECT_ID);
			expect(ids).toContain(SUITE_SECOND_PROJECT_ID);
			// Strictly wider than the reader's, so the narrowing is not a blanket cut.
			expect(ids.length).toBeGreaterThan(1);
		});

		test('(1) the datalist DOOR itself — the option set that leaked — is the narrowed set', async () => {
			const options = await as(reader, getFilterDatalist);
			expect(options.map((option) => option.section_id)).toEqual([ACL_PROJECT_ID]);
			expect(options.every((option) => option.type === 'project')).toBe(true);
			const adminOptions = await as(admin, getFilterDatalist);
			expect(adminOptions.map((option) => option.section_id)).toContain(SUITE_SECOND_PROJECT_ID);
		});

		test('(1) an UNANCHORED call yields no projects at all (fail closed, never the catalog)', async () => {
			expect(await getUserAuthorizedProjects()).toEqual([]);
		});

		test('(2) get_data of a component the reader holds level 0 on answers the EMPTY shell', async () => {
			// The record itself is readable by the reader (the granted sibling proves
			// it two lines down), so the shell here is the COMPONENT gate's, not the
			// record gate's.
			expect(await getDataRows(reader, ACL_DENIED_COMPONENT)).toEqual([]);
		});

		test('(2) CONTROL — the granted sibling on the SAME record answers data to the reader', async () => {
			const rows = await getDataRows(reader, ACL_GRANTED_COMPONENT);
			expect(rows.length).toBeGreaterThan(0);
		});

		test('(2) the level is the matrix, not the role flag: the admin holds 0 on it too and gets the shell', async () => {
			expect(await ddoIsAuthorized(admin, SECTION, ACL_DENIED_COMPONENT)).toBe(false);
			expect(await getDataRows(admin, ACL_DENIED_COMPONENT)).toEqual([]);
			expect((await getDataRows(admin, ACL_GRANTED_COMPONENT)).length).toBeGreaterThan(0);
		});

		test('(3) P2-4 — a non-admin whose dd478 list excludes their project is offered NO label or id of it', async () => {
			// FLOOR: without the list the project is offered (same request shape).
			const before = await asDispatched(reader, getFilterDatalist);
			expect(before.map((option) => option.section_id)).toEqual([ACL_PROJECT_ID]);
			const label = before[0]?.label;
			await withProjectsAllowList(reader.userId, [SUITE_SECOND_PROJECT_ID], async () => {
				const options = await asDispatched(reader, getFilterDatalist);
				expect(options).toEqual([]);
				// the list value of a record carrying the project: no label either
				const labels = await asDispatched(reader, () =>
					getFilterListValue([{ section_tipo: PROJECTS_SECTION, section_id: ACL_PROJECT_ID }]),
				);
				expect(labels).toEqual([]);
				expect(JSON.stringify(options)).not.toContain(String(label));
			});
			// the list lifted: offered again — the cache never served the narrowed answer back
			expect((await asDispatched(reader, getFilterDatalist)).map((o) => o.section_id)).toEqual([
				ACL_PROJECT_ID,
			]);
		});

		test('(3) P2-4 — a global admin is bound by their OWN dd478 list (RCY-163): only the listed project', async () => {
			const full = projectIds(await asDispatched(admin, getUserAuthorizedProjects));
			expect(full).toContain(SUITE_SECOND_PROJECT_ID); // FLOOR: the catalog is wider
			await withProjectsAllowList(admin.userId, [ACL_PROJECT_ID], async () => {
				const projects = await asDispatched(admin, getUserAuthorizedProjects);
				expect(projectIds(projects)).toEqual([ACL_PROJECT_ID]);
				const options = await asDispatched(admin, getFilterDatalist);
				expect(options.map((option) => option.section_id)).toEqual([ACL_PROJECT_ID]);
			});
			// lifted: the full catalog again (a fresh key, not the narrowed entry)
			expect(projectIds(await asDispatched(admin, getUserAuthorizedProjects))).toEqual(full);
		});

		test('(3) P2-4 — the emitter check judges the picker against its OWN admission, not the scope it was built with', async () => {
			// A scope that lost its dd478 narrowing (the pre-fix `all` for an admin, the bare
			// dd170 set for a member) emits a project the picker's judge never admitted.
			await withProjectsAllowList(admin.userId, [ACL_PROJECT_ID], async () => {
				await expect(
					asDispatched(admin, () => emitAuthorizedProjects(admin, { kind: 'all' })),
				).rejects.toMatchObject({ code: 'internal.invariant' });
				// the honest door passes — and seeds NOTHING into the shared ledger
				const ledger = newRecordScopeLedger();
				expect(projectIds(await asDispatched(admin, getUserAuthorizedProjects, ledger))).toEqual([
					ACL_PROJECT_ID,
				]);
				expect(ledger.admitted.get(PROJECTS_SECTION)).toBeUndefined();
			});
			await withProjectsAllowList(reader.userId, [SUITE_SECOND_PROJECT_ID], async () => {
				await expect(
					asDispatched(reader, () =>
						emitAuthorizedProjects(reader, { kind: 'set', ids: [ACL_PROJECT_ID] }),
					),
				).rejects.toMatchObject({ code: 'internal.invariant' });
			});
			// membership is judged too: a project the reader is no member of
			await expect(
				asDispatched(reader, () =>
					emitAuthorizedProjects(reader, { kind: 'set', ids: [SUITE_SECOND_PROJECT_ID] }),
				),
			).rejects.toMatchObject({ code: 'internal.invariant' });
		});

		test('(3) P2-4 — the picker is judged by its OWN admission only: a dd153 record another door admitted never admits it', async () => {
			await withProjectsAllowList(admin.userId, [ACL_PROJECT_ID], async () => {
				await expect(
					asDispatched(admin, () => {
						// a dd153 read through scopeRecords earlier in the same request
						admitRecords(PROJECTS_SECTION, [SUITE_SECOND_PROJECT_ID]);
						return emitAuthorizedProjects(admin, { kind: 'all' });
					}),
				).rejects.toMatchObject({ code: 'internal.invariant' });
			});
		});

		test("(3) P2-4 — an own admission is the emitter's alone: it admits nothing to another emitter, nor to the shared set", async () => {
			const ledger = newRecordScopeLedger();
			await asDispatched(
				reader,
				async () => {
					admitForEmitter('filter_projects.authorized_projects', PROJECTS_SECTION, [
						SUITE_SECOND_PROJECT_ID,
					]);
					// the owner's check passes …
					assertEmissionScoped(
						'filter_projects.authorized_projects',
						PROJECTS_SECTION,
						SUITE_SECOND_PROJECT_ID,
					);
					// … another checked emitter's refuses the same record
					expect(() =>
						assertEmissionScoped(
							'related.labelOfReference',
							PROJECTS_SECTION,
							SUITE_SECOND_PROJECT_ID,
						),
					).toThrow(expect.objectContaining({ code: 'internal.invariant' }));
				},
				ledger,
			);
			expect(ledger.admitted.get(PROJECTS_SECTION)).toBeUndefined();
		});

		test('(3) P2-4 — `parent` is the nearest ALLOWED ancestor: a project the list excludes is skipped, never named', async () => {
			// THE SITUATION: two scratch projects, CHILD → MID → the ACL project.
			await assertTestDatabase('filter_projects_scope_native');
			const parentTipo = await getParentTipo(PROJECTS_SECTION);
			expect(parentTipo).not.toBeNull(); // FLOOR: dd153 has a parent component
			const PARENT = parentTipo as string;
			const MID = 931611;
			const CHILD = 931612;
			const parentBag = (id: number) =>
				encodeForJsonb({
					[PARENT]: [
						{
							type: 'dd47',
							section_tipo: PROJECTS_SECTION,
							section_id: id,
							from_component_tipo: PARENT,
						},
					],
				});
			await sql.unsafe(
				`INSERT INTO matrix_projects (section_tipo, section_id, relation)
				 VALUES ($1, $2, $3::text::jsonb), ($1, $4, $5::text::jsonb)`,
				[PROJECTS_SECTION, MID, parentBag(ACL_PROJECT_ID), CHILD, parentBag(MID)],
			);
			await fireSaveEvent(PROJECTS_SECTION);
			clearFilterProjectsCache();
			const parentOf = async (): Promise<unknown> =>
				(await asDispatched(admin, getUserAuthorizedProjects)).find(
					(project) => project.locator.section_id === CHILD,
				)?.parent;
			try {
				// FLOOR: unrestricted, CHILD's parent IS MID
				expect(await parentOf()).toEqual({ section_tipo: PROJECTS_SECTION, section_id: MID });
				await withProjectsAllowList(admin.userId, [CHILD, ACL_PROJECT_ID], async () => {
					// MID excluded: skipped to the allowed grandparent, never named
					expect(await parentOf()).toEqual({
						section_tipo: PROJECTS_SECTION,
						section_id: ACL_PROJECT_ID,
					});
				});
				await withProjectsAllowList(admin.userId, [CHILD], async () => {
					expect(await parentOf()).toBeNull(); // no allowed ancestor at all
				});
			} finally {
				for (const id of [CHILD, MID]) {
					await deleteMatrixRecord('matrix_projects', PROJECTS_SECTION, id);
				}
				await fireSaveEvent(PROJECTS_SECTION);
				clearFilterProjectsCache();
			}
		});

		test('(3) P2-4 — the WRITE door reads the same scope: a project the dd478 list excludes cannot be added (project_not_member)', async () => {
			// FLOOR: without a list the reader adds their own project, the admin any project
			expect(await addProject(reader, ACL_PROJECT_ID)).toBeNull();
			expect(await addProject(admin, SUITE_SECOND_PROJECT_ID)).toBeNull();
			await withProjectsAllowList(reader.userId, [SUITE_SECOND_PROJECT_ID], async () => {
				// their own dd170 project, excluded by the list → refused
				expect(await addProject(reader, ACL_PROJECT_ID)).toBe('project_not_member');
				// listed, but no member → still refused (membership binds too)
				expect(await addProject(reader, SUITE_SECOND_PROJECT_ID)).toBe('project_not_member');
			});
			await withProjectsAllowList(admin.userId, [ACL_PROJECT_ID], async () => {
				// a global admin bound by their own list (RCY-163)
				expect(await addProject(admin, SUITE_SECOND_PROJECT_ID)).toBe('project_not_member');
				expect(await addProject(admin, ACL_PROJECT_ID)).toBeNull();
			});
			// lifted: accepted again
			expect(await addProject(reader, ACL_PROJECT_ID)).toBeNull();
			expect(await addProject(admin, SUITE_SECOND_PROJECT_ID)).toBeNull();
		});
	},
);

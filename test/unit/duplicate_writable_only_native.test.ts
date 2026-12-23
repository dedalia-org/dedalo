/**
 * GATE — A CLONE CARRIES ONLY WHAT ITS AUTHOR MAY WRITE (RCX-154;
 * duplicate_record.ts step 1e, WC-2026-11-30-duplicate-writable-only).
 *
 * A duplicate is a write of every component it copies. The door asked only the
 * section level, so a user manager holding READ on the authority flags of dd128
 * (dd244 global admin, dd1725 profile) cloned a global administrator and got an
 * admin account with the admin's profile, then gave it a name and a password
 * through the ordinary save door.
 *
 *   U. a manager — dd128 at 2, dd131 (active) at 2, dd244 / dd1725 at 1 —
 *      duplicates a global admin: the clone keeps dd131 (the control: it is
 *      still a copy) and carries neither dd244 nor dd1725, nor their counters.
 *   T. the class, not the users section: a reader with test52 at 2 and test80 (a
 *      portal) at 1 duplicates a test3 record holding both — test80 is not
 *      copied, test52 is.
 *   P. a fixed-slot (dd560) frame naming NO main (missing, non-string, empty
 *      main_component_tipo) has nothing to be judged by: it is not copied (fail
 *      closed, W5 review 4 #7); the named main's frame beside it is kept.
 *   R. root (every grant) still copies everything.
 *   V. (RDA-041) a withheld project filter is seeded as at any birth: the clone
 *      is in its author's scope, never without a project.
 *
 * Situation: the ACL identity fixture (reserved scratch users/profile), its
 * profile's dd774 grants set here; scratch records swept after.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { duplicateSectionRecord } from '../../src/core/section/record/duplicate_record.ts';
import { getSectionDefaultsSpec } from '../../src/core/section/record/record_defaults.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { principalCanAccessRecord } from '../../src/core/security/record_scope.ts';
import {
	ACL_NON_ADMIN_PROFILE_ID,
	ACL_NON_ADMIN_USER_ID,
	ACL_PROJECT_ID,
	clearAclIdentityCaches,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { countRecordActivityRows, sweepRecordActivityRows } from '../helpers/activity_rows.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const USERS = 'dd128';
const SECTION = 'test3';
const TEXT = 'test52';
const PORTAL = 'test80';
/** A section with a component_filter that takes the birth default (test3 is excluded from it). */
const FILTERED = 'test6099';
/** component_iri — a main whose items carry FIXED dataframe slot (dd560) frames. */
const IRI = 'test140';
const FIXED_SLOT = 'dd560';
const made: { table: string; section: string; id: number }[] = [];

const yes = (component: string) => ({
	id: 1,
	type: 'dd151',
	section_id: 1,
	section_tipo: 'dd64',
	from_component_tipo: component,
});

async function grant(entries: { tipo: string; section_tipo: string; value: number }[]) {
	await sql.unsafe(
		`UPDATE matrix_profiles SET misc = jsonb_set(misc, '{dd774}', (misc->'dd774') || $1::text::jsonb)
		 WHERE section_tipo = 'dd234' AND section_id = $2`,
		[
			JSON.stringify(entries.map((entry, index) => ({ id: 700 + index, ...entry }))),
			ACL_NON_ADMIN_PROFILE_ID,
		],
	);
	clearAclIdentityCaches();
}

async function born(table: string, section: string, columns: Record<string, unknown>) {
	const id = await createSectionRecord(section, -1);
	made.push({ table, section, id });
	await sql.unsafe(
		`UPDATE ${table}
		    SET relation = COALESCE(relation, '{}'::jsonb) || $3::text::jsonb,
		        string = COALESCE(string, '{}'::jsonb) || $4::text::jsonb,
		        meta = COALESCE(meta, '{}'::jsonb) || $5::text::jsonb
		  WHERE section_tipo = $1 AND section_id = $2`,
		[
			section,
			id,
			JSON.stringify(columns.relation ?? {}),
			JSON.stringify(columns.string ?? {}),
			JSON.stringify(columns.meta ?? {}),
		],
	);
	return id;
}

async function clone(table: string, section: string, source: number, userId: number) {
	const id = await duplicateSectionRecord(section, source, userId);
	made.push({ table, section, id });
	const record = await readMatrixRecord(table, section, id);
	const keys = (column: 'relation' | 'string' | 'meta') =>
		Object.keys((record?.columns[column] as Record<string, unknown> | null) ?? {});
	return { relation: keys('relation'), string: keys('string'), meta: keys('meta') };
}

describe('a clone carries only what its author may write', () => {
	beforeAll(async () => {
		await installAclIdentityFixture();
		await grant([
			{ tipo: USERS, section_tipo: USERS, value: 2 },
			{ tipo: 'dd131', section_tipo: USERS, value: 2 },
			{ tipo: 'dd244', section_tipo: USERS, value: 1 },
			{ tipo: 'dd1725', section_tipo: USERS, value: 1 },
			{ tipo: SECTION, section_tipo: SECTION, value: 2 },
			{ tipo: TEXT, section_tipo: SECTION, value: 2 },
			{ tipo: PORTAL, section_tipo: SECTION, value: 1 },
			{ tipo: IRI, section_tipo: SECTION, value: 2 },
		]);
	});
	afterAll(async () => {
		for (const { table, section, id } of made) await cleanScratchRecord(section, id, table);
		// create / duplicate logged NEW activity rows: none may outlive the gate
		for (const section of [USERS, SECTION, FILTERED]) {
			const ids = made.filter((entry) => entry.section === section).map((entry) => entry.id);
			await sweepRecordActivityRows(section, ids);
			expect(await countRecordActivityRows(section, ids)).toBe(0);
		}
		await removeAclIdentityFixture();
	});

	const adminColumns = () => ({
		relation: {
			dd131: [yes('dd131')],
			dd244: [yes('dd244')],
			dd1725: [
				{
					id: 1,
					type: 'dd151',
					section_id: 1,
					section_tipo: 'dd234',
					from_component_tipo: 'dd1725',
				},
			],
		},
		meta: { dd131: [{ count: 1 }], dd244: [{ count: 1 }], dd1725: [{ count: 1 }] },
	});

	test('U. a manager with READ on dd244/dd1725 clones an admin: no admin flag, no profile', async () => {
		const source = await born('matrix_users', USERS, adminColumns());
		const copy = await clone('matrix_users', USERS, source, ACL_NON_ADMIN_USER_ID);
		expect(copy.relation).toContain('dd131');
		expect(copy.relation).not.toContain('dd244');
		expect(copy.relation).not.toContain('dd1725');
		expect(copy.meta).not.toContain('dd244');
		expect(copy.meta).not.toContain('dd1725');
	});

	test('T. the class: a component the author reads but cannot write is not copied', async () => {
		const target = await born('matrix_test', SECTION, {});
		const source = await born('matrix_test', SECTION, {
			string: { [TEXT]: [{ id: 1, lang: 'lg-spa', value: 'copied' }] },
			relation: {
				[PORTAL]: [
					{
						id: 1,
						type: 'dd151',
						section_id: target,
						section_tipo: SECTION,
						from_component_tipo: PORTAL,
					},
				],
			},
			meta: { [TEXT]: [{ count: 1 }], [PORTAL]: [{ count: 1 }] },
		});
		const copy = await clone('matrix_test', SECTION, source, ACL_NON_ADMIN_USER_ID);
		expect(copy.string).toContain(TEXT);
		expect(copy.relation).not.toContain(PORTAL);
		expect(copy.meta).not.toContain(PORTAL);
	});

	test('F. a non-root writer of a main keeps its FIXED-slot (dd560) frames; a withheld main’s frames go', async () => {
		// The frames' targets are test3 records (the writer holds 2 on test3): the
		// duplicate re-mints each into its own copy, swept below.
		const targetKept = await born('matrix_test', SECTION, {});
		const targetDropped = await born('matrix_test', SECTION, {});
		const frame = (main: string, target: number) => ({
			id: target,
			type: 'dd490',
			id_key: 1,
			section_tipo: SECTION,
			section_id: target,
			from_component_tipo: FIXED_SLOT,
			main_component_tipo: main,
		});
		const link = (component: string) => [
			{ id: 1, type: 'dd151', section_tipo: 'dd64', section_id: 1, from_component_tipo: component },
		];
		const source = await born('matrix_test', SECTION, {
			relation: {
				[IRI]: link(IRI),
				[PORTAL]: link(PORTAL),
				[FIXED_SLOT]: [frame(IRI, targetKept), frame(PORTAL, targetDropped)],
			},
		});
		const id = await duplicateSectionRecord(SECTION, source, ACL_NON_ADMIN_USER_ID);
		made.push({ table: 'matrix_test', section: SECTION, id });
		const record = await readMatrixRecord('matrix_test', SECTION, id);
		const relation = (record?.columns.relation ?? {}) as Record<
			string,
			{ main_component_tipo?: string; section_id?: number }[]
		>;
		const frames = relation[FIXED_SLOT] ?? [];
		for (const entry of frames) {
			made.push({ table: 'matrix_test', section: SECTION, id: Number(entry.section_id) });
		}
		expect(Object.keys(relation)).toContain(IRI);
		expect(Object.keys(relation)).not.toContain(PORTAL); // level 1: withheld
		// the written main's frame survives; the withheld main's frame went with it
		expect(frames.map((entry) => entry.main_component_tipo)).toEqual([IRI]);
	});

	test('O. an ORPHAN fixed-slot frame (its main holds no copied value) is judged by that main', async () => {
		// W5 review 3 #3: PORTAL (level 1) has no value of its own on the source —
		// only a dd560 frame naming it. Judged only against copied mains, it was kept.
		const targetKept = await born('matrix_test', SECTION, {});
		const targetOrphan = await born('matrix_test', SECTION, {});
		const frame = (main: string, target: number) => ({
			id: target,
			type: 'dd490',
			id_key: 1,
			section_tipo: SECTION,
			section_id: target,
			from_component_tipo: FIXED_SLOT,
			main_component_tipo: main,
		});
		const source = await born('matrix_test', SECTION, {
			relation: {
				[IRI]: [
					{ id: 1, type: 'dd151', section_tipo: 'dd64', section_id: 1, from_component_tipo: IRI },
				],
				[FIXED_SLOT]: [frame(IRI, targetKept), frame(PORTAL, targetOrphan)],
			},
		});
		const id = await duplicateSectionRecord(SECTION, source, ACL_NON_ADMIN_USER_ID);
		made.push({ table: 'matrix_test', section: SECTION, id });
		const record = await readMatrixRecord('matrix_test', SECTION, id);
		const relation = (record?.columns.relation ?? {}) as Record<
			string,
			{ main_component_tipo?: string; section_id?: number }[]
		>;
		const frames = relation[FIXED_SLOT] ?? [];
		for (const entry of frames) {
			made.push({ table: 'matrix_test', section: SECTION, id: Number(entry.section_id) });
		}
		expect(frames.length).toBe(1); // FLOOR: the written main's frame is kept
		expect(frames.map((entry) => entry.main_component_tipo)).toEqual([IRI]);
	});

	test('P. a fixed-slot frame naming NO main is not copied (fail closed)', async () => {
		const targets = [];
		for (let index = 0; index < 4; index++) targets.push(await born('matrix_test', SECTION, {}));
		const frame = (main: unknown, target: number) => ({
			id: target,
			type: 'dd490',
			id_key: 1,
			section_tipo: SECTION,
			section_id: target,
			from_component_tipo: FIXED_SLOT,
			...(main === undefined ? {} : { main_component_tipo: main }),
		});
		const [named, missing, numeric, empty] = targets as [number, number, number, number];
		const source = await born('matrix_test', SECTION, {
			relation: {
				[IRI]: [
					{ id: 1, type: 'dd151', section_tipo: 'dd64', section_id: 1, from_component_tipo: IRI },
				],
				[FIXED_SLOT]: [
					frame(IRI, named),
					frame(undefined, missing),
					frame(140, numeric),
					frame('', empty),
				],
			},
		});
		const id = await duplicateSectionRecord(SECTION, source, ACL_NON_ADMIN_USER_ID);
		made.push({ table: 'matrix_test', section: SECTION, id });
		const record = await readMatrixRecord('matrix_test', SECTION, id);
		const relation = (record?.columns.relation ?? {}) as Record<
			string,
			{ main_component_tipo?: unknown; section_id?: number }[]
		>;
		const frames = relation[FIXED_SLOT] ?? [];
		for (const entry of frames) {
			made.push({ table: 'matrix_test', section: SECTION, id: Number(entry.section_id) });
		}
		expect(frames.length).toBe(1); // FLOOR: the named main's frame is kept
		expect(frames.map((entry) => entry.main_component_tipo)).toEqual([IRI]);
	});

	test('L. a value that is not a list of items is left out of the clone, and the log names it (RDA-196)', async () => {
		const source = await born('matrix_test', SECTION, {
			string: {
				[TEXT]: [{ id: 1, lang: 'lg-spa', value: 'copied' }],
				test94: { 'lg-spa': 'php-era object' },
			},
			meta: { [TEXT]: [{ count: 1 }] },
		});
		const info = spyOn(console, 'info').mockImplementation(() => {});
		try {
			const copy = await clone('matrix_test', SECTION, source, -1);
			expect(copy.string).toContain(TEXT); // CONTROL
			expect(copy.string).not.toContain('test94');
			const lines = info.mock.calls.map((call) => String(call[0]));
			const named = lines.filter((line) => line.includes('not a list of items'));
			expect(named).toHaveLength(1);
			expect(named[0]).toContain('components_not_carried');
			expect(named[0]).toContain('tipos=test94 ');
		} finally {
			info.mockRestore();
		}
	});

	test('R. root copies every component', async () => {
		const source = await born('matrix_users', USERS, adminColumns());
		const copy = await clone('matrix_users', USERS, source, -1);
		expect(copy.relation).toEqual(expect.arrayContaining(['dd131', 'dd244', 'dd1725']));
	});

	test('V. an author who may not write the PROJECT FILTER can still open the clone (RDA-041)', async () => {
		const { filterTipo } = await getSectionDefaultsSpec(FILTERED);
		if (filterTipo === null) throw new Error('the section has no project filter');
		await grant([
			{ tipo: FILTERED, section_tipo: FILTERED, value: 2 },
			{ tipo: filterTipo, section_tipo: FILTERED, value: 1 },
		]);
		const project = (id: number) => ({
			id: 1,
			type: 'dd675',
			section_id: id,
			section_tipo: 'dd153',
			from_component_tipo: filterTipo,
		});
		// The source holds the author's project and one the author does not.
		const source = await born('matrix_test', FILTERED, {
			relation: { [filterTipo]: [project(ACL_PROJECT_ID), { ...project(930099), id: 2 }] },
		});
		const author = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
		expect(await principalCanAccessRecord(FILTERED, source, author, 'read')).toBe(true);
		const id = await duplicateSectionRecord(FILTERED, source, ACL_NON_ADMIN_USER_ID);
		made.push({ table: 'matrix_test', section: FILTERED, id });
		expect(await principalCanAccessRecord(FILTERED, id, author, 'write')).toBe(true);
		// The birth default of a new record, not the source's list.
		const record = await readMatrixRecord('matrix_test', FILTERED, id);
		expect((record?.columns.relation as Record<string, unknown>)[filterTipo]).toEqual([
			project(ACL_PROJECT_ID),
		]);
		expect((record?.columns.meta as Record<string, unknown>)[filterTipo]).toEqual([{ count: 1 }]);
	});
});

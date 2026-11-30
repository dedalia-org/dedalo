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
 *   R. root (every grant) still copies everything.
 *
 * Situation: the ACL identity fixture (reserved scratch users/profile), its
 * profile's dd774 grants set here; scratch records swept after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { duplicateSectionRecord } from '../../src/core/section/record/duplicate_record.ts';
import {
	ACL_NON_ADMIN_PROFILE_ID,
	ACL_NON_ADMIN_USER_ID,
	clearAclIdentityCaches,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const USERS = 'dd128';
const SECTION = 'test3';
const TEXT = 'test52';
const PORTAL = 'test80';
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
		]);
	});
	afterAll(async () => {
		for (const { table, section, id } of made) await cleanScratchRecord(section, id, table);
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

	test('R. root copies every component', async () => {
		const source = await born('matrix_users', USERS, adminColumns());
		const copy = await clone('matrix_users', USERS, source, -1);
		expect(copy.relation).toEqual(expect.arrayContaining(['dd131', 'dd244', 'dd1725']));
	});
});

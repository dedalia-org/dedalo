/**
 * RCX-067/068 — the restore sidecar is the target's TWIN, judged by its read-back.
 *
 * The DB legs (restore_door_native 4 + 12) prove the door builds a twin; these
 * pure legs prove the read-back verdict refuses one that is not — a GRANT that
 * silently did not land, an extra grantee, a lost grant option, a non-UTF8
 * database — since in the suite the statements always land and the compare
 * would otherwise never be exercised.
 */

import { describe, expect, test } from 'bun:test';
import {
	type AclEntry,
	aclStatements,
	createSidecarStatement,
	type DatabaseIdentity,
	expectedAcl,
	identityMismatch,
} from '../../src/core/area_maintenance/restore_sidecar_identity.ts';
import { CREATE_DATABASE_ENCODING_CLAUSE } from '../../src/core/install/database_encoding.ts';

const entry = (
	grantee: string,
	privilege: string,
	grantable = false,
	is_owner = false,
): AclEntry => ({
	grantee,
	privilege,
	grantable,
	is_owner,
});

const TARGET: DatabaseIdentity = {
	encoding: 'UTF8',
	owner: 'dedalo',
	provider: 'c',
	collate: 'C',
	ctype: 'C',
	providerLocale: '',
	acl: [
		entry('dedalo', 'CONNECT', false, true),
		entry('dedalo', 'CREATE', false, true),
		entry('pg_monitor', 'CONNECT', true),
		entry('reader', 'CONNECT'),
	],
};

const sidecar = (acl: AclEntry[], encoding = 'UTF8'): DatabaseIdentity => ({
	...TARGET,
	encoding,
	acl,
});

describe('the sidecar read-back verdict (identityMismatch)', () => {
	const expected = expectedAcl(TARGET, 'dedalo');

	test('the owner entries are implicit; the rest is expected verbatim', () => {
		expect(expected).toEqual([entry('pg_monitor', 'CONNECT', true), entry('reader', 'CONNECT')]);
		expect(expectedAcl(null, 'dedalo')).toHaveLength(0);
	});

	test('a twin passes, whatever the order', () => {
		expect(
			identityMismatch(
				sidecar([
					entry('reader', 'CONNECT'),
					entry('x', 'TEMPORARY', false, true),
					entry('pg_monitor', 'CONNECT', true),
				]),
				expected,
			),
		).toBeNull();
	});

	test('a missing grant, an extra grantee, a lost grant option, a non-UTF8 database: refused', () => {
		expect(identityMismatch(sidecar([entry('pg_monitor', 'CONNECT', true)]), expected)).toContain(
			'ACL',
		);
		expect(
			identityMismatch(
				sidecar([...expected, entry('PUBLIC', 'CONNECT'), entry('PUBLIC', 'TEMPORARY')]),
				expected,
			),
		).toContain('PUBLIC');
		expect(
			identityMismatch(
				sidecar([entry('pg_monitor', 'CONNECT'), entry('reader', 'CONNECT')]),
				expected,
			),
		).toContain('ACL');
		expect(identityMismatch(sidecar([...expected], 'SQL_ASCII'), expected)).toContain('SQL_ASCII');
	});

	test('the statements: UTF8 + the target locale; PUBLIC revoked, each entry granted', () => {
		expect(createSidecarStatement('db_restoring_1', '"dedalo"', TARGET)).toBe(
			`CREATE DATABASE "db_restoring_1" OWNER "dedalo" TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
		);
		expect(
			createSidecarStatement('s', 'o', { ...TARGET, provider: 'i', providerLocale: 'und-x-icu' }),
		).toContain("LOCALE_PROVIDER icu ICU_LOCALE 'und-x-icu'");
		expect(createSidecarStatement('s', 'o', null)).toBe(
			// no target: a NEW database, with the installer's locale, never the cluster's (RDA-1733)
			`CREATE DATABASE "s" OWNER o ${CREATE_DATABASE_ENCODING_CLAUSE}`,
		);
		expect(aclStatements('s', expected).split('\n')).toEqual([
			'REVOKE ALL ON DATABASE "s" FROM PUBLIC;',
			'GRANT CONNECT ON DATABASE "s" TO pg_monitor WITH GRANT OPTION;',
			'GRANT CONNECT ON DATABASE "s" TO reader;',
		]);
	});
});

/**
 * init/mariadb_prerequisite.ts — the pure half of `host.mariadb` (C7 S3 F5): when a MariaDB this
 * server lacks is needed by this run, and the host's facts once the command shown has installed it.
 * The item itself: tests/init_compare.test.ts; the whole run and the census: tests/init_run.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { MARIADB_SOCKET_CANDIDATES } from '../src/provision/init/constants';
import {
	asIfMariadbInstalled,
	mariadbMissing,
	packagedSocket,
} from '../src/provision/init/mariadb_prerequisite';
import type { HostFacts } from '../src/provision/init/types';

const NONE = {
	socket: null,
	tcp3306: false,
	admin: { reachable: false, reason: 'no_socket' },
} as const;
const need = (patch: Partial<Parameters<typeof mariadbMissing>[1]> = {}) => ({
	v2Configured: false,
	v1Pending: false,
	v1OverNetwork: false,
	...patch,
});

describe('mariadbMissing', () => {
	// C11 review2 #3: a converged instance (nothing written by this run) is judged by WHERE its
	// configuration reads MariaDB: the distribution's socket → absent or stopped; an address of this
	// machine (maybe a container's published port) → only a stopped local unit; anything else → never.
	test('configured here: socket judges absent and stopped; tcp only stopped; null (foreign socket, remote host) never', () => {
		const converged = (configuredHere: 'socket' | 'tcp' | null) =>
			need({ v2Configured: true, configuredHere });
		const rows = (['socket', 'tcp', null] as const).flatMap((kind) =>
			(['absent', 'stopped'] as const).map((server) => [
				kind,
				server,
				mariadbMissing({ ...NONE, server }, converged(kind)),
			]),
		);
		expect(rows).toEqual([
			['socket', 'absent', 'absent'],
			['socket', 'stopped', 'stopped'],
			['tcp', 'absent', null],
			['tcp', 'stopped', 'stopped'],
			[null, 'absent', null],
			[null, 'stopped', null],
		]);
	});
	test('what systemd said, when this run writes a configuration file that reaches a MariaDB of this server', () => {
		expect(mariadbMissing({ ...NONE, server: 'absent' }, need())).toBe('absent');
		expect(mariadbMissing({ ...NONE, server: 'stopped' }, need())).toBe('stopped');
		expect(
			mariadbMissing({ ...NONE, server: 'absent' }, need({ v2Configured: true, v1Pending: true })),
		).toBe('absent');
		expect(
			mariadbMissing(
				{ ...NONE, server: 'stopped' },
				need({ v1Pending: true, v1OverNetwork: true }),
			),
		).toBe('stopped');
	});

	test('MUTATION: null when a MariaDB was found or systemd did not tell, when both files exist, and when only v1 is missing and goes over the network', () => {
		expect(mariadbMissing(NONE, need())).toBeNull();
		expect(
			mariadbMissing(
				{
					socket: '/run/mysqld/mysqld.sock',
					tcp3306: true,
					admin: { reachable: false, reason: 'refused' },
				},
				need(),
			),
		).toBeNull();
		expect(mariadbMissing({ ...NONE, server: 'absent' }, need({ v2Configured: true }))).toBeNull();
		expect(
			mariadbMissing(
				{ ...NONE, server: 'absent' },
				need({ v2Configured: true, v1Pending: true, v1OverNetwork: true }),
			),
		).toBeNull();
		// v1 already configured: its transport decides nothing.
		expect(
			mariadbMissing(
				{ ...NONE, server: 'absent' },
				need({ v2Configured: true, v1OverNetwork: true }),
			),
		).toBeNull();
	});
});

describe('the host once the package is installed', () => {
	test("the distribution's own socket file: Debian and Ubuntu under /run/mysqld, the RHEL family under /var/lib/mysql", () => {
		expect(packagedSocket(false)).toBe('/run/mysqld/mysqld.sock');
		expect(packagedSocket(true)).toBe('/var/lib/mysql/mysql.sock');
		// Both are files discovery looks for: what the census assumes is what the next run finds.
		expect(MARIADB_SOCKET_CANDIDATES).toContain(packagedSocket(false));
		expect(MARIADB_SOCKET_CANDIDATES).toContain(packagedSocket(true));
	});

	test('asIfMariadbInstalled: a MariaDB init administers, holding nothing of ours yet — and no other fact touched', () => {
		const facts = {
			os: { family: 'debian' },
			mariadb: { ...NONE, server: 'absent' },
			ports: [22],
		} as unknown as HostFacts;
		const provided = asIfMariadbInstalled(facts, false);
		expect(provided.mariadb).toEqual({
			socket: '/run/mysqld/mysqld.sock',
			// C10 S2 F4: not measured — said as where MariaDB puts it once it runs, never "found".
			socketExpected: true,
			tcp3306: true,
			admin: { reachable: true, databases: [], accounts: [] },
		});
		expect('server' in provided.mariadb).toBe(false);
		expect({ ...provided, mariadb: null }).toEqual({ ...facts, mariadb: null });
		expect(asIfMariadbInstalled(facts, true).mariadb.socket).toBe('/var/lib/mysql/mysql.sock');
		// The observed facts are not changed in place.
		expect(facts.mariadb.socket).toBeNull();
	});
});

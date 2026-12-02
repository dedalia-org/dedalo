/**
 * A MARIADB THIS SERVER DOES NOT HAVE YET IS A PREREQUISITE (C7 S3 F5).
 *
 * Measured 2026-11-30, Ubuntu 26.04, API v2 only, no MariaDB installed: init asked six MariaDB
 * questions — a socket file to "keep" that it could not propose, a host, a port, the database
 * names, an account, a password — and never said that MariaDB was missing. Installing it is the
 * operator's (init installs no server); so, like a missing polkit, it is said BEFORE the first
 * question, with the command (compare.ts `host.mariadb`).
 *
 * This file is the pure half both sides read:
 *   - mariadbMissing: does this run need a MariaDB that discovery did not find on this server?
 *   - asIfMariadbInstalled: the host's facts once the command shown has run — the census of the
 *     questions (`--questions`) lists what the run asks THEN, not six questions it will never ask.
 *     What `apt-get install mariadb-server` / `dnf install mariadb-server` gives is measured
 *     (C7 S3, Ubuntu 26.04; C6 RHEL 10): the distribution's socket file, root let in through it
 *     without a password as the administrator, no database and no account of ours yet.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import { MARIADB_SOCKET_CANDIDATES } from './constants';
import type { HostFacts } from './types';

/** The addresses that are this machine: a configuration naming one reads from this server. */
export const THIS_MACHINE_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1']);

/** The decision's id, and the answer that says MariaDB is on another machine (`--decide host.mariadb=elsewhere`). */
export const MARIADB_ITEM = 'host.mariadb';
export const MARIADB_ELSEWHERE = 'elsewhere';

/** What compare needs to know of the configuration files (declared.apiConfig) and of the answers. */
export interface MariadbNeed {
	/** API v2's configuration file is already on this server. */
	readonly v2Configured: boolean;
	/** The instance serves API v1 and its configuration file is not on this server yet. */
	readonly v1Pending: boolean;
	/** `--decide api_config.v1_db_transport=tcp`: the MariaDB v1 reads is reached over the network. */
	readonly v1OverNetwork: boolean;
	/**
	 * A configuration file already on this server reads from a MariaDB of this machine (run.ts
	 * configuredHere, C11 S3#1): a converged instance whose MariaDB stopped is not "already right" —
	 * its APIs answer 503 until MariaDB runs again. `socket`: through the distribution's own socket
	 * path (MARIADB_SOCKET_CANDIDATES, or v1's `localhost`: PHP's default socket); `tcp`: to one of
	 * THIS_MACHINE_HOSTS. Any other socket file (a
	 * container's, bind-mounted; a path of its own) is not judged: null (C11 review #7).
	 */
	readonly configuredHere?: 'socket' | 'tcp' | null;
}

/**
 * The state of the missing MariaDB (`absent` or `stopped`), or null when nothing is missing: a
 * MariaDB was found, systemd did not tell, or no configuration file reaches a MariaDB of this
 * server — neither one this run writes (both exist already; or only v1's is missing and it goes
 * over the network) nor one already here (`configuredHere`).
 */
export function mariadbMissing(
	mariadb: HostFacts['mariadb'],
	need: MariadbNeed,
): 'absent' | 'stopped' | null {
	if (mariadb.server === undefined) return null;
	const writesOne = !need.v2Configured || (need.v1Pending && !need.v1OverNetwork);
	if (writesOne) return mariadb.server;
	// Configured here (C11 review #7): the packaged socket path says this machine's own MariaDB —
	// absent (uninstalled since) or stopped. An address of this machine may be a container's
	// published port: judged only when a local unit exists and is stopped.
	if (need.configuredHere === 'socket') return mariadb.server;
	if (need.configuredHere === 'tcp' && mariadb.server === 'stopped') return mariadb.server;
	return null;
}

/** The socket file the distribution's own package uses: RHEL-family keeps it under /var/lib/mysql. */
export function packagedSocket(el: boolean): string {
	return MARIADB_SOCKET_CANDIDATES[el ? 1 : 0] as string;
}

/** The host's facts once the MariaDB server the item names is installed and running (see the header). */
export function asIfMariadbInstalled(facts: HostFacts, el: boolean): HostFacts {
	return Object.freeze({
		...facts,
		mariadb: Object.freeze({
			socket: packagedSocket(el),
			// Not measured: where the package puts it once MariaDB runs (said so, never "found").
			socketExpected: true as const,
			tcp3306: true,
			admin: Object.freeze({
				reachable: true as const,
				databases: Object.freeze([]),
				accounts: Object.freeze([]),
			}),
		}),
	});
}

/**
 * What was MEASURED of a socket file a sentence names (C10 S2 F4, C11 S1#3/S2#2):
 *   found    — a socket is at that path now (looked at when the sentence is made);
 *   expected — not measured: where the distribution's MariaDB puts it once it runs
 *              (facts.mariadb.socketExpected, set by asIfMariadbInstalled);
 *   gone     — this run found it when it started, and it is not there now (MariaDB stopped after
 *              the report: the API configuration is asked after Apply).
 */
export type SocketState = 'found' | 'expected' | 'gone';

/** The words for a socket file's state, said after its path. */
export function socketWhere(state: SocketState | boolean): string {
	const said = state === true ? 'expected' : state === false ? 'found' : state;
	if (said === 'expected')
		return "where this distribution's MariaDB puts it once it runs (no socket file is there now)";
	if (said === 'gone')
		return 'which this run found when it started and which is not there now: MariaDB is not running';
	return 'found on this server';
}

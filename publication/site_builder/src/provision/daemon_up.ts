/**
 * DOES THE DAEMON STAY UP, AND CAN THE ENGINE REACH IT? Asked by the CLI after every apply that started
 * or restarted it (RDA-859; RC1 findings F2 and F4).
 *
 * The unit is `Type=simple`: `systemctl start` answers 0 before the daemon has read its
 * configuration, so one that refuses it and exits was reported as started — an adoption stopped a
 * museum's working daemon, printed "adopted" and left none. PID 1 is asked for as long as a boot
 * refusal takes: still active, and still the SAME process (`Restart=always` makes a dying daemon
 * look alive between two deaths). A process that stays is not yet a service: its socket must LISTEN,
 * with the owner, group and mode the engine needs, before the run may say it is done. The daemon
 * settles the runs an earlier one left BEFORE it listens, so that has longer.
 *
 * Asked by the CLI and not planned as a command: a program run by the plan would be root running
 * a file, and the only copy the layout names is the engine user's checkout.
 */

import type { ProvisionIo } from './apply';
import type { InstanceLayout } from './layout';
import { MODES } from './layout';

/** How long the daemon is watched, how long it may take to listen, and how often it is asked. */
const WATCH_MS = 10_000;
const SERVE_MS = 60_000;
const POLL_MS = 500;

/** The kernel's table of unix sockets, and its flag for one that accepts connections. */
const UNIX_SOCKETS = '/proc/net/unix';
const ACCEPTS = '00010000';

/** What is asked about, straight from the layout. */
export type ServedDaemon = Pick<InstanceLayout, 'unitName' | 'socketPath' | 'identity'>;

/** What PID 1 says of the unit; empty strings when it could not say. */
function unitFacts(
	unit: string,
	io: Pick<ProvisionIo, 'exec'>,
): { active: string; mainPid: string } {
	const { stdout } = io.exec(['systemctl', 'show', '-p', 'ActiveState', '-p', 'MainPID', unit]);
	const value = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(stdout)?.[1]?.trim() ?? '';
	return { active: value('ActiveState'), mainPid: value('MainPID') };
}

/** Does something listen on this socket? The FILE alone says nothing: a dead daemon leaves it behind. */
export function listens(path: string, readFile: ProvisionIo['readFile']): boolean {
	return (readFile(UNIX_SOCKETS) ?? '').split('\n').some((line) => {
		// Num RefCount Protocol Flags Type St Inode Path
		const fields = line.trim().split(/\s+/);
		return fields[3] === ACCEPTS && fields.slice(7).join(' ') === path;
	});
}

/** Why the engine cannot connect, or null. */
function unreachable(
	daemon: ServedDaemon,
	io: Pick<ProvisionIo, 'stat' | 'readFile'>,
): string | null {
	if (!listens(daemon.socketPath, io.readFile))
		return `it runs, and nothing listens on '${daemon.socketPath}'`;
	const { user, engineGroup } = daemon.identity;
	const wanted = `${user}:${engineGroup} ${MODES.socket.mode.toString(8)}`;
	const facts = io.stat(daemon.socketPath);
	const found = facts ? `${facts.owner}:${facts.group} ${facts.mode.toString(8)}` : 'absent';
	return found === wanted
		? null
		: `its socket '${daemon.socketPath}' is ${found}, not ${wanted}: the engine cannot reach it`;
}

/** Null when the daemon stayed up for the whole watch and serves the engine; else what is wrong. */
export function daemonDownReason(
	daemon: ServedDaemon,
	io: Pick<ProvisionIo, 'exec' | 'stat' | 'readFile'>,
	wait: (ms: number) => void = Bun.sleepSync,
): string | null {
	const first = unitFacts(daemon.unitName, io);
	for (let waited = 0; ; waited += POLL_MS) {
		const now = unitFacts(daemon.unitName, io);
		if (now.active !== 'active')
			return `systemd says it is '${now.active || 'unknown'}', not active`;
		if (now.mainPid !== first.mainPid) return 'it exited and systemd started it again';
		if (waited >= WATCH_MS) {
			const reason = unreachable(daemon, io);
			if (reason === null || waited >= SERVE_MS) return reason;
		}
		wait(POLL_MS);
	}
}

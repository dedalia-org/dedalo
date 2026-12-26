/**
 * DOES THE DAEMON STAY UP? Asked by the CLI after every apply that started or restarted it (RDA-859).
 *
 * The unit is `Type=simple`: `systemctl start` answers 0 before the daemon has read its
 * configuration, so one that refuses it and exits was reported as started — an adoption stopped a
 * museum's working daemon, printed "adopted" and left none. PID 1 is asked for as long as a boot
 * refusal takes: still active, and still the SAME process (`Restart=always` makes a dying daemon
 * look alive between two deaths).
 *
 * Asked by the CLI and not planned as a command: a program run by the plan would be root running
 * a file, and the only copy the layout names is the engine user's checkout.
 */

import type { ProvisionIo } from './apply';

/** How long the daemon is watched, and how often. A refused configuration exits within seconds. */
const WATCH_MS = 10_000;
const POLL_MS = 500;

/** What PID 1 says of the unit; empty strings when it could not say. */
function unitFacts(
	unit: string,
	io: Pick<ProvisionIo, 'exec'>,
): { active: string; mainPid: string } {
	const { stdout } = io.exec(['systemctl', 'show', '-p', 'ActiveState', '-p', 'MainPID', unit]);
	const value = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(stdout)?.[1]?.trim() ?? '';
	return { active: value('ActiveState'), mainPid: value('MainPID') };
}

/** Null when the daemon stayed up for the whole watch; else what happened to it. */
export function daemonDownReason(
	unit: string,
	io: Pick<ProvisionIo, 'exec'>,
	wait: (ms: number) => void = Bun.sleepSync,
): string | null {
	const first = unitFacts(unit, io);
	for (let waited = 0; ; waited += POLL_MS) {
		const now = unitFacts(unit, io);
		if (now.active !== 'active')
			return `systemd says it is '${now.active || 'unknown'}', not active`;
		if (now.mainPid !== first.mainPid) return 'it exited and systemd started it again';
		if (waited >= WATCH_MS) return null;
		wait(POLL_MS);
	}
}

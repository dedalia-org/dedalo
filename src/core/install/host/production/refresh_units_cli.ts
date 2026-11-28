/**
 * The `--refresh-units` verb's process side (RCD-04): root (or the gates'
 * scratch seam), the real seams — the host fs, the CLI's record reader,
 * systemctl — and the report as lines. The logic: refresh_units_verb.ts.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
	bootstrapMention,
	UNITS_REFRESH_RECIPE,
} from '../../../../config/units_refresh_command.ts';
import { acquireRunLock, type LockNotes, releaseRunLock } from '../../run_files_core.ts';
import { hostFs } from '../fs.ts';
import { hostRunDirOf, readHostRecord } from '../host_executor.ts';
import { hostRefuse } from '../refuse.ts';
import { readHostRootSeam } from '../scratch.ts';
import { sourceTreeRoot } from '../source.ts';
import {
	type RefreshUnitsVerbDeps,
	type RefreshUnitsVerbReport,
	refreshUnitsVerb,
	VERIFIED_STAGE_ROOT,
} from './refresh_units_verb.ts';

/** The report as the operator reads it. */
export function refreshUnitsLines(report: RefreshUnitsVerbReport): string[] {
	return [
		`from the verified release ${report.stage}`,
		...report.written.map((path) => `written   ${path}`),
		...report.upgraded.map((path) => `upgraded  ${path}`),
		...report.kept.map((path) => `current   ${path}`),
		...report.deferred.map((path) => `kept      ${path} (an earlier release's — see below)`),
		...report.dropins.map((path) => `rendered  ${path}`),
		...report.scripts.map((path) => `staged    ${path}`),
		report.next,
	];
}

/**
 * The instance's installer run lock, in its record dir (`/var/lib/dedalo-install/<i>`,
 * the scratch root's under the seam). No record dir: nothing to lock — the verb's
 * record read refuses next.
 */
export function instanceRunLock(root: string, notes: LockNotes): (instance: string) => () => void {
	return (instance) => {
		const dir = hostFs(root).real(hostRunDirOf({ route: 'production', instance }));
		if (!existsSync(dir)) return () => undefined;
		const lock = acquireRunLock('refresh_units', notes, dir);
		if (!lock.ok) {
			const { pid, host, started_at: since } = lock.holder;
			hostRefuse(
				'install.state_conflict',
				`another install is running (pid ${pid} on ${host}, since ${since}) — nothing was written; run --refresh-units again when it ends`,
			);
		}
		return () => releaseRunLock(dir);
	};
}

/** A reclaimed lock is said, as the installer says it (host_executor lockRunDir). */
const LOCK_NOTES: LockNotes = {
	note: (line) => console.log(`  ${line}`),
	warn: (line) => console.error(`  ⚠ ${line}`),
};

function systemctl(argv: readonly string[]): void {
	const run = Bun.spawnSync(['systemctl', ...argv], { stdout: 'inherit', stderr: 'inherit' });
	if (run.exitCode !== 0)
		hostRefuse('install.step_failed', `systemctl ${argv.join(' ')} exited ${run.exitCode}`);
}

/** The real seams: the host (or the gates' scratch seam), the CLI's record reader, systemctl. */
export function realDeps(seam: ReturnType<typeof readHostRootSeam>): RefreshUnitsVerbDeps {
	const uid = process.getuid?.() ?? 0;
	return {
		fs: seam === null ? hostFs('') : hostFs(seam.root, join(seam.markerDir, 'owners.json')),
		readRecord: (name) => readHostRecord({ route: 'production', instance: name }),
		systemctl,
		source: sourceTreeRoot(),
		stageRoot: seam === null ? VERIFIED_STAGE_ROOT : join(seam.root, VERIFIED_STAGE_ROOT),
		stageUid: seam === null ? 0 : uid,
		lockRun: instanceRunLock(seam?.root ?? '', LOCK_NOTES),
	};
}

/** The verb's refusal without root (its bootstrap line: units_refresh_command.ts, the one door). */
export const REFRESH_UNITS_NOT_ROOT_SENTENCE = `--refresh-units runs as root, with the same arguments: ${bootstrapMention('…')}`;

/** Run the verb for `instance`; answers the exit code (0 done, 1 refused or failed, 77 not root). */
export function runRefreshUnitsCli(instance: string): number {
	const seam = readHostRootSeam();
	if (seam === null && process.getuid?.() !== 0) {
		console.error(`✖ ${REFRESH_UNITS_NOT_ROOT_SENTENCE}`);
		return 77;
	}
	try {
		const report = refreshUnitsVerb(instance, realDeps(seam));
		for (const line of refreshUnitsLines(report)) console.log(line);
		return 0;
	} catch (error) {
		console.error(`✖ --refresh-units: ${(error as Error).message}`);
		console.error(`  (${UNITS_REFRESH_RECIPE})`);
		return 1;
	}
}

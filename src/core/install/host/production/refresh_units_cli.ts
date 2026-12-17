/**
 * The `--refresh-units` verb's process side (RCD-04): root (or the gates'
 * scratch seam), the real seams — the host fs, the CLI's record reader,
 * systemctl — and the report as lines. The logic: refresh_units_verb.ts.
 */

import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
	bootstrapMention,
	UNITS_REFRESH_RECIPE,
} from '../../../../config/units_refresh_command.ts';
import { acquireRunLock, type LockNotes, releaseRunLock } from '../../run_files_core.ts';
import { hostFs } from '../fs.ts';
import { hostRunDirOf, readHostRecord } from '../host_executor.ts';
import { hostRefuse } from '../refuse.ts';
import { runBoundedSync } from '../runner.ts';
import { readHostRootSeam } from '../scratch.ts';
import { sourceTreeRoot } from '../source.ts';
import {
	type MediaRulesRefresh,
	type RefreshUnitsVerbDeps,
	type RefreshUnitsVerbReport,
	refreshUnitsVerb,
	VERIFIED_STAGE_ROOT,
} from './refresh_units_verb.ts';

/** The media-rule copies, by web server: where they are and who serves (reloads) them — RCZ-120. */
function mediaRulesLine(rules: MediaRulesRefresh): string {
	return rules.servedBy === 'nginx'
		? `copied    the media rules into ${rules.dir} (validated), nginx reloaded`
		: `copied    the media rules into ${rules.dir} (validated), served by ${rules.servedBy}: tested and reloaded with it when they changed`;
}

/** The report as the operator reads it. */
export function refreshUnitsLines(report: RefreshUnitsVerbReport): string[] {
	return [
		`from the verified release ${report.stage}`,
		...report.written.map((path) => `written   ${path}`),
		...report.upgraded.map((path) => `upgraded  ${path}`),
		...report.kept.map((path) => `current   ${path}`),
		...report.deferred.map((path) => `kept      ${path} (an earlier release's — see below)`),
		...report.dropins.map((path) => `rendered  ${path}`),
		...(report.site === null ? [] : [`rendered  ${report.site} (the body caps in private/.env)`]),
		...report.scripts.map((path) => `staged    ${path}`),
		mediaRulesLine(report.mediaRules),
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

/**
 * Every spawn of the verb is BOUNDED (review of 61fbefb4c6 #3): it runs under the
 * instance's run lock, and a configuration test that hangs would hold that lock
 * with an untested site on disk. Past the bound the command is SIGKILLed and
 * answers 124 — a failure: the site is restored, the verb refuses. Both spawns go
 * through the runner's synchronous door (runBoundedSync, RCY-186): a new session,
 * the fixed environment, and the child's whole PROCESS GROUP killed when it
 * returns — a SIGKILL of the child alone orphaned its grandchildren (a script's
 * `cat` copying on as root after the bound).
 */
export const ROOT_COMMAND_TIMEOUT_MS = 120_000;

/** The exit code of a command the bound killed (timeout(1)'s). */
export const ROOT_COMMAND_TIMED_OUT = 124;

/** systemd's client, where every supported row has it (the units name the same path). */
const SYSTEMCTL = '/usr/bin/systemctl';

function systemctl(argv: readonly string[]): void {
	const run = runBoundedSync([SYSTEMCTL, ...argv], {
		timeoutMs: ROOT_COMMAND_TIMEOUT_MS,
		output: 'inherit',
	});
	if (run.timedOut)
		hostRefuse(
			'install.step_failed',
			`systemctl ${argv.join(' ')} did not finish within ${ROOT_COMMAND_TIMEOUT_MS / 1000} s (killed)`,
		);
	if (run.exitCode !== 0)
		hostRefuse('install.step_failed', `systemctl ${argv.join(' ')} exited ${run.exitCode}`);
}

/**
 * One root command of the verb: the root-owned script it just staged from the verified
 * release. Exported for its gate (the spawn-failure sentence, the group kill).
 */
export function runRootCommand(
	argv: readonly string[],
	timeoutMs: number = ROOT_COMMAND_TIMEOUT_MS,
): { exitCode: number; output: string } {
	try {
		const run = runBoundedSync(argv, { timeoutMs, output: 'pipe' });
		if (run.timedOut)
			return {
				exitCode: ROOT_COMMAND_TIMED_OUT,
				output: `${argv[0]} did not finish within ${timeoutMs / 1000} s (killed)`,
			};
		return { exitCode: run.exitCode, output: `${run.stdout}${run.stderr}` };
	} catch (error) {
		// A deliberate sentence, never the raw exception text (A6): the operator
		// needs which command could not start and the errno class to fix it.
		const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
		return { exitCode: 127, output: `could not start ${argv[0] ?? '(empty argv)'} (${code})` };
	}
}

/**
 * Under the scratch seam the host's paths are the scratch root's: a root command is
 * RECORDED in the marker dir (`root_calls.log`, one argv per line), never run.
 */
function recordedRunRoot(
	markerDir: string,
): (argv: readonly string[]) => { exitCode: number; output: string } {
	return (argv) => {
		appendFileSync(join(markerDir, 'root_calls.log'), `${argv.join(' ')}\n`);
		return { exitCode: 0, output: '' };
	};
}

/** The real seams: the host (or the gates' scratch seam), the CLI's record reader, systemctl. */
export function realDeps(
	seam: ReturnType<typeof readHostRootSeam>,
	allowDowngrade = false,
): RefreshUnitsVerbDeps {
	const common = {
		allowDowngrade,
		readRecord: (name: string) => readHostRecord({ route: 'production', instance: name }),
		systemctl,
		source: sourceTreeRoot(),
		// a reclaimed host-wide web lock (web.ts withHostWebLockNow) is said like the run lock's
		lockNotes: LOCK_NOTES,
	};
	if (seam === null) {
		return {
			...common,
			fs: hostFs(''),
			stageRoot: VERIFIED_STAGE_ROOT,
			stageUid: 0,
			lockRun: instanceRunLock('', LOCK_NOTES),
			runRoot: runRootCommand,
		};
	}
	return {
		...common,
		fs: hostFs(seam.root, join(seam.markerDir, 'owners.json')),
		stageRoot: join(seam.root, VERIFIED_STAGE_ROOT),
		stageUid: process.getuid?.() ?? 0,
		lockRun: instanceRunLock(seam.root, LOCK_NOTES),
		runRoot: recordedRunRoot(seam.markerDir),
	};
}

/** The verb's refusal without root (its bootstrap line: units_refresh_command.ts, the one door). */
export const REFRESH_UNITS_NOT_ROOT_SENTENCE = `--refresh-units runs as root, with the same arguments: ${bootstrapMention('…')}`;

/**
 * Run the verb for `instance`; answers the exit code (0 done, 1 refused or failed, 77 not root).
 * `allowDowngrade`: --allow-downgrade (RCX-246, release_provenance.ts).
 */
export function runRefreshUnitsCli(
	instance: string,
	allowDowngrade = false,
	// the deps builder: realDeps; a gate wraps it to drive the CLI over its scratch stage
	buildDeps: typeof realDeps = realDeps,
): number {
	const seam = readHostRootSeam();
	if (seam === null && process.getuid?.() !== 0) {
		console.error(`✖ ${REFRESH_UNITS_NOT_ROOT_SENTENCE}`);
		return 77;
	}
	try {
		const report = refreshUnitsVerb(instance, buildDeps(seam, allowDowngrade));
		for (const line of refreshUnitsLines(report)) console.log(line);
		return 0;
	} catch (error) {
		console.error(`✖ --refresh-units: ${(error as Error).message}`);
		console.error(`  (${UNITS_REFRESH_RECIPE})`);
		return 1;
	}
}

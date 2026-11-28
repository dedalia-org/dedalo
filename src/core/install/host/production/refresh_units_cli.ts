/**
 * The `--refresh-units` verb's process side (RCD-04): root (or the gates'
 * scratch seam), the real seams — the host fs, the CLI's record reader,
 * systemctl — and the report as lines. The logic: refresh_units_verb.ts.
 */

import { join } from 'node:path';
import { UNITS_REFRESH_RECIPE } from '../../../../config/units_refresh_command.ts';
import { hostFs } from '../fs.ts';
import { readHostRecord } from '../host_executor.ts';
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

function systemctl(argv: readonly string[]): void {
	const run = Bun.spawnSync(['systemctl', ...argv], { stdout: 'inherit', stderr: 'inherit' });
	if (run.exitCode !== 0) throw new Error(`systemctl ${argv.join(' ')} exited ${run.exitCode}`);
}

/** The real seams: the host (or the gates' scratch seam), the CLI's record reader, systemctl. */
function realDeps(seam: ReturnType<typeof readHostRootSeam>): RefreshUnitsVerbDeps {
	const uid = process.getuid?.() ?? 0;
	return {
		fs: seam === null ? hostFs('') : hostFs(seam.root, join(seam.markerDir, 'owners.json')),
		readRecord: (name) => readHostRecord({ route: 'production', instance: name }),
		systemctl,
		source: sourceTreeRoot(),
		stageRoot: seam === null ? VERIFIED_STAGE_ROOT : join(seam.root, VERIFIED_STAGE_ROOT),
		stageUid: seam === null ? 0 : uid,
	};
}

/** Run the verb for `instance`; answers the exit code (0 done, 1 refused or failed, 77 not root). */
export function runRefreshUnitsCli(instance: string): number {
	const seam = readHostRootSeam();
	if (seam === null && process.getuid?.() !== 0) {
		console.error('✖ --refresh-units runs as root: sudo sh install.sh … (the same arguments)');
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

/**
 * ANOTHER PROCESS'S `--refresh-units` over a scratch host (review A #18): a gate
 * that interleaves two re-renders needs a second PID — the host-wide template
 * lock (release_provenance.ts) tells holders apart by process. Runs
 * refreshInstanceUnits with the scene's seams and prints ONE line: `ran` or the
 * refusal's message. No database, no write outside the scratch root.
 *
 *   bun test/helpers/refresh_units_child.ts <root> <source> <instance>
 */

import { join } from 'node:path';
import { hostFs } from '../../src/core/install/host/fs.ts';
import { refreshInstanceUnits } from '../../src/core/install/host/production/units_refresh.ts';
import { readPlanFile, readStateFile } from '../../src/core/install/run_files_core.ts';

// Not imported from install_host_scratch.ts / refresh_units_scene.ts: they register
// bun:test hooks, and this runs outside the test runner. Same values, same reads.
const SCRATCH_DIR = '.dedalo_install_scratch';

const [root, source, instance] = process.argv.slice(2) as [string, string, string];
const readRecord = (name: string) => {
	const dir = join(root, `/var/lib/dedalo-install/${name}`);
	const plan = readPlanFile(dir);
	return plan === null ? null : { plan, state: readStateFile(dir) };
};
try {
	refreshInstanceUnits(instance, {
		fs: hostFs(root, join(root, SCRATCH_DIR, 'owners.json')),
		readRecord,
		systemctl: () => {},
		runRoot: () => ({ exitCode: 0, output: '' }),
		source,
	});
	console.log('ran');
} catch (error) {
	console.log((error as Error).message);
}

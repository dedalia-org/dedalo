/**
 * DB TIER PLAN CHECK — refuse a plan that loses a file, runs one twice, or leaves out a
 * DB tripwire. Every db job runs it, whatever part it takes, before its tests.
 *
 *   bun run scripts/ci/db_tier_plan_check.ts <parts> <DB tripwire>…
 *
 * That a planned file RAN is judged where it runs: the per-file floors of
 * engineering/unit_baseline.json, by the unit check for its part and by the MariaDB stage
 * for the files it owns.
 */

import { dbTierPlan, planFaults, UNIT_ROOTS } from '../lib/db_tier_plan.ts';
import { REPO_ROOT } from '../lib/parity_census.ts';
import { tierFiles } from '../lib/test_order.ts';
import { loadBaseline } from '../unit_baseline.ts';

if (import.meta.main) {
	const [parts, ...tripwires] = process.argv.slice(2);
	const count = Number(parts);
	if (!Number.isInteger(count) || count < 1 || tripwires.length === 0) {
		console.error('usage: bun run scripts/ci/db_tier_plan_check.ts <parts> <DB tripwire>…');
		process.exit(2);
	}
	const plan = dbTierPlan(count);
	const recording = (process.env.DEDALO_CI_UNIT_RECORD_OUT ?? '') !== '';
	const faults = planFaults(
		plan,
		tierFiles(UNIT_ROOTS, REPO_ROOT),
		tripwires,
		recording ? null : loadBaseline(),
	);
	for (const fault of faults) console.error(`== db_tier_plan: ${fault}`);
	console.log(
		`== db_tier_plan: ${count} unit part(s) of ${plan.parts.map((part) => part.length).join(' + ')} files, ${plan.mariadb.length} in the MariaDB stage, ${tripwires.length} DB tripwires among them — ${faults.length === 0 ? 'each file once' : `${faults.length} fault(s)`}`,
	);
	process.exit(faults.length === 0 ? 0 : 1);
}

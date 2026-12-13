/**
 * ONE PROCESS of the cross-process union-recompute race (RCY-094 / RCX-061) — the
 * child of test/unit/media_index_union_race_native.test.ts. It plays a runner on ONE
 * publication database: waits for the parent's go file, then unpublishes every id of
 * `test3` from `<database>/<table>` through the REAL door (applyTableState), each id
 * its own call. Two of these on two databases race the pub/ union recompute of the
 * same keys.
 *
 *   bun run test/helpers/media_index_union_race_child.ts <store base> <database> <table> <go file> <first id> <count> <slow|paced>
 *
 * THE INTERLEAVING IS FORCED IN THE HARNESS (never in the engine). The recompute reads
 * the dbs/ truth, then checks `pub/<key>` (was it published?), then writes pub/. Both
 * children wrap `fs.promises.access` BEFORE the door's module is loaded (the door calls
 * it through the shared `promises` object):
 *   - `slow` (runner X): its `pub/<key>` check first drops `<base>/signals/<key>` — "I
 *     have read the dbs/ truth of <key>" — then takes PUB_CHECK_DELAY_MS (a slow volume);
 *   - `paced` (runner Y): unpublishes <key> only once that signal exists, i.e. right
 *     after X read Y's `dbs/` marker and before X writes `pub/`.
 * Without a cross-process lock Y's whole unpublish (dbs/ unlink, recompute, pub/ unlink)
 * lands in X's gap and X writes `pub/<key>` back from a stale read — every key. With the
 * lock, X's gap is inside the lock and Y's recompute runs after X's write.
 *
 * WRITES: only the temp marker store the parent created (overrideMediaIndexBaseForTests
 * accepts temp paths only). No database.
 */

import { existsSync, promises } from 'node:fs';
import path from 'node:path';

const [base, database, table, goFile, firstArg, countArg, role] = process.argv.slice(2);
if (
	base === undefined ||
	database === undefined ||
	table === undefined ||
	goFile === undefined ||
	firstArg === undefined ||
	countArg === undefined ||
	(role !== 'slow' && role !== 'paced')
) {
	console.error(
		'usage: media_index_union_race_child.ts <base> <db> <table> <go> <first> <count> <slow|paced>',
	);
	process.exit(2);
}

const PUB_CHECK_DELAY_MS = 10;
const WAIT_BOUND_MS = 30_000;
const signals = path.join(base, 'signals');
const pubPrefix = `${path.join(base, 'pub')}/`;

async function waitFor(file: string): Promise<void> {
	const deadline = Date.now() + WAIT_BOUND_MS;
	while (!existsSync(file)) {
		if (Date.now() > deadline) {
			console.error(`media_index_union_race_child (${role}): ${file} never appeared`);
			process.exit(3);
		}
		await Bun.sleep(1);
	}
}

if (role === 'slow') {
	const realAccess = promises.access.bind(promises);
	promises.access = async (target, mode) => {
		const at = String(target);
		if (at.startsWith(pubPrefix)) {
			await promises.writeFile(path.join(signals, at.slice(pubPrefix.length)), '');
			await Bun.sleep(PUB_CHECK_DELAY_MS);
		}
		return realAccess(target, mode);
	};
}

const { applyTableState, overrideMediaIndexBaseForTests } = await import(
	'../../src/diffusion/targets/mediastore/media_index.ts'
);
overrideMediaIndexBaseForTests(base);
await promises.mkdir(signals, { recursive: true });
await waitFor(goFile);

const first = Number(firstArg);
for (let id = first; id < first + Number(countArg); id++) {
	if (role === 'paced') await waitFor(path.join(signals, `test3_${id}`));
	await applyTableState(database, table, 'test3', [], [id]);
}
console.log('RACE_DONE');
process.exit(0);

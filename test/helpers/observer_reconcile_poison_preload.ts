/**
 * Preload for a SPAWNED scripts/observer_reconcile.ts (bun --preload this file):
 * plants ONE candidate whose recompute THROWS, so the gate can drive the real
 * CLI to its exit code (observer_reconcile_sweep_native, W5 review #16).
 *
 * The CLI calls reconcileObserverMirrors with the default io, and
 * defaultReconcileIO is the one exported object both share — patching its two
 * members here reaches the CLI's sweep without a code seam in production.
 * The poisoned id rides the CLI's own argv as `--poison <id>` taken out of it
 * here (the CLI refuses a flag it does not know); absent → nothing is patched (the exit-0 control).
 * Only ever loaded by a child a test spawns with the suite pin inherited.
 */

import { defaultReconcileIO } from '../../src/core/section/record/observer_reconcile.ts';

const index = process.argv.indexOf('--poison');
const poison = index === -1 ? null : Number(process.argv.splice(index, 2)[1]);

if (poison !== null) {
	const io = defaultReconcileIO as {
		-readonly [K in keyof typeof defaultReconcileIO]: (typeof defaultReconcileIO)[K];
	};
	const realCandidates = io.candidateIds;
	const realRecompute = io.recompute;
	io.candidateIds = async (tuple, hostTable, onlyId) => [
		poison,
		...(await realCandidates(tuple, hostTable, onlyId)),
	];
	io.recompute = (observerTipo, hostSection, id, userId, at, opts) => {
		if (id === poison) throw new Error('lock_timeout (injected by the poison preload)');
		return realRecompute(observerTipo, hostSection, id, userId, at, opts);
	};
}

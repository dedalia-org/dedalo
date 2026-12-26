/**
 * THE ANCILLARY PHASE AFTER A DOCKER IMAGE UPDATE (RDA-261, owner decision 2026-12-23).
 *
 *   bun scripts/ops/ancillary_phase.ts [--wait SECONDS]
 *
 * An image update has no update run, so nothing reconciled what the new release derives:
 * the tools registry, the search stores, the media rules. This is the door to the SAME
 * phase a run executes (src/core/update/run/ancillary.ts runAncillaryPhase, its whole
 * table) — never a second list of reconcilers.
 *
 * WHO CALLS IT. deploy/dedalo-image-update.sh, inside the healthy new container
 * (`docker compose exec`), after the pin moved and the health check went green; and again
 * by hand through `./deploy/dedalo-image-update.sh --ancillary`. Never call it alone on a
 * running installation: it is another process than the engine, whose in-memory tools
 * registry it cannot clear — the script restarts the engine afterwards.
 *
 * THE LOCK. It holds the UPDATE_RUN lock (run/lock.ts) for the whole phase, as every other
 * writer of these surfaces does. `--wait` is how long it waits for it: a phase whose script
 * was killed may still be working in this container.
 *
 * Exit codes: 0 done; 1 the phase failed (its sentence on stderr); 2 usage; 4 the lock
 * stayed held — nothing was run. A second run is harmless: every reconciler converges.
 *
 * Gate: test/unit/update_run_ancillary_native.test.ts.
 */

import { runAncillaryPhase } from '../../src/core/update/run/ancillary.ts';
import type { PhaseResult } from '../../src/core/update/run/executor.ts';
import { createRunJournal, type RunJournal, thisTree } from '../../src/core/update/run/journal.ts';
import { tryAcquireUpdateRunLock, type UpdateRunLock } from '../../src/core/update/run/lock.ts';
import { DEDALO_DATA_VERSION, formatVersion } from '../../src/core/update/version.ts';
import { registerCliWriteHooks } from '../lib/cli_write_hooks.ts';

export const EXIT_DONE = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_BUSY = 4;

const POLL_SECONDS = 5;

/** The effects a gate replaces. */
export interface AncillaryCliDeps {
	acquire: () => Promise<UpdateRunLock | null>;
	phase: (journal: RunJournal) => Promise<PhaseResult>;
	sleep: (seconds: number) => Promise<void>;
	out: (line: string) => void;
	err: (line: string) => void;
}

const PRODUCTION: AncillaryCliDeps = {
	acquire: tryAcquireUpdateRunLock,
	async phase(journal) {
		await registerCliWriteHooks();
		return await runAncillaryPhase(journal);
	},
	sleep: (seconds) => Bun.sleep(seconds * 1000),
	out: (line) => console.log(line),
	err: (line) => console.error(line),
};

/** `--wait SECONDS` (none: 0), or null when the arguments are anything else. */
function waitSeconds(argv: readonly string[]): number | null {
	if (argv.length === 0) return 0;
	const [flag, value = ''] = argv;
	return argv.length === 2 && flag === '--wait' && /^\d{1,6}$/.test(value) ? Number(value) : null;
}

/**
 * The run this phase belongs to, as the reconcilers read it: no ontology or data phase, as
 * an image update has none (so the observer mirrors are skipped, and say why). In memory
 * only: it is no update run, and no run door may ever find it.
 */
function imageUpdateJournal(): RunJournal {
	const { release } = thisTree();
	const data = formatVersion(DEDALO_DATA_VERSION);
	const here = { release, data, model: data };
	return createRunJournal({
		from: here,
		to: here,
		plan: [{ release, step: { kind: 'ancillary' } }],
	});
}

/** The lock, asked for until it is free or `wait` seconds have passed. */
async function lockWithin(wait: number, deps: AncillaryCliDeps): Promise<UpdateRunLock | null> {
	for (let waited = 0; ; waited += POLL_SECONDS) {
		const lock = await deps.acquire();
		if (lock !== null || waited >= wait) return lock;
		await deps.sleep(POLL_SECONDS);
	}
}

/** The phase's own words: what it did, or the sentence it failed with. */
function report(result: PhaseResult, deps: AncillaryCliDeps): number {
	if (result.outcome === 'ok') {
		deps.out(JSON.stringify(result.evidence));
		return EXIT_DONE;
	}
	deps.err(`ancillary_phase: ${String(result.evidence.summary ?? 'the phase failed')}`);
	return EXIT_FAILED;
}

export async function runAncillaryCli(
	argv: readonly string[],
	deps: AncillaryCliDeps = PRODUCTION,
): Promise<number> {
	const wait = waitSeconds(argv);
	if (wait === null) {
		deps.err('usage: ancillary_phase.ts [--wait SECONDS]');
		return EXIT_USAGE;
	}
	const lock = await lockWithin(wait, deps);
	if (lock === null) {
		deps.err(
			'ancillary_phase: an update run or another operation that rewrites the database holds the update lock',
		);
		return EXIT_BUSY;
	}
	try {
		return report(await deps.phase(imageUpdateJournal()), deps);
	} finally {
		await lock.release();
	}
}

if (import.meta.main) process.exit(await runAncillaryCli(Bun.argv.slice(2)));

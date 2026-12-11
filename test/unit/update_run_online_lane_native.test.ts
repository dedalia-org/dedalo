/**
 * R2-0/R2-3/R2-6 — THE ONLINE LANE THE BOOT GAVE UP TO A RUN, started by the REAL
 * production effects (production.ts productionRunEffects), the lane start planted
 * (ProductionSeams.startOnlineLane):
 *  - a boot-owning run that ended on the PREVIOUS tree (FAILED_PRE_SWAP,
 *    ROLLED_BACK_CODE) starts it exactly once (AB10 — the executor's call is
 *    optional, so only this leg proves production wires it);
 *  - the confirm path starts it once the sentinel is confirmed;
 *  - neither starts it once the process is shutting down (stopping(): the
 *    shutdown has already snapshotted the live online runs — a lane started
 *    after it would be cancelled by nobody).
 * Scratch dirs only: no database, no real sentinel, no real runs root.
 */

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodeUpdateSentinel } from '../../src/core/update/boot_confirm.ts';
import { DEDALO_ENGINE_VERSION } from '../../src/core/update/build_stamp.ts';
import { INSTALLED_DIGEST } from '../../src/core/update/install_stamp.ts';
import { createRunJournal, type RunJournal } from '../../src/core/update/run/journal.ts';
import { productionRunEffects } from '../../src/core/update/run/production.ts';
import type { RunState } from '../../src/core/update/run/states.ts';

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});
function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), 'dedalo_online_lane_'));
	roots.push(root);
	return root;
}

/** A run with a code phase (it owned the boot), ended in `state`. */
function runEnded(state: RunState): RunJournal {
	return {
		...createRunJournal({
			from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
			to: { release: DEDALO_ENGINE_VERSION, data: '7.0.0', model: '7.0.0' },
			plan: [{ release: DEDALO_ENGINE_VERSION, step: { kind: 'code' } }],
		}),
		state,
	};
}

/** The REAL production effects over scratch roots, the lane start counted. */
function effects(stopping: boolean, sentinelPath: string | null = null) {
	const lane = { started: 0 };
	const built = productionRunEffects(null, null, () => stopping, {
		runsRoot: scratch(),
		sentinelPath,
		startOnlineLane: () => {
			lane.started++;
		},
	});
	return { built, lane };
}

describe('the online lane the boot gave up to a run (AB10 production wiring, R2-6 shutdown)', () => {
	for (const state of ['FAILED_PRE_SWAP', 'ROLLED_BACK_CODE'] as const) {
		test(`${state} on the previous tree: the REAL effects start the lane exactly once — never while stopping`, () => {
			const live = effects(false);
			expect(live.built.onEndedOnPreviousTree).toBeDefined();
			live.built.onEndedOnPreviousTree?.(runEnded(state));
			expect(live.lane.started).toBe(1);
			const warn = spyOn(console, 'warn').mockImplementation(() => {});
			try {
				const stopping = effects(true);
				stopping.built.onEndedOnPreviousTree?.(runEnded(state));
				expect(stopping.lane.started).toBe(0);
			} finally {
				warn.mockRestore();
			}
		});
	}

	test('the confirm path starts the lane once the sentinel is confirmed — never while stopping', async () => {
		const plant = () => {
			const path = join(scratch(), 'last_code_update.json');
			const sentinel: CodeUpdateSentinel = {
				version: DEDALO_ENGINE_VERSION,
				previousVersion: '7.0.1',
				updateMode: 'tree_swap',
				stamp: '20261211T000000Z',
				backupDir: '/nonexistent/backup',
				...(INSTALLED_DIGEST === null ? {} : { installDigest: INSTALLED_DIGEST }),
				status: 'pending',
				rollback_attempted: false,
			};
			writeFileSync(path, JSON.stringify(sentinel));
			return path;
		};
		const quiet = [spyOn(console, 'log'), spyOn(console, 'warn')];
		for (const spy of quiet) spy.mockImplementation(() => {});
		try {
			const live = effects(false, plant());
			await live.built.confirm(runEnded('VERIFIED'));
			expect(live.lane.started).toBe(1);
			const stopping = effects(true, plant());
			await stopping.built.confirm(runEnded('VERIFIED'));
			expect(stopping.lane.started).toBe(0);
		} finally {
			for (const spy of quiet) spy.mockRestore();
		}
	});
});

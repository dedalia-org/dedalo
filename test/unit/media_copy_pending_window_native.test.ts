/**
 * RCY-097 / RCX-064 — A COPY ROUND'S RUNTIME RECORD IS BOUNDED BY A WINDOW, NEVER BY THE
 * PLAN (media_copy_apply.ts header, step 1). The round used to record EVERY withdrawn
 * marker and EVERY `plan.del` path into the ONE shared runtime file before its first
 * agent call: past RUNTIME_MAX_BYTES (~160k paths) every run threw `too_large` at that
 * record, the plan recomputed identically each period, and the host never converged —
 * no put, no delete, forever.
 *
 * The outcome is measured on the REAL runtime file (runtime.ts through the atomic JSON
 * kernel, in a declared scratch publication-hosts base) against a fake agent holding more
 * stale files than the whole file may weigh: the round must converge in one pass, and
 * the file must never grow past a window's worth of pending deletions.
 *
 * WRITES: a declared scratch publication-hosts base (removed after). No database.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { statSync } from 'node:fs';
import {
	RUNTIME_MAX_BYTES,
	runtimePath,
	updateHostRuntime,
} from '../../src/core/publication_host/runtime.ts';
import {
	agentMarkerPath,
	applyCopyWith,
	type CopyDeps,
	deletionWindows,
	MEDIA_COPY_PENDING_WINDOW_BYTES,
	pendingWeight,
	withdrawNowWith,
} from '../../src/diffusion/targets/mediastore/media_copy_apply.ts';
import {
	imageQuality,
	mediaPath,
	newWorld,
	planFrom,
	worldDeps,
} from '../helpers/media_copy_world.ts';
import { useScratchPublicationHostsBase } from '../helpers/publication_host_fixtures.ts';

let scratch: { base: string; dispose: () => void };
let logSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
	scratch = useScratchPublicationHostsBase();
	logSpy = spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	logSpy.mockRestore();
	scratch.dispose();
});

/** A stale agent path ~230 bytes long: fewer of them overflow the runtime file. */
function longPath(id: number): string {
	return `${imageQuality()}/0/${'d'.repeat(180)}/test99_test3_${id}.jpg`;
}

describe('deletionWindows — charged before anything is recorded', () => {
	test('markers first (a key never shares a later window than a path), order kept, every window within the budget; an oversized path gets its own window', () => {
		const keys = ['test3_1', 'test3_2', 'test3_3'];
		const paths = ['a/1.jpg', 'a/2.jpg', 'b'.repeat(500), 'a/3.jpg'];
		const budget = pendingWeight(agentMarkerPath('test3_1')) * 2 + 1;
		const windows = deletionWindows(keys, paths, budget);
		expect(windows.flatMap((window) => window.keys)).toEqual(keys);
		expect(windows.flatMap((window) => window.paths)).toEqual(paths);
		// every key's window comes no later than the first path's (a window unmarks before it deletes)
		const lastKeyWindow = windows.map((window) => window.keys.length > 0).lastIndexOf(true);
		const firstPathWindow = windows.findIndex((window) => window.paths.length > 0);
		expect(lastKeyWindow).toBeLessThanOrEqual(firstPathWindow);
		for (const window of windows) {
			const weight = [...window.keys.map(agentMarkerPath), ...window.paths]
				.map(pendingWeight)
				.reduce((sum, w) => sum + w, 0);
			const oversizedAlone = window.keys.length + window.paths.length === 1;
			expect(weight <= budget || oversizedAlone).toBe(true);
		}
		expect(windows.some((window) => window.paths[0] === 'b'.repeat(500))).toBe(true);
		expect(deletionWindows([], [])).toEqual([]);
	});

	test('the window is a fraction of the ONE shared runtime file', () => {
		expect(MEDIA_COPY_PENDING_WINDOW_BYTES).toBeLessThanOrEqual(RUNTIME_MAX_BYTES / 4);
		expect(MEDIA_COPY_PENDING_WINDOW_BYTES).toBeGreaterThan(0);
	});
});

describe('a deletion set heavier than the runtime file converges in ONE round', () => {
	test('stale files past RUNTIME_MAX_BYTES: the round deletes them all, the file stays bounded by a window', async () => {
		const world = newWorld();
		let weight = 0;
		let id = 1;
		while (weight <= RUNTIME_MAX_BYTES * 1.25) {
			const path = longPath(id++);
			world.agentFiles.set(path, 'x');
			weight += pendingWeight(path);
		}
		const stale = world.agentFiles.size;
		let largestFile = 0;
		const fake = worldDeps(world);
		const deps: CopyDeps = {
			...fake,
			updateRuntime: async (host, fn) => {
				const next = await updateHostRuntime(host, (cur) => ({
					...cur,
					media_copy: fn(cur.media_copy),
				}));
				largestFile = Math.max(largestFile, statSync(runtimePath()).size);
				return next.media_copy;
			},
		};
		const plan = planFrom(world);
		expect(plan.del).toHaveLength(stale);

		const report = await applyCopyWith(deps, 'pub1', plan);
		expect(report).toMatchObject({
			state: 'ok',
			error: null,
			deleted: stale,
			pending_deletions: 0,
		});
		expect(world.agentFiles.size).toBe(0);
		expect(largestFile).toBeLessThanOrEqual(MEDIA_COPY_PENDING_WINDOW_BYTES + 64 * 1024);
	}, 120_000);
});

/** A marker key ~200 bytes long: fewer of them overflow the runtime file. */
function longKey(id: number): string {
	return `test3_${'9'.repeat(190)}${id}`;
}

/** Keys whose pending markers weigh more than the whole runtime file, all held by the agent. */
function heldKeysPastTheFile(world: ReturnType<typeof newWorld>): string[] {
	const keys: string[] = [];
	let weight = 0;
	for (let id = 1; weight <= RUNTIME_MAX_BYTES * 1.25; id++) {
		const key = longKey(id);
		keys.push(key);
		world.agentMarkers.add(key);
		weight += pendingWeight(agentMarkerPath(key));
	}
	return keys;
}

/** The world's deps on the REAL runtime file, recording the largest file size seen. */
function realRuntimeDeps(world: ReturnType<typeof newWorld>): {
	deps: CopyDeps;
	largest: () => number;
} {
	let largestFile = 0;
	const deps: CopyDeps = {
		...worldDeps(world),
		updateRuntime: async (host, fn) => {
			const next = await updateHostRuntime(host, (cur) => ({
				...cur,
				media_copy: fn(cur.media_copy),
			}));
			largestFile = Math.max(largestFile, statSync(runtimePath()).size);
			return next.media_copy;
		},
	};
	return { deps, largest: () => largestFile };
}

describe('RCY-097 rest: the withdrawals outside a planned window are windowed too', () => {
	test('withdrawNowWith: one flush heavier than the runtime file withdraws EVERY key, the file stays bounded by a window', async () => {
		const world = newWorld();
		const keys = heldKeysPastTheFile(world);
		const { deps, largest } = realRuntimeDeps(world);
		await withdrawNowWith({ ...deps, takesCopy: async () => true }, 'pub1', keys);
		expect(world.agentMarkers.size).toBe(0);
		expect(world.calls.filter((call) => call.endsWith(' false'))).toHaveLength(keys.length);
		expect(largest()).toBeLessThanOrEqual(MEDIA_COPY_PENDING_WINDOW_BYTES + 64 * 1024);
	}, 120_000);

	test('pre-empt: a mass unpublish drained during a round withdraws EVERY key and the round converges, the file bounded by a window', async () => {
		const world = newWorld();
		const plan = planFrom(world); // planned before the unpublish: nothing for the plan itself
		expect(plan.mark).toEqual([]);
		const keys = heldKeysPastTheFile(world);
		const { deps, largest } = realRuntimeDeps(world);
		let drained = false;
		const report = await applyCopyWith(deps, 'pub1', plan, {
			takeWithdrawn: () => {
				if (drained) return [];
				drained = true;
				return keys;
			},
		});
		expect(drained).toBe(true);
		expect(report).toMatchObject({ state: 'ok', error: null, pending_deletions: 0 });
		expect(report.withdrawn).toBe(keys.length);
		expect(world.agentMarkers.size).toBe(0);
		expect(largest()).toBeLessThanOrEqual(MEDIA_COPY_PENDING_WINDOW_BYTES + 64 * 1024);
	}, 120_000);
});

describe('RCZ-164: what a round LEAVES pending is bounded too', () => {
	test('files the agent cannot delete: the record stops at two windows, the puts still run, a second round does not grow it', async () => {
		const world = newWorld();
		let weight = 0;
		for (let id = 1; weight <= RUNTIME_MAX_BYTES * 1.25; id++) {
			const path = longPath(id);
			world.agentFiles.set(path, 'x');
			world.undeletable.add(path); // EACCES on every one: an rsync'd seed, a read-only remount
			weight += pendingWeight(path);
		}
		const fresh = mediaPath('test3_7');
		world.local.set(fresh, { bytes: 'jpeg', mtimeMs: 1 });
		world.published.add('test3_7');
		const { deps, largest } = realRuntimeDeps(world);
		const bound = 2 * MEDIA_COPY_PENDING_WINDOW_BYTES + 64 * 1024;

		const first = await applyCopyWith(deps, 'pub1', planFrom(world));
		// the round settles DELETE_FAILED — never too_large, never a round stopped at a window
		expect(first.error).toBe('delete_failed');
		expect(first.delete_failed).toBeGreaterThan(0);
		expect(first.deferred).toBeGreaterThan(0); // the windows past the bound wait
		expect(world.agentFiles.has(fresh)).toBe(true); // newly published media still reached the host
		expect(largest()).toBeLessThanOrEqual(bound);

		// the second round RE-SENDS what is pending (no weight added) and records nothing new
		const second = await applyCopyWith(deps, 'pub1', planFrom(world));
		expect(second.error).toBe('delete_failed');
		expect(second.delete_failed).toBe(first.delete_failed);
		expect(largest()).toBeLessThanOrEqual(bound);

		// the host fixed (permissions, a remount): the stuck files go, the round moves on
		world.undeletable.clear();
		const third = await applyCopyWith(deps, 'pub1', planFrom(world));
		expect(third.error).toBeNull();
		expect(third.deleted).toBeGreaterThanOrEqual(first.delete_failed);
		expect(largest()).toBeLessThanOrEqual(bound);
	}, 120_000);
});

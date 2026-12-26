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
	hostRuntimePath,
	RUNTIME_MAX_BYTES,
	runtimeDir,
	updateHostRuntime,
} from '../../src/core/publication_host/runtime.ts';
import {
	agentMarkerPath,
	applyCopyWith,
	type CopyDeps,
	deletionWindows,
	MEDIA_COPY_PENDING_WINDOW_BYTES,
	PENDING_DELETIONS_MAX_WEIGHT,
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

	test("the window is a fraction of a host's own runtime file", () => {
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
				largestFile = Math.max(largestFile, statSync(hostRuntimePath(runtimeDir(), host)).size);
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
			largestFile = Math.max(largestFile, statSync(hostRuntimePath(runtimeDir(), host)).size);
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
	test('RDA-535: more than a window of undeletable files never keeps a newly withdrawn file on the host', async () => {
		const world = newWorld();
		let weight = 0;
		let id = 1;
		for (; weight <= MEDIA_COPY_PENDING_WINDOW_BYTES * 1.5; id++) {
			const path = longPath(id);
			world.agentFiles.set(path, 'x');
			world.undeletable.add(path);
			weight += pendingWeight(path);
		}
		const { deps } = realRuntimeDeps(world);
		const first = await applyCopyWith(deps, 'pub1', planFrom(world));
		expect(first.error).toBe('delete_failed'); // the debt stands before the withdrawal
		const withdrawn = longPath(id);
		world.agentFiles.set(withdrawn, 'x');
		await applyCopyWith(deps, 'pub1', planFrom(world));
		expect(world.agentFiles.has(withdrawn)).toBe(false);
		expect(world.agentFiles.size).toBe(world.undeletable.size);
	}, 120_000);

	test('files the agent cannot delete: the record stops at the host’s own bound, the puts still run, a second round does not grow it', async () => {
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
		const bound = PENDING_DELETIONS_MAX_WEIGHT + 64 * 1024;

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

// ── RCZ-164 (owner ruling 2026-12-18): one pending-deletions store PER HOST ──

/** A stale pending path of a fixed length (so every entry encodes to the same bytes). */
function stalePending(id: number): string {
	return `${imageQuality()}/0/${'s'.repeat(200)}/test99_test3_${10_000_000 + id}.jpg`;
}

function pendingOf(count: number): { path: string; since: string }[] {
	return Array.from({ length: count }, (_, i) => ({
		path: stalePending(i),
		since: '2026-12-01T00:00:00.000Z',
	}));
}

async function writePending(host: string, count: number): Promise<number> {
	await updateHostRuntime(host, (cur) => ({
		...cur,
		media_copy: { ...cur.media_copy, pending_deletions: pendingOf(count) },
	}));
	return statSync(hostRuntimePath(runtimeDir(), host)).size;
}

/** `host`'s runtime file filled with stale pending deletions to within `slack` bytes of its bound. */
async function fillToTheBrim(host: string, slack: number): Promise<void> {
	const one = await writePending(host, 1);
	const per = (await writePending(host, 2)) - one;
	const count = Math.floor((RUNTIME_MAX_BYTES - slack - (one - per)) / per);
	const size = await writePending(host, count);
	expect(size).toBeLessThanOrEqual(RUNTIME_MAX_BYTES - slack);
	expect(size).toBeGreaterThan(RUNTIME_MAX_BYTES - slack - per);
}

/** A host's pending record weighing just past its own bound, its file far under RUNTIME_MAX_BYTES. */
async function fillPastOwnBound(host: string): Promise<void> {
	const per = pendingWeight(stalePending(0));
	await writePending(host, Math.ceil(PENDING_DELETIONS_MAX_WEIGHT / per) + 1);
	expect(statSync(hostRuntimePath(runtimeDir(), host)).size).toBeLessThan(
		RUNTIME_MAX_BYTES - 64 * 1024,
	);
}

/** A world with one unpublished marker on the agent (a withdrawal) and one published file to put. */
function withdrawAndPutWorld(): { world: ReturnType<typeof newWorld>; fresh: string } {
	const world = newWorld();
	world.agentMarkers.add('test3_9'); // unpublished: the plan withdraws it
	const fresh = mediaPath('test3_7');
	world.local.set(fresh, { bytes: 'jpeg', mtimeMs: 1 });
	world.published.add('test3_7');
	return { world, fresh };
}

describe('RCZ-164: a host past its OWN bound waits alone — its withdrawals deferred, its grants and puts still run, other hosts untouched', () => {
	test('the bound is a host file less one window', () => {
		expect(PENDING_DELETIONS_MAX_WEIGHT).toBe(RUNTIME_MAX_BYTES - MEDIA_COPY_PENDING_WINDOW_BYTES);
	});

	for (const [label, fill] of [
		['its runtime file at the brim', (host: string) => fillToTheBrim(host, 200)],
		['its pending record past its own weight bound', fillPastOwnBound],
	] as const) {
		test(`planned round, ${label}: the new withdrawal is not sent (deferred), the put lands, the round settles pending`, async () => {
			await fill('pub1');
			const { world, fresh } = withdrawAndPutWorld();
			const { deps } = realRuntimeDeps(world);
			const report = await applyCopyWith(deps, 'pub1', planFrom(world));
			expect(report.error).toBeNull();
			expect(report.state).toBe('pending');
			expect(report.deferred).toBeGreaterThan(0);
			expect(world.agentFiles.has(fresh)).toBe(true); // the put still ran
			expect(world.agentMarkers.has('test3_7')).toBe(true); // the grant still ran
			expect(world.agentMarkers.has('test3_9')).toBe(true); // never sent unrecorded
			expect(world.calls.filter((call) => call.includes('test3_9'))).toEqual([]);
		}, 120_000);
	}

	test('pre-empt at the brim: the drained withdrawal waits for the queued run, the round still puts', async () => {
		await fillToTheBrim('pub1', 200);
		const { world, fresh } = withdrawAndPutWorld();
		// the debt is real: undeletable files the agent still holds, so the round's verify keeps it
		const debt = (await updateHostRuntime('pub1', (cur) => cur)).media_copy.pending_deletions;
		for (const { path } of debt) {
			world.agentFiles.set(path, 'x');
			world.undeletable.add(path);
		}
		world.agentMarkers.delete('test3_9');
		const plan = planFrom(world);
		world.agentMarkers.add('test3_9');
		const { deps } = realRuntimeDeps(world);
		let drained = false;
		const report = await applyCopyWith(deps, 'pub1', plan, {
			takeWithdrawn: () => {
				if (drained) return [];
				drained = true;
				return ['test3_9'];
			},
		});
		expect(drained).toBe(true);
		expect(report.error).toBe('delete_failed'); // the debt, re-sent and still refused
		expect(report.deferred).toBeGreaterThan(0);
		expect(world.agentFiles.has(fresh)).toBe(true);
		expect(world.agentMarkers.has('test3_9')).toBe(true);
	}, 120_000);

	test('withdraw-now at the brim: nothing unrecorded is sent and nothing throws (the queued run withdraws it)', async () => {
		await fillToTheBrim('pub1', 200);
		const { world } = withdrawAndPutWorld();
		const { deps } = realRuntimeDeps(world);
		// answers what it SENT (the stray-marker count of a reconcile), never what it was handed
		expect(
			await withdrawNowWith({ ...deps, takesCopy: async () => true }, 'pub1', ['test3_9']),
		).toBe(0);
		expect(world.agentMarkers.has('test3_9')).toBe(true);
		expect(world.calls.filter((call) => call.includes('test3_9'))).toEqual([]);
	}, 120_000);

	test('withdraw-now past the bound: an ALREADY-pending withdrawal is re-sent, only the new one waits — the answer counts the sent', async () => {
		await fillPastOwnBound('pub1');
		await updateHostRuntime('pub1', (cur) => ({
			...cur,
			media_copy: {
				...cur.media_copy,
				pending_deletions: [
					...cur.media_copy.pending_deletions,
					{ path: agentMarkerPath('test3_8'), since: '2026-12-01T00:00:00.000Z' },
				],
			},
		}));
		const { world } = withdrawAndPutWorld();
		world.agentMarkers.add('test3_8');
		const { deps } = realRuntimeDeps(world);
		const sent = await withdrawNowWith({ ...deps, takesCopy: async () => true }, 'pub1', [
			'test3_8',
			'test3_9',
		]);
		expect(sent).toBe(1);
		expect(world.agentMarkers.has('test3_8')).toBe(false); // known: re-sent
		expect(world.agentMarkers.has('test3_9')).toBe(true); // new: waits
	}, 120_000);

	test('past its own bound a held-back key keeps its files too: unmark before delete holds in a mixed window', async () => {
		await fillPastOwnBound('pub1');
		const { world } = withdrawAndPutWorld(); // test3_9: unpublished, marker held (new)
		const file = mediaPath('test3_9');
		world.agentFiles.set(file, 'x'); // its file: already pending from an earlier round
		await updateHostRuntime('pub1', (cur) => ({
			...cur,
			media_copy: {
				...cur.media_copy,
				pending_deletions: [
					...cur.media_copy.pending_deletions,
					{ path: file, since: new Date(world.clock.t).toISOString() },
				],
			},
		}));
		const plan = planFrom(world);
		expect(plan.del).toContain(file);
		const { deps } = realRuntimeDeps(world);
		const report = await applyCopyWith(deps, 'pub1', plan);
		expect(report.deferred).toBeGreaterThan(0);
		expect(world.agentMarkers.has('test3_9')).toBe(true);
		expect(world.agentFiles.has(file)).toBe(true); // never deleted while its marker stands
	}, 120_000);

	test('past its own bound only the GROWTH waits: the already-pending withdrawals are re-sent, so a fixed agent drains the debt and the new one goes next round', async () => {
		const world = newWorld();
		const fresh = longKey(0);
		world.agentMarkers.add(fresh); // a new unpublish, first in the plan's order: window 0
		const per = pendingWeight(agentMarkerPath(longKey(1)));
		const debt: { path: string; since: string }[] = [];
		for (let id = 1; id <= Math.ceil(PENDING_DELETIONS_MAX_WEIGHT / per) + 1; id++) {
			world.agentMarkers.add(longKey(id)); // the agent refused these before; it is fixed now
			debt.push({
				path: agentMarkerPath(longKey(id)),
				since: new Date(world.clock.t).toISOString(),
			});
		}
		await updateHostRuntime('pub1', (cur) => ({
			...cur,
			media_copy: { ...cur.media_copy, pending_deletions: debt },
		}));
		const plan = planFrom(world);
		const withdrawn = plan.mark.filter((mark) => !mark.published).map((mark) => mark.key);
		const [first, second] = deletionWindows(withdrawn, []);
		expect(first?.keys).toContain(fresh); // known and new mixed in window 0
		expect(second?.keys.length ?? 0).toBeGreaterThan(0);
		const { deps } = realRuntimeDeps(world);

		const round1 = await applyCopyWith(deps, 'pub1', plan);
		expect(round1.deferred).toBeGreaterThan(0);
		expect(round1.withdrawn).toBe((first?.keys.length ?? 0) - 1); // window 0's known, re-sent
		expect(world.agentMarkers.has(fresh)).toBe(true); // the growth waited

		const round2 = await applyCopyWith(deps, 'pub1', planFrom(world));
		expect(round2).toMatchObject({ state: 'ok', error: null, deferred: 0, pending_deletions: 0 });
		expect(world.agentMarkers.size).toBe(0);
	}, 180_000);

	test('another host converges while pub1 is at its brim: its own file, its own bound', async () => {
		await fillToTheBrim('pub1', 200);
		const { world, fresh } = withdrawAndPutWorld();
		const { deps } = realRuntimeDeps(world);
		const report = await applyCopyWith(deps, 'pub2', planFrom(world));
		expect(report).toMatchObject({ state: 'ok', error: null, deferred: 0, pending_deletions: 0 });
		expect(world.agentFiles.has(fresh)).toBe(true);
		expect(world.agentMarkers.has('test3_9')).toBe(false); // withdrawn
		await updateHostRuntime('pub2', (cur) => cur); // and a plain write of pub2 is never refused
	}, 120_000);
});

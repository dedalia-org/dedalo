/**
 * P2-17 — a post-restore apply step never applies on top of a dependency that did not
 * complete.
 *
 * THE FINDING. `media_copy` (apply) pushes `pub/` to every copy-mode publication host; `pub/`
 * is what `media_index` (apply, just before it) re-derives. The plan ran media_copy's apply
 * even when media_index had THROWN or left its repair owed (its fence deferred, drift above
 * applied) — so the hosts received the pre-restore `pub/`, and the report read the copy as
 * done.
 *
 * SITUATION. The registry door `runReconcile` is replaced for each test (spyOn) by a scripted
 * outcome per step, so the plan's own decision is observed without touching a media store;
 * the steps are named `dep` / `follower` in a plan seam, and the real plan is read for its
 * declared edges.
 *
 * ASSERTED
 *   D1 a dependency that THREW: the follower runs dry, is `deferred` and `held`;
 *   D2 a dependency that left drift unapplied: same;
 *   D2b a dependency that could not judge something (drift 0): same; a dry step that could
 *      not is held too;
 *   D3 a dependency whose apply was deferred by its owner (drift 0): same;
 *   D3b a dependency whose apply its owner refused; D3c a dependency that had not run before
 *      its follower (listed after it) — the follower runs dry, deferred by it;
 *   D4 a dependency that completed: the follower applies;
 *   D5 the real plan: media_copy depends on media_index, and every declared dependency is an
 *      EARLIER apply step of the plan (a dependency after its follower is never complete).
 */

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { POST_RESTORE_PLAN, runPostRestore } from '../../src/core/reconcile/post_restore.ts';
import type { ReconcileReport } from '../../src/core/reconcile/registry.ts';
import * as registry from '../../src/core/reconcile/registry.ts';

const PLAN = [
	{ name: 'dep', apply: true, why: 'gate' },
	{ name: 'follower', apply: true, dependsOn: ['dep'], why: 'gate' },
] as const;

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
	for (const spied of spies.splice(0)) spied.mockRestore();
});

/** Script the registry: `dep` answers `depOutcome`; every run is recorded with its mode. */
function scriptRegistry(depOutcome: ReconcileReport | Error): { name: string; apply: boolean }[] {
	const runs: { name: string; apply: boolean }[] = [];
	const spied = spyOn(registry, 'runReconcile').mockImplementation(async (name, options) => {
		runs.push({ name, apply: options.apply });
		if (name === 'dep' && depOutcome instanceof Error) throw depOutcome;
		const report = name === 'dep' ? (depOutcome as ReconcileReport) : clean(options.apply ? 1 : 0);
		return { report, record: {} as Awaited<ReturnType<typeof registry.runReconcile>>['record'] };
	});
	spies.push(spied);
	return runs;
}

function clean(applied: number): ReconcileReport {
	return { drift: 1, applied, unjudged: {}, detail: {} };
}

describe('P2-17 — post-restore dependency gate', () => {
	test('D1 a dependency that threw: the follower runs dry, deferred and held', async () => {
		const runs = scriptRegistry(new DedaloError('internal.invariant', { message: 'planted' }));
		const report = await runPostRestore({ plan: PLAN });
		expect(runs).toEqual([
			{ name: 'dep', apply: true },
			{ name: 'follower', apply: false },
		]);
		expect(report.failed).toEqual(['dep']);
		expect(report.deferred).toEqual(['follower']);
		expect(report.held).toContain('follower');
		expect(report.steps[1]?.deferredBy).toBe('dep');
	});

	test('D2 a dependency that left drift unapplied: the follower runs dry', async () => {
		const runs = scriptRegistry({ drift: 3, applied: 1, unjudged: {}, detail: {} });
		const report = await runPostRestore({ plan: PLAN });
		expect(runs[1]).toEqual({ name: 'follower', apply: false });
		expect(report.deferred).toEqual(['follower']);
		expect(report.held).toEqual(['dep', 'follower']);
	});

	test('D2b drift 0 with something not judged is not complete, applied or dry', async () => {
		const unread = { drift: 0, applied: 0, unjudged: { unreadable: 1 }, detail: {} };
		const runs = scriptRegistry(unread);
		const report = await runPostRestore({ plan: PLAN });
		expect(runs[1]).toEqual({ name: 'follower', apply: false });
		expect(report.held).toEqual(['dep', 'follower']);

		const dry = await runPostRestore({ plan: [{ name: 'dep', apply: false, why: 'gate' }] });
		expect(dry.held).toEqual(['dep']);
	});

	test('D3 a dependency whose apply its owner deferred: the follower runs dry', async () => {
		const runs = scriptRegistry({
			drift: 0,
			applied: 0,
			unjudged: {},
			detail: {},
			deferred: { reason: 'fence held' },
		});
		const report = await runPostRestore({ plan: PLAN });
		expect(runs[1]).toEqual({ name: 'follower', apply: false });
		expect(report.deferred).toEqual(['follower']);
	});

	test('D3b a dependency whose apply its owner refused: the follower runs dry', async () => {
		const runs = scriptRegistry({
			drift: 0,
			applied: 0,
			unjudged: {},
			detail: {},
			refused: { reason: 'owner refused' },
		});
		const report = await runPostRestore({ plan: PLAN });
		expect(runs[1]).toEqual({ name: 'follower', apply: false });
		expect(report.deferred).toEqual(['follower']);
		expect(report.steps[1]?.deferredBy).toBe('dep');
	});

	test('D3c a dependency that did not run before its follower: the follower runs dry', async () => {
		const runs = scriptRegistry({ drift: 2, applied: 2, unjudged: {}, detail: {} });
		// the dependency is listed AFTER its follower — at the follower it has not run
		const report = await runPostRestore({ plan: [PLAN[1], PLAN[0]] });
		expect(runs).toEqual([
			{ name: 'follower', apply: false },
			{ name: 'dep', apply: true },
		]);
		expect(report.deferred).toEqual(['follower']);
		expect(report.steps[0]?.deferredBy).toBe('dep');
	});

	test('D4 a dependency that completed: the follower applies', async () => {
		const runs = scriptRegistry({ drift: 2, applied: 2, unjudged: {}, detail: {} });
		const report = await runPostRestore({ plan: PLAN });
		expect(runs).toEqual([
			{ name: 'dep', apply: true },
			{ name: 'follower', apply: true },
		]);
		expect(report.deferred).toEqual([]);
		expect(report.held).toEqual([]);
		expect(report.steps[1]?.deferredBy).toBeNull();
	});

	test('D5 the real plan: media_copy follows media_index; every dependency is an earlier apply step', () => {
		const copy = POST_RESTORE_PLAN.find((step) => step.name === 'media_copy');
		expect(copy?.dependsOn).toEqual(['media_index']);
		const edges = POST_RESTORE_PLAN.flatMap((step, index) =>
			(step.dependsOn ?? []).map((name) => ({ step: step.name, name, index })),
		);
		// The floor: the plan declares at least the one edge this row is about.
		expect(edges.length).toBeGreaterThan(0);
		for (const edge of edges) {
			const at = POST_RESTORE_PLAN.findIndex((step) => step.name === edge.name);
			expect(at, `${edge.step} depends on ${edge.name}: an earlier step`).toBeGreaterThanOrEqual(0);
			expect(at).toBeLessThan(edge.index);
			expect(POST_RESTORE_PLAN[at]?.apply, `${edge.name} must be an apply step`).toBe(true);
		}
	});
});

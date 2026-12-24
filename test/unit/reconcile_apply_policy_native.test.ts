/**
 * WHO MAY APPLY A RECONCILE IS DECLARED IN THE REGISTRY (cross-ops:r1, review finding
 * "run_reconcile gained perm.denied refusals (applyRootOnly facet, publication_apis
 * apply) with no wire_contract amendment and no row flag, so the client's APPLY button
 * sends users to no_access_page").
 *
 * Two refusals lived where no door could see them: `applyRootOnly` was read by the
 * widget alone, and publication_apis refused every apply from INSIDE its `run()` —
 * so the listing offered an APPLY that could never succeed, and the refusal came back
 * as `perm.denied` (the client's full no-access treatment). The registry now owns the
 * whole policy:
 *  - `applyRefused` — a reason-required facet: an apply is never offered through the
 *    registry's doors. `runReconcile` refuses it BEFORE `run` with `request.invalid`
 *    (a caller asking a door for what it never offers — a toast on the client, never
 *    the no-access page), and nothing is recorded: nothing ran;
 *  - `applyPolicyOf` — the ONE derivation (`'admin' | 'root' | 'refused'`) every door
 *    publishes, so a client never renders a button the server will refuse.
 *
 * LEGS (P1-P6, P8: pure + the live catalog, no store is touched, runs are stubs):
 *  P1 the facet contract: a reason is required; `applyRefused` excludes
 *     `applyRootOnly` and `autoApply` (both describe an apply that runs).
 *  P2 the derivation, and the live catalog: media_copy is `'root'`.
 *  P3 `runReconcile` refuses an apply of an `applyRefused` definition before its
 *     run, records nothing, and still runs it dry.
 *  P4 THE WIRE ROW (WC-2026-09-03 addendum 2026-10-21): every reconcile_status row
 *     carries `apply` / `apply_reason` / `can_apply` for ITS viewer — publication_apis
 *     is `'refused'` for root too; media_copy is applicable by root alone; an ordinary
 *     reconcile by any global admin. The client renders APPLY from `can_apply` alone.
 *  P5 THE REFUSAL OFF THE PAGE: root's APPLY of publication_apis through the widget
 *     door is `request.invalid` — never a `perm.*` code (the client's no-access page)
 *     — and nothing runs, nothing is recorded.
 *  P6 "the two stores agree" only when everything was judged, whatever name or shape the
 *     definition gives the units it could not judge (RDA-1167).
 *  P7 EVERY scoped definition, run dry through the widget with a scope that names nothing:
 *     never "agree", never "Unknown reconcile" (RDA-1167, RDA-1479). Reads the suite DB.
 *  P8 the dry-run advice follows the apply policy (RDA-1002).
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import { runMessage } from '../../src/core/area_maintenance/run_message.ts';
import {
	type ReconcileStatusRow,
	widget as reconcileStatusWidget,
} from '../../src/core/area_maintenance/widgets/reconcile_status.ts';
import { deleteDdOntologyNode, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { registerAllReconciles } from '../../src/core/reconcile/catalog.ts';
import {
	applyPolicyOf,
	applyPolicyReason,
	getReconcile,
	lastReconcileRun,
	type ReconcileDefinition,
	runReconcile,
	validateDefinition,
} from '../../src/core/reconcile/registry.ts';
import { type Principal, SUPERUSER_ID } from '../../src/core/security/permissions.ts';

const ADMIN = { isGlobalAdmin: true, userId: 7 } as unknown as Principal;
const ROOT = { isGlobalAdmin: true, userId: SUPERUSER_ID } as unknown as Principal;

async function rowsFor(principal: Principal): Promise<Map<string, ReconcileStatusRow>> {
	const value = (await reconcileStatusWidget.getValue?.({}, principal)) as {
		data: { reconciles: ReconcileStatusRow[] };
	};
	return new Map(value.data.reconciles.map((row) => [row.name, row]));
}

const REASON = 'pushing code to a public machine has its own root-only door (a test reason)';

/** A complete definition under a registered name (validateDefinition checks the name). */
function definition(facets: Partial<ReconcileDefinition>): ReconcileDefinition {
	return {
		name: 'publication_apis',
		stores: ['store a', 'store b'],
		description: 'a test definition',
		scopeLabel: null,
		schedule: 'operator',
		sources: ['src/core/reconcile/registry.ts'],
		run: async () => ({ drift: 0, applied: 0, detail: {} }),
		...facets,
	};
}

beforeAll(async () => {
	await registerAllReconciles();
});

describe('reconcile apply policy', () => {
	test('P1 applyRefused needs a reason and excludes applyRootOnly / autoApply', () => {
		expect(() =>
			validateDefinition(definition({ applyRefused: { reason: REASON } })),
		).not.toThrow();
		expect(() => validateDefinition(definition({ applyRefused: { reason: '  ' } }))).toThrow(
			/applyRefused needs a reason/,
		);
		for (const other of [
			{ applyRootOnly: { reason: REASON } },
			{ autoApply: { reason: REASON } },
		] as Partial<ReconcileDefinition>[]) {
			expect(() =>
				validateDefinition(definition({ applyRefused: { reason: REASON }, ...other })),
			).toThrow(/applyRefused excludes applyRootOnly and autoApply/);
		}
	});

	test('P2 applyPolicyOf: refused > root > admin, with the declared reason; media_copy is root-only', () => {
		expect(applyPolicyOf(definition({}))).toBe('admin');
		expect(applyPolicyReason(definition({}))).toBeNull();
		expect(applyPolicyOf(definition({ applyRootOnly: { reason: REASON } }))).toBe('root');
		expect(applyPolicyOf(definition({ applyRefused: { reason: REASON } }))).toBe('refused');
		expect(applyPolicyReason(definition({ applyRefused: { reason: REASON } }))).toBe(REASON);
		const mediaCopy = getReconcile('media_copy');
		expect(mediaCopy, 'media_copy is not registered').not.toBeNull();
		expect(applyPolicyOf(mediaCopy as ReconcileDefinition)).toBe('root');
	});

	test('P3 runReconcile refuses an applyRefused APPLY before its run (request.invalid), records nothing, still runs dry', async () => {
		// A live registered definition, its facet and run swapped for the test's and put back:
		// the registry's guard is what is measured, not any owner's run().
		const live = getReconcile('counters_media') as ReconcileDefinition;
		expect(live, 'counters_media is not registered').not.toBeNull();
		const original = { run: live.run, applyRefused: live.applyRefused };
		const calls: boolean[] = [];
		const mutable = live as { -readonly [K in keyof ReconcileDefinition]: ReconcileDefinition[K] };
		mutable.applyRefused = { reason: REASON };
		mutable.run = async ({ apply }) => {
			calls.push(apply);
			return { drift: 0, applied: 0, detail: {} };
		};
		try {
			const before = lastReconcileRun('counters_media');
			await expect(runReconcile('counters_media', { apply: true })).rejects.toMatchObject({
				code: 'request.invalid',
			});
			expect(calls.length, 'the refused apply reached run()').toBe(0);
			expect(lastReconcileRun('counters_media'), 'a refusal is not a run').toBe(before);
			const dry = await runReconcile('counters_media', { apply: false });
			expect(dry.record).toMatchObject({ apply: false, error: null });
			expect(calls).toEqual([false]);
		} finally {
			mutable.run = original.run;
			if (original.applyRefused === undefined) mutable.applyRefused = undefined;
			else mutable.applyRefused = original.applyRefused;
		}
	});

	test('P4 every listing row says who may apply it, for its viewer', async () => {
		const admin = await rowsFor(ADMIN);
		const root = await rowsFor(ROOT);
		for (const row of admin.values()) {
			const definition = getReconcile(row.name) as ReconcileDefinition;
			expect(row.apply, row.name).toBe(applyPolicyOf(definition));
			expect(row.apply_reason, row.name).toBe(applyPolicyReason(definition));
		}
		expect(admin.get('publication_apis')).toMatchObject({ apply: 'refused', can_apply: false });
		expect(root.get('publication_apis')).toMatchObject({ apply: 'refused', can_apply: false });
		expect(root.get('publication_apis')?.apply_reason).toContain('root-only');
		expect(admin.get('media_copy')).toMatchObject({ apply: 'root', can_apply: false });
		expect(root.get('media_copy')).toMatchObject({ apply: 'root', can_apply: true });
		expect(admin.get('counters_media')).toMatchObject({
			apply: 'admin',
			apply_reason: null,
			can_apply: true,
		});
	});

	test("P5 root's APPLY of publication_apis is request.invalid — never perm.* — and nothing runs", async () => {
		const before = lastReconcileRun('publication_apis');
		await expect(
			reconcileStatusWidget.apiActions?.run_reconcile?.(
				{ name: 'publication_apis', apply: true },
				ROOT,
			) as Promise<unknown>,
		).rejects.toMatchObject({ code: 'request.invalid' });
		expect(lastReconcileRun('publication_apis'), 'a refusal is not a run').toBe(before);
	});
});

describe('P6 the operator sentence never says OK over unresolved items', () => {
	test('drift 0 with missing files is not "the two stores agree"', () => {
		const report = { drift: 0, applied: 0, detail: { missing: ['a', 'b'], held: [], failed: [] } };
		const msg = runMessage('rich_text_images', false, report);
		expect(msg).not.toContain('agree');
		expect(msg).toContain('missing 2');
	});

	// RDA-1167: the same fact under every shape the registered definitions write it in.
	test.each([
		['a count', { failed: 3 }, 'failed 3'],
		['a list of unreadable sections', { unreadable: [{ section_tipo: 'test3' }] }, 'unreadable 1'],
		['a scope entry that was skipped', { skipped: [{ tipo: 'test3' }] }, 'skipped 1'],
		['a per-tld record', { held: { test: 2 } }, 'held 1'],
		['a failed VALIDATE', { validation_error: 'lock timeout' }, 'validation_error 1'],
		['rows kept because the node is held', { kept_held: ['test3'] }, 'kept_held 1'],
		['nodes without a source record', { sourceless: { test: 4 } }, 'sourceless 1'],
		['a public table two sections claim', { shared_tables: ['web|t: a, b'] }, 'shared_tables 1'],
		['a mirror whose law is refused', { sublawRefused: 2 }, 'sublawRefused 2'],
		['a wiped project with no history', { unrecoverable: 1 }, 'unrecoverable 1'],
		['a file inside its grace day', { recent: ['a.jpg'] }, 'recent 1'],
	])('drift 0 with %s is not "agree"', (_label, detail, note) => {
		const msg = runMessage('x', false, { drift: 0, applied: 0, detail });
		expect(msg).not.toContain('agree');
		expect(msg).toContain(note);
	});

	test('a store that is switched off was not compared', () => {
		const report = { drift: 0, applied: 0, detail: { enabled: false } };
		expect(runMessage('media_index', false, report)).toContain('nothing was compared');
	});

	test('nothing left unresolved still reads as agreement', () => {
		const detail = { failed: 0, skipped: [], held: {}, validation_error: null, refused: '' };
		expect(runMessage('x', false, { drift: 0, applied: 0, detail })).toBe(
			'OK. x: the two stores agree (drift 0)',
		);
	});
});

/** Every registered definition a scope can narrow, with a value of its kind that names nothing. */
const NAMES_NOTHING: Readonly<Record<string, string>> = {
	'section tipo': 'test999999',
	'host section tipo': 'test999999',
	'portal component tipo': 'test999999',
	tld: 'nosuchtld',
	'hierarchy1 section id': '999999999',
	'publication host name': 'web-prodd',
};

async function checkWithUnknownScope(definition: ReconcileDefinition): Promise<string> {
	const value = NAMES_NOTHING[definition.scopeLabel ?? ''];
	expect(value, `${definition.name}: no unknown value for this scope label`).toBeDefined();
	const run = reconcileStatusWidget.apiActions?.run_reconcile;
	const answer = await run?.({ name: definition.name, scope: [value] }, ROOT).then(
		(response) => response.msg,
		(error: { publicMessage?: string; coordinates?: unknown }) =>
			error.publicMessage ?? JSON.stringify(error.coordinates),
	);
	return String(answer);
}

describe('P7 a scope that names nothing never reads as a clean result (RDA-1167, RDA-1479)', () => {
	test('every definition that takes a scope', async () => {
		const scoped = (await registerAllReconciles()).filter((one) => one.scopeLabel !== null);
		expect(scoped.length).toBeGreaterThan(8);
		for (const definition of scoped) {
			const answer = await checkWithUnknownScope(definition);
			expect(answer, definition.name).not.toContain('agree');
			expect(answer, definition.name).not.toContain('Unknown reconcile');
		}
	}, 120_000);

	test('a mistyped publication host is named, not the reconcile', async () => {
		const run = reconcileStatusWidget.apiActions?.run_reconcile;
		const answer = run?.({ name: 'media_copy', scope: ['web-prodd'] }, ROOT) as Promise<unknown>;
		// the PUBLIC message: the one sentence of the error the operator reads
		await expect(answer).rejects.toMatchObject({
			code: 'resource.not_found',
			publicMessage: 'No publication host is registered under this name: web-prodd',
		});
	});

	test('a tld that holds only its root node is a known scope: it may have lost the others', async () => {
		await upsertDdOntologyNode({
			tipo: 'zzrkt0',
			tld: 'zzrkt',
			term: { 'lg-spa': 'zzrkt' },
			model: 'main',
			is_main: true,
		});
		try {
			const run = reconcileStatusWidget.apiActions?.run_reconcile;
			const answer = await run?.({ name: 'ontology', scope: ['zzrkt'] }, ROOT);
			expect(answer?.msg).toContain('ontology');
			expect(answer?.msg).not.toContain('names nothing');
		} finally {
			await deleteDdOntologyNode('zzrkt0');
		}
	});

	test('only an unregistered name is an unknown reconcile', async () => {
		const run = reconcileStatusWidget.apiActions?.run_reconcile;
		expect(await run?.({ name: 'no_such_reconcile' }, ROOT)).toEqual({
			data: false,
			msg: "Error. Unknown reconcile 'no_such_reconcile'",
		});
	});
});

describe('P8 a dry run invites to apply only where an apply exists (RDA-1002)', () => {
	const drifted = { drift: 2, applied: 0, detail: {} };

	test('every definition: the advice follows its declared policy', async () => {
		const seen = new Set<string>();
		for (const definition of await registerAllReconciles()) {
			const policy = applyPolicyOf(definition);
			const policyReason = applyPolicyReason(definition);
			const msg = runMessage(definition.name, false, drifted, { policy, policyReason });
			seen.add(policy);
			expect(msg.includes('Run with apply'), definition.name).toBe(policy === 'admin');
			if (policy === 'refused') expect(msg, definition.name).toContain(String(policyReason));
			if (policy === 'root') expect(msg, definition.name).toContain('Only the root user');
		}
		expect([...seen].sort()).toEqual(['admin', 'refused', 'root']);
	});

	test('the widget passes the policy of the definition it ran', async () => {
		const name = 'record_missing_defaults';
		const mutable = getReconcile(name) as { run: ReconcileDefinition['run'] };
		const original = mutable.run;
		mutable.run = async () => drifted;
		try {
			const answer = await reconcileStatusWidget.apiActions?.run_reconcile?.({ name }, ADMIN);
			expect(answer?.msg).toContain('cannot be applied here');
			expect(answer?.msg).not.toContain('Run with apply');
		} finally {
			mutable.run = original;
		}
	});
});

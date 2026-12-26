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
 *  P6 "the two stores agree" only when everything was judged (the report's `unjudged`), whatever
 *     name or shape the definition gives the units it could not judge (RDA-1167).
 *  P7 EVERY scoped definition, run dry through the widget with a scope that names nothing:
 *     never "agree", never "Unknown reconcile" (RDA-1167, RDA-1479). Reads the suite DB.
 *  P8 the dry-run advice follows the apply policy (RDA-1002).
 *  P9 the CLI says the same: who applies each definition in `list`, the reason in place of
 *     '--apply' where nothing applies, exit 2 with the units printed when a run left some.
 *  P10 every definition puts what its own detail says it did not judge in `unjudged`.
 */

import { beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { __test as reconcileCli } from '../../scripts/reconcile.ts';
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
	type ReconcileReport,
	runReconcile,
	unjudgedUnits,
	validateDefinition,
} from '../../src/core/reconcile/registry.ts';
import { type Principal, SUPERUSER_ID } from '../../src/core/security/permissions.ts';
import { requireSuiteMariadb, SUITE_MARIADB_DATABASES } from '../helpers/suite_mariadb.ts';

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
		run: async () => ({ drift: 0, applied: 0, unjudged: {}, detail: {} }),
		...facets,
	};
}

beforeAll(async () => {
	// P7 runs every definition: the publication ones open MariaDB pools (PUB-05).
	await requireSuiteMariadb(import.meta.path, SUITE_MARIADB_DATABASES());
	await registerAllReconciles();
}, 120_000); // a cold suite MariaDB lane installs and starts a server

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
			return { drift: 0, applied: 0, unjudged: {}, detail: {} };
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
		const unjudged = unjudgedUnits({ missing: ['a', 'b'], held: [], failed: [] });
		const report = { drift: 0, applied: 0, unjudged, detail: {} };
		const msg = runMessage('rich_text_images', false, report);
		expect(msg).not.toContain('agree');
		expect(msg).toContain('missing 2');
	});

	// RDA-1167: the owner counts the fact whatever shape its report writes it in.
	test('a count, a list, a record and a reason sentence are all counted; the empty ones left out', () => {
		expect(
			unjudgedUnits({
				failed: 3,
				unreadable: [{ section_tipo: 'test3' }],
				held: { test: 2 },
				validation_error: 'lock timeout',
				skipped: [],
				recent: 0,
				locked: {},
				refused: '',
				missing: null,
			}),
		).toEqual({ failed: 3, unreadable: 1, held: 1, validation_error: 1 });
	});

	test('a store that is switched off was not compared', () => {
		const report = { drift: 0, applied: 0, unjudged: {}, detail: { enabled: false } };
		expect(runMessage('media_index', false, report)).toContain('nothing was compared');
	});

	test('nothing left unresolved still reads as agreement', () => {
		expect(runMessage('x', false, { drift: 0, applied: 0, unjudged: {}, detail: {} })).toBe(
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
	const drifted = { drift: 2, applied: 0, unjudged: {}, detail: {} };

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

/** `scripts/reconcile.ts` with `argv`: its exit code and what it printed. */
async function cli(...argv: string[]): Promise<{ status: number; out: string }> {
	const lines: string[] = [];
	const spied = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
		lines.push(args.join(' '));
	});
	try {
		return { status: await reconcileCli.main(argv), out: lines.join('\n') };
	} finally {
		spied.mockRestore();
	}
}

/** Run the CLI over `name` while its definition answers `report`. */
async function cliOver(
	name: string,
	report: ReconcileReport,
): Promise<{ status: number; out: string }> {
	const mutable = getReconcile(name) as { run: ReconcileDefinition['run'] };
	const original = mutable.run;
	mutable.run = async () => report;
	try {
		return await cli('run', name);
	} finally {
		mutable.run = original;
	}
}

describe('P9 the CLI says who applies, and never exits 0 over something not judged', () => {
	const clean = { drift: 0, applied: 0, unjudged: {}, detail: {} };

	test('list --json carries the policy and its reason, and the text list a line', async () => {
		const rows = JSON.parse((await cli('list', '--json')).out);
		const byName = new Map<string, { apply: string; apply_reason: string | null }>(
			rows.map((row: { name: string }) => [row.name, row]),
		);
		for (const definition of await registerAllReconciles()) {
			expect(byName.get(definition.name)).toMatchObject({
				apply: applyPolicyOf(definition),
				apply_reason: applyPolicyReason(definition),
			});
		}
		const text = (await cli('list')).out;
		expect(text).toContain('apply: not applied here (');
		expect(text).toContain('apply: root only in Maintenance (');
	});

	test('a dry run of a report-only definition gives the reason, not --apply', async () => {
		const refused = getReconcile('record_missing_defaults') as ReconcileDefinition;
		const answer = await cliOver(refused.name, { ...clean, drift: 2 });
		expect(answer.status).toBe(2);
		expect(answer.out).toContain(String(applyPolicyReason(refused)));
		expect(answer.out).not.toContain('Re-run with --apply');
		// the shell IS root: a root-only definition is offered its apply
		const root = await cliOver('media_copy', { ...clean, drift: 2 });
		expect(root.out).toContain('Re-run with --apply');
	});

	test('drift 0 with something not judged exits 2 and names it; a clean run exits 0', async () => {
		const answer = await cliOver('observer_mirrors', { ...clean, unjudged: { sublawRefused: 2 } });
		expect(answer.status).toBe(2);
		expect(answer.out).toContain('NOT JUDGED OR REPAIRED: sublawRefused 2');
		expect((await cliOver('observer_mirrors', clean)).status).toBe(0);
	});
});

/** The detail keys under which a definition names what it did not judge or repair. */
const OWN_WORDS = [
	'missing',
	'held',
	'kept_held',
	'failed',
	'skipped',
	'suspect',
	'unreadable',
	'unreachable',
	'unjudgeable',
	'unrecorded',
	'refused',
	'validation_error',
	'locked',
	'heldOnApply',
	'recent',
	'sourceless',
	'shared_tables',
	'sublawRefused',
	'unrecoverable',
	'project_missing',
] as const;

describe('P10 every definition declares what it left (dry, over the suite database)', () => {
	test('a non-empty word of the detail is in unjudged', async () => {
		let compared = 0;
		for (const definition of await registerAllReconciles()) {
			const { report } = await runReconcile(definition.name, { apply: false });
			const told = OWN_WORDS.filter(
				(word) => Object.keys(unjudgedUnits({ word: report.detail[word] })).length > 0,
			);
			for (const word of told) {
				expect(Object.keys(report.unjudged), `${definition.name}: ${word}`).toContain(word);
			}
			compared++;
		}
		expect(compared).toBe((await registerAllReconciles()).length);
	}, 120_000);
});

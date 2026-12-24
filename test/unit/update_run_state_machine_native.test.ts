/**
 * THE UPDATE RUN (update audit 2026-10-29, design §3, Phase 2.1):
 * src/core/update/run/{states,journal,rollback,plan,lock,verify}.ts.
 *
 *  - the state machine moves only along a run's own happy path (its release
 *    steps, D-1) or to a side exit, and never out of a terminal state;
 *  - a phase's success IS the move to its state; a journal is written durably
 *    and read back; a non-terminal OR unreadable journal blocks a new run;
 *  - the rollback predicate (D-2) allows an automatic code rollback only while
 *    no database phase of an incompatible release ran;
 *  - the planner walks the catalog with one code swap, ontology preconditions
 *    first, and refuses what it cannot name;
 *  - the UPDATE_RUN lock is exclusive across sessions and released for the next,
 *    and held() reads pg_locks for its own session (review 2026-10-30 #8);
 *  - VERIFIED is every predicate ok, and a predicate that throws is a failure.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { migrationSha256 } from '../../install/db/migration_ledger.ts';
import { unitsRefreshClause, unitsRefreshCommand } from '../../src/config/units_refresh_command.ts';
import { OS_ROWS } from '../../src/core/install/host/os_support.ts';
import {
	renderTemplate,
	SYSTEMD_DIR,
	UNIT_TEMPLATES,
} from '../../src/core/install/host/systemd/render.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import type { ReleasePlan, ReleaseStep } from '../../src/core/update/catalog_file.ts';
import {
	type HostUnitsState,
	isReleaseRender,
	readHostUnitsState,
	shippedTemplateNames,
} from '../../src/core/update/run/host_units.ts';
import {
	blockingRun,
	createRunJournal,
	finishPhase,
	newRunId,
	type RunJournal,
	readRunJournals,
	startPhase,
	transition,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';
import {
	tryAcquireUpdateRunLock,
	UPDATE_RUN_LOCK_KEY,
	UPDATE_RUN_LOCK_NAMESPACE,
} from '../../src/core/update/run/lock.ts';
import { planRun } from '../../src/core/update/run/plan.ts';
import { canAutoRollback } from '../../src/core/update/run/rollback.ts';
import { canTransition, happyPath, isTerminal } from '../../src/core/update/run/states.ts';
import {
	type PredicateVerdict,
	type VerifyReads,
	verifyRun,
} from '../../src/core/update/run/verify.ts';
import { DEDALO_DATA_VERSION, formatVersion } from '../../src/core/update/version.ts';
import { dataModelOf } from '../../src/core/update/version_contract.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const roots: string[] = [];
const scratchRoot = () => {
	const root = mkdtempSync(join(tmpdir(), 'dedalo_update_runs_'));
	roots.push(root);
	return root;
};
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const plansOf = (
	entries: Record<string, { compat: 'compatible' | 'incompatible' | null; steps: ReleaseStep[] }>,
): Record<string, ReleasePlan> =>
	Object.fromEntries(
		Object.entries(entries).map(([version, { compat, steps }]) => [
			version,
			{ version, compat, steps, declared: true },
		]),
	);

const CATALOG = plansOf({
	'7.0.1': { compat: null, steps: [{ kind: 'code' }] },
	'7.0.2': { compat: 'compatible', steps: [{ kind: 'code' }, { kind: 'schema' }] },
	'7.1.0': {
		compat: 'incompatible',
		steps: [
			{ kind: 'ontology', min: '7.0.2' },
			{ kind: 'code' },
			{ kind: 'ontology' },
			{ kind: 'data' },
		],
	},
});

const ENDPOINT = { release: '7.0.0', data: '7.0.0', model: '7.0.0' };
const journalOf = (plan: RunJournal['plan']) =>
	createRunJournal({
		from: ENDPOINT,
		to: { release: '7.1.0', data: '7.1.0', model: '7.1.0' },
		plan,
	});

describe('states: the happy path is the run’s own steps', () => {
	const phases = ['ontology', 'code', 'schema'] as const;
	test('each state moves to the next one only', () => {
		const path = happyPath([...phases]);
		expect(path).toEqual([
			'PLANNED',
			'PREFLIGHT_OK',
			'BACKED_UP',
			'ONTOLOGY_APPLIED',
			'CODE_SWAPPED',
			'SCHEMA_APPLIED',
			'VERIFIED',
			'CONFIRMED',
		]);
		expect(canTransition([...phases], 0, 'PLANNED', 'PREFLIGHT_OK')).toBe(true);
		expect(canTransition([...phases], 0, 'PLANNED', 'BACKED_UP')).toBe(false);
		expect(canTransition([...phases], 0, 'BACKED_UP', 'ONTOLOGY_APPLIED')).toBe(true);
		expect(canTransition([...phases], 1, 'ONTOLOGY_APPLIED', 'CODE_SWAPPED')).toBe(true);
		expect(canTransition([...phases], 2, 'CODE_SWAPPED', 'VERIFIED')).toBe(false);
		expect(canTransition([...phases], 3, 'SCHEMA_APPLIED', 'VERIFIED')).toBe(true);
		expect(canTransition([...phases], 3, 'VERIFIED', 'CONFIRMED')).toBe(true);
	});

	test('side exits: before the swap a run fails clean; after it, rollback or a human', () => {
		expect(canTransition([...phases], 0, 'PLANNED', 'REFUSED')).toBe(true);
		// The backup step's refusal: nothing ran, so REFUSED — never after the backup.
		expect(canTransition([...phases], 0, 'PREFLIGHT_OK', 'REFUSED')).toBe(true);
		expect(canTransition([...phases], 0, 'BACKED_UP', 'REFUSED')).toBe(false);
		expect(canTransition([...phases], 1, 'ONTOLOGY_APPLIED', 'REFUSED')).toBe(false);
		expect(canTransition([...phases], 1, 'ONTOLOGY_APPLIED', 'FAILED_PRE_SWAP')).toBe(true);
		expect(canTransition([...phases], 1, 'ONTOLOGY_APPLIED', 'ROLLED_BACK_CODE')).toBe(false);
		expect(canTransition([...phases], 2, 'CODE_SWAPPED', 'FAILED_PRE_SWAP')).toBe(false);
		expect(canTransition([...phases], 2, 'CODE_SWAPPED', 'ROLLED_BACK_CODE')).toBe(true);
		expect(canTransition([...phases], 2, 'CODE_SWAPPED', 'NEEDS_DB_RESTORE')).toBe(true);
	});

	test('a terminal state goes nowhere', () => {
		for (const state of ['CONFIRMED', 'REFUSED', 'NEEDS_DB_RESTORE', 'ROLLED_BACK_CODE'] as const) {
			expect(isTerminal(state)).toBe(true);
			expect(canTransition([...phases], 3, state, 'VERIFIED')).toBe(false);
			expect(canTransition([...phases], 3, state, 'MANUAL')).toBe(false);
		}
	});
});

describe('journal: phases drive the state, and the file is the run’s memory', () => {
	const plan: RunJournal['plan'] = [
		{ release: '7.0.2', step: { kind: 'code' } },
		{ release: '7.0.2', step: { kind: 'schema' } },
	];

	test('a phase’s success is the move to its state; a transition into a phase state is refused', () => {
		let journal = transition(transition(journalOf(plan), 'PREFLIGHT_OK'), 'BACKED_UP');
		expect(() => transition(journal, 'CODE_SWAPPED')).toThrow(/reached by finishing its phase/);
		journal = finishPhase(startPhase(journal), 'ok', { swapped: true });
		expect(journal.state).toBe('CODE_SWAPPED');
		expect(() => transition(journal, 'VERIFIED')).toThrow(/not a transition of this run/);
		journal = finishPhase(startPhase(journal), 'ok', { applied: ['0015_x.sql'] });
		expect(journal.state).toBe('SCHEMA_APPLIED');
		journal = transition(transition(journal, 'VERIFIED'), 'CONFIRMED');
		expect(journal.phases.map((phase) => [phase.step.kind, phase.outcome])).toEqual([
			['code', 'ok'],
			['schema', 'ok'],
		]);
		expect(() => startPhase(journal)).toThrow(/no phase to start/);
	});

	test('a failed phase leaves the state for the side exit', () => {
		let journal = transition(transition(journalOf(plan), 'PREFLIGHT_OK'), 'BACKED_UP');
		journal = finishPhase(startPhase(journal), 'ok', {});
		journal = finishPhase(startPhase(journal), 'failed', { error: 'boom' });
		expect(journal.state).toBe('CODE_SWAPPED');
		expect(transition(journal, 'ROLLED_BACK_CODE').state).toBe('ROLLED_BACK_CODE');
	});

	test('written durably, read back; a non-terminal run blocks a new one, a terminal one does not', async () => {
		const root = scratchRoot();
		expect(await blockingRun(root)).toBeNull();
		const running = transition(journalOf(plan), 'PREFLIGHT_OK');
		await writeRunJournal(root, running);
		const [read] = await readRunJournals(root);
		expect(read?.ok && read.journal).toEqual(running);
		expect((await blockingRun(root))?.ok).toBe(true);
		await writeRunJournal(root, transition(running, 'FAILED_PRE_SWAP', 'disk full'));
		expect(await blockingRun(root)).toBeNull();
		// floor: the directory scanned holds the journal (the empty .tmp list is not an empty read)
		expect(readdirSync(root).length).toBeGreaterThan(0);
		expect(readdirSync(root).filter((name) => name.includes('.tmp'))).toEqual([]);
	});

	test('run ids sort by start time within one second — the random suffix never decides "newest"', async () => {
		// dev drill 2026-11-02: a refused run and the real one started in the same
		// second; a seconds-only id let the suffix order them. 40 pairs, 1 ms apart,
		// written in reverse: the read order must still be the start order.
		const root = scratchRoot();
		const base = Date.parse('2026-11-02T11:58:56.000Z');
		const expected: string[] = [];
		for (let i = 0; i < 40; i++) {
			const earlier = { ...journalOf([]), run_id: newRunId(new Date(base + 2 * i)) };
			const later = { ...journalOf([]), run_id: newRunId(new Date(base + 2 * i + 1)) };
			await writeRunJournal(root, later);
			await writeRunJournal(root, earlier);
			expected.push(earlier.run_id, later.run_id);
		}
		const read = (await readRunJournals(root)).map((r) => (r.ok ? r.journal.run_id : r.file));
		expect(read).toEqual([...expected].sort());
		expect(read).toEqual(expected);
		expect(newRunId(new Date('2026-11-02T11:58:56.123Z'))).toMatch(
			/^20261102T115856123Z_[0-9a-f]{8}$/,
		);
	});

	test('an unreadable journal blocks too — a torn file is no proof that no run is in flight', async () => {
		const root = scratchRoot();
		writeFileSync(join(root, '20261030T000000Z_torn.json'), '{"format":1,"run_');
		const blocking = await blockingRun(root);
		expect(blocking?.ok).toBe(false);
	});
});

describe('rollback predicate (D-2)', () => {
	const run = (
		phases: { release: string; kind: ReleaseStep['kind']; outcome: 'ok' | 'failed' | 'skipped' }[],
	) => ({
		...journalOf([]),
		phases: phases.map(({ release, kind, outcome }) => ({
			release,
			step: { kind },
			started: '',
			finished: '',
			outcome,
			evidence: {},
		})),
	});

	test('code + compatible schema: the previous code still fits — allowed', () => {
		const verdict = canAutoRollback(
			run([
				{ release: '7.0.2', kind: 'code', outcome: 'ok' },
				{ release: '7.0.2', kind: 'schema', outcome: 'ok' },
			]),
			CATALOG,
		);
		expect(verdict.allowed).toBe(true);
	});

	test('a database phase of an incompatible release — even a FAILED one — needs a human', () => {
		for (const outcome of ['ok', 'failed'] as const) {
			const verdict = canAutoRollback(
				run([
					{ release: '7.1.0', kind: 'code', outcome: 'ok' },
					{ release: '7.1.0', kind: 'data', outcome },
				]),
				CATALOG,
			);
			expect(verdict.allowed).toBe(false);
			expect(verdict.crossedBy).toBe('7.1.0 data');
		}
		const skipped = canAutoRollback(
			run([{ release: '7.1.0', kind: 'data', outcome: 'skipped' }]),
			CATALOG,
		);
		expect(skipped.allowed).toBe(true);
	});

	test('a release this code’s catalog does not know is never assumed compatible', () => {
		const unknown = run([
			{ release: '9.9.9', kind: 'code', outcome: 'ok' },
			{ release: '9.9.9', kind: 'schema', outcome: 'ok' },
		]);
		expect(canAutoRollback(unknown, CATALOG).allowed).toBe(false);
	});

	test('a phase BEFORE the swap never crosses — the previous code ran through it', () => {
		const preSwap = run([
			{ release: '7.1.0', kind: 'ontology', outcome: 'ok' },
			{ release: '7.1.0', kind: 'code', outcome: 'ok' },
		]);
		expect(canAutoRollback(preSwap, CATALOG).allowed).toBe(true);
		expect(
			canAutoRollback(run([{ release: '7.1.0', kind: 'ontology', outcome: 'failed' }]), CATALOG)
				.allowed,
		).toBe(true);
	});
});

describe('planner', () => {
	test('one code swap; ontology preconditions first; each release’s steps after, in order', () => {
		const plan = planRun({
			installedRelease: '7.0.0',
			installedData: [7, 0, 0],
			target: '7.1.0',
			plans: CATALOG,
			targetData: [7, 1, 0],
		});
		expect(plan.ok).toBe(true);
		if (!plan.ok) return;
		expect(plan.plan.map(({ release, step }) => `${release} ${step.kind}`)).toEqual([
			'7.1.0 ontology',
			'7.1.0 code',
			'7.0.2 schema',
			'7.1.0 ontology',
			'7.1.0 data',
			'7.1.0 ancillary', // no release declared one: the swap owes it (RDA-088)
		]);
		expect(plan.from.model).toBe('7.0.0');
		expect(plan.to.model).toBe('7.1.0');
	});

	test('refuses what it cannot name', () => {
		const refusal = (target: string, installed = '7.0.2') =>
			planRun({
				installedRelease: installed,
				installedData: [7, 0, 0],
				target,
				plans: CATALOG,
				targetData: [7, 0, 0],
			});
		expect(refusal('7.0.9')).toMatchObject({ ok: false, refusal: 'release_unknown' });
		expect(refusal('7.0.1')).toMatchObject({ ok: false, refusal: 'not_forward' });
		expect(refusal('not-a-version')).toMatchObject({ ok: false, refusal: 'release_unreadable' });
	});

	test('the same triple runs the swap and what every swap owes (prerelease → stable, a developer build; RDA-088); the walk’s plans are journaled', () => {
		const same = planRun({
			installedRelease: '7.0.2-beta.1',
			installedData: [7, 0, 0],
			target: '7.0.2',
			plans: CATALOG,
			targetData: [7, 0, 0],
		});
		expect(same).toMatchObject({ ok: true, releasePlans: {} });
		// the run owns the boot's migrations: a schema phase for the target closes it (#3)
		if (same.ok)
			expect(same.plan).toEqual([
				{ release: '7.0.2', step: { kind: 'code' } },
				{ release: '7.0.2', step: { kind: 'schema' } },
				{ release: '7.0.2', step: { kind: 'ancillary' } },
			]);
		const walked = planRun({
			installedRelease: '7.0.0',
			installedData: [7, 0, 0],
			target: '7.1.0',
			plans: CATALOG,
			targetData: [7, 1, 0],
		});
		if (!walked.ok) throw new Error('planned walk refused');
		expect(Object.keys(walked.releasePlans).sort()).toEqual(['7.0.1', '7.0.2', '7.1.0']);
		expect(createRunJournal(walked).release_plans['7.1.0']?.compat).toBe('incompatible');
	});

	test('RDA-717: a nightly left behind still owes its release’s data; a run to a nightly leaves it for the tag', () => {
		const phases = (
			installedRelease: string,
			target: string,
			extra: Partial<Parameters<typeof planRun>[0]> = {},
		) => {
			const plan = planRun({
				installedRelease,
				installedData: [7, 0, 0],
				target,
				plans: CATALOG,
				...extra,
			});
			if (!plan.ok) throw new Error(`${installedRelease} → ${target}: ${plan.refusal}`);
			return {
				data: plan.to.data,
				kinds: plan.plan.map(({ release, step }) => `${release} ${step.kind}`),
			};
		};
		const tagged = { targetData: [7, 1, 0] };
		for (const target of ['7.1.0', '7.1.0-beta.1']) {
			const left = phases('7.1.0-dev', target, tagged);
			expect(left.data, target).toBe('7.1.0');
			expect(left.kinds, target).toContain('7.1.0 data');
			expect(left.kinds, target).toContain('7.1.0 ontology');
		}
		// the nightly's own rebuild, and a run TO a nightly, move no data — whatever the master says
		for (const from of ['7.1.0-dev', '7.0.2']) {
			const to = phases(from, '7.1.0-dev', tagged);
			expect(to.data, from).toBe('7.0.0');
			expect(
				to.kinds.filter((kind) => kind.endsWith(' data')),
				from,
			).toEqual([]);
			expect(to.kinds, from).toContain('7.1.0-dev code');
		}
	});

	test('RDA-1735: a database its prerelease already moved is ahead of the nightly — refused before the swap', () => {
		const to = (target: string, installedRelease: string, installedData: number[]) =>
			planRun({ installedRelease, installedData, target, plans: CATALOG });
		const refused = to('7.1.0-dev', '7.1.0-beta.1', [7, 1, 0]);
		expect(refused).toMatchObject({ ok: false, refusal: 'data_ahead' });
		expect(refused).toMatchObject({
			detail: expect.stringContaining('7.1.0-dev works on 7.0.0'),
		});
		// the next prerelease, the release, and a nightly ABOVE the data release all carry it
		const tagged = {
			...CATALOG,
			'7.1.1': { ...CATALOG['7.0.1'], version: '7.1.1' } as ReleasePlan,
		};
		for (const target of ['7.1.0-beta.2', '7.1.0', '7.1.1-dev']) {
			const plan = planRun({
				installedRelease: '7.1.0-beta.1',
				installedData: [7, 1, 0],
				target,
				targetData: [7, 1, 0],
				plans: tagged,
			});
			expect(plan, target).toMatchObject({ ok: true, to: { data: '7.1.0' } });
		}
		// a release without a data step: its nightly is taken (S5)
		expect(to('7.0.2-dev', '7.0.2-beta.1', [7, 0, 0])).toMatchObject({ ok: true });
	});
});

describe('UPDATE_RUN lock', () => {
	test('exclusive across sessions, released for the next; a second release is a no-op', async () => {
		const first = await tryAcquireUpdateRunLock();
		let next: Awaited<ReturnType<typeof tryAcquireUpdateRunLock>> = null;
		try {
			expect(first).not.toBeNull();
			expect(await first?.held?.()).toBe(true); // pg_locks, on its own session (#8)
			expect(await tryAcquireUpdateRunLock()).toBeNull();
			await first?.release();
			expect(await first?.held?.()).toBe(false);
			await first?.release();
			next = await tryAcquireUpdateRunLock();
			expect(next).not.toBeNull();
			expect(await next?.held?.()).toBe(true);
		} finally {
			// a failed expectation above must not leave the real lock held for the suite
			await first?.release();
			await next?.release();
		}
	});
});

describe('UPDATE_RUN lock on a dead session', () => {
	test('#7: release() on a terminated session resolves (never replaces the outcome it guards); held() is false; the lock is free', async () => {
		const { sql } = await import('../../src/core/db/postgres.ts');
		const lock = await tryAcquireUpdateRunLock();
		let next: Awaited<ReturnType<typeof tryAcquireUpdateRunLock>> = null;
		try {
			expect(lock).not.toBeNull();
			// Ends EXACTLY this lock's own session on the marked suite DB — never
			// another database's holder of the same key on a shared cluster.
			await assertTestDatabase('update_run_state_machine.dead_session');
			expect(lock?.pid).toBeGreaterThan(0);
			await sql.unsafe(
				`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory'
				   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
				   AND classid = $1 AND objid = $2 AND objsubid = 2 AND granted AND pid = $3`,
				[UPDATE_RUN_LOCK_NAMESPACE, UPDATE_RUN_LOCK_KEY, lock?.pid],
			);
			expect(await lock?.held?.()).toBe(false);
			await lock?.release(); // resolves
			// pg_terminate_backend only SIGNALS: the backend frees its advisory lock when it
			// has exited. Wait for that (bounded) — under load the immediate re-acquire raced
			// it — so the leg measures "the lock is free", not the scheduler.
			for (let attempt = 0; attempt < 100; attempt++) {
				const alive = (await sql.unsafe('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [
					lock?.pid,
				])) as unknown[];
				if (alive.length === 0) break;
				await Bun.sleep(50);
			}
			next = await tryAcquireUpdateRunLock();
			expect(next).not.toBeNull();
		} finally {
			await lock?.release();
			await next?.release();
		}
	});
});

describe('post-verify', () => {
	const ledger = {
		format: 1,
		migrations: {
			'0001_a.sql': {
				sha256: migrationSha256('A'),
				class: 'compatible' as const,
				release: '7.0.0',
			},
		},
	};
	const reads = (overrides: Partial<VerifyReads> = {}): VerifyReads => ({
		pendingBootMigrations: async () => [],
		recordedHashes: async () => [{ version: '0001_a.sql', sha256: migrationSha256('A') }],
		ledger: async () => ledger,
		installedDataVersion: async () => [7, 1, 0],
		engineDataVersion: () => [7, 1, 0],
		hostUnits: async () => ({ kind: 'not_systemd' as const }),
		bootedTree: () => ({ release: '7.1.0', digest: null }),
		...overrides,
	});
	const journal = { ...journalOf([]), to: { release: '7.1.0', data: '7.1.0', model: '7.1.0' } };

	test('RDA-717: the target tree’s own data version decides too — a plan that missed its data step is not VERIFIED', async () => {
		const swapped = {
			...journalOf([{ release: '7.1.0', step: { kind: 'code' } }]),
			to: { release: '7.1.0', data: '7.0.0', model: '7.0.0' },
		};
		const at = (engine: number[]) =>
			verifyRun(
				swapped,
				reads({
					installedDataVersion: async () => [7, 0, 0],
					engineDataVersion: () => engine,
				}),
			);
		const verdict = async (engine: number[]) =>
			(await at(engine)).verdicts.find((v) => v.id === 'data_version');
		expect((await verdict([7, 0, 0]))?.ok).toBe(true);
		expect(await verdict([7, 1, 0])).toMatchObject({
			ok: false,
			detail: "database 7.0.0, target 7.0.0, this release's code 7.1.0",
		});
	});

	test('every predicate ok → VERIFIED (a target from the SHIPPED catalog)', async () => {
		// data_model reads the shipped catalog (version_contract.ts dataModelOf), so
		// the target must be one it knows: the engine's own data version and its model.
		const shippedModel = dataModelOf(DEDALO_DATA_VERSION);
		if (shippedModel === null) throw new Error('the shipped data version has no model');
		const shipped = {
			...journalOf([]),
			to: {
				release: formatVersion(DEDALO_DATA_VERSION),
				data: formatVersion(DEDALO_DATA_VERSION),
				model: formatVersion(shippedModel),
			},
		};
		const result = await verifyRun(
			shipped,
			reads({ installedDataVersion: async () => [...DEDALO_DATA_VERSION] }),
		);
		expect(result.verdicts.map((v) => [v.id, v.ok])).toEqual([
			['booted_is_target', true],
			['schema_clean', true],
			['data_version', true],
			['data_model', true],
			['host_units', true],
		]);
		expect(result.verified).toBe(true);
	});

	test("host_units (C33): the host's templates vs this release's render — ALWAYS ok; a difference is an OFFER (the root re-render command), never a failure", async () => {
		const refresh = unitsRefreshCommand('zzhu');
		const of = async (state: HostUnitsState) =>
			(await verifyRun(journal, reads({ hostUnits: async () => state }))).verdicts.find(
				(v) => v.id === 'host_units',
			) as PredicateVerdict;
		// not a systemd instance: ok, said, no offer
		const none = await of({ kind: 'not_systemd' });
		expect(none).toMatchObject({ ok: true });
		expect(none.offer).toBeUndefined();
		expect(none.detail).toContain('not a production systemd instance');
		expect(none.notice).toBeUndefined();
		// current: ok, no offer
		const current = await of({ kind: 'current', refresh });
		expect(current.ok).toBe(true);
		expect(current.offer).toBeUndefined();
		expect(current.notice).toBeUndefined();
		// RCX-087: templates current but a media-rule copy nginx serves is stale — ok, the
		// offer is the same root verb (it copies the rules and reloads nginx), the copies named
		const staleRules = await of({
			kind: 'media_rules_stale',
			refresh,
			copies: ['/etc/nginx/dedalo/zzhu/media_protection.conf'],
		});
		expect(staleRules).toMatchObject({ ok: true, offer: refresh, notice: true });
		expect(staleRules.detail).toContain('/etc/nginx/dedalo/zzhu/media_protection.conf');
		expect(staleRules.detail).toContain('keeps serving the old gate');
		// legacy (pre-C32 instance, templates current or not): ok, the offer IS the derived command
		const legacy = await of({
			kind: 'legacy',
			instance: 'zzhu',
			installDir: '/home/ded_zzhu',
			refresh,
			templates: [],
		});
		expect(legacy.ok).toBe(true);
		expect(legacy.offer).toBe(refresh);
		expect(legacy.notice).toBe(true);
		expect(legacy.detail).not.toContain('could not be read');
		// the running unit unreadable: the command carries <i> — said and logged, never OFFERED
		const unnamed = await of({
			kind: 'legacy',
			instance: null,
			installDir: '/home/ded_zzhu',
			refresh: refresh.replace('--instance zzhu', '--instance <i>'),
			templates: [],
		});
		expect(unnamed.ok).toBe(true);
		expect(unnamed.offer).toBeUndefined();
		expect(unnamed.notice).toBe(true);
		expect(unnamed.detail).toContain('--instance <i>');
		expect(unnamed.detail).toContain('put the instance name in place of <i>');
		expect(legacy.detail).toContain('before the writable-roots release');
		// the sibling law, said where the offer is made: on a multi-instance host the
		// command keeps a shared template until every instance runs this release, and
		// names the ones to bring there first — so the offer standing after an update
		// is the law at work, not a failed re-render
		expect(legacy.detail).toContain('several instances');
		expect(legacy.detail).toContain('this offer stands until the last one is re-rendered');
		// differs: STILL ok (the run never writes /etc/systemd), the offer IS the manifest's command
		const differs = await of({
			kind: 'differs',
			refresh,
			templates: ['dedalo-ts@.service', 'dedalo-backup@.timer'],
		});
		expect(differs.ok).toBe(true);
		expect(differs.offer).toBe(refresh);
		expect(differs.notice).toBe(true);
		expect(differs.detail).toContain('dedalo-ts@.service, dedalo-backup@.timer');
		expect(differs.detail).toContain('ran as the service user');
		expect(differs.detail).toContain(unitsRefreshClause('zzhu'));
		expect(differs.detail).toContain('several instances');
		expect(differs.detail).toContain('update it, then its own re-render');
		// hand-managed (no installer instance name): ok like legacy, guidance but NO command
		const hand = await of({
			kind: 'hand_managed',
			unit: 'dedalo-ts@master7.dedalo.dev.service',
			templates: ['dedalo-ts@.service'],
		});
		expect(hand.ok).toBe(true);
		expect(hand.offer).toBeUndefined();
		// no command, but guidance the operator must read: logged (RED before: only offers were)
		expect(hand.notice).toBe(true);
		expect(hand.detail).not.toContain('host_units_refresh');
		expect(hand.detail).toContain('hand-managed');
		expect(hand.detail).toContain('never writes /etc/systemd');
		expect(hand.detail).toContain('ReadWritePaths=');
		expect(hand.detail).toContain('before adopting');
		// templates already this release's: the drop-in must ALREADY open them, no "before adopting"
		const handCurrent = await of({ kind: 'hand_managed', unit: 'x.service', templates: [] });
		expect(handCurrent.offer).toBeUndefined();
		expect(handCurrent.detail).toContain('already on this release');
		expect(handCurrent.detail).not.toContain('before adopting');
		// RDA-1047: installed by hand — no install record, so the command would refuse it: what is
		// owed, each with the manual's remedy, and no command
		const byHand = await of({
			kind: 'hand_installed',
			instance: 'zzhu',
			templates: ['dedalo-ts@.service'],
			copies: ['/etc/nginx/dedalo/zzhu/media_protection.conf'],
			manifest: 'predates_plan',
		});
		expect(byHand).toMatchObject({ ok: true, notice: true });
		expect(byHand.offer).toBeUndefined();
		expect(byHand.detail).not.toContain('--refresh-units');
		for (const said of [
			'dedalo-ts@.service',
			'/etc/nginx/dedalo/zzhu/media_protection.conf',
			'keeps serving the old gate',
			'`planned`',
			'docs/install/manual_install.md',
		])
			expect(byHand.detail).toContain(said);
		const byHandBefore = await of({
			kind: 'hand_installed',
			instance: 'zzhu',
			templates: [],
			copies: [],
			manifest: 'none',
		});
		expect(byHandBefore).toMatchObject({ ok: true, notice: true });
		expect(byHandBefore.offer).toBeUndefined();
		expect(byHandBefore.detail).toContain('ReadWritePaths=');
		expect(byHandBefore.detail).toContain('host_units');
		// the manifest named but unreadable: ok, no command to offer (the engine names the script)
		const unreadable = await of({
			kind: 'manifest_unreadable',
			path: '/etc/systemd/system/dedalo-ts@zzhu.service.d/dedalo-writable-roots.json',
			reason: 'not JSON',
		});
		expect(unreadable.ok).toBe(true);
		expect(unreadable.offer).toBeUndefined();
		expect(unreadable.detail).toContain('not JSON');
		expect(unreadable.detail).toContain('--refresh-units');
		// RCD-33 review: templates current but the manifest predates `planned` → ok, the
		// re-render OFFERED (it rewrites the manifest; a boot refusal could not name the value)
		const predates = await of({
			kind: 'manifest_predates_plan',
			path: '/etc/systemd/system/dedalo-ts@zzhu.service.d/dedalo-writable-roots.json',
			refresh,
		});
		expect(predates.ok).toBe(true);
		expect(predates.offer).toBe(refresh);
		expect(predates.detail).toContain('predates the plan');
		expect(predates.detail).toContain(unitsRefreshClause('zzhu'));
		// a differing host never un-verifies the run: the other predicates decide
		const run = await verifyRun(
			journal,
			reads({
				hostUnits: async () => ({ kind: 'differs', refresh, templates: ['dedalo-ts@.service'] }),
				installedDataVersion: async () => [7, 1, 0],
			}),
		);
		expect(run.verdicts.find((v) => v.id === 'host_units')?.ok).toBe(true);
		expect(run.verdicts.filter((v) => !v.ok).map((v) => v.id)).toEqual(['data_model']);
	});

	test("readHostUnitsState (C33): no manifest named → not_systemd; the manifest's refresh is the offer; a template absent or of other bytes differs, this release's render (any OS row) is current", async () => {
		const host = scratchRoot();
		const manifest = join(host, 'dedalo-writable-roots.json');
		// a manifest rendered BEFORE RCD-04 names a script inside the instance's tree:
		// the read DERIVES the verb from `instance`, never echoes this (RED before: echoed)
		const oldInTree =
			'sudo /opt/dedalo/bun/1.4.4/bun run /home/ded_zzhu/dedalo/scripts/ops/host_units_refresh.ts --instance zzhu';
		const refresh = unitsRefreshCommand('zzhu');
		writeFileSync(
			manifest,
			JSON.stringify({
				format: 1,
				instance: 'zzhu',
				stamp: 'x',
				read_write_paths: ['/home/ded_zzhu'],
				refresh: oldInTree,
				planned: {
					MEDIA_PATH: '/srv/dedalo/zzhu/dedalo/media',
					DEDALO_BACKUP_DIR: '/home/ded_zzhu/backups',
					SERVER_UNIX_SOCKET: '/run/dedalo-zzhu/dedalo_ts.sock',
				},
			}),
		);
		// the "host": every template at its /etc/systemd/system path, in a map the read consults
		const files = new Map<string, string>();
		const readText = async (path: string) => files.get(path) ?? null;
		const source = REPO_ROOT;
		expect(await readHostUnitsState({ manifestPath: undefined, readText, source })).toEqual({
			kind: 'not_systemd',
		});
		expect(await readHostUnitsState({ manifestPath: '', readText, source })).toEqual({
			kind: 'not_systemd',
		});
		// NO manifest but the installer's templates ON the host: an instance installed
		// before C32 — `legacy`, the offer derived from the tree, whatever the templates'
		// state (RED before: not_systemd); the instance named from the RUNNING UNIT first,
		// never the tree's directory (an operator answer: /home/ded_<i>/dedalo,
		// /home/my_domain.org/dedalo…); unit unreadable (no /proc) and this tree in no host
		// registry → the instance is left to the operator (the registry map: the RCD-32 test)
		files.set(join(SYSTEMD_DIR, 'dedalo-ts@.service'), 'an earlier release render');
		const legacy = await readHostUnitsState({
			manifestPath: undefined,
			readText,
			listDir: async () => [],
			source,
		});
		expect(legacy).toMatchObject({
			kind: 'legacy',
			instance: null,
			installDir: dirname(source),
			templates: [...UNIT_TEMPLATES].sort(),
		});
		expect((legacy as { refresh: string }).refresh).toBe(unitsRefreshCommand('<i>'));
		const cgroup = '/proc/self/cgroup';
		const underUnit = async (unit: string) => {
			files.set(cgroup, `0::/system.slice/system-dedalo\\x2dts.slice/${unit}\n`);
			const state = await readHostUnitsState({ manifestPath: undefined, readText, source });
			files.delete(cgroup);
			return state;
		};
		// an installer unit on a dotted install_dir: still `legacy`, named by the unit
		expect(await underUnit('dedalo-ts@zzhu.service')).toMatchObject({
			kind: 'legacy',
			instance: 'zzhu',
			refresh: expect.stringContaining('--instance zzhu'),
		});
		// RDA-1047: the same instance made from the hand-install page of beta.6 to beta.8, which
		// wrote no manifest: its drop-in's stamp says so — no command, its record does not exist
		const handDropin = join(SYSTEMD_DIR, 'dedalo-ts@zzhu.service.d', '10-dedalo-install.conf');
		files.set(handDropin, '# dedalo-install zzhu manual\n[Service]\nUser=zzhu\n');
		expect(await underUnit('dedalo-ts@zzhu.service')).toEqual({
			kind: 'hand_installed',
			instance: 'zzhu',
			templates: [...UNIT_TEMPLATES].sort(),
			copies: [],
			manifest: 'none',
		});
		files.set(handDropin, '# dedalo-install zzhu 0a1b2c3d\n[Service]\nUser=zzhu\n');
		expect(await underUnit('dedalo-ts@zzhu.service')).toMatchObject({ kind: 'legacy' });
		files.delete(handDropin);
		// a hand-deployed unit (dots — INSTANCE_PATTERN refuses it, so no install record,
		// no re-render can serve it) or a foreign unit: `hand_managed`, offered NO command
		expect(await underUnit('dedalo-ts@master7.dedalo.dev.service')).toEqual({
			kind: 'hand_managed',
			unit: 'dedalo-ts@master7.dedalo.dev.service',
			templates: [...UNIT_TEMPLATES].sort(),
		});
		expect(await underUnit('dedalo.service')).toMatchObject({
			kind: 'hand_managed',
			unit: 'dedalo.service',
		});
		// a shell session scope (no service unit): cannot tell — legacy with the placeholder
		files.set(cgroup, '0::/user.slice/user-1000.slice/session-3.scope\n');
		expect(await readHostUnitsState({ manifestPath: undefined, readText, source })).toMatchObject({
			kind: 'legacy',
			instance: null,
			refresh: expect.stringContaining('--instance <i>'),
		});
		files.delete(cgroup);
		files.delete(join(SYSTEMD_DIR, 'dedalo-ts@.service'));
		// the manifest itself is read through the seam: absent → unreadable, said
		expect(await readHostUnitsState({ manifestPath: manifest, readText, source })).toEqual({
			kind: 'manifest_unreadable',
			path: manifest,
			reason: 'cannot be read',
		});
		files.set(manifest, '{ not json');
		expect(await readHostUnitsState({ manifestPath: manifest, readText, source })).toMatchObject({
			kind: 'manifest_unreadable',
			reason: 'not JSON',
		});
		// RCD-04 review: an instance that is no instance name cannot be named in a command —
		// unreadable (said, no offer), never an offer carrying the `<i>` placeholder
		const real = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, unknown>;
		files.set(manifest, JSON.stringify({ ...real, instance: 'Foo_1' }));
		expect(await readHostUnitsState({ manifestPath: manifest, readText, source })).toEqual({
			kind: 'manifest_unreadable',
			path: manifest,
			reason: "its instance 'Foo_1' is not an instance name",
		});
		files.set(manifest, readFileSync(manifest, 'utf8'));
		// no template on the host: every one differs (absent counts)
		const empty = await readHostUnitsState({ manifestPath: manifest, readText, source });
		expect(empty).toEqual({ kind: 'differs', refresh, templates: [...UNIT_TEMPLATES].sort() });
		// the names this read judges are the installer's templates (the server closure stays off host/)
		expect(await shippedTemplateNames(source)).toEqual([...UNIT_TEMPLATES].sort());
		// every template this release's render, each on a DIFFERENT OS row (the read needs no host facts)
		UNIT_TEMPLATES.forEach((name, i) => {
			const row = OS_ROWS[i % OS_ROWS.length] as (typeof OS_ROWS)[number];
			files.set(join(SYSTEMD_DIR, name), renderTemplate(name, row, source));
		});
		expect(await readHostUnitsState({ manifestPath: manifest, readText, source })).toEqual({
			kind: 'current',
			refresh,
		});
		// RCX-087: the same host, the media-rule copy nginx includes older than the engine's
		// rules — the verb is offered, the stale copies named; a current copy (or none) is current
		const served = (stale: boolean) => (instance: string) =>
			({
				kind: 'checked',
				instance,
				server: {
					path: `/etc/nginx/dedalo/${instance}/media_protection.conf`,
					exists: true,
					up_to_date: !stale,
				},
				map: {
					path: `/etc/nginx/dedalo/${instance}/media_protection_map.conf`,
					exists: true,
					up_to_date: true,
				},
				stale,
			}) as const;
		const manifestInstance = (JSON.parse(files.get(manifest) as string) as { instance: string })
			.instance;
		expect(
			await readHostUnitsState({
				manifestPath: manifest,
				readText,
				source,
				servedRules: served(true),
			}),
		).toEqual({
			kind: 'media_rules_stale',
			refresh,
			copies: [`/etc/nginx/dedalo/${manifestInstance}/media_protection.conf`],
		});
		expect(
			await readHostUnitsState({
				manifestPath: manifest,
				readText,
				source,
				servedRules: served(false),
			}),
		).toEqual({ kind: 'current', refresh });
		// C7a review A #1: Apache serves root's COPY too (RCX-245, AllowOverride None +
		// Include) — a stale Apache copy is the same offer, named; a fresh one is current
		const apacheConf = `/etc/apache2/dedalo/${manifestInstance}/media_protection.conf`;
		const apache = (stale: boolean) => (instance: string) =>
			({
				kind: 'checked',
				instance,
				conf: { path: apacheConf, exists: true, up_to_date: !stale },
				stale,
			}) as const;
		expect(
			await readHostUnitsState({
				manifestPath: manifest,
				readText,
				source,
				servedRules: () => ({ kind: 'none' }),
				servedApacheRules: apache(true),
			}),
		).toEqual({ kind: 'media_rules_stale', refresh, copies: [apacheConf] });
		expect(
			await readHostUnitsState({
				manifestPath: manifest,
				readText,
				source,
				servedRules: () => ({ kind: 'none' }),
				servedApacheRules: apache(false),
			}),
		).toEqual({ kind: 'current', refresh });
		// the PRODUCTION Apache reader judges the copy by the hash this config requires
		const { servedApacheRulesState } = await import('../../src/core/media/served_rule_copies.ts');
		const copyOnHost = (hash: string) => (path: string) =>
			path === apacheConf ? `# config-hash: ${hash}\n` : null;
		expect(
			await readHostUnitsState({
				manifestPath: manifest,
				readText,
				source,
				servedRules: () => ({ kind: 'none' }),
				servedApacheRules: (instance) =>
					servedApacheRulesState(instance, copyOnHost('old0hash'), 'new1hash'),
			}),
		).toEqual({ kind: 'media_rules_stale', refresh, copies: [apacheConf] });
		expect(
			await readHostUnitsState({
				manifestPath: manifest,
				readText,
				source,
				servedRules: () => ({ kind: 'none' }),
				servedApacheRules: (instance) =>
					servedApacheRulesState(instance, copyOnHost('new1hash'), 'new1hash'),
			}),
		).toEqual({ kind: 'current', refresh });
		// RCD-33 review: the same host with a manifest rendered BEFORE `planned` (2026-11-14..27):
		// the templates alone say current, but the re-render is owed — it writes the plan's
		// places the boot refusal needs (RED before: `current`, never offered)
		const withPlan = files.get(manifest) as string;
		const { planned: _dropped, ...beforePlan } = JSON.parse(withPlan) as Record<string, unknown>;
		files.set(manifest, JSON.stringify(beforePlan));
		expect(await readHostUnitsState({ manifestPath: manifest, readText, source })).toEqual({
			kind: 'manifest_predates_plan',
			path: manifest,
			refresh,
		});
		files.set(manifest, withPlan);
		// RDA-1047: the same host, its manifest stamped by the hand-install page: current owes
		// nothing; a stale template, a stale copy and a missing plan are one state, no command
		const byHand = (patch: object) =>
			files.set(manifest, JSON.stringify({ ...JSON.parse(withPlan), stamp: 'manual', ...patch }));
		byHand({});
		expect(await readHostUnitsState({ manifestPath: manifest, readText, source })).toEqual({
			kind: 'current',
		});
		byHand({ planned: undefined });
		const server = join(SYSTEMD_DIR, 'dedalo-ts@.service');
		const rendered = files.get(server) as string;
		files.set(server, `${rendered}# earlier\n`);
		expect(
			await readHostUnitsState({
				manifestPath: manifest,
				readText,
				source,
				servedRules: () => ({ kind: 'none' }),
				servedApacheRules: apache(true),
			}),
		).toEqual({
			kind: 'hand_installed',
			instance: manifestInstance,
			templates: ['dedalo-ts@.service'],
			copies: [apacheConf],
			manifest: 'predates_plan',
		});
		files.set(server, rendered);
		files.set(manifest, withPlan);
		// the placeholder law: a render for ANY PostgreSQL unit name is this release's; another
		// unit name, or one extra byte, is not (no host fact decides)
		const serverSource = readFileSync(join(source, 'deploy/systemd/dedalo-ts@.service'), 'utf8');
		expect(serverSource).toContain('@@PG_SERVICE@@');
		for (const row of OS_ROWS) {
			expect(isReleaseRender(serverSource, renderTemplate('dedalo-ts@.service', row, source))).toBe(
				true,
			);
		}
		expect(
			isReleaseRender(
				serverSource,
				serverSource.replace(/@@PG_SERVICE@@/g, 'postgresql-19.service'),
			),
		).toBe(true);
		expect(
			isReleaseRender(serverSource, serverSource.replace(/@@PG_SERVICE@@/g, 'mariadb.service')),
		).toBe(false);
		expect(
			isReleaseRender(
				serverSource,
				`${renderTemplate('dedalo-ts@.service', OS_ROWS[0] as (typeof OS_ROWS)[number], source)}\n`,
			),
		).toBe(false);
		expect(isReleaseRender(serverSource, serverSource)).toBe(false);
		// a template with no placeholder: byte equality
		const timer = readFileSync(join(source, 'deploy/systemd/dedalo-backup@.timer'), 'utf8');
		expect(isReleaseRender(timer, timer)).toBe(true);
		expect(isReleaseRender(timer, `${timer} `)).toBe(false);
		// one template of other bytes (an earlier release's, a hand edit): named
		files.set(join(SYSTEMD_DIR, 'dedalo-ts@.service'), '[Unit]\nDescription=older\n');
		expect(await readHostUnitsState({ manifestPath: manifest, readText, source })).toEqual({
			kind: 'differs',
			refresh,
			templates: ['dedalo-ts@.service'],
		});
	});

	test('RCD-10: the IMAGE layout (a tree with no deploy/ — the Dockerfile allowlist omits it, OPS-01) and no manifest → not_systemd, host_units ok; a manifest-named tree missing its templates stays loud', async () => {
		// the docker image's tree: src/ etc. but NO deploy/ (RED before: readdir ENOENT
		// → host_units "could not be read" → every docker update run FAILED post-verify)
		const imageTree = scratchRoot();
		writeFileSync(join(imageTree, 'package.json'), '{}');
		const noHost = async () => null;
		for (const manifestPath of [undefined, '']) {
			expect(
				await readHostUnitsState({ manifestPath, readText: noHost, source: imageTree }),
			).toEqual({ kind: 'not_systemd' });
		}
		// the whole predicate run on that layout: host_units is ok and says not systemd
		const run = await verifyRun(
			journal,
			reads({
				hostUnits: () =>
					readHostUnitsState({ manifestPath: '', readText: noHost, source: imageTree }),
			}),
		);
		const verdict = run.verdicts.find((v) => v.id === 'host_units');
		expect(verdict?.ok).toBe(true);
		expect(verdict?.offer).toBeUndefined();
		expect(verdict?.detail).not.toContain('could not be read');
		// only ABSENCE is the image layout: deploy/systemd that is not a directory is a
		// broken tree, still red (never folded into not_systemd)
		const brokenTree = scratchRoot();
		mkdirSync(join(brokenTree, 'deploy'));
		writeFileSync(join(brokenTree, 'deploy/systemd'), 'not a directory');
		await expect(
			readHostUnitsState({ manifestPath: '', readText: noHost, source: brokenTree }),
		).rejects.toThrow();
		// a manifest-named (systemd) instance whose tree lacks its templates is NOT the
		// image layout: never silently not_systemd — the read throws, the predicate is red
		const manifest = join(imageTree, 'dedalo-writable-roots.json');
		const manifestText = JSON.stringify({
			format: 1,
			instance: 'zzhu',
			stamp: 'x',
			read_write_paths: ['/home/ded_zzhu'],
			refresh: 'sudo x',
		});
		const withManifest = async (path: string) => (path === manifest ? manifestText : null);
		await expect(
			readHostUnitsState({ manifestPath: manifest, readText: withManifest, source: imageTree }),
		).rejects.toThrow();
	});

	test('RCD-32: a pre-C32 instance at the INSTALLER layout (/home/ded_<i>/dedalo) is offered ITS OWN name — the instance the host registry maps the install folder to, never the folder name ded_<i>; unregistered or ambiguous → the name left for the operator, said', async () => {
		const REGISTRY = '/var/lib/dedalo-install/instances';
		// a tree that ships this release's templates, at <scratch>/<install dir>/dedalo
		const treeAt = (installDir: string): string => {
			const tree = join(installDir, 'dedalo');
			cpSync(join(REPO_ROOT, 'deploy/systemd'), join(tree, 'deploy/systemd'), { recursive: true });
			return tree;
		};
		const host = scratchRoot();
		const homeDir = join(host, 'home/ded_rcdi32');
		const museumDir = join(host, 'srv/museum');
		const defaultTree = treeAt(homeDir);
		const customTree = treeAt(museumDir);
		const loneTree = treeAt(join(host, 'home/ded_rcdi32x'));
		const entry = (instance: string | null, installDir: string) =>
			JSON.stringify({ ...(instance === null ? {} : { instance }), install_dir: installDir });
		const files = new Map<string, string>([
			// a legacy instance: an installer template on the host, no manifest named
			[join(SYSTEMD_DIR, 'dedalo-ts@.service'), 'an earlier release render'],
			[`${REGISTRY}/rcdi32.json`, entry('rcdi32', homeDir)],
			// an entry without its `instance` field is named by its file
			[`${REGISTRY}/rcdj32b.json`, entry(null, `${museumDir}/`)],
			[`${REGISTRY}/rcdj32other.json`, entry('rcdj32other', join(host, 'home/ded_rcdj32other'))],
			[`${REGISTRY}/broken.json`, '{ not json'],
		]);
		const readText = async (path: string) => files.get(path) ?? null;
		const listDir = async (path: string) =>
			path === REGISTRY
				? [...files.keys()].filter((p) => p.startsWith(`${REGISTRY}/`)).map((p) => basename(p))
				: [];
		const legacyOf = async (source: string) =>
			(await readHostUnitsState({ manifestPath: '', readText, listDir, source })) as {
				kind: string;
				instance: string | null;
				refresh: string;
			};
		// the installer's default layout: the instance rcdi32, NOT the folder ded_rcdi32
		// (RED before: --instance ded_rcdi32 — the refresh refuses "no production install record")
		const atHome = await legacyOf(defaultTree);
		expect(atHome.kind).toBe('legacy');
		expect(atHome.instance).toBe('rcdi32');
		expect(atHome.refresh).toBe(unitsRefreshCommand('rcdi32'));
		expect(atHome.refresh).not.toContain('--instance ded_');
		// a custom install folder (any name): the registry's map, trailing slash normalised
		const atMuseum = await legacyOf(customTree);
		expect(atMuseum.instance).toBe('rcdj32b');
		expect(atMuseum.refresh).toBe(unitsRefreshCommand('rcdj32b'));
		// a tree the registry does not list: no name guessed — the operator's to give, and said
		const lone = await legacyOf(loneTree);
		expect(lone.instance).toBeNull();
		expect(lone.refresh).toBe(unitsRefreshCommand('<i>'));
		const detailOf = async (source: string) => {
			const run = await verifyRun(
				journal,
				reads({
					hostUnits: () => readHostUnitsState({ manifestPath: '', readText, listDir, source }),
				}),
			);
			return run.verdicts.find((v) => v.id === 'host_units');
		};
		const loneVerdict = await detailOf(loneTree);
		// the `<i>` command is said, never OFFERED (a pasted `<i>` is a shell redirection)
		expect(loneVerdict?.offer).toBeUndefined();
		expect(loneVerdict?.detail).toContain('--instance <i>');
		expect(loneVerdict?.detail).toContain(REGISTRY);
		expect(loneVerdict?.detail).toContain(dirname(loneTree));
		expect((await detailOf(defaultTree))?.offer).toBe(unitsRefreshCommand('rcdi32'));
		expect((await detailOf(defaultTree))?.detail).not.toContain('<i>');
		// two entries claiming the same folder: ambiguous — never one of them picked
		files.set(`${REGISTRY}/rcdj32dup.json`, entry('rcdj32dup', homeDir));
		const ambiguous = await legacyOf(defaultTree);
		expect(ambiguous.instance).toBeNull();
		expect(ambiguous.refresh).toBe(unitsRefreshCommand('<i>'));
	});

	test('RCD-32 review: the registry match compares the SAME FOLDER, not the same spelling — a symlinked component on either side (the running tree is realpath-resolved, the entry is written as the operator typed it) still names the one instance', async () => {
		const REGISTRY = '/var/lib/dedalo-install/instances';
		const host = realpathSync(scratchRoot());
		// the real folders (realHome = /var/home on Fedora Atomic, a data disk elsewhere)
		const realInstall = join(host, 'var/home/ded_rcdj32ln');
		const tree = join(realInstall, 'dedalo');
		cpSync(join(REPO_ROOT, 'deploy/systemd'), join(tree, 'deploy/systemd'), { recursive: true });
		// /home -> var/home
		symlinkSync(join(host, 'var/home'), join(host, 'home'));
		const linkedInstall = join(host, 'home/ded_rcdj32ln');
		const files = new Map<string, string>([
			[join(SYSTEMD_DIR, 'dedalo-ts@.service'), 'an earlier release render'],
			[
				`${REGISTRY}/rcdj32ln.json`,
				JSON.stringify({ instance: 'rcdj32ln', install_dir: linkedInstall }),
			],
			// an entry whose folder is not on this disk: compared as written, never matched
			[
				`${REGISTRY}/rcdj32gone.json`,
				JSON.stringify({ instance: 'rcdj32gone', install_dir: join(host, 'gone/x') }),
			],
		]);
		const readText = async (path: string) => files.get(path) ?? null;
		const listDir = async (path: string) =>
			path === REGISTRY
				? [...files.keys()].filter((p) => p.startsWith(`${REGISTRY}/`)).map((p) => basename(p))
				: [];
		const stateOf = async (source: string) =>
			(await readHostUnitsState({ manifestPath: '', readText, listDir, source })) as {
				kind: string;
				instance: string | null;
				refresh: string;
			};
		// the running tree is the realpath (import.meta.dir), the entry the symlinked spelling
		// (RED before: lexical compare → instance null, --instance <i>)
		const realSide = await stateOf(tree);
		expect(realSide.kind).toBe('legacy');
		expect(realSide.instance).toBe('rcdj32ln');
		expect(realSide.refresh).toBe(unitsRefreshCommand('rcdj32ln'));
		// the reverse: the entry real, the tree reached through the link
		files.set(
			`${REGISTRY}/rcdj32ln.json`,
			JSON.stringify({ instance: 'rcdj32ln', install_dir: realInstall }),
		);
		expect((await stateOf(join(linkedInstall, 'dedalo'))).instance).toBe('rcdj32ln');
		// control: a symlink to ANOTHER folder is not the same folder
		const otherInstall = join(host, 'var/home/ded_rcdj32other');
		mkdirSync(otherInstall, { recursive: true });
		symlinkSync(otherInstall, join(host, 'other_link'));
		files.set(
			`${REGISTRY}/rcdj32ln.json`,
			JSON.stringify({ instance: 'rcdj32ln', install_dir: join(host, 'other_link') }),
		);
		expect((await stateOf(tree)).instance).toBeNull();
	});

	test('RCY-080: a run that swapped code is VERIFIED only by its target tree', async () => {
		const swapping = {
			...journalOf([{ release: '7.1.0', step: { kind: 'code' } }]),
			to: { release: '7.1.0', data: '7.1.0', model: '7.1.0', digest: 'd'.repeat(64) },
		};
		const verdictOn = async (
			tree: { release: string; digest: string | null },
			run: RunJournal = swapping,
		) =>
			(await verifyRun(run, reads({ bootedTree: () => tree }))).verdicts.find(
				(v) => v.id === 'booted_is_target',
			)?.ok;
		// the previous tree the supervisor put back
		expect(await verdictOn({ release: '7.0.1', digest: 'o'.repeat(64) })).toBe(false);
		// a developer build: same version, the OLD digest — not the target
		expect(await verdictOn({ release: '7.1.0', digest: 'o'.repeat(64) })).toBe(false);
		expect(await verdictOn({ release: '7.1.0', digest: 'd'.repeat(64) })).toBe(true);
		// no code phase (ontology-only): the run applies to the tree it started on
		const ontologyOnly = { ...journalOf([{ release: '7.0.1', step: { kind: 'ontology' } }]) };
		expect(await verdictOn({ release: '7.0.1', digest: null }, ontologyOnly)).toBe(true);
	});

	test('a target model the shipped catalog does not know → data_model red, not VERIFIED', async () => {
		// 7.1.0 is above every shipped release: its model is unknown, an honest red.
		const result = await verifyRun(journal, reads());
		expect(result.verdicts.map((v) => v.id)).toEqual([
			'booted_is_target',
			'schema_clean',
			'data_version',
			'data_model',
			'host_units',
		]);
		expect(result.verdicts.find((v) => v.id === 'schema_clean')?.ok).toBe(true);
		expect(result.verdicts.find((v) => v.id === 'data_version')?.ok).toBe(true);
		expect(result.verdicts.find((v) => v.id === 'data_model')?.ok).toBe(false);
		expect(result.verified).toBe(false);
	});

	test('a pending migration, a drifted hash, a behind database, a throwing read: each is red, by name', async () => {
		const pending = await verifyRun(
			journal,
			reads({ pendingBootMigrations: async () => ['0015_x.sql'] }),
		);
		expect(pending.verified).toBe(false);
		const schemaOf = (run: { verdicts: { id: string }[] }) =>
			run.verdicts.find((v) => v.id === 'schema_clean');
		expect(schemaOf(pending)).toMatchObject({
			detail: expect.stringContaining('pending: 0015_x.sql'),
		});
		const drifted = await verifyRun(
			journal,
			reads({ recordedHashes: async () => [{ version: '0001_a.sql', sha256: 'f'.repeat(64) }] }),
		);
		expect(schemaOf(drifted)).toMatchObject({
			detail: expect.stringContaining('hash differs from the ledger: 0001_a.sql'),
		});
		// RDA-391: a migration this release does not ship (what a code rollback leaves)
		const foreign = reads({
			recordedHashes: async () => [
				{ version: '0001_a.sql', sha256: migrationSha256('A') },
				{ version: '0099_later.sql', sha256: 'e'.repeat(64) },
			],
		});
		const noCode = { ...journal, plan: journal.plan.filter((entry) => entry.step.kind !== 'code') };
		const withCode = {
			...journal,
			plan: [{ release: '7.0.1', step: { kind: 'code' as const } }, ...noCode.plan],
		};
		for (const [run, ok] of [
			[noCode, true],
			[withCode, false],
		] as const) {
			const verdict = schemaOf(await verifyRun(run, foreign));
			expect(verdict).toMatchObject({
				ok,
				detail: expect.stringContaining('not in this one: 0099_later.sql'),
			});
			expect(verdict).not.toMatchObject({ detail: expect.stringContaining('hash differs') });
		}
		const behind = await verifyRun(journal, reads({ installedDataVersion: async () => [7, 0, 0] }));
		expect(behind.verdicts.find((v) => v.id === 'data_version')?.ok).toBe(false);
		const broken = await verifyRun(
			journal,
			reads({
				ledger: async () => {
					throw new Error('gone');
				},
			}),
		);
		expect(schemaOf(broken)).toMatchObject({ id: 'schema_clean', ok: false });
		expect(broken.verified).toBe(false);
	});
});

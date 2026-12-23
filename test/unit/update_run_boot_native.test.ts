/**
 * THE BOOT'S VIEW OF THE UPDATE RUN (update audit 2026-10-29, Phase 2 #6/#15) —
 * src/core/update/run/boot.ts, over scratch run roots (no database, no network).
 *
 *  - readBootRun: no journal → null; a terminal run → null; a non-terminal run
 *    whose only phase is pre-swap (ontology) → ownsBoot false; a run whose code
 *    phase started (running or ok) → ownsBoot true; a torn journal → null AND a
 *    loud console.error naming the file (it blocks every new run);
 *  - bootRunDecision, fed the BootRun objects readBootRun returned, so the two
 *    compose: a smoke boot does nothing; no run → boot + online migrations, no
 *    resume; a pre-swap run → migrations AND a resume; a run owning the boot →
 *    no boot runner, no online lane, a resume.
 *  - RCD-11: a run that ENDED NEEDS_DB_RESTORE and no human closed claims the
 *    boot's CONFIRMATION (not its migrations): the next restart of the same tree
 *    (ok verdict) leaves the needs_restore sentinel untouched, runs no
 *    post-confirm hook (the Publication API push), keeps the run on /health;
 *    after `update abort` (closeRestore) the same boot confirms.
 */

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { type BootSchemaVerdict, runBootSchema } from '../../install/db/migrate.ts';
import { readInstalledDataVersionStrict } from '../../src/core/area_maintenance/backup.ts';
import { ensureSearchStores } from '../../src/core/db/db_assets.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { withEncodingRecheck } from '../../src/core/install/database_encoding_boot.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	type CodeUpdateSentinel,
	confirmBootedCodeUpdate,
	markCrossingSentinel,
	markFailedBootSchema,
} from '../../src/core/update/boot_confirm.ts';
import {
	type DataVersionState,
	readDataVersionState,
	recordBootSchemaVerdict,
	refreshDataVersionState,
} from '../../src/core/update/boot_state.ts';
import { DEDALO_ENGINE_VERSION } from '../../src/core/update/build_stamp.ts';
import { INSTALLED_DIGEST } from '../../src/core/update/install_stamp.ts';
import {
	BOOT_DATA_VERSION_RETRY_MS,
	type BootRun,
	type BootSchemaSeams,
	bootRunDecision,
	readBootRun,
	runBootSchemaPreamble,
	settleBootConfirmation,
} from '../../src/core/update/run/boot.ts';
import {
	BOOT_SCHEMA_READERS,
	migrationRunUnreached,
	productionBootSchemaSeams,
} from '../../src/core/update/run/boot_schema_seams.ts';
import { resumeUpdateRun } from '../../src/core/update/run/executor.ts';
import {
	closeRestore,
	createRunJournal,
	finishPhase,
	type RunJournal,
	readRunJournals,
	startPhase,
	transition,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';
import { productionRunEffects } from '../../src/core/update/run/production.ts';
import { stripComments } from '../helpers/strip_comments.ts';

/** A database on this engine's data version: the decision's ordinary input. */
const OK_VERSION: DataVersionState = { state: 'ok', installed: '7.0.0', code: '7.0.0' };

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), 'dedalo_update_boot_'));
	roots.push(root);
	return root;
}

/** A run of [ontology, code, schema] advanced `phasesOk` phases, optionally with the next running. */
function runAt(phasesOk: number, running = false): RunJournal {
	let journal = createRunJournal({
		from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
		to: { release: '7.0.2', data: '7.0.0', model: '7.0.0' },
		plan: [
			{ release: '7.0.2', step: { kind: 'ontology' } },
			{ release: '7.0.2', step: { kind: 'code' } },
			{ release: '7.0.2', step: { kind: 'schema' } },
		],
	});
	journal = transition(journal, 'PREFLIGHT_OK');
	journal = transition(journal, 'BACKED_UP');
	for (let at = 0; at < phasesOk; at++) journal = finishPhase(startPhase(journal), 'ok', {});
	return running ? startPhase(journal) : journal;
}

/** Plant `journal` in a fresh root and read the boot's view of it. */
async function bootRunOf(journal: RunJournal): Promise<{ root: string; run: BootRun | null }> {
	const root = scratch();
	await writeRunJournal(root, journal);
	expect(readdirSync(root)).toEqual([`${journal.run_id}.json`]);
	return { root, run: await readBootRun(root) };
}

describe('readBootRun: which run, if any, this boot belongs to', () => {
	test('no journal (a missing root, an empty root) → null', async () => {
		expect(await readBootRun(join(scratch(), 'absent'))).toBeNull();
		expect(await readBootRun(scratch())).toBeNull();
	});

	test('a non-terminal run with only its ontology phase (pre-swap) → ownsBoot false', async () => {
		for (const journal of [runAt(0, true), runAt(1)]) {
			const { run } = await bootRunOf(journal);
			expect(run?.journal.run_id).toBe(journal.run_id);
			expect(run?.journal.phases.map((phase) => phase.step.kind)).toEqual(['ontology']);
			expect(run?.ownsBoot).toBe(false);
		}
	});

	test('a run whose code phase started (running, or ok) → ownsBoot true', async () => {
		for (const journal of [runAt(1, true), runAt(2), runAt(2, true)]) {
			const { run } = await bootRunOf(journal);
			expect(run?.journal.run_id).toBe(journal.run_id);
			expect(run?.journal.phases.some((phase) => phase.step.kind === 'code')).toBe(true);
			expect(run?.ownsBoot).toBe(true);
		}
	});

	test('a terminal run → null', async () => {
		const ended = transition(runAt(1), 'ABANDONED', 'ended by a human');
		expect(ended.state).toBe('ABANDONED');
		const { run } = await bootRunOf(ended);
		expect(run).toBeNull();
	});

	test('a torn journal → null, said loudly with the file', async () => {
		const root = scratch();
		const torn = join(root, '20261030T000000Z_deadbeef.json');
		writeFileSync(torn, '{"format":1,"run_id":"20261030T0');
		const spy = spyOn(console, 'error').mockImplementation(() => {});
		try {
			expect(await readBootRun(root)).toBeNull();
			expect(spy).toHaveBeenCalledTimes(1);
			const logged = String(spy.mock.calls[0]?.[0]);
			expect(logged).toContain(torn);
			// one structured line (P3-3 / b49cfd4b9b): the event says it, the reason says why
			expect(logged).toContain('journal_unreadable');
			expect(logged).toContain('reason=not valid JSON');
		} finally {
			spy.mockRestore();
		}
	});
});

describe('bootRunDecision: what this boot does, composed with readBootRun', () => {
	test('smoke boot → nothing at all, even when a run owns the boot', async () => {
		const { run } = await bootRunOf(runAt(2));
		expect(run?.ownsBoot).toBe(true);
		const nothing = {
			bootMigrations: false,
			onlineMigrations: false,
			resumeRun: false,
			confirmSentinel: false,
			confirmNeedsRestore: false,
		};
		expect(bootRunDecision(true, run, OK_VERSION)).toEqual(nothing);
		expect(bootRunDecision(true, null, OK_VERSION)).toEqual(nothing);
	});

	test('RCX-069: an unreachable (older-major) or unread data version → nothing at all, even with no run', async () => {
		const nothing = {
			bootMigrations: false,
			onlineMigrations: false,
			resumeRun: false,
			confirmSentinel: false,
			confirmNeedsRestore: false,
		};
		const v6: DataVersionState = { state: 'unreachable', installed: '6.9.1', code: '7.0.0' };
		expect(bootRunDecision(false, null, v6)).toEqual(nothing);
		expect(bootRunDecision(false, null, null)).toEqual(nothing);
		const { run } = await bootRunOf(runAt(2));
		expect(bootRunDecision(false, run, v6)).toEqual(nothing);
		// SEC7-057: an ahead DB stands still too (never migrate or confirm under older code)
		expect(bootRunDecision(false, null, { ...OK_VERSION, state: 'ahead' })).toEqual(nothing);
		// every other state migrates as before (pending is what "Update data" moves)
		for (const state of ['ok', 'pending', 'unknown'] as const) {
			expect(bootRunDecision(false, null, { ...OK_VERSION, state }).bootMigrations).toBe(true);
		}
	});

	test('no run → boot + online migrations, no resume', async () => {
		const run = await readBootRun(scratch());
		expect(run).toBeNull();
		expect(bootRunDecision(false, run, OK_VERSION)).toEqual({
			bootMigrations: true,
			onlineMigrations: true,
			resumeRun: false,
			confirmSentinel: true,
			confirmNeedsRestore: true,
		});
	});

	test('a pre-swap run → the boot runs its migrations AND resumes the run', async () => {
		const { run } = await bootRunOf(runAt(1));
		expect(run?.ownsBoot).toBe(false);
		expect(bootRunDecision(false, run, OK_VERSION)).toEqual({
			bootMigrations: true,
			onlineMigrations: true,
			resumeRun: true,
			confirmSentinel: false,
			confirmNeedsRestore: false,
		});
	});

	test('a run owning the boot → no boot runner, no online lane, a resume', async () => {
		const { run } = await bootRunOf(runAt(2));
		expect(run?.ownsBoot).toBe(true);
		expect(bootRunDecision(false, run, OK_VERSION)).toEqual({
			bootMigrations: false,
			onlineMigrations: false,
			resumeRun: true,
			confirmSentinel: false,
			confirmNeedsRestore: false,
		});
	});
});

describe('RDA-255: the previous tree over a database AHEAD of it still ends the run it cannot continue', () => {
	/** The previous code put back by hand: neither the run's release nor its digest. */
	const PREVIOUS = { release: '7.0.1', digest: null };
	const AHEAD: DataVersionState = { state: 'ahead', installed: '7.1.0', code: '7.0.0' };

	/** An incompatible 7.1.0: code ok, its data rung committed, the next phase running. */
	function crossedRun(): RunJournal {
		let journal = createRunJournal({
			from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
			to: { release: '7.1.0', data: '7.1.0', model: '7.1.0' },
			plan: [
				{ release: '7.1.0', step: { kind: 'code' } },
				{ release: '7.1.0', step: { kind: 'data' } },
				{ release: '7.1.0', step: { kind: 'ancillary' } },
			],
		});
		journal = transition(transition(journal, 'PREFLIGHT_OK'), 'BACKED_UP');
		journal = { ...journal, backup: { path: '/b/run.dump', taken: null, waivedBy: null } };
		for (let at = 0; at < 2; at++) journal = finishPhase(startPhase(journal), 'ok', {});
		return startPhase(journal);
	}

	test('resumed only to be ended: NEEDS_DB_RESTORE naming the backup; nothing migrates, nothing confirms', async () => {
		const root = scratch();
		await writeRunJournal(root, crossedRun());
		const run = await readBootRun(root, PREVIOUS);
		const decision = bootRunDecision(false, run, AHEAD);
		expect(decision).toEqual({
			bootMigrations: false,
			onlineMigrations: false,
			resumeRun: true,
			confirmSentinel: false,
			confirmNeedsRestore: false,
		});
		const effects = productionRunEffects(null, null, undefined, {
			runsRoot: root,
			sentinelPath: null,
			startOnlineLane: () => {
				throw new Error('the online lane started over a database ahead of the code');
			},
		});
		await resumeUpdateRun({
			...effects,
			lock: async () => ({ release: async () => {} }),
			bootedRelease: () => PREVIOUS.release,
			bootedDigest: () => PREVIOUS.digest,
		});
		const [ended] = await readRunJournals(root);
		const journal = ended?.ok === true ? ended.journal : null;
		expect(journal?.state).toBe('NEEDS_DB_RESTORE');
		expect(journal?.restore?.backup).toBe('/b/run.dump');
	});

	test('controls: the run on ITS OWN tree stands still over an ahead database; so does any run over an unreachable one', async () => {
		const root = scratch();
		const journal = crossedRun();
		await writeRunJournal(root, journal);
		const target = { release: '7.1.0', digest: null };
		expect(bootRunDecision(false, await readBootRun(root, target), AHEAD).resumeRun).toBe(false);
		const run = await readBootRun(root, PREVIOUS);
		expect(bootRunDecision(false, run, { ...AHEAD, state: 'unreachable' }).resumeRun).toBe(false);
	});
});

/** A run that crossed the model at its schema phase and ENDED NEEDS_DB_RESTORE. */
function restoreRun(): RunJournal {
	const failed = finishPhase(startPhase(runAt(2)), 'failed', { error: 'data rung failed' });
	return transition(failed, 'NEEDS_DB_RESTORE', 'the data model was crossed');
}

/** A sentinel of THIS tree at `status`, in a scratch backup root. */
function plantSentinel(status: CodeUpdateSentinel['status']): string {
	const path = join(scratch(), 'last_code_update.json');
	const sentinel: CodeUpdateSentinel = {
		version: DEDALO_ENGINE_VERSION,
		previousVersion: '7.0.1',
		updateMode: 'tree_swap',
		stamp: '20261128T000000Z',
		backupDir: '/nonexistent/backup',
		...(INSTALLED_DIGEST === null ? {} : { installDigest: INSTALLED_DIGEST }),
		status,
		rollback_attempted: false,
	};
	writeFileSync(path, JSON.stringify(sentinel));
	return path;
}

function statusOf(path: string): string {
	return (JSON.parse(readFileSync(path, 'utf8')) as CodeUpdateSentinel).status;
}

const OK_VERDICT = {
	state: 'ok',
	applied: [],
	deferred: [],
	schemaMoved: false,
	error: null,
} as const;

/** The boot's post-listen confirmation over scratch roots, as server.ts drives it. */
async function bootOnce(root: string, sentinelPath: string): Promise<{ hookCalls: number }> {
	const run = await readBootRun(root);
	let hookCalls = 0;
	await settleBootConfirmation(
		bootRunDecision(false, run, OK_VERSION),
		run,
		{ ...OK_VERDICT, applied: [], deferred: [] },
		() => {
			hookCalls++;
		},
		() => false,
		(hook, verdict, needsRestore) =>
			confirmBootedCodeUpdate(sentinelPath, undefined, undefined, hook, verdict, needsRestore),
	);
	return { hookCalls };
}

describe('RCD-11: an unclosed NEEDS_DB_RESTORE run is never confirmed by a restart', () => {
	test('readBootRun: the unclosed restore run claims the confirmation, not the migrations', async () => {
		const journal = restoreRun();
		expect(journal.state).toBe('NEEDS_DB_RESTORE');
		const { run } = await bootRunOf(journal);
		expect(run?.journal.run_id).toBe(journal.run_id);
		expect(run?.restorePending).toBe(true);
		expect(run?.ownsBoot).toBe(false);
		expect(bootRunDecision(false, run, OK_VERSION)).toEqual({
			bootMigrations: false,
			onlineMigrations: false,
			resumeRun: false,
			confirmSentinel: true,
			confirmNeedsRestore: false,
		});
	});

	test('a restart of the same tree (ok verdict): sentinel stays needs_restore, no hook', async () => {
		const root = scratch();
		await writeRunJournal(root, restoreRun());
		const sentinel = plantSentinel('needs_restore');
		const spy = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const { hookCalls } = await bootOnce(root, sentinel);
			expect(statusOf(sentinel)).toBe('needs_restore');
			expect(hookCalls).toBe(0);
			const logged = spy.mock.calls.map((call) => String(call[0])).join('\n');
			expect(logged).toContain('NEEDS_DB_RESTORE');
			expect(logged).toContain('update abort');
		} finally {
			spy.mockRestore();
		}
	});

	test('review: a PENDING sentinel (the code restore remedy) under the unclosed run IS confirmed, hook once', async () => {
		const root = scratch();
		await writeRunJournal(root, restoreRun());
		const sentinel = plantSentinel('pending');
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		const logs = spyOn(console, 'log').mockImplementation(() => {});
		try {
			const { hookCalls } = await bootOnce(root, sentinel);
			expect(statusOf(sentinel)).toBe('confirmed');
			expect(hookCalls).toBe(1);
			const logged = errors.mock.calls.map((call) => String(call[0])).join('\n');
			expect(logged).toContain('update abort');
		} finally {
			errors.mockRestore();
			logs.mockRestore();
		}
	});

	test('review: an unreadable journal beside the unclosed run does not hide it — needs_restore stays, no hook', async () => {
		const root = scratch();
		const journal = restoreRun();
		await writeRunJournal(root, journal);
		writeFileSync(join(root, '20261030T000000Z_deadbeef.json'), '{"format":1,"run_id":"2026');
		const sentinel = plantSentinel('needs_restore');
		const spy = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const run = await readBootRun(root);
			expect(run?.journal.run_id).toBe(journal.run_id);
			expect(run?.restorePending).toBe(true);
			const { hookCalls } = await bootOnce(root, sentinel);
			expect(statusOf(sentinel)).toBe('needs_restore');
			expect(hookCalls).toBe(0);
		} finally {
			spy.mockRestore();
		}
	});

	test('after `update abort` (closeRestore) the same boot confirms and runs the hook once', async () => {
		const root = scratch();
		const journal = restoreRun();
		await writeRunJournal(root, closeRestore(journal, 'repaired forward'));
		expect(await readBootRun(root)).toBeNull();
		const sentinel = plantSentinel('needs_restore');
		const spy = spyOn(console, 'log').mockImplementation(() => {});
		try {
			const { hookCalls } = await bootOnce(root, sentinel);
			expect(statusOf(sentinel)).toBe('confirmed');
			expect(hookCalls).toBe(1);
		} finally {
			spy.mockRestore();
		}
	});

	test('control: no run at all → a needs_restore sentinel is confirmed (human repair, no run)', async () => {
		const sentinel = plantSentinel('needs_restore');
		const spy = spyOn(console, 'log').mockImplementation(() => {});
		try {
			const { hookCalls } = await bootOnce(scratch(), sentinel);
			expect(statusOf(sentinel)).toBe('confirmed');
			expect(hookCalls).toBe(1);
		} finally {
			spy.mockRestore();
		}
	});

	test('/health keeps the run: facts of the unclosed restore run, owning no boot', async () => {
		const { run } = await bootOnce_facts();
		expect(run?.state).toBe('NEEDS_DB_RESTORE');
		expect(run?.owns_boot).toBe(false);
	});

	test('the crossing sentinel names the run that set needs_restore', async () => {
		const sentinel = plantSentinel('pending');
		const spy = spyOn(console, 'log').mockImplementation(() => {});
		try {
			await markCrossingSentinel('20261128T000000000Z_rcd11', '7.0.2 schema', sentinel);
		} finally {
			spy.mockRestore();
		}
		const written = JSON.parse(readFileSync(sentinel, 'utf8')) as CodeUpdateSentinel;
		expect(written.status).toBe('needs_restore');
		expect(written.needs_restore_run).toBe('20261128T000000000Z_rcd11');
	});
});

/** The /health facts the boot records for the unclosed restore run (server.ts: runFactsOf). */
async function bootOnce_facts() {
	const { runFactsOf } = await import('../../src/core/update/run/production.ts');
	const { run } = await bootRunOf(restoreRun());
	if (run === null) throw new Error('the unclosed restore run must claim the boot');
	return { run: runFactsOf(run.journal) };
}

/**
 * W8 review1 #4 (RCX-069) — the pre-listen composition (runBootSchemaPreamble) is
 * driven with spy seams. An older-major database (`unreachable`) must reach NO
 * migration seam and NO backfill seam, and the data version must be read BEFORE
 * either runs on a reachable one. Reading the version after the migrations inside
 * boot.ts is red here; that server.ts RUNS this composition, with the production
 * seams, and moves nothing outside it, is the next describe (W8b #1/#3).
 */
describe('runBootSchemaPreamble: the data version is classified before anything moves (RCX-069)', () => {
	const V6: DataVersionState = { state: 'unreachable', installed: '6.9.1', code: '7.0.0' };

	function spies(run: BootRun | null, version: DataVersionState) {
		const calls: string[] = [];
		const seams: BootSchemaSeams = {
			readRun: async () => {
				calls.push('readRun');
				return run;
			},
			recordRun: () => {
				calls.push('recordRun');
			},
			readDataVersion: async () => {
				calls.push('readDataVersion');
				return version;
			},
			refreshDataVersion: async () => {
				calls.push('refreshDataVersion');
			},
			runMigrations: async () => {
				calls.push('runMigrations');
				return 'ran';
			},
			provisionSearchStores: async () => {
				calls.push('provisionSearchStores');
			},
			wait: async (ms) => {
				calls.push(`wait:${ms}`);
			},
			hold: async () => {
				calls.push('hold');
			},
		};
		return { calls, seams };
	}

	test('a v6 (unreachable) database, no run: no migration, no backfill — the version is only refreshed', async () => {
		const { calls, seams } = spies(null, V6);
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const out = await runBootSchemaPreamble(false, seams);
			expect(out.decision.bootMigrations).toBe(false);
			expect(out.dataVersion).toEqual(V6);
		} finally {
			errors.mockRestore();
		}
		expect(calls).toEqual(['readRun', 'readDataVersion', 'refreshDataVersion']);
	});

	test('a v6 (unreachable) database under a run in flight that does not own the boot: still nothing moves', async () => {
		const { run } = await bootRunOf(runAt(1));
		expect(run?.ownsBoot).toBe(false);
		// control: the same run on a reachable database DOES migrate
		expect(bootRunDecision(false, run, OK_VERSION).bootMigrations).toBe(true);
		const { calls, seams } = spies(run, V6);
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			await runBootSchemaPreamble(false, seams);
		} finally {
			errors.mockRestore();
		}
		expect(calls).not.toContain('runMigrations');
		expect(calls).not.toContain('provisionSearchStores');
	});

	test('control: a reachable database is classified FIRST, then migrated, refreshed, backfilled', async () => {
		const { calls, seams } = spies(null, OK_VERSION);
		await runBootSchemaPreamble(false, seams);
		expect(calls).toEqual([
			'readRun',
			'readDataVersion',
			'runMigrations',
			'refreshDataVersion',
			'provisionSearchStores',
		]);
	});

	// RCY-079/113 + S3-48 (OWNER 2026-12-12, listen first): an unread version is
	// never given up on — the boot HOLDS (seams.hold: /health red, nothing else
	// served) and retries, the last wait repeating, until the read answers. No exit.
	test('RDA-289: under an unclosed NEEDS_DB_RESTORE run nothing migrates, and the boot line says what lifts it', async () => {
		const { run } = await bootRunOf(restoreRun());
		const { calls, seams } = spies(run, OK_VERSION);
		const lines: string[] = [];
		const log = spyOn(console, 'log').mockImplementation((...args) => {
			lines.push(args.join(' '));
		});
		try {
			await runBootSchemaPreamble(false, seams);
		} finally {
			log.mockRestore();
		}
		expect(calls).not.toContain('runMigrations');
		const said = lines.find((line) => line.includes(run?.journal.run_id ?? '?')) ?? '';
		expect(said).toContain('NEEDS_DB_RESTORE');
		expect(said).toContain('restarted');
		expect(said, 'nothing resumes a terminal run').not.toContain('resumed after listen');
	});

	test('RCY-079/113: an UNREAD version holds and is retried PAST the schedule — nothing moves until it reads', async () => {
		const { calls, seams } = spies(null, OK_VERSION);
		const unreadReads = BOOT_DATA_VERSION_RETRY_MS.length + 3;
		let reads = 0;
		seams.readDataVersion = async () => {
			calls.push('readDataVersion');
			reads += 1;
			return reads <= unreadReads ? null : OK_VERSION;
		};
		const out = await runBootSchemaPreamble(false, seams);
		expect(out.dataVersion).toEqual(OK_VERSION);
		expect(out.decision.bootMigrations).toBe(true);
		const lastDelay = BOOT_DATA_VERSION_RETRY_MS.at(-1) as number;
		const waits = [...BOOT_DATA_VERSION_RETRY_MS, lastDelay, lastDelay, lastDelay];
		const unreadCycle = waits.flatMap((ms) => ['readDataVersion', 'hold', `wait:${ms}`]);
		expect(calls).toEqual([
			'readRun',
			...unreadCycle,
			'readDataVersion',
			'runMigrations',
			'refreshDataVersion',
			'provisionSearchStores',
		]);
		// the longest wait is a minute: a database that comes back is met within one
		expect(lastDelay).toBeLessThanOrEqual(60_000);
	});

	test('RCY-113: a read that answers after a blip classifies and migrates (held meanwhile)', async () => {
		const { calls, seams } = spies(null, OK_VERSION);
		let reads = 0;
		seams.readDataVersion = async () => {
			calls.push('readDataVersion');
			reads += 1;
			return reads < 3 ? null : OK_VERSION;
		};
		await runBootSchemaPreamble(false, seams);
		expect(calls).toEqual([
			'readRun',
			'readDataVersion',
			'hold',
			`wait:${BOOT_DATA_VERSION_RETRY_MS[0]}`,
			'readDataVersion',
			'hold',
			`wait:${BOOT_DATA_VERSION_RETRY_MS[1]}`,
			'readDataVersion',
			'runMigrations',
			'refreshDataVersion',
			'provisionSearchStores',
		]);
	});

	test('control: a version read at once never holds', async () => {
		const { calls, seams } = spies(null, OK_VERSION);
		await runBootSchemaPreamble(false, seams);
		expect(calls).not.toContain('hold');
	});

	test('RCY-113: a migration run the outage cut (unreached) holds, then CLASSIFIES AGAIN before migrating again', async () => {
		const { calls, seams } = spies(null, OK_VERSION);
		let runs = 0;
		seams.runMigrations = async () => {
			calls.push('runMigrations');
			runs += 1;
			return runs === 1 ? 'unreached' : 'ran';
		};
		await runBootSchemaPreamble(false, seams);
		expect(calls).toEqual([
			'readRun',
			'readDataVersion',
			'runMigrations',
			'hold',
			`wait:${BOOT_DATA_VERSION_RETRY_MS[0]}`,
			'readDataVersion',
			'runMigrations',
			'refreshDataVersion',
			'provisionSearchStores',
		]);
	});

	test('RCY-113: a failed run is an outage only when the database stops answering', async () => {
		const failed: BootSchemaVerdict = {
			state: 'failed',
			applied: [],
			deferred: [],
			schemaMoved: null,
			error: 'connection refused',
		};
		let probes = 0;
		const down = async () => {
			probes += 1;
			return false;
		};
		expect(await migrationRunUnreached(failed, down)).toBe(true);
		expect(await migrationRunUnreached(failed, async () => true)).toBe(false);
		expect(await migrationRunUnreached({ ...failed, state: 'ok', error: null }, down)).toBe(false);
		expect(probes).toBe(1); // an ok run never probes
	});

	test('a smoke boot reads nothing and moves nothing', async () => {
		const { calls, seams } = spies(null, OK_VERSION);
		await runBootSchemaPreamble(true, seams);
		expect(calls).toEqual([]);
		// Floor: the same spies on a non-smoke boot DO record, so the empty list measures.
		const control = spies(null, OK_VERSION);
		await runBootSchemaPreamble(false, control.seams);
		expect(control.calls.length).toBeGreaterThan(0);
	});
});

/**
 * W8b review #1/#3 (RCX-069) — THE SERVER WIRING. The spies above prove the
 * composition; these prove server.ts runs it: the production seams
 * (run/boot_schema_seams.ts) read the data version through the STRICT reader,
 * and server.ts calls runBootSchemaPreamble exactly once, handed those seams,
 * with no migration / backfill / failed-schema mark anywhere outside them — a
 * runBootSchema() hoisted above the preamble (the review's scenario) is red.
 *
 * W8b r3 #8: judged by what server.ts BINDS, not by call spellings. Every
 * import (static, or a dynamic import whose result is kept) is parsed, its
 * module loaded, and the bound value compared BY IDENTITY with the movers —
 * so an alias (`import { runBootSchema as r }`), a namespace import of the
 * mover's module, or a re-export barrel is red. Not covered (stated, not
 * gated): a NEW helper module server.ts imports that itself calls a mover —
 * server.ts's import closure is the whole src/core graph (the boot warm-up),
 * which legitimately holds the update engine's callers.
 */

type AstNode = { type: string; [key: string]: unknown };
/**
 * One value a module binds from another. `imported` is the export it reads
 * ('*' = the whole namespace); `specifier` null = a COMPUTED dynamic import
 * whose result is kept (unjudgeable, so red).
 */
interface ImportBinding {
	specifier: string | null;
	imported: string;
	local: string;
	line: number;
}

/** Depth-first walk with the parent chain (parents[parents.length - 1] is the direct parent). */
function walkAst(
	node: unknown,
	visit: (node: AstNode, parents: AstNode[]) => void,
	parents: AstNode[] = [],
): void {
	if (Array.isArray(node)) {
		for (const child of node) walkAst(child, visit, parents);
		return;
	}
	if (node === null || typeof node !== 'object' || typeof (node as AstNode).type !== 'string')
		return;
	const current = node as AstNode;
	visit(current, parents);
	parents.push(current);
	for (const [key, child] of Object.entries(current)) {
		if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments') continue;
		if (typeof child === 'object') walkAst(child, visit, parents);
	}
	parents.pop();
}

const nameOf = (node: AstNode): string =>
	node.type === 'Identifier' ? String(node.name) : String(node.value);
const lineOf = (node: AstNode): number => (node.loc as { start: { line: number } }).start.line;
const parseModule = (source: string): AstNode =>
	parse(source, { sourceType: 'module', plugins: ['typescript'] }).program as unknown as AstNode;

/** What a dynamic import's RESULT is bound to: nothing (evaluated, discarded), named keys, or the namespace. */
function dynamicBindings(call: AstNode, source: AstNode, parents: AstNode[]): ImportBinding[] {
	const quasis = source.quasis as AstNode[] | undefined;
	const specifier =
		source.type === 'StringLiteral'
			? String(source.value)
			: source.type === 'TemplateLiteral' &&
					(source.expressions as unknown[]).length === 0 &&
					quasis
				? String((quasis[0]?.value as { cooked: string }).cooked)
				: null;
	const line = lineOf(call);
	let at = parents.length - 1;
	let held: AstNode = call;
	if (parents[at]?.type === 'AwaitExpression') {
		held = parents[at] as AstNode;
		at--;
	}
	const holder = parents[at];
	if (holder?.type === 'ExpressionStatement') return []; // evaluated, nothing kept (the warm-up)
	if (holder?.type === 'VariableDeclarator' && holder.init === held) {
		const id = holder.id as AstNode;
		if (id.type === 'ObjectPattern')
			return (id.properties as AstNode[]).map((property) =>
				property.type === 'RestElement' || property.computed === true
					? { specifier, imported: '*', local: '…rest', line }
					: {
							specifier,
							imported: nameOf(property.key as AstNode),
							local:
								(property.value as AstNode).type === 'Identifier'
									? nameOf(property.value as AstNode)
									: '?',
							line,
						},
			);
		return [{ specifier, imported: '*', local: id.type === 'Identifier' ? nameOf(id) : '?', line }];
	}
	return [{ specifier, imported: '*', local: '?', line }];
}

/** Every value `source` binds from another module: static imports (types skipped) and kept dynamic imports. */
function importBindings(source: string): ImportBinding[] {
	const bindings: ImportBinding[] = [];
	walkAst(parseModule(source), (node, parents) => {
		if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
			for (const specifier of node.specifiers as AstNode[]) {
				if (specifier.importKind === 'type') continue;
				bindings.push({
					specifier: String((node.source as AstNode).value),
					imported:
						specifier.type === 'ImportNamespaceSpecifier'
							? '*'
							: specifier.type === 'ImportDefaultSpecifier'
								? 'default'
								: nameOf(specifier.imported as AstNode),
					local: nameOf(specifier.local as AstNode),
					line: lineOf(node),
				});
			}
			return;
		}
		const callee = node.callee as AstNode | undefined;
		const dynamicSource =
			node.type === 'ImportExpression'
				? (node.source as AstNode)
				: node.type === 'CallExpression' &&
						(callee?.type === 'Import' ||
							(callee?.type === 'Identifier' && callee.name === 'require'))
					? (node.arguments as AstNode[])[0]
					: undefined;
		if (dynamicSource !== undefined)
			bindings.push(...dynamicBindings(node, dynamicSource, parents));
	});
	return bindings;
}

/** The values a binding reaches, loaded for real (a namespace reaches every export). */
async function boundValues(binding: ImportBinding, fromDir: string): Promise<unknown[]> {
	if (binding.specifier === null) return [];
	const loaded = (await import(Bun.resolveSync(binding.specifier, fromDir))) as Record<
		string,
		unknown
	>;
	return binding.imported === '*' ? Object.values(loaded) : [loaded[binding.imported]];
}

/** The schema movers that may run ONLY inside the production seams. */
const SCHEMA_MOVERS = new Map<unknown, string>([
	[runBootSchema, 'runBootSchema'],
	[ensureSearchStores, 'ensureSearchStores'],
	[markFailedBootSchema, 'markFailedBootSchema'],
	[readDataVersionState, 'readDataVersionState'],
	[refreshDataVersionState, 'refreshDataVersionState'],
]);

/** Every way `source` (a module in `fromDir`) binds a schema mover, under any local name. */
async function moversBoundBy(source: string, fromDir: string): Promise<string[]> {
	const found: string[] = [];
	for (const binding of importBindings(source)) {
		if (binding.specifier === null) {
			found.push(
				`line ${binding.line}: a computed dynamic import kept as ${binding.local} (unjudgeable)`,
			);
			continue;
		}
		for (const value of await boundValues(binding, fromDir)) {
			const mover = SCHEMA_MOVERS.get(value);
			if (mover !== undefined)
				found.push(`line ${binding.line}: ${binding.local} ← ${mover} (${binding.specifier})`);
		}
	}
	return found;
}
describe('server.ts runs the preamble with the production seams, and moves nothing outside them (W8b #1/#3)', () => {
	const REPO = join(import.meta.dir, '..', '..');
	const seamsSource = stripComments(
		readFileSync(join(REPO, 'src', 'core', 'update', 'run', 'boot_schema_seams.ts'), 'utf8'),
	);
	const count = (text: string, token: string) => text.split(token).length - 1;
	/** The `{…}` body of `async function <name>(` in `text` (brace-matched). */
	const bodyOf = (text: string, name: string): [number, number] => {
		const head = text.indexOf(`async function ${name}(`);
		expect(head, `${name} is defined`).toBeGreaterThan(-1);
		const open = text.indexOf('{', text.indexOf(')', head));
		let depth = 0;
		for (let i = open; i < text.length; i++) {
			if (text[i] === '{') depth++;
			else if (text[i] === '}' && --depth === 0) return [open, i];
		}
		throw new Error(`${name}: unbalanced body`);
	};

	test('the production seams read the data version through the STRICT reader', async () => {
		expect(BOOT_SCHEMA_READERS.installedDataVersion).toBe(readInstalledDataVersionStrict);
		// and the seam reads THROUGH its reader (a planted one decides the state)
		const v6 = productionBootSchemaSeams({ installedDataVersion: async () => [6, 9, 1] });
		expect((await v6.readDataVersion())?.state).toBe('unreachable');
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const torn = productionBootSchemaSeams({
				installedDataVersion: async () => {
					throw new Error('planted: the database refused the read');
				},
			});
			// RCY-079/113: a strict reader's failure is UNREAD (null) — never `unknown`,
			// which migrates (an empty read: a fresh install)
			expect(await torn.readDataVersion()).toBeNull();
			const empty = productionBootSchemaSeams({ installedDataVersion: async () => [] });
			expect((await empty.readDataVersion())?.state).toBe('unknown');
		} finally {
			errors.mockRestore();
		}
	});

	/**
	 * How many Identifier nodes named in `names` appear OUTSIDE import declarations
	 * (W8b r4 #2). Over-counts a same-named property key — the safe direction.
	 */
	const nonImportReferences = (source: string, names: Set<string>): number => {
		let found = 0;
		walkAst(parseModule(source), (node, parents) => {
			if (node.type !== 'Identifier' || !names.has(nameOf(node))) return;
			if (parents.some((parent) => parent.type === 'ImportDeclaration')) return;
			found += 1;
		});
		return found;
	};

	const SERVER_DIR = join(REPO, 'src');
	const serverRaw = readFileSync(join(SERVER_DIR, 'server.ts'), 'utf8');

	const FUNCTION_NODES = new Set([
		'FunctionDeclaration',
		'FunctionExpression',
		'ArrowFunctionExpression',
		'ObjectMethod',
		'ClassMethod',
		'ClassPrivateMethod',
	]);
	/** Expression nodes that evaluate a child only SOMETIMES (W8b r6). */
	const CONDITIONAL_NODES = new Set([
		'ConditionalExpression',
		'LogicalExpression',
		'OptionalCallExpression',
		'OptionalMemberExpression',
		'AssignmentPattern',
	]);
	/** The statement forms that hold a call and run it exactly once. */
	const ONCE_STATEMENTS = new Set(['VariableDeclaration', 'ExpressionStatement']);
	/**
	 * W8b r5 #2 / r6 — "exactly one call" counts call SITES, not runs: a site inside
	 * a loop, a wrapper function or a branch runs any number of times. So each call
	 * to a name in `names` must sit in a STATEMENT OF startServer's OWN BODY (the
	 * statement's parent is that function's block) that is a declaration or an
	 * expression statement (never a loop/if/try/switch/block, which hold a nested
	 * block), with nothing that evaluates it only sometimes between the statement
	 * and the call (`&&`, `?:`, `?.`, a destructuring default) — and the call is no
	 * optional call itself. Returns one line per call placed anywhere else.
	 */
	const misplacedCalls = (source: string, names: Set<string>): string[] => {
		const found: string[] = [];
		walkAst(parseModule(source), (node, parents) => {
			const callee = node.callee as AstNode | undefined;
			if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return;
			if (callee?.type !== 'Identifier' || !names.has(nameOf(callee))) return;
			const functions = parents.filter((parent) => FUNCTION_NODES.has(parent.type));
			const owner = functions[functions.length - 1];
			const ownerName =
				owner?.type === 'FunctionDeclaration' ? nameOf(owner.id as AstNode) : '(none)';
			const at = owner ? parents.indexOf(owner) : -1;
			// owner → its body block → the statement holding the call
			const block = parents[at + 1];
			const statement = parents[at + 2];
			const direct =
				functions.length === 1 &&
				ownerName === 'startServer' &&
				block?.type === 'BlockStatement' &&
				(block.body as AstNode[]).includes(statement as AstNode) &&
				ONCE_STATEMENTS.has(String(statement?.type)) &&
				node.type === 'CallExpression' &&
				!parents.slice(at + 3).some((parent) => CONDITIONAL_NODES.has(parent.type));
			if (!direct)
				found.push(`line ${lineOf(node)}: in ${ownerName}, ${functions.length} function(s) deep`);
		});
		return found;
	};

	/**
	 * W8b r6 — one site in startServer runs once per startServer() CALL: the
	 * references to startServer in server.ts, its own declaration's name excluded.
	 */
	const startServerReferences = (source: string): number => {
		let found = 0;
		walkAst(parseModule(source), (node, parents) => {
			if (node.type !== 'Identifier' || nameOf(node) !== 'startServer') return;
			const parent = parents[parents.length - 1];
			if (parent?.type === 'FunctionDeclaration' && parent.id === node) return;
			found += 1;
		});
		return found;
	};

	test('server.ts: exactly one preamble call, handed productionBootSchemaSeams({ hold })', async () => {
		// the local names bound to the two functions, BY IDENTITY (an alias counts)
		const localsOf = async (target: unknown): Promise<Set<string>> => {
			const locals = new Set<string>();
			for (const binding of importBindings(serverRaw)) {
				const values = await boundValues(binding, SERVER_DIR);
				if (!values.includes(target)) continue;
				// reached through a namespace, a call could not be counted by name
				expect(binding.imported, `line ${binding.line}: reached by a namespace`).not.toBe('*');
				locals.add(binding.local);
			}
			return locals;
		};
		const preamble = await localsOf(runBootSchemaPreamble);
		const seams = await localsOf(productionBootSchemaSeams);
		// RCZ-221: the ONE declared wrapper — the encoding re-ask around the data-version
		// read (database_encoding_boot.ts withEncodingRecheck), by identity, never any call
		const recheck = await localsOf(withEncodingRecheck);
		expect(preamble.size).toBe(1);
		expect(seams.size).toBe(1);
		expect(recheck.size).toBe(1);
		const calls: { callee: string; node: AstNode }[] = [];
		walkAst(parseModule(serverRaw), (node) => {
			const callee = node.callee as AstNode | undefined;
			if (node.type === 'CallExpression' && callee?.type === 'Identifier')
				calls.push({ callee: nameOf(callee), node });
		});
		// W8b r4 #2: a call through a LOCAL ALIAS (`const run = runBootSchemaPreamble`,
		// passing it on, a wrapper) is no call by its imported name. So each bound name
		// may appear in exactly ONE expression position outside its import — the callee
		// counted below. Any other reference is refused, whatever it does with the value.
		expect(nonImportReferences(serverRaw, preamble)).toBe(1);
		expect(nonImportReferences(serverRaw, seams)).toBe(1);
		const preambleCalls = calls.filter(({ callee }) => preamble.has(callee));
		expect(preambleCalls.length).toBe(1);
		const [, preambleArgument] = (preambleCalls[0]?.node.arguments ?? []) as AstNode[];
		expect(preambleArgument?.type).toBe('CallExpression');
		expect(recheck.has(nameOf(preambleArgument?.callee as AstNode))).toBe(true);
		const [seamsArgument, measuredArgument] = (preambleArgument?.arguments ?? []) as AstNode[];
		const [, , releaseArgument] = (preambleArgument?.arguments ?? []) as AstNode[];
		expect(((preambleArgument?.arguments ?? []) as AstNode[]).length).toBe(3);
		expect(measuredArgument?.type).toBe('Identifier');
		// the holding listener's release (a late refusal frees its socket before exit 78)
		expect(releaseArgument?.type).toBe('MemberExpression');
		expect(seamsArgument?.type).toBe('CallExpression');
		expect(seams.has(nameOf(seamsArgument?.callee as AstNode))).toBe(true);
		// The ONE collaborator server.ts may plant is the holding listener (it owns the
		// listeners): a reader, the migration run or the probe planted here would boot
		// production on something other than the strict reader and the real run.
		const planted = (seamsArgument?.arguments ?? []) as AstNode[];
		expect(planted.length).toBe(1);
		expect(planted[0]?.type).toBe('ObjectExpression');
		const properties = (planted[0]?.properties ?? []) as AstNode[];
		expect(properties.map((property) => property.type)).toEqual(['ObjectProperty']);
		expect(properties[0]?.computed).toBe(false);
		expect(nameOf(properties[0]?.key as AstNode)).toBe('hold');
		expect(calls.filter(({ callee }) => seams.has(callee)).length).toBe(1);
		// W8b r5 #2: the one site runs once — a statement of startServer's own body
		expect(misplacedCalls(serverRaw, preamble)).toEqual([]);
		// W8b r6: …and startServer runs once — server.ts calls it from one place
		// (`if (import.meta.main) void startServer()`), nothing else names it there
		expect(startServerReferences(serverRaw)).toBe(1);
	});

	test('planted controls (W8b r5 #2 / r6): the one call site in a loop, wrapper, branch, &&, ?: or ?. is refused; the bare statement passes; a second startServer() is counted', async () => {
		const preamble = new Set<string>();
		for (const binding of importBindings(serverRaw)) {
			if ((await boundValues(binding, SERVER_DIR)).includes(runBootSchemaPreamble))
				preamble.add(binding.local);
		}
		expect(preamble.size).toBe(1);
		const [local] = [...preamble];
		const start = serverRaw.indexOf(`const { bootRun, decision: bootDecision } = await ${local}(`);
		expect(start, 'the preamble statement is found').toBeGreaterThan(-1);
		const end = serverRaw.indexOf(');', start) + 2;
		const statement = serverRaw.slice(start, end);
		const plant = (wrapped: string) => serverRaw.slice(0, start) + wrapped + serverRaw.slice(end);
		const looped = plant(`for (let pass = 0; pass < 2; pass++) { ${statement} }`);
		const wrapper = plant(`const again = async () => { ${statement} };`);
		const branched = plant(`if (smokeBoot) { ${statement} }`);
		// W8b r6: expression-level branches, and an optional call
		const awaited = statement.slice(statement.indexOf('await '));
		const anded = plant(`const maybe = !smokeBoot && (${awaited.replace(/;$/, '')});`);
		const ternary = plant(`const maybe = smokeBoot ? null : ${awaited}`);
		const optional = plant(statement.replace(`${local}(`, `${local}?.(`));
		for (const planted of [looped, wrapper, branched, anded, ternary, optional]) {
			// the census this replaces is blind to each: still one site, one reference
			expect(nonImportReferences(planted, preamble)).toBe(1);
			expect(misplacedCalls(planted, preamble)).toHaveLength(1);
		}
		// the BARE statement form (`await preamble(…);`) runs once: allowed
		const bare = plant(awaited);
		expect(parseModule(bare)).toBeDefined();
		expect(misplacedCalls(bare, preamble)).toEqual([]);
		expect(misplacedCalls(serverRaw, preamble)).toEqual([]);
		// a second startServer() call runs the one site twice: counted
		expect(startServerReferences(`${serverRaw}\nvoid startServer();\n`)).toBe(2);
		expect(startServerReferences(serverRaw)).toBe(1);
	});

	test('planted control (W8b r4 #2): a second preamble call through a local alias is refused', async () => {
		const preamble = new Set<string>();
		for (const binding of importBindings(serverRaw)) {
			if ((await boundValues(binding, SERVER_DIR)).includes(runBootSchemaPreamble))
				preamble.add(binding.local);
		}
		const [local] = [...preamble];
		expect(local).toBeDefined();
		const aliased = `${serverRaw}\nconst again = ${local};\nawait again(false, {} as never);\n`;
		// the name-only call count stays 1 — the alias is invisible to it
		let byName = 0;
		walkAst(parseModule(aliased), (node) => {
			const callee = node.callee as AstNode | undefined;
			if (
				node.type === 'CallExpression' &&
				callee?.type === 'Identifier' &&
				preamble.has(nameOf(callee))
			)
				byName += 1;
		});
		expect(byName).toBe(1);
		expect(nonImportReferences(aliased, preamble)).toBe(2);
		expect(nonImportReferences(serverRaw, preamble)).toBe(1);
	});

	test('server.ts binds no migration, backfill, failed-schema mark or version read — under any name', async () => {
		expect(await moversBoundBy(serverRaw, SERVER_DIR)).toEqual([]);
		// floor: the census sees server.ts's imports at all (a parse that saw none is vacuous)
		expect(importBindings(serverRaw).length).toBeGreaterThanOrEqual(60);
	});

	test('planted controls: an aliased, a namespace and a destructured dynamic import are each red', async () => {
		const aliased = `${serverRaw}\nimport { runBootSchema as migrateNow } from '../install/db/migrate.ts';\nawait migrateNow();\n`;
		// the old spelling census was blind to it
		expect(count(stripComments(aliased), 'runBootSchema(')).toBe(0);
		expect(await moversBoundBy(aliased, SERVER_DIR)).toEqual([
			expect.stringContaining('migrateNow ← runBootSchema'),
		]);
		const namespace = `${serverRaw}\nimport * as versionState from './core/update/boot_state.ts';\n`;
		expect(await moversBoundBy(namespace, SERVER_DIR)).toEqual(
			expect.arrayContaining([
				expect.stringContaining('versionState ← readDataVersionState'),
				expect.stringContaining('versionState ← refreshDataVersionState'),
			]),
		);
		const dynamic = `${serverRaw}\nconst { ensureSearchStores: provision } = await import('./core/db/db_assets.ts');\n`;
		expect(await moversBoundBy(dynamic, SERVER_DIR)).toEqual([
			expect.stringContaining('provision ← ensureSearchStores'),
		]);
		const computed = `${serverRaw}\nconst loaded = await import(String(Date.now()));\n`;
		expect(await moversBoundBy(computed, SERVER_DIR)).toEqual([
			expect.stringContaining('unjudgeable'),
		]);
	});

	test('the seams module: each move sits inside the seam body productionBootSchemaSeams wires', () => {
		expect(seamsSource).toMatch(/runMigrations:\s*\(\)\s*=>\s*runBootMigrations\(readers\)/);
		expect(seamsSource).toMatch(/hold:\s*\(reason\)\s*=>\s*holdUnreached\(readers,\s*reason\)/);
		expect(seamsSource).toMatch(/provisionSearchStores:\s*provisionSearchStoresAtBoot\b/);
		const inside = (token: string, [from, to]: [number, number]) => {
			expect(count(seamsSource, token), token).toBe(1);
			const at = seamsSource.indexOf(token);
			expect(at > from && at < to, `${token} inside its seam body`).toBe(true);
		};
		// AB1: the run's collaborators are the readers (the outcome legs below drive
		// the very runMigrations / hold); this is only their wiring
		const migrations = bodyOf(seamsSource, 'runBootMigrations');
		inside('readers.runBootSchema(', migrations);
		inside('await migrationRunUnreached(', migrations);
		inside('readers.recordVerdict(', migrations);
		inside('readers.markFailed(', migrations);
		inside('readers.hold(', bodyOf(seamsSource, 'holdUnreached'));
		expect(seamsSource).toMatch(/\brunBootSchema:\s*\(\)\s*=>\s*runBootSchema\(\)/);
		expect(seamsSource).toMatch(/\bprobe:\s*\(\)\s*=>\s*probeDatabaseForConfirmation\(\)/);
		expect(count(seamsSource, 'await markFailedBootSchema(verdict)')).toBe(1);
		expect(BOOT_SCHEMA_READERS.recordVerdict).toBe(recordBootSchemaVerdict);
		inside('ensureSearchStores(', bodyOf(seamsSource, 'provisionSearchStoresAtBoot'));
	});

	/** A failed migration run's verdict (the schema did not land). */
	const FAILED: BootSchemaVerdict = {
		state: 'failed',
		applied: [],
		deferred: [],
		schemaMoved: null,
		error: 'planted: the run failed',
	} as BootSchemaVerdict;
	/** The production seams with a planted run, probe, recorder and marker; what they saw. */
	const plantedMigrations = (probeUp: boolean) => {
		const seen = { recorded: 0, marked: 0, probed: 0 };
		const seams = productionBootSchemaSeams({
			runBootSchema: async () => FAILED,
			probe: async () => {
				seen.probed++;
				return probeUp;
			},
			recordVerdict: () => {
				seen.recorded++;
			},
			markFailed: async () => {
				seen.marked++;
			},
		});
		return { seams, seen };
	};

	test('AB1/RCY-113: the PRODUCTION runMigrations — a failed run on a database that no longer answers is unreached: no verdict, no sentinel mark', async () => {
		const down = plantedMigrations(false);
		expect(await down.seams.runMigrations()).toBe('unreached');
		expect(down.seen).toEqual({ recorded: 0, marked: 0, probed: 1 });
		// control: the same failed run on a database that answers is a schema verdict
		const up = plantedMigrations(true);
		expect(await up.seams.runMigrations()).toBe('ran');
		expect(up.seen).toEqual({ recorded: 1, marked: 1, probed: 1 });
	});

	test('AB3/RCY-113: the PRODUCTION hold raises the holding listener and SETTLES (the preamble retries; no restart)', async () => {
		let raised = 0;
		const seams = productionBootSchemaSeams({
			hold: async () => {
				raised += 1;
			},
		});
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			await seams.hold('planted: unread at boot');
			await seams.hold('planted: unread at boot');
			// said every attempt; the raise itself is idempotent in server.ts (bootHoldFor)
			expect(raised).toBe(2);
			expect(errors.mock.calls.map(([line]) => line)).toEqual([
				'planted: unread at boot',
				'planted: unread at boot',
			]);
		} finally {
			errors.mockRestore();
		}
	});
});

/**
 * RCY-079 — THE REAL READER ON A REAL v6 SHAPE (DB, suite database only). A Dédalo
 * v6 dump restored without the v6 → v7 migration has matrix_updates(id, datos):
 * no `data` column. The strict reader used to query `data` → 42703 → `unknown` →
 * the boot migrated it. A scratch schema (in a transaction that is rolled back)
 * shadows `matrix_updates` through search_path: the reader must read `datos`, the
 * production seam must classify `unreachable`, and the preamble — production
 * readers, spy movers — must move nothing.
 */
describe('RCY-079: a v6-shaped matrix_updates (datos, no data) classifies unreachable — DB', () => {
	const SCHEMA = 'zz_rcy079_v6_shape';
	const ROLLBACK = new Error('rcy079: rollback');

	async function inScratchShape<T>(ddl: string[], read: () => Promise<T>): Promise<T> {
		await assertTestDatabase('update_run_boot_native.rcy079');
		let result: T | undefined;
		await withTransaction(async () => {
			await sql.unsafe(`CREATE SCHEMA ${SCHEMA}`);
			for (const statement of ddl) await sql.unsafe(statement);
			await sql.unsafe(`SET LOCAL search_path = ${SCHEMA}, public`);
			result = await read();
			throw ROLLBACK;
		}).catch((error) => {
			if (error !== ROLLBACK) throw error;
		});
		return result as T;
	}

	const V6_TABLE = [
		`CREATE TABLE ${SCHEMA}.matrix_updates (id serial PRIMARY KEY, datos jsonb)`,
		`INSERT INTO ${SCHEMA}.matrix_updates (datos) VALUES ('{"dedalo_version":"6.8.10"}'), ('{"dedalo_version":"6.9.1"}'), ('{"other":1}')`,
	];

	test('the strict reader reads the v6 `datos` column', async () => {
		expect(await inScratchShape(V6_TABLE, () => readInstalledDataVersionStrict())).toEqual([
			6, 9, 1,
		]);
	});

	test('the production seam classifies it unreachable, and the preamble moves nothing', async () => {
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const out = await inScratchShape(V6_TABLE, async () => {
				const seams = productionBootSchemaSeams();
				const moved: string[] = [];
				const state = await seams.readDataVersion();
				const preamble = await runBootSchemaPreamble(false, {
					...seams,
					readRun: async () => null,
					refreshDataVersion: async () => {},
					runMigrations: async () => {
						moved.push('runMigrations');
						return 'ran';
					},
					provisionSearchStores: async () => {
						moved.push('provisionSearchStores');
					},
					wait: async () => {},
					hold: async () => {
						moved.push('hold');
					},
				});
				return { state, preamble, moved };
			});
			expect(out.state?.state).toBe('unreachable');
			expect(out.state?.installed).toBe('6.9.1');
			expect(out.preamble.decision.bootMigrations).toBe(false);
			expect(out.moved).toEqual([]);
		} finally {
			errors.mockRestore();
		}
	});

	test('controls: a v7 `data` table still reads; a table with neither column is UNREAD (null), not migratable', async () => {
		const v7 = await inScratchShape(
			[
				`CREATE TABLE ${SCHEMA}.matrix_updates (id serial PRIMARY KEY, data jsonb)`,
				`INSERT INTO ${SCHEMA}.matrix_updates (data) VALUES ('{"dedalo_version":"7.0.0"}')`,
			],
			() => readInstalledDataVersionStrict(),
		);
		expect(v7).toEqual([7, 0, 0]);
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const strange = await inScratchShape(
				[`CREATE TABLE ${SCHEMA}.matrix_updates (id serial PRIMARY KEY, other jsonb)`],
				() => productionBootSchemaSeams().readDataVersion(),
			);
			expect(strange).toBeNull();
		} finally {
			errors.mockRestore();
		}
	});
});

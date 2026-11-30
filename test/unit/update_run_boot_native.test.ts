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
import { readInstalledDataVersionStrict } from '../../src/core/area_maintenance/backup.ts';
import {
	type CodeUpdateSentinel,
	confirmBootedCodeUpdate,
	markCrossingSentinel,
} from '../../src/core/update/boot_confirm.ts';
import type { DataVersionState } from '../../src/core/update/boot_state.ts';
import { DEDALO_ENGINE_VERSION } from '../../src/core/update/build_stamp.ts';
import { INSTALLED_DIGEST } from '../../src/core/update/install_stamp.ts';
import {
	type BootRun,
	type BootSchemaSeams,
	bootRunDecision,
	readBootRun,
	runBootSchemaPreamble,
	settleBootConfirmation,
} from '../../src/core/update/run/boot.ts';
import {
	BOOT_SCHEMA_READERS,
	productionBootSchemaSeams,
} from '../../src/core/update/run/boot_schema_seams.ts';
import {
	closeRestore,
	createRunJournal,
	finishPhase,
	type RunJournal,
	startPhase,
	transition,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';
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
			expect(logged).toContain('cannot be read');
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
		// every other state migrates as before (pending is what "Update data" moves)
		for (const state of ['ok', 'pending', 'ahead', 'unknown'] as const) {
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
			bootMigrations: true,
			onlineMigrations: true,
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
			},
			provisionSearchStores: async () => {
				calls.push('provisionSearchStores');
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
 */
describe('server.ts runs the preamble with the production seams, and moves nothing outside them (W8b #1/#3)', () => {
	const REPO = join(import.meta.dir, '..', '..');
	const serverSource = stripComments(readFileSync(join(REPO, 'src', 'server.ts'), 'utf8'));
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
		expect((await v6.readDataVersion()).state).toBe('unreachable');
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const torn = productionBootSchemaSeams({
				installedDataVersion: async () => {
					throw new Error('planted: the database refused the read');
				},
			});
			// a strict reader's failure classifies as unknown — never an empty, migratable version
			expect((await torn.readDataVersion()).state).toBe('unknown');
		} finally {
			errors.mockRestore();
		}
	});

	test('server.ts: exactly one preamble call, handed productionBootSchemaSeams()', () => {
		expect(count(serverSource, 'runBootSchemaPreamble(')).toBe(1);
		expect(serverSource).toMatch(
			/await runBootSchemaPreamble\(\s*smokeBoot\s*,\s*productionBootSchemaSeams\(\)\s*,?\s*\)/,
		);
		expect(count(serverSource, 'productionBootSchemaSeams(')).toBe(1);
	});

	test('server.ts: no migration, backfill, failed-schema mark or version read outside the seams', () => {
		for (const token of [
			'runBootSchema(',
			'ensureSearchStores(',
			'markFailedBootSchema(',
			'readDataVersionState(',
			'refreshDataVersionState(',
		])
			expect(count(serverSource, token), `server.ts calls ${token}`).toBe(0);
	});

	test('the seams module: each move sits inside the seam body productionBootSchemaSeams wires', () => {
		expect(seamsSource).toMatch(/runMigrations:\s*runBootMigrations\b/);
		expect(seamsSource).toMatch(/provisionSearchStores:\s*provisionSearchStoresAtBoot\b/);
		const inside = (token: string, [from, to]: [number, number]) => {
			expect(count(seamsSource, token), token).toBe(1);
			const at = seamsSource.indexOf(token);
			expect(at > from && at < to, `${token} inside its seam body`).toBe(true);
		};
		const migrations = bodyOf(seamsSource, 'runBootMigrations');
		inside('runBootSchema(', migrations);
		inside('markFailedBootSchema(', migrations);
		inside('ensureSearchStores(', bodyOf(seamsSource, 'provisionSearchStoresAtBoot'));
	});
});

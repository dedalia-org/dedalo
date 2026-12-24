/**
 * THE RUN SURVIVES ITS PROCESS (update audit 2026-10-29, U-03/U-10; design
 * §3.2, Phase 2.2) — src/core/update/run/executor.ts.
 *
 * The process is KILLED inside every phase of a planted walk in turn (the
 * phase's runner never returns: the journal holds it `running`, as a SIGKILL
 * would leave it), and a fresh "process" resumes from the journal alone:
 *
 *  - a database phase that was running runs AGAIN (idempotent by design) and
 *    the run ends CONFIRMED, every planned phase ok exactly once in the end;
 *  - the code phase is settled by the booted tree: the target → it continues;
 *    the previous release → FAILED_PRE_SWAP, nothing else runs;
 *  - maintenance is held to the end and restored to the operator's own value;
 *    a refusal / failure exit restores it, NEEDS_DB_RESTORE keeps it ON;
 *  - a second run is refused while one is in flight; a red verify is a failure.
 */

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processEnvValue } from '../../src/config/env.ts';
import { DedaloError, isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { SUPERUSER_ID } from '../../src/core/security/permissions.ts';
import {
	DEFAULT_RELEASE_STEPS,
	type ReleasePlan,
	type ReleaseStep,
} from '../../src/core/update/catalog_file.ts';
import { imageUpdateDir, REQUEST_FILE } from '../../src/core/update/image_update_channel.ts';
import {
	type PhaseResult,
	type RunEffects,
	resumeUpdateRun,
	startPlannedRun,
	startUpdateRun,
} from '../../src/core/update/run/executor.ts';
import {
	closeRestore,
	createRunJournal,
	type RunJournal,
	readRunJournals,
	transition,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';
import { ontologyOnlyPlan } from '../../src/core/update/run/plan.ts';
import { productionRunEffects } from '../../src/core/update/run/production.ts';
import { outcomeOrThrow } from '../../src/core/update/run/start.ts';
import {
	type PredicateVerdict,
	type VerifyReads,
	verifyRun,
} from '../../src/core/update/run/verify.ts';

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const plan = (
	version: string,
	compat: ReleasePlan['compat'],
	kinds: ReleaseStep['kind'][],
): ReleasePlan => ({
	version,
	compat,
	steps: kinds.map((kind) => ({ kind })),
	declared: true,
});
const PLANS: Record<string, ReleasePlan> = {
	'7.0.2': plan('7.0.2', 'compatible', ['code', 'schema']),
	'7.1.0': plan('7.1.0', 'incompatible', ['ontology', 'code', 'ontology', 'data', 'ancillary']),
};
const INPUT = {
	installedRelease: '7.0.1',
	installedData: [7, 0, 0],
	target: '7.1.0',
	targetData: [7, 1, 0],
};
const EXPECTED = [
	'7.1.0 ontology',
	'7.1.0 code',
	'7.0.2 schema',
	'7.1.0 ontology',
	'7.1.0 data',
	'7.1.0 ancillary',
];

interface World {
	root: string;
	maintenance: boolean;
	calls: string[];
	confirmed: number;
	rolledBack: number;
	needsRestore: number[];
	reported: string[];
	/** AB10: the journal states the online lane was handed back on. */
	laneBack: string[];
}

/** One "process": its effects over the shared world. `hangAt` = the call index whose runner never returns. */
function processOf(
	world: World,
	options: {
		booted?: string;
		digest?: string | null;
		hangAt?: number;
		fail?: string;
		verified?: boolean;
		verdicts?: PredicateVerdict[];
	} = {},
): { effects: RunEffects; reached: Promise<void> } {
	let reach: () => void = () => {};
	const reached = new Promise<void>((resolve) => {
		reach = resolve;
	});
	const runner =
		(kind: ReleaseStep['kind']) =>
		async (entry: { release: string }): Promise<PhaseResult> => {
			const name = `${entry.release} ${kind}`;
			world.calls.push(name);
			if (options.hangAt === world.calls.length - 1) {
				reach();
				return new Promise<PhaseResult>(() => {});
			}
			if (options.fail === name) return { outcome: 'failed', evidence: { error: 'planted' } };
			return { outcome: 'ok', evidence: {}, restarting: kind === 'code' };
		};
	let held = false;
	const effects: RunEffects = {
		root: world.root,
		lock: async () => {
			if (held) return null;
			held = true;
			return {
				release: async () => {
					held = false;
				},
			};
		},
		maintenance: {
			get: () => world.maintenance,
			set: (on) => {
				world.maintenance = on;
			},
		},
		stopRequested: () => false,
		imageRequestOutstanding: () => false,
		preflight: async () => null,
		backup: async () => ({
			path: '/backups/run.custom.backup',
			taken: '2026-10-30T10:00:00.000Z',
			waivedBy: null,
		}),
		runners: {
			code: runner('code'),
			ontology: runner('ontology'),
			schema: runner('schema'),
			data: runner('data'),
			ancillary: runner('ancillary'),
		},
		verify: async () => ({
			verified: options.verified ?? true,
			verdicts: options.verdicts ?? [
				{ id: 'data_version', ok: options.verified ?? true, detail: 'planted' },
			],
		}),
		confirm: async () => void world.confirmed++,
		rollbackCode: async () => void world.rolledBack++,
		markNeedsRestore: async () => {
			// where in the call sequence the sentinel was marked (calls made before it)
			world.needsRestore.push(world.calls.length);
		},
		report: (journal) => void world.reported.push(journal.state),
		onEndedOnPreviousTree: (journal) => void world.laneBack.push(journal.state),
		bootedRelease: () => options.booted ?? '7.0.1',
		bootedDigest: () => options.digest ?? null,
		plans: PLANS,
	};
	return { effects, reached };
}

function world(maintenance = false): World {
	const root = mkdtempSync(join(tmpdir(), 'dedalo_run_resume_'));
	roots.push(root);
	return {
		root,
		maintenance,
		calls: [],
		confirmed: 0,
		rolledBack: 0,
		needsRestore: [],
		reported: [],
		laneBack: [],
	};
}

async function journalOf(w: World): Promise<RunJournal> {
	const [read] = await readRunJournals(w.root);
	if (read === undefined || !read.ok) throw new Error('no readable journal');
	return read.journal;
}

const okPhases = (journal: RunJournal) =>
	journal.phases
		.filter((phase) => phase.outcome === 'ok')
		.map((phase) => `${phase.release} ${phase.step.kind}`);

describe('a clean run: start → restart into the target → resume → CONFIRMED', () => {
	test('every phase once, in plan order; maintenance held, then restored to OFF', async () => {
		const w = world(false);
		const first = await startUpdateRun(INPUT, processOf(w).effects);
		expect(first.state).toBe('restarting');
		expect(w.maintenance).toBe(true);
		const second = await resumeUpdateRun(processOf(w, { booted: '7.1.0' }).effects);
		expect(second?.journal.state).toBe('CONFIRMED');
		expect(w.calls).toEqual(EXPECTED);
		expect(okPhases(await journalOf(w))).toEqual(EXPECTED);
		expect(w.maintenance).toBe(false);
		expect(w.confirmed).toBe(1);
		expect(w.reported.at(-1)).toBe('CONFIRMED');
		expect(await resumeUpdateRun(processOf(w).effects)).toBeNull();
	});

	test('RDA-379: maintenance switched off in the middle is on again before the next phase, and still restored at the end', async () => {
		const w = world(false);
		const { effects } = processOf(w);
		const seen: boolean[] = [];
		const watched = (inner: RunEffects): RunEffects => ({
			...inner,
			runners: Object.fromEntries(
				Object.entries(inner.runners).map(([kind, run]) => [
					kind,
					async (...args: Parameters<typeof run>) => {
						seen.push(w.maintenance);
						const result = await run(...args);
						w.maintenance = false; // the state file edited by hand while the phase ran
						return result;
					},
				]),
			) as RunEffects['runners'],
		});
		await startUpdateRun(INPUT, watched(effects));
		const end = await resumeUpdateRun(watched(processOf(w, { booted: '7.1.0' }).effects));
		expect(end?.journal.state).toBe('CONFIRMED');
		expect(seen).toEqual(EXPECTED.map(() => true));
		expect(w.maintenance).toBe(false);
	});

	test('an operator who had maintenance ON keeps it ON after the run', async () => {
		const w = world(true);
		await startUpdateRun(INPUT, processOf(w).effects);
		await resumeUpdateRun(processOf(w, { booted: '7.1.0' }).effects);
		expect(w.maintenance).toBe(true);
	});
});

describe('killed inside every phase, resumed from the journal alone', () => {
	for (const [index, name] of EXPECTED.entries()) {
		test(`killed in phase ${index} (${name})`, async () => {
			const w = world(false);
			const afterCode = index > 1;
			if (afterCode) {
				await startUpdateRun(INPUT, processOf(w).effects);
				const dying = processOf(w, { booted: '7.1.0', hangAt: index });
				void resumeUpdateRun(dying.effects);
				await dying.reached;
			} else {
				const dying = processOf(w, { hangAt: index });
				void startUpdateRun(INPUT, dying.effects);
				await dying.reached;
			}
			expect((await journalOf(w)).phases.at(-1)?.outcome).toBe('running');
			const resumed = await resumeUpdateRun(processOf(w, { booted: '7.1.0' }).effects);
			if (index === 1) {
				// the code phase died before restarting, but the target booted: it landed
				expect(resumed?.state).toBe('ended');
			}
			const final =
				index === 0 ? await resumeUpdateRun(processOf(w, { booted: '7.1.0' }).effects) : resumed;
			expect(final?.journal.state).toBe('CONFIRMED');
			const journal = await journalOf(w);
			expect(okPhases(journal)).toEqual(EXPECTED);
			if (name.endsWith('code')) {
				expect(w.calls.filter((call) => call === name)).toHaveLength(1);
			} else {
				// the interrupted database phase ran again — journaled as interrupted, then ok
				expect(journal.phases.some((phase) => phase.evidence.interrupted === true)).toBe(true);
				expect(w.calls.filter((call) => call === name).length).toBeGreaterThanOrEqual(2);
			}
			expect(w.maintenance).toBe(false);
		});
	}

	test('the swap did not land (the previous tree booted): FAILED_PRE_SWAP, nothing else runs', async () => {
		const w = world(false);
		await startUpdateRun(INPUT, processOf(w).effects);
		const resumed = await resumeUpdateRun(processOf(w, { booted: '7.0.1' }).effects);
		expect(resumed?.journal.state).toBe('FAILED_PRE_SWAP');
		expect(w.calls).toEqual(EXPECTED.slice(0, 2));
		expect(w.maintenance).toBe(false);
		// AB10: the previous tree keeps serving — the online lane its boot gave up is back
		expect(w.laneBack).toEqual(['FAILED_PRE_SWAP']);
	});
});

describe('RCY-080: the previous tree resuming a run that already swapped code ends it — never drives', () => {
	test('a model-crossing phase interrupted, the supervisor put 7.0.1 back: NEEDS_DB_RESTORE, nothing runs, no confirm, maintenance stays ON', async () => {
		const w = world(false);
		await startUpdateRun(INPUT, processOf(w).effects);
		// the target boots, settles the code phase, and dies inside the crossing ontology phase
		const dying = processOf(w, { booted: '7.1.0', hangAt: 3 });
		void resumeUpdateRun(dying.effects);
		await dying.reached;
		const callsBefore = [...w.calls];
		const resumed = await resumeUpdateRun(processOf(w, { booted: '7.0.1' }).effects);
		expect(resumed?.journal.state).toBe('NEEDS_DB_RESTORE');
		expect(w.calls).toEqual(callsBefore);
		expect(w.confirmed).toBe(0);
		expect(w.rolledBack).toBe(0);
		expect(w.maintenance).toBe(true);
		// AB10: a database waiting for a human restore gets no online lane
		expect(w.laneBack).toEqual([]);
		const journal = await journalOf(w);
		expect(journal.restore?.backup).toBe('/backups/run.custom.backup');
		expect(journal.phases.some((phase) => phase.outcome === 'running')).toBe(false);
		expect(String(journal.note)).toContain('7.0.1');
	});

	test('a compatible phase interrupted, the supervisor put the previous tree back: ROLLED_BACK_CODE, no second rollback, maintenance restored', async () => {
		const w = world(false);
		const within = { ...INPUT, target: '7.0.2', targetData: [7, 0, 0] };
		await startUpdateRun(within, processOf(w).effects);
		const dying = processOf(w, { booted: '7.0.2', hangAt: 1 });
		void resumeUpdateRun(dying.effects);
		await dying.reached;
		const callsBefore = [...w.calls];
		const resumed = await resumeUpdateRun(processOf(w, { booted: '7.0.1' }).effects);
		expect(resumed).toMatchObject({ state: 'ended', journal: { state: 'ROLLED_BACK_CODE' } });
		expect(w.calls).toEqual(callsBefore);
		expect(w.confirmed).toBe(0);
		expect(w.rolledBack).toBe(0);
		expect(w.maintenance).toBe(false);
		// AB10: the previous tree keeps serving — the online lane its boot gave up is back
		expect(w.laneBack).toEqual(['ROLLED_BACK_CODE']);
		// the order names the TARGET: the previous tree's run door is not blocked by it
		const retry = await startUpdateRun(within, processOf(w, { booted: '7.0.1' }).effects);
		expect(retry.state).toBe('restarting');
	});
});

describe('RCY-078: the ordered-out tree may not start a run (the order is never withdrawn by one)', () => {
	test('target tree → update.refused rollback_ordered; nothing journaled', async () => {
		const w = world(false);
		const within = { ...INPUT, target: '7.0.2', targetData: [7, 0, 0] };
		await startUpdateRun(within, processOf(w).effects);
		await resumeUpdateRun(processOf(w, { booted: '7.0.2', fail: '7.0.2 schema' }).effects);
		expect((await journalOf(w)).state).toBe('ROLLED_BACK_CODE');
		// the ordered-out TARGET stands still: no lane handed back (RCX-152)
		expect(w.laneBack).toEqual([]);
		const files = (await readRunJournals(w.root)).length;
		const thrown = await startUpdateRun(within, processOf(w, { booted: '7.0.2' }).effects).then(
			() => null,
			(error: unknown) => error,
		);
		expect(isDedaloError(thrown) ? thrown.coordinates : null).toEqual({ rule: 'rollback_ordered' });
		expect((await readRunJournals(w.root)).length).toBe(files);
	});
});

describe('what refuses or ends a run before its first phase', () => {
	const refusedWith = (run: Promise<unknown>) =>
		run.then(
			() => null,
			(error: unknown) => (isDedaloError(error) ? error.coordinates : error),
		);

	test('RDA-387: an image update outstanding refuses the run, before the lock and under it — nothing journaled', async () => {
		const w = world(false);
		const rule = { rule: 'image_update_outstanding' };
		const pending = { ...processOf(w).effects, imageRequestOutstanding: () => true };
		expect(await refusedWith(startUpdateRun(INPUT, pending))).toEqual(rule);
		// requested while the run waited for the lock
		let locked = false;
		const effects = processOf(w).effects;
		const raced: RunEffects = {
			...effects,
			lock: async () => {
				locked = true;
				return effects.lock();
			},
			imageRequestOutstanding: () => locked,
		};
		expect(await refusedWith(startUpdateRun(INPUT, raced))).toEqual(rule);
		expect(await readRunJournals(w.root)).toEqual([]);
		expect(w.calls).toEqual([]);
		// the panel's effects ask the installation's own channel
		const production = productionRunEffects(null, null, undefined, { runsRoot: w.root });
		const channel = imageUpdateDir();
		expect(channel).toBe(processEnvValue('DEDALO_IMAGE_UPDATE_DIR') as string); // the run's own
		const request = join(channel, REQUEST_FILE);
		expect(existsSync(request)).toBe(false);
		expect(production.imageRequestOutstanding()).toBe(false);
		mkdirSync(channel, { recursive: true });
		writeFileSync(request, '{}');
		try {
			expect(production.imageRequestOutstanding()).toBe(true);
		} finally {
			rmSync(request, { force: true });
		}
		expect(production.imageRequestOutstanding()).toBe(false);
	});

	test('RDA-1546: the production effects read the Stop of the job the run belongs to', () => {
		const job = new AbortController();
		const production = productionRunEffects(
			{
				principal: { userId: SUPERUSER_ID, isGlobalAdmin: true, isDeveloper: true },
				codeRequest: null,
				waiveBackup: false,
				signal: job.signal,
			},
			null,
			undefined,
			{ runsRoot: world(false).root },
		);
		expect(production.stopRequested()).toBe(false);
		job.abort();
		expect(production.stopRequested()).toBe(true);
		// a run resumed at boot belongs to no job
		const resumed = productionRunEffects(null, null, undefined, { runsRoot: world(false).root });
		expect(resumed.stopRequested()).toBe(false);
	});

	test('RDA-398: a job stopped during the backup ends the run before its first phase, maintenance back', async () => {
		const w = world(false);
		const stopped = { ...processOf(w).effects, stopRequested: () => true };
		const outcome = await startUpdateRun(INPUT, stopped);
		expect(outcome).toMatchObject({ state: 'ended', journal: { state: 'FAILED_PRE_SWAP' } });
		expect(outcome.journal.note).toContain('stopped');
		expect(w.calls).toEqual([]);
		expect(w.maintenance).toBe(false);
	});
});

describe('a developer build: the version stays, the digest moves', () => {
	const dev = {
		installedRelease: '7.0.1',
		installedData: [7, 0, 0],
		target: '7.0.1',
		targetDigest: 'd'.repeat(64),
	};

	test('a same-triple run swaps the code, applies the target’s migrations (#3), lands on the digest', async () => {
		const w = world(false);
		const first = await startUpdateRun(dev, processOf(w).effects);
		// the run owns the boot's migrations, so its plan applies them: a new
		// migration in a developer build must land, not be verified missing
		expect(first.journal.plan).toEqual([
			{ release: '7.0.1', step: { kind: 'code' } },
			{ release: '7.0.1', step: { kind: 'schema' } },
			{ release: '7.0.1', step: { kind: 'ancillary' } },
		]);
		const resumed = await resumeUpdateRun(
			processOf(w, { booted: '7.0.1', digest: 'd'.repeat(64) }).effects,
		);
		expect(resumed?.journal.state).toBe('CONFIRMED');
		expect(w.calls).toEqual(['7.0.1 code', '7.0.1 schema', '7.0.1 ancillary']);
	});

	test('the same version on the OLD digest: the swap did not land', async () => {
		const w = world(false);
		await startUpdateRun(dev, processOf(w).effects);
		const resumed = await resumeUpdateRun(
			processOf(w, { booted: '7.0.1', digest: 'o'.repeat(64) }).effects,
		);
		expect(resumed?.journal.state).toBe('FAILED_PRE_SWAP');
	});
});

describe('an ontology-only run (the panel’s Update ontology)', () => {
	const only = () =>
		ontologyOnlyPlan({ installedRelease: '7.0.1', installedData: [7, 0, 0], plans: PLANS });

	test('one ontology phase on the installed release, no restart → CONFIRMED, maintenance restored', async () => {
		const w = world(false);
		const ended = await startPlannedRun(only(), processOf(w).effects);
		expect(ended).toMatchObject({ state: 'ended', journal: { state: 'CONFIRMED' } });
		expect(w.calls).toEqual(['7.0.1 ontology']);
		expect(w.maintenance).toBe(false);
	});

	test('killed mid-import: the next boot re-runs the phase forward', async () => {
		const w = world(false);
		const dying = processOf(w, { hangAt: 0 });
		void startPlannedRun(only(), dying.effects);
		await dying.reached;
		const resumed = await resumeUpdateRun(processOf(w).effects);
		expect(resumed?.journal.state).toBe('CONFIRMED');
		expect(w.calls).toEqual(['7.0.1 ontology', '7.0.1 ontology']);
	});

	test('a failed import is a pre-swap failure, its summary in the note; never a database restore', async () => {
		const w = world(false);
		const failing = processOf(w, { fail: '7.0.1 ontology' });
		const ended = await startPlannedRun(only(), failing.effects);
		expect(ended.journal.state).toBe('FAILED_PRE_SWAP');
		expect(w.needsRestore).toEqual([]);
		expect(w.maintenance).toBe(false);
	});
});

describe('failure exits', () => {
	test('a compatible schema failing after the swap rolls the code back', async () => {
		// a walk within ONE data model (7.0.1 → 7.0.2, compatible): the previous code still fits
		const w = world(false);
		const within = { ...INPUT, target: '7.0.2', targetData: [7, 0, 0] };
		await startUpdateRun(within, processOf(w).effects);
		const resumed = await resumeUpdateRun(
			processOf(w, { booted: '7.0.2', fail: '7.0.2 schema' }).effects,
		);
		expect(resumed).toMatchObject({ state: 'restarting', journal: { state: 'ROLLED_BACK_CODE' } });
		expect(w.rolledBack).toBe(1);
	});

	// owner ruling 2026-11-11 (T1-25): a code-only patch (no compat, the default
	// steps) and a same-triple run are not counted as crossings — the sentinel is never flipped to
	// needs_restore, and a failure after the swap puts the code back by itself.
	const CODE_ONLY: Record<string, ReleasePlan> = {
		'7.0.0': { version: '7.0.0', compat: null, steps: DEFAULT_RELEASE_STEPS, declared: false },
		'7.0.1': { version: '7.0.1', compat: null, steps: DEFAULT_RELEASE_STEPS, declared: false },
	};
	for (const [from, to, failing] of [
		['7.0.0', '7.0.1', '7.0.1 schema'],
		['7.0.0-beta.7', '7.0.0-beta.8', '7.0.0 schema'],
	] as const) {
		test(`(T1-25) ${from} → ${to}: ${failing} failing after the swap rolls the code back, sentinel never flipped`, async () => {
			const w = world(false);
			const input = {
				installedRelease: from,
				installedData: [7, 0, 0],
				target: to,
				targetData: [7, 0, 0],
			};
			const starting = processOf(w).effects;
			starting.plans = CODE_ONLY;
			await startUpdateRun(input, starting);
			const resuming = processOf(w, { booted: to, fail: failing }).effects;
			resuming.plans = CODE_ONLY;
			const resumed = await resumeUpdateRun(resuming);
			expect(w.calls).toContain(failing);
			expect(resumed?.journal.state).toBe('ROLLED_BACK_CODE');
			expect(w.needsRestore).toEqual([]);
			expect(w.rolledBack).toBe(1);
			// SEC7-221: maintenance stays ON during ROLLED_BACK_CODE until the rolled-back tree boots and confirms.
			expect(w.maintenance).toBe(true);
		});
	}

	test('an incompatible data phase failing: NEEDS_DB_RESTORE, report journaled, maintenance stays ON', async () => {
		const w = world(false);
		await startUpdateRun(INPUT, processOf(w).effects);
		const resumed = await resumeUpdateRun(
			processOf(w, { booted: '7.1.0', fail: '7.1.0 data' }).effects,
		);
		expect(resumed?.journal.state).toBe('NEEDS_DB_RESTORE');
		const journal = await journalOf(w);
		expect(journal.restore?.backup).toBe('/backups/run.custom.backup');
		expect(journal.restore?.crossedBy).toBe('7.1.0 ontology');
		expect(w.maintenance).toBe(true);
		expect(w.rolledBack).toBe(0);
		// the supervisor must never roll back over it: the sentinel said needs_restore
		// BEFORE the first post-swap phase of the incompatible release ran
		expect(w.needsRestore[0]).toBe(3);
		expect(w.calls[3]).toBe('7.1.0 ontology');
	});

	test('(4) #4: a needs-restore flip that does not land: the crossing phase never runs, journaled skipped; the code rolls back (model not crossed)', async () => {
		const w = world(false);
		await startUpdateRun(INPUT, processOf(w).effects);
		const effects = processOf(w, { booted: '7.1.0' }).effects;
		effects.markNeedsRestore = async () => {
			throw new Error('planted: ENOSPC on the sentinel');
		};
		const resumed = await resumeUpdateRun(effects);
		expect(resumed?.journal.state).toBe('ROLLED_BACK_CODE');
		expect(w.calls.slice(3)).toEqual([]); // 7.1.0 ontology (the crossing phase) never ran
		const journal = await journalOf(w);
		expect(journal.phases.at(-1)).toMatchObject({
			release: '7.1.0',
			step: { kind: 'ontology' },
			outcome: 'skipped',
			evidence: { not_run: true },
		});
		// P2-23: the journal names the failure and points at the log — the thrown
		// text (ENOSPC on the sentinel) went to the server log, never the journal.
		expect(String(journal.note)).toContain(
			'the code sentinel could not be set to needs_restore (the needs-restore flip failed (see the server log))',
		);
		expect(JSON.stringify(journal)).not.toContain('ENOSPC');
		expect(w.rolledBack).toBe(1);
	});

	test('a red post-verify is a failure, never a confirm', async () => {
		const w = world(false);
		await startUpdateRun(INPUT, processOf(w).effects);
		const resumed = await resumeUpdateRun(
			processOf(w, { booted: '7.1.0', verified: false }).effects,
		);
		expect(resumed?.journal.state).toBe('NEEDS_DB_RESTORE');
		expect((await journalOf(w)).verify?.[0]?.ok).toBe(false);
		expect(w.confirmed).toBe(0);
	});

	test('an ok verdict with a NOTICE (offer or guidance) is said in the log; the journal keeps the wire verify shape (no notice key)', async () => {
		const w = world(false);
		await startUpdateRun(INPUT, processOf(w).effects);
		const said: string[] = [];
		const warn = spyOn(console, 'warn').mockImplementation((line: string) => void said.push(line));
		try {
			const verdicts: PredicateVerdict[] = [
				{ id: 'host_units', ok: true, detail: 'hand-managed guidance', notice: true },
				{ id: 'data_version', ok: true, detail: 'quiet' },
			];
			const resumed = await resumeUpdateRun(processOf(w, { booted: '7.1.0', verdicts }).effects);
			expect(resumed?.journal.state).toBe('CONFIRMED');
		} finally {
			warn.mockRestore();
		}
		expect(said.filter((line) => line.includes('host_units — hand-managed guidance'))).toHaveLength(
			1,
		);
		expect(said.some((line) => line.includes('quiet'))).toBe(false);
		expect((await journalOf(w)).verify).toEqual([
			{ id: 'host_units', ok: true, detail: 'hand-managed guidance' },
			{ id: 'data_version', ok: true, detail: 'quiet' },
		]);
	});

	test('a pre-swap ontology failure is FAILED_PRE_SWAP and restores maintenance', async () => {
		const w = world(false);
		const ended = await startUpdateRun(INPUT, processOf(w, { fail: '7.1.0 ontology' }).effects);
		expect(ended.journal.state).toBe('FAILED_PRE_SWAP');
		expect(w.maintenance).toBe(false);
	});

	test('a backup step that REFUSES (no fresh, proven dump) ends REFUSED — the job says update.refused, with the step’s sentence', async () => {
		const w = world(false);
		const { effects } = processOf(w);
		const sentence =
			"Error. No usable database backup found — the newest dump ('cut.backup') did not verify (truncated)";
		effects.backup = async () => {
			throw new DedaloError('update.refused', { message: sentence, publicMessage: sentence });
		};
		const ended = await startUpdateRun(INPUT, effects);
		expect(ended.journal.state).toBe('REFUSED');
		expect(ended.journal.note).toBe(sentence);
		expect(w.calls).toEqual([]);
		expect(w.maintenance).toBe(false);
		const thrown = (() => {
			try {
				outcomeOrThrow(ended);
			} catch (error) {
				return error;
			}
			return null;
		})();
		expect(isDedaloError(thrown) && thrown.code).toBe('update.refused');
		expect(isDedaloError(thrown) && thrown.publicMessage).toContain('truncated');
	});

	test('a pre-swap phase that THROWS a refusal: its sentence in the note, its code journaled, the job says update.refused', async () => {
		const w = world(false);
		const { effects } = processOf(w);
		const sentence = 'Error. Release checksum mismatch — refusing to install';
		const ended = await startUpdateRun(INPUT, {
			...effects,
			runners: {
				...effects.runners,
				code: async () => {
					throw new DedaloError('update.refused', { message: sentence, publicMessage: sentence });
				},
			},
		});
		expect(ended.journal.state).toBe('FAILED_PRE_SWAP');
		expect(ended.journal.note).toContain(sentence);
		expect(ended.journal.phases.at(-1)?.evidence.code).toBe('update.refused');
		const thrown = (() => {
			try {
				outcomeOrThrow(ended);
			} catch (error) {
				return error;
			}
			return null;
		})();
		expect(isDedaloError(thrown) && thrown.code).toBe('update.refused');
		expect(isDedaloError(thrown) && thrown.publicMessage).toContain('checksum mismatch');
	});

	test('a backup step that FAILS (not a refusal) stays FAILED_PRE_SWAP', async () => {
		const w = world(false);
		const { effects } = processOf(w);
		effects.backup = async () => {
			throw new Error('disk unreadable');
		};
		const ended = await startUpdateRun(INPUT, effects);
		expect(ended.journal.state).toBe('FAILED_PRE_SWAP');
		expect(w.calls).toEqual([]);
	});

	test('B4: a NEEDS_DB_RESTORE run blocks every new run until a human closes it', async () => {
		const w = world(false);
		await startUpdateRun(INPUT, processOf(w).effects);
		await resumeUpdateRun(processOf(w, { booted: '7.1.0', fail: '7.1.0 data' }).effects);
		const held = await journalOf(w);
		expect(held.state).toBe('NEEDS_DB_RESTORE');
		const refusal = await startUpdateRun(INPUT, processOf(w).effects).catch(
			(error: unknown) => error,
		);
		expect(isDedaloError(refusal) && refusal.coordinates?.rule).toBe('restore_pending');
		await writeRunJournal(w.root, closeRestore(held, 'restored'));
		const next = await startUpdateRun(INPUT, processOf(w).effects);
		expect(next.journal.run_id).not.toBe(held.run_id);
	});

	test('a second run is refused while one is in flight', async () => {
		const w = world(false);
		await startUpdateRun(INPUT, processOf(w).effects);
		let caught: unknown = null;
		try {
			await startUpdateRun(INPUT, processOf(w).effects);
		} catch (error) {
			caught = error;
		}
		expect(isDedaloError(caught) && caught.coordinates?.rule).toBe('run_in_flight');
	});
});

describe('review 2026-10-30: the confirm, the rollback restart, the shutdown, the runs root', () => {
	test('#11 + #8/#13: a confirm that throws leaves the run VERIFIED; the next boot confirms it without re-running anything', async () => {
		const w = world(false);
		await startUpdateRun(INPUT, processOf(w).effects);
		const failing = processOf(w, { booted: '7.1.0' }).effects;
		failing.confirm = async () => {
			throw new Error('planted: sentinel unwritable');
		};
		const first = await resumeUpdateRun(failing);
		expect(first).toMatchObject({ state: 'ended', journal: { state: 'VERIFIED' } });
		expect((await journalOf(w)).note).toContain('the confirm did not land');
		expect(w.maintenance).toBe(true); // not ended: maintenance stays held
		const callsBefore = w.calls.length;
		let verifies = 0;
		const next = processOf(w, { booted: '7.1.0' }).effects;
		next.verify = async () => {
			verifies++;
			return { verified: true, verdicts: [] };
		};
		const second = await resumeUpdateRun(next);
		expect(second?.journal.state).toBe('CONFIRMED');
		expect(w.calls.length).toBe(callsBefore); // no phase ran again
		expect(verifies).toBe(0); // its verdicts are on the journal
		expect(w.confirmed).toBe(1);
		expect(w.maintenance).toBe(false);
	});

	test('#22: an ordered code rollback restores the operator maintenance BEFORE the rollback restart', async () => {
		const w = world(false);
		const within = { ...INPUT, target: '7.0.2', targetData: [7, 0, 0] };
		await startUpdateRun(within, processOf(w).effects);
		expect(w.maintenance).toBe(true);
		const effects = processOf(w, { booted: '7.0.2', fail: '7.0.2 schema' }).effects;
		const seenAtRollback: boolean[] = [];
		effects.rollbackCode = async () => {
			seenAtRollback.push(w.maintenance);
			w.rolledBack++;
		};
		await resumeUpdateRun(effects);
		// SEC7-221: maintenance stays ON before rollbackCode restart (no unmaintained half-rolled-back window).
		expect(seenAtRollback).toEqual([true]);
		expect((await journalOf(w)).state).toBe('ROLLED_BACK_CODE');
	});

	test('#10: a phase failing WHILE the process stops stays running for the next boot — never a failure exit', async () => {
		const w = world(false);
		const within = { ...INPUT, target: '7.0.2', targetData: [7, 0, 0] };
		await startUpdateRun(within, processOf(w).effects);
		const effects = processOf(w, { booted: '7.0.2', fail: '7.0.2 schema' }).effects;
		effects.stopping = () => true;
		const stopped = await resumeUpdateRun(effects);
		expect(stopped?.state).toBe('restarting');
		const journal = await journalOf(w);
		expect(journal.state).toBe('CODE_SWAPPED');
		expect(journal.phases.at(-1)?.outcome).toBe('running');
		expect(w.rolledBack).toBe(0);
		// the next boot (not stopping) re-runs it forward and lands
		const next = await resumeUpdateRun(processOf(w, { booted: '7.0.2' }).effects);
		expect(next?.journal.state).toBe('CONFIRMED');
	});

	test('#7: the first journal creates a missing runs root, private (0700)', async () => {
		const parent = mkdtempSync(join(tmpdir(), 'dedalo_run_root_'));
		roots.push(parent);
		const root = join(parent, 'not', 'yet');
		const journal = createRunJournal({
			from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
			to: { release: '7.0.2', data: '7.0.0', model: '7.0.0' },
			plan: [],
		});
		await writeRunJournal(root, journal);
		expect(statSync(root).mode & 0o777).toBe(0o700);
		const [read] = await readRunJournals(root);
		expect(read?.ok && read.journal.run_id).toBe(journal.run_id);
	});
});

describe('RDA-1762: a post-verify that could not read the install judges no release', () => {
	const WITHIN = { ...INPUT, target: '7.0.2', targetData: [7, 0, 0] };
	/** The predicate itself throwing, through the real verifyRun. */
	const unreadableVerify = (journal: RunJournal) =>
		verifyRun(journal, {} as VerifyReads, [
			{
				id: 'data_version',
				check: async () => {
					throw new Error('connection closed');
				},
			},
		]);
	const CUTS: { name: string; state: string; cut: (effects: RunEffects) => void }[] = [
		{
			name: 'the process is stopping',
			state: 'restarting',
			cut: (effects) => {
				effects.stopping = () => true;
			},
		},
		{
			name: 'the lock went with the database',
			state: 'lock_lost',
			cut: (effects) => {
				let held = true;
				effects.lock = async () => ({ release: async () => {}, held: async () => held });
				effects.verify = (journal) => {
					held = false;
					return unreadableVerify(journal);
				};
			},
		},
		{ name: 'the database only dropped the reads', state: 'unverified', cut: () => {} },
	];
	for (const input of [WITHIN, INPUT]) {
		for (const { name, state, cut } of CUTS) {
			test(`${name} (to ${input.target}): the run is left to verify again, and is confirmed`, async () => {
				const w = world(false);
				await startUpdateRun(input, processOf(w).effects);
				const { effects } = processOf(w, { booted: input.target });
				effects.verify = unreadableVerify;
				cut(effects);
				const outcome = await resumeUpdateRun(effects);
				expect(outcome?.state as string).toBe(state);
				const left = await journalOf(w);
				expect(['ROLLED_BACK_CODE', 'NEEDS_DB_RESTORE']).not.toContain(left.state);
				expect(left.phases.every((phase) => phase.outcome === 'ok')).toBe(true);
				expect([w.rolledBack, w.confirmed, w.maintenance]).toEqual([0, 0, true]);
				const calls = w.calls.length;
				const next = await resumeUpdateRun(processOf(w, { booted: input.target }).effects);
				expect(next?.journal.state).toBe('CONFIRMED');
				expect(w.calls).toHaveLength(calls); // no phase ran again
			});
		}
	}

	test('a WRONG value beside an unreadable one is still a verdict', async () => {
		const w = world(false);
		await startUpdateRun(WITHIN, processOf(w).effects);
		const verdicts: PredicateVerdict[] = [
			{ id: 'schema_clean', ok: false, detail: 'pending: 0099', unread: true },
			{ id: 'data_version', ok: false, detail: 'database 6.0.0' },
		];
		const { effects } = processOf(w, { booted: '7.0.2', verified: false, verdicts });
		await resumeUpdateRun(effects);
		const journal = await journalOf(w);
		expect(journal.state).toBe('ROLLED_BACK_CODE');
		expect(JSON.stringify(journal.verify)).not.toContain('unread');
	});

	test('an ontology-only run verifies again in THIS process: no restart is coming', async () => {
		const w = world(false);
		const { effects } = processOf(w);
		let verifies = 0;
		const verify = effects.verify;
		effects.verify = (journal) => (++verifies === 1 ? unreadableVerify(journal) : verify(journal));
		const plan = ontologyOnlyPlan({
			installedRelease: '7.0.1',
			installedData: [7, 0, 0],
			plans: PLANS,
		});
		expect(await startPlannedRun(plan, effects)).toMatchObject({
			state: 'ended',
			journal: { state: 'CONFIRMED' },
		});
		expect(verifies).toBe(2);
	});
});

describe('review 2026-10-30 (3): the lock the run holds', () => {
	test('#8: a lock lost mid-run stops the run resumable (phase left running) — never a failure exit', async () => {
		const w = world(false);
		const within = { ...INPUT, target: '7.0.2', targetData: [7, 0, 0] };
		await startUpdateRun(within, processOf(w).effects);
		const effects = processOf(w, { booted: '7.0.2' }).effects;
		let checks = 0;
		effects.lock = async () => ({
			release: async () => {},
			held: async () => {
				checks++;
				return false; // the code settle runs no runner; the schema phase asks and finds it gone
			},
		});
		const stopped = await resumeUpdateRun(effects);
		expect(stopped?.state).toBe('lock_lost');
		expect(checks).toBe(1);
		const journal = await journalOf(w);
		expect(journal.state).toBe('CODE_SWAPPED');
		expect(journal.phases.at(-1)).toMatchObject({ step: { kind: 'schema' }, outcome: 'running' });
		expect(w.calls).not.toContain('7.0.2 schema'); // the runner never ran without the lock
		expect(w.rolledBack).toBe(0);
		const next = await resumeUpdateRun(processOf(w, { booted: '7.0.2' }).effects);
		expect(next?.journal.state).toBe('CONFIRMED');
	});

	test('(5) #7: a lock lost WHILE a phase ran: the phase is left running (not settled ok), resumable', async () => {
		const w = world(false);
		const within = { ...INPUT, target: '7.0.2', targetData: [7, 0, 0] };
		await startUpdateRun(within, processOf(w).effects);
		const effects = processOf(w, { booted: '7.0.2' }).effects;
		let checks = 0;
		effects.lock = async () => ({
			release: async () => {},
			held: async () => ++checks < 2, // held before the schema phase, gone after it
		});
		const stopped = await resumeUpdateRun(effects);
		expect(stopped?.state).toBe('lock_lost');
		expect(w.calls).toContain('7.0.2 schema'); // it ran…
		const journal = await journalOf(w);
		expect(journal.phases.at(-1)).toMatchObject({ step: { kind: 'schema' }, outcome: 'running' }); // …but was not settled
		const next = await resumeUpdateRun(processOf(w, { booted: '7.0.2' }).effects);
		expect(next?.journal.state).toBe('CONFIRMED');
	});

	/** An ontology-only start whose FIRST lock dies while the phase runs; later locks as `retake` says. */
	async function startLosingItsLock(retake: 'free' | 'taken', phaseThrows = false) {
		const w = world(false);
		const { effects } = processOf(w);
		let locks = 0;
		effects.lock = async () => {
			locks++;
			if (locks > 1 && retake === 'taken') return null;
			let asked = 0;
			const dies = locks === 1;
			return { release: async () => {}, held: async () => !dies || ++asked < 2 };
		};
		effects.sleep = async () => {};
		const run = effects.runners.ontology;
		effects.runners = {
			...effects.runners,
			ontology: async (entry, journal) => {
				const result = await run(entry, journal);
				if (phaseThrows && locks === 1) throw new Error('connection closed');
				return result;
			},
		};
		const plan = ontologyOnlyPlan({
			installedRelease: '7.0.1',
			installedData: [7, 0, 0],
			plans: PLANS,
		});
		return { w, outcome: await startPlannedRun(plan, effects) };
	}

	test('RDA-075: a started run that loses its lock resumes in THIS process — no restart is coming', async () => {
		for (const phaseThrows of [false, true]) {
			const { w, outcome } = await startLosingItsLock('free', phaseThrows);
			expect(outcome).toMatchObject({ state: 'ended', journal: { state: 'CONFIRMED' } });
			expect(w.calls).toHaveLength(2); // the cut phase ran again, forward
			expect(w.maintenance).toBe(false);
		}
	});

	test('RDA-075: a lock another session took meanwhile: the outcome is lock_lost, a failed job, the run resumable', async () => {
		const { w, outcome } = await startLosingItsLock('taken');
		expect(outcome.state).toBe('lock_lost');
		expect(() => outcomeOrThrow(outcome)).toThrow('interrupted');
		expect(w.maintenance).toBe(true);
		expect((await journalOf(w)).phases.at(-1)?.outcome).toBe('running');
	});

	test('RDA-088: a plan an older release made without the owed phases is closed by the target tree it installs', async () => {
		const w = world(false);
		const { effects } = processOf(w);
		const older = {
			ok: true as const,
			from: { release: '7.0.2-rc.1', data: '7.0.0', model: '7.0.0' },
			to: { release: '7.0.2', data: '7.0.0', model: '7.0.0' },
			plan: [
				{ release: '7.0.2', step: { kind: 'code' as const } },
				{ release: '7.0.2', step: { kind: 'schema' as const } },
			],
			releasePlans: {},
		};
		await startPlannedRun(older, effects);
		const resumed = await resumeUpdateRun(processOf(w, { booted: '7.0.2' }).effects);
		expect(resumed?.journal.state).toBe('CONFIRMED');
		expect(w.calls).toEqual(['7.0.2 code', '7.0.2 schema', '7.0.2 ancillary']);
	});

	test('(5) #10: a run that started while this start waited for the lock refuses it under the lock', async () => {
		const w = world(false);
		const effects = processOf(w).effects;
		effects.lock = async () => {
			// the other starter's run lands while this one waits for the lock
			await writeRunJournal(
				w.root,
				createRunJournal({
					from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
					to: { release: '7.0.2', data: '7.0.0', model: '7.0.0' },
					plan: [],
				}),
			);
			return { release: async () => {} };
		};
		const refusal = await startUpdateRun(
			{ ...INPUT, target: '7.0.2', targetData: [7, 0, 0] },
			effects,
		).catch((error: unknown) => error);
		expect(isDedaloError(refusal) && refusal.coordinates?.rule).toBe('run_in_flight');
		expect(w.calls).toEqual([]);
	});

	test('#10: a lock held at boot is retried after each wait, and the run resumes once it frees', async () => {
		const w = world(false);
		const within = { ...INPUT, target: '7.0.2', targetData: [7, 0, 0] };
		await startUpdateRun(within, processOf(w).effects);
		const effects = processOf(w, { booted: '7.0.2' }).effects;
		let attempts = 0;
		effects.lock = async () => (++attempts < 3 ? null : { release: async () => {} });
		const waited: number[] = [];
		const resumed = await resumeUpdateRun(effects, [10, 20, 30], async (ms) => {
			waited.push(ms);
		});
		expect(attempts).toBe(3);
		expect(waited).toEqual([10, 20]);
		expect(resumed?.journal.state).toBe('CONFIRMED');
	});

	test('(4) #3: a run settled by the holder while the boot waited is NOT resumed from the stale snapshot', async () => {
		const w = world(false);
		const within = { ...INPUT, target: '7.0.2', targetData: [7, 0, 0] };
		await startUpdateRun(within, processOf(w).effects);
		const before = await journalOf(w);
		const effects = processOf(w, { booted: '7.0.2' }).effects;
		let attempts = 0;
		effects.lock = async () => (++attempts < 2 ? null : { release: async () => {} });
		const callsBefore = w.calls.length;
		const resumed = await resumeUpdateRun(effects, [10], async () => {
			// the holder (an operator's abort) ends the run during the wait
			await writeRunJournal(
				w.root,
				transition(before, 'ABANDONED', 'planted: aborted while the boot waited'),
			);
		});
		expect(resumed).toBeNull();
		expect(w.calls.length).toBe(callsBefore); // no runner ran
		expect((await journalOf(w)).state).toBe('ABANDONED'); // nothing overwrote it
	});

	test('#10: …never past the window, and never while the process stops', async () => {
		const w = world(false);
		const within = { ...INPUT, target: '7.0.2', targetData: [7, 0, 0] };
		await startUpdateRun(within, processOf(w).effects);
		const held = processOf(w, { booted: '7.0.2' }).effects;
		let attempts = 0;
		held.lock = async () => {
			attempts++;
			return null;
		};
		expect(await resumeUpdateRun(held, [1, 1], async () => {})).toBeNull();
		expect(attempts).toBe(3);
		const stopping = processOf(w, { booted: '7.0.2' }).effects;
		stopping.stopping = () => true;
		let tried = 0;
		stopping.lock = async () => {
			tried++;
			return null;
		};
		expect(await resumeUpdateRun(stopping, [1, 1], async () => {})).toBeNull();
		expect(tried).toBe(1); // the one attempt, no retry once stopping
		expect((await journalOf(w)).state).toBe('BACKED_UP'); // still in flight for the next boot
	});
});

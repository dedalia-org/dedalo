/**
 * THE BOOT × RUN-JOURNAL STATE MACHINE (W9: RCX-152) — every RunState of the
 * newest journal × which tree boots (the run's target, or another) × whether a
 * human closed the run, driven through the SAME composition server.ts runs:
 * readBootRun → bootRunDecision → confirmBootWhenReachable (the post-listen
 * composition server.ts calls with its closures; real confirmBootedCodeUpdate
 * over a scratch sentinel) → runFactsOf → /health.
 *
 * Properties (each asserted over the whole product, not a sample):
 *  P1 a boot NEVER confirms the sentinel while the newest run ended
 *     ROLLED_BACK_CODE, unclosed, and this tree is its target — the order lives in
 *     the journal, so a restart of the ordered-out tree (Restart=always, a
 *     reboot) leaves the supervisor's rollback armed: sentinel `pending`, no
 *     Publication API hook, /health RED, no migration, no resume;
 *  P2 every terminal state but NEEDS_DB_RESTORE/ROLLED_BACK_CODE claims nothing
 *     (the boot runs as before and confirms its pending sentinel);
 *  P3 a ROLLED_BACK_CODE run claims nothing on ANOTHER tree (the previous tree
 *     the supervisor put back), once a human closed it (`update abort`), or once
 *     a newer run superseded it;
 *  P4 a non-terminal run claims the boot (resumed; the direct confirm stands aside).
 *
 * RCX-153: the post-listen confirmation is a state transition RETRIED until the
 * database answers (settleBootConfirmationWhenReachable), never one 2 s ping.
 */

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BootSchemaVerdict } from '../../install/db/migrate.ts';
import { anonymousHealthView, buildHealthPayload } from '../../src/core/api/health_payload.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import {
	type CodeUpdateSentinel,
	confirmBootedCodeUpdate,
} from '../../src/core/update/boot_confirm.ts';
import type { DataVersionState } from '../../src/core/update/boot_state.ts';
import { DEDALO_ENGINE_VERSION } from '../../src/core/update/build_stamp.ts';
import { INSTALLED_DIGEST } from '../../src/core/update/install_stamp.ts';
import {
	BOOT_CONFIRM_RETRY_MS,
	type BootedTree,
	bootConfirmRetryDelay,
	bootRunDecision,
	confirmBootWhenReachable,
	probeDatabaseForConfirmation,
	readBootRun,
	serverBootConfirmationPlan,
	settleBootConfirmationWhenReachable,
} from '../../src/core/update/run/boot.ts';
import {
	closeRollback,
	createRunJournal,
	maintenanceToRestore,
	type RunJournal,
	runDoorBlock,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';
import { runFactsOf } from '../../src/core/update/run/production.ts';
import { isTerminal, type RunState } from '../../src/core/update/run/states.ts';

/** A database on this engine's data version: the decision's ordinary input. */
const OK_VERSION: DataVersionState = { state: 'ok', installed: '7.0.0', code: '7.0.0' };

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), 'dedalo_boot_sm_'));
	roots.push(root);
	return root;
}

const ALL_STATES: readonly RunState[] = [
	'PLANNED',
	'PREFLIGHT_OK',
	'BACKED_UP',
	'CODE_SWAPPED',
	'ONTOLOGY_APPLIED',
	'SCHEMA_APPLIED',
	'DATA_APPLIED',
	'ANCILLARY_APPLIED',
	'VERIFIED',
	'CONFIRMED',
	'REFUSED',
	'FAILED_PRE_SWAP',
	'ROLLED_BACK_CODE',
	'NEEDS_DB_RESTORE',
	'MANUAL',
	'ABANDONED',
];

/** The run's target: THIS process's tree (release + digest), as a swap stamps it. */
const TARGET: BootedTree = { release: DEDALO_ENGINE_VERSION, digest: INSTALLED_DIGEST };
const PREVIOUS: BootedTree = { release: '7.0.1', digest: 'f'.repeat(64) };

/** A run to THIS tree, its code phase done, planted at `state` (the journal as a crash leaves it). */
function runAt(state: RunState, runId?: string): RunJournal {
	const journal = createRunJournal({
		from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
		to: {
			release: DEDALO_ENGINE_VERSION,
			data: '7.0.0',
			model: '7.0.0',
			...(INSTALLED_DIGEST === null ? {} : { digest: INSTALLED_DIGEST }),
		},
		plan: [{ release: DEDALO_ENGINE_VERSION, step: { kind: 'code' } }],
	});
	const now = new Date().toISOString();
	return {
		...journal,
		...(runId === undefined ? {} : { run_id: runId }),
		state,
		phases: [
			{
				release: DEDALO_ENGINE_VERSION,
				step: { kind: 'code' },
				started: now,
				finished: now,
				outcome: 'ok',
				evidence: {},
			},
		],
		maintenance_before: false,
	};
}

function plantSentinel(): string {
	const path = join(scratch(), 'last_code_update.json');
	const sentinel: CodeUpdateSentinel = {
		version: DEDALO_ENGINE_VERSION,
		previousVersion: '7.0.1',
		updateMode: 'tree_swap',
		stamp: '20261130T000000Z',
		backupDir: '/nonexistent/backup',
		...(INSTALLED_DIGEST === null ? {} : { installDigest: INSTALLED_DIGEST }),
		status: 'pending',
		rollback_attempted: false,
	};
	writeFileSync(path, JSON.stringify(sentinel));
	return path;
}

const OK_VERDICT: BootSchemaVerdict = {
	state: 'ok',
	applied: [],
	deferred: [],
	schemaMoved: false,
	error: null,
};

interface BootOutcome {
	claimed: boolean;
	rollbackOrdered: boolean;
	decision: ReturnType<typeof bootRunDecision>;
	sentinel: string;
	hookCalls: number;
	resumes: number;
	healthRed: boolean;
}

/** One boot of `booted` over `journals` (oldest first), exactly as server.ts composes it. */
async function boot(
	journals: RunJournal[],
	booted: BootedTree,
	plant: (root: string) => void = () => {},
): Promise<BootOutcome> {
	const root = scratch();
	for (const journal of journals) await writeRunJournal(root, journal);
	plant(root);
	const sentinelPath = plantSentinel();
	const quiet = [spyOn(console, 'error'), spyOn(console, 'log'), spyOn(console, 'warn')];
	for (const spy of quiet) spy.mockImplementation(() => {});
	try {
		const run = await readBootRun(root, booted);
		const decision = bootRunDecision(false, run, OK_VERSION);
		let hookCalls = 0;
		let resumes = 0;
		// THE production post-listen composition (server.ts hands it only its
		// closures). A run in flight is RESUMED through the seam: the decision and
		// the hand-off are the property there, not a production resume over scratch.
		const outcome = await confirmBootWhenReachable(
			{
				decision,
				bootRun: run,
				verdict: () => OK_VERDICT,
				afterConfirmed: () => {
					hookCalls++;
				},
				stopping: () => false,
			},
			{
				probe: async () => true,
				confirm: (hook, verdict, needsRestore) =>
					confirmBootedCodeUpdate(
						sentinelPath,
						booted.release,
						booted.digest,
						hook,
						verdict,
						needsRestore,
					),
				resume: async () => {
					resumes++;
					return 'resumed';
				},
			},
		);
		expect(outcome).toBe('settled');
		// RCY-396: production's facts AND production's on_target rule, judged on
		// the tree this boot plays — never a test-side copy of the rule.
		const health = buildHealthPayload({
			dbOk: true,
			entity: 'test',
			installDigest: booted.digest,
			requestId: 'r',
			updateRun: run === null ? null : runFactsOf(run.journal, booted),
		});
		return {
			claimed: run !== null,
			rollbackOrdered: run?.rollbackOrdered === true,
			decision,
			sentinel: (JSON.parse(readFileSync(sentinelPath, 'utf8')) as CodeUpdateSentinel).status,
			hookCalls,
			resumes,
			healthRed: health.result === 'error',
		};
	} finally {
		for (const spy of quiet) spy.mockRestore();
	}
}

describe('boot × run-journal state machine', () => {
	test('P1: the ordered-out tree never confirms, stays red, moves nothing — every restart', async () => {
		const ordered = runAt('ROLLED_BACK_CODE');
		for (let restart = 0; restart < 3; restart++) {
			const outcome = await boot([ordered], TARGET);
			expect(outcome.rollbackOrdered).toBe(true);
			expect(outcome.sentinel).toBe('pending');
			expect(outcome.hookCalls).toBe(0);
			expect(outcome.healthRed).toBe(true);
			expect(outcome.decision).toEqual({
				bootMigrations: false,
				onlineMigrations: false,
				resumeRun: false,
				confirmSentinel: false,
				confirmNeedsRestore: false,
			});
		}
	});

	test('P1–P4 over every state × booted tree', async () => {
		for (const state of ALL_STATES) {
			for (const booted of [TARGET, PREVIOUS]) {
				const outcome = await boot([runAt(state)], booted);
				const label = `${state} on ${booted === TARGET ? 'target' : 'previous'}`;
				if (!isTerminal(state)) {
					expect({
						label,
						claimed: outcome.claimed,
						resume: outcome.decision.resumeRun,
						resumed: outcome.resumes,
						sentinel: outcome.sentinel,
					}).toEqual({ label, claimed: true, resume: true, resumed: 1, sentinel: 'pending' });
					continue;
				}
				const ordered = state === 'ROLLED_BACK_CODE' && booted === TARGET;
				expect({ label, ordered: outcome.rollbackOrdered }).toEqual({ label, ordered });
				// The confirm: never on the ordered-out tree; on the target otherwise;
				// another tree is not the sentinel's (mismatch → stays pending).
				const confirms = booted === TARGET && !ordered;
				expect({ label, sentinel: outcome.sentinel }).toEqual({
					label,
					sentinel: confirms ? 'confirmed' : 'pending',
				});
				expect({ label, hook: outcome.hookCalls }).toEqual({ label, hook: confirms ? 1 : 0 });
				expect({ label, red: outcome.healthRed }).toEqual({ label, red: ordered });
				expect({ label, resumed: outcome.resumes }).toEqual({ label, resumed: 0 });
				const claims = ordered || state === 'NEEDS_DB_RESTORE';
				expect({ label, claimed: outcome.claimed }).toEqual({ label, claimed: claims });
			}
		}
	});

	test('P3: a human close (`update abort`) withdraws the order — the next boot confirms', async () => {
		const closed = closeRollback(runAt('ROLLED_BACK_CODE'), 'kept on purpose');
		const outcome = await boot([closed], TARGET);
		expect(outcome.claimed).toBe(false);
		expect(outcome.sentinel).toBe('confirmed');
		expect(outcome.hookCalls).toBe(1);
		expect(outcome.healthRed).toBe(false);
	});

	test('P3: a newer run supersedes the order', async () => {
		const older = runAt('ROLLED_BACK_CODE', '20261130T000000000Z_aaaaaaaa');
		const newer = runAt('CONFIRMED', '20261130T000001000Z_bbbbbbbb');
		const outcome = await boot([older, newer], TARGET);
		expect(outcome.claimed).toBe(false);
		expect(outcome.sentinel).toBe('confirmed');
	});

	test('P3: an OLDER order under a newer terminal run is history, not a claim', async () => {
		const newerOrder = runAt('ROLLED_BACK_CODE', '20261130T000001000Z_bbbbbbbb');
		const older = runAt('CONFIRMED', '20261130T000000000Z_aaaaaaaa');
		const outcome = await boot([older, newerOrder], TARGET);
		expect(outcome.rollbackOrdered).toBe(true);
		expect(outcome.sentinel).toBe('pending');
	});
});

/** A run that never swapped code, ended at `state` (REFUSED at preflight, FAILED_PRE_SWAP, an ontology-only run). */
function noSwapRun(state: RunState, runId: string, kind: 'code' | 'ontology' = 'code'): RunJournal {
	const swapped = runAt(state, runId);
	const now = new Date().toISOString();
	return {
		...swapped,
		phases:
			state === 'REFUSED'
				? []
				: [
						{
							release: DEDALO_ENGINE_VERSION,
							step: { kind },
							started: now,
							finished: now,
							outcome: 'failed',
							evidence: {},
						},
					],
	};
}

describe('RCY-078: one policy for an unclosed ROLLED_BACK_CODE — every journal is read', () => {
	const ORDER = '20261130T000000000Z_aaaaaaaa';
	const LATER = '20261130T000001000Z_bbbbbbbb';
	const laterRuns: [string, (root: string) => RunJournal | null][] = [
		['a later run REFUSED at preflight', () => noSwapRun('REFUSED', LATER)],
		['a later FAILED_PRE_SWAP (code phase failed)', () => noSwapRun('FAILED_PRE_SWAP', LATER)],
		['a later ontology-only run', () => noSwapRun('FAILED_PRE_SWAP', LATER, 'ontology')],
		[
			'a later TORN journal',
			(root) => {
				writeFileSync(join(root, `${LATER}.json`), '{"run_id": "torn');
				return null;
			},
		],
	];
	for (const [label, later] of laterRuns) {
		test(`${label} does not withdraw the order: red, never confirms, moves nothing`, async () => {
			// (the order alone is red: P1 above — this leg differs only by the later file)
			const withLater = await boot([runAt('ROLLED_BACK_CODE', ORDER)], TARGET, (root) => {
				const journal = later(root);
				if (journal !== null)
					writeFileSync(join(root, `${journal.run_id}.json`), JSON.stringify(journal));
			});
			expect({ label, ordered: withLater.rollbackOrdered }).toEqual({ label, ordered: true });
			expect({ label, red: withLater.healthRed }).toEqual({ label, red: true });
			expect({ label, sentinel: withLater.sentinel }).toEqual({ label, sentinel: 'pending' });
			expect({ label, hook: withLater.hookCalls }).toEqual({ label, hook: 0 });
			expect(withLater.decision.bootMigrations).toBe(false);
		});
	}

	test('the run door refuses a new run on the ordered-out tree — and only there', async () => {
		const root = scratch();
		await writeRunJournal(root, runAt('ROLLED_BACK_CODE', ORDER));
		await writeRunJournal(root, noSwapRun('REFUSED', LATER));
		expect(await runDoorBlock(root, TARGET)).toEqual({
			reason: 'rollback_ordered',
			run_id: ORDER,
			state: 'ROLLED_BACK_CODE',
		});
		// the previous tree the supervisor put back may start the retry
		expect(await runDoorBlock(root, PREVIOUS)).toBeNull();
		// the human's close withdraws it
		await writeRunJournal(root, closeRollback(runAt('ROLLED_BACK_CODE', ORDER), 'kept'));
		expect(await runDoorBlock(root, TARGET)).toBeNull();
	});
});

describe('RCY-396: /health judges on_target by the ENGINE rule (runFactsOf → runsTargetTree)', () => {
	// a run whose target carries a digest (a developer build's identity)
	const ordered = runAt('ROLLED_BACK_CODE');
	const run = { ...ordered, to: { ...ordered.to, digest: 'd'.repeat(64) } };
	const red = (tree: BootedTree) =>
		buildHealthPayload({
			dbOk: true,
			entity: 'test',
			installDigest: tree.digest,
			requestId: 'r',
			updateRun: runFactsOf(run, tree),
		}).result === 'error';
	test('the ordered-out tree is red; the previous tree and a same-version build on another digest are not', () => {
		expect(red({ release: run.to.release, digest: 'd'.repeat(64) })).toBe(true);
		expect(red(PREVIOUS)).toBe(false);
		expect(red({ release: run.to.release, digest: 'e'.repeat(64) })).toBe(false);
	});
});

describe('RCX-153: the post-listen confirmation is retried until the database answers', () => {
	async function drive(misses: number, stopAfter = Number.POSITIVE_INFINITY) {
		let probes = 0;
		let settles = 0;
		const waits: number[] = [];
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const outcome = await settleBootConfirmationWhenReachable({
				probe: async () => ++probes > misses,
				settle: async () => {
					settles++;
				},
				stopping: () => waits.length >= stopAfter,
				wait: async (ms) => {
					waits.push(ms);
				},
			});
			return { outcome, probes, settles, waits, warned: warn.mock.calls.length };
		} finally {
			warn.mockRestore();
		}
	}

	test('a missed first ping is not the end: settled once, on the first answering attempt', async () => {
		for (const misses of [0, 1, 3, 12]) {
			const run = await drive(misses);
			expect(run.outcome).toBe('settled');
			expect(run.settles).toBe(1);
			expect(run.probes).toBe(misses + 1);
			expect(run.waits).toEqual(
				Array.from({ length: misses }, (_, at) => bootConfirmRetryDelay(at)),
			);
			expect(run.warned).toBe(misses > 0 ? 1 : 0);
		}
	});

	test('the wait never ends the retrying: past the schedule it is one a minute', () => {
		expect(bootConfirmRetryDelay(BOOT_CONFIRM_RETRY_MS.length)).toBe(60_000);
		expect(bootConfirmRetryDelay(10_000)).toBe(60_000);
	});

	test('a shutdown stops the retrying, and nothing is settled', async () => {
		const run = await drive(Number.POSITIVE_INFINITY, 4);
		expect(run.outcome).toBe('stopped');
		expect(run.settles).toBe(0);
	});

	test('a settle that throws is logged, never thrown into the boot', async () => {
		const error = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const outcome = await settleBootConfirmationWhenReachable({
				probe: async () => true,
				settle: async () => {
					throw new Error('boom');
				},
				stopping: () => false,
			});
			expect(outcome).toBe('settled');
			expect(error).toHaveBeenCalled();
		} finally {
			error.mockRestore();
		}
	});

	test('the probe is its own, uncached: it answers against the suite database', async () => {
		expect(await probeDatabaseForConfirmation()).toBe(true);
	});

	// W9 review S3-9: the composition server.ts calls, driven here — no source census.
	async function compose(options: {
		answersAfter: number;
		stopAfterWaits?: number;
		resumeRun?: boolean;
		/** RCY-315: the first N confirmations FAIL (the sentinel write did not land). */
		confirmFails?: number;
	}) {
		let probes = 0;
		let confirms = 0;
		const waits: number[] = [];
		const resumedWith: boolean[] = [];
		const stopping = () => waits.length >= (options.stopAfterWaits ?? Number.POSITIVE_INFINITY);
		const resumeRun = options.resumeRun === true;
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const outcome = await confirmBootWhenReachable(
				{
					decision: {
						bootMigrations: false,
						onlineMigrations: false,
						resumeRun,
						confirmSentinel: !resumeRun,
						confirmNeedsRestore: false,
					},
					bootRun: null,
					verdict: () => OK_VERDICT,
					afterConfirmed: null,
					stopping,
				},
				{
					probe: async () => ++probes > options.answersAfter,
					// bounded: a composition that ignores `stopping` fails here, never hangs
					wait: async (ms) => {
						if (waits.length >= 50) throw new Error('retried past the stop: `stopping` ignored');
						waits.push(ms);
					},
					confirm: async () => {
						confirms++;
						return confirms <= (options.confirmFails ?? 0) ? 'failed' : 'confirmed';
					},
					resume: async (_hook, resumeStopping) => {
						resumedWith.push(resumeStopping === stopping);
						return 'resumed';
					},
				},
			);
			return { outcome, probes, confirms, waits, resumedWith };
		} finally {
			warn.mockRestore();
		}
	}

	test('the boot composition retries until the probe answers, then settles once', async () => {
		const run = await compose({ answersAfter: 3 });
		expect(run.outcome).toBe('settled');
		expect(run.probes).toBe(4);
		expect(run.confirms).toBe(1);
		expect(run.waits).toEqual([0, 1, 2].map(bootConfirmRetryDelay));
	});

	test('RCY-315: a confirmation whose sentinel write FAILED is retried on the same backoff until it lands', async () => {
		const run = await compose({ answersAfter: 0, confirmFails: 2 });
		expect(run.outcome).toBe('settled');
		expect(run.confirms).toBe(3);
		expect(run.probes).toBe(3);
		expect(run.waits).toEqual([0, 1].map(bootConfirmRetryDelay));
		// control: a refused or nothing-to-do outcome is final (no retry loop)
		const once = await compose({ answersAfter: 0 });
		expect(once.confirms).toBe(1);
		expect(once.waits).toEqual([]);
	});

	// AB7: root ignores the 0555 mode (a root dev container, an install-test VM):
	// there the first REAL write lands and the leg would be red for the environment
	test.if(process.getuid?.() !== 0)(
		'RCY-315 (non-root only: root ignores the mode): the REAL confirm reports `failed` on an unwritable sentinel dir, then confirms once it is writable',
		async () => {
			const sentinelPath = plantSentinel();
			const dir = join(sentinelPath, '..');
			const quiet = [spyOn(console, 'error'), spyOn(console, 'log')];
			for (const spy of quiet) spy.mockImplementation(() => {});
			chmodSync(dir, 0o555);
			try {
				const waits: number[] = [];
				const outcome = await confirmBootWhenReachable(
					{
						decision: bootRunDecision(false, null, OK_VERSION),
						bootRun: null,
						verdict: () => OK_VERDICT,
						afterConfirmed: null,
						stopping: () => false,
					},
					{
						probe: async () => true,
						wait: async (ms) => {
							waits.push(ms);
							chmodSync(dir, 0o755); // the disk comes back between two attempts
						},
						confirm: (hook, verdict, needsRestore) =>
							confirmBootedCodeUpdate(
								sentinelPath,
								TARGET.release,
								TARGET.digest,
								hook,
								verdict,
								needsRestore,
							),
					},
				);
				expect(outcome).toBe('settled');
				expect(waits).toEqual([bootConfirmRetryDelay(0)]);
				expect((JSON.parse(readFileSync(sentinelPath, 'utf8')) as CodeUpdateSentinel).status).toBe(
					'confirmed',
				);
			} finally {
				chmodSync(dir, 0o755);
				for (const spy of quiet) spy.mockRestore();
			}
		},
	);

	test('AB6: the flip landed but its directory fsync failed — the attempt is CONFIRMED, the hook runs exactly once, a retry finds nothing to do', async () => {
		const sentinelPath = plantSentinel();
		const quiet = [spyOn(console, 'error'), spyOn(console, 'log')];
		for (const spy of quiet) spy.mockImplementation(() => {});
		try {
			let hooks = 0;
			let dirSyncs = 0;
			const confirm = () =>
				confirmBootedCodeUpdate(
					sentinelPath,
					TARGET.release,
					TARGET.digest,
					() => {
						hooks++;
					},
					OK_VERDICT,
					true,
					{
						syncDirectory: async () => {
							dirSyncs++;
							throw Object.assign(new Error('planted EIO'), { code: 'EIO' });
						},
					},
				);
			expect(await confirm()).toBe('confirmed');
			expect(dirSyncs).toBe(1);
			expect((JSON.parse(readFileSync(sentinelPath, 'utf8')) as CodeUpdateSentinel).status).toBe(
				'confirmed',
			);
			expect(hooks).toBe(1);
			// the retry RCY-315 would run: nothing to do, and the hook is not run twice
			expect(await confirm()).toBe('nothing_to_do');
			expect(hooks).toBe(1);
			// no temp sibling left beside the sentinel
			expect(readdirSync(join(sentinelPath, '..'))).toEqual(['last_code_update.json']);
		} finally {
			for (const spy of quiet) spy.mockRestore();
		}
	});

	test('the boot composition stops when stopping flips — nothing confirmed', async () => {
		const run = await compose({ answersAfter: Number.POSITIVE_INFINITY, stopAfterWaits: 2 });
		expect(run.outcome).toBe('stopped');
		expect(run.confirms).toBe(0);
		expect(run.probes).toBe(2);
	});

	test('a run in flight is resumed with the SAME stopping flag, never directly confirmed', async () => {
		const run = await compose({ answersAfter: 0, resumeRun: true });
		expect(run.outcome).toBe('settled');
		expect(run.resumedWith).toEqual([true]);
		expect(run.confirms).toBe(0);
	});

	// W9 review3 #9: the DEFAULT probe is proven to ask the database — the
	// composition runs inside a query tap (query_tap.ts, the suite posture arms it)
	// and its ONE statement must come from probeDatabaseForConfirmation (the
	// confirm seam touches no database). The expected counts are literals.
	test('production default: the composition probes the suite database itself — one statement, from the probe', async () => {
		let confirms = 0;
		const { result: outcome, report } = await runWithQueryTap('boot confirm default probe', () =>
			confirmBootWhenReachable(
				{
					decision: bootRunDecision(false, null, OK_VERSION),
					bootRun: null,
					verdict: () => OK_VERDICT,
					afterConfirmed: null,
					stopping: () => false,
				},
				{
					wait: async () => {
						throw new Error('the suite database answers: no wait');
					},
					confirm: async () => {
						confirms++;
						return 'confirmed';
					},
				},
			),
		);
		expect(outcome).toBe('settled');
		expect(confirms).toBe(1);
		expect(report.count).toBe(1);
		expect(report.callers[0]?.frames).toContain('probeDatabaseForConfirmation');
	});

	// W9 review3 #10: server.ts hands confirmBootWhenReachable the plan THIS
	// builder makes — driven here with the server's own facts shape.
	function serverPlan(facts: {
		shutting: { value: boolean };
		smokeBoot: boolean;
		load: () =>
			| Promise<never>
			| Promise<{ triggerPublicationApiPush: (o: { smokeBoot: boolean }) => void }>;
	}) {
		return serverBootConfirmationPlan(
			{
				decision: bootRunDecision(false, null, OK_VERSION),
				bootRun: null,
				verdict: () => OK_VERDICT,
				smokeBoot: facts.smokeBoot,
				isShuttingDown: () => facts.shutting.value,
			},
			facts.load,
		);
	}

	test("server.ts's plan: a confirmed boot runs the publication push, loaded only AFTER the flip, the smoke fact carried", async () => {
		const order: string[] = [];
		const triggered: { smokeBoot: boolean }[] = [];
		const plan = serverPlan({
			shutting: { value: false },
			smokeBoot: false,
			load: async () => {
				order.push('loaded');
				return { triggerPublicationApiPush: (options) => triggered.push(options) };
			},
		});
		const outcome = await confirmBootWhenReachable(plan, {
			probe: async () => true,
			// the production confirm runs the hook after the sentinel reads confirmed
			confirm: async (hook) => {
				order.push('flipped');
				hook?.();
				return 'confirmed';
			},
		});
		await Bun.sleep(0);
		expect(outcome).toBe('settled');
		// building the plan loaded nothing: the ONE load comes after the flip
		expect(order).toEqual(['flipped', 'loaded']);
		expect(triggered).toEqual([{ smokeBoot: false }]);
	});

	test("server.ts's plan: a push module that fails to load is logged, never thrown", async () => {
		const error = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const plan = serverPlan({
				shutting: { value: false },
				smokeBoot: false,
				load: () => Promise.reject(new Error('module failed to load')),
			});
			expect(plan.afterConfirmed).not.toBeNull();
			plan.afterConfirmed?.();
			await Bun.sleep(0);
			expect(String(error.mock.calls[0]?.[0])).toContain('post-confirm trigger failed to load');
		} finally {
			error.mockRestore();
		}
	});

	test("server.ts's plan: the shutdown flag ends the retrying — read live, never captured", async () => {
		const shutting = { value: false };
		const plan = serverPlan({
			shutting,
			smokeBoot: false,
			load: () => Promise.reject(new Error('never loaded: nothing confirms')),
		});
		let confirms = 0;
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const outcome = await confirmBootWhenReachable(plan, {
				probe: async () => false,
				wait: async () => {
					if (shutting.value) throw new Error('retried past the shutdown');
					shutting.value = true;
				},
				confirm: async () => {
					confirms++;
					return 'confirmed';
				},
			});
			expect(outcome).toBe('stopped');
			expect(confirms).toBe(0);
		} finally {
			warn.mockRestore();
		}
	});
});

describe('RCX-040: /health tells a poller whether the run is OVER and which phase runs', () => {
	const wireRunOf = (journal: RunJournal) =>
		anonymousHealthView(
			buildHealthPayload({
				dbOk: true,
				entity: 'test',
				installDigest: null,
				requestId: 'r',
				updateRun: runFactsOf(journal),
			}),
		).update_run;

	test('P: for EVERY run state, the anonymous wire carries terminal = the server verdict', () => {
		for (const state of ALL_STATES) {
			const run = wireRunOf(runAt(state));
			expect(run?.state).toBe(state);
			expect(run?.terminal).toBe(isTerminal(state));
		}
		// anti-vacuity: both verdicts occur
		expect(ALL_STATES.some(isTerminal)).toBe(true);
		expect(ALL_STATES.some((state) => !isTerminal(state))).toBe(true);
	});

	test('a phase journaled running is advertised (kind + start); none between phases', () => {
		const journal = runAt('SCHEMA_APPLIED');
		const started = '2026-11-30T10:00:00.000Z';
		const running: RunJournal = {
			...journal,
			phases: [
				...journal.phases,
				{
					release: DEDALO_ENGINE_VERSION,
					step: { kind: 'data' } as never,
					started,
					finished: null,
					outcome: 'running',
					evidence: {},
				},
			],
		};
		expect(wireRunOf(running)).toEqual({
			state: 'SCHEMA_APPLIED',
			terminal: false,
			phase: { kind: 'data', started },
		});
		expect(wireRunOf(journal)).toEqual({ state: 'SCHEMA_APPLIED', terminal: false });
	});

	test('the run id, target and boot facts stay off the anonymous wire (review #17)', () => {
		const run = wireRunOf(runAt('CODE_SWAPPED')) as Record<string, unknown>;
		for (const key of ['run_id', 'target', 'owns_boot', 'on_target'])
			expect(key in run).toBe(false);
	});
});

describe('maintenance after a code rollback: put back once, by the tree that stays (G2 update-1)', () => {
	const RUN = '20261222T000000000Z_cccccccc';

	/** What `booted`'s boot over `root` does to maintenance mode (each value it sets). */
	async function lifted(root: string, booted: BootedTree): Promise<boolean[]> {
		const set: boolean[] = [];
		const quiet = [spyOn(console, 'error'), spyOn(console, 'log')];
		for (const spy of quiet) spy.mockImplementation(() => {});
		try {
			const run = await readBootRun(root, booted);
			// THE plan server.ts passes: its own restore, over this root, tree and flag
			const plan = serverBootConfirmationPlan({
				decision: bootRunDecision(false, run, OK_VERSION),
				bootRun: run,
				verdict: () => OK_VERDICT,
				smokeBoot: true,
				isShuttingDown: () => false,
			});
			const restore = plan.restoreMaintenance;
			if (restore === undefined) throw new Error('the server plan restores no maintenance');
			await confirmBootWhenReachable(
				{ ...plan, restoreMaintenance: () => restore(root, booted, (on) => set.push(on)) },
				{ probe: async () => true, confirm: async () => 'nothing_to_do' },
			);
			return set;
		} finally {
			for (const spy of quiet) spy.mockRestore();
		}
	}

	test('the failed tree keeps it on; the previous tree restores it; a later boot leaves it alone', async () => {
		for (const before of [false, true]) {
			const root = scratch();
			await writeRunJournal(root, {
				...runAt('ROLLED_BACK_CODE', RUN),
				maintenance_before: before,
			});
			expect(await lifted(root, TARGET)).toEqual([]);
			// the journal's own rule, without the boot decision that already stands still
			expect(await maintenanceToRestore(root, TARGET)).toBeNull();
			expect((await maintenanceToRestore(root, PREVIOUS))?.run_id).toBe(RUN);
			expect(await lifted(root, PREVIOUS)).toEqual([before]);
			// the operator switches maintenance on afterwards: no boot undoes it
			expect(await lifted(root, PREVIOUS)).toEqual([]);
		}
	});

	test('`update abort` keeps the target tree: its next boot restores it, once', async () => {
		const root = scratch();
		await writeRunJournal(root, closeRollback(runAt('ROLLED_BACK_CODE', RUN), 'kept'));
		expect(await lifted(root, TARGET)).toEqual([false]);
		expect(await lifted(root, TARGET)).toEqual([]);
	});

	test('no other ending, and no rollback older than a later swap, touches it', async () => {
		for (const state of ['CONFIRMED', 'NEEDS_DB_RESTORE', 'ABANDONED', 'MANUAL'] as const) {
			const root = scratch();
			await writeRunJournal(root, runAt('ROLLED_BACK_CODE', '20261221T000000000Z_dddddddd'));
			await writeRunJournal(root, runAt(state, RUN));
			expect(await lifted(root, PREVIOUS)).toEqual([]);
		}
	});
});

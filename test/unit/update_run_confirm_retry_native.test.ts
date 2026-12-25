/**
 * GATE — A RUN-OWNED CONFIRM THAT DID NOT LAND IS RETRIED IN THE SAME PROCESS (RCZ-127,
 * the RCY-315 class on the run's confirm; src/core/update/run/boot.ts resumeBootRun).
 *
 * Every panel code update ends in the new tree's boot RESUMING the run post-listen,
 * which confirms it. When that confirm's sentinel write failed (ENOSPC/EIO/EROFS) the
 * run stayed VERIFIED for the life of the process: /health green, maintenance ON for
 * everyone, the online lane never started, the sentinel pending for the watchdog to roll
 * a verified tree back at the next red /health. The direct confirm was already retried
 * (RCY-315); this one was not.
 *
 * The REAL boot composition over scratch roots: a VERIFIED code-run journal of THIS
 * tree, its pending sentinel in a directory made READ-ONLY (the write fails for real),
 * driven by settleBootConfirmationWhenReachable with the REAL resumeBootRun and
 * productionRunEffects (scratch runs root, sentinel, online-lane seam). The first wait
 * makes the directory writable again. Expected within one process: two settles, the
 * journal CONFIRMED, the sentinel confirmed, maintenance back to its pre-run value, the
 * online lane started once.
 *
 * Mutant: resumeBootRun answering 'resumed' whatever the outcome → one settle, the run
 * left VERIFIED, maintenance ON → red.
 *
 * Driven through confirmBootWhenReachable — the composition server.ts calls — with only
 * its `resume` seam pointed at scratch roots (review of RCZ-127 #13). Two more legs:
 *  - the RUNS ROOT is read-only too on the first attempt (the confirm-failure note cannot
 *    be journaled either — the very ENOSPC/EIO volume): still retried, CONFIRMED (#5);
 *  - RDA-254: the sentinel flips but the CONFIRMED journal write fails: retried too (the
 *    sentinel said confirmed while every update door answered run_in_flight);
 *  - the sentinel names ANOTHER tree (nothing this process can flip): ONE settle, the run
 *    left VERIFIED — never re-resumed every minute for the life of the process (#16).
 *
 * RDF-30: the same loop for a resumed run whose POST-VERIFY was cut short by a database
 * outage (RDA-1762: reads dropped; RDA-075: the lock gone). Those runs start with their
 * phases done but not VERIFIED, and the real verifyRun judges the first attempt.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getServerState, setServerState } from '../../src/core/resolve/server_state.ts';
import type { CodeUpdateSentinel } from '../../src/core/update/boot_confirm.ts';
import { DEDALO_ENGINE_VERSION } from '../../src/core/update/build_stamp.ts';
import { INSTALLED_DIGEST } from '../../src/core/update/install_stamp.ts';
import {
	type BootRunDecision,
	confirmBootWhenReachable,
	resumeBootRun,
} from '../../src/core/update/run/boot.ts';
import {
	createRunJournal,
	finishPhase,
	readRunJournals,
	startPhase,
	transition,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';
import type { ProductionSeams } from '../../src/core/update/run/production.ts';
import { type VerifyReads, verifyRun } from '../../src/core/update/run/verify.ts';

const roots: string[] = [];
/** Directories a leg made read-only: restored FIRST, or rmSync cannot unlink inside them (#19). */
const lockedDirs: string[] = [];
const maintenanceBefore = getServerState().maintenance_mode === true;
afterAll(() => {
	setServerState({ maintenance_mode: maintenanceBefore });
	for (const dir of lockedDirs) chmodSync(dir, 0o700);
	for (const root of roots) {
		chmodSync(root, 0o700);
		rmSync(root, { recursive: true, force: true });
	}
});

/** Make `dir` read-only, remembered for the teardown. */
function lock(dir: string): void {
	lockedDirs.push(dir);
	chmodSync(dir, 0o500);
}

function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), 'dedalo_confirm_retry_'));
	roots.push(root);
	return root;
}

/** A code run onto THIS tree, every phase done, not yet verified, entered with maintenance OFF. */
function finishedRun() {
	const tree = { release: DEDALO_ENGINE_VERSION, digest: INSTALLED_DIGEST };
	let journal = createRunJournal({
		from: { release: '7.0.0', data: '7.0.0', model: '7.0.0' },
		to: {
			release: tree.release,
			data: '7.0.0',
			model: '7.0.0',
			...(tree.digest === null ? {} : { digest: tree.digest }),
		},
		plan: [{ release: tree.release, step: { kind: 'code' } }],
	});
	journal = { ...journal, maintenance_before: false };
	journal = transition(transition(journal, 'PREFLIGHT_OK'), 'BACKED_UP');
	return finishPhase(startPhase(journal), 'ok', {});
}

const verifiedRun = () => transition(finishedRun(), 'VERIFIED');

/** A pending sentinel for `version` in a fresh directory; answers its path and directory. */
function pendingSentinel(version: string): { sentinelDir: string; sentinelPath: string } {
	const sentinelDir = join(scratch(), 'backup_root');
	mkdirSync(sentinelDir);
	const sentinelPath = join(sentinelDir, 'last_code_update.json');
	const sentinel: CodeUpdateSentinel = {
		version,
		previousVersion: '7.0.0',
		updateMode: 'tree_swap',
		stamp: '20261217T000000Z',
		backupDir: '/nonexistent/backup',
		...(INSTALLED_DIGEST === null || version !== DEDALO_ENGINE_VERSION
			? {}
			: { installDigest: INSTALLED_DIGEST }),
		status: 'pending',
		rollback_attempted: false,
	};
	writeFileSync(sentinelPath, JSON.stringify(sentinel));
	return { sentinelDir, sentinelPath };
}

/** A boot whose decision is "a run in flight: resume it" (the post-listen plan). */
const RESUME: BootRunDecision = {
	bootMigrations: false,
	onlineMigrations: false,
	resumeRun: true,
	confirmSentinel: false,
	confirmNeedsRestore: false,
};

/** confirmBootWhenReachable — the production composition — with its resume on scratch roots. */
async function driveBoot(
	runsRoot: string,
	sentinelPath: string,
	onWait: () => void,
	seams: Partial<ProductionSeams> = {},
): Promise<{ outcome: string; settles: number; lanes: number }> {
	let settles = 0;
	let lanes = 0;
	const outcome = await confirmBootWhenReachable(
		{
			decision: RESUME,
			bootRun: null,
			verdict: () => null,
			afterConfirmed: null,
			stopping: () => settles >= 5,
		},
		{
			probe: async () => true,
			wait: async () => onWait(),
			resume: (afterConfirmed, stopping) => {
				settles++;
				return resumeBootRun(afterConfirmed, stopping, {
					...seams,
					runsRoot,
					sentinelPath,
					startOnlineLane: () => {
						lanes++;
					},
				});
			},
		},
	);
	return { outcome, settles, lanes };
}

async function journalState(runsRoot: string): Promise<unknown> {
	const [read] = await readRunJournals(runsRoot);
	return read?.ok === true ? read.journal.state : null;
}

function sentinelStatus(sentinelPath: string): string {
	return (JSON.parse(readFileSync(sentinelPath, 'utf8')) as { status: string }).status;
}

describe('RCZ-127 — the resumed run’s confirm is retried until it lands', () => {
	test('a failing then succeeding sentinel write: CONFIRMED, maintenance restored, the online lane started — one process', async () => {
		const runsRoot = scratch();
		await writeRunJournal(runsRoot, verifiedRun());
		const { sentinelDir, sentinelPath } = pendingSentinel(DEDALO_ENGINE_VERSION);
		lock(sentinelDir); // the sentinel write fails for real (EACCES on the temp sibling)
		setServerState({ maintenance_mode: true }); // set at PREFLIGHT_OK by the run

		const seen = await driveBoot(runsRoot, sentinelPath, () => {
			chmodSync(sentinelDir, 0o700); // the disk recovered
		});

		expect(seen).toEqual({ outcome: 'settled', settles: 2, lanes: 1 });
		expect(await journalState(runsRoot)).toBe('CONFIRMED');
		expect(sentinelStatus(sentinelPath)).toBe('confirmed');
		expect(getServerState().maintenance_mode).toBe(false);
	}, 60_000);

	test('the runs root is read-only too (the note cannot be journaled): still retried, CONFIRMED', async () => {
		const runsRoot = scratch();
		await writeRunJournal(runsRoot, verifiedRun());
		const { sentinelDir, sentinelPath } = pendingSentinel(DEDALO_ENGINE_VERSION);
		lock(sentinelDir);
		lock(runsRoot);
		setServerState({ maintenance_mode: true });

		const seen = await driveBoot(runsRoot, sentinelPath, () => {
			chmodSync(sentinelDir, 0o700);
			chmodSync(runsRoot, 0o700);
		});

		expect(seen).toEqual({ outcome: 'settled', settles: 2, lanes: 1 });
		expect(await journalState(runsRoot)).toBe('CONFIRMED');
		expect(sentinelStatus(sentinelPath)).toBe('confirmed');
	}, 60_000);

	test('RDA-254: the sentinel lands and the CONFIRMED journal does not: retried, CONFIRMED', async () => {
		const runsRoot = scratch();
		await writeRunJournal(runsRoot, verifiedRun());
		const { sentinelPath } = pendingSentinel(DEDALO_ENGINE_VERSION);
		lock(runsRoot);
		setServerState({ maintenance_mode: true });
		const between: unknown[] = [];

		const seen = await driveBoot(runsRoot, sentinelPath, () => {
			between.push(sentinelStatus(sentinelPath));
			chmodSync(runsRoot, 0o700);
		});

		expect(between, 'FLOOR: the sentinel had flipped before the journal write failed').toEqual([
			'confirmed',
		]);
		expect(seen).toMatchObject({ outcome: 'settled', settles: 2 });
		expect(await journalState(runsRoot)).toBe('CONFIRMED');
		expect(getServerState().maintenance_mode).toBe(false);
	}, 60_000);

	test('a sentinel of ANOTHER tree: one settle, the run left VERIFIED — no retry loop', async () => {
		const runsRoot = scratch();
		await writeRunJournal(runsRoot, verifiedRun());
		const { sentinelPath } = pendingSentinel('9.9.9');
		setServerState({ maintenance_mode: true });
		let waits = 0;

		const seen = await driveBoot(runsRoot, sentinelPath, () => {
			waits++;
		});

		expect(seen).toEqual({ outcome: 'settled', settles: 1, lanes: 0 });
		expect(waits).toBe(0);
		expect(await journalState(runsRoot)).toBe('VERIFIED');
		expect(sentinelStatus(sentinelPath)).toBe('pending');
	}, 60_000);
});

describe('RDF-30 — a resumed run whose post-verify an outage cut short is resumed again', () => {
	for (const { name, lockGoes } of [
		{ name: 'the database only dropped the reads (unverified)', lockGoes: false },
		{ name: 'the lock went with the database (lock_lost)', lockGoes: true },
	]) {
		test(`${name}: two settles, CONFIRMED, maintenance restored — one process`, async () => {
			const runsRoot = scratch();
			await writeRunJournal(runsRoot, finishedRun());
			const { sentinelPath } = pendingSentinel(DEDALO_ENGINE_VERSION);
			setServerState({ maintenance_mode: true });
			let up = true;
			let verifies = 0;
			const between: unknown[] = [];

			const seen = await driveBoot(
				runsRoot,
				sentinelPath,
				() => {
					between.push(sentinelStatus(sentinelPath));
					up = true; // the database is back
				},
				{
					lock: async () => ({ release: async () => {}, held: async () => up }),
					verify: async (journal) => {
						verifies++;
						if (verifies > 1) return { verified: true, verdicts: [] };
						up = !lockGoes;
						return verifyRun(journal, {} as VerifyReads, [
							{
								id: 'data_version',
								check: async () => {
									throw new Error('connection closed');
								},
							},
						]);
					},
				},
			);

			expect(between, 'FLOOR: the first attempt confirmed nothing').toEqual(['pending']);
			expect(seen).toEqual({ outcome: 'settled', settles: 2, lanes: 1 });
			expect(verifies).toBe(2);
			expect(await journalState(runsRoot)).toBe('CONFIRMED');
			expect(sentinelStatus(sentinelPath)).toBe('confirmed');
			expect(getServerState().maintenance_mode).toBe(false);
		}, 60_000);
	}
});

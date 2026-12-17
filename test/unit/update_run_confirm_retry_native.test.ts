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
	resumeBootRun,
	settleBootConfirmationWhenReachable,
} from '../../src/core/update/run/boot.ts';
import {
	createRunJournal,
	finishPhase,
	readRunJournals,
	startPhase,
	transition,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';

const roots: string[] = [];
const maintenanceBefore = getServerState().maintenance_mode === true;
afterAll(() => {
	setServerState({ maintenance_mode: maintenanceBefore });
	for (const root of roots) {
		chmodSync(root, 0o700);
		rmSync(root, { recursive: true, force: true });
	}
});

function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), 'dedalo_confirm_retry_'));
	roots.push(root);
	return root;
}

/** A code run onto THIS tree, every phase done, VERIFIED, entered with maintenance OFF. */
function verifiedRun() {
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
	journal = finishPhase(startPhase(journal), 'ok', {});
	return transition(journal, 'VERIFIED');
}

describe('RCZ-127 — the resumed run’s confirm is retried until it lands', () => {
	test('a failing then succeeding sentinel write: CONFIRMED, maintenance restored, the online lane started — one process', async () => {
		const runsRoot = scratch();
		await writeRunJournal(runsRoot, verifiedRun());
		const sentinelDir = join(scratch(), 'backup_root');
		mkdirSync(sentinelDir);
		const sentinelPath = join(sentinelDir, 'last_code_update.json');
		const sentinel: CodeUpdateSentinel = {
			version: DEDALO_ENGINE_VERSION,
			previousVersion: '7.0.0',
			updateMode: 'tree_swap',
			stamp: '20261217T000000Z',
			backupDir: '/nonexistent/backup',
			...(INSTALLED_DIGEST === null ? {} : { installDigest: INSTALLED_DIGEST }),
			status: 'pending',
			rollback_attempted: false,
		};
		writeFileSync(sentinelPath, JSON.stringify(sentinel));
		chmodSync(sentinelDir, 0o500); // the sentinel write fails for real (EACCES on the temp sibling)
		setServerState({ maintenance_mode: true }); // set at PREFLIGHT_OK by the run

		let settles = 0;
		let lanes = 0;
		const outcome = await settleBootConfirmationWhenReachable({
			probe: async () => true,
			settle: async () => {
				settles++;
				return resumeBootRun(null, () => false, {
					runsRoot,
					sentinelPath,
					startOnlineLane: () => {
						lanes++;
					},
				});
			},
			stopping: () => settles >= 5,
			wait: async () => {
				chmodSync(sentinelDir, 0o700); // the disk recovered
			},
		});

		expect(outcome).toBe('settled');
		expect(settles).toBe(2);
		const [read] = await readRunJournals(runsRoot);
		expect(read?.ok === true && read.journal.state).toBe('CONFIRMED');
		expect((JSON.parse(readFileSync(sentinelPath, 'utf8')) as { status: string }).status).toBe(
			'confirmed',
		);
		expect(getServerState().maintenance_mode).toBe(false);
		expect(lanes).toBe(1);
	}, 60_000);
});

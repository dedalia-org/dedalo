/**
 * THE BOOT × RUN-JOURNAL STATE MACHINE (W9: RCX-152) — every RunState of the
 * newest journal × which tree boots (the run's target, or another) × whether a
 * human closed the run, driven through the SAME composition server.ts runs:
 * readBootRun → bootRunDecision → settleBootConfirmation (real
 * confirmBootedCodeUpdate over a scratch sentinel) → runFactsOf → /health.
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
 */

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BootSchemaVerdict } from '../../install/db/migrate.ts';
import { buildHealthPayload } from '../../src/core/api/health_payload.ts';
import {
	type CodeUpdateSentinel,
	confirmBootedCodeUpdate,
} from '../../src/core/update/boot_confirm.ts';
import { DEDALO_ENGINE_VERSION } from '../../src/core/update/build_stamp.ts';
import { INSTALLED_DIGEST } from '../../src/core/update/install_stamp.ts';
import {
	type BootedTree,
	bootRunDecision,
	readBootRun,
	settleBootConfirmation,
} from '../../src/core/update/run/boot.ts';
import {
	closeRollback,
	createRunJournal,
	type RunJournal,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';
import { runFactsOf } from '../../src/core/update/run/production.ts';
import { isTerminal, type RunState } from '../../src/core/update/run/states.ts';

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
	healthRed: boolean;
}

/** One boot of `booted` over `journals` (oldest first), exactly as server.ts composes it. */
async function boot(journals: RunJournal[], booted: BootedTree): Promise<BootOutcome> {
	const root = scratch();
	for (const journal of journals) await writeRunJournal(root, journal);
	const sentinelPath = plantSentinel();
	const quiet = [spyOn(console, 'error'), spyOn(console, 'log'), spyOn(console, 'warn')];
	for (const spy of quiet) spy.mockImplementation(() => {});
	try {
		const run = await readBootRun(root, booted);
		const decision = bootRunDecision(false, run);
		let hookCalls = 0;
		// A run in flight would be RESUMED (resumeBootRun drives the real executor):
		// the decision is the property there, not a production resume over scratch.
		if (!decision.resumeRun) {
			await settleBootConfirmation(
				decision,
				run,
				OK_VERDICT,
				() => {
					hookCalls++;
				},
				() => false,
				(hook, verdict, needsRestore) =>
					confirmBootedCodeUpdate(
						sentinelPath,
						booted.release,
						booted.digest,
						hook,
						verdict,
						needsRestore,
					),
			);
		}
		const facts = run === null ? null : runFactsOf(run.journal);
		const health = buildHealthPayload({
			dbOk: true,
			entity: 'test',
			installDigest: booted.digest,
			requestId: 'r',
			updateRun:
				facts === null
					? null
					: {
							...facts,
							on_target: booted.release === TARGET.release && booted.digest === TARGET.digest,
						},
		});
		return {
			claimed: run !== null,
			rollbackOrdered: run?.rollbackOrdered === true,
			decision,
			sentinel: (JSON.parse(readFileSync(sentinelPath, 'utf8')) as CodeUpdateSentinel).status,
			hookCalls,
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
					expect({ label, claimed: outcome.claimed, resume: outcome.decision.resumeRun }).toEqual({
						label,
						claimed: true,
						resume: true,
					});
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

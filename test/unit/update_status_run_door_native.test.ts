/**
 * RCX-302 — the panel's `update_run` readiness line and the run door answer the
 * SAME question (journal.ts runDoorBlock): over every RunState of a planted
 * journal (plus a torn journal, an unlistable root, a closed restore) the line is
 * `blocked` EXACTLY when startPlannedRun refuses with restore_pending /
 * run_in_flight, and `consumerStatus().ready` is false whenever it is.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { SUPERUSER_ID } from '../../src/core/security/permissions.ts';
import { type RunEffects, startPlannedRun } from '../../src/core/update/run/executor.ts';
import {
	closeRestore,
	closeRollback,
	createRunJournal,
	type RunJournal,
	thisTree,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';
import type { RunState } from '../../src/core/update/run/states.ts';
import { consumerStatus, updateRunCheck } from '../../src/core/update/status.ts';

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) {
		chmodSync(root, 0o700);
		rmSync(root, { recursive: true, force: true });
	}
});
function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), 'dedalo_status_run_'));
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

function journalAt(state: RunState): RunJournal {
	return {
		...createRunJournal({
			from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
			to: { release: '7.0.2', data: '7.0.0', model: '7.0.0' },
			plan: [{ release: '7.0.2', step: { kind: 'code' } }],
		}),
		state,
	};
}

/** The door's answer: the refusal rule it throws BEFORE the plan, or null when it reaches the plan. */
async function doorRule(root: string): Promise<string | null> {
	// the door runs on THIS tree, as the panel's line does (journal.ts thisTree)
	const tree = thisTree();
	const effects = {
		root,
		bootedRelease: () => tree.release,
		bootedDigest: () => tree.digest,
		imageRequestOutstanding: () => false,
	} as unknown as RunEffects;
	try {
		await startPlannedRun({ ok: false, refusal: 'probe_plan', detail: 'probe' } as never, effects);
	} catch (error) {
		if (!isDedaloError(error)) throw error;
		const rule = (error.coordinates as { rule?: string } | undefined)?.rule ?? null;
		return rule === 'probe_plan' ? null : rule;
	}
	throw new Error('the door accepted a refused plan');
}

async function agree(root: string, label: string): Promise<void> {
	const line = await updateRunCheck(root);
	const rule = await doorRule(root);
	expect({ label, blocked: line.state === 'blocked' }).toEqual({ label, blocked: rule !== null });
	if (rule !== null) {
		const reason = line.detail?.split('/')[0];
		expect({ label, rule }).toEqual({
			label,
			rule:
				reason === 'restore_pending' || reason === 'rollback_ordered' ? reason : 'run_in_flight',
		});
	}
}

describe('RCX-302: update_run readiness = the run door', () => {
	test('every RunState: blocked exactly when the door refuses', async () => {
		for (const state of ALL_STATES) {
			const root = scratch();
			await writeRunJournal(root, journalAt(state));
			await agree(root, state);
		}
	});

	test('no journal, a torn journal, a closed restore', async () => {
		await agree(scratch(), 'empty');
		const torn = scratch();
		writeFileSync(join(torn, '20261130T000000000Z_deadbeef.json'), '{"format":1,');
		await agree(torn, 'torn');
		expect((await updateRunCheck(torn)).detail).toStartWith('journal_unreadable//');
		const closed = scratch();
		await writeRunJournal(closed, closeRestore(journalAt('NEEDS_DB_RESTORE'), 'restored'));
		await agree(closed, 'closed restore');
	});

	test('RCY-078: a code rollback ordered against THIS tree blocks both; against another tree, neither', async () => {
		const tree = thisTree();
		const swapped = (to: { release: string; digest: string | null }): RunJournal => {
			const journal = createRunJournal({
				from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
				to: {
					release: to.release,
					data: '7.0.0',
					model: '7.0.0',
					...(to.digest === null ? {} : { digest: to.digest }),
				},
				plan: [{ release: to.release, step: { kind: 'code' } }],
			});
			const now = journal.created;
			return {
				...journal,
				state: 'ROLLED_BACK_CODE',
				phases: [
					{
						release: to.release,
						step: { kind: 'code' },
						started: now,
						finished: now,
						outcome: 'ok',
						evidence: {},
					},
				],
			};
		};
		const here = scratch();
		const ordered = swapped(tree);
		await writeRunJournal(here, ordered);
		// a later run that never swapped code does not withdraw it (one policy with the boot)
		await writeRunJournal(here, {
			...journalAt('REFUSED'),
			run_id: '29991231T000000000Z_ffffffff',
		});
		await agree(here, 'ordered here');
		expect(await updateRunCheck(here)).toEqual({
			id: 'update_run',
			state: 'blocked',
			detail: `rollback_ordered/${ordered.run_id}/ROLLED_BACK_CODE`,
		});
		expect(await doorRule(here)).toBe('rollback_ordered');
		const elsewhere = scratch();
		await writeRunJournal(elsewhere, swapped({ release: '6.9.9', digest: null }));
		await agree(elsewhere, 'ordered elsewhere');
		expect((await updateRunCheck(elsewhere)).state).toBe('ok');
		// the human's close withdraws it
		const closed = scratch();
		await writeRunJournal(closed, closeRollback(ordered, 'kept on purpose'));
		expect((await updateRunCheck(closed)).state).toBe('ok');
	});

	test('the facts: reason/run_id/state', async () => {
		const root = scratch();
		const journal = journalAt('SCHEMA_APPLIED');
		await writeRunJournal(root, journal);
		expect(await updateRunCheck(root)).toEqual({
			id: 'update_run',
			state: 'blocked',
			detail: `run_in_flight/${journal.run_id}/SCHEMA_APPLIED`,
		});
	});

	test('an unlistable runs root is blocked, never unknown — and the door refuses there too (a regular file: ENOTDIR, root included)', async () => {
		// A regular file where the runs directory should be: readdir fails with
		// ENOTDIR for EVERY uid (mode 000 does not stop root), so the leg runs
		// on any host — never a silent early return.
		const root = join(scratch(), 'runs');
		writeFileSync(root, 'not a directory');
		const line = await updateRunCheck(root);
		expect(line.state).toBe('blocked');
		// …and the door agrees, through the file's own pinned helpers (review3 #11):
		// a typed refusal (a raw ENOTDIR escaping is a crash, rethrown) with the
		// unreadable-journal rule, and the line and the door agree on it.
		expect(await doorRule(root)).toBe('run_in_flight');
		await agree(root, 'ENOTDIR root');
	});

	test('consumerStatus carries the line and is not ready while it is blocked', async () => {
		const root = scratch();
		await writeRunJournal(root, journalAt('NEEDS_DB_RESTORE'));
		const status = await consumerStatus({ id: SUPERUSER_ID } as never, {
			runsRoot: root,
			waitMs: 1,
			space: { measure: async () => 1024, available: () => 10 ** 12, exists: () => false },
		});
		const line = status.checks.find((check) => check.id === 'update_run');
		expect(line?.state).toBe('blocked');
		expect(status.ready).toBe(false);
	});
});

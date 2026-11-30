/**
 * NATIVE GATE — the install run record (plan.json / state.json) is a
 * power-cut-durable checkpoint, and `--abort` decides "database touched" from
 * the DATABASE, not only from that record (RCX-238).
 *
 *   A. writePlanFile / writeStateFile: the checkpoint a step reports through
 *      survives a power cut the instant the write returns — its bytes AND its
 *      name (the rename is covered by a directory fsync). Through the power-cut
 *      model (test/helpers/power_loss_model.ts): a rename no spied directory
 *      fsync covered is never durable.
 *   B. a STALE checkpoint (the record says the seed never started) over a
 *      database stamped with THIS install's id: `--abort` treats the database as
 *      touched — it refuses without `--confirm-database` and touches nothing;
 *      confirmed, it runs the seed's undo (the reset). Before the fix the stale
 *      record made the abort skip the confirmation AND the reset, and report
 *      "aborted" over a seeded database stamped with a dead install id.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeInstall } from '../../src/core/install/executor.ts';
import { type InstallState, PLAN_FILE, STATE_FILE } from '../../src/core/install/run_files.ts';
import { writePlanFile, writeStateFile } from '../../src/core/install/run_files_core.ts';
import { setServerState } from '../../src/core/resolve/server_state.ts';
import {
	FAKE_BASE_ANSWERS,
	fakeHost,
	fakePlan,
	fakeTable,
	recordingIo,
	withPrivateDir,
} from '../helpers/install_fake_executor.ts';
import { startPowerLossModel } from '../helpers/power_loss_model.ts';

const scratch = mkdtempSync(join(tmpdir(), 'dd-run-checkpoint-'));
afterAll(() => {
	setServerState({ install_status: undefined, information: undefined, info_key: undefined });
	rmSync(scratch, { recursive: true, force: true });
});

describe('install run checkpoints (RCX-238)', () => {
	test('A. plan + state checkpoints survive a power cut the instant they are written', () => {
		const root = mkdtempSync(join(scratch, 'a-'));
		const runDir = join(root, 'install');
		mkdirSync(runDir, { mode: 0o700 });
		const { planFile } = fakePlan();
		const model = startPowerLossModel(root);
		try {
			writePlanFile(planFile, runDir);
			writeStateFile({ install_id: 'x', created: {} } as unknown as InstallState, runDir);
			expect(model.seen.renames, 'the model saw no rename — the gate is vacuous').toBe(2);
			for (const name of [PLAN_FILE, STATE_FILE]) {
				expect(model.survives(join(runDir, name)), model.explain(join(runDir, name))).toBe(true);
			}
		} finally {
			model.restore();
		}
	});

	test('B. a stale checkpoint over a database stamped by this install: confirmation required, then the seed is undone', async () => {
		const privateDir = mkdtempSync(join(scratch, 'b-'));
		await withPrivateDir(privateDir, async () => {
			const { plan, planFile } = fakePlan();
			const first = plan.steps[0];
			if (first === undefined) throw new Error('empty fake plan');
			const failed = await executeInstall(
				{ mode: 'fresh', planFile, plan, secrets: { root_password: 'Mosaic-Kestrel-Harbor-47' } },
				recordingIo().io,
				{
					table: fakeTable([], {
						[first]: {
							run: async () => {
								throw new Error('stop');
							},
						},
					}),
					host: fakeHost().host,
				},
			);
			expect(failed.result).toBe('failed');
			const statePath = join(privateDir, 'install', STATE_FILE);
			const state = JSON.parse(readFileSync(statePath, 'utf8')) as InstallState;
			// The stale record: the seed never started, as far as it knows.
			expect(state.created.seed_started).toBe(false);
			expect(state.created.seed_restored).toBe(false);
			// The database says otherwise: it carries this install's stamp.
			const { host, state: hostState } = fakeHost();
			hostState.database = {
				...hostState.database,
				emptyForInstall: false,
				userObjectCount: 40,
				installStamp: state.install_id,
			};
			const before = readFileSync(statePath, 'utf8');
			const calls: string[] = [];
			const unconfirmed = await executeInstall({ mode: 'abort', secrets: {} }, recordingIo().io, {
				table: fakeTable(calls),
				host,
			});
			expect(unconfirmed.exitCode).toBe(1);
			expect(unconfirmed.message).toContain('confirm with --confirm-database');
			expect(calls).toEqual([]);
			expect(readFileSync(statePath, 'utf8')).toBe(before);

			const confirmed = await executeInstall(
				{ mode: 'abort', secrets: {}, confirmDatabase: String(FAKE_BASE_ANSWERS.db_database) },
				recordingIo().io,
				{ table: fakeTable(calls), host },
			);
			expect(confirmed.result, confirmed.message ?? '').toBe('aborted');
			expect(calls).toContain('undo:install_db_from_default_file');
			// Floor for the unconfirmed leg's `calls` toEqual([]): the same recorder,
			// on the confirmed run, DID record — the empty list was a measurement.
			expect(calls.length).toBeGreaterThan(0);
		});
	});

	test('B control: a stale checkpoint over a database NOT stamped by this install aborts without the reset', async () => {
		const privateDir = mkdtempSync(join(scratch, 'c-'));
		await withPrivateDir(privateDir, async () => {
			const { plan, planFile } = fakePlan();
			const first = plan.steps[0];
			if (first === undefined) throw new Error('empty fake plan');
			await executeInstall(
				{ mode: 'fresh', planFile, plan, secrets: { root_password: 'Mosaic-Kestrel-Harbor-47' } },
				recordingIo().io,
				{
					table: fakeTable([], {
						[first]: {
							run: async () => {
								throw new Error('stop');
							},
						},
					}),
					host: fakeHost().host,
				},
			);
			const calls: string[] = [];
			const aborted = await executeInstall({ mode: 'abort', secrets: {} }, recordingIo().io, {
				table: fakeTable(calls),
				host: fakeHost().host,
			});
			expect(aborted.result, aborted.message ?? '').toBe('aborted');
			expect(calls).not.toContain('undo:install_db_from_default_file');
		});
	});
});

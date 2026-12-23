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
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeInstall } from '../../src/core/install/executor.ts';
import { type InstallState, PLAN_FILE, STATE_FILE } from '../../src/core/install/run_files.ts';
import { writePlanFile, writeStateFile } from '../../src/core/install/run_files_core.ts';
import { setServerState } from '../../src/core/resolve/server_state.ts';
import { engineServerFiles, scriptTreeFiles } from '../helpers/door_census.ts';
import {
	FAKE_BASE_ANSWERS,
	fakeHost,
	fakePlan,
	fakeTable,
	recordingIo,
	withPrivateDir,
} from '../helpers/install_fake_executor.ts';
import { startPowerLossModel } from '../helpers/power_loss_model.ts';
import { stripComments } from '../helpers/strip_comments.ts';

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

/**
 * C. A FULL DISK NEVER PUTS A TRUNCATED FILE IN PLACE (RDA-380). writeSync may write fewer
 * bytes than asked and says so only in its return value; four writers dropped it, then
 * renamed the prefix over the whole file. The shell's file-size limit gives the same short
 * write as a disk with room for the first pages only (measured: 4096 of 5000 bytes).
 */
describe('a short write is never a finished file (RDA-380)', () => {
	const REPO = join(import.meta.dir, '..', '..');

	/** Run `body` (a module) in a child whose files may not grow past 4 blocks. */
	const underSizeLimit = (dir: string, body: string) => {
		const program = join(dir, 'writer.ts');
		writeFileSync(program, body);
		const run = Bun.spawnSync(
			['bash', '-c', 'trap "" XFSZ; ulimit -f 4; exec "$0" "$1"', process.execPath, program],
			{ cwd: dir, env: { PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: dir } },
		);
		return `${run.stdout}${run.stderr}`;
	};
	const attempt = (call: string) =>
		`try { ${call}; console.log('WROTE'); } catch (error) { console.log('THREW', error.code); }\n`;

	test('the run record and a root file keep the whole previous file, and the write fails', () => {
		const dir = mkdtempSync(join(scratch, 'short-'));
		const record = join(dir, 'state.json');
		const host = join(dir, 'host');
		mkdirSync(join(host, 'etc'), { recursive: true });
		const hosted = join(host, 'etc', 'unit.service');
		for (const file of [record, hosted]) writeFileSync(file, 'the previous file');
		const said = underSizeLimit(
			dir,
			`import { writeFileAtomic } from '${REPO}/src/core/install/run_files_core.ts';
			import { hostFs } from '${REPO}/src/core/install/host/fs.ts';
			const text = 'x'.repeat(64 * 1024);
			${attempt(`writeFileAtomic(${JSON.stringify(record)}, text)`)}
			${attempt(
				`hostFs(${JSON.stringify(host)}, ${JSON.stringify(join(dir, 'owners.json'))}).write('/etc/unit.service', text, 0o644, 'root', 'root')`,
			)}
			${attempt(`writeFileAtomic(${JSON.stringify(record)}, 'small')`)}`,
		);
		// the small write is the control: the limit cuts only what does not fit
		expect(said.match(/^(WROTE|THREW)/gm), said).toEqual(['THREW', 'THREW', 'WROTE']);
		expect(readFileSync(hosted, 'utf8')).toBe('the previous file');
		expect(readFileSync(record, 'utf8')).toBe('small');
		expect([...readdirSync(dir), ...readdirSync(join(host, 'etc'))].join()).not.toContain('.tmp.');
	}, 60_000);

	test('no engine or script file names writeSync, but the ones listed here with their reason', () => {
		const EXEMPT: Record<string, string> = {
			'src/core/files/durable.ts': 'writeAllSync itself',
			'src/core/update/engine.ts':
				'one advisory line of the update log; its reader takes a cut line',
			'src/core/update/code_build.ts': 'the pid line of a lock file, a few bytes',
			'scripts/ci/instance_lanes.ts': 'stdout, looped over partial writes',
			'scripts/install_main.ts': 'the terminal, not a file',
		};
		const naming = [...engineServerFiles(), ...scriptTreeFiles()]
			.filter(({ source }) => /\bwriteSync\b/.test(stripComments(source)))
			.map(({ file }) => file);
		expect(naming.sort()).toEqual(Object.keys(EXEMPT).sort());
	});
});

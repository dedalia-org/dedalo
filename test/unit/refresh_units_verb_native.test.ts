/**
 * THE `--refresh-units` VERB (RCD-04, owner ruling 2026-11-28 option 1) —
 * host/production/refresh_units_verb.ts over a scratch production host.
 *
 * The verb is the installer's ONE maintenance command. Root runs only the release
 * install.sh verified and staged at /var/lib/dedalo-install/release/<sha256>/tree/,
 * never a file of the instance's tree (its service user's). Held here:
 *   - EVERY REFUSAL comes before any write and any systemctl: a tree that is no
 *     stage (the source checkout), a stage reached through a symlink, a stage dir
 *     writable by others, owned by another uid, a sha dir that is not 64 hex, an
 *     archive of another release than the instance's, a name that is no instance;
 *   - THE RUN: from a valid stage it re-stages every root-run script into
 *     /opt/dedalo/instances/<i>/bin/ from the STAGE (a tampered copy restored),
 *     upgrades a template of an earlier shipped release judged by the STAGE's
 *     ledger, rewrites the drop-ins, one daemon-reload;
 *   - THE FLAG: `--refresh-units` takes exactly `--route production --instance <i>`;
 *   - THE WIRING: scripts/install.ts with the flag, from this checkout, refuses
 *     (a checkout is no stage) with exit 1, nothing written.
 */

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hostFs } from '../../src/core/install/host/fs.ts';
import {
	instanceRunLock,
	realDeps,
	refreshUnitsLines,
} from '../../src/core/install/host/production/refresh_units_cli.ts';
import {
	type RefreshUnitsVerbDeps,
	refreshUnitsVerb,
	VERIFIED_STAGE_ROOT,
} from '../../src/core/install/host/production/refresh_units_verb.ts';
import { ROOT_RUN_SCRIPTS } from '../../src/core/install/host/systemd/render.ts';
import { answersFromCliArgs } from '../../src/core/install/install_plan.ts';
import { BUILD_INFO_PATH } from '../../src/core/update/release_identity.ts';
import {
	freshRequest,
	INSTANCE,
	productionPlan,
	REPO_ROOT,
	runHost,
	SCRATCH_DIR,
	type ScratchHost,
	scratchFilePaths,
} from '../helpers/install_host_scratch.ts';
import {
	plantEarlierShipped,
	readRecordOver,
	SCENE_VARIANT,
	sceneHost,
} from '../helpers/refresh_units_scene.ts';

// realpath: macOS's tmpdir is under a symlink (/var → /private/var), which the verb refuses
const base = realpathSync(mkdtempSync(join(tmpdir(), 'dedalo_refresh_units_verb_')));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const SHA = 'a'.repeat(64);
const STAMP = (sha: string) => `${sha} 2026-11-28T00:00:00+00:00 v7.0.0-beta.9\n`;
const UID = process.getuid?.() ?? 0;
const SERVER_TEMPLATE = '/etc/systemd/system/dedalo-ts@.service';

/** A completed install; the stage a copy of its source; both trees stamped with `sha`. */
interface Scene {
	host: ScratchHost;
	stage: string;
	calls: string[][];
	/** What the run lock said (a reclaim): `note:` / `warn:` lines. */
	said: string[];
	notes: { note: (line: string) => void; warn: (line: string) => void };
}

async function installedScene(): Promise<Scene> {
	const host = sceneHost(base);
	const done = await runHost(host, freshRequest(productionPlan(SCENE_VARIANT).planFile));
	expect(done.outcome.result).toBe('complete');
	const stage = join(host.root, VERIFIED_STAGE_ROOT, SHA, 'tree', 'dedalo');
	mkdirSync(dirname(stage), { recursive: true });
	cpSync(host.source, stage, { recursive: true });
	stamp(stage, STAMP('c'.repeat(40)));
	stamp(join(host.root, `/home/ded_${INSTANCE}/dedalo`), STAMP('c'.repeat(40)));
	const said: string[] = [];
	const notes = {
		note: (line: string) => void said.push(`note: ${line}`),
		warn: (line: string) => void said.push(`warn: ${line}`),
	};
	return { host, stage, calls: [], said, notes };
}

function stamp(tree: string, content: string): void {
	mkdirSync(dirname(join(tree, BUILD_INFO_PATH)), { recursive: true });
	writeFileSync(join(tree, BUILD_INFO_PATH), content);
}

function depsOf(scene: Scene, over: Partial<RefreshUnitsVerbDeps> = {}): RefreshUnitsVerbDeps {
	return {
		fs: hostFs(scene.host.root, join(scene.host.root, SCRATCH_DIR, 'owners.json')),
		readRecord: readRecordOver(scene.host),
		systemctl: (argv) => void scene.calls.push([...argv]),
		source: scene.stage,
		stageRoot: join(scene.host.root, VERIFIED_STAGE_ROOT),
		stageUid: UID,
		lockRun: instanceRunLock(scene.host.root, scene.notes),
		runRoot: (argv) => {
			scene.calls.push(['<root>', ...argv]);
			return { exitCode: 0, output: '' };
		},
		...over,
	};
}

/** The instance's run lock file under the scratch root (the installer's record dir). */
function lockFileOf(host: ScratchHost): string {
	return join(host.root, `/var/lib/dedalo-install/${INSTANCE}/install.lock`);
}

/** Every file of the scratch root with its bytes (outside the stage and the marker): what a refusal must leave. */
function snapshot(host: ScratchHost): Map<string, string> {
	return new Map(
		scratchFilePaths(host.root)
			.filter((path) => !path.includes(`/${SCRATCH_DIR}/`) && !path.includes(VERIFIED_STAGE_ROOT))
			.map((path) => [path, readFileSync(path, 'utf8')]),
	);
}

describe('RCD-04: the --refresh-units verb runs only from a verified, root-owned stage', () => {
	test('every refusal comes before any write and any systemctl', async () => {
		const scene = await installedScene();
		const before = snapshot(scene.host);
		const refusal = (over: Partial<RefreshUnitsVerbDeps>, instance = INSTANCE) => {
			try {
				refreshUnitsVerb(instance, depsOf(scene, over));
			} catch (error) {
				return (error as Error).message;
			}
			return 'not refused';
		};
		// the source checkout (what `sudo bun run <tree>/…` used to run): no stage
		expect(refusal({ source: scene.host.source })).toContain('is not a verified stage');
		expect(refusal({ source: REPO_ROOT })).toContain('is not a verified stage');
		// a sha dir that is not 64 hex
		const short = join(scene.host.root, VERIFIED_STAGE_ROOT, 'abc', 'tree');
		mkdirSync(short, { recursive: true });
		expect(refusal({ source: short })).toContain('is not a verified stage');
		// a folder below the staged tree (its deploy/), not the tree itself
		expect(refusal({ source: join(scene.stage, 'deploy') })).toContain('is not a verified stage');
		// the lock is taken AFTER the stage is judged: a stage refusal never asks for it
		const asked: string[] = [];
		const spy = (instance: string) => {
			asked.push(instance);
			return () => undefined;
		};
		for (const source of [scene.host.source, REPO_ROOT, short, join(scene.stage, 'deploy')]) {
			expect(refusal({ source, lockRun: spy })).toContain('is not a verified stage');
		}
		expect(asked).toEqual([]);
		expect(existsSync(lockFileOf(scene.host))).toBe(false);
		// a stage reached through a symbolic link
		const link = join(base, `link_${Date.now()}`);
		symlinkSync(scene.stage, link);
		expect(refusal({ source: link })).toContain('symbolic link');
		// another owner (root on a real host)
		expect(refusal({ stageUid: UID + 1 })).toMatch(/is owned by uid \d+, not \d+/);
		// a stage dir writable by others
		const shaDir = join(scene.host.root, VERIFIED_STAGE_ROOT, SHA);
		chmodSync(shaDir, 0o775);
		expect(refusal({})).toContain('is writable by others (mode 775)');
		chmodSync(shaDir, 0o700);
		// an archive of another release than the instance runs: both named
		stamp(scene.stage, STAMP('d'.repeat(40)));
		const other = refusal({});
		expect(other).toContain('is not the release the instance runs');
		expect(other).toContain(`v7.0.0-beta.9 at ${'d'.repeat(12)}`);
		expect(other).toContain(`v7.0.0-beta.9 at ${'c'.repeat(12)}`);
		// refused WHILE holding the lock: released all the same (the finally)
		expect(existsSync(lockFileOf(scene.host))).toBe(false);
		stamp(scene.stage, STAMP('c'.repeat(40)));
		// a release that cannot be compared is refused too (`unknown`, never let through):
		// a checkout's placeholder stamp, a stage or an instance tree with no stamp at all
		const instanceTree = join(scene.host.root, `/home/ded_${INSTANCE}/dedalo`);
		for (const [tree, content] of [
			[scene.stage, '$Format:%H %cI %(describe:tags)$\n'],
			[scene.stage, null],
			[instanceTree, null],
		] as const) {
			if (content === null) rmSync(join(tree, BUILD_INFO_PATH));
			else stamp(tree, content);
			const unknown = refusal({});
			expect(unknown, `${tree}: ${content}`).toContain('is not the release the instance runs');
			expect(unknown).toContain('no build stamp');
			expect(existsSync(lockFileOf(scene.host))).toBe(false);
			stamp(tree, STAMP('c'.repeat(40)));
		}
		// another run of this instance holds its run lock (a live process: this test's parent)
		const held = `${JSON.stringify({ pid: process.ppid, host: hostname(), started_at: 'x', mode: 'resume' })}\n`;
		writeFileSync(lockFileOf(scene.host), held);
		expect(refusal({})).toContain('another install is running');
		// …and that run's lock is left as it was (never released by the refused verb)
		expect(readFileSync(lockFileOf(scene.host), 'utf8')).toBe(held);
		rmSync(lockFileOf(scene.host));
		expect(scene.said).toEqual([]);
		// a name that is no instance; an instance with no record
		expect(refusal({}, 'Bad Name')).toContain('is not an instance name');
		expect(refusal({}, 'zznorecord')).toContain('no production install record');
		// nothing changed, nothing reloaded
		expect(snapshot(scene.host)).toEqual(before);
		expect(scene.calls).toEqual([]);
	});

	test('the run: bin/ re-staged from the STAGE, a shipped template upgraded by the STAGE ledger, one reload', async () => {
		const scene = await installedScene();
		const bin = `/opt/dedalo/instances/${INSTANCE}/bin`;
		const tampered = join(scene.host.root, bin, 'dedalo-db-backup.sh');
		writeFileSync(tampered, '#!/bin/sh\necho planted\n');
		// the stage ships a script byte the source never had: the run copies the STAGE's
		const stagedScript = join(scene.stage, 'deploy/dedalo-ts-watchdog.sh');
		writeFileSync(stagedScript, `${readFileSync(stagedScript, 'utf8')}# staged\n`);
		plantEarlierShipped(scene.host, scene.stage);
		// an interrupted run's stale lock (its process gone): reclaimed, and SAID
		const dead = Bun.spawnSync(['/bin/sh', '-c', 'echo $$']).stdout.toString().trim();
		writeFileSync(
			lockFileOf(scene.host),
			`${JSON.stringify({ pid: Number(dead), host: hostname(), started_at: 'x', mode: 'resume' })}\n`,
		);
		const report = refreshUnitsVerb(INSTANCE, depsOf(scene));
		expect(scene.said).toEqual([
			`note: the earlier, interrupted run's install lock was released (process ${dead} is no longer running)`,
		]);
		expect(report.stage).toBe(scene.stage);
		expect(report.scripts).toEqual(ROOT_RUN_SCRIPTS.map((name) => `${bin}/${name}`));
		for (const name of ROOT_RUN_SCRIPTS) {
			expect(readFileSync(join(scene.host.root, bin, name), 'utf8'), name).toBe(
				readFileSync(join(scene.stage, 'deploy', name), 'utf8'),
			);
		}
		expect(report.upgraded).toEqual([SERVER_TEMPLATE]);
		expect(readFileSync(join(scene.host.root, SERVER_TEMPLATE), 'utf8')).not.toContain(
			'earlier release',
		);
		expect(report.dropins.length).toBeGreaterThan(0);
		// RCX-087: the rules nginx serves are copied again from the script JUST staged
		// (root-owned, from the release) and nginx reloaded — an update rewrote only
		// the engine's own files.
		expect(scene.calls).toEqual([
			['daemon-reload'],
			[
				'<root>',
				`${bin}/dedalo-media-rules.sh`,
				'--source',
				`/srv/dedalo/${INSTANCE}/dedalo/media`,
				'--dest',
				`/etc/nginx/dedalo/${INSTANCE}`,
				'--reload',
				'/usr/sbin/nginx',
				'nginx',
			],
		]);
		expect(report.mediaRules).toBe('refreshed');
		// the run lock was taken and released: none left behind
		expect(existsSync(lockFileOf(scene.host))).toBe(false);
		// a second run changes no template; an unreadable lock (a run that died writing it) is warned
		writeFileSync(lockFileOf(scene.host), '');
		expect(refreshUnitsVerb(INSTANCE, depsOf(scene)).upgraded).toEqual([]);
		expect(scene.said.at(-1)).toBe('warn: reclaimed an unreadable install lock');
		// the report as the operator reads it: every path once, with its label, `next` last
		const lines = refreshUnitsLines(report);
		expect(lines[0]).toBe(`from the verified release ${scene.stage}`);
		expect(lines.at(-1)).toBe(report.next);
		for (const [label, paths] of [
			['upgraded  ', report.upgraded],
			['rendered  ', report.dropins],
			['staged    ', report.scripts],
			['written   ', report.written],
			['current   ', report.kept],
		] as const) {
			for (const path of paths)
				expect(lines.filter((line) => line === `${label}${path}`)).toHaveLength(1);
		}
		expect(lines).toContain('copied    the media rules nginx serves (validated), nginx reloaded');
		expect(lines).toHaveLength(
			3 +
				[
					report.written,
					report.upgraded,
					report.kept,
					report.deferred,
					report.dropins,
					report.scripts,
				].flat().length,
		);
	});

	test('RCX-087: a failed copy of the media rules is the verb failing, said after the units it rendered', async () => {
		const scene = await installedScene();
		const deps = depsOf(scene, {
			runRoot: (argv) => {
				scene.calls.push(['<root>', ...argv]);
				return { exitCode: 1, output: 'dedalo-media-rules: the nginx configuration test FAILED\n' };
			},
		});
		expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(
			/the units were re-rendered, but copying the media rules nginx serves FAILED .*configuration test FAILED/,
		);
		// the units first (one reload), then the copy that failed
		expect(scene.calls.map((call) => call[0])).toEqual(['daemon-reload', '<root>']);
		expect(existsSync(lockFileOf(scene.host))).toBe(false);
	});

	test("the CLI's own deps (realDeps): its run lock says a reclaim on the operator's stdout/stderr, as the installer does", async () => {
		const scene = await installedScene();
		const seam = { root: scene.host.root, markerDir: join(scene.host.root, SCRATCH_DIR) };
		const deps = {
			...realDeps(seam),
			source: scene.stage,
			readRecord: readRecordOver(scene.host),
			systemctl: (argv: readonly string[]) => void scene.calls.push([...argv]),
		};
		const out: string[] = [];
		const err: string[] = [];
		const log = spyOn(console, 'log').mockImplementation((line: string) => void out.push(line));
		const error = spyOn(console, 'error').mockImplementation((line: string) => void err.push(line));
		const dead = Bun.spawnSync(['/bin/sh', '-c', 'echo $$']).stdout.toString().trim();
		try {
			writeFileSync(
				lockFileOf(scene.host),
				`${JSON.stringify({ pid: Number(dead), host: hostname(), started_at: 'x', mode: 'resume' })}\n`,
			);
			refreshUnitsVerb(INSTANCE, deps);
			writeFileSync(lockFileOf(scene.host), '');
			refreshUnitsVerb(INSTANCE, deps);
		} finally {
			log.mockRestore();
			error.mockRestore();
		}
		expect(out).toContain(
			`  the earlier, interrupted run's install lock was released (process ${dead} is no longer running)`,
		);
		expect(err).toEqual(['  ⚠ reclaimed an unreadable install lock']);
		expect(existsSync(lockFileOf(scene.host))).toBe(false);
	});

	test('the flag takes exactly --route production --instance <i>', () => {
		const ok = answersFromCliArgs([
			'--route',
			'production',
			'--instance',
			'zzrefreshverb',
			'--refresh-units',
		]);
		expect(ok.errors).toEqual([]);
		expect(ok.refreshUnits).toBe(true);
		for (const argv of [
			['--refresh-units'],
			['--route', 'production', '--refresh-units'],
			['--route', 'docker', '--instance', 'zzrefreshverb', '--refresh-units'],
			['--route', 'production', '--instance', 'zzrefreshverb', '--refresh-units', '--resume'],
			['--route', 'production', '--instance', 'zzrefreshverb', '--refresh-units', '--execute'],
			['--route', 'production', '--instance', 'zzrefreshverb', '--refresh-units', '--entity', 'x'],
		]) {
			expect(answersFromCliArgs(argv).errors.join(' '), argv.join(' ')).toContain(
				'--refresh-units takes exactly --route production --instance <i>',
			);
		}
	});

	test('the wiring: scripts/install.ts --refresh-units from this checkout refuses (no stage), exit 1', async () => {
		const scene = await installedScene();
		const before = snapshot(scene.host);
		const run = Bun.spawnSync(
			[
				process.execPath,
				'--no-env-file',
				join(REPO_ROOT, 'scripts/install.ts'),
				'--route',
				'production',
				'--instance',
				INSTANCE,
				'--refresh-units',
			],
			{
				env: { ...process.env, DEDALO_INSTALL_HOST_ROOT: scene.host.root },
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);
		const stderr = run.stderr.toString();
		expect(run.exitCode, stderr).toBe(1);
		expect(stderr).toContain('--refresh-units');
		expect(stderr).toContain('is not a verified stage');
		expect(snapshot(scene.host)).toEqual(before);
	});

	test.if(process.getuid?.() !== 0)(
		'the wiring, not root (skipped as root: it IS root): exit 77, the bootstrap form named, nothing read',
		() => {
			const { DEDALO_INSTALL_HOST_ROOT: _seam, ...env } = process.env;
			const run = Bun.spawnSync(
				[
					process.execPath,
					'--no-env-file',
					join(REPO_ROOT, 'scripts/install.ts'),
					'--route',
					'production',
					'--instance',
					INSTANCE,
					'--refresh-units',
				],
				{ env, stdout: 'pipe', stderr: 'pipe' },
			);
			const stderr = run.stderr.toString();
			expect(run.exitCode, stderr).toBe(77);
			expect(stderr).toContain(
				'--refresh-units runs as root, with the same arguments: sudo sh install.sh',
			);
			expect(stderr).not.toContain('is not a verified stage');
		},
	);
});

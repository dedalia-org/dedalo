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
 *   - RCX-246 PROVENANCE: every stage of bin/ writes root's record of the release
 *     (bin/.release); a stage ordering BEFORE it — or over a record that is no
 *     record — is refused before any write (the verb AND the install's runtime
 *     step), unless `--allow-downgrade` (the verb's flag, parsed with it only).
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
import {
	formatProxyBodyLimits,
	PROXY_LIMITS_KEY,
	proxyBodyLimits,
} from '../../src/core/api/proxy_body_limits.ts';
import { proxyBodyLimitErrors } from '../../src/core/area_maintenance/widgets/proxy_body_limits_check.ts';
import { planBodyCaps } from '../../src/core/install/host/facts.ts';
import { hostFs } from '../../src/core/install/host/fs.ts';
import { configTest, sitePath, webFlavor } from '../../src/core/install/host/production/common.ts';
import { recordedPlanContext } from '../../src/core/install/host/production/instance_record.ts';
import {
	instanceRunLock,
	ROOT_COMMAND_TIMED_OUT,
	realDeps,
	refreshUnitsLines,
	runRefreshUnitsCli,
	runRootCommand,
} from '../../src/core/install/host/production/refresh_units_cli.ts';
import {
	type RefreshUnitsVerbDeps,
	refreshUnitsVerb,
	VERIFIED_STAGE_ROOT,
} from '../../src/core/install/host/production/refresh_units_verb.ts';
import {
	provenancePath,
	readProvenance,
	readProvenanceRecord,
	renderProvenance,
} from '../../src/core/install/host/production/release_provenance.ts';
import { certificatePaths, siteText } from '../../src/core/install/host/production/web.ts';
import { ROOT_RUN_SCRIPTS } from '../../src/core/install/host/systemd/render.ts';
import {
	ALLOW_DOWNGRADE_ALONE_SENTENCE,
	answersFromCliArgs,
} from '../../src/core/install/install_plan.ts';
import { installerIdentity } from '../../src/core/install/installer_identity.ts';
import { STATE_FILE } from '../../src/core/install/run_files_core.ts';
import { BUILD_INFO_PATH, parseReleaseVersion } from '../../src/core/update/release_identity.ts';
import type { HostVariant } from '../helpers/install_host_scratch.ts';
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

/** The scene's OS row and certificate, served by Apache (the other web flavor). */
const APACHE_VARIANT: HostVariant = { ...SCENE_VARIANT, web: 'apache' };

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

async function installedScene(variant: HostVariant = SCENE_VARIANT): Promise<Scene> {
	const host = sceneHost(base, variant);
	const done = await runHost(host, freshRequest(productionPlan(variant).planFile));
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
		// …and, last, root's record of the release they came from (RCX-246)
		expect(report.scripts).toEqual([
			...ROOT_RUN_SCRIPTS.map((name) => `${bin}/${name}`),
			`${bin}/.release`,
		]);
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

describe('RCX-246: root records the release it staged into bin/, and never stages an older one', () => {
	const BIN = `/opt/dedalo/instances/${INSTANCE}/bin`;
	const current = installerIdentity().version;
	const parsed = parseReleaseVersion(current);
	if (parsed === null) throw new Error(`the running identity ${current} does not parse`);
	const [major, minor, patch] = parsed.triple;
	const later = `${major}.${minor}.${patch + 1}`;
	const earlier = patch > 0 ? `${major}.${minor}.${patch - 1}` : `${major}.${minor}.0-alpha.1`;

	const plantRecord = (scene: Scene, text: string) =>
		writeFileSync(join(scene.host.root, provenancePath(BIN)), text);
	const recordOf = (scene: Scene) => readProvenance(hostFs(scene.host.root), BIN);
	const verbMessageWith = (deps: RefreshUnitsVerbDeps): string => {
		try {
			refreshUnitsVerb(INSTANCE, deps);
		} catch (error) {
			return (error as Error).message;
		}
		return 'ran';
	};
	const verbMessage = (scene: Scene, allowDowngrade = false): string => {
		try {
			refreshUnitsVerb(INSTANCE, depsOf(scene, { allowDowngrade }));
		} catch (error) {
			return (error as Error).message;
		}
		return 'ran';
	};

	test('the install writes bin/.release (root:root 0644) naming the staged release', async () => {
		const scene = await installedScene();
		expect(recordOf(scene)).toBe(current);
		const stat = hostFs(scene.host.root, join(scene.host.root, SCRATCH_DIR, 'owners.json')).stat(
			provenancePath(BIN),
		);
		expect(stat).toMatchObject({ owner: 'root', group: 'root' });
		expect((stat?.mode ?? 0) & 0o777).toBe(0o644);
	});

	test('the verb refuses a stage older than the record (or a garbled record) before any write; --allow-downgrade overrides', async () => {
		const scene = await installedScene();
		for (const record of [
			renderProvenance({ release: later, build_sha: null }),
			'not a record\n',
			JSON.stringify({ schema: 'dedalo.install.release_provenance/1', release: 'garbage' }),
		]) {
			plantRecord(scene, record);
			const before = snapshot(scene.host);
			scene.calls.length = 0;
			const message = verbMessage(scene);
			expect(message).toContain('--allow-downgrade');
			expect(message).toContain('nothing was written');
			expect(snapshot(scene.host)).toEqual(before);
			expect(scene.calls).toEqual([]);
		}
		// the operator says so: the stage goes through, and the record names it now
		plantRecord(scene, renderProvenance({ release: later, build_sha: null }));
		expect(verbMessage(scene, true)).toBe('ran');
		expect(recordOf(scene)).toBe(current);
	});

	test('the same or an earlier record is no floor: the verb runs and advances the record', async () => {
		const scene = await installedScene();
		for (const record of [current, earlier]) {
			plantRecord(scene, renderProvenance({ release: record, build_sha: null }));
			expect(verbMessage(scene)).toBe('ran');
			expect(recordOf(scene)).toBe(current);
		}
		// no record at all (an instance staged before the rule): runs, writes the first
		rmSync(join(scene.host.root, provenancePath(BIN)));
		expect(verbMessage(scene)).toBe('ran');
		expect(recordOf(scene)).toBe(current);
	});

	test("the install's runtime step refuses to stage bin/ over a later release's record", async () => {
		const host = sceneHost(base);
		mkdirSync(join(host.root, BIN), { recursive: true });
		writeFileSync(
			join(host.root, provenancePath(BIN)),
			renderProvenance({ release: later, build_sha: null }),
		);
		const done = await runHost(host, freshRequest(productionPlan(SCENE_VARIANT).planFile));
		expect(done.outcome.result).not.toBe('complete');
		expect(JSON.stringify(done)).toContain(
			`OLDER than the one root last staged into this instance (${later}`,
		);
		for (const name of ROOT_RUN_SCRIPTS) expect(existsSync(join(host.root, BIN, name))).toBe(false);
	});

	// W8b r3 #1/#3: the same-identity build order, driven through the two doors that
	// wire the stage's build into the floor (the verb; the install's runtime step)
	// and through the record scriptWrites writes — not the pure function alone.
	const STAGE_SHA = 'c'.repeat(40);
	const STAGE_DATE = '2026-11-28T00:00:00+00:00';
	const OTHER_SHA = 'f'.repeat(40);
	const LATER_DATE = '2026-11-29T00:00:00+00:00';
	const EARLIER_DATE = '2026-11-27T00:00:00+00:00';
	const otherBuild = (date: string) =>
		renderProvenance({ release: current, build_sha: OTHER_SHA, build_date: date });
	const recordFullOf = (scene: Scene) => readProvenanceRecord(hostFs(scene.host.root), BIN);
	const stageBuild = { release: current, build_sha: STAGE_SHA, build_date: STAGE_DATE };

	test('the install records the stage build (sha AND date) and the verb refuses an OLDER build of the same identity; --allow-downgrade overrides (W8b r3 #1/#3)', async () => {
		const scene = await installedScene();
		plantRecord(scene, otherBuild(LATER_DATE));
		const before = snapshot(scene.host);
		scene.calls.length = 0;
		const message = verbMessage(scene);
		expect(message).toContain('not provably LATER');
		expect(message).toContain('--allow-downgrade');
		expect(message).toContain(OTHER_SHA.slice(0, 12));
		expect(message).toContain(STAGE_SHA.slice(0, 12));
		expect(snapshot(scene.host)).toEqual(before);
		expect(scene.calls).toEqual([]);
		// the operator says so: it runs, and root's record is the stage's whole build
		expect(verbMessage(scene, true)).toBe('ran');
		expect(recordFullOf(scene)).toEqual(stageBuild);
	});

	test('an EARLIER build of the same identity is no floor: the verb runs and records the stage build (W8b r3 #1/#3)', async () => {
		const scene = await installedScene();
		plantRecord(scene, otherBuild(EARLIER_DATE));
		expect(verbMessage(scene)).toBe('ran');
		expect(recordFullOf(scene)).toEqual(stageBuild);
	});

	test("the install's runtime step refuses an OLDER build of the same identity; over an earlier one it runs and records the source build (W8b r3 #1/#3)", async () => {
		const plantedHost = (date: string) => {
			const host = sceneHost(base);
			stamp(host.source, STAMP(STAGE_SHA));
			mkdirSync(join(host.root, BIN), { recursive: true });
			writeFileSync(join(host.root, provenancePath(BIN)), otherBuild(date));
			return host;
		};
		const refused = plantedHost(LATER_DATE);
		const done = await runHost(refused, freshRequest(productionPlan(SCENE_VARIANT).planFile));
		expect(done.outcome.result).not.toBe('complete');
		expect(JSON.stringify(done)).toContain('not provably LATER');
		for (const name of ROOT_RUN_SCRIPTS) {
			expect(existsSync(join(refused.root, BIN, name))).toBe(false);
		}
		expect(readProvenanceRecord(hostFs(refused.root), BIN)).toMatchObject({
			build_sha: OTHER_SHA,
			build_date: LATER_DATE,
		});

		const passes = plantedHost(EARLIER_DATE);
		const ok = await runHost(passes, freshRequest(productionPlan(SCENE_VARIANT).planFile));
		expect(ok.outcome.result).toBe('complete');
		expect(readProvenanceRecord(hostFs(passes.root), BIN)).toEqual(stageBuild);
	});

	test("the CLI's deps carry --allow-downgrade to the verb (and default to refusing)", async () => {
		const scene = await installedScene();
		const seam = { root: scene.host.root, markerDir: join(scene.host.root, SCRATCH_DIR) };
		plantRecord(scene, renderProvenance({ release: later, build_sha: null }));
		const run = (allow: boolean) =>
			verbMessageWith({
				...realDeps(seam, allow),
				source: scene.stage,
				readRecord: readRecordOver(scene.host),
				systemctl: () => undefined,
			});
		expect(run(false)).toContain('--allow-downgrade');
		expect(run(true)).toBe('ran');
		expect(realDeps(seam).allowDowngrade).toBe(false);
	});

	test('runRefreshUnitsCli carries --allow-downgrade to the verb: true runs the downgrade scene, false refuses naming the flag (W8b #4)', async () => {
		const scene = await installedScene();
		plantRecord(scene, renderProvenance({ release: later, build_sha: null }));
		// the CLI's own seam read and deps builder; only the stage, the record reader and
		// systemctl are the scene's (the checkout is not a verified stage)
		const seen: (boolean | undefined)[] = [];
		const build: typeof realDeps = (seam, allow) => {
			seen.push(allow);
			return {
				...realDeps(seam, allow),
				source: scene.stage,
				readRecord: readRecordOver(scene.host),
				systemctl: () => undefined,
			};
		};
		const run = (allow: boolean) => {
			const err: string[] = [];
			const log = spyOn(console, 'log').mockImplementation(() => undefined);
			const error = spyOn(console, 'error').mockImplementation(
				(line: string) => void err.push(line),
			);
			const previous = process.env.DEDALO_INSTALL_HOST_ROOT;
			process.env.DEDALO_INSTALL_HOST_ROOT = scene.host.root;
			try {
				return { code: runRefreshUnitsCli(INSTANCE, allow, build), err: err.join('\n') };
			} finally {
				if (previous === undefined) delete process.env.DEDALO_INSTALL_HOST_ROOT;
				else process.env.DEDALO_INSTALL_HOST_ROOT = previous;
				log.mockRestore();
				error.mockRestore();
			}
		};
		const before = snapshot(scene.host);
		const refused = run(false);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain('--allow-downgrade');
		expect(refused.err).toContain('nothing was written');
		expect(snapshot(scene.host)).toEqual(before);
		const allowed = run(true);
		expect(allowed.err).toBe('');
		expect(allowed.code).toBe(0);
		expect(recordOf(scene)).toBe(current);
		expect(seen).toEqual([false, true]);
	});

	test('runRoot: a command that cannot start is the deliberate sentence, never the raw exception text (W8b #4)', () => {
		const missing = join(base, 'zz_no_such_root_script');
		const run = runRootCommand([missing, '--x']);
		expect(run).toEqual({ exitCode: 127, output: `could not start ${missing} (ENOENT)` });
		expect(run.output).not.toContain('posix_spawn');
		expect(run.output).not.toContain('no such file');
		expect(runRootCommand([])).toMatchObject({ exitCode: 127 });
		expect(runRootCommand([]).output).toMatch(/^could not start \(empty argv\) \(\w+\)$/);
		// a command that starts: its exit code and output, unchanged
		expect(runRootCommand(['/bin/sh', '-c', 'echo hi; exit 3'])).toEqual({
			exitCode: 3,
			output: 'hi\n',
		});
	});

	test('--allow-downgrade is parsed with --refresh-units only', () => {
		const argv = ['--route', 'production', '--instance', 'zzrefreshverb', '--refresh-units'];
		const ok = answersFromCliArgs([...argv, '--allow-downgrade']);
		expect(ok.errors).toEqual([]);
		expect(ok.allowDowngrade).toBe(true);
		expect(answersFromCliArgs(argv).allowDowngrade).toBe(false);
		expect(
			answersFromCliArgs([
				'--route',
				'production',
				'--instance',
				'zzrefreshverb',
				'--allow-downgrade',
			]).errors,
		).toContain(ALLOW_DOWNGRADE_ALONE_SENTENCE);
	});
});

describe('owner ruling 2026-12-06 #1: a raised body cap has ONE path — --refresh-units re-renders site + drop-in + record together', () => {
	const RAISED = 512 * 1024 * 1024;

	const JSON_RAISED = 32 * 1024 * 1024;

	/** The recorded ctx (stage source) and its private/.env with one cap raised (the upload cap by default). */
	function raise(scene: Scene, cap: 'upload' | 'json' = 'upload') {
		const ctx = recordedPlanContext(INSTANCE, { ...depsOf(scene), source: scene.stage });
		const env = join(scene.host.root, ctx.paths.privateDir, '.env');
		mkdirSync(dirname(env), { recursive: true });
		const prior = existsSync(env) ? readFileSync(env, 'utf8') : '';
		const line =
			cap === 'upload'
				? `SERVER_MAX_BODY_BYTES=${RAISED}`
				: `SERVER_MAX_JSON_BODY_AUTH_BYTES=${JSON_RAISED}`;
		writeFileSync(env, `${prior}\n${line}\n`);
		const caps =
			cap === 'upload'
				? { ...planBodyCaps(ctx.facts), uploadBytes: RAISED }
				: { ...planBodyCaps(ctx.facts), jsonAuthBytes: JSON_RAISED };
		return { ctx, env, caps, live: { ...ctx, facts: { ...ctx.facts, bodyCaps: caps } } };
	}

	/** The whole raise, judged: site, drop-in, record, the root test then the reload, the report. */
	async function raisedAndJudged(variant: HostVariant, cap: 'upload' | 'json') {
		const scene = await installedScene(variant);
		const { ctx, caps, live } = raise(scene, cap);
		const site = join(scene.host.root, sitePath(ctx));
		const reloadLine = `reload ${webFlavor(ctx).service}`;
		expect(proxyBodyLimitErrors(recordedLimits(scene), caps)).not.toEqual([]);
		const report = refreshUnitsVerb(INSTANCE, depsOf(scene));
		expect(readFileSync(site, 'utf8')).toBe(siteText(live, certificatePaths(live)));
		expect(recordedLimits(scene)).toBe(formatProxyBodyLimits(proxyBodyLimits(caps)));
		expect(proxyBodyLimitErrors(recordedLimits(scene), caps)).toEqual([]);
		expect(readRecordOver(scene.host)(INSTANCE)?.state?.preflight.host?.facts.bodyCaps).toEqual(
			caps,
		);
		// root tested the configuration, then the web server reloaded — before the units' daemon-reload
		const order = scene.calls.map((call) => call.join(' '));
		const test = order.indexOf(['<root>', ...configTest(ctx).argv].join(' '));
		const reload = order.indexOf(reloadLine);
		expect(test).toBeGreaterThanOrEqual(0);
		expect(reload).toBeGreaterThan(test);
		expect(order.indexOf('daemon-reload')).toBeGreaterThan(reload);
		// the operator is TOLD: the site line, and the next step names the site and the reload
		expect(report.site).toBe(sitePath(ctx));
		expect(
			refreshUnitsLines(report).filter((line) => line.startsWith(`rendered  ${sitePath(ctx)}`)),
		).toEqual([`rendered  ${sitePath(ctx)} (the body caps in private/.env)`]);
		expect(report.next).toContain(
			`; ${sitePath(ctx)} re-rendered for the body caps in private/.env and ${webFlavor(ctx).service} reloaded`,
		);
		// unchanged caps: no site write, no configtest, no reload, nothing said of a site
		scene.calls.length = 0;
		const again = refreshUnitsVerb(INSTANCE, depsOf(scene));
		expect(again.site).toBeNull();
		expect(again.next).not.toContain('re-rendered for the body caps');
		expect(refreshUnitsLines(again).join('\n')).not.toContain('(the body caps in private/.env)');
		expect(scene.calls.map((call) => call.join(' '))).not.toContain(reloadLine);
		expect(scene.calls.map((call) => call.join(' '))).not.toContain(
			['<root>', ...configTest(ctx).argv].join(' '),
		);
		return { scene, ctx };
	}

	function recordedLimits(scene: Scene): string | undefined {
		for (const path of scratchFilePaths(join(scene.host.root, '/etc/systemd/system'))) {
			const line = readFileSync(path, 'utf8')
				.split('\n')
				.find((row) => row.includes(`${PROXY_LIMITS_KEY}=`));
			if (line !== undefined)
				return line
					.slice(line.indexOf(`${PROXY_LIMITS_KEY}=`) + PROXY_LIMITS_KEY.length + 1)
					.replace(/"$/, '');
		}
		return undefined;
	}

	test('site, drop-in record and install record follow the raise; the check_config comparison clears; the report says it; a second run touches nothing', async () => {
		const { ctx } = await raisedAndJudged(SCENE_VARIANT, 'upload');
		expect(webFlavor(ctx).service).toBe('nginx');
	});

	test('Apache: its own configuration test (apachectl configtest, as root) and its own service reloaded', async () => {
		const { ctx } = await raisedAndJudged(APACHE_VARIANT, 'upload');
		expect(configTest(ctx).argv.slice(-1)).toEqual(['configtest']);
		expect(webFlavor(ctx).service).not.toBe('nginx');
	});

	test('the JSON-auth cap alone moving is a move too (jsonAuthBytes): the same three follow it', async () => {
		await raisedAndJudged(SCENE_VARIANT, 'json');
	});

	test('a configuration test that HANGS is killed at the bound (124): the previous site restored, the verb refuses', async () => {
		const scene = await installedScene();
		const { ctx } = raise(scene);
		const site = join(scene.host.root, sitePath(ctx));
		const siteBefore = readFileSync(site, 'utf8');
		const deps = depsOf(scene, {
			runRoot: (argv) => runRootCommand(['/bin/sleep', '5', ...argv.slice(0, 0)], 200),
		});
		expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(
			new RegExp(
				`configuration test FAILED.*exited ${ROOT_COMMAND_TIMED_OUT}: /bin/sleep did not finish within 0.2 s \\(killed\\).*previous .* is restored`,
			),
		);
		expect(readFileSync(site, 'utf8')).toBe(siteBefore);
		expect(scene.calls.map((call) => call[0])).not.toContain('daemon-reload');
	});

	test('the install record vanishing during the refresh is said, never a silent half', async () => {
		const scene = await installedScene();
		raise(scene);
		const state = join(scene.host.root, `/var/lib/dedalo-install/${INSTANCE}`, STATE_FILE);
		const deps = depsOf(scene, {
			systemctl: (argv) => {
				scene.calls.push([...argv]);
				if (argv[0] === 'daemon-reload') rmSync(state);
			},
		});
		expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(
			`the install record of '${INSTANCE}' vanished during the refresh — the units and the site carry the new body caps, the record does not; run --refresh-units again`,
		);
	});

	for (const [name, plantEnv, why] of [
		[
			'a symbolic link',
			(env: string) => {
				writeFileSync(`${env}.real`, `SERVER_MAX_BODY_BYTES=${RAISED}\n`);
				rmSync(env);
				symlinkSync(`${env}.real`, env);
			},
			'a symbolic link (never followed',
		],
		[
			'past the read bound',
			(env: string) =>
				writeFileSync(env, `SERVER_MAX_BODY_BYTES=${RAISED}\n${'#'.repeat(1024 * 1024)}\n`),
			'larger than 1048576 bytes, or unreadable',
		],
		[
			'a directory',
			(env: string) => {
				rmSync(env);
				mkdirSync(env);
			},
			'not a regular file',
		],
		[
			'unparsable',
			(env: string) => writeFileSync(env, `SERVER_MAX_BODY_BYTES="${RAISED}\n`),
			'not a valid env file',
		],
	] as const) {
		test(`review #4: a private/.env that is ${name} REFUSES before any write — never read as the defaults (a raised cap lowered)`, async () => {
			const scene = await installedScene();
			const { env, caps } = raise(scene);
			refreshUnitsVerb(INSTANCE, depsOf(scene)); // the record now holds the raised cap
			expect(readRecordOver(scene.host)(INSTANCE)?.state?.preflight.host?.facts.bodyCaps).toEqual(
				caps,
			);
			plantEnv(env);
			scene.calls.length = 0;
			const before = snapshot(scene.host);
			expect(() => refreshUnitsVerb(INSTANCE, depsOf(scene))).toThrow(
				new RegExp(
					`${env.slice(scene.host.root.length).replaceAll('.', '\\.')} is ${why.replace('(', '\\(')}.*nothing re-rendered`,
				),
			);
			expect(snapshot(scene.host)).toEqual(before);
			expect(scene.calls).toEqual([]);
			expect(readRecordOver(scene.host)(INSTANCE)?.state?.preflight.host?.facts.bodyCaps).toEqual(
				caps,
			);
		});
	}

	test('control: NO private/.env at all is the defaults (nothing refused)', async () => {
		const scene = await installedScene();
		const ctx = recordedPlanContext(INSTANCE, { ...depsOf(scene), source: scene.stage });
		rmSync(join(scene.host.root, ctx.paths.privateDir, '.env'), { force: true });
		expect(() => refreshUnitsVerb(INSTANCE, depsOf(scene))).not.toThrow();
	});

	test('a failed configuration test restores the previous site and refuses: drop-ins and record untouched', async () => {
		const scene = await installedScene();
		const { ctx } = raise(scene);
		const site = join(scene.host.root, sitePath(ctx));
		const siteBefore = readFileSync(site, 'utf8');
		const limitsBefore = recordedLimits(scene);
		const recordBefore = readRecordOver(scene.host)(INSTANCE)?.state?.preflight.host?.facts
			.bodyCaps;
		const deps = depsOf(scene, {
			runRoot: (argv) => {
				scene.calls.push(['<root>', ...argv]);
				return { exitCode: 1, output: 'nginx: [emerg] something\n' };
			},
		});
		expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(
			/configuration test FAILED.*previous .* is restored/,
		);
		expect(readFileSync(site, 'utf8')).toBe(siteBefore);
		expect(recordedLimits(scene)).toBe(limitsBefore);
		expect(readRecordOver(scene.host)(INSTANCE)?.state?.preflight.host?.facts.bodyCaps).toEqual(
			recordBefore,
		);
		expect(scene.calls.map((call) => call.join(' '))).not.toContain('reload nginx');
		expect(scene.calls.map((call) => call[0])).not.toContain('daemon-reload');
	});

	test("a site that is not the installer's (stamp line gone) is refused before any write", async () => {
		const scene = await installedScene();
		const { ctx } = raise(scene);
		const site = join(scene.host.root, sitePath(ctx));
		writeFileSync(site, `# hand edited\n${readFileSync(site, 'utf8')}`);
		const before = snapshot(scene.host);
		expect(() => refreshUnitsVerb(INSTANCE, depsOf(scene))).toThrow(
			/not this instance's site .*nothing re-rendered/,
		);
		expect(snapshot(scene.host)).toEqual(before);
		expect(scene.calls).toEqual([]);
	});
});

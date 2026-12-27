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
import { config } from '../../src/config/config.ts';
import {
	formatProxyBodyLimits,
	PROXY_LIMITS_KEY,
	proxyBodyLimits,
} from '../../src/core/api/proxy_body_limits.ts';
import { proxyBodyLimitErrors } from '../../src/core/area_maintenance/widgets/proxy_body_limits_check.ts';
import { planBodyCaps } from '../../src/core/install/host/facts.ts';
import { hostFs } from '../../src/core/install/host/fs.ts';
import {
	liveCapsContext,
	planSiteRefresh,
} from '../../src/core/install/host/production/body_caps_refresh.ts';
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
	assertVerifiedStage,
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
import {
	certificatePaths,
	ruleCopyFiles,
	siteText,
	WEB_LOCK_DIR,
} from '../../src/core/install/host/production/web.ts';
import { hostRefuse } from '../../src/core/install/host/refuse.ts';
import { ownEntry, updateEntry } from '../../src/core/install/host/registry.ts';
import { ROOT_RUN_SCRIPTS } from '../../src/core/install/host/systemd/render.ts';
import {
	mapInclude,
	NGINX_MAP_INCLUDE,
	nginxRuleCopies,
} from '../../src/core/install/host/web/nginx.ts';
import {
	ALLOW_DOWNGRADE_ALONE_SENTENCE,
	answersFromCliArgs,
} from '../../src/core/install/install_plan.ts';
import { installerIdentity } from '../../src/core/install/installer_identity.ts';
import { STATE_FILE } from '../../src/core/install/run_files_core.ts';
import { buildNginxMap } from '../../src/core/media/protection.ts';
import { BUILD_INFO_PATH, parseReleaseVersion } from '../../src/core/update/release_identity.ts';
import type { HostVariant } from '../helpers/install_host_scratch.ts';
import {
	freshRequest,
	INSTANCE,
	laterRequest,
	loggedCommands,
	productionPlan,
	REPO_ROOT,
	runHost,
	SCRATCH_DIR,
	type ScratchHost,
	scratchFilePaths,
} from '../helpers/install_host_scratch.ts';
import {
	plantEarlierShipped,
	plantRuntime,
	plantStaleSibling,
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
	plantRuntime(host);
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

/**
 * The live instance's documented way out and back: `--abort`, then `--resume` — both by
 * the installer of the release the refresh ran from (its stage). Answers the resume.
 */
async function abortThenResume(
	scene: Scene,
	variant: HostVariant,
	between: () => void = () => {},
): Promise<Awaited<ReturnType<typeof runHost>>> {
	const plan = productionPlan(variant).plan;
	const host = { root: scene.host.root, source: scene.stage };
	const abort = await runHost(host, laterRequest('abort', plan));
	expect(abort.outcome.result, String(abort.outcome.message)).toBe('aborted');
	between();
	// The scratch world once the resume starts the services again (its `until`s are sticky).
	const responses = join(scene.host.root, SCRATCH_DIR, 'responses.json');
	const answers = [
		{
			match: '/usr/bin/curl -s -o /dev/null -w %{http_code} --max-time 10 --unix-socket',
			stdout: '200',
		},
		{ match: `/usr/bin/systemctl is-active dedalo-ts-watchdog@${INSTANCE}.timer` },
		{
			match: `/usr/bin/getent passwd dw_${INSTANCE}`,
			after: '/usr/sbin/useradd',
			stdout: `dw_${INSTANCE}:x:998:998::/nonexistent:/usr/sbin/nologin\n`,
		},
	];
	writeFileSync(
		responses,
		JSON.stringify([...answers, ...JSON.parse(readFileSync(responses, 'utf8'))]),
	);
	return runHost(host, laterRequest('resume', plan));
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
			// the web backend's account (owner ruling E4): its one group, the instance's
			if (argv[0]?.endsWith('/id') && argv[1] === '-Gn')
				return { exitCode: 0, output: `ded_${INSTANCE}\n` };
			return { exitCode: 0, output: '' };
		},
		...over,
	};
}

/** The media-rule script's run (the verb's own root command, before the site: `/bin/sh <stage script>`). */
function isMediaRules(argv: readonly string[]): boolean {
	return argv[1]?.endsWith('/dedalo-media-rules.sh') === true;
}

/** nginx's reload as the site door runs it (common.ts reloadWeb): the stage's script, as root. */
function nginxReload(scene: Scene): string {
	return `<root> /bin/sh ${scene.stage}/deploy/dedalo-nginx-reload.sh nginx`;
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
		// RCX-087: the rules nginx serves are rendered again by the VERIFIED STAGE's own
		// script (root-owned, from the release; bin/ is restaged only after — review C7a
		// #20) and nginx reloaded — an update rewrote only the engine's own files. First
		// into the root-owned staging dir (the host-wide map's prefix is judged there —
		// RCY-194), then in place; BEFORE the site and the units (the site includes the
		// copies — RCY-058).
		const copy = [
			'/bin/sh',
			join(scene.stage, 'deploy/dedalo-media-rules.sh'),
			'--source',
			`/srv/dedalo/${INSTANCE}/dedalo/media`,
			'--dest',
		];
		expect(scene.calls).toEqual([
			// a refresh of a live instance REQUIRES the engine's file (round 2 #1: never OFF)
			[
				'<root>',
				...copy,
				`/etc/nginx/dedalo/.stage-${INSTANCE}`,
				'--media-dir',
				'media',
				'--require-source',
			],
			[
				'<root>',
				...copy,
				`/etc/nginx/dedalo/${INSTANCE}`,
				'--media-dir',
				'media',
				'--require-source',
				'--reload',
				'/usr/sbin/nginx',
				'nginx',
			],
			['daemon-reload'],
		]);
		// the staging dir is gone
		expect(existsSync(join(scene.host.root, `/etc/nginx/dedalo/.stage-${INSTANCE}`))).toBe(false);
		expect(report.mediaRules).toEqual({ dir: `/etc/nginx/dedalo/${INSTANCE}`, servedBy: 'nginx' });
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
		// RCZ-120: worded by web server — the copy dir, and nginx reloaded
		expect(lines).toContain(
			`copied    the media rules into /etc/nginx/dedalo/${INSTANCE} (validated), nginx reloaded`,
		);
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

	test('RCX-087: a failed render of the media rules is the verb failing — before the site and the units', async () => {
		const scene = await installedScene();
		// a stage script byte the instance's bin/ copy lacks: a restage would be visible
		const stagedScript = join(scene.stage, 'deploy/dedalo-media-rules.sh');
		writeFileSync(stagedScript, `${readFileSync(stagedScript, 'utf8')}# staged\n`);
		const before = snapshot(scene.host);
		const deps = depsOf(scene, {
			runRoot: (argv) => {
				scene.calls.push(['<root>', ...argv]);
				return { exitCode: 1, output: 'dedalo-media-rules: the nginx configuration test FAILED\n' };
			},
		});
		expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(
			/rendering the media rules FAILED .*configuration test FAILED.*nothing else was re-rendered/,
		);
		// the render that failed, nothing after it (no site, no daemon-reload)
		expect(scene.calls.map((call) => call[0])).toEqual(['<root>']);
		expect(existsSync(lockFileOf(scene.host))).toBe(false);
		// review C7a #20: NOTHING written — the root-run scripts and bin/.release stay the
		// previous release's beside the previous units (the media rules ran from the stage)
		expect(snapshot(scene.host)).toEqual(before);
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

	test('the stage judge names the verb that asked: --publication-host (C7b) never reads as --refresh-units; the default is --refresh-units', () => {
		const said = (verb?: string) => {
			try {
				if (verb === undefined) assertVerifiedStage(REPO_ROOT);
				else assertVerifiedStage(REPO_ROOT, VERIFIED_STAGE_ROOT, 0, verb);
			} catch (error) {
				return (error as Error).message;
			}
			return 'not refused';
		};
		const other = said('--publication-host');
		expect(other).toStartWith('--publication-host runs only from a release install.sh verified');
		expect(other).not.toContain('--refresh-units');
		expect(said()).toStartWith('--refresh-units runs only from a release install.sh verified');
		// every refusal of the judge: an unreadable path too
		const missing = (() => {
			try {
				assertVerifiedStage(join(base, 'nowhere'), VERIFIED_STAGE_ROOT, 0, '--publication-host');
			} catch (error) {
				return (error as Error).message;
			}
			return 'not refused';
		})();
		expect(missing).toContain('--publication-host runs only');
		expect(missing).toContain('cannot be read');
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
		const reloadLine =
			variant.web === 'nginx' ? nginxReload(scene) : `reload ${webFlavor(ctx).service}`;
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
			`; ${sitePath(ctx)} re-rendered (the body caps in private/.env moved) and ${webFlavor(ctx).service} reloaded`,
		);
		// unchanged caps: no site write, no configtest, no reload, nothing said of a site
		scene.calls.length = 0;
		const again = refreshUnitsVerb(INSTANCE, depsOf(scene));
		expect(again.site).toBeNull();
		expect(again.next).not.toContain('re-rendered (');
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

	test('RDA-086: after a refresh that moved a cap, a live --abort and its --resume put the site back with the raised limits', async () => {
		for (const variant of [SCENE_VARIANT, APACHE_VARIANT]) {
			const scene = await installedScene(variant);
			const { ctx, live } = raise(scene);
			refreshUnitsVerb(INSTANCE, depsOf(scene));
			const resumed = await abortThenResume(scene, variant);
			expect(resumed.outcome.message).toBeNull();
			expect(resumed.outcome.result).toBe('complete');
			expect(readFileSync(join(scene.host.root, sitePath(ctx)), 'utf8')).toBe(
				siteText(live, certificatePaths(live)),
			);
		}
	});

	test('RDA-086: only the steps after the engine are re-frozen; an installer whose own files changed is still refused', async () => {
		const scene = await installedScene();
		const digests = () =>
			readRecordFile(scene).preflight.host.commands_digest as Record<string, string>;
		const shown = digests();
		raise(scene);
		refreshUnitsVerb(INSTANCE, depsOf(scene));
		const moved = Object.keys(shown).filter((step) => shown[step] !== digests()[step]);
		expect(moved).toContain('host_web_site');
		expect(moved).toContain('host_units');
		expect(moved).not.toContain('host_runtime');
		expect(Object.keys(digests())).toEqual(Object.keys(shown));
		const template = join(scene.stage, 'deploy/systemd/dedalo-ts@.service');
		const resumed = await abortThenResume(scene, SCENE_VARIANT, () =>
			writeFileSync(template, `${readFileSync(template, 'utf8')}# edited\n`),
		);
		expect(resumed.outcome.message).toContain(
			'the commands of host_units are not the ones this install showed',
		);
	});

	function readRecordFile(scene: Scene) {
		const file = join(scene.host.root, `/var/lib/dedalo-install/${INSTANCE}`, STATE_FILE);
		return JSON.parse(readFileSync(file, 'utf8'));
	}

	test('a configuration test that HANGS is killed at the bound (124): the previous site restored, the verb refuses', async () => {
		const scene = await installedScene();
		const { ctx } = raise(scene);
		const site = join(scene.host.root, sitePath(ctx));
		const siteBefore = readFileSync(site, 'utf8');
		const deps = depsOf(scene, {
			runRoot: (argv) =>
				isMediaRules(argv)
					? { exitCode: 0, output: '' }
					: runRootCommand(['/bin/sleep', '5', ...argv.slice(0, 0)], 200),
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
			`the install record of '${INSTANCE}' vanished during the refresh — the units and the site are re-rendered, the record does not say so; run --refresh-units again`,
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
				if (isMediaRules(argv)) return { exitCode: 0, output: '' };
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
		expect(scene.calls.map((call) => call.join(' '))).not.toContain(nginxReload(scene));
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

describe('review C7a: the site door re-renders an earlier render, claims an unowned nginx map, holds the host-wide prefix and lock', () => {
	/** The recorded ctx (stage source) and the scratch path of its site. */
	function siteOf(scene: Scene) {
		const ctx = recordedPlanContext(INSTANCE, { ...depsOf(scene), source: scene.stage });
		return { ctx, site: join(scene.host.root, sitePath(ctx)) };
	}

	/** The call order as joined lines (root commands prefixed `<root>`). */
	const order = (scene: Scene) => scene.calls.map((call) => call.join(' '));

	test("#3/#12 (RCY-060/207): an EARLIER release's stamped site, caps unchanged, is re-rendered — tested before the reload, said as this release's render", async () => {
		const scene = await installedScene();
		const { ctx, site } = siteOf(scene);
		const [stamp, ...body] = readFileSync(site, 'utf8').split('\n');
		writeFileSync(site, [stamp, "# an earlier release's render", ...body].join('\n'));
		const fs = depsOf(scene).fs;
		const planned = planSiteRefresh(liveCapsContext(ctx, fs), fs);
		expect(planned?.capsMoved).toBe(false);
		const report = refreshUnitsVerb(INSTANCE, depsOf(scene));
		expect(readFileSync(site, 'utf8')).toBe(siteText(ctx, certificatePaths(ctx)));
		const test = order(scene).indexOf(['<root>', ...configTest(ctx).argv].join(' '));
		const reload = order(scene).indexOf(nginxReload(scene));
		expect(test).toBeGreaterThanOrEqual(0);
		expect(reload).toBeGreaterThan(test);
		expect(report.site).toBe(sitePath(ctx));
		expect(report.next).toContain(
			`; ${sitePath(ctx)} re-rendered (this release's render) and ${webFlavor(ctx).service} reloaded`,
		);
	});

	test('VM check RC1 D1: nginx keeps its previous configuration at the reload — refused in its words, the site stays, the reload is owed and the next refresh does it', async () => {
		const scene = await installedScene();
		const { ctx, site } = siteOf(scene);
		const [stamp, ...body] = readFileSync(site, 'utf8').split('\n');
		writeFileSync(site, [stamp, "# an earlier release's render", ...body].join('\n'));
		const kept = 'nginx KEPT ITS PREVIOUS CONFIGURATION: … then systemctl restart nginx';
		const keeps = depsOf(scene, {
			runRoot: (argv) => {
				scene.calls.push(['<root>', ...argv]);
				return argv[1]?.endsWith('/dedalo-nginx-reload.sh') === true
					? { exitCode: 4, output: `signalling\n${kept}\n` }
					: { exitCode: 0, output: '' };
			},
		});
		const { fs } = keeps;
		expect(() => refreshUnitsVerb(INSTANCE, keeps)).toThrow(kept);
		expect(order(scene)).toContain(nginxReload(scene));
		expect(order(scene)).not.toContain('daemon-reload');
		expect(readFileSync(site, 'utf8')).toBe(siteText(ctx, certificatePaths(ctx)));
		expect(ownEntry(fs, ctx.paths)?.reload_owed).toEqual(['web']);
		scene.calls.length = 0;
		const again = refreshUnitsVerb(INSTANCE, depsOf(scene));
		expect(order(scene)).toContain(nginxReload(scene));
		expect(again.next).toContain('; nginx reloaded');
		expect(ownEntry(fs, ctx.paths)?.reload_owed).toBeUndefined();
	});

	test('#12 control: an UNSTAMPED site with unchanged caps is refused before any write', async () => {
		const scene = await installedScene();
		const { site } = siteOf(scene);
		writeFileSync(site, `# hand edited\n${readFileSync(site, 'utf8')}`);
		const before = snapshot(scene.host);
		expect(() => refreshUnitsVerb(INSTANCE, depsOf(scene))).toThrow(
			/not this instance's site .*nothing re-rendered/,
		);
		expect(snapshot(scene.host)).toEqual(before);
		expect(scene.calls).toEqual([]);
	});

	/**
	 * nginx -t as nginx judges it here: a site that includes the rule copies needs the
	 * host-wide map include (the OFF render uses $dedalo_svg_disposition / $dedalo_svg_csp,
	 * which only the map defines), and that include must name a map copy that exists.
	 */
	function modelNginxTest(scene: Scene, ctx: ReturnType<typeof siteOf>['ctx']) {
		const at = (path: string) => join(scene.host.root, path);
		return (argv: readonly string[]) => {
			scene.calls.push(['<root>', ...argv]);
			if (argv.join(' ') !== configTest(ctx).argv.join(' ')) return { exitCode: 0, output: '' };
			const site = readFileSync(at(sitePath(ctx)), 'utf8');
			if (!site.includes(`include ${nginxRuleCopies(INSTANCE).server};`))
				return { exitCode: 0, output: '' };
			const include = existsSync(at(NGINX_MAP_INCLUDE))
				? readFileSync(at(NGINX_MAP_INCLUDE), 'utf8')
				: '';
			const target = /^include (\S+);$/m.exec(include)?.[1];
			if (target !== undefined && existsSync(at(target))) return { exitCode: 0, output: '' };
			return {
				exitCode: 1,
				output:
					'nginx: [emerg] unknown "dedalo_svg_disposition" variable\nnginx: configuration file test failed\n',
			};
		};
	}

	/** A pre-RCY-058 nginx host: no registry entry owns the map, no include, the gate-off site (no rule include). */
	function unownedMapHost(scene: Scene) {
		const { ctx, site } = siteOf(scene);
		const fs = depsOf(scene).fs;
		updateEntry(fs, ctx.paths, { nginx_map_owner: false });
		rmSync(join(scene.host.root, NGINX_MAP_INCLUDE));
		const rendered = readFileSync(site, 'utf8');
		const gateOff = rendered.replace(
			new RegExp(`^.*include ${nginxRuleCopies(INSTANCE).server.replaceAll('.', '\\.')};\\n`, 'm'),
			'',
		);
		expect(gateOff).not.toBe(rendered);
		writeFileSync(site, gateOff);
		return { ctx, site, fs };
	}

	test('#8: an nginx host whose registry names NO map owner (every instance gate-off, pre-RCY-058) gets the map include with the site — ownership first — and the site is accepted', async () => {
		const scene = await installedScene();
		const { ctx, site, fs } = unownedMapHost(scene);
		const report = refreshUnitsVerb(
			INSTANCE,
			depsOf(scene, { runRoot: modelNginxTest(scene, ctx) }),
		);
		expect(readFileSync(site, 'utf8')).toBe(siteText(ctx, certificatePaths(ctx)));
		expect(readFileSync(join(scene.host.root, NGINX_MAP_INCLUDE), 'utf8')).toBe(
			mapInclude(INSTANCE),
		);
		expect(ownEntry(fs, ctx.paths)?.nginx_map_owner).toBe(true);
		expect(report.mapInclude).toBe(NGINX_MAP_INCLUDE);
		expect(report.next).toContain(
			`; ${NGINX_MAP_INCLUDE} written (no instance's media map was included), ${sitePath(ctx)} re-rendered (this release's render) and nginx reloaded`,
		);
		// one test, then one reload; a second run claims nothing (the map is this instance's now)
		expect(order(scene).filter((line) => line === nginxReload(scene))).toHaveLength(1);
		scene.calls.length = 0;
		const again = refreshUnitsVerb(
			INSTANCE,
			depsOf(scene, { runRoot: modelNginxTest(scene, ctx) }),
		);
		expect(again.mapInclude).toBeNull();
		expect(order(scene)).not.toContain(nginxReload(scene));
	});

	test('#8: a failed test with the claim puts the include back (absent) and clears the ownership before refusing', async () => {
		const scene = await installedScene();
		const { ctx, site, fs } = unownedMapHost(scene);
		const gateOff = readFileSync(site, 'utf8');
		const deps = depsOf(scene, {
			runRoot: (argv) => {
				scene.calls.push(['<root>', ...argv]);
				if (isMediaRules(argv)) return { exitCode: 0, output: '' };
				return { exitCode: 1, output: 'nginx: [emerg] something\n' };
			},
		});
		expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(
			`the previous ${NGINX_MAP_INCLUDE} and ${sitePath(ctx)} are restored`,
		);
		expect(existsSync(join(scene.host.root, NGINX_MAP_INCLUDE))).toBe(false);
		expect(ownEntry(fs, ctx.paths)?.nginx_map_owner).toBe(false);
		expect(readFileSync(site, 'utf8')).toBe(gateOff);
		expect(order(scene)).not.toContain(nginxReload(scene));
	});

	test("round 2 #12: an OWNER whose include drifted, a failed test — the include's bytes AND the ownership go back as they were (still the owner)", async () => {
		const scene = await installedScene();
		const { ctx } = siteOf(scene);
		const fs = depsOf(scene).fs;
		expect(ownEntry(fs, ctx.paths)?.nginx_map_owner).toBe(true);
		const include = join(scene.host.root, NGINX_MAP_INCLUDE);
		const drifted = '# hand edited: not the installer render\n';
		writeFileSync(include, drifted);
		const deps = depsOf(scene, {
			runRoot: (argv) => {
				scene.calls.push(['<root>', ...argv]);
				if (isMediaRules(argv)) return { exitCode: 0, output: '' };
				return { exitCode: 1, output: 'nginx: [emerg] something\n' };
			},
		});
		expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(
			`the previous ${NGINX_MAP_INCLUDE} is restored`,
		);
		expect(readFileSync(include, 'utf8')).toBe(drifted);
		expect(ownEntry(fs, ctx.paths)?.nginx_map_owner).toBe(true);
		expect(order(scene)).not.toContain(nginxReload(scene));
	});

	/** The map the ENGINE generates, serving `prefix` (never a hand-written line: RDA-596). */
	const mapText = (prefix: string) => {
		const generated = buildNginxMap();
		const own = `^/dedalo/${config.mediaDir}/${config.media.image.folder.replace(/^\/+|\/+$/g, '')}/`;
		expect(generated).toContain(own);
		return generated.replaceAll(own, `^/dedalo/${prefix}/`);
	};
	/** The same map as the releases up to 7.0.0-beta.10 wrote it: case-sensitive keys. */
	const beta10MapText = (prefix: string) => mapText(prefix).replaceAll('"~*', '"~');

	/** A sibling whose root map copy serves /dedalo/media/image/; the staged render serves `ours`. */
	function siblingPrefixScene(
		scene: Scene,
		ours: string,
		sibling = mapText('media/image'),
		staged = mapText(ours),
	): RefreshUnitsVerbDeps {
		plantStaleSibling(scene.host, 'other');
		const theirs = join(scene.host.root, nginxRuleCopies('other').map);
		mkdirSync(dirname(theirs), { recursive: true });
		writeFileSync(theirs, sibling);
		const staging = `/etc/nginx/dedalo/.stage-${INSTANCE}`;
		return depsOf(scene, {
			runRoot: (argv) => {
				scene.calls.push(['<root>', ...argv]);
				if (argv.includes(staging))
					writeFileSync(join(scene.host.root, staging, 'media_protection_map.conf'), staged);
				return { exitCode: 0, output: '' };
			},
		});
	}

	test("#13 (RCY-194): a staged map serving ANOTHER SVG prefix than a sibling's root copy is refused naming both — only the staging run, nothing written, the staging dir gone", async () => {
		const scene = await installedScene();
		const deps = siblingPrefixScene(scene, 'm2/image');
		const before = snapshot(scene.host);
		expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(
			"serves the SVG prefix /dedalo/m2/image/, instance other's /dedalo/media/image/",
		);
		expect(scene.calls).toHaveLength(1);
		expect(scene.calls[0]).toContain(`/etc/nginx/dedalo/.stage-${INSTANCE}`);
		expect(scene.calls[0]).not.toContain('--reload');
		// no site, no script, no bin/.release, no unit written (review C7a #20)
		expect(snapshot(scene.host)).toEqual(before);
		expect(existsSync(join(scene.host.root, `/etc/nginx/dedalo/.stage-${INSTANCE}`))).toBe(false);
	});

	test("#13 control: the staged map serving the sibling's prefix passes (staging run, then the in-place render)", async () => {
		const scene = await installedScene();
		const deps = siblingPrefixScene(scene, 'media/image');
		refreshUnitsVerb(INSTANCE, deps);
		const media = scene.calls.filter((call) => isMediaRules(call.slice(1)));
		expect(media).toHaveLength(2);
		expect(media[1]).toContain('--reload');
		expect(order(scene)).toContain('daemon-reload');
	});

	test('RDA-596: a sibling copy of an earlier release is judged by its prefix: the same passes, another is refused', async () => {
		const same = await installedScene();
		refreshUnitsVerb(
			INSTANCE,
			siblingPrefixScene(same, 'media/image', beta10MapText('media/image')),
		);
		expect(order(same)).toContain('daemon-reload');
		const another = await installedScene();
		expect(() =>
			refreshUnitsVerb(
				INSTANCE,
				siblingPrefixScene(another, 'media/image', beta10MapText('m2/image')),
			),
		).toThrow("serves the SVG prefix /dedalo/media/image/, instance other's /dedalo/m2/image/");
	});

	test('RDA-596: a map whose prefix cannot be read is refused by name, never passed', async () => {
		for (const [sibling, staged, named] of [
			['# no rule here\n', mapText('media/image'), "instance other's media map"],
			[mapText('media/image'), '# no rule here\n', "this instance's engine generates"],
		] as const) {
			const scene = await installedScene();
			const deps = siblingPrefixScene(scene, '', sibling, staged);
			const before = snapshot(scene.host);
			expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(named);
			expect(snapshot(scene.host)).toEqual(before);
		}
	});

	test('RCY-209: a LIVE holder of the host-wide web lock refuses the refresh before any write; a dead one is reclaimed', async () => {
		const scene = await installedScene();
		const holder = Bun.spawn(['/bin/sleep', '30']);
		try {
			const lock = join(scene.host.root, WEB_LOCK_DIR, 'install.lock');
			mkdirSync(dirname(lock), { recursive: true });
			const plant = (pid: number) =>
				writeFileSync(
					lock,
					`${JSON.stringify({ pid, host: hostname(), started_at: 'x', mode: 'fresh' })}\n`,
				);
			plant(holder.pid);
			const before = snapshot(scene.host);
			expect(() => refreshUnitsVerb(INSTANCE, depsOf(scene))).toThrow(
				`another install holds the host-wide web lock (pid ${holder.pid}, since x) — nothing was re-rendered`,
			);
			expect(snapshot(scene.host)).toEqual(before);
			expect(scene.calls).toEqual([]);
			holder.kill();
			await holder.exited;
			plant(holder.pid);
			refreshUnitsVerb(INSTANCE, depsOf(scene));
			expect(existsSync(lock)).toBe(false);
		} finally {
			holder.kill();
		}
	});
});

describe('owner ruling E4 (RCY-060): --refresh-units converts a pre-E4 Apache install to its own backend', () => {
	const BACKEND_USER = `dw_${INSTANCE}`;
	const RULES = `/etc/apache2/dedalo/${INSTANCE}`;
	const UNIT = `dedalo-web@${INSTANCE}.service`;
	const BACKEND_FILES = [
		`${RULES}/backend.conf`,
		`${RULES}/frontend_secret.conf`,
		`${RULES}/backend_secret.conf`,
		`/etc/systemd/system/${UNIT}.d/10-dedalo-install.conf`,
	];

	/**
	 * A completed Apache install turned back into a pre-E4 one: no backend files, no
	 * port in the record or the registry, a site of an earlier release, and — when
	 * `member` — a record saying the installer put the host's account in the group.
	 */
	async function preE4Scene(
		member: boolean,
		variant: HostVariant = APACHE_VARIANT,
	): Promise<Scene> {
		const scene = await installedScene(variant);
		const root = scene.host.root;
		for (const path of BACKEND_FILES) rmSync(join(root, path), { force: true });
		const stateFile = join(root, `/var/lib/dedalo-install/${INSTANCE}`, STATE_FILE);
		const state = JSON.parse(readFileSync(stateFile, 'utf8'));
		// a pre-E4 record names no backend port (JSON.stringify drops the undefined key)
		state.preflight.host.facts.web.backendPort = undefined;
		// …and its web step was frozen for another site: one that proxies to no backend
		state.preflight.host.commands_digest.host_web_site = 'f'.repeat(64);
		state.created.host.web_group_member = member;
		// …nor anything of the backend this install's E4 run made (a pre-E4 record never did)
		state.created.host.web_backend_user = undefined;
		state.created.host.web_backend_port_label = undefined;
		state.created.host.selinux_fcontexts = (state.created.host.selinux_fcontexts ?? []).filter(
			(spec: string) => !spec.includes('dedalo-web-'),
		);
		writeFileSync(stateFile, JSON.stringify(state));
		const fs = depsOf(scene).fs;
		const ctx = recordedPlanContext(INSTANCE, { ...depsOf(scene), source: scene.stage });
		updateEntry(fs, ctx.paths, { web_backend_port: undefined });
		const site = join(root, sitePath(ctx));
		const [stampLine, ...body] = readFileSync(site, 'utf8').split('\n');
		writeFileSync(site, [stampLine, "# an earlier release's render", ...body].join('\n'));
		return scene;
	}

	/** runRoot: dw_<i> absent until useradd made it; `id -Gn` answers the instance group. */
	function convertingDeps(scene: Scene, over: Partial<RefreshUnitsVerbDeps> = {}) {
		let made = false;
		return depsOf(scene, {
			runRoot: (argv) => {
				scene.calls.push(['<root>', ...argv]);
				if (argv[0]?.endsWith('/useradd')) made = true;
				if (argv[0]?.endsWith('/getent') && argv[2] === BACKEND_USER)
					return { exitCode: made ? 0 : 2, output: '' };
				if (argv[0]?.endsWith('/id') && argv[1] === '-Gn')
					return { exitCode: 0, output: `ded_${INSTANCE}\n` };
				// the backend unit is not running before the conversion
				if (argv.includes('is-active') && argv.includes(UNIT)) return { exitCode: 3, output: '' };
				// RCZ-037: so its RuntimeDirectory (the configuration's DefaultRuntimeDir) is
				// absent, and a root-side test answers as httpd does there — a syntax error
				if (argv[1] === '-t' && argv[2] === '-f' && argv[3]?.endsWith('/backend.conf'))
					return {
						exitCode: 1,
						output:
							'DefaultRuntimeDir must be a valid directory, absolute or relative to ServerRoot',
					};
				return { exitCode: 0, output: '' };
			},
			...over,
		});
	}

	const lines = (scene: Scene) => scene.calls.map((call) => call.join(' '));

	/** The backend's configuration test, failing (logged as a root call); null for any other argv. */
	function backendTestFails(scene: Scene, argv: readonly string[]) {
		if (argv[0] !== '/usr/sbin/apache2' || argv[1] !== '-t') return null;
		scene.calls.push(['<root>', ...argv]);
		return { exitCode: 1, output: 'AH00526: Syntax error' };
	}

	test('converted: dw_<i>, the port claimed, backend files, enabled + started (the unit tests its configuration — RCZ-037), the site proxies, the recorded membership left', async () => {
		const scene = await preE4Scene(true);
		const report = refreshUnitsVerb(INSTANCE, convertingDeps(scene));
		const root = scene.host.root;
		const order = lines(scene);
		const useradd = order.findIndex(
			(line) => line.includes(`/useradd `) && line.endsWith(BACKEND_USER),
		);
		// RCZ-037: a stopped backend is never tested as root (its runtime dir is absent:
		// convertingDeps answers that test as httpd does) — the unit's ExecStartPre tests it
		expect(order).not.toContain(`<root> /usr/sbin/apache2 -t -f ${RULES}/backend.conf`);
		// RCZ-120: the report names the copies' dir and the backend that serves them — no nginx
		const said = refreshUnitsLines(report).join('\n');
		expect(said).toContain(
			`copied    the media rules into ${RULES} (validated), served by ${UNIT.replace(/\.service$/, '')}:`,
		);
		expect(said).not.toContain('nginx');
		const enable = order.indexOf(`enable ${UNIT}`);
		const restart = order.indexOf(`restart ${UNIT}`);
		const gpasswd = order.indexOf(`<root> /usr/bin/gpasswd -d www-data ded_${INSTANCE}`);
		expect(useradd).toBeGreaterThan(-1);
		expect(enable).toBeGreaterThan(useradd);
		expect(restart).toBeGreaterThan(enable);
		// the host's account leaves the group only once the host's Apache SERVES the
		// proxying site — after its reload, never before (review E4 #8)
		const hostReload = order.indexOf('reload apache2', restart);
		expect(hostReload).toBeGreaterThan(restart);
		expect(gpasswd).toBeGreaterThan(hostReload);
		// second review #6: workers keep the groups they were forked with — one more reload
		// AFTER the removal leaves none holding the instance group
		expect(order.indexOf('reload apache2', gpasswd)).toBeGreaterThan(gpasswd);
		for (const path of BACKEND_FILES) expect(existsSync(join(root, path)), path).toBe(true);
		const ctx = recordedPlanContext(INSTANCE, { ...depsOf(scene), source: scene.stage });
		expect(ctx.facts.web.backendPort).toBe(648);
		expect(ownEntry(depsOf(scene).fs, ctx.paths)?.web_backend_port).toBe(648);
		expect(readFileSync(join(root, sitePath(ctx)), 'utf8')).toContain(
			'ProxyPass / http://127.0.0.1:648/',
		);
		const state = JSON.parse(
			readFileSync(join(root, `/var/lib/dedalo-install/${INSTANCE}`, STATE_FILE), 'utf8'),
		);
		expect(state.created.host.web_group_member).toBe(false);
		expect(report.backend).toContain('127.0.0.1:648');
		expect(report.group).toContain('left');
		// a second run: nothing of the backend moves (running, every file its render)
		scene.calls.length = 0;
		const again = refreshUnitsVerb(INSTANCE, depsOf(scene));
		expect(again.backend).toBeNull();
		expect(
			lines(scene).filter((line) => line.includes(UNIT) && !line.includes('is-active')),
		).toEqual([]);
	});

	test('RDA-086: converted, then a live --abort and its --resume: the instance is served by its own backend again', async () => {
		const scene = await preE4Scene(false);
		refreshUnitsVerb(INSTANCE, convertingDeps(scene));
		const resumed = await abortThenResume(scene, APACHE_VARIANT);
		expect(resumed.outcome.message).toBeNull();
		expect(resumed.outcome.result).toBe('complete');
		expect(existsSync(join(scene.host.root, `${RULES}/backend.conf`))).toBe(true);
	});

	/** A converged E4 instance: every file its render, the backend running, the log empty. */
	async function convergedScene(variant: HostVariant = APACHE_VARIANT): Promise<Scene> {
		const scene = await installedScene(variant);
		refreshUnitsVerb(INSTANCE, depsOf(scene));
		scene.calls.length = 0;
		return scene;
	}

	/** The reloads and restarts of a run (systemctl), in order. */
	const moves = (scene: Scene) =>
		lines(scene).filter((line) => /^(reload|restart|daemon-reload)\b/.test(line));

	/** The registry's owed reloads. */
	function owedOf(scene: Scene): unknown {
		const ctx = recordedPlanContext(INSTANCE, { ...depsOf(scene), source: scene.stage });
		return ownEntry(depsOf(scene).fs, ctx.paths)?.reload_owed;
	}

	/** depsOf whose systemctl dies (as a killed run) at the first `<verb> <unit>`; the rest is logged. */
	function dyingAt(scene: Scene, what: string, over: Partial<RefreshUnitsVerbDeps> = {}) {
		return depsOf(scene, {
			systemctl: (argv) => {
				scene.calls.push([...argv]);
				if (argv.join(' ') === what) throw new Error('killed');
			},
			...over,
		});
	}

	test('RDA-275: a lost proxy secret is written again and the HOST Apache reloads after the backend — its site only includes it', async () => {
		const scene = await convergedScene();
		rmSync(join(scene.host.root, `${RULES}/frontend_secret.conf`));
		const report = refreshUnitsVerb(INSTANCE, depsOf(scene));
		expect(report.site).toBeNull();
		const order = moves(scene);
		expect(order.indexOf(`reload ${UNIT}`)).toBeGreaterThan(-1);
		expect(order.indexOf('reload apache2')).toBeGreaterThan(order.indexOf(`reload ${UNIT}`));
		const tested = lines(scene).findIndex((line) => /^<root> \S+ configtest$/.test(line));
		expect(tested).toBeGreaterThan(-1);
		expect(lines(scene).indexOf('reload apache2')).toBeGreaterThan(tested);
		expect(report.next).toContain('; apache2 reloaded');
		expect(owedOf(scene)).toBeUndefined();
		// control: converged again, the next run touches neither
		scene.calls.length = 0;
		refreshUnitsVerb(INSTANCE, depsOf(scene));
		expect(moves(scene)).toEqual(['daemon-reload']);
	});

	test('RDA-342: a refresh that stops between its writes and a reload is finished by the next one, though every byte is in place', async () => {
		const gate = await convergedScene();
		const ctx = recordedPlanContext(INSTANCE, { ...depsOf(gate), source: gate.stage });
		const copy = ruleCopyFiles(ctx)[0] as string;
		const newRules = (scene: Scene): RefreshUnitsVerbDeps['runRoot'] => {
			const base = depsOf(scene).runRoot;
			return (argv) => {
				if (isMediaRules(argv)) writeFileSync(join(scene.host.root, copy), '# the gate, on\n');
				return base(argv);
			};
		};
		// the media gate's copy moved; the run is KILLED at the backend's reload — no undo ran:
		// the registry holds what the run had recorded, the files what it had written
		const registry = join(gate.host.root, ctx.paths.registry);
		let killed = { registry: '', copy: '' };
		const dying = dyingAt(gate, `reload ${UNIT}`, { runRoot: newRules(gate) });
		expect(() =>
			refreshUnitsVerb(INSTANCE, {
				...dying,
				systemctl: (argv) => {
					if (argv.join(' ') === `reload ${UNIT}`)
						killed = {
							registry: readFileSync(registry, 'utf8'),
							copy: readFileSync(join(gate.host.root, copy), 'utf8'),
						};
					dying.systemctl(argv);
				},
			}),
		).toThrow('killed');
		writeFileSync(registry, killed.registry);
		writeFileSync(join(gate.host.root, copy), killed.copy);
		gate.calls.length = 0;
		refreshUnitsVerb(INSTANCE, depsOf(gate, { runRoot: newRules(gate) }));
		expect(moves(gate)).toContain(`reload ${UNIT}`);
		expect(owedOf(gate)).toBeUndefined();

		// the drop-in moved and the run was killed before the restart: daemon-reload + restart
		const unit = await convergedScene();
		const unitRegistry = join(unit.host.root, ctx.paths.registry);
		const dropin = join(unit.host.root, `/etc/systemd/system/${UNIT}.d/10-dedalo-install.conf`);
		const rendered = readFileSync(dropin, 'utf8');
		writeFileSync(dropin, "# an earlier release's\n");
		let recorded = '';
		const stopped = dyingAt(unit, `restart ${UNIT}`);
		expect(() =>
			refreshUnitsVerb(INSTANCE, {
				...stopped,
				systemctl: (argv) => {
					if (argv[0] === 'restart') recorded = readFileSync(unitRegistry, 'utf8');
					stopped.systemctl(argv);
				},
			}),
		).toThrow('killed');
		writeFileSync(unitRegistry, recorded);
		writeFileSync(dropin, rendered);
		unit.calls.length = 0;
		refreshUnitsVerb(INSTANCE, depsOf(unit));
		expect(moves(unit).slice(0, 2)).toEqual(['daemon-reload', `restart ${UNIT}`]);

		// the host's site written, its reload FAILED: the next run tests and reloads it
		const site = await convergedScene();
		const path = join(site.host.root, sitePath(ctx));
		const [stampLine, ...body] = readFileSync(path, 'utf8').split('\n');
		writeFileSync(path, [stampLine, "# an earlier release's render", ...body].join('\n'));
		expect(() => refreshUnitsVerb(INSTANCE, dyingAt(site, 'reload apache2'))).toThrow('killed');
		site.calls.length = 0;
		const finished = refreshUnitsVerb(INSTANCE, depsOf(site));
		expect(finished.site).toBeNull();
		expect(moves(site)).toContain('reload apache2');
		expect(owedOf(site)).toBeUndefined();
	});

	test('RDA-342: an owed host reload whose configuration test fails says the server was NOT reloaded, and stays owed', async () => {
		const scene = await convergedScene();
		rmSync(join(scene.host.root, `${RULES}/frontend_secret.conf`));
		const base = depsOf(scene).runRoot;
		expect(() =>
			refreshUnitsVerb(
				INSTANCE,
				depsOf(scene, {
					runRoot: (argv) =>
						argv[1] === 'configtest' ? { exitCode: 1, output: 'AH00526' } : base(argv),
				}),
			),
		).toThrow(/was not reloaded and still runs the configuration it loaded before/);
		expect(owedOf(scene)).toEqual(['web']);
	});

	/** The install record's `created` (the --abort's account of what the refreshes made). */
	function createdOf(scene: Scene) {
		const stateFile = join(scene.host.root, `/var/lib/dedalo-install/${INSTANCE}`, STATE_FILE);
		return JSON.parse(readFileSync(stateFile, 'utf8')).created.host;
	}

	test('second review #1a: the conversion RECORDS the account it creates, and --abort removes it; one that was already there stays', async () => {
		const scene = await preE4Scene(false);
		refreshUnitsVerb(INSTANCE, convertingDeps(scene));
		expect(createdOf(scene).web_backend_user).toBe(true);
		const plan = productionPlan(APACHE_VARIANT).plan;
		const abort = await runHost(scene.host, laterRequest('abort', plan, `dedalo_${INSTANCE}`));
		expect(abort.outcome.result).toBe('aborted');
		expect(loggedCommands(scene.host.root)).toContain(`/usr/sbin/userdel ${BACKEND_USER}`);
		// control: dw_<i> existed before the conversion (right group) — never recorded, never removed
		const kept = await preE4Scene(false);
		const converting = convertingDeps(kept);
		refreshUnitsVerb(INSTANCE, {
			...converting,
			runRoot: (argv) => {
				if (!argv[0]?.endsWith('/getent') || argv[2] !== BACKEND_USER)
					return converting.runRoot(argv);
				kept.calls.push(['<root>', ...argv]);
				return { exitCode: 0, output: '' };
			},
		});
		expect(lines(kept).filter((line) => line.includes('/useradd '))).toEqual([]);
		expect(createdOf(kept).web_backend_user).not.toBe(true);
		await runHost(kept.host, laterRequest('abort', plan, `dedalo_${INSTANCE}`));
		expect(
			loggedCommands(kept.host.root).filter((line) => line.includes(`userdel ${BACKEND_USER}`)),
		).toEqual([]);
	});

	test('second review #1b: RHEL — the conversion re-loads the module, then labels the port and the runtime dir, before the backend starts; the record carries both', async () => {
		const el: HostVariant = { os: 'el10', web: 'apache', tls: SCENE_VARIANT.tls };
		const scene = await preE4Scene(false, el);
		refreshUnitsVerb(INSTANCE, convertingDeps(scene));
		const order = lines(scene);
		const load = order.findIndex((line) =>
			/ \/usr\/sbin\/semodule -X 400 -i \S+dedalo_engine\.cil$/.test(line),
		);
		const port = order.indexOf('<root> /usr/sbin/semanage port -a -t dedalo_web_port_t -p tcp 648');
		const fcontext = order.findIndex(
			(line) =>
				line.startsWith('<root> /usr/sbin/semanage fcontext -a -t httpd_var_run_t ') &&
				line.includes(`dedalo-web-${INSTANCE}`),
		);
		const start = order.indexOf(`restart ${UNIT}`);
		expect(load).toBeGreaterThan(-1);
		expect(port).toBeGreaterThan(load);
		expect(fcontext).toBeGreaterThan(load);
		expect(start).toBeGreaterThan(Math.max(port, fcontext));
		const created = createdOf(scene);
		expect(created.web_backend_port_label).toBe(true);
		expect(
			created.selinux_fcontexts.some((spec: string) => spec.includes(`dedalo-web-${INSTANCE}`)),
		).toBe(true);
	});

	test('second review #3: RHEL — a FAILED module load is retried by the next refresh (the file is not taken as proof of the load)', async () => {
		const el: HostVariant = { os: 'el10', web: 'apache', tls: SCENE_VARIANT.tls };
		const scene = await preE4Scene(false, el);
		refreshUnitsVerb(INSTANCE, convertingDeps(scene));
		// labels in place from now on; this release's module moves
		const labelled = (fail: boolean) =>
			convertingDeps(scene, {
				runRoot: (argv) => {
					const line = argv.join(' ');
					if (line.endsWith('semanage port -l -C'))
						return { exitCode: 0, output: 'dedalo_web_port_t tcp 648\n' };
					if (line.endsWith('semanage fcontext -l -C'))
						return {
							exitCode: 0,
							output: `/run/dedalo-web-${INSTANCE}(/.*)? all files system_u:object_r:httpd_var_run_t:s0\n`,
						};
					if (argv[0]?.endsWith('/semodule')) {
						scene.calls.push(['<root>', ...argv]);
						// the LOAD fails (`semodule -l` lists no dedalo_engine: the earlier load failed too)
						const loading = argv[1] === '-X';
						return {
							exitCode: fail && loading ? 1 : 0,
							output: fail && loading ? 'libsemanage: could not get the lock' : '',
						};
					}
					if (argv[0]?.endsWith('/getent')) return { exitCode: 0, output: '' };
					return convertingDeps(scene).runRoot(argv);
				},
			});
		const tpl = join(scene.stage, 'deploy/selinux/dedalo_engine.cil.tpl');
		writeFileSync(tpl, `${readFileSync(tpl, 'utf8')}; a later release's rule\n`);
		scene.calls.length = 0;
		expect(() => refreshUnitsVerb(INSTANCE, labelled(true))).toThrow(
			/dedalo_engine SELinux module FAILED/,
		);
		scene.calls.length = 0;
		refreshUnitsVerb(INSTANCE, labelled(false));
		expect(lines(scene).some((line) => line.includes('/usr/sbin/semodule -X 400 -i'))).toBe(true);
	});

	test("second review #2/#4: a step-1 refusal (dw_<i> with a foreign group) puts the hook's untested rule copies back", async () => {
		const scene = await preE4Scene(true);
		const ctx = recordedPlanContext(INSTANCE, { ...depsOf(scene), source: scene.stage });
		const copyPaths = ruleCopyFiles(ctx).map((path) => join(scene.host.root, path));
		const copiesBefore = copyPaths.map((path) => readFileSync(path, 'utf8'));
		const deps = depsOf(scene, {
			runRoot: (argv) => {
				scene.calls.push(['<root>', ...argv]);
				if (isMediaRules(argv))
					for (const path of copyPaths) writeFileSync(path, '# a copy nothing tested\n');
				if (argv[0]?.endsWith('/id') && argv[1] === '-Gn')
					return { exitCode: 0, output: `ded_${INSTANCE} www-data\n` };
				return { exitCode: 0, output: '' };
			},
		});
		expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(/its groups are ded_demo, www-data/);
		expect(copyPaths.map((path) => readFileSync(path, 'utf8'))).toEqual(copiesBefore);
		for (const path of BACKEND_FILES)
			expect(existsSync(join(scene.host.root, path as string)), path).toBe(false);
	});

	test('review E4 #1: a kernel that lets any account bind the backend port refuses the refresh before anything is written', async () => {
		const scene = await preE4Scene(true);
		writeFileSync(join(scene.host.root, '/proc/sys/net/ipv4/ip_unprivileged_port_start'), '0\n');
		const ctx = recordedPlanContext(INSTANCE, { ...depsOf(scene), source: scene.stage });
		const siteBefore = readFileSync(join(scene.host.root, sitePath(ctx)), 'utf8');
		expect(() => refreshUnitsVerb(INSTANCE, convertingDeps(scene))).toThrow(
			/net\.ipv4\.ip_unprivileged_port_start is 0: any local account could bind 127\.0\.0\.1:648/,
		);
		for (const path of BACKEND_FILES)
			expect(existsSync(join(scene.host.root, path as string)), path).toBe(false);
		expect(readFileSync(join(scene.host.root, sitePath(ctx)), 'utf8')).toBe(siteBefore);
		expect(lines(scene).filter((line) => /useradd|gpasswd|enable /.test(line))).toEqual([]);
	});

	test("review E4 #2: the conversion never takes a port another instance's registry entry names", async () => {
		const scene = await preE4Scene(true);
		const fs = depsOf(scene).fs;
		fs.write(
			'/var/lib/dedalo-install/instances/other.json',
			`${JSON.stringify({ instance: 'other', web_backend_port: 648 })}\n`,
			0o644,
			'root',
			'root',
		);
		const report = refreshUnitsVerb(INSTANCE, convertingDeps(scene));
		expect(report.backend).toContain('127.0.0.1:649');
		const ctx = recordedPlanContext(INSTANCE, { ...depsOf(scene), source: scene.stage });
		expect(ownEntry(fs, ctx.paths)?.web_backend_port).toBe(649);
	});

	test('a membership the installer did NOT add is never removed — said, with the command', async () => {
		const scene = await preE4Scene(false);
		const report = refreshUnitsVerb(INSTANCE, convertingDeps(scene));
		expect(lines(scene).filter((line) => line.includes('gpasswd'))).toEqual([]);
		expect(report.group).toContain(`gpasswd -d www-data ded_${INSTANCE}`);
		expect(report.group).toContain('stays in');
	});

	test('a failed backend configuration test: the verb refuses, the backend files go back (absent), the site and the group untouched', async () => {
		const scene = await preE4Scene(true);
		const ctx = recordedPlanContext(INSTANCE, { ...depsOf(scene), source: scene.stage });
		const site = join(scene.host.root, sitePath(ctx));
		const siteBefore = readFileSync(site, 'utf8');
		// the rule copies as they were, and the verb's script really rendering new ones
		// (on Apache it only copies — no test, no restore of its own)
		const copyPaths = ruleCopyFiles(ctx).map((path) => join(scene.host.root, path));
		expect(copyPaths.length).toBeGreaterThan(0);
		const copiesBefore = copyPaths.map((path) => readFileSync(path, 'utf8'));
		const failing = convertingDeps(scene);
		const deps = {
			...failing,
			runRoot: (argv: readonly string[]) => {
				if (isMediaRules(argv))
					for (const path of copyPaths) writeFileSync(path, '# a copy the backend refuses\n');
				return backendTestFails(scene, argv) ?? failing.runRoot(argv);
			},
			// RCZ-037: a stopped backend is tested by its unit (ExecStartPre) — a failed test
			// fails the start, which systemctl reports as a non-zero exit (the CLI's refusal)
			systemctl: (argv: readonly string[]) => {
				failing.systemctl(argv);
				if (argv[0] === 'restart' && argv[1] === UNIT)
					hostRefuse('install.step_failed', `systemctl ${argv.join(' ')} exited 1`);
			},
		};
		expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(/systemctl restart .* exited 1/);
		for (const path of [BACKEND_FILES[0], BACKEND_FILES[3]] as string[])
			expect(existsSync(join(scene.host.root, path)), path).toBe(false);
		// review E4 #3/#4: the untested copies never stay
		expect(copyPaths.map((path) => readFileSync(path, 'utf8'))).toEqual(copiesBefore);
		expect(readFileSync(site, 'utf8')).toBe(siteBefore);
		expect(lines(scene).filter((line) => line.includes('gpasswd'))).toEqual([]);
		// the backend this refresh made is stopped and disabled again
		expect(lines(scene)).toContain(`<root> /usr/bin/systemctl disable --now ${UNIT}`);
	});

	test('review E4 #5: a held-back dedalo-web@ template of an EARLIER release runs as it is — no refusal; refused only when absent', async () => {
		const scene = await preE4Scene(true);
		refreshUnitsVerb(INSTANCE, convertingDeps(scene));
		// a stale sibling holds every shipped template back; dedalo-web@ is an earlier release's
		plantStaleSibling(scene.host, 'other');
		const older = plantEarlierShipped(scene.host, scene.stage, 'dedalo-web@.service');
		const template = join(scene.host.root, '/etc/systemd/system/dedalo-web@.service');
		const conf = join(scene.host.root, BACKEND_FILES[0] as string);
		writeFileSync(conf, `${readFileSync(conf, 'utf8')}# moved\n`); // a refresh with work to do
		scene.calls.length = 0;
		const report = refreshUnitsVerb(INSTANCE, depsOf(scene));
		expect(report.backend).toContain('127.0.0.1:648');
		expect(readFileSync(template, 'utf8')).toBe(older); // held back, run as it is
		// control: an ABSENT template is written even with the sibling stale (nothing held back)
		rmSync(template);
		const again = refreshUnitsVerb(INSTANCE, depsOf(scene));
		expect(again.written).toContain('/etc/systemd/system/dedalo-web@.service');
		expect(readFileSync(template, 'utf8')).not.toBe(older);
	});

	test('review E4 #12: a RUNNING backend whose reload fails is put back AND restarted on its restored configuration; RDA-770: one the refresh never reached is not', async () => {
		const scene = await preE4Scene(true);
		refreshUnitsVerb(INSTANCE, convertingDeps(scene));
		const conf = join(scene.host.root, BACKEND_FILES[0] as string);
		const edited = `${readFileSync(conf, 'utf8')}# an operator's line\n`;
		writeFileSync(conf, edited);
		scene.calls.length = 0;
		const running = depsOf(scene);
		const deps = {
			...running,
			systemctl: (argv: readonly string[]) => {
				running.systemctl(argv);
				if (argv[0] === 'reload' && argv[1] === UNIT)
					hostRefuse('install.step_failed', `systemctl ${argv.join(' ')} exited 1`);
			},
		};
		expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(/systemctl reload .* exited 1/);
		expect(readFileSync(conf, 'utf8')).toBe(edited);
		const order = lines(scene);
		const reload = order.indexOf(`reload ${UNIT}`);
		const restart = order.indexOf(`<root> /usr/bin/systemctl restart ${UNIT}`);
		expect(reload).toBeGreaterThan(-1);
		expect(restart).toBeGreaterThan(reload);
		expect(order.slice(restart - 2, restart)).toEqual([
			'<root> /usr/bin/systemctl daemon-reload',
			`<root> /usr/bin/systemctl reset-failed ${UNIT}`,
		]);
		expect(order).not.toContain(`<root> /usr/bin/systemctl disable --now ${UNIT}`);

		// RDA-770: refused before the unit was signalled (its account, its configuration test):
		// the files are put back and the backend, still serving them, keeps its requests.
		for (const [refuse, sentence] of [
			[(argv: readonly string[]) => backendTestFails(scene, argv), /configuration test FAILED/],
			[
				(argv: readonly string[]) =>
					argv[0]?.endsWith('/id') ? { exitCode: 0, output: 'other_group\n' } : null,
				/ONLY group/,
			],
		] as const) {
			scene.calls.length = 0;
			expect(() =>
				refreshUnitsVerb(INSTANCE, {
					...running,
					runRoot: (argv: readonly string[]) => refuse(argv) ?? running.runRoot(argv),
				}),
			).toThrow(sentence);
			expect(readFileSync(conf, 'utf8')).toBe(edited);
			const touched = lines(scene).filter((line) => line.endsWith(UNIT));
			expect(touched.filter((line) => /\b(restart|reload|stop|disable)\b/.test(line))).toEqual([]);
			expect(touched.some((line) => line.includes('is-active'))).toBe(true);
		}
	});
});

// RCZ-038: the host-wide dedalo_engine module is judged by the shipped-render ledger
// (deploy/selinux/shipped_digests.json) and refreshed on EVERY web server — never only on an
// Apache backend conversion. An earlier release's module is upgraded; any other is refused.
describe('RCZ-038: --refresh-units and the SELinux module, on every web server', () => {
	const MODULE = '/var/lib/dedalo-install/selinux/dedalo_engine.cil';
	const STAGED = '/var/lib/dedalo-install/selinux/staged/dedalo_engine.cil';
	const lines = (scene: Scene) => scene.calls.map((call) => call.join(' '));
	const EL_NGINX: HostVariant = { os: 'el10', web: 'nginx', tls: SCENE_VARIANT.tls };
	const earlierRender = (): string => {
		const run = Bun.spawnSync([
			'git',
			'-C',
			REPO_ROOT,
			'show',
			'59a96b9058:deploy/selinux/dedalo_engine.cil.tpl',
		]);
		if (run.exitCode !== 0) throw new Error(run.stderr.toString());
		return run.stdout.toString().replace('@@STAMP@@', 'dedalo-install');
	};
	/**
	 * runRoot: the module listed as loaded; every semodule call logged. `load` answers the
	 * `semodule -i` (exit 0 by default); it may throw, which is a run killed mid-load.
	 */
	const loadedDeps = (
		scene: Scene,
		load: () => { exitCode: number; output: string } = () => ({ exitCode: 0, output: '' }),
	) =>
		depsOf(scene, {
			runRoot: (argv) => {
				scene.calls.push(['<root>', ...argv]);
				if (argv[0]?.endsWith('/semodule') && argv[1] === '-l')
					return { exitCode: 0, output: 'dedalo_engine\n' };
				if (argv[0]?.endsWith('/semodule') && argv.includes('-i')) return load();
				return { exitCode: 0, output: '' };
			},
		});

	test("nginx (EL): an EARLIER release's loaded module is upgraded to this release's render and loaded", async () => {
		const scene = await installedScene(EL_NGINX);
		const path = join(scene.host.root, MODULE);
		const earlier = earlierRender();
		writeFileSync(path, earlier);
		scene.calls.length = 0;
		refreshUnitsVerb(INSTANCE, loadedDeps(scene));
		const current = readFileSync(join(scene.stage, 'deploy/selinux/dedalo_engine.cil.tpl'), 'utf8');
		expect(readFileSync(path, 'utf8')).toBe(current.replace('@@STAMP@@', 'dedalo-install'));
		const order = lines(scene);
		expect(order).toContain(`<root> /usr/sbin/semodule -X 400 -i ${STAGED}`);
		expect(existsSync(join(scene.host.root, STAGED)), 'the staged render left').toBe(false);
		// a second run: the render is current — nothing loaded again
		scene.calls.length = 0;
		refreshUnitsVerb(INSTANCE, loadedDeps(scene));
		expect(lines(scene).filter((line) => line.includes('semodule -X 400 -i'))).toEqual([]);
	});

	// review S2 #1: the record is the proof of the load — written only after it succeeded
	test('nginx (EL): a load that FAILS keeps the earlier record; the next refresh loads again', async () => {
		const scene = await installedScene(EL_NGINX);
		const path = join(scene.host.root, MODULE);
		const earlier = earlierRender();
		writeFileSync(path, earlier);
		scene.calls.length = 0;
		expect(() =>
			refreshUnitsVerb(
				INSTANCE,
				loadedDeps(scene, () => ({ exitCode: 1, output: 'Failed to resolve typeattributeset' })),
			),
		).toThrow(/loading the dedalo_engine SELinux module FAILED/);
		expect(readFileSync(path, 'utf8')).toBe(earlier);
		scene.calls.length = 0;
		refreshUnitsVerb(INSTANCE, loadedDeps(scene));
		expect(lines(scene)).toContain(`<root> /usr/sbin/semodule -X 400 -i ${STAGED}`);
		expect(readFileSync(path, 'utf8')).not.toBe(earlier);
	});

	test('nginx (EL): a run KILLED mid-load keeps the earlier record; the next refresh loads again', async () => {
		const scene = await installedScene(EL_NGINX);
		const path = join(scene.host.root, MODULE);
		const earlier = earlierRender();
		writeFileSync(path, earlier);
		scene.calls.length = 0;
		expect(() =>
			refreshUnitsVerb(
				INSTANCE,
				loadedDeps(scene, () => {
					throw new Error('killed');
				}),
			),
		).toThrow('killed');
		expect(readFileSync(path, 'utf8')).toBe(earlier);
		scene.calls.length = 0;
		refreshUnitsVerb(INSTANCE, loadedDeps(scene));
		expect(lines(scene)).toContain(`<root> /usr/sbin/semodule -X 400 -i ${STAGED}`);
	});

	test('nginx (EL): killed after the load and before its record: the staged render is the evidence, never `fileless`', async () => {
		const scene = await installedScene(EL_NGINX);
		const current = readFileSync(
			join(scene.stage, 'deploy/selinux/dedalo_engine.cil.tpl'),
			'utf8',
		).replace('@@STAMP@@', 'dedalo-install');
		rmSync(join(scene.host.root, MODULE));
		mkdirSync(dirname(join(scene.host.root, STAGED)), { recursive: true });
		writeFileSync(join(scene.host.root, STAGED), current);
		scene.calls.length = 0;
		refreshUnitsVerb(INSTANCE, loadedDeps(scene));
		expect(lines(scene).filter((line) => line.includes('semodule -X 400 -i'))).toEqual([]);
		expect(lines(scene).filter((line) => line.includes('semodule -l'))).toHaveLength(1);
	});

	// review S3 #9: the judge runs first, the LOAD only once every other refusal passed — a
	// refusal that says "nothing was re-rendered" never follows a host-wide module upgrade
	test('nginx (EL): a refusal under the web lock (a live holder) loads no module and keeps the earlier record', async () => {
		const scene = await installedScene(EL_NGINX);
		const path = join(scene.host.root, MODULE);
		const earlier = earlierRender();
		writeFileSync(path, earlier);
		const holder = Bun.spawn(['/bin/sleep', '30']);
		try {
			const lock = join(scene.host.root, WEB_LOCK_DIR, 'install.lock');
			mkdirSync(dirname(lock), { recursive: true });
			writeFileSync(
				lock,
				`${JSON.stringify({ pid: holder.pid, host: hostname(), started_at: 'x', mode: 'fresh' })}\n`,
			);
			scene.calls.length = 0;
			expect(() => refreshUnitsVerb(INSTANCE, loadedDeps(scene))).toThrow(
				/nothing was re-rendered/,
			);
			expect(lines(scene).filter((line) => line.includes('semodule -X 400 -i'))).toEqual([]);
			expect(readFileSync(path, 'utf8')).toBe(earlier);
			expect(existsSync(join(scene.host.root, STAGED))).toBe(false);
		} finally {
			holder.kill();
			await holder.exited;
		}
	});

	// RDA-298: the judgements that come after the lock — the media prefix, the rule copy, an
	// existing backend account — are refusals too: none may follow a host-wide module upgrade
	test('EL: a refused media rule copy, or a refused backend account, loads no module; a load is said', async () => {
		for (const [variant, refuses, sentence] of [
			[EL_NGINX, isMediaRules, /FAILED/],
			[
				{ ...EL_NGINX, web: 'apache' } as HostVariant,
				(argv: readonly string[]) => argv[0]?.endsWith('/id') === true,
				/has? ?.*ONLY group/,
			],
		] as const) {
			const scene = await installedScene(variant);
			const path = join(scene.host.root, MODULE);
			writeFileSync(path, earlierRender());
			const base = loadedDeps(scene).runRoot;
			const refusing = (on: boolean) => ({
				...loadedDeps(scene),
				lockNotes: scene.notes,
				runRoot: (argv: readonly string[]) => {
					if (!refuses(argv)) return base(argv);
					base(argv);
					if (on) return { exitCode: isMediaRules(argv) ? 1 : 0, output: 'other_group\n' };
					return { exitCode: 0, output: `ded_${INSTANCE}\n` };
				},
			});
			expect(() => refreshUnitsVerb(INSTANCE, refusing(true))).toThrow(sentence);
			expect(lines(scene).filter((line) => line.includes('semodule -X 400 -i'))).toEqual([]);
			expect(scene.said).toEqual([]);
			refreshUnitsVerb(INSTANCE, refusing(false));
			expect(lines(scene).some((line) => line.includes('semodule -X 400 -i'))).toBe(true);
			expect(scene.said.join('\n')).toContain('SELinux module dedalo_engine is now');
		}
	});

	// review S3 #11: an unreadable listing is never read as "none loaded"
	test('nginx (EL): `semodule -l` failing refuses the refresh — the module file untouched, nothing loaded', async () => {
		const scene = await installedScene(EL_NGINX);
		const path = join(scene.host.root, MODULE);
		const foreign = '(allow httpd_t user_home_t (dir (read)))\n';
		writeFileSync(path, foreign);
		scene.calls.length = 0;
		const deps = depsOf(scene, {
			runRoot: (argv) => {
				scene.calls.push(['<root>', ...argv]);
				if (argv[0]?.endsWith('/semodule') && argv[1] === '-l') return { exitCode: 1, output: '' };
				return { exitCode: 0, output: '' };
			},
		});
		expect(() => refreshUnitsVerb(INSTANCE, deps)).toThrow(/listing the SELinux modules FAILED/);
		expect(readFileSync(path, 'utf8')).toBe(foreign);
		expect(lines(scene).filter((line) => line.includes('semodule -X 400 -i'))).toEqual([]);
	});

	test('nginx (EL): a loaded module whose file no release shipped refuses the whole refresh — never replaced, nothing re-rendered', async () => {
		const scene = await installedScene(EL_NGINX);
		const path = join(scene.host.root, MODULE);
		const foreign = '(allow httpd_t user_home_t (dir (read)))\n';
		writeFileSync(path, foreign);
		const dropin = join(
			scene.host.root,
			`/etc/systemd/system/dedalo-ts@${INSTANCE}.service.d/10-dedalo-install.conf`,
		);
		writeFileSync(dropin, `${readFileSync(dropin, 'utf8')}# stale\n`);
		const before = readFileSync(dropin, 'utf8');
		scene.calls.length = 0;
		expect(() => refreshUnitsVerb(INSTANCE, loadedDeps(scene))).toThrow(
			/no render any Dédalo release up to this one shipped/,
		);
		expect(readFileSync(path, 'utf8')).toBe(foreign);
		expect(readFileSync(dropin, 'utf8')).toBe(before);
		expect(lines(scene).filter((line) => line.includes('semodule -X 400 -i'))).toEqual([]);
	});
});

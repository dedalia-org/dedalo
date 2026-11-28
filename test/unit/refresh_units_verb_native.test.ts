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

import { afterAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hostFs } from '../../src/core/install/host/fs.ts';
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
async function installedScene(): Promise<{ host: ScratchHost; stage: string; calls: string[][] }> {
	const host = sceneHost(base);
	const done = await runHost(host, freshRequest(productionPlan(SCENE_VARIANT).planFile));
	expect(done.outcome.result).toBe('complete');
	const stage = join(host.root, VERIFIED_STAGE_ROOT, SHA, 'tree', 'dedalo');
	mkdirSync(dirname(stage), { recursive: true });
	cpSync(host.source, stage, { recursive: true });
	stamp(stage, STAMP('c'.repeat(40)));
	stamp(join(host.root, `/home/ded_${INSTANCE}/dedalo`), STAMP('c'.repeat(40)));
	return { host, stage, calls: [] };
}

function stamp(tree: string, content: string): void {
	mkdirSync(dirname(join(tree, BUILD_INFO_PATH)), { recursive: true });
	writeFileSync(join(tree, BUILD_INFO_PATH), content);
}

function depsOf(
	scene: { host: ScratchHost; stage: string; calls: string[][] },
	over: Partial<RefreshUnitsVerbDeps> = {},
): RefreshUnitsVerbDeps {
	return {
		fs: hostFs(scene.host.root, join(scene.host.root, SCRATCH_DIR, 'owners.json')),
		readRecord: readRecordOver(scene.host),
		systemctl: (argv) => void scene.calls.push([...argv]),
		source: scene.stage,
		stageRoot: join(scene.host.root, VERIFIED_STAGE_ROOT),
		stageUid: UID,
		...over,
	};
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
		stamp(scene.stage, STAMP('c'.repeat(40)));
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
		const report = refreshUnitsVerb(INSTANCE, depsOf(scene));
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
		expect(scene.calls).toEqual([['daemon-reload']]);
		// a second run changes no template
		expect(refreshUnitsVerb(INSTANCE, depsOf(scene)).upgraded).toEqual([]);
	});

	test('the flag takes exactly --route production --instance <i>', () => {
		const ok = answersFromCliArgs([
			'--route',
			'production',
			'--instance',
			'zzx',
			'--refresh-units',
		]);
		expect(ok.errors).toEqual([]);
		expect(ok.refreshUnits).toBe(true);
		for (const argv of [
			['--refresh-units'],
			['--route', 'production', '--refresh-units'],
			['--route', 'docker', '--instance', 'zzx', '--refresh-units'],
			['--route', 'production', '--instance', 'zzx', '--refresh-units', '--resume'],
			['--route', 'production', '--instance', 'zzx', '--refresh-units', '--execute'],
			['--route', 'production', '--instance', 'zzx', '--refresh-units', '--entity', 'x'],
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
});

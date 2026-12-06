/**
 * RCX-243 — THE ROOT SITE-BUILDER STORE'S FAILURE IS ALARMED AS ITSELF, AND STAYS.
 *
 * The root store runs in its own unit (dedalo-backup-site-builder@<i>) and keeps
 * its verdict in its own root-owned state dir. Its OnFailure= used to raise the
 * INSTANCE's alarm: BACKUP_FAILED quoted and named dedalo-backup@<i> (whose
 * journal says "every store succeeded") and landed in the instance's state dir,
 * where the instance's next 4-store success erased it — every night, while the
 * store kept failing.
 *
 * Driven by outcome, from the RENDERED units (template + the instance's
 * drop-ins, %i expanded), with the real deploy/ scripts over a scratch root:
 *   1. the site-builder store fails (its unit's own Environment=);
 *   2. the unit its OnFailure= names runs (its ExecStart argv, its Environment=);
 *   3. the instance's set then succeeds (dedalo-backup@<i>'s state dir).
 * Held: the alarm names and quotes the site-builder unit, sits beside that
 * unit's verdict, and survives the instance's success.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { HostPlanCtx } from '../../src/core/install/host/contract.ts';
import { stampOf } from '../../src/core/install/host/production/common.ts';
import {
	instanceDropins,
	renderTemplate,
	siteBuilderBackupUnit,
	UNIT_TEMPLATES,
	type UnitTemplate,
} from '../../src/core/install/host/systemd/render.ts';
import { DEFAULT_BODY_CAPS } from '../../src/core/install/host/web/body_limits.ts';
import {
	HOST_VARIANTS,
	type HostVariant,
	mergedUnit,
	productionPlanCtx,
	REPO_ROOT,
	systemdWords,
	unitEnvironment,
} from '../helpers/install_host_scratch.ts';

const base = mkdtempSync(join(tmpdir(), 'dedalo_sb_alert_'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** A rendered unit as systemd runs it: template + this instance's drop-ins, `%i` expanded. */
function unitOf(ctx: HostPlanCtx, unit: string): Map<string, string[]> {
	const match = /^(.+@)(.*)\.(service|timer)$/.exec(unit);
	if (match === null) throw new Error(`not an instance unit: ${unit}`);
	const template = `${match[1]}.${match[3]}` as UnitTemplate;
	expect(UNIT_TEMPLATES as readonly string[], `${template} is no installed template`).toContain(
		template,
	);
	const instance = match[2] as string;
	const dropins = instanceDropins(ctx.paths, ctx.row, ctx.answers, stampOf(ctx), DEFAULT_BODY_CAPS)
		.filter((d) => d.path.includes(`/${unit}.d/`))
		.map((d) => d.content);
	const merged = mergedUnit(renderTemplate(template, ctx.row, ctx.source), dropins);
	const expanded = new Map<string, string[]>();
	for (const [key, values] of merged)
		expanded.set(
			key,
			values.map((v) => v.replaceAll('%i', instance).replaceAll('%n', unit)),
		);
	return expanded;
}

/** A PATH holding only what the scripts need — journalctl stubbed, no logger/wall (no broadcast). */
function stubPath(root: string): string {
	const bin = join(root, 'stubbin');
	mkdirSync(bin, { recursive: true });
	for (const tool of [
		'date',
		'hostname',
		'mkdir',
		'cat',
		'basename',
		'rm',
		'sh',
		'true',
		'false',
	]) {
		for (const dir of ['/bin', '/usr/bin']) {
			if (existsSync(join(dir, tool))) {
				symlinkSync(join(dir, tool), join(bin, tool));
				break;
			}
		}
	}
	writeFileSync(join(bin, 'journalctl'), '#!/bin/sh\necho "JOURNAL OF $2"\n', { mode: 0o755 });
	return bin;
}

/** Run a deploy/ script by its basename with `env`; returns its exit code. */
function runScript(script: string, args: string[], env: Record<string, string>): number {
	const proc = Bun.spawnSync(['/bin/sh', join(REPO_ROOT, 'deploy', basename(script)), ...args], {
		env,
		stdout: 'pipe',
		stderr: 'pipe',
	});
	return proc.exitCode ?? -1;
}

describe('RCX-243: the root site-builder store raises its own alarm, which the instance success never clears', () => {
	test('fail → its OnFailure= alarm → instance success: the alarm names the site-builder unit and survives', () => {
		const ctx = productionPlanCtx(HOST_VARIANTS[0] as HostVariant, REPO_ROOT, {
			backup_site_builder: true,
		});
		const i = ctx.paths.instance;
		const root = join(base, 'host');
		const path = stubPath(root);
		const under = (p: string) => join(root, p);

		// 1. the site-builder store fails, with its unit's own environment
		const store = unitOf(ctx, siteBuilderBackupUnit(i));
		const storeEnv = unitEnvironment(store);
		const storeState = storeEnv.get('DEDALO_BACKUP_STATE_DIR') as string;
		expect(
			runScript('dedalo-backup-step.sh', ['run', '--last', 'site_builder', 'false'], {
				PATH: path,
				DEDALO_BACKUP_STATE_DIR: under(storeState),
				DEDALO_BACKUP_EXPECTED_STORES: storeEnv.get('DEDALO_BACKUP_EXPECTED_STORES') as string,
				DEDALO_BACKUP_STATUS_DIR: under('/run/sb'),
			}),
		).not.toBe(0);

		// 2. systemd starts the unit its OnFailure= names, as rendered
		const onFailure = store.get('Unit.OnFailure') ?? [];
		expect(onFailure).toHaveLength(1);
		const alert = unitOf(ctx, onFailure[0] as string);
		const execs = alert.get('Service.ExecStart')?.filter((line) => line !== '') ?? [];
		const argv = systemdWords(execs.at(-1) as string);
		expect(basename(argv[0] as string)).toBe('dedalo-backup-alert.sh');
		const alertState = unitEnvironment(alert).get('DEDALO_BACKUP_STATE_DIR') as string;
		expect(
			runScript(argv[0] as string, argv.slice(1), {
				PATH: path,
				DEDALO_BACKUP_STATE_DIR: under(alertState),
			}),
		).toBe(0);

		// the alarm sits beside the store's own verdict, naming and quoting ITS unit
		const alarmFile = join(under(storeState), 'BACKUP_FAILED');
		expect(existsSync(alarmFile)).toBe(true);
		const alarm = readFileSync(alarmFile, 'utf8');
		expect(alarm).toContain(`journalctl -u ${siteBuilderBackupUnit(i)} `);
		expect(alarm).toContain(`systemctl start ${siteBuilderBackupUnit(i)}`);
		expect(alarm).toContain(`JOURNAL OF ${siteBuilderBackupUnit(i)}`);
		expect(alarm).not.toContain(`dedalo-backup@${i}.service`);

		// 3. the instance's set succeeds next (the 4-store LAST_OK, its own state dir)
		const set = unitOf(ctx, `dedalo-backup@${i}.service`);
		const setState = unitEnvironment(set).get('DEDALO_BACKUP_STATE_DIR') as string;
		expect(setState).not.toBe(storeState);
		expect(
			runScript('dedalo-backup-step.sh', ['run', '--last', 'private', 'true'], {
				PATH: path,
				DEDALO_BACKUP_STATE_DIR: under(setState),
				DEDALO_BACKUP_EXPECTED_STORES: 'private',
				DEDALO_BACKUP_STATUS_DIR: under('/run/set'),
			}),
		).toBe(0);
		expect(existsSync(join(under(setState), 'LAST_OK'))).toBe(true);
		// …and the site-builder alarm is still there
		expect(readFileSync(alarmFile, 'utf8')).toBe(alarm);
	});
});

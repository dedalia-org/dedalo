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
 *
 * RCY-190 — the SAME sequence for the hand-install set (deploy/*.service rendered
 * the way docs/install/manual_install.md's loop renders them): its store-5 unit
 * used to start the INSTANCE's alarm, whose state dir the set's success clears.
 *
 * RCY-200 — MAIL. Every alarm unit, installer's and hand-install's, names the ONE
 * host-wide mail file (`--mail-conf`): planted once, each alarm mails it (a stub
 * sendmail on PATH records the message). A drop-in on dedalo-backup-alert@ never
 * reached the site-builder alarm. A file the service user could write is ignored,
 * and so is one another account OWNS (RCZ-275): the root alarm reads this file, and
 * an owner can rewrite a 0644 file whatever its mode says.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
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
		'find',
		'id',
		'head',
		'sed',
	]) {
		for (const dir of ['/bin', '/usr/bin']) {
			if (existsSync(join(dir, tool))) {
				symlinkSync(join(dir, tool), join(bin, tool));
				break;
			}
		}
	}
	writeFileSync(join(bin, 'journalctl'), '#!/bin/sh\necho "JOURNAL OF $2"\n', { mode: 0o755 });
	// sendmail as the alarm finds it on PATH: the message is appended to <root>/mail
	writeFileSync(join(bin, 'sendmail'), `#!/bin/sh\ncat >> '${join(root, 'mail')}'\n`, {
		mode: 0o755,
	});
	return bin;
}

/** The alarm argv with every absolute path it names (the mail file) moved under `root`. */
function scratchArgv(argv: readonly string[], root: string): string[] {
	return argv.map((word, at) => (at > 0 && word.startsWith('/') ? join(root, word) : word));
}

/** The mail file an alarm argv names (`--mail-conf <file>`), or undefined. */
function mailConfOf(argv: readonly string[]): string | undefined {
	const at = argv.indexOf('--mail-conf');
	return at < 0 ? undefined : argv[at + 1];
}

/** A merged unit's last non-empty ExecStart, as argv. */
function execArgv(unit: Map<string, string[]>): string[] {
	const execs = unit.get('Service.ExecStart')?.filter((line) => line !== '') ?? [];
	return systemdWords(execs.at(-1) as string);
}

/** Run a deploy/ script by its basename with `env`: its exit code and stderr. */
function runScriptFull(
	script: string,
	args: string[],
	env: Record<string, string>,
): { code: number; stderr: string } {
	const proc = Bun.spawnSync(['/bin/sh', join(REPO_ROOT, 'deploy', basename(script)), ...args], {
		env,
		stdout: 'pipe',
		stderr: 'pipe',
	});
	return { code: proc.exitCode ?? -1, stderr: proc.stderr.toString() };
}

/** Run a deploy/ script by its basename with `env`; returns its exit code. */
function runScript(script: string, args: string[], env: Record<string, string>): number {
	return runScriptFull(script, args, env).code;
}

/**
 * THE HAND-INSTALL SET: a deploy/ unit rendered the way docs/install/manual_install.md's
 * loop renders it (DEDALO_USER / INSTANCE_DIR as whole words, the @ROOT_BIN_DIR@ token —
 * operator_commands_tripwire E2 holds the loop to exactly these), for its first layout.
 */
const HAND = { user: 'dedalo', instanceDir: '/opt/dedalo/app', rootBinDir: '/opt/dedalo/bin' };
function handUnitText(file: string): string {
	return readFileSync(join(REPO_ROOT, 'deploy', file), 'utf8')
		.replace(/(?<![A-Za-z0-9_])DEDALO_USER(?![A-Za-z0-9_])/g, HAND.user)
		.replace(/(?<![A-Za-z0-9_])INSTANCE_DIR(?![A-Za-z0-9_])/g, HAND.instanceDir)
		.replaceAll('@ROOT_BIN_DIR@', HAND.rootBinDir);
}

/** A hand-install unit as systemd runs it: its file (`x@y.service` → `x@.service`), `%i` and `%n` expanded. */
function handUnit(name: string): Map<string, string[]> {
	const match = /^(.+@)(.*)\.service$/.exec(name);
	const file = match === null ? name : `${match[1]}.service`;
	const instance = match?.[2] ?? '';
	const expanded = new Map<string, string[]>();
	for (const [key, values] of mergedUnit(handUnitText(file), []))
		expanded.set(
			key,
			values.map((v) => v.replaceAll('%i', instance).replaceAll('%n', name)),
		);
	return expanded;
}

/** The one unit a unit's OnFailure= starts. */
function onFailureOf(unit: Map<string, string[]>): string {
	const targets = unit.get('Unit.OnFailure') ?? [];
	expect(targets).toHaveLength(1);
	return targets[0] as string;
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
		const argv = execArgv(alert);
		expect(basename(argv[0] as string)).toBe('dedalo-backup-alert.sh');
		const alertState = unitEnvironment(alert).get('DEDALO_BACKUP_STATE_DIR') as string;
		expect(
			runScript(argv[0] as string, scratchArgv(argv, root).slice(1), {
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

describe('RCY-190: the hand-install store 5 raises its own alarm, which the set’s success never clears', () => {
	test('store 5 fails → its OnFailure= alarm → the set succeeds: the alarm stays beside store 5’s verdict', () => {
		const root = join(base, 'hand');
		const path = stubPath(root);
		const under = (p: string) => join(root, p);
		const storeName = 'dedalo-backup-site-builder.service';

		// 1. store 5 fails, with its unit's own environment
		const store = handUnit(storeName);
		const storeEnv = unitEnvironment(store);
		const storeState = storeEnv.get('DEDALO_BACKUP_STATE_DIR') as string;
		expect(
			runScript('dedalo-backup-step.sh', ['run', '--last', 'site_builder', 'false'], {
				PATH: path,
				DEDALO_BACKUP_STATE_DIR: under(storeState),
				DEDALO_BACKUP_EXPECTED_STORES: storeEnv.get('DEDALO_BACKUP_EXPECTED_STORES') as string,
				DEDALO_BACKUP_STATUS_DIR: under('/run/hand_sb'),
			}),
		).not.toBe(0);

		// 2. systemd starts the unit its OnFailure= names, as the manual renders it
		const alert = handUnit(onFailureOf(store));
		const argv = execArgv(alert);
		expect(basename(argv[0] as string)).toBe('dedalo-backup-alert.sh');
		const alertState = unitEnvironment(alert).get('DEDALO_BACKUP_STATE_DIR') as string;
		expect(
			runScript(argv[0] as string, scratchArgv(argv, root).slice(1), {
				PATH: path,
				DEDALO_BACKUP_STATE_DIR: under(alertState),
			}),
		).toBe(0);

		// the alarm sits beside store 5's own verdict, naming and quoting store 5
		const alarmFile = join(under(storeState), 'BACKUP_FAILED');
		expect(existsSync(alarmFile)).toBe(true);
		const alarm = readFileSync(alarmFile, 'utf8');
		expect(alarm).toContain(`journalctl -u ${storeName} `);
		expect(alarm).toContain(`JOURNAL OF ${storeName}`);
		// root like the store: the root unit's journal never goes to the service user
		expect(alert.get('Service.User') ?? []).toEqual([]);
		expect(alert.get('Service.SupplementaryGroups') ?? []).toEqual([]);

		// 3. the set (DEDALO_USER, its own state dir) succeeds next
		const set = handUnit('dedalo-backup.service');
		const setState = unitEnvironment(set).get('DEDALO_BACKUP_STATE_DIR') as string;
		expect(setState).not.toBe(storeState);
		expect(
			runScript('dedalo-backup-step.sh', ['run', '--last', 'private', 'true'], {
				PATH: path,
				DEDALO_BACKUP_STATE_DIR: under(setState),
				DEDALO_BACKUP_EXPECTED_STORES: 'private',
				DEDALO_BACKUP_STATUS_DIR: under('/run/hand_set'),
			}),
		).toBe(0);
		expect(existsSync(join(under(setState), 'LAST_OK'))).toBe(true);
		// …and store 5's alarm is still there, untouched
		expect(readFileSync(alarmFile, 'utf8')).toBe(alarm);
	});
});

describe('RCY-200: every backup alarm unit honours the ONE mail setting', () => {
	const ctx = productionPlanCtx(HOST_VARIANTS[0] as HostVariant, REPO_ROOT, {
		backup_site_builder: true,
	});
	const i = ctx.paths.instance;
	/** Each alarm as systemd reaches it: the unit its backup unit's OnFailure= names. */
	const ALARMS: [string, () => Map<string, string[]>][] = [
		[
			'installer instance alarm',
			() => unitOf(ctx, onFailureOf(unitOf(ctx, `dedalo-backup@${i}.service`))),
		],
		[
			'installer site-builder alarm',
			() => unitOf(ctx, onFailureOf(unitOf(ctx, siteBuilderBackupUnit(i)))),
		],
		['hand instance alarm', () => handUnit(onFailureOf(handUnit('dedalo-backup.service')))],
		[
			'hand site-builder alarm',
			() => handUnit(onFailureOf(handUnit('dedalo-backup-site-builder.service'))),
		],
	];

	/** Run one alarm over a fresh scratch host whose mail file holds `conf` (mode `mode`). */
	function alarmWithConf(
		label: string,
		alert: Map<string, string[]>,
		conf: string | null,
		mode = 0o644,
		extraEnv: Record<string, string> = {},
		alarmUid?: number,
	): { mail: string; stderr: string; code: number } {
		const root = join(
			base,
			`mail_${label.replaceAll(' ', '_')}_${mode.toString(8)}_${Object.keys(extraEnv).length}`,
		);
		const path = stubPath(root);
		const argv = execArgv(alert);
		const named = mailConfOf(argv);
		expect(named, `${label}: names no mail file`).toBeDefined();
		if (conf !== null) {
			const file = join(root, named as string);
			mkdirSync(join(file, '..'), { recursive: true });
			writeFileSync(file, conf);
			chmodSync(file, mode);
		}
		if (alarmUid !== undefined) {
			// the alarm as it runs for ANOTHER account: `id` is how it asks who it is
			rmSync(join(path, 'id'));
			writeFileSync(join(path, 'id'), `#!/bin/sh\necho ${alarmUid}\n`, { mode: 0o755 });
		}
		const state = unitEnvironment(alert).get('DEDALO_BACKUP_STATE_DIR') as string;
		const run = runScriptFull(argv[0] as string, scratchArgv(argv, root).slice(1), {
			PATH: path,
			DEDALO_BACKUP_STATE_DIR: join(root, state),
			...extraEnv,
		});
		const mailFile = join(root, 'mail');
		return {
			mail: existsSync(mailFile) ? readFileSync(mailFile, 'utf8') : '',
			stderr: run.stderr,
			code: run.code,
		};
	}

	test('all four alarm units name the same mail file', () => {
		const named = ALARMS.map(([, alarm]) => mailConfOf(execArgv(alarm())));
		expect(named.every((file) => file !== undefined)).toBe(true);
		expect(new Set(named).size).toBe(1);
	});

	for (const [label, alarm] of ALARMS) {
		test(`${label}: a failure is mailed to the address in that file`, () => {
			const result = alarmWithConf(label, alarm(), 'DEDALO_BACKUP_MAILTO="ops@museum.test"\n');
			expect(result.code).toBe(0);
			expect(result.mail).toContain('To: ops@museum.test\n');
			expect(result.mail).toContain('Subject: [Dedalo] BACKUP FAILED on ');
		});
	}

	test('a mail file the service user could write is ignored, loudly; none = no mail, no noise', () => {
		const [label, alarm] = ALARMS[1] as [string, () => Map<string, string[]>];
		// Group-writable alone, other-writable alone, both: each clause of the rule holds by itself.
		for (const mode of [0o664, 0o646, 0o666]) {
			const on = `${label} ${mode.toString(8)}`;
			const conf = 'DEDALO_BACKUP_MAILTO=evil@example.test\n';
			const writable = alarmWithConf(on, alarm(), conf, mode);
			expect(writable.mail, on).toBe('');
			expect(writable.stderr, on).toContain('IGNORED');
		}
		const none = alarmWithConf(`${label} none`, alarm(), null);
		expect({ mail: none.mail, stderr: none.stderr }).toEqual({ mail: '', stderr: '' });
	});

	test('a mail file ANOTHER account owns is ignored by the root alarm, whatever its mode (RCZ-275)', () => {
		// The gate's files belong to the runner, which is the alarm's own account in every
		// other leg: there the mode alone decides. Here the alarm is root and the runner is
		// the service user. (Run as root itself, the runner owns nothing foreign.)
		const runner = process.getuid?.() as number;
		expect(runner, 'run the suite as an ordinary account').toBeGreaterThan(0);
		const conf = 'DEDALO_BACKUP_MAILTO=evil@example.test\n';
		for (const [label, alarm] of ALARMS) {
			const foreign = alarmWithConf(`${label} foreign`, alarm(), conf, 0o644, {}, 0);
			expect(foreign.mail, label).toBe('');
			expect(foreign.stderr, label).toContain('IGNORED');
			// control: the same stub, answering the owner's uid, trusts the same file
			const own = alarmWithConf(`${label} own`, alarm(), conf, 0o644, {}, runner);
			expect(own.mail, label).toContain('To: evil@example.test\n');
		}
	});

	test('the older per-unit setting (the alarm’s own DEDALO_BACKUP_MAILTO) still wins where it is set', () => {
		const [label, alarm] = ALARMS[2] as [string, () => Map<string, string[]>];
		const result = alarmWithConf(label, alarm(), 'DEDALO_BACKUP_MAILTO=file@museum.test\n', 0o644, {
			DEDALO_BACKUP_MAILTO: 'dropin@museum.test',
		});
		expect(result.mail).toContain('To: dropin@museum.test\n');
	});
});

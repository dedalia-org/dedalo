/**
 * WHAT THE PRODUCTION HOST STEPS RENDER IS RIGHT, READ THE WAY ITS READER READS
 * IT (terminal installer phase 4, 2026-10-12; src/core/install/host/systemd/
 * render.ts, deploy/systemd/*@*, host/web/{nginx,apache}.ts, host/layout.ts).
 *
 * Every assertion is on the RENDERED bytes of real plans (every supported OS
 * row; nginx and Apache; Let's Encrypt and the institution's files), parsed —
 * never on the source spelling:
 *
 *  (a) THE EFFECTIVE UNITS: template + the instance's drop-in, merged with
 *      systemd's own rules (a list key's empty assignment resets it — what
 *      `systemctl cat` applies). Every Environment= value survives systemd's word
 *      split INTACT (campaign 2 L8: an unquoted `…STORES=matrix_db media private`
 *      silently became `matrix_db`), and the expected store list EQUALS the
 *      stores the active ExecStart lines back up (site builder on and off); the
 *      last store line runs `run --last`; the server runs the pinned root-owned
 *      Bun on the server entry and declares supervision. No `@@` placeholder
 *      survives a render.
 *  (b) THE WATCHDOG IS ARMED ONLY BY ITS STEP (campaign 2 L7): the instance
 *      template neither Wants= nor Also= the watchdog, and the watchdog timer
 *      waits (`OnActiveSec`) before its first check.
 *  (c) NOTHING ROOT RUNS IS THE INSTANCE'S (F2): every ExecStart a unit runs AS
 *      ROOT (no User=, or a `+` line) executes a file outside the instance's
 *      home and tree — the root-owned bin dir the runtime step fills, or a
 *      system binary — and every script it names is one the step copies there.
 *      THE INSTANCE-DIR RULE (2026-10-12): the code tree's parent is the instance
 *      user's home, its parent is never the install's, root's dirs sit outside
 *      it, and the rollback/watchdog name exactly the tree and the backup root
 *      the engine's swap renames within (engineering/PRODUCTION.md §2.2).
 *  (f) THE ACCOUNT AND THE FOLDER ARE THE DROP-INS' (owner decisions
 *      2026-10-12): no template, on any OS row, spells `/home/ded_`, `ded_%i`
 *      or `/run/dedalo-%i`, nor sets User=/Group=/WorkingDirectory=/
 *      EnvironmentFile=; an instance template WITHOUT its drop-in runs
 *      `/bin/false` (fail-closed, never as root); a custom layout's drop-ins
 *      carry exactly its user, group, folder, .env, HOME and the rollback/
 *      watchdog paths. (c) runs over the default AND a custom layout.
 *  (h) THE ENGINE UNIT'S SANDBOX BASELINE (T1-26 / S15): the EFFECTIVE instance
 *      server unit (every OS row) and deploy/dedalo-ts.service carry the
 *      path-independent systemd sandbox (SANDBOX_BASELINE) and none of the
 *      deliberately excluded keys (SANDBOX_EXCLUDED); positive controls.
 *  (e) moved: the media-rule copy (deploy/dedalo-media-rules.sh) is gated by
 *      test/unit/media_rules_copy_native.test.ts (root renders the copy itself).
 *  (d) TWO INSTANCES SHARE NO NGINX NAME (upstream, rate-limit zone, log files),
 *      every nginx `location` that sets its own add_header carries the whole
 *      security set (L5/L55), `server_tokens off` (L76), and THE MEDIA URL: for
 *      every MEDIA_PATH the plan ACCEPTS, the URL the engine builds
 *      (`/dedalo/<DEDALO_MEDIA_DIR>/…`, default `media`) resolves to MEDIA_PATH
 *      through nginx's `root` and through Apache's media Alias.
 *
 * DB-FREE, pure renders (the hermetic tier runs it).
 */

import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import type { HostCommand, HostPlanCtx } from '../../src/core/install/host/contract.ts';
import { sha256Text } from '../../src/core/install/host/fs.ts';
import { OS_ROWS } from '../../src/core/install/host/os_support.ts';
import { stampOf } from '../../src/core/install/host/production/common.ts';
import { instanceDirs } from '../../src/core/install/host/production/identity.ts';
import {
	MODULE_DIGESTS_FILE,
	MODULE_LEDGER_NAME,
} from '../../src/core/install/host/production/selinux.ts';
import {
	catchAllTold,
	certificatePaths,
	keptPorts,
	siteCommands,
	siteInputOf,
	siteText,
} from '../../src/core/install/host/production/web.ts';
import { backendWrites } from '../../src/core/install/host/production/web_backend.ts';
import { stackServiceImage } from '../../src/core/install/host/stack/images.ts';
import {
	backupStores,
	instanceDropins,
	instanceManifests,
	pathUnderRoot,
	ROOT_RUN_SCRIPTS,
	renderTemplate,
	SYSTEMD_DIR,
	siteBuilderBackupUnit,
	UNIT_TEMPLATES,
	type UnitTemplate,
	unitsRefreshCommand,
	writableRoots,
	writableRootsManifestPath,
} from '../../src/core/install/host/systemd/render.ts';
import {
	isShippedDigest,
	parseShippedDigests,
	readDigestLedger,
	readShippedDigests,
	SHIPPED_DIGESTS_FILE,
} from '../../src/core/install/host/systemd/shipped_digests.ts';
import {
	allocateBackendPort,
	BACKEND_MODULES,
	BACKEND_PORT_FIRST,
	BACKEND_PORT_LAST,
	backendFiles,
	privilegedPortProblem,
	renderBackendDropin,
	renderBackendSecret,
	renderFrontendSecret,
} from '../../src/core/install/host/web/apache_backend.ts';
import { DEFAULT_BODY_CAPS } from '../../src/core/install/host/web/body_limits.ts';
import { CATCH_ALL_STAMP, catchAllPath } from '../../src/core/install/host/web/catch_all.ts';
import { nginxSites } from '../../src/core/install/host/web/clash.ts';
import { NGINX_SYMLINK_POLICY, renderNginxSite } from '../../src/core/install/host/web/nginx.ts';
import { PROXY_SITE_HEADERS } from '../../src/core/install/host/web/site.ts';
import { backupDbDir, buildInstallPlan } from '../../src/core/install/install_plan.ts';
import {
	PLANNED_KEYS,
	parseWritableRootsManifest,
	type WritableRootsManifest,
	writableRootsRefusal,
	writableRootsViolations,
} from '../../src/core/install/writable_roots.ts';
import { ADDON_IFMODULES, buildHtaccess } from '../../src/core/media/protection.ts';
import { nginxConfNames } from '../helpers/deploy_artifact_corpus.ts';
import {
	HOST_VARIANTS,
	type HostVariant,
	mergedUnit,
	productionPlanCtx,
	productionRaw,
	REPO_ROOT,
	ROOT_PASSWORD,
	systemdTemplateNames,
	systemdWords,
	unitAssignments,
	unitEnvironment,
	unitRunsAsRoot,
	variantName,
} from '../helpers/install_host_scratch.ts';
import { escapeRegExp } from '../helpers/regex_escape.ts';

/** The effective unit of `template` for the instance of `ctx` (its drop-in, when it has one). */
function effective(ctx: HostPlanCtx, template: UnitTemplate): Map<string, string[]> {
	const dropins = instanceDropins(ctx.paths, ctx.row, ctx.answers, stampOf(ctx), DEFAULT_BODY_CAPS)
		.filter((dropin) =>
			dropin.path.includes(`/${template.replace('@', `@${ctx.paths.instance}`)}.d/`),
		)
		.map((dropin) => dropin.content);
	return mergedUnit(renderTemplate(template, ctx.row, ctx.source), dropins);
}

/** The store each active backup ExecStart line backs up (`dedalo-backup-step.sh run[ --last] <store> …`). */
function backedUpStores(lines: readonly string[]): string[] {
	return lines.map((line) => {
		const words = line.replace(/^[-+]/, '').split(/\s+/);
		const at = words.indexOf('run');
		return words[at + 1] === '--last' ? (words[at + 2] as string) : (words[at + 1] as string);
	});
}

const NGINX_LE = HOST_VARIANTS[0] as HostVariant;

/**
 * The two layouts (c) and (f) render (owner decisions 2026-10-12): the default
 * (ded_<i> in /home/ded_<i>) and a hosting account's folder — a dotted EXISTING
 * account, a typed group of its own, a folder below the account's home.
 */
const LAYOUTS: readonly { name: string; extra: Record<string, unknown> }[] = Object.freeze([
	{ name: 'default layout', extra: {} },
	{
		name: 'custom layout',
		extra: {
			install_dir: '/home/drill.example.org/dedalo',
			service_user: 'drill.example.org',
			service_group: 'drillgrp',
		},
	},
	// Outside the install folder: a root of its own, or the engine could not write it.
	{ name: 'media on its own volume', extra: { media_path: '/mnt/volume/media' } },
]);

// ── (a) the effective units ──────────────────────────────────────────────────

describe('the effective units (template + drop-in, as systemd merges them) (a)', () => {
	for (const row of OS_ROWS) {
		for (const siteBuilder of [false, true]) {
			test(`${row.id}, site builder ${siteBuilder ? 'on' : 'off'}: every Environment= intact; expected stores = the stores backed up`, () => {
				const ctx = productionPlanCtx({ os: row.id, web: 'nginx', tls: 'letsencrypt' }, REPO_ROOT, {
					backup_site_builder: siteBuilder,
				});
				const backup = effective(ctx, 'dedalo-backup@.service');
				// Every Environment= word is one KEY=value: nothing split off a value.
				for (const value of backup.get('Service.Environment') ?? []) {
					for (const word of systemdWords(value)) expect(word, value).toMatch(/^[A-Z_][A-Z0-9_]*=/);
				}
				const env = unitEnvironment(backup);
				const execs = backup.get('Service.ExecStart') ?? [];
				expect(execs.some((line) => line === '/bin/false')).toBe(false);
				const stores = backedUpStores(execs);
				expect(stores).toEqual(backupStores(ctx.paths, ctx.row).map((line) => line.store));
				expect(env.get('DEDALO_BACKUP_EXPECTED_STORES')?.split(' ')).toEqual(stores);
				// The ROOT store never rides the instance's set (its .env is the instance's).
				expect(stores.includes('site_builder')).toBe(false);
				expect(backup.get('Unit.Wants') ?? []).toEqual(
					siteBuilder ? [siteBuilderBackupUnit(ctx.paths.instance)] : [],
				);
				if (siteBuilder) {
					const root = effective(ctx, 'dedalo-backup-site-builder@.service');
					const rootExecs = root.get('Service.ExecStart') ?? [];
					expect(backedUpStores(rootExecs)).toEqual(['site_builder']);
					expect(unitEnvironment(root).get('DEDALO_BACKUP_EXPECTED_STORES')).toBe('site_builder');
					expect(root.get('Service.EnvironmentFile') ?? []).toEqual([]);
					expect(root.get('Service.User') ?? []).toEqual([]);
				}
				expect(env.get('DEDALO_BACKUP_STATE_DIR')).toBe(`${ctx.paths.backupDir}/state`);
				// Only the LAST line gives the aggregate verdict.
				expect(execs.map((line) => line.includes(' run --last '))).toEqual(
					execs.map((_line, index) => index === execs.length - 1),
				);
				// The database store dumps with the row's PostgreSQL 18 client (B5).
				expect(execs.find((line) => line.includes(' matrix_db '))).toContain(
					`--pg-dump ${row.pgBinDir}/pg_dump`,
				);
			});
		}

		test(`${row.id}: the server unit runs the pinned root-owned Bun on the server entry, supervised, after ${row.pgService}`, () => {
			const ctx = productionPlanCtx({ os: row.id, web: 'nginx', tls: 'letsencrypt' });
			const server = effective(ctx, 'dedalo-ts@.service');
			expect(server.get('Service.ExecStart')).toEqual([`${ctx.paths.bun} run src/server.ts`]);
			expect(ctx.paths.bun.startsWith('/opt/dedalo/bun/')).toBe(true);
			const env = unitEnvironment(server);
			expect(env.get('DEDALO_SUPERVISED')).toBe('true');
			expect(env.get('DEDALO_CLIENT_PUBLISH_DIR')).toBe(ctx.paths.clientPublish ?? 'unset');
			expect(server.get('Unit.After')?.[0]).toContain(row.pgService);
		});

		test(`${row.id}: no @@ placeholder survives any template's render`, () => {
			for (const name of UNIT_TEMPLATES)
				expect(renderTemplate(name, row, REPO_ROOT), name).not.toContain('@@');
		});
	}

	test('positive control: the L8 spelling (an unquoted list) is caught by this reading', () => {
		const l8 = mergedUnit(
			'[Service]\nEnvironment=DEDALO_BACKUP_EXPECTED_STORES=matrix_db media private\n',
			[],
		);
		expect(unitEnvironment(l8).get('DEDALO_BACKUP_EXPECTED_STORES')).toBe('matrix_db');
		expect(
			systemdWords('DEDALO_BACKUP_EXPECTED_STORES=matrix_db media private').filter(
				(word) => !/^[A-Z_]+=/.test(word),
			),
		).toEqual(['media', 'private']);
		// …and an empty assignment resets a list, the way a drop-in replaces ExecStart.
		expect(
			mergedUnit('[Service]\nExecStart=/bin/false\n', [
				'[Service]\nExecStart=\nExecStart=/x\n',
			]).get('Service.ExecStart'),
		).toEqual(['/x']);
	});
});

// ── (b) the watchdog ─────────────────────────────────────────────────────────

describe('the watchdog is armed only by its step (b)', () => {
	test('the instance template neither Wants= nor Also= the watchdog; the timer waits before its first check', () => {
		const row = OS_ROWS[0] as (typeof OS_ROWS)[number];
		const server = unitAssignments(renderTemplate('dedalo-ts@.service', row, REPO_ROOT));
		expect(
			server.filter(
				(item) =>
					['Wants', 'Also', 'Requires', 'BindsTo'].includes(item.key) &&
					/watchdog/.test(item.value),
			),
		).toEqual([]);
		const timer = unitAssignments(renderTemplate('dedalo-ts-watchdog@.timer', row, REPO_ROOT));
		const onActive = timer.find((item) => item.section === 'Timer' && item.key === 'OnActiveSec');
		expect(Number(onActive?.value)).toBeGreaterThanOrEqual(60);
	});
});

// ── (c) root runs nothing the instance owns ──────────────────────────────────

/**
 * What is wrong with the files one root-run line names: its program, and EVERY script among its
 * arguments (dedalo-backup-step.sh runs the script it is given, as root — RDA-1729).
 */
function rootLineProblems(line: string, paths: HostPlanCtx['paths']): string[] {
	const words = systemdWords(line);
	const scripts = words.filter((word) => word.endsWith('.sh'));
	const replaceable = [words[0] as string, ...scripts].filter(
		(path) => path.startsWith(paths.instanceDir) || path.startsWith('/home/'),
	);
	const copied = new Set(ROOT_RUN_SCRIPTS.map((name) => `${paths.binDir}/${name}`));
	return [
		...replaceable.map((path) => `${path}: the instance can replace it`),
		...scripts.filter((path) => !copied.has(path)).map((path) => `${path}: not a root copy`),
	];
}

describe('nothing a unit runs as root is a file the instance user can replace (c)', () => {
	test('positive control: a wrong script is reported wherever the line names it', () => {
		const { paths } = productionPlanCtx(NGINX_LE, REPO_ROOT, { backup_site_builder: true });
		const step = `${paths.binDir}/dedalo-backup-step.sh run --last site_builder`;
		const named = (script: string) => rootLineProblems(`${step} ${script} /var/backups/x`, paths);
		expect(named(`${paths.binDir}/dedalo-site-builder-backup.sh`)).toEqual([]);
		expect(named(`${paths.binDir}/dedalo-sitebuilder-backup.sh`)).toHaveLength(1);
		expect(named(`${paths.instanceDir}/dedalo-site-builder-backup.sh`)).toHaveLength(2);
	});

	test('no Exec line, template or drop-in, reads a $NAME: systemd turns an unset one into nothing', () => {
		const ctx = productionPlanCtx(NGINX_LE, REPO_ROOT, { backup_site_builder: true });
		const read = UNIT_TEMPLATES.flatMap((name) =>
			[...effective(ctx, name)]
				.filter(([key]) => key.startsWith('Service.Exec'))
				.flatMap(([, lines]) => lines.flatMap((line) => line.match(/\$\{?\w+/g) ?? [])),
		);
		// $MAINPID is systemd's own (dedalo-web@'s ExecReload) — and proves the reading sees a name.
		expect(read).toEqual(['$MAINPID']);
	});

	for (const layout of LAYOUTS)
		test(`${layout.name}: every root-run ExecStart is outside the instance tree; every script it names is copied root-owned`, () => {
			const ctx = productionPlanCtx(NGINX_LE, REPO_ROOT, {
				backup_site_builder: true,
				...layout.extra,
			});
			const rootRun: string[] = [];
			for (const name of UNIT_TEMPLATES.filter((unit) => unit.endsWith('.service'))) {
				const unit = effective(ctx, name);
				for (const line of unit.get('Service.ExecStart') ?? []) {
					if (unitRunsAsRoot(unit) || line.startsWith('+'))
						rootRun.push(line.replace(/^[-+]/, '').replace(/%i/g, ctx.paths.instance));
				}
			}
			// The floor: the watchdog, the site-builder store run as root.
			expect(rootRun.length).toBeGreaterThanOrEqual(2);
			expect(rootRun.flatMap((line) => rootLineProblems(line, ctx.paths))).toEqual([]);
			const nested = rootRun.filter((line) => /\.sh .*\.sh\b/.test(line));
			expect(nested.length).toBeGreaterThanOrEqual(1);
		});

	for (const layout of LAYOUTS)
		test(`${layout.name}: no root-run line reads anything the instance writes: no EnvironmentFile under the instance, every backup root pinned`, () => {
			for (const siteBuilder of [false, true]) {
				const ctx = productionPlanCtx(NGINX_LE, REPO_ROOT, {
					backup_site_builder: siteBuilder,
					...layout.extra,
				});
				for (const name of UNIT_TEMPLATES.filter((unit) => unit.endsWith('.service'))) {
					const unit = effective(ctx, name);
					const files = (unit.get('Service.EnvironmentFile') ?? []).map((file) =>
						file.replace(/^-/, '').replace(/%i/g, ctx.paths.instance),
					);
					const instanceFiles = files.filter(
						(file) => file.startsWith(`${ctx.paths.instanceDir}/`) || file.startsWith('/home/'),
					);
					for (const key of ['ExecStart', 'ExecStartPre', 'ExecStartPost', 'ExecCondition']) {
						for (const line of unit.get(`Service.${key}`) ?? []) {
							const root = unitRunsAsRoot(unit) || /^[-@]*[+!]/.test(line);
							// systemd applies EnvironmentFile to EVERY Exec line, a `+` one included.
							expect({ name, line, instanceFiles: root ? instanceFiles : [] }).toEqual({
								name,
								line,
								instanceFiles: [],
							});
							if (root) expect(line, name).not.toContain('--env-file');
							// A root-run script that reads a backup root is GIVEN it: never resolved from .env.
							if (root && /dedalo-(ts-watchdog|code-rollback)\.sh/.test(line)) {
								expect(line, name).toContain(`--backup-root ${ctx.paths.codeBackupRoot}`);
							}
						}
					}
				}
			}
		});

	for (const layout of LAYOUTS)
		test(`${layout.name}: THE INSTANCE-DIR RULE: the code tree, its backup root and every path the swap renames are inside the instance user's dir; root's dirs are outside it`, () => {
			// (2026-10-12, owner decision; engineering/PRODUCTION.md §2.2.) The in-app code
			// update renames the tree within its PARENT and into <parent>/backups/code
			// (code_update.ts unwritableSwapDirs) — so that parent must be the instance
			// user's, and the rollback units must name exactly those paths.
			const ctx = productionPlanCtx(NGINX_LE, REPO_ROOT, layout.extra);
			const dirs = instanceDirs(ctx);
			const ownerOf = (path: string) => dirs.find((spec) => spec.path === path)?.owner;
			const instanceDir = dirname(ctx.paths.tree);
			expect(instanceDir).toBe(ctx.paths.instanceDir);
			expect(instanceDir).toBe(
				String(layout.extra.install_dir ?? `/home/ded_${ctx.paths.instance}`),
			);
			expect(ownerOf(instanceDir)).toBe(ctx.paths.user);
			// the instance dir's parent is never created or owned by the install (root's /home)
			expect(dirs.some((spec) => spec.path === dirname(instanceDir))).toBe(false);
			// root's things: root-owned, outside the instance dir
			for (const rootDir of [ctx.paths.binDir, dirname(ctx.paths.bunDir)]) {
				expect(ownerOf(rootDir), rootDir).toBe('root');
				expect(rootDir.startsWith(`${instanceDir}/`), rootDir).toBe(false);
			}
			// the engine's default code-backup root (the installer writes no DEDALO_BACKUP_PATH)
			const engineBackupRoot = join(instanceDir, 'backups', 'code');
			let named = 0;
			for (const name of ['dedalo-ts-rollback@.service', 'dedalo-ts-watchdog@.service'] as const) {
				const unit = effective(ctx, name);
				for (const key of ['ExecCondition', 'ExecStart']) {
					for (const raw of unit.get(`Service.${key}`) ?? []) {
						const words = systemdWords(raw.replace(/%i/g, ctx.paths.instance));
						const flag = (f: string) => words[words.indexOf(f) + 1];
						if (!words.includes('--app-dir')) continue;
						named += 1;
						expect({ name, appDir: flag('--app-dir'), backupRoot: flag('--backup-root') }).toEqual({
							name,
							appDir: ctx.paths.tree,
							backupRoot: engineBackupRoot,
						});
					}
				}
			}
			expect(named).toBe(3);
		});

	test('positive control: a `+` store line beside the instance .env is caught by that reading', () => {
		const merged = mergedUnit(
			'[Service]\nUser=ded_%i\nEnvironmentFile=/home/ded_%i/private/.env\nExecStart=+/opt/x.sh\n',
			[],
		);
		const line = merged.get('Service.ExecStart')?.[0] ?? '';
		expect(/^[-@]*[+!]/.test(line)).toBe(true);
		expect(merged.get('Service.EnvironmentFile')?.[0]?.startsWith('/home/')).toBe(true);
	});
});

// ── (f) the service account and the install folder ───────────────────────────

/** The instance units the drop-ins must complete (each needs the account or a path). */
const INSTANCE_UNITS = [
	'dedalo-ts@.service',
	'dedalo-backup@.service',
	'dedalo-backup-alert@.service',
	'dedalo-ts-rollback@.service',
	'dedalo-ts-watchdog@.service',
] as const satisfies readonly UnitTemplate[];

/** The words after `flag` in an Exec line. */
function flagOf(line: string, flag: string): string | undefined {
	const words = systemdWords(line);
	const at = words.indexOf(flag);
	return at < 0 ? undefined : words[at + 1];
}

describe("the account and the folder are the drop-ins'; the templates name none and fail closed (f)", () => {
	test('every template, every OS row: no /home/ded_, ded_%i or /run/dedalo-%i; no User=, Group=, WorkingDirectory= or EnvironmentFile=', () => {
		let rendered = 0;
		for (const row of OS_ROWS) {
			for (const name of UNIT_TEMPLATES) {
				const text = renderTemplate(name, row, REPO_ROOT);
				rendered += 1;
				expect(text, name).not.toMatch(/\/home\/ded_|ded_%i|\/run\/dedalo-%i/);
				const keys = unitAssignments(text)
					.filter((item) => item.section === 'Service')
					.map((item) => item.key);
				expect(
					keys.filter((key) =>
						['User', 'Group', 'WorkingDirectory', 'EnvironmentFile'].includes(key),
					),
					name,
				).toEqual([]);
			}
		}
		expect(rendered).toBe(OS_ROWS.length * UNIT_TEMPLATES.length);
	});

	test('without its drop-in an instance template runs NOTHING (ExecStart=/bin/false, the rollback ExecCondition too) — never as root', () => {
		const row = OS_ROWS[0] as (typeof OS_ROWS)[number];
		for (const name of INSTANCE_UNITS) {
			const bare = mergedUnit(renderTemplate(name, row, REPO_ROOT), []);
			expect(bare.get('Service.ExecStart'), name).toEqual(['/bin/false']);
			expect(bare.get('Service.User') ?? [], name).toEqual([]);
		}
		const rollback = mergedUnit(renderTemplate('dedalo-ts-rollback@.service', row, REPO_ROOT), []);
		expect(rollback.get('Service.ExecCondition')).toEqual(['/bin/false']);
	});

	test("custom layout: the drop-ins carry exactly the operator's user, group, folder, .env, HOME, --app-dir, --backup-root and --socket", () => {
		const custom = LAYOUTS[1] as (typeof LAYOUTS)[number];
		const dir = String(custom.extra.install_dir);
		const ctx = productionPlanCtx(NGINX_LE, REPO_ROOT, custom.extra);
		const account = { user: ['drill.example.org'], group: ['drillgrp'] };
		const server = effective(ctx, 'dedalo-ts@.service');
		expect({
			user: server.get('Service.User'),
			group: server.get('Service.Group'),
			cwd: server.get('Service.WorkingDirectory'),
			home: unitEnvironment(server).get('HOME'),
		}).toEqual({ ...account, cwd: [`${dir}/dedalo`], home: dir });
		const backup = effective(ctx, 'dedalo-backup@.service');
		expect({
			user: backup.get('Service.User'),
			group: backup.get('Service.Group'),
			// the stores that need a setting read the file themselves; systemd never does
			env: [
				...(backup.get('Service.EnvironmentFile') ?? []),
				...(backup.get('Service.ExecStart') ?? []).flatMap((line) => {
					const words = systemdWords(line);
					return words.includes('--env-file') ? [words[words.indexOf('--env-file') + 1]] : [];
				}),
			],
		}).toEqual({ ...account, env: [`${dir}/private/.env`, `${dir}/private/.env`] });
		const alert = effective(ctx, 'dedalo-backup-alert@.service');
		expect({ user: alert.get('Service.User'), group: alert.get('Service.Group') }).toEqual(account);
		const rollback = effective(ctx, 'dedalo-ts-rollback@.service');
		expect({ user: rollback.get('Service.User'), group: rollback.get('Service.Group') }).toEqual(
			account,
		);
		const lines = [
			...(rollback.get('Service.ExecCondition') ?? []),
			...(rollback.get('Service.ExecStart') ?? []),
			...(effective(ctx, 'dedalo-ts-watchdog@.service').get('Service.ExecStart') ?? []),
		];
		expect(lines.length).toBe(3);
		for (const line of lines) {
			expect(flagOf(line, '--app-dir'), line).toBe(`${dir}/dedalo`);
			expect(flagOf(line, '--backup-root'), line).toBe(`${dir}/backups/code`);
		}
		const socketed = lines.filter((line) => line.includes('--socket'));
		expect(socketed.length).toBe(2);
		for (const line of socketed)
			expect(flagOf(line, '--socket'), line).toBe(ctx.answers.unix_socket);
		// Nothing of the default layout leaks into the custom one.
		for (const dropin of instanceDropins(
			ctx.paths,
			ctx.row,
			ctx.answers,
			stampOf(ctx),
			DEFAULT_BODY_CAPS,
		))
			expect(dropin.content, dropin.path).not.toMatch(/ded_|\/home\/ded_/);
	});
});

// ── (d) the web site files ───────────────────────────────────────────────────

/** The direct directives of each nginx `location … {` block (nested blocks apart). */
function nginxLocations(text: string): { header: string; directives: string[] }[] {
	const out: { header: string; directives: string[] }[] = [];
	const stack: { header: string; directives: string[] }[] = [];
	for (const raw of text.split('\n')) {
		const line = raw.trim();
		const opens = /^location\s+(.+?)\s*\{(.*)$/.exec(line);
		if (opens) {
			const block = { header: opens[1] as string, directives: [] as string[] };
			const rest = (opens[2] as string).trim();
			if (rest.endsWith('}')) {
				block.directives.push(rest.slice(0, -1).trim());
				out.push(block);
				continue;
			}
			stack.push(block);
			out.push(block);
			continue;
		}
		if (line === '}') stack.pop();
		else if (line !== '') stack.at(-1)?.directives.push(line);
	}
	return out;
}

describe('the site files (d)', () => {
	const nginx = HOST_VARIANTS.filter((variant) => variant.web === 'nginx');

	test('two instances on one host share no nginx name: upstream, rate-limit zone, log files', () => {
		const names = (instance: string) => {
			const ctx = productionPlanCtx(NGINX_LE, REPO_ROOT, {
				instance,
				server_name: `${instance}.example.org`,
			});
			const text = siteText(ctx, certificatePaths(ctx));
			return new Set([
				...[...text.matchAll(/upstream\s+(\S+)/g)].map((m) => `upstream ${m[1]}`),
				...[...text.matchAll(/zone=([\w-]+)/g)].map((m) => `zone ${m[1]}`),
				...[...text.matchAll(/_log\s+(\S+)/g)].map((m) => `log ${m[1]}`),
			]);
		};
		const prado = names('prado');
		const goya = names('goya');
		expect(prado.size).toBeGreaterThanOrEqual(4);
		expect([...prado].filter((name) => goya.has(name))).toEqual([]);
	});

	for (const variant of nginx) {
		test(`${variantName(variant)}: every location with its own add_header carries the whole security set; server_tokens off`, () => {
			const ctx = productionPlanCtx(variant);
			const text = siteText(ctx, certificatePaths(ctx));
			const locations = nginxLocations(text);
			const withHeaders = locations.filter((block) =>
				block.directives.some((line) => line.startsWith('add_header ')),
			);
			expect(withHeaders.length).toBeGreaterThanOrEqual(2);
			for (const block of withHeaders) {
				for (const [name] of PROXY_SITE_HEADERS) {
					expect(
						block.directives.some((line) => line.startsWith(`add_header ${name} `)),
						`${block.header}: ${name}`,
					).toBe(true);
				}
			}
			expect((text.match(/^\s*server_tokens off;$/gm) ?? []).length).toBe(2);
		});
	}

	test('positive control: a location that sets one header and drops the others is caught', () => {
		const blocks = nginxLocations('location /x/ {\n\tadd_header Cache-Control "no-cache";\n}\n');
		expect(
			blocks[0]?.directives.some((line) => line.startsWith('add_header X-Frame-Options')),
		).toBe(false);
	});

	const MEDIA_DIR = String(CONFIG_CATALOG.DEDALO_MEDIA_DIR?.default ?? '');

	test('THE MEDIA URL, for every MEDIA_PATH the plan accepts: it resolves to MEDIA_PATH (nginx alias, Apache Alias), and the site has no root of its own', () => {
		expect(MEDIA_DIR).toBe('media');
		const candidates = [
			'',
			'/data/demo/dedalo/media',
			'/srv/museo/web/dedalo/media',
			'/home/ded_demo/media',
			'/mnt/volume/media',
			'/srv/dedalo/demo/media',
			'/srv/dedalo/demo/dedalo/media',
			'/data/demo/dedalo/files',
			'/home/ded_demo/dedalo/media',
			'/home/ded_demo/private/media',
			'/home/ded_demo/backups/media',
			'/srv/dedalo/demo/client/media',
			'/srv/dedalo/other/media',
			'/etc/media',
			'/home/ded_demo/x/../private/media',
		];
		let accepted = 0;
		for (const media of candidates) {
			const extra = media === '' ? {} : { media_path: media };
			const plan = buildInstallPlan(
				{ ...productionRaw(NGINX_LE), ...extra },
				{ rootPassword: ROOT_PASSWORD, requireRootPassword: true },
			);
			if (plan.errors.length > 0) {
				expect(plan.errors[0], media).toStartWith(`media_path '${media}'`);
				continue;
			}
			accepted += 1;
			const url = `/dedalo/${MEDIA_DIR}/image/thumb/x_test3_1.jpg`;
			const file = `${plan.answers.media_path}/image/thumb/x_test3_1.jpg`;
			for (const web of ['nginx', 'apache'] as const) {
				const ctx = productionPlanCtx({ ...NGINX_LE, web }, REPO_ROOT, extra);
				// Apache: the instance's own backend serves the files (owner ruling E4)
				const text =
					web === 'nginx'
						? // the media mapped by the site itself (the gated one includes root's copy, whose
							// alias web_site_gate_drill serves on a real nginx)
							renderNginxSite({
								...siteInputOf(ctx, certificatePaths(ctx)),
								mediaRules: null,
							})
						: (backendWrites(ctx, siteInputOf(ctx, certificatePaths(ctx)))[0]?.content ?? '');
				// no root but the ACME challenge's: no folder beside the media has an address
				expect([...text.matchAll(/^\s*root (\S+);$/gm)].map((match) => match[1])).toEqual(
					web === 'nginx' ? [ctx.paths.acmeDir] : [],
				);
				const nginxAlias = nginxLocations(text)
					.find((block) => block.header.includes(`/dedalo/${MEDIA_DIR}/`))
					?.directives.map((line) => /\balias "?([^";]+)"?;/.exec(line)?.[1])
					.find((target) => target !== undefined);
				const alias = /^\s*Alias \/dedalo\/(\S+) (\S+)$/m.exec(text);
				const resolved =
					web === 'nginx'
						? url.replace(`/dedalo/${MEDIA_DIR}/`, nginxAlias ?? 'no alias: ')
						: alias?.[1] === MEDIA_DIR
							? url.replace(`/dedalo/${MEDIA_DIR}`, alias[2] as string)
							: `no Alias for /dedalo/${MEDIA_DIR}`;
				expect(resolved, `${web} ${media || '(default)'}`).toBe(file);
			}
		}
		expect(accepted).toBe(7);
	});

	test('client_source: `published` serves the copy; `code` serves the code folder, publishes nothing and makes no /srv/dedalo', () => {
		for (const web of ['nginx', 'apache'] as const) {
			for (const source of ['published', 'code'] as const) {
				const ctx = productionPlanCtx({ ...NGINX_LE, web }, REPO_ROOT, { client_source: source });
				const code = source === 'code';
				const root = code
					? `${ctx.paths.instanceDir}/dedalo/client/dedalo`
					: `${ctx.paths.srv}/client/dedalo`;
				const text =
					web === 'nginx'
						? siteText(ctx, certificatePaths(ctx))
						: (backendWrites(ctx, siteInputOf(ctx, certificatePaths(ctx)))[0]?.content ?? '');
				expect(text, `${web} ${source}`).toContain(
					web === 'nginx' ? `alias ${root}/;` : `Alias /dedalo ${root}\n`,
				);
				const env = unitEnvironment(effective(ctx, 'dedalo-ts@.service'));
				expect(env.has('DEDALO_CLIENT_PUBLISH_DIR'), `${web} ${source}`).toBe(!code);
				expect(writableRoots(ctx.paths, ctx.answers).includes(ctx.paths.srv)).toBe(!code);
			}
		}
	});
});

// The repository's own templates are what the step writes (the source tree the root process reads).
test('the templates the step renders are the repository files (deploy/systemd/*@*)', () => {
	// Every template on disk is one the step renders: a new unit file that no step
	// installs (or a rendered one deleted from the tree) is red here.
	const onDisk = systemdTemplateNames();
	expect(onDisk.length).toBeGreaterThan(8);
	expect(onDisk).toEqual([...UNIT_TEMPLATES].sort());
	const row = OS_ROWS[2] as (typeof OS_ROWS)[number];
	for (const name of UNIT_TEMPLATES) {
		const source = readFileSync(join(REPO_ROOT, 'deploy/systemd', name), 'utf8');
		expect(renderTemplate(name, row, REPO_ROOT)).toBe(
			source.replace(/@@PG_SERVICE@@/g, row.pgService),
		);
	}
});

// ── (h) the engine unit's sandbox baseline (T1-26 / S15) ──────────────────────

/**
 * The path-independent systemd sandbox every engine unit carries — the single-instance
 * deploy/dedalo-ts.service and the instance template (whose comments give each line's
 * reason). The EFFECTIVE value is measured (template + drop-in, as systemd merges):
 * a drop-in that resets or widens a line is red here.
 */
const SANDBOX_BASELINE: Readonly<Record<string, string>> = Object.freeze({
	NoNewPrivileges: 'yes',
	CapabilityBoundingSet: '',
	RestrictSUIDSGID: 'yes',
	LockPersonality: 'yes',
	RestrictRealtime: 'yes',
	RestrictNamespaces: 'yes',
	ProtectKernelTunables: 'yes',
	ProtectKernelModules: 'yes',
	ProtectKernelLogs: 'yes',
	ProtectControlGroups: 'yes',
	ProtectClock: 'yes',
	ProtectHostname: 'yes',
	PrivateDevices: 'yes',
	ProtectProc: 'invisible',
	SystemCallArchitectures: 'native',
	RestrictAddressFamilies: 'AF_UNIX AF_INET AF_INET6 AF_NETLINK',
	// the file system is read-only except the drop-in's ReadWritePaths (owner C32, 2026-11-13)
	ProtectSystem: 'strict',
});

/**
 * Deliberately ABSENT, each for a measured engine need (the unit's comment says which):
 * JSC's JIT (MemoryDenyWriteExecute), /proc/cpuinfo (ProcSubset), runners surviving a
 * restart in the temp dir (PrivateTmp), an instance under /home (ProtectHome); the
 * read-only / inaccessible path lists (the engine's roots are OPENED, never narrowed
 * further — a narrowing list would be a second policy the manifest does not know).
 */
const SANDBOX_EXCLUDED: readonly string[] = Object.freeze([
	'MemoryDenyWriteExecute',
	'ProcSubset',
	'PrivateTmp',
	'ProtectHome',
	'ReadOnlyPaths',
	'InaccessiblePaths',
]);

/** The sandbox verdict of a merged unit: missing/different baseline lines and excluded keys present. */
function sandboxFaults(unit: ReadonlyMap<string, string[]>): string[] {
	const faults: string[] = [];
	for (const [key, expected] of Object.entries(SANDBOX_BASELINE)) {
		const values = unit.get(`Service.${key}`);
		if (values === undefined || values.length !== 1 || values[0] !== expected) {
			faults.push(`${key}=${expected} (found ${JSON.stringify(values ?? null)})`);
		}
	}
	for (const key of SANDBOX_EXCLUDED) {
		if (unit.has(`Service.${key}`)) faults.push(`${key} must not be set`);
	}
	return faults;
}

describe("the engine unit's sandbox baseline (h)", () => {
	for (const row of OS_ROWS) {
		test(`${row.id}: the EFFECTIVE instance server unit (template + drop-in) carries the baseline, nothing excluded`, () => {
			const ctx = productionPlanCtx({ os: row.id, web: 'nginx', tls: 'letsencrypt' });
			expect(sandboxFaults(effective(ctx, 'dedalo-ts@.service'))).toEqual([]);
		});
	}

	test('the single-instance deploy/dedalo-ts.service carries the same baseline, nothing excluded', () => {
		const single = readFileSync(join(REPO_ROOT, 'deploy/dedalo-ts.service'), 'utf8');
		expect(sandboxFaults(mergedUnit(single, []))).toEqual([]);
	});

	test('positive controls: a dropped line, a widening drop-in, an excluded key — each caught', () => {
		const single = readFileSync(join(REPO_ROOT, 'deploy/dedalo-ts.service'), 'utf8');
		expect(sandboxFaults(mergedUnit(single.replace(/^NoNewPrivileges=yes\n/m, ''), []))).toEqual([
			'NoNewPrivileges=yes (found null)',
		]);
		expect(sandboxFaults(mergedUnit(single, ['[Service]\nProtectSystem=full\n']))).toEqual([
			'ProtectSystem=strict (found ["full"])',
		]);
		expect(
			sandboxFaults(
				mergedUnit(single, ['[Service]\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE\n']),
			),
		).toEqual(['CapabilityBoundingSet= (found ["CAP_NET_BIND_SERVICE"])']);
		expect(sandboxFaults(mergedUnit(single, ['[Service]\nMemoryDenyWriteExecute=yes\n']))).toEqual([
			'MemoryDenyWriteExecute must not be set',
		]);
	});
});

// ── (i) the writable roots under ProtectSystem=strict (owner C32, 2026-11-13) ──

/**
 * The EFFECTIVE server unit's ReadWritePaths= (systemd's word split applied — each
 * root is QUOTED, L8) must cover every path the install answers make the engine
 * write: the install folder (tree, private, backups/code), the backup dir, MEDIA_PATH,
 * the client publish dir, the socket dir, the PostgreSQL socket dir, the temp dirs;
 * the manifest beside the drop-in carries the SAME list and names the re-render
 * command with the instance; the engine's own judge (core/install/writable_roots.ts) agrees.
 */
describe('the writable roots: ReadWritePaths= covers every answered path; the manifest is the same list (i)', () => {
	for (const layout of LAYOUTS) {
		for (const row of OS_ROWS) {
			test(`${layout.name}, ${row.id}: every answered path lies under a listed, quoted root; manifest = the list; the engine agrees`, () => {
				const ctx = productionPlanCtx(
					{ os: row.id, web: 'nginx', tls: 'letsencrypt' },
					REPO_ROOT,
					layout.extra,
				);
				const unit = effective(ctx, 'dedalo-ts@.service');
				const lines = unit.get('Service.ReadWritePaths') ?? [];
				expect(lines.length).toBeGreaterThanOrEqual(5);
				// each assignment is ONE quoted root (L8: a space in a folder name survives)
				for (const line of lines) expect(line, line).toMatch(/^"[^"]+"$/);
				const roots = lines.flatMap((line) => systemdWords(line));
				expect(roots).toEqual(writableRoots(ctx.paths, ctx.answers));
				const { paths, answers } = ctx;
				const pgSocket = answers.db_socket === '' ? '/var/run/postgresql' : answers.db_socket;
				const written = [
					paths.tree,
					paths.privateDir,
					paths.codeBackupRoot,
					paths.backupDir,
					paths.media,
					...(paths.clientPublish === null ? [] : [paths.clientPublish]),
					paths.socketDir,
					pgSocket,
					'/tmp',
					'/var/tmp',
				];
				const uncovered = written.filter(
					(path) => !roots.some((root) => pathUnderRoot(path, root)),
				);
				expect(uncovered).toEqual([]);
				// no root under another (the list is minimal), none relative, none the whole tree
				for (const root of roots) {
					expect(root.startsWith('/')).toBe(true);
					expect(root).not.toBe('/');
					expect(roots.filter((other) => other !== root && pathUnderRoot(root, other))).toEqual([]);
				}
				// the manifest beside the drop-in: the same list, the instance, the re-render command
				const manifests = instanceManifests(paths, answers, stampOf(ctx));
				expect(manifests.map((m) => m.path)).toEqual([writableRootsManifestPath(paths.instance)]);
				expect(
					manifests[0]?.path.startsWith(`${SYSTEMD_DIR}/dedalo-ts@${paths.instance}.service.d/`),
				).toBe(true);
				expect(manifests[0]?.path.endsWith('.conf')).toBe(false);
				const parsed = parseWritableRootsManifest(manifests[0]?.content ?? '');
				expect(typeof parsed).toBe('object');
				const manifest = parsed as WritableRootsManifest;
				expect(manifest.read_write_paths).toEqual(roots);
				expect(manifest.instance).toBe(paths.instance);
				expect(manifest.refresh).toBe(unitsRefreshCommand(paths));
				expect(manifest.refresh).toContain(`--instance ${paths.instance}`);
				// RCD-04: the installer's verb, never a file of the instance's tree
				expect(manifest.refresh).toContain('--refresh-units');
				expect(manifest.refresh).not.toContain(paths.instanceDir);
				// the drop-in names the manifest for the engine
				expect(unitEnvironment(unit).get('DEDALO_WRITABLE_ROOTS_MANIFEST')).toBe(
					manifests[0]?.path,
				);
				// the engine's judge: every written path passes; a path outside is named
				expect(
					writableRootsViolations(
						manifest.read_write_paths,
						written.map((path) => ({ label: 'x', path })),
					),
				).toEqual([]);
				expect(
					writableRootsViolations(manifest.read_write_paths, [
						{ label: 'MEDIA_PATH', path: '/data/elsewhere/dedalo/media' },
					]),
				).toEqual(['MEDIA_PATH /data/elsewhere/dedalo/media']);
				// RCD-33: the plan's places, by .env key — exactly the engine's planned keys
				expect(Object.keys(manifest.planned).sort()).toEqual([...PLANNED_KEYS].sort());
				// RCX-216: each planned value IS the value the plan writes into .env
				expect(manifest.planned).toEqual({
					MEDIA_PATH: answers.media_path,
					DEDALO_BACKUP_DIR: backupDbDir(answers),
					SERVER_UNIX_SOCKET: answers.unix_socket,
				});
				// … and the render's own planned places pass the engine's judge
				const planned = PLANNED_KEYS.map((key) => {
					const value = manifest.planned[key] as string;
					const path = key === 'SERVER_UNIX_SOCKET' ? dirname(value) : value;
					return { label: key, path, key, value };
				});
				expect(writableRootsViolations(manifest.read_write_paths, planned)).toEqual([]);
				// RCD-33 end to end: MEDIA_PATH moved in .env → the re-render (the SAME answers)
				// renders the SAME manifest, so the remedy is the plan's value, not the re-render
				const again = instanceManifests(paths, answers, stampOf(ctx))[0]?.content;
				expect(again).toBe(manifests[0]?.content);
				const scratchManifest = join(
					mkdtempSync(join(tmpdir(), 'dedalo_zzrcd33_render_')),
					'roots.json',
				);
				writeFileSync(scratchManifest, again ?? '');
				const moved = '/data/elsewhere/dedalo/media';
				const refusal = writableRootsRefusal(scratchManifest, [
					{ label: 'MEDIA_PATH', path: moved, key: 'MEDIA_PATH', value: moved },
				]);
				rmSync(dirname(scratchManifest), { recursive: true, force: true });
				expect(refusal).toContain(`MEDIA_PATH=${paths.media} in .env again`);
				expect(refusal).not.toContain(manifest.refresh);
			});
		}
	}

	test('positive controls: an unquoted root is caught by the quoting rule; a DB_SOCKET elsewhere is listed; a sibling prefix is not "under"', () => {
		expect(/^"[^"]+"$/.test('/home/ded_x')).toBe(false);
		const ctx = productionPlanCtx(NGINX_LE, REPO_ROOT, { db_socket: '/data/pg/sock' });
		expect(writableRoots(ctx.paths, ctx.answers)).toContain('/data/pg/sock');
		expect(writableRoots(ctx.paths, ctx.answers)).not.toContain('/var/run/postgresql');
		expect(pathUnderRoot('/home/ded_x2', '/home/ded_x')).toBe(false);
		expect(pathUnderRoot('/home/ded_x/dedalo', '/home/ded_x')).toBe(true);
		expect(pathUnderRoot('/anything', '/')).toBe(true);
		// a root under another listed root is dropped (the backup dir under the install folder)
		const nested = productionPlanCtx(NGINX_LE, REPO_ROOT, {
			backup_dir: `${ctx.answers.install_dir}/backups`,
		});
		const roots = writableRoots(nested.paths, nested.answers);
		expect(roots.filter((root) => root.startsWith(nested.paths.instanceDir))).toEqual([
			nested.paths.instanceDir,
		]);
	});
});

// ── (j) the shipped-template digest ledger (owner C33, 2026-11-13) ───────────

/**
 * deploy/systemd/shipped_digests.json remembers every render a release shipped,
 * so the installer upgrades its own earlier templates and still refuses a
 * stranger's. The law it must keep: EVERY TEMPLATE EDIT ADDS A DIGEST AND
 * REMOVES NONE — this tree's render (every OS row) and the committed HEAD's
 * render of every template are in it, and every digest HEAD's ledger holds is
 * still there.
 */
describe('the shipped-template digest ledger: append-only, current render and HEAD render present (j)', () => {
	const git = (...args: string[]): string => {
		const run = Bun.spawnSync(['git', '-C', REPO_ROOT, ...args]);
		if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.toString()}`);
		return run.stdout.toString();
	};
	const digestOf = (text: string) => sha256Text(text);

	test('the ledger parses, names exactly the templates, and holds the sha256 of EVERY current render (template × OS row)', () => {
		const ledger = readShippedDigests(REPO_ROOT);
		expect(Object.keys(ledger.templates).sort()).toEqual([...UNIT_TEMPLATES].sort());
		const missing: string[] = [];
		for (const name of UNIT_TEMPLATES) {
			for (const row of OS_ROWS) {
				const digest = digestOf(renderTemplate(name, row, REPO_ROOT));
				if (!isShippedDigest(ledger, name, digest)) missing.push(`${name} (${row.id}) ${digest}`);
			}
		}
		// RED when a template is edited and the ledger not: the edit must add its new digest
		// (bun run scripts/shipped_digests_update.ts appends exactly these)
		expect(missing, 'run: bun run scripts/shipped_digests_update.ts').toEqual([]);
		// no digest twice, every list non-empty
		for (const [name, digests] of Object.entries(ledger.templates)) {
			expect(digests.length, name).toBeGreaterThan(0);
			expect(new Set(digests).size, name).toBe(digests.length);
		}
	});

	/**
	 * Judged against GIT HISTORY, not HEAD: CI and the pre-push gate run on a clean
	 * checkout where HEAD IS the working tree, so a HEAD-only comparison compared
	 * every file with itself and could not fail (review 2026-11-14). Every COMMITTED
	 * render of every template (each commit that touched it, every OS row) must be in
	 * the ledger, and every committed version of the ledger must be a subset of this
	 * one — a regenerated or hand-pruned ledger reds here on the commit that ships
	 * it. Anti-vacuity: the history must be visible (full clones everywhere: CI
	 * checks out with fetch-depth 0), so a shallow run cannot pass by seeing nothing.
	 */
	const commitsTouching = (path: string): string[] =>
		git('log', '--format=%H', '--', path)
			.split('\n')
			.filter((sha) => sha !== '');
	const committedText = (sha: string, path: string): string | null => {
		const run = Bun.spawnSync(['git', '-C', REPO_ROOT, 'show', `${sha}:${path}`]);
		return run.exitCode === 0 ? run.stdout.toString() : null;
	};

	test('every COMMITTED render of every template (each commit that touched it × OS row) is in the ledger — the old digests survive every edit', () => {
		const ledger = readShippedDigests(REPO_ROOT);
		const missing: string[] = [];
		let judged = 0;
		for (const name of UNIT_TEMPLATES) {
			const shas = commitsTouching(`deploy/systemd/${name}`);
			expect(shas.length, `${name}: no committed version visible (shallow clone?)`).toBeGreaterThan(
				0,
			);
			for (const sha of shas) {
				const committed = committedText(sha, `deploy/systemd/${name}`);
				if (committed === null) continue; // the commit deleted it (a rename's old path)
				judged += 1;
				for (const row of OS_ROWS) {
					const digest = digestOf(committed.replace(/@@PG_SERVICE@@/g, row.pgService));
					if (!isShippedDigest(ledger, name, digest))
						missing.push(`${name} @${sha.slice(0, 10)} (${row.id}) ${digest}`);
				}
			}
		}
		// the server template has shipped more than once: the history leg judges real past renders
		expect(commitsTouching('deploy/systemd/dedalo-ts@.service').length).toBeGreaterThan(1);
		expect(judged).toBeGreaterThan(UNIT_TEMPLATES.length);
		expect(missing).toEqual([]);
	});

	test('every COMMITTED version of the ledger is a subset of this one (append-only: a digest once shipped is never dropped)', () => {
		const ledger = readShippedDigests(REPO_ROOT);
		const shas = commitsTouching(SHIPPED_DIGESTS_FILE);
		expect(shas.length, 'no committed ledger visible (shallow clone?)').toBeGreaterThan(0);
		const dropped: string[] = [];
		for (const sha of shas) {
			const text = committedText(sha, SHIPPED_DIGESTS_FILE);
			if (text === null) continue;
			const past = parseShippedDigests(text);
			if (typeof past === 'string') throw new Error(`${sha.slice(0, 10)}'s ledger: ${past}`);
			for (const [name, digests] of Object.entries(past.templates)) {
				for (const digest of digests) {
					if (!(ledger.templates[name] ?? []).includes(digest))
						dropped.push(`${name} ${digest} (shipped at ${sha.slice(0, 10)})`);
				}
			}
		}
		expect(dropped).toEqual([]);
		// anti-vacuity: a ledger missing one committed digest is caught
		const first = shas[shas.length - 1] as string;
		const oldest = parseShippedDigests(committedText(first, SHIPPED_DIGESTS_FILE) ?? '');
		if (typeof oldest === 'string') throw new Error(oldest);
		const [someName, someDigests] = Object.entries(oldest.templates)[0] as [string, string[]];
		const pruned = {
			...ledger,
			templates: {
				...ledger.templates,
				[someName]: (ledger.templates[someName] ?? []).filter((d) => d !== someDigests[0]),
			},
		};
		expect(
			isShippedDigest(
				pruned,
				someName as (typeof UNIT_TEMPLATES)[number],
				someDigests[0] as string,
			),
		).toBe(false);
	});

	/**
	 * The ledger is a TRUST list (review S3 #8): a digest in it is upgraded in place. So
	 * every digest must be a render this tree or some commit produced — a render made
	 * between two runs of the updater and never committed would otherwise make a hand-made
	 * file with those bytes "shipped".
	 */
	const strayDigests = (ledger: ReturnType<typeof readShippedDigests>): string[] => {
		const stray: string[] = [];
		for (const name of UNIT_TEMPLATES) {
			const known = new Set(OS_ROWS.map((row) => digestOf(renderTemplate(name, row, REPO_ROOT))));
			for (const sha of commitsTouching(`deploy/systemd/${name}`)) {
				const committed = committedText(sha, `deploy/systemd/${name}`);
				if (committed === null) continue;
				for (const row of OS_ROWS)
					known.add(digestOf(committed.replace(/@@PG_SERVICE@@/g, row.pgService)));
			}
			for (const digest of ledger.templates[name] ?? [])
				if (!known.has(digest)) stray.push(`${name} ${digest}`);
		}
		return stray;
	};

	test('every digest in the ledger is a render of this tree or of a commit (no stray trust)', () => {
		const ledger = readShippedDigests(REPO_ROOT);
		expect(Object.values(ledger.templates).flat().length).toBeGreaterThan(UNIT_TEMPLATES.length);
		expect(strayDigests(ledger)).toEqual([]);
		// positive control: a digest nothing rendered is named
		const planted = {
			...ledger,
			templates: {
				...ledger.templates,
				'dedalo-ts@.service': [...(ledger.templates['dedalo-ts@.service'] ?? []), 'f'.repeat(64)],
			},
		};
		expect(strayDigests(planted)).toEqual([`dedalo-ts@.service ${'f'.repeat(64)}`]);
	});

	test('positive controls: a digest no release shipped is not shipped; a malformed ledger is refused by its reason', () => {
		const ledger = readShippedDigests(REPO_ROOT);
		expect(isShippedDigest(ledger, 'dedalo-ts@.service', 'f'.repeat(64))).toBe(false);
		expect(
			isShippedDigest(ledger, 'dedalo-ts@.service', digestOf('[Service]\nExecStart=/x\n')),
		).toBe(false);
		expect(parseShippedDigests('{ not json')).toBe('not JSON');
		expect(parseShippedDigests('[]')).toBe('format undefined, expected 1');
		expect(parseShippedDigests('{"format":2,"templates":{}}')).toBe('format 2, expected 1');
		expect(parseShippedDigests('{"format":1}')).toBe('no templates map');
		expect(parseShippedDigests('{"format":1,"templates":{"a@.service":["xyz"]}}')).toBe(
			'a@.service: not a list of sha256 hex digests',
		);
		expect(
			typeof parseShippedDigests(readFileSync(join(REPO_ROOT, SHIPPED_DIGESTS_FILE), 'utf8')),
		).toBe('object');
	});
});

// ── (k) the SELinux module's shipped-render ledger (RCZ-038) ─────────────────

/**
 * deploy/selinux/shipped_digests.json remembers every render of the host-wide
 * dedalo_engine module a release shipped, so a second install on a host an earlier
 * release set up UPGRADES that module instead of refusing it as foreign (production/
 * selinux.ts moduleVerdict). The same laws as (j): the current render and every
 * COMMITTED render are in it, append-only against history, and nothing else is (no
 * stray trust). And the module is ADDITIVE (the upgrade applies at once to every instance
 * on the host, whatever release each runs): every rule line of every committed render —
 * every digest the ledger accepts — is still in the current one, a rule dropped reds here.
 * ONE named exemption (review S3 #4), {@link NEVER_RELEASED_ALONE}.
 */

/**
 * Committed renders whose rules the current module may drop, each with why no released
 * install ever loaded it. Shrink-only; a stale entry (no longer needed, or not older than
 * the engine domain) reds.
 */
const NEVER_RELEASED_ALONE: Readonly<Record<string, string>> = {
	'6b9d72f945':
		'the pre-domain render (httpd_t → unconfined_service_t): it and the engine domain (59a96b9058) were committed the same day and both first shipped in 7.0.0-beta.6, so only an unreleased checkout between the two ever loaded it',
};
describe('the SELinux module ledger: current and every committed render present, append-only, additive (k)', () => {
	const MODULE_TPL = 'deploy/selinux/dedalo_engine.cil.tpl';
	const render = (text: string) => text.replace('@@STAMP@@', 'dedalo-install');
	const git = (...args: string[]): string => {
		const run = Bun.spawnSync(['git', '-C', REPO_ROOT, ...args]);
		if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.toString()}`);
		return run.stdout.toString();
	};
	const committedRenders = (): { sha: string; text: string }[] =>
		git('log', '--format=%H', '--', MODULE_TPL)
			.split('\n')
			.filter((sha) => sha !== '')
			.map((sha) => ({ sha, text: render(git('show', `${sha}:${MODULE_TPL}`)) }));
	const ledger = () => readDigestLedger(MODULE_DIGESTS_FILE, REPO_ROOT).templates;
	const rules = (text: string) =>
		text
			.split('\n')
			.map((line) => line.trim())
			.filter((line) => line !== '' && !line.startsWith(';'));
	/** Each committed render's rule lines the current render lacks (exempt renders skipped). */
	const droppedRules = (current: ReadonlySet<string>): string[] =>
		committedRenders()
			.filter(({ sha }) => !Object.keys(NEVER_RELEASED_ALONE).some((e) => sha.startsWith(e)))
			.flatMap(({ sha, text }) =>
				rules(text)
					.filter((line) => !current.has(line))
					.map((line) => `${sha.slice(0, 10)}: ${line}`),
			);
	/** Ledger digests that neither the current nor any committed render produced (review S3 #8). */
	const strays = (digests: readonly string[]): string[] => {
		const known = new Set([
			sha256Text(render(readFileSync(join(REPO_ROOT, MODULE_TPL), 'utf8'))),
			...committedRenders().map(({ text }) => sha256Text(text)),
		]);
		return digests.filter((digest) => !known.has(digest));
	};

	test('the ledger names exactly the module and holds the current render and every committed one', () => {
		expect(Object.keys(ledger())).toEqual([MODULE_LEDGER_NAME]);
		const digests = ledger()[MODULE_LEDGER_NAME] ?? [];
		expect(new Set(digests).size).toBe(digests.length);
		const current = render(readFileSync(join(REPO_ROOT, MODULE_TPL), 'utf8'));
		expect(digests, 'add the new render digest to the ledger').toContain(sha256Text(current));
		const renders = committedRenders();
		expect(renders.length, 'no committed render visible (shallow clone?)').toBeGreaterThan(2);
		expect(
			renders.filter(({ text }) => !digests.includes(sha256Text(text))).map(({ sha }) => sha),
		).toEqual([]);
	});

	test('append-only: every digest any committed ledger held is still there', () => {
		const shas = git('log', '--format=%H', '--', MODULE_DIGESTS_FILE)
			.split('\n')
			.filter((sha) => sha !== '');
		expect(shas.length, 'no committed ledger visible (shallow clone?)').toBeGreaterThan(0);
		const now = ledger()[MODULE_LEDGER_NAME] ?? [];
		const dropped: string[] = [];
		for (const sha of shas) {
			const past = parseShippedDigests(git('show', `${sha}:${MODULE_DIGESTS_FILE}`));
			if (typeof past === 'string') throw new Error(`${sha.slice(0, 10)}: ${past}`);
			for (const digest of past.templates[MODULE_LEDGER_NAME] ?? [])
				if (!now.includes(digest)) dropped.push(`${digest} (${sha.slice(0, 10)})`);
		}
		expect(dropped).toEqual([]);
	});

	test('no stray trust: every ledger digest is the current render or a committed one', () => {
		const digests = ledger()[MODULE_LEDGER_NAME] ?? [];
		expect(digests.length).toBeGreaterThan(2);
		expect(strays(digests)).toEqual([]);
		// positive control: a digest nothing rendered is named
		expect(strays([...digests, 'f'.repeat(64)])).toEqual(['f'.repeat(64)]);
	});

	test('additive: every rule line of every committed render the ledger accepts is in the current render', () => {
		const current = new Set(rules(readFileSync(join(REPO_ROOT, MODULE_TPL), 'utf8')));
		// floors (review S3 #14): the walk read real rules, from every committed render
		expect(current.size).toBeGreaterThan(5);
		const renders = committedRenders();
		expect(renders.length).toBeGreaterThan(2);
		expect(renders.filter(({ text }) => rules(text).length === 0).map(({ sha }) => sha)).toEqual(
			[],
		);
		expect(droppedRules(current)).toEqual([]);
		// positive control through the SAME derivation: a current render lacking one rule of
		// the engine-domain render names exactly that rule
		const domain = renders.find(({ sha }) => sha.startsWith('59a96b9058'));
		expect(domain, 'the engine-domain commit is visible').toBeDefined();
		const victim = rules(domain?.text ?? '').find((line) => line.startsWith('(allow')) ?? '';
		expect(victim).not.toBe('');
		const lacking = new Set([...current].filter((line) => line !== victim));
		expect(droppedRules(lacking).some((line) => line.endsWith(`: ${victim}`))).toBe(true);
	});

	test('the exemptions are needed and older than the engine domain (shrink-only)', () => {
		const current = new Set(rules(readFileSync(join(REPO_ROOT, MODULE_TPL), 'utf8')));
		const renders = committedRenders();
		const epoch = renders.findIndex(({ sha }) => sha.startsWith('59a96b9058'));
		expect(epoch).toBeGreaterThan(-1);
		expect(Object.keys(NEVER_RELEASED_ALONE).length).toBeLessThanOrEqual(1);
		for (const prefix of Object.keys(NEVER_RELEASED_ALONE)) {
			const at = renders.findIndex(({ sha }) => sha.startsWith(prefix));
			// git log lists newest first: an exempt render comes AFTER the domain in the list
			expect(at, `${prefix} is not older than the engine domain`).toBeGreaterThan(epoch);
			const exempt = renders[at];
			expect(
				rules(exempt?.text ?? '').some((line) => !current.has(line)),
				`${prefix}: every rule is still there — the exemption is stale, remove it`,
			).toBe(true);
		}
	});
});

// ── (g) an unknown name reaches no instance (campaign 3 C3-30) ──────────────

/** The plan context of `variant` with the web facts `web` (a second instance, an operator's default…). */
function withWeb(
	variant: HostVariant,
	web: Partial<HostPlanCtx['facts']['web']>,
	extra: Record<string, unknown> = {},
): HostPlanCtx {
	const ctx = productionPlanCtx(variant, REPO_ROOT, extra);
	return { ...ctx, facts: { ...ctx.facts, web: { ...ctx.facts.web, ...web } } };
}

/** The catch-all writes among the site step's commands. */
function catchAllWrites(ctx: HostPlanCtx): HostCommand[] {
	const path = catchAllPath(ctx.row.web.nginx);
	return siteCommands(ctx).filter((command) => command.kind === 'write' && command.path === path);
}

/** nginx server blocks of a text. */
function nginxBlocks(text: string): string[] {
	return text.split(/^server \{$/m).slice(1);
}

/** Is a Docker image present here (the real-server checks run only then)? */
function imageReady(image: string): boolean {
	return spawnSync('docker', ['image', 'inspect', image], { timeout: 20_000 }).status === 0;
}

describe('nginx: the host-wide catch-all (g — campaign 3 C3-30)', () => {
	const NGINX = HOST_VARIANTS.filter((variant) => variant.web === 'nginx');

	for (const variant of NGINX) {
		test(`${variantName(variant)}: the FIRST instance writes it — 80 and 443, serving nothing, the default by ORDER only`, () => {
			const ctx = productionPlanCtx(variant);
			const writes = catchAllWrites(ctx);
			expect(writes).toHaveLength(1);
			const text = (writes[0] as { content: string }).content;
			expect(text.startsWith(`${CATCH_ALL_STAMP}\n`)).toBe(true);
			const blocks = nginxBlocks(text);
			expect(blocks).toHaveLength(2);
			expect(blocks[0]).toMatch(/listen 80;[\s\S]*listen \[::\]:80;[\s\S]*return 444;/);
			expect(blocks[1]).toMatch(/listen 443 ssl;[\s\S]*ssl_reject_handshake on;/);
			// Never `default_server`: an operator's (Debian's own, installed WITH nginx, after the
			// System check) would make nginx -t refuse two defaults on one port (the Debian drill).
			expect(blocks.join('')).not.toContain('default_server');
			// The default by ORDER: it sorts before every instance's site in the same directory.
			expect(
				(writes[0] as { path: string }).path < ctx.row.web.nginx.sitePath.replace('<i>', 'a'),
			).toBe(true);
			for (const block of blocks)
				expect(block).not.toMatch(/proxy_pass|root |alias |ssl_certificate/);
		});

		test(`${variantName(variant)}: a SECOND instance (the catch-all is the installer's already) does not duplicate it`, () => {
			expect(catchAllWrites(withWeb(variant, { catchAll: 'ours' }))).toEqual([]);
			expect(catchAllWrites(productionPlanCtx(variant))).toHaveLength(1);
		});
	}

	test('Apache never gets a catch-all file (its vhosts guard their own name — below)', () => {
		const apache = HOST_VARIANTS.filter((variant) => variant.web === 'apache');
		expect(apache.length).toBeGreaterThan(0);
		for (const variant of apache) {
			const ctx = productionPlanCtx(variant);
			const path = catchAllPath(ctx.row.web.apache);
			expect(siteCommands(ctx).filter((c) => c.kind === 'write' && c.path === path)).toEqual([]);
		}
	});

	test("a file the installer did not write at the catch-all's path: never overwritten, said so", () => {
		const ctx = withWeb(NGINX_LE, { catchAll: 'foreign' });
		expect(catchAllWrites(ctx)).toEqual([]);
		expect(catchAllTold(ctx).join('\n')).toContain('is not the installer');
	});

	test("an operator's default_server on 80 stays the default — said so; the catch-all never clashes with it", () => {
		const dump =
			'# configuration file /etc/nginx/sites-enabled/default:\nserver {\n\tlisten 80 default_server;\n\tlisten [::]:80 default_server;\n\troot /var/www/html;\n}\n';
		const sites = nginxSites(dump);
		expect(sites[0]?.defaults).toEqual(['80']);
		const ctx = withWeb(NGINX_LE, {
			defaults: sites.flatMap((site) =>
				(site.defaults ?? []).map((port) => ({ port, file: site.file })),
			),
		});
		const text = (catchAllWrites(ctx)[0] as { content: string }).content;
		expect(nginxBlocks(text)).toHaveLength(2);
		expect(catchAllTold(ctx).join('\n')).toContain(
			'port 80: the default site stays yours (/etc/nginx/sites-enabled/default, default_server)',
		);
		// The installer's own catch-all is never taken for an operator's default.
		expect(
			keptPorts(
				withWeb(NGINX_LE, {
					defaults: [{ port: '80', file: '/etc/nginx/conf.d/dedalo-00-default.conf' }],
				}),
			),
		).toEqual([]);
	});

	test('an instance on other ports: no catch-all (it covers the standard ports only)', () => {
		const files = HOST_VARIANTS.find((v) => v.web === 'nginx' && v.tls === 'files') as HostVariant;
		expect(
			catchAllWrites(
				productionPlanCtx(files, REPO_ROOT, { http_port: '8080', https_port: '8443' }),
			),
		).toEqual([]);
		expect(catchAllWrites(productionPlanCtx(files))).toHaveLength(1);
	});

	/** The full stack's own pinned nginx (T1-17: the stack file is the one spelling). */
	const NGINX_IMAGE = stackServiceImage(REPO_ROOT, 'docker-compose.yml', 'nginx');
	/** Run nginx in `image` over `files` (conf.d), then `requests` (one wget each); answers stdout. */
	function realNginx(files: Record<string, string>, requests: Record<string, string>): string {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo_catch_all_'));
		try {
			for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
			const script = [
				'nginx -t 2>&1 || exit 9',
				'nginx',
				'sleep 1',
				...Object.entries(requests).map(
					([tag, host]) =>
						`echo "${tag}[$(wget -qO- --header "Host: ${host}" http://127.0.0.1/ 2>&1; echo "exit=$?")]"`,
				),
			].join('\n');
			return spawnSync(
				'docker',
				['run', '--rm', '-v', `${dir}:/etc/nginx/conf.d:ro`, NGINX_IMAGE, 'sh', '-c', script],
				{ encoding: 'utf8', timeout: 120_000 },
			).stdout;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	test.skipIf(!imageReady(NGINX_IMAGE))(
		`real nginx (${NGINX_IMAGE}): an unknown name is refused, the site's name answers; an operator's default_server stays the default and passes nginx -t (skipped without Docker or the image)`,
		() => {
			const ctx = productionPlanCtx(NGINX_LE);
			const catchAll = (catchAllWrites(ctx)[0] as { content: string }).content;
			// The image's own default.conf is replaced by the mount: our file and one site.
			const site = `server {\n\tlisten 80;\n\tlisten [::]:80;\n\tserver_name ${ctx.answers.server_name};\n\treturn 200 "instance\\n";\n}\n`;
			const alone = realNginx(
				{ 'dedalo-00-default.conf': catchAll, [`dedalo-${ctx.paths.instance}.conf`]: site },
				{ KNOWN: ctx.answers.server_name, UNKNOWN: 'museo.unknown.example' },
			);
			expect(alone).toContain('test is successful');
			expect(alone).toContain('KNOWN[instance');
			expect(alone).not.toMatch(/UNKNOWN\[instance/);
			expect(alone).toMatch(/UNKNOWN\[[^\]]*exit=[1-9]/);
			// Debian's own default site (default_server on 80), loaded AFTER ours: no clash, it stays.
			const operator =
				'server {\n\tlisten 80 default_server;\n\tlisten [::]:80 default_server;\n\treturn 200 "operator\\n";\n}\n';
			const beside = realNginx(
				{
					'dedalo-00-default.conf': catchAll,
					[`dedalo-${ctx.paths.instance}.conf`]: site,
					'zz-operator-default.conf': operator,
				},
				{ KNOWN: ctx.answers.server_name, UNKNOWN: 'museo.unknown.example' },
			);
			expect(beside).toContain('test is successful');
			expect(beside).toContain('KNOWN[instance');
			expect(beside).toContain('UNKNOWN[operator');
		},
		200_000,
	);
});

describe('Apache: every vhost refuses any Host but its own (g — campaign 3 C3-30)', () => {
	for (const variant of HOST_VARIANTS.filter((v) => v.web === 'apache')) {
		test(`${variantName(variant)}: both vhosts guard the name (421) before anything else rewrites or proxies`, () => {
			const ctx = productionPlanCtx(variant);
			const text = siteText(ctx, certificatePaths(ctx));
			const name = escapeRegExp(ctx.answers.server_name);
			for (const port of [ctx.answers.http_port, ctx.answers.https_port]) {
				const vhost = text.slice(text.indexOf(`<VirtualHost *:${port}>`));
				const body = vhost.slice(0, vhost.indexOf('</VirtualHost>'));
				const guard = body.indexOf(`RewriteCond %{HTTP_HOST} !^${name}(:${port})?$ [NC]`);
				expect(guard, `port ${port}`).toBeGreaterThan(-1);
				expect(body.slice(guard)).toMatch(/^RewriteCond [^\n]*\n\tRewriteRule \^ - \[R=421,L\]/);
				expect(body.indexOf('RewriteEngine On')).toBeLessThan(guard);
				// Nothing is proxied or redirected before the guard.
				for (const before of ['ProxyPass ', 'RewriteRule ^ https://']) {
					const at = body.indexOf(before);
					if (at !== -1) expect(at, `${before} on ${port}`).toBeGreaterThan(guard);
				}
			}
		});
	}

	const HTTPD_IMAGE = 'httpd:2.4-alpine';
	test.skipIf(!imageReady(HTTPD_IMAGE))(
		`real Apache (${HTTPD_IMAGE}): the site's own name is redirected, any other Host gets 421 (skipped without Docker or the image)`,
		() => {
			const dir = mkdtempSync(join(tmpdir(), 'dedalo_apache_guard_'));
			try {
				const variant = HOST_VARIANTS.find(
					(v) => v.web === 'apache' && v.tls === 'letsencrypt',
				) as HostVariant;
				const ctx = productionPlanCtx(variant);
				// Stage 1 (the plain-HTTP vhost): no certificate, no proxy module needed.
				const site = siteText(ctx, null).replace(/\/var\/lib\/dedalo-install\/acme\/\w+/g, '/tmp');
				writeFileSync(join(dir, 'site.conf'), site);
				const script = [
					"sed -i 's|^#LoadModule rewrite_module|LoadModule rewrite_module|' /usr/local/apache2/conf/httpd.conf",
					'mkdir -p /var/www/empty',
					'echo "Include /site/site.conf" >> /usr/local/apache2/conf/httpd.conf',
					'httpd -t 2>&1 || exit 9',
					'httpd -k start; sleep 1',
					// One raw request each (busybox: no curl): the status line only.
					`printf 'GET /x HTTP/1.1\\r\\nHost: ${ctx.answers.server_name}\\r\\nConnection: close\\r\\n\\r\\n' | nc 127.0.0.1 80 | head -1 | sed 's/^/KNOWN[/; s/ [A-Za-z].*$/]/'`,
					"printf 'GET /x HTTP/1.1\\r\\nHost: museo.unknown.example\\r\\nConnection: close\\r\\n\\r\\n' | nc 127.0.0.1 80 | head -1 | sed 's/^/UNKNOWN[/; s/ [A-Za-z].*$/]/'",
				].join('\n');
				const run = spawnSync(
					'docker',
					['run', '--rm', '-v', `${dir}:/site:ro`, HTTPD_IMAGE, 'sh', '-c', script],
					{ encoding: 'utf8', timeout: 120_000 },
				);
				expect(run.stdout).toContain('Syntax OK');
				expect(run.stdout).toContain('KNOWN[HTTP/1.1 301]');
				expect(run.stdout).toContain('UNKNOWN[HTTP/1.1 421]');
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
		150_000,
	);
});

// ── RCX-085 (W8 review1 #6): the SHIPPED deploy/ web configs carry the symlink policy ──

/** nginx text without `#` comments (no directive in these files quotes a `#`). */
function nginxWithoutComments(text: string): string {
	return text
		.split('\n')
		.map((line) => line.replace(/#.*$/, ''))
		.join('\n');
}

/** Each top-level `server { … }` block: its whole body and its depth-1 directives. */
function nginxServerBlocks(text: string): { body: string; direct: string[] }[] {
	const clean = nginxWithoutComments(text);
	const blocks: { body: string; direct: string[] }[] = [];
	for (const match of clean.matchAll(/(^|\n)\s*server\s*\{/g)) {
		let depth = 1;
		let at = (match.index ?? 0) + match[0].length;
		const start = at;
		let directive = '';
		const direct: string[] = [];
		for (; at < clean.length && depth > 0; at++) {
			const char = clean[at] as string;
			if (char === '{') {
				depth++;
				directive = '';
			} else if (char === '}') {
				depth--;
				directive = '';
			} else if (char === ';') {
				if (depth === 1) direct.push(`${directive.trim().replace(/\s+/g, ' ')};`);
				directive = '';
			} else directive += char;
		}
		blocks.push({ body: clean.slice(start, at - 1), direct });
	}
	return blocks;
}

describe('RCX-085: the shipped deploy/ web configs follow a symlink only when the owner matches', () => {
	// Every shipped nginx file, the TLS template included (RCY-187: a spelled-out list
	// skipped it) — derived from the corpus, never named here.
	const shipped = nginxConfNames().map((name) => `deploy/${name}`);
	test('the corpus holds the three shipped nginx files (a lister that read nothing is red)', () => {
		expect(shipped.length).toBeGreaterThanOrEqual(3);
	});
	for (const file of shipped) {
		test(`${file}: every server block that serves files carries NGINX_SYMLINK_POLICY; nothing overrides it`, () => {
			const blocks = nginxServerBlocks(readFileSync(join(REPO_ROOT, file), 'utf8'));
			const serving = blocks.filter((block) => /(^|[\s;{])(root|alias)\s+\S/.test(block.body));
			// floor: the file has a serving block at all (a parse that read nothing is red)
			expect(serving.length, file).toBeGreaterThanOrEqual(1);
			for (const block of serving) {
				expect(block.direct, file).toContain(NGINX_SYMLINK_POLICY);
			}
			for (const block of blocks) {
				for (const line of block.body.match(/disable_symlinks[^;]*;/g) ?? []) {
					expect(line.replace(/\s+/g, ' '), file).toBe(NGINX_SYMLINK_POLICY);
				}
			}
		});
	}

	test('deploy/apache-backend.conf: the media and client <Directory> blocks are -FollowSymLinks +SymLinksIfOwnerMatch, never AllowOverride All; the host vhost reads no instance directory', () => {
		const uncommented = (name: string) =>
			readFileSync(join(REPO_ROOT, 'deploy', name), 'utf8')
				.split('\n')
				.filter((line) => !/^\s*#/.test(line))
				.join('\n');
		const directories = (text: string) =>
			[...text.matchAll(/<Directory\s+([^>]+)>([\s\S]*?)<\/Directory>/g)].map((match) => ({
				dir: (match[1] as string).trim(),
				body: match[2] as string,
			}));
		// Owner ruling E4: the host vhost serves no file of the instance (the reference
		// is files TLS: no ACME webroot either)
		const host = uncommented('apache.conf');
		expect(directories(host)).toEqual([]);
		expect(host).not.toMatch(/^\s*Alias\b/m);
		expect(host).not.toMatch(/\+FollowSymLinks|AllowOverride\s+All\b/);
		const text = uncommented('apache-backend.conf');
		const all = directories(text);
		// the backend's filesystem root: nothing served, nothing overridable; a link above
		// the trees is the operator's layout (the distribution's own <Directory /> default)
		const root = all.find((block) => block.dir === '/');
		expect(root?.body).toMatch(/^\s*Options FollowSymLinks$/m);
		expect(root?.body).toMatch(/^\s*AllowOverride None$/m);
		expect(root?.body).toMatch(/^\s*Require all denied$/m);
		const blocks = all.filter((block) => block.dir !== '/');
		const dirs = blocks.map((block) => block.dir);
		expect(dirs.some((dir) => dir.endsWith('/media'))).toBe(true);
		expect(dirs.some((dir) => dir.endsWith('/client/dedalo'))).toBe(true);
		for (const block of blocks) {
			const options = block.body.match(/^\s*Options\s+(.+)$/gm) ?? [];
			expect(options.length, block.dir).toBeGreaterThanOrEqual(1);
			for (const line of options) {
				const words = line.trim().split(/\s+/).slice(1);
				expect(words, block.dir).toContain('-FollowSymLinks');
				expect(words, block.dir).toContain('+SymLinksIfOwnerMatch');
				expect(words, block.dir).not.toContain('+FollowSymLinks');
				expect(words, block.dir).not.toContain('FollowSymLinks');
			}
			for (const line of block.body.match(/^\s*AllowOverride\s+(.+)$/gm) ?? []) {
				const words = line.trim().split(/\s+/).slice(1);
				expect(words, block.dir).not.toContain('All');
				// a bare `Options` override is Options=All: a .htaccess could turn FollowSymLinks back on
				expect(words, block.dir).not.toContain('Options');
			}
		}
		// nowhere outside a <Directory> either
		expect(text).not.toMatch(/\+FollowSymLinks|AllowOverride\s+All\b/);
	});
});

// Review E4 #6: the media rules run inside an Apache instance's OWN backend, which loads
// only BACKEND_MODULES — a module the rules (or the addon grammar) name must be one of
// them, or its <IfModule> block is skipped in silence (an unwrapped directive refuses).
describe('owner ruling E4: the backend loads every module the media rules name', () => {
	const moduleOf = (ifModule: string) => ifModule.replace(/^mod_/, '').replace(/\.c$/, '');
	test('every <IfModule> the addon grammar allows', () => {
		expect(ADDON_IFMODULES.size).toBeGreaterThan(0);
		for (const name of ADDON_IFMODULES) expect(BACKEND_MODULES, name).toContain(moduleOf(name));
	});
	test('every <IfModule> the generated .htaccess carries, in every mode', () => {
		const seen = new Set<string>();
		for (const mode of ['off', 'private', 'publication'] as const) {
			const text = buildHtaccess(mode, mode === 'publication' ? ['thumb'] : [], []);
			for (const m of text.matchAll(/<IfModule\s+!?(mod_[a-z_]+\.c)>/g)) seen.add(m[1] as string);
		}
		expect(seen.size).toBeGreaterThan(0);
		for (const name of seen) expect(BACKEND_MODULES, name).toContain(moduleOf(name));
	});
});

// RCZ-155: the backend's loopback port is reachable by every local account, and the proxy
// secret is judged only once the request line and headers are read — so the read itself must
// be bounded, or a few hundred slow connections hold every worker (then the host Apache's
// proxying workers). The bound is mod_reqtimeout, loaded in every row's backend render, and
// no line of that render may switch it off (a `RequestReadTimeout … =0` turns a phase off).
// Measured on the render the installer writes, per Apache row.
describe('RCZ-155: every Apache backend bounds the request read (mod_reqtimeout)', () => {
	const apacheRows = OS_ROWS.filter((row) => row.web.apache.backend !== undefined);
	const renderFor = (os: (typeof OS_ROWS)[number]['id']) => {
		const ctx = productionPlanCtx({ ...NGINX_LE, os, web: 'apache' }, REPO_ROOT);
		return backendWrites(ctx, siteInputOf(ctx, certificatePaths(ctx)))[0]?.content ?? '';
	};
	const loadsReqtimeout = (text: string) =>
		/^\s*LoadModule reqtimeout_module \S+\/mod_reqtimeout\.so$/m.test(text);
	const disablesIt = (text: string) => /^\s*RequestReadTimeout\b[^\n]*=\s*0(?![\d-])/im.test(text);
	test('every Apache row loads it, from its own module dir, and never turns a phase off', () => {
		expect(apacheRows.length).toBeGreaterThan(1);
		for (const row of apacheRows) {
			const text = renderFor(row.id);
			expect(text.length, row.id).toBeGreaterThan(0);
			expect(text, row.id).toContain(`${row.web.apache.backend?.moduleDir}/mod_reqtimeout.so`);
			expect(loadsReqtimeout(text), row.id).toBe(true);
			expect(disablesIt(text), row.id).toBe(false);
		}
	});
	test('the shipped reference backend carries it too', () => {
		const text = readFileSync(join(REPO_ROOT, 'deploy/apache-backend.conf'), 'utf8');
		expect(loadsReqtimeout(text)).toBe(true);
		expect(disablesIt(text)).toBe(false);
	});
	test('positive controls: an absent module and a disabled phase are caught', () => {
		expect(loadsReqtimeout('LoadModule proxy_module /x/mod_proxy.so')).toBe(false);
		expect(disablesIt('RequestReadTimeout header=0 body=20')).toBe(true);
		expect(disablesIt('RequestReadTimeout header=20-40,MinRate=500 body=20,MinRate=500')).toBe(
			false,
		);
	});
});

// RCZ-155 owner ruling (2026-12-18): the bounds are RENDERED, so they are visible and gated —
// the backend names mod_reqtimeout's limits explicitly (the module defaults), keeps
// `Timeout 300` (long uploads/exports), and leaves MaxRequestWorkers to the MPM default
// (nothing rendered); the host vhost's proxy to the backend fails a dead backend fast
// (connectiontimeout=5) and waits as long as the backend may (timeout=300).
describe('RCZ-155 owner ruling: the rendered read and proxy bounds', () => {
	const READ_BOUND = 'RequestReadTimeout header=20-40,MinRate=500 body=20,MinRate=500';
	const apacheRows = OS_ROWS.filter((row) => row.web.apache.backend !== undefined);
	const ctxFor = (os: (typeof OS_ROWS)[number]['id']) =>
		productionPlanCtx({ ...NGINX_LE, os, web: 'apache' }, REPO_ROOT);
	const backendFor = (os: (typeof OS_ROWS)[number]['id']) => {
		const ctx = ctxFor(os);
		return backendWrites(ctx, siteInputOf(ctx, certificatePaths(ctx)))[0]?.content ?? '';
	};
	const linesOf = (text: string, pattern: RegExp) =>
		text
			.split('\n')
			.filter((line) => pattern.test(line))
			.map((line) => line.trim());
	const backendProxies = (site: string) =>
		linesOf(site, /^\s*ProxyPass\s+\S+\s+http:\/\/127\.0\.0\.1:\d+\//);
	const judgeBackend = (text: string) => ({
		readBound: linesOf(text, /^\s*RequestReadTimeout\b/),
		timeout: linesOf(text, /^\s*Timeout\b/),
		workers: linesOf(text, /MaxRequestWorkers|MaxClients/),
	});
	const WANT_BACKEND = { readBound: [READ_BOUND], timeout: ['Timeout 300'], workers: [] };
	const proxyBoundOk = (line: string) =>
		/\sconnectiontimeout=5(\s|$)/.test(line) && /\stimeout=300(\s|$)/.test(line);
	test('every Apache row: the backend renders the read bound once, Timeout 300, no worker cap', () => {
		expect(apacheRows.length).toBeGreaterThan(1);
		for (const row of apacheRows) {
			const text = backendFor(row.id);
			expect(text.length, row.id).toBeGreaterThan(0);
			expect(judgeBackend(text), row.id).toEqual(WANT_BACKEND);
		}
	});
	test('every Apache row: each host proxy to the backend carries connectiontimeout=5 timeout=300', () => {
		for (const row of apacheRows) {
			const ctx = ctxFor(row.id);
			const site = siteText(ctx, certificatePaths(ctx));
			const proxies = backendProxies(site);
			expect(proxies.length, row.id).toBeGreaterThan(0);
			for (const line of proxies) expect(proxyBoundOk(line), `${row.id}: ${line}`).toBe(true);
			expect(linesOf(site, /MaxRequestWorkers|MaxClients/), row.id).toHaveLength(0);
		}
	});
	test('the shipped references carry the same lines', () => {
		const backend = readFileSync(join(REPO_ROOT, 'deploy/apache-backend.conf'), 'utf8');
		expect(judgeBackend(backend)).toEqual(WANT_BACKEND);
		const site = readFileSync(join(REPO_ROOT, 'deploy/apache.conf'), 'utf8');
		const proxies = backendProxies(site);
		expect(proxies.length).toBeGreaterThan(0);
		for (const line of proxies) expect(proxyBoundOk(line), line).toBe(true);
	});
	test('positive controls: a missing/changed bound, a worker cap and an unbounded proxy are caught', () => {
		expect(judgeBackend('Timeout 300\n')).not.toEqual(WANT_BACKEND);
		expect(
			judgeBackend('RequestReadTimeout header=20-40,MinRate=500 body=0\nTimeout 300\n'),
		).not.toEqual(WANT_BACKEND);
		expect(judgeBackend(`${READ_BOUND}\nTimeout 60\n`)).not.toEqual(WANT_BACKEND);
		expect(judgeBackend(`${READ_BOUND}\nTimeout 300\nMaxRequestWorkers 50\n`)).not.toEqual(
			WANT_BACKEND,
		);
		expect(judgeBackend(`${READ_BOUND}\nTimeout 300\n`)).toEqual(WANT_BACKEND);
		expect(backendProxies('\tProxyPass / http://127.0.0.1:648/')).toHaveLength(1);
		expect(proxyBoundOk('ProxyPass / http://127.0.0.1:648/')).toBe(false);
		expect(proxyBoundOk('ProxyPass / http://127.0.0.1:648/ timeout=300')).toBe(false);
		expect(proxyBoundOk('ProxyPass / http://127.0.0.1:648/ connectiontimeout=5 timeout=3000')).toBe(
			false,
		);
		expect(proxyBoundOk('ProxyPass / http://127.0.0.1:648/ connectiontimeout=5 timeout=300')).toBe(
			true,
		);
	});
});

// Review E4 #1: the backend binds a PRIVILEGED port (no other local account can take it
// while the backend is down) with the one capability that needs, and the drop-in keeps
// that capability to its own port — never the host's 80/443. Measured on the EFFECTIVE
// unit (template + the instance's drop-in, as systemd merges them).
describe('owner ruling E4: the backend unit — one capability, one port', () => {
	for (const row of OS_ROWS) {
		test(`${row.id}: CAP_NET_BIND_SERVICE only, NoNewPrivileges, bind allowed on its port alone; the range is privileged`, () => {
			const ctx = productionPlanCtx({ os: row.id, web: 'apache', tls: 'letsencrypt' });
			const backend = {
				instance: ctx.paths.instance,
				port: BACKEND_PORT_FIRST,
				files: backendFiles('/etc/x/dedalo/demo'),
				dir: '/etc/x/dedalo/demo',
				moduleDir: '/usr/lib/x',
			};
			const unit = mergedUnit(renderTemplate('dedalo-web@.service', ctx.row, ctx.source), [
				renderBackendDropin('# stamp', backend, ctx.paths.group, '/usr/sbin/httpd'),
			]);
			expect(unit.get('Service.CapabilityBoundingSet')).toEqual(['CAP_NET_BIND_SERVICE']);
			expect(unit.get('Service.AmbientCapabilities')).toEqual(['CAP_NET_BIND_SERVICE']);
			expect(unit.get('Service.NoNewPrivileges')).toEqual(['yes']);
			expect(unit.get('Service.SocketBindDeny')).toEqual(['any']);
			expect(unit.get('Service.SocketBindAllow')).toEqual([`tcp:${BACKEND_PORT_FIRST}`]);
			expect(unit.get('Service.User')).toEqual([`dw_${ctx.paths.instance}`]);
			expect(BACKEND_PORT_LAST).toBeLessThan(1024);
		});
	}

	// The run holds no port the SELinux targeted policy defines for a service of its own
	// (corenetwork.te.in, fedora-selinux/selinux-policy rawhide, read 2026-12-12 — every
	// tcp network_port in 512–1023): `semanage port -a` must never take one from it.
	const POLICY_PORTS_512_1023 = [
		512, 513, 514, 515, 520, 521, 538, 539, 540, 543, 544, 546, 547, 548, 554, 587, 601, 631, 647,
		705, 749, 750, 754, 783, 829, 843, 847, 853, 873, 891, 892, 901, 953, 989, 990, 993, 995,
	];
	test('the range lies in the gap between two policy-defined ports (647 / 705)', () => {
		for (let port = BACKEND_PORT_FIRST; port <= BACKEND_PORT_LAST; port++)
			expect(POLICY_PORTS_512_1023, String(port)).not.toContain(port);
		expect(allocateBackendPort([], [])).toBe(BACKEND_PORT_FIRST);
		expect(privilegedPortProblem(1024, BACKEND_PORT_LAST)).toBeNull();
		expect(privilegedPortProblem(BACKEND_PORT_LAST, BACKEND_PORT_LAST)).not.toBeNull();
		expect(privilegedPortProblem(null, BACKEND_PORT_FIRST)).not.toBeNull();
	});
});

describe('owner ruling E4: a proxy secret that is not 64 hex digits is refused, typed', () => {
	const good = 'a'.repeat(64);
	for (const [name, render] of [
		['host side', renderFrontendSecret],
		['backend side', renderBackendSecret],
	] as const) {
		test(`${name}: install.invalid_input, the value never echoed; a 64-hex secret renders`, () => {
			expect(render(good)).toContain(good);
			for (const bad of [
				'',
				'A'.repeat(64),
				'a'.repeat(63),
				`${'a'.repeat(64)}\n`,
				'yy'.repeat(32),
			]) {
				let caught: unknown = null;
				try {
					render(bad);
				} catch (error) {
					caught = error;
				}
				expect(isDedaloError(caught), JSON.stringify(bad)).toBe(true);
				if (!isDedaloError(caught)) continue;
				expect(caught.code).toBe('install.invalid_input');
				if (bad.length > 0) expect(caught.message).not.toContain(bad);
			}
		});
	}
});

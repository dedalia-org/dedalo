/**
 * AN EXISTING PROJECT'S PLAN (2026-12-29) — `project: existing`
 * (src/core/install/existing_project.ts) plans an install around a project that
 * already has a v7 database. This gate holds the plan and its refusals; the steps
 * themselves run in install_existing_project_drill.test.ts.
 *
 * WHAT IS MEASURED:
 *  (a) NOTHING IS SEEDED: over every route, source and settings choice, no step
 *      seeds a database or installs an ontology or a thesaurus — and a NEW
 *      project's plan holds none of the existing project's steps.
 *  (b) the steps follow the answers (restore | backup, v6 tool settings, reset).
 *  (c) THE PROJECT'S VALUES ARE NEVER DEFAULTED: a missing one is refused; a
 *      carried configuration's are absent from the .env and the boot environment.
 *  (d) every refusal, each beside the accepted plan it differs from.
 *  (e) the CLI: a run that cannot reach its project writes nothing; settings that
 *      cannot be read refuse; `--plan` answers the plan, no value shown.
 *  (f) the screens: what is asked, what is hidden, and that no default is offered
 *      for the project's own values; switching project voids what changes meaning.
 *  (g) the walk (a current password is never kept as a new one), and the check of
 *      a database in place.
 *
 * DB-FREE: nothing connects, nothing is installed; the CLI children run with a
 * private dir in this file's own mkdtemp.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { engineSecretKeys } from '../../src/core/install/host/contract.ts';
import { host_engine } from '../../src/core/install/host/production/engine_delegate.ts';
import {
	buildInstallPlan,
	cliBootEnv,
	INSTALL_CLI_FLAGS,
	INSTALL_STEP_IDS,
	type InstallStepId,
	planCatalogNeeded,
} from '../../src/core/install/install_plan.ts';
import { runInteractiveInstall } from '../../src/core/install/install_session.ts';
import { databaseProbe } from '../../src/core/install/probes.ts';
import type { ReviewView } from '../../src/core/install/prompter_contract.ts';
import { buildPlanFile } from '../../src/core/install/run_files.ts';
import {
	applyAnswer,
	buildScreens,
	type Question,
	__test as screenOrderSeam,
} from '../../src/core/install/screen_model.ts';
import { secretsNeeded } from '../../src/core/install/steps.ts';
import { scriptedInstallPrompter } from '../../src/core/install/ui_plain/prompter.ts';
import { fakePlan } from '../helpers/install_fake_executor.ts';
import { fakeProbes, modelInput, thesaurusOffer } from '../helpers/install_plain_script.ts';
import { usableProject } from '../helpers/install_project_state.ts';
import { PINNED_IDENTITY, pinInstallerIdentity } from '../helpers/installer_identity.ts';

pinInstallerIdentity(PINNED_IDENTITY.stable);

const ROOT = resolve(import.meta.dir, '../..');
const scratch = mkdtempSync(join(tmpdir(), 'dedalo_existing_project_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Raw = Record<string, unknown>;

const DATABASE = { db_database: 'dedalo_zz_project', db_username: 'zz_user' };
/** The project's own values, answered (project_config none). */
const OWN = {
	entity: 'museum',
	timezone: 'Europe/Madrid',
	locale: 'es-ES',
	langs: ['lg-spa', 'lg-eng'],
	app_lang_default: 'lg-spa',
	data_lang_default: 'lg-spa',
	ontologies: 'oh',
};
const FROM_BACKUP = { project: 'existing', project_backup: '/srv/zz.backup' };
const IN_PLACE = { project: 'existing', project_source: 'database' };
const CARRIED = { project_config: 'v7_env', project_config_path: '/srv/old/.env' };
const PRODUCTION_TLS = { letsencrypt_email: 'ops@example.org' };
/** The plainest accepted plan of each settings choice. */
const ANSWERED_RAW: Raw = { route: 'developer', ...DATABASE, ...OWN, ...FROM_BACKUP };
const CARRIED_RAW: Raw = { route: 'developer', ...DATABASE, ...FROM_BACKUP, ...CARRIED };

const SEEDING: readonly InstallStepId[] = [
	'stage_ontologies',
	'install_db_from_default_file',
	'install_ontologies',
	'set_root_pw',
	'install_hierarchies',
];
const PROJECT_STEPS: readonly InstallStepId[] = [
	'restore_project_database',
	'backup_project_database',
	'migrate_tool_config',
	'migrate_passwords',
	'reset_root_pw',
	'check_root_login',
];

const stepsOf = (raw: Raw): string[] => [...buildInstallPlan(raw).steps];
const projectStepsOf = (raw: Raw): string[] =>
	stepsOf(raw).filter((step) => (PROJECT_STEPS as readonly string[]).includes(step));
const without = (raw: Raw, key: string): Raw =>
	Object.fromEntries(Object.entries(raw).filter(([name]) => name !== key));

// ── (a) nothing is seeded ────────────────────────────────────────────────────

describe('an existing project is never seeded (a)', () => {
	const ROUTES: readonly { name: string; raw: Raw; sources: readonly Raw[] }[] = [
		{
			name: 'production',
			raw: { route: 'production', instance: 'zzprado', server_name: 'zz.example.org' },
			sources: [FROM_BACKUP, IN_PLACE],
		},
		{ name: 'docker', raw: { route: 'docker' }, sources: [FROM_BACKUP] },
		{
			name: 'developer',
			raw: { route: 'developer', ...DATABASE },
			sources: [FROM_BACKUP, IN_PLACE],
		},
	];
	for (const { name, raw, sources } of ROUTES) {
		test(`${name}: no seed, ontology or thesaurus step in the engine's plan, whatever the source and settings`, () => {
			for (const source of sources) {
				// In place, its database is named: a new install's derived name is another one.
				const named = source === IN_PLACE ? DATABASE : {};
				for (const settings of [OWN, CARRIED, { ...CARRIED, project_config: 'v6_config' }]) {
					const plan = buildInstallPlan({
						...raw,
						...named,
						...source,
						...settings,
						engine_only: true,
					});
					expect(plan.errors, JSON.stringify({ source, settings })).toEqual([]);
					expect(
						plan.steps.filter((step) => (SEEDING as readonly string[]).includes(step)),
					).toEqual([]);
					expect(plan.steps).toContain('check_root_login');
					expect(plan.steps).toContain('register_tools');
					expect(plan.ontologyRequest).toBeNull();
					expect(plan.hierarchies).toEqual([]);
					expect(plan.suggestions).toEqual([]);
				}
			}
		});
	}

	test("a new project's plan holds every seeding step and none of these (positive control)", () => {
		const steps = stepsOf({ route: 'developer', ...DATABASE, entity: 'museum' });
		for (const step of SEEDING) expect(steps).toContain(step);
		expect(steps.filter((step) => (PROJECT_STEPS as readonly string[]).includes(step))).toEqual([]);
	});

	test('no ontology catalog is ever needed for one, a server-only TLD included', () => {
		const { answers } = buildInstallPlan({ ...ANSWERED_RAW, ontologies: 'zzlocal' });
		const source = { kind: 'server', server: { name: 'x', url: 'https://zz', code: '' } } as const;
		expect(planCatalogNeeded(answers, source)).toBe(false);
		expect(planCatalogNeeded({ ...answers, project: 'new' }, source)).toBe(true);
	});
});

// ── (b) the steps follow the answers ─────────────────────────────────────────

describe('the steps follow the answers (b)', () => {
	test('a backup is restored; a database in place is backed up; the rest only when it applies', () => {
		expect(projectStepsOf(ANSWERED_RAW)).toEqual([
			'restore_project_database',
			'migrate_passwords',
			'check_root_login',
		]);
		expect(projectStepsOf({ ...without(ANSWERED_RAW, 'project_backup'), ...IN_PLACE })).toEqual([
			'backup_project_database',
			'migrate_passwords',
			'check_root_login',
		]);
		expect(
			projectStepsOf({ ...CARRIED_RAW, project_config: 'v6_config', reset_root_password: true }),
		).toEqual([
			'restore_project_database',
			'migrate_tool_config',
			'migrate_passwords',
			'reset_root_pw',
			'check_root_login',
		]);
	});

	test('they run after the database is ready and before the tools', () => {
		const order = INSTALL_STEP_IDS as readonly string[];
		for (const step of PROJECT_STEPS) {
			expect(order.indexOf(step), step).toBeLessThan(order.indexOf('register_tools'));
			expect(order.indexOf(step), step).toBeGreaterThan(order.indexOf('check_directories'));
		}
	});

	test('the secrets asked: the root password for its check, the v6 pair only when supplied', () => {
		const v6 = { v6_information: 'zz info', v6_info_key: 'zz key' };
		const planned = buildInstallPlan({ ...ANSWERED_RAW, ...v6 });
		expect(planned.errors).toEqual([]);
		expect(secretsNeeded(buildPlanFile(planned, v6), null)).toEqual([
			'v6_information',
			'v6_info_key',
			'root_password',
		]);
		expect(secretsNeeded(buildPlanFile(buildInstallPlan(ANSWERED_RAW), {}), null)).toEqual([
			'root_password',
		]);
		expect(engineSecretKeys(planned.answers)).toContain('v6_info_key');
		const fromV6 = buildInstallPlan({ ...CARRIED_RAW, project_config: 'v6_config' });
		expect(engineSecretKeys(fromV6.answers)).not.toContain('v6_info_key');
	});
});

// ── (c) never defaulted ──────────────────────────────────────────────────────

describe("the project's own values are never a new project's defaults (c)", () => {
	for (const key of Object.keys(OWN)) {
		test(`answered settings: a missing ${key} is refused`, () => {
			expect(buildInstallPlan(ANSWERED_RAW).errors).toEqual([]);
			const { fieldErrors } = buildInstallPlan(without(ANSWERED_RAW, key));
			expect(fieldErrors.map((error) => error.key)).toContain(key as never);
		});
	}

	test('only the ontologies named are active: no `oh` added, no dependency pulled in', () => {
		const named = buildInstallPlan({ ...ANSWERED_RAW, ontologies: 'zzlocal' });
		expect(named.errors).toEqual([]);
		expect(named.activeOntologyTlds).toContain('zzlocal');
		expect(named.activeOntologyTlds).not.toContain('oh');
	});

	test('a carried configuration: its keys are in neither the .env plan nor the boot environment', () => {
		const OWN_KEYS = /^ENTITY|LANG|TIMEZONE|LOCALE|ONTOLOGY|CODE_SERVERS|MEDIA_ACCESS/;
		const keysOf = (raw: Raw) => {
			const plan = buildInstallPlan(raw);
			expect(plan.errors).toEqual([]);
			return {
				env: plan.env.flatMap((section) => section.entries.map((entry) => entry.key as string)),
				boot: Object.keys(cliBootEnv(plan)),
			};
		};
		const answered = keysOf(ANSWERED_RAW);
		// Anti-vacuity: an answered plan writes them, in both.
		expect(answered.env.filter((key) => OWN_KEYS.test(key)).length).toBeGreaterThan(5);
		expect(answered.boot.filter((key) => OWN_KEYS.test(key)).length).toBeGreaterThan(5);
		const carried = keysOf(CARRIED_RAW);
		expect(carried.env.filter((key) => OWN_KEYS.test(key))).toEqual([]);
		expect(carried.boot.filter((key) => OWN_KEYS.test(key))).toEqual([]);
		// Production writes `publication` for a new project: never over a project's own mode.
		const production = { route: 'production', instance: 'zzprado', server_name: 'zz.example.org' };
		expect(keysOf({ ...production, ...PRODUCTION_TLS, ...FROM_BACKUP, ...OWN }).env).toContain(
			'DEDALO_MEDIA_ACCESS_MODE',
		);
		const carriedHost = keysOf({ ...production, ...PRODUCTION_TLS, ...FROM_BACKUP, ...CARRIED });
		expect(carriedHost.env.filter((key) => OWN_KEYS.test(key))).toEqual([]);
		// An explicit answer still wins.
		expect(keysOf({ ...CARRIED_RAW, update_servers: 'none' }).env).toContain('CODE_SERVERS');
	});

	test('developer, carried: its socket is named by its database, never the shared one', () => {
		const socket = buildInstallPlan(CARRIED_RAW).devListener?.socket;
		expect(socket).toContain('dedalo_zz_project');
	});

	test('in place on production: its database and role are asked, never derived or created', () => {
		const production = { route: 'production', instance: 'zzprado', server_name: 'zz.example.org' };
		const unnamed = buildInstallPlan({ ...production, ...OWN, ...IN_PLACE });
		expect(unnamed.answers.db_mode).toBe('existing');
		expect(unnamed.fieldErrors.map((error) => error.key as string)).toEqual(
			expect.arrayContaining(['db_database', 'db_username']),
		);
		expect(buildInstallPlan({ ...production, ...OWN, ...FROM_BACKUP }).answers.db_mode).toBe(
			'create',
		);
	});
});

// ── (d) the refusals ─────────────────────────────────────────────────────────

describe('refusals, each on its own answer (d)', () => {
	const REFUSED: readonly { name: string; raw: Raw; key: string }[] = [
		{ name: 'an unknown project', raw: { ...ANSWERED_RAW, project: 'adopt' }, key: 'project' },
		{ name: 'trial', raw: { ...ANSWERED_RAW, route: 'trial' }, key: 'project' },
		{
			name: 'an unknown source',
			raw: { ...ANSWERED_RAW, project_source: 'ftp' },
			key: 'project_source',
		},
		{
			name: 'docker with a database in place',
			raw: { route: 'docker', ...OWN, ...IN_PLACE },
			key: 'project_source',
		},
		{ name: 'no backup file', raw: without(ANSWERED_RAW, 'project_backup'), key: 'project_backup' },
		{
			name: 'a backup in another format',
			raw: { ...ANSWERED_RAW, project_backup: '/srv/zz.sql.gz' },
			key: 'project_backup',
		},
		{
			name: 'a backup beside a database in place',
			raw: { ...ANSWERED_RAW, project_source: 'database' },
			key: 'project_backup',
		},
		{
			name: 'in place + db_mode create',
			raw: { route: 'production', instance: 'zzprado', ...OWN, ...IN_PLACE, db_mode: 'create' },
			key: 'db_mode',
		},
		{
			name: 'an unknown settings source',
			raw: { ...ANSWERED_RAW, project_config: 'x' },
			key: 'project_config',
		},
		{
			name: 'settings carried from nowhere',
			raw: without(CARRIED_RAW, 'project_config_path'),
			key: 'project_config_path',
		},
		{
			name: 'a settings path nobody reads',
			raw: { ...ANSWERED_RAW, project_config_path: '/srv/.env' },
			key: 'project_config_path',
		},
		...[
			'entity',
			'entity_label',
			'timezone',
			'locale',
			'langs',
			'app_lang_default',
			'data_lang_default',
			'ontologies',
		].map((key) => ({
			name: `${key} beside a carried configuration`,
			raw: { ...CARRIED_RAW, [key]: key === 'langs' ? ['lg-spa'] : 'oh' },
			key,
		})),
		{
			name: '`default` ontologies (a new project’s oh)',
			raw: { ...ANSWERED_RAW, ontologies: 'default' },
			key: 'ontologies',
		},
		{
			name: '`none` in a list',
			raw: { ...ANSWERED_RAW, ontologies: 'oh,none' },
			key: 'ontologies',
		},
		{
			name: 'a control character in the backup path',
			raw: { ...ANSWERED_RAW, project_backup: '/srv/\u001b[2Jzz.backup' },
			key: 'project_backup',
		},
		{
			name: 'a line break in the settings path',
			raw: { ...CARRIED_RAW, project_config_path: '/srv/x\nY=1' },
			key: 'project_config_path',
		},
		{
			name: 'declined dependencies',
			raw: { ...ANSWERED_RAW, declined_dependencies: 'fr' },
			key: 'declined_dependencies',
		},
		{ name: 'thesauri', raw: { ...ANSWERED_RAW, hierarchies: 'fr' }, key: 'hierarchies' },
		{
			name: 'an ontology package',
			raw: { ...ANSWERED_RAW, ontology_source: '/srv/ontologies' },
			key: 'ontology_source',
		},
		{
			name: 'one v6 value without the other',
			raw: { ...ANSWERED_RAW, v6_information: 'x' },
			key: 'v6_info_key',
		},
		{
			name: 'the v6 values beside the v6 configuration',
			raw: {
				...CARRIED_RAW,
				project_config: 'v6_config',
				v6_information: 'x',
				v6_info_key: 'x',
			},
			key: 'v6_info_key',
		},
		...[
			['project_source', 'backup'],
			['project_backup', '/srv/zz.backup'],
			['project_config', 'none'],
			['project_config_path', '/srv/.env'],
			['reset_root_password', true],
			['project_no_media', true],
			['v6_information', 'x'],
			['v6_info_key', 'x'],
		].map(([key, value]) => ({
			name: `${key} on a new project`,
			raw: { route: 'developer', ...DATABASE, entity: 'museum', [key as string]: value },
			key: key as string,
		})),
	];
	for (const { name, raw, key } of REFUSED) {
		test(name, () => {
			const { fieldErrors, errors } = buildInstallPlan(raw);
			expect(fieldErrors.map((error) => error.key as string)).toContain(key);
			expect(errors.length).toBeGreaterThan(0);
		});
	}

	test('the plans they differ from are accepted (positive control)', () => {
		for (const raw of [
			ANSWERED_RAW,
			CARRIED_RAW,
			{ ...CARRIED_RAW, project_config: 'v6_config' },
			{ route: 'developer', ...DATABASE, entity: 'museum' },
		])
			expect(buildInstallPlan(raw).errors).toEqual([]);
	});

	test('no argument carries a v6 secret (argv is visible in ps)', () => {
		const keys = INSTALL_CLI_FLAGS.map((spec) => spec.key as string | null);
		expect(keys).not.toContain('v6_information');
		expect(keys).not.toContain('v6_info_key');
		expect(keys).toContain('project_backup');
	});

	test('the current root password is asked for, never judged; a new one is', () => {
		const judged = (raw: Raw, password: string) =>
			buildInstallPlan(raw, { rootPassword: password, requireRootPassword: true }).errors;
		expect(judged(ANSWERED_RAW, 'old')).toEqual([]);
		expect(judged(ANSWERED_RAW, '').join()).toContain('current root password');
		expect(judged({ ...ANSWERED_RAW, reset_root_password: true }, 'old')).not.toEqual([]);
	});
});

// ── (e) the CLI ─────────────────────────────────

/** The CLI over a private dir of its own; the names that dir holds afterwards. */
async function cli(name: string, args: readonly string[]) {
	const privateDir = join(scratch, name);
	mkdirSync(privateDir);
	const child = Bun.spawn([process.execPath, 'run', join(ROOT, 'scripts/install.ts'), ...args], {
		cwd: ROOT,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		env: {
			PATH: process.env.PATH ?? '',
			HOME: scratch,
			DEDALO_INSTALL_PRIVATE_DIR: privateDir,
			DEDALO_INSTALL_ROOT_PASSWORD: 'Mosaic-Kestrel-Harbor-47',
		},
	});
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { text: out + err, code, left: readdirSync(privateDir) };
}

/** The settings the engine cannot start without. */
const MINIMAL_ENV = [
	'ENTITY=museum',
	'DEDALO_APPLICATION_LANGS={"lg-spa":"Castellano"}',
	'DEDALO_APPLICATION_LANGS_DEFAULT=lg-spa',
	'DEDALO_DATA_LANG_DEFAULT=lg-spa',
	'DEDALO_PROJECTS_DEFAULT_LANGS=["lg-spa"]',
].join('\n');

const CLI_ARGV = [
	...['--timezone', 'Europe/Madrid', '--locale', 'es-ES'],
	...['--route', 'developer', '--db-name', 'dedalo_zz_absent', '--db-user', 'zz_user'],
	...['--entity', 'museum', '--langs', 'lg-spa', '--app-lang', 'lg-spa', '--data-lang', 'lg-spa'],
	...['--ontologies', 'oh', '--project', 'existing', '--project-backup', '/srv/zz.backup'],
];

describe('the CLI (e)', () => {
	test('--execute on a database that is not there: exit non-zero, the private dir still empty', async () => {
		const { code, left } = await cli('execute', [...CLI_ARGV, '--execute']);
		expect(code).not.toBe(0);
		expect(left).toEqual([]);
	}, 60_000);

	test('--plan: the plan is printed, nothing written', async () => {
		const { text, code, left } = await cli('plan', [...CLI_ARGV, '--plan']);
		expect(code, text).toBe(0);
		expect(text).toContain('restore_project_database');
		expect(text).not.toContain('install_db_from_default_file');
		expect(text).toContain('/srv/zz.backup is read in full by its own step');
		expect(left).toEqual([]);
	}, 60_000);

	const carriedArgv = (path: string) => [
		...['--route', 'developer', '--db-name', 'dedalo_zz_absent', '--db-user', 'zz_user'],
		...['--project', 'existing', '--project-backup', '/srv/zz.backup'],
		...['--project-config', 'v7_env', '--project-config-path', path, '--plan'],
	];

	test('settings that cannot be read refuse the plan, by path', async () => {
		const { text, code } = await cli('unread', carriedArgv('/srv/zz_absent/.env'));
		expect(code).not.toBe(0);
		expect(text).toContain("the project's settings at '/srv/zz_absent/.env' cannot be read");
	}, 60_000);

	test('settings that are read: their keys are named, a credential never shown', async () => {
		const path = join(scratch, 'zz_old.env');
		writeFileSync(
			path,
			`${MINIMAL_ENV}\nDEDALO_SMTP_PASS=SENTINEL-smtp-4Tk\nDB_HOST=old.example.org\n`,
		);
		const { text, code } = await cli('read', carriedArgv(path));
		expect(code, text).toBe(0);
		expect(text).toContain('DEDALO_SMTP_PASS');
		expect(text).not.toContain('SENTINEL-smtp-4Tk');
		expect(text).not.toContain('old.example.org');
	}, 60_000);
});

// ── (f) the screens ──────────────────────────────────────────────────────────

describe('the screens of an existing project (f)', () => {
	const questions = (raw: Raw): Question[] =>
		buildScreens(modelInput(raw)).flatMap((screen) => screen.questions);
	const keysOf = (raw: Raw): (string | null)[] => questions(raw).map((question) => question.key);
	const START: Raw = { route: 'production', instance: 'zzprado', project: 'existing' };

	test('its screens: no Thesauri; no Languages while its configuration carries them', () => {
		const ids = (raw: Raw) => buildScreens(modelInput(raw)).map((screen) => screen.id);
		expect(ids(START)).toEqual([...screenOrderSeam.screenOrder(START)]);
		expect(ids(START)).not.toContain('thesauri');
		expect(ids(START)).toContain('languages');
		expect(ids({ ...START, ...CARRIED })).not.toContain('languages');
		expect(ids(without(START, 'project'))).toContain('thesauri');
	});

	test('a database in place asks for its connection, never who creates it', () => {
		expect(keysOf(START)).toContain('db_mode');
		const inPlace = keysOf({ ...START, project_source: 'database' });
		expect(inPlace).not.toContain('db_mode');
		expect(inPlace).not.toContain('project_backup');
		expect(inPlace).toContain('db_password');
	});

	test('no language is preselected: none of a new project’s defaults can be accepted', () => {
		const shown = (raw: Raw) =>
			questions(raw)
				.filter((item) =>
					['langs', 'app_lang_default', 'data_lang_default'].includes(item.key ?? ''),
				)
				.map((item) => ({ default: item.default, required: item.required }));
		expect(shown(START)).toEqual([
			{ default: [], required: true },
			{ default: null, required: true },
			{ default: null, required: true },
		]);
		expect(shown(without(START, 'project'))[0]?.default).not.toEqual([]);
	});

	test('switching project voids what means something else on the other side; the same answer does not', () => {
		const answer = (raw: Raw, value: string): Raw =>
			applyAnswer(raw, questions(raw).find((item) => item.key === 'project') as Question, value);
		const chosen: Raw = { ...without(START, 'project'), ontologies: ['tch'], langs: ['lg-fra'] };
		expect(answer(chosen, 'existing')).toEqual(START);
		expect(answer(chosen, 'new')).toEqual(chosen);
	});

	test('a route without existing projects leaves none of its answers behind', () => {
		const route = questions(START).find((item) => item.key === 'route') as Question;
		expect(applyAnswer({ ...START, ...CARRIED }, route, 'trial')).toEqual({ route: 'trial' });
	});

	test('switching back to a new project drops every answer of the existing one', () => {
		const project = questions(START).find((item) => item.key === 'project') as Question;
		const back = applyAnswer(
			{ ...START, ...CARRIED, project_backup: '/srv/zz.backup', reset_root_password: true },
			project,
			'new',
		) as Raw;
		expect(Object.keys(back).sort()).toEqual(['instance', 'route']);
	});

	test('the current password: marked so, no policy rules; a new one is judged as always', () => {
		const admin = (raw: Raw) => {
			const screen = buildScreens(modelInput(raw)).find((item) => item.id === 'administrator');
			const root = screen?.questions.find((item) => item.key === 'root_password');
			return { current: root?.current === true, rules: screen?.notices.length ?? 0 };
		};
		expect(admin(START)).toEqual({ current: true, rules: 0 });
		const reset = admin({ ...START, reset_root_password: true });
		expect(reset.current).toBe(false);
		expect(reset.rules).toBeGreaterThan(0);
	});
});

// ── (g) the session and the probe ────────────────────────────────

/** The interactive walk under a script a Review step may change (the operator edits). */
async function walk(
	answers: Record<string, string | readonly string[] | boolean>,
	secrets: Record<string, string>,
	reviews: readonly ((view: ReviewView) => string)[],
	givenSecrets: Record<string, string> = {},
) {
	const prompter = scriptedInstallPrompter({ answers, secrets });
	const probes = fakeProbes();
	const queue = [...reviews];
	const asked: string[] = [];
	const result = await runInteractiveInstall({
		prompter: {
			...prompter,
			secret: async (question, feedback, options) => {
				asked.push(`${question.id}:${feedback === undefined ? 'unjudged' : 'judged'}`);
				return prompter.secret(question, feedback, options);
			},
			review: async (view) => queue.shift()?.(view) ?? 'quit',
		},
		probes,
		priorEnv: {},
		thesauri: thesaurusOffer(),
		host: {},
		givenSecrets,
		unfinished: null,
		preflightRefusals: async () => [],
	});
	return { result, asked, said: prompter.said.join('\n'), probes };
}

const WALK: Readonly<Record<string, string | readonly string[] | boolean>> = {
	'route.route': 'developer',
	'route.project': 'existing',
	'route.project_backup': '/srv/zz.backup',
	'database.db_database': 'dedalo_zz_project',
	'database.db_username': 'zz_user',
	'identity.entity': 'museum',
	'identity.timezone': 'Europe/Madrid',
	'identity.locale': 'es-ES',
	'ontologies.ontologies': 'oh',
	'languages.langs': ['lg-spa'],
	'languages.app_lang_default': 'lg-spa',
	'languages.data_lang_default': 'lg-spa',
};

describe('the session and the probe (g)', () => {
	test('the Review accepts it; the ontologies are typed without reading any catalog', async () => {
		let seen: ReviewView | undefined;
		const run = await walk({ ...WALK }, { 'administrator.root_password': 'old' }, [
			(view) => {
				seen = view;
				return 'quit';
			},
		]);
		expect(seen?.canInstall).toBe(true);
		expect(JSON.stringify(seen)).toContain('current password given');
		expect(run.probes.calls.filter((call) => call.probe === 'catalog')).toEqual([]);
		// An older password than today's policy is taken as it is.
		expect(run.asked).toContain('administrator.root_password:unjudged');
	});

	test('a password typed as the current one is never kept as a new project’s', async () => {
		const answers = { ...WALK };
		const secrets: Record<string, string> = { 'administrator.root_password': 'old' };
		const run = await walk(answers, secrets, [
			() => {
				answers['route.project'] = 'new';
				answers['ontologies.ontologies'] = ['oh'];
				secrets['administrator.root_password'] = 'Mosaic-Kestrel-Harbor-47';
				return 'edit 1';
			},
			(view) => {
				expect(view.canInstall).toBe(true);
				return 'quit';
			},
		]);
		expect(run.asked.filter((id) => id.startsWith('administrator.root_password'))).toEqual([
			'administrator.root_password:unjudged',
			'administrator.root_password:judged',
		]);
	});

	test('one from the environment is judged again when it becomes a new one', async () => {
		const answers = { ...WALK };
		const run = await walk(
			answers,
			{ 'administrator.root_password': 'Mosaic-Kestrel-Harbor-47' },
			[
				() => {
					answers['route.project'] = 'new';
					answers['ontologies.ontologies'] = ['oh'];
					return 'edit 1';
				},
			],
			{ root_password: 'old' },
		);
		expect(run.asked).toContain('administrator.root_password:judged');
		expect(run.said).toContain('does not meet the policy');
	});

	test('the two v6 values typed on the screen are never printed nor in the answers', async () => {
		const v6 = { information: 'SENTINEL-v6-info-3Lw8', key: 'SENTINEL-v6-key-6Yb2' };
		let review = '';
		const run = await walk(
			{ ...WALK },
			{
				'administrator.v6_information': v6.information,
				'administrator.v6_info_key': v6.key,
				'administrator.root_password': 'old',
			},
			[
				(view) => {
					review = JSON.stringify(view);
					return 'quit';
				},
			],
		);
		expect(run.asked).toContain('administrator.v6_info_key:unjudged');
		for (const value of Object.values(v6)) {
			expect(run.said).not.toContain(value);
			expect(review).not.toContain(value);
		}
	});

	const planFileOf = (raw: Raw) => {
		const plan = buildInstallPlan(raw);
		expect(plan.errors).toEqual([]);
		return { plan, planFile: buildPlanFile(plan, { root_password: 'old' }) };
	};

	test('production and docker name the project’s engine steps in the plan and on the host step', () => {
		const { plan, planFile } = planFileOf({
			route: 'production',
			instance: 'zzprado',
			server_name: 'zz.example.org',
			...PRODUCTION_TLS,
			...OWN,
			...FROM_BACKUP,
		});
		expect(plan.notes.join()).toContain('restore the project, v6 passwords, root login, tools');
		expect(host_engine.label(planFile)).toContain('restore the project');
		expect(host_engine.label(planFile)).not.toContain('seed');
		expect(host_engine.label(fakePlan().planFile)).toContain('seed, ontologies');
	});

	test('the check of a database in place: records are no refusal; a wrong name is not "create it"', async () => {
		const probe = (exists: boolean) =>
			databaseProbe({ route: 'developer', ...DATABASE, ...IN_PLACE }, '', {
				connect: async () => ({
					can_connect: true,
					db_exists: exists,
					msg: exists ? 'Connected' : 'does not exist — create it (empty) and retry',
				}),
				inspect: async () => {
					throw new Error('the emptiness check was asked');
				},
				inspectProject: async () => usableProject(exists ? {} : { target: { exists: false } }),
				serverVersion: async () => '190000',
				psqlVersion: async () => 'psql (PostgreSQL) 18.0',
			});
		const there = await probe(true);
		expect(there.ok).toBe(true);
		expect(there.detail).toContain('a Dédalo project on data version');
		// Its first step is a backup: an older client is still said.
		expect(there.detail).toContain('18');
		const missing = await probe(false);
		expect(missing.ok).toBe(false);
		expect(missing.detail).toContain('check the name');
		expect(missing.detail).not.toContain('create it');
	});
});

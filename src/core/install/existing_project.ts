/**
 * THE EXISTING-PROJECT ANSWERS (2026-12-29) — `project: existing` plans an
 * install around a project that already has a v7 database (migrated from v6, or
 * moved from another server) instead of creating a new one from the seed.
 *
 * WHAT LIVES HERE: the vocabularies, the normalization and the answer-only
 * refusals of the `project*` answers. The step list itself is the plan's
 * (install_plan.ts engineSteps), so there is still ONE plan.
 *
 * THE LAWS (gate: test/unit/install_existing_project_plan_native.test.ts):
 *  - NEVER GUESSED. The mode is an explicit answer; a database that holds
 *    records never switches it on by itself.
 *  - NOTHING IS SEEDED. Its plan holds no seed, ontology or hierarchy step, and
 *    an answer that asks for one is refused, never ignored.
 *  - THE PROJECT'S OWN VALUES ARE NEVER REPLACED BY A NEW PROJECT'S DEFAULTS.
 *    Its entity, languages and ontologies are carried from its configuration
 *    file, or answered; a missing one is refused, never defaulted.
 *
 * NOT the same as `--db-mode existing`: that says only who creates the (empty)
 * database.
 *
 * PURE AND CONFIG-FREE (types only from the plan): install_plan.ts and
 * install_validation.ts import it, and both are on the server's import closure.
 */

import type { InstallAnswers } from './install_plan.ts';
import type { FieldError } from './install_validation.ts';

/** What is installed: a new project from the seed, or one that already exists. */
export const PROJECTS = ['new', 'existing'] as const;
/** Where an existing project's records are: a backup file, or the database in place. */
export const PROJECT_SOURCES = ['backup', 'database'] as const;
/** Where an existing project's settings are carried from. */
export const PROJECT_CONFIGS = ['none', 'v7_env', 'v6_config'] as const;

/** The answers only an existing project has ('' / false on a new one). */
export type ProjectAnswers = Pick<
	InstallAnswers,
	| 'project'
	| 'project_source'
	| 'project_backup'
	| 'project_config'
	| 'project_config_path'
	| 'reset_root_password'
	| 'project_no_media'
	| 'v6_information'
	| 'v6_info_key'
>;

/** Is an existing project installed (never the new-project default)? */
export function existingProject(a: { readonly project?: unknown }): boolean {
	return a.project === 'existing';
}

/** Are its records in a database already in place (else: in a backup file)? */
export function projectInPlace(a: {
	readonly project?: unknown;
	readonly project_source?: unknown;
}): boolean {
	return existingProject(a) && a.project_source === 'database';
}

/** Is its configuration carried from a file? Its entity, languages and ontologies then come from there. */
export function configCarried(a: {
	readonly project?: unknown;
	readonly project_config?: unknown;
}): boolean {
	return existingProject(a) && (a.project_config === 'v7_env' || a.project_config === 'v6_config');
}

/**
 * Is the root password the operator gives the project's CURRENT one? Then it is
 * checked, never set: the new-password policy does not judge it.
 */
export function rootPasswordIsCurrent(
	a: Pick<InstallAnswers, 'project' | 'reset_root_password'>,
): boolean {
	return existingProject(a) && !a.reset_root_password;
}

const problem = (key: keyof InstallAnswers, message: string): FieldError => ({ key, message });

/** The answers that mean nothing for a new project, each with its "not given" value. */
const EXISTING_ONLY: readonly (keyof ProjectAnswers)[] = Object.freeze([
	'project_source',
	'project_backup',
	'project_config',
	'project_config_path',
	'reset_root_password',
	'project_no_media',
	'v6_information',
	'v6_info_key',
]);

/** Was the answer given (a text, a list with entries, a switch turned on)? */
function given(value: unknown): boolean {
	if (Array.isArray(value)) return value.length > 0;
	return value !== undefined && value !== '' && value !== false;
}

/** A new project: every existing-project answer is refused, never ignored. */
function newProjectErrors(a: InstallAnswers): FieldError[] {
	return EXISTING_ONLY.filter((key) => given(a[key])).map((key) =>
		problem(key, `${key} is only meaningful with project existing`),
	);
}

/** Where its records come from: the source, against the route and the database mode. */
function sourceErrors(a: InstallAnswers): FieldError[] {
	if (!(PROJECT_SOURCES as readonly string[]).includes(a.project_source)) {
		return [problem('project_source', `project_source must be ${PROJECT_SOURCES.join('|')}`)];
	}
	return a.project_source === 'backup' ? backupErrors(a) : inPlaceErrors(a);
}

/** A database in place: this server's own, already holding the project. */
function inPlaceErrors(a: InstallAnswers): FieldError[] {
	const problems: FieldError[] = [];
	if (a.route === 'docker') {
		problems.push(
			problem(
				'project_source',
				'project_source database is not possible on the docker route (the stack runs its own PostgreSQL): use project_source backup',
			),
		);
	}
	if (a.project_backup !== '') {
		problems.push(
			problem('project_backup', 'project_backup is only meaningful with project_source backup'),
		);
	}
	if (a.route === 'production' && a.db_mode === 'create') {
		problems.push(
			problem(
				'db_mode',
				'project_source database uses the database that holds the project: db_mode create is refused — leave db_mode out',
			),
		);
	}
	return problems;
}

/** The backup file: named, in the one format the restore reads. */
function backupErrors(a: InstallAnswers): FieldError[] {
	if (a.project_backup === '') {
		return [
			problem('project_backup', 'project_source backup requires project_backup (a .backup file)'),
		];
	}
	return a.project_backup.endsWith('.backup')
		? []
		: [
				problem(
					'project_backup',
					`project_backup '${a.project_backup}' must be a .backup file (pg_dump custom format, as Dédalo's own backups are)`,
				),
			];
}

/** Where its settings come from: the vocabulary and its path. */
function configErrors(a: InstallAnswers): FieldError[] {
	if (!(PROJECT_CONFIGS as readonly string[]).includes(a.project_config)) {
		return [problem('project_config', `project_config must be ${PROJECT_CONFIGS.join('|')}`)];
	}
	const carried = configCarried(a);
	// Named exactly when the settings are carried.
	if (carried === (a.project_config_path !== '')) return [];
	const what = a.project_config === 'v7_env' ? 'the v7 .env file' : 'the v6 config directory';
	return [
		problem(
			'project_config_path',
			carried
				? `project_config ${a.project_config} requires project_config_path (${what})`
				: 'project_config_path is only meaningful with project_config v7_env|v6_config',
		),
	];
}

/** Is the project's media already in its folder (used as it is), not a new empty tree? */
export function mediaInPlace(a: {
	readonly project?: unknown;
	readonly project_no_media?: unknown;
}): boolean {
	return existingProject(a) && a.project_no_media !== true;
}

/** The answers a carried configuration holds: the project's own values, never retyped. */
const CARRIED: readonly (keyof InstallAnswers)[] = Object.freeze([
	'entity',
	'entity_label',
	'timezone',
	'locale',
	'langs',
	'app_lang_default',
	'data_lang_default',
	'ontologies',
]);

/** The ones that must be answered when no file carries them (`entity`: every plan requires it). */
const ANSWERED: readonly (keyof InstallAnswers)[] = Object.freeze([
	'timezone',
	'locale',
	'langs',
	'app_lang_default',
	'data_lang_default',
	'ontologies',
]);

/** The project's own values: from its file, or answered — never a new project's defaults. */
function identityErrors(a: InstallAnswers): FieldError[] {
	if (configCarried(a)) {
		return CARRIED.filter((key) => given(a[key])).map((key) =>
			problem(
				key,
				`${key} comes from the project's own configuration (project_config ${a.project_config}): leave it out`,
			),
		);
	}
	return [
		...ANSWERED.filter((key) => !given(a[key])).map((key) =>
			problem(
				key,
				`${key} is required for an existing project without its configuration file: it is the project's own value, never a default`,
			),
		),
		// `default` is a new project's `oh`, and `none` is no ontology: neither names one it has.
		...a.ontologies
			.filter((tld) => tld === 'default' || tld === 'none')
			.map((tld) =>
				problem('ontologies', `ontologies: '${tld}' names no ontology — name the project's own`),
			),
	];
}

/** Text a terminal or a log would act on: C0, DEL and C1 (a path never needs one). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters ARE the rule
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Paths are shown in notes, labels and logs: one with a control character is refused, unechoed. */
function pathErrors(a: InstallAnswers): FieldError[] {
	return (['project_backup', 'project_config_path'] as const)
		.filter((key) => CONTROL.test(a[key]))
		.map((key) => problem(key, `${key} contains an illegal control character`));
}

/** The answers that would install something into the project. */
const INSTALLS: readonly (keyof InstallAnswers)[] = Object.freeze([
	'hierarchies',
	'declined_dependencies',
	'ontology_source',
]);

function nothingInstalledErrors(a: InstallAnswers): FieldError[] {
	return INSTALLS.filter((key) => given(a[key])).map((key) =>
		problem(
			key,
			`${key} is not possible with project existing: no ontology or thesaurus is installed into it — use Maintenance after the install`,
		),
	);
}

/** The two v6 values its old passwords are read with: both or neither, and not beside the v6 config that holds them. */
function v6SecretErrors(a: InstallAnswers): FieldError[] {
	const keys = ['v6_information', 'v6_info_key'] as const;
	const present = keys.filter((key) => a[key] !== '');
	if (present.length === 0) return [];
	if (a.project_config === 'v6_config') {
		return present.map((key) =>
			problem(
				key,
				`${key} is read from the v6 configuration (project_config v6_config): leave it out`,
			),
		);
	}
	return keys
		.filter((key) => a[key] === '')
		.map((key) => problem(key, `${key} is required with ${present[0]}: the two are used together`));
}

/** Every answer-only refusal of the project answers, tagged (install_validation.ts answerProblems). */
export function projectErrors(a: InstallAnswers): FieldError[] {
	if (!(PROJECTS as readonly string[]).includes(a.project)) {
		return [problem('project', `project must be ${PROJECTS.join('|')}`)];
	}
	if (!existingProject(a)) return newProjectErrors(a);
	if (a.route === 'trial') {
		return [
			problem(
				'project',
				'project existing is not possible on the trial route (evaluation only, no media protection): use production, docker or developer',
			),
		];
	}
	return [
		...sourceErrors(a),
		...configErrors(a),
		...pathErrors(a),
		...identityErrors(a),
		...nothingInstalledErrors(a),
		...v6SecretErrors(a),
	];
}

/** The engine steps in brief, for the one host step that delegates them all. */
export function engineStepsSummary(a: Partial<InstallAnswers>): string {
	if (!existingProject(a)) return 'seed, ontologies, thesauri, tools, root';
	const records = projectInPlace(a) ? 'back the project up' : 'restore the project';
	const tools = a.project_config === 'v6_config' ? ['v6 tool settings'] : [];
	const root = a.reset_root_password ? ['new root password'] : [];
	return [records, ...tools, 'v6 passwords', ...root, 'root login', 'tools'].join(', ');
}

/** Does a host step delegate the engine's (so the plan's own list does not name them)? */
const hostRoute = (a: InstallAnswers): boolean =>
	(a.route === 'production' || a.route === 'docker') && !a.engine_only;

/** What the operator is told about an existing project's plan. */
export function projectNotes(a: InstallAnswers): string[] {
	if (!existingProject(a) || pathErrors(a).length > 0) return [];
	const noteWhen = (applies: boolean, note: string): string[] => (applies ? [note] : []);
	return [
		...noteWhen(hostRoute(a), `the engine steps: ${engineStepsSummary(a)}`),
		'existing project: no seed, ontology or thesaurus is installed; its records are kept as they are',
		...noteWhen(
			configCarried(a),
			`the entity, the languages, the ontologies, the update servers, the publication and the mail are the project's own, from ${a.project_config_path}`,
		),
		...noteWhen(
			projectInPlace(a),
			`the database ${a.db_database} is used where it is: it is checked, then backed up, before anything changes in it (this plan has not looked at it)`,
		),
		...noteWhen(
			a.project_backup !== '',
			`the backup ${a.project_backup} is read in full by its own step, before anything is restored`,
		),
	];
}

/** The answers that install around a database an earlier run left on this server. */
export function takeKeptDatabase(a: Pick<InstallAnswers, 'db_database' | 'db_username'>): string {
	return `--project-source database --db-name ${a.db_database} --db-user ${a.db_username} --db-socket /var/run/postgresql`;
}

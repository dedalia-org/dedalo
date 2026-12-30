/**
 * AN EXISTING PROJECT'S OWN SETTINGS — read from its v7 `.env` or its v6 config
 * directory (answers `project_config`, `project_config_path`), and what of them
 * this install writes.
 *
 * THE LAWS (gate: test/unit/install_project_config_native.test.ts):
 *  - ONE READING OF v6: the migration's own code (config/v6_config_migration.ts),
 *    so the installer and `bun run dedalo:migrate-config` cannot differ.
 *  - THE MACHINE'S SETTINGS ARE NOT THE PROJECT'S. The database connection, the
 *    listener, the address and every folder or program path describe the server
 *    the file came from: this install decides them (MACHINE_KEYS).
 *  - NOTHING IS DROPPED UNSAID, AND NO VALUE IS SHOWN. Every key is named in the
 *    Review as carried, replaced, or left out; a value never is.
 *  - WHAT CANNOT BE UNDERSTOOD REFUSES: an unknown v6 constant, settings kept in
 *    an included file, a value the engine cannot start without.
 *
 * CONFIG-FREE: files and the config vocabulary only. The host route's root
 * process reads the file and hands its TEXT to the engine child, which may not
 * read the operator's path.
 */

import { statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { CONFIG_CATALOG, KEY_DOMAIN } from '../../config/catalog/index.ts';
import {
	EnvFileSyntaxError,
	formatEnvValue,
	PHP_KEY_ALIASES,
	parseEnvFile,
	RETIRED_ENV_KEYS,
} from '../../config/env.ts';
import { planToolConfigMoves, type ToolConfigMovePlan } from '../../config/migration_map.ts';
import { extractDefines } from '../../config/php_defines.ts';
import {
	planV6Migration,
	unresolvedBeside,
	V6_CONFIG_FILES,
	v6ConfigElsewhere,
} from '../../config/v6_config_migration.ts';
import { type LegacyKeyMaterial, legacyKeyOf } from '../security/legacy_password.ts';
import { configCarried } from './existing_project.ts';
import { readOperatorText } from './operator_file.ts';
import type { Secrets } from './run_files_core.ts';

/** The settings files as read: what a host parent hands its engine child. Holds secrets. */
export interface ProjectConfigFiles {
	readonly kind: 'v7_env' | 'v6_config';
	readonly files: readonly { readonly path: string; readonly content: string }[];
}

/** The project's settings, understood. Values are secrets: only key NAMES may be shown. */
export interface ProjectConfig {
	/** v7 key → its value, the machine's own keys left out. */
	readonly assignments: Readonly<Record<string, string>>;
	/** The ones the engine's configuration needs while the install itself runs (no credential). */
	readonly boot: Readonly<Record<string, string>>;
	/** Every value that must never be printed. */
	readonly secrets: readonly string[];
	/** Names left out, with why. */
	readonly leftOut: readonly string[];
	/** What the operator sets by hand afterwards. */
	readonly byHand: readonly string[];
	readonly notices: readonly string[];
	readonly toolMoves: readonly ToolConfigMovePlan[];
	readonly legacyKey: LegacyKeyMaterial | null;
	/** Why the install cannot use these files. */
	readonly problems: readonly string[];
}

/** A settings file is text; past this it is something else. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** Settings of the machine that match no path rule (MACHINE_PATH). */
const MACHINE_KEYS: ReadonlySet<string> = new Set([
	...['DB_HOST', 'DB_NAME', 'DB_PASSWORD', 'DB_PORT', 'DB_SOCKET', 'DB_SSLMODE', 'DB_USER'],
	...['DEDALO_HOST', 'DEDALO_PROTOCOL', 'DEDALO_SUPERVISED', 'SESSION_COOKIE_SECURE'],
	...['SERVER_UNIX_SOCKET', 'SERVER_UNIX_SOCKET_GROUP', 'SERVER_TCP_HOST', 'SERVER_TCP_PORT'],
	...['SERVER_TCP_TLS_CERT_FILE', 'SERVER_TCP_TLS_KEY_FILE'],
	...['TRUSTED_PROXY_TRANSPORT', 'TRUSTED_PROXY_ADDRESSES', 'TRUSTED_PROXY_HOPS'],
	// A development switch of the old server never reaches a new one.
	...['DEDALO_DEV_MODE', 'MEDIA_DEV_ROUTE_ENABLED', 'DEDALO_DEBUG_API_ERRORS'],
	...['DEDALO_ADDITIONAL_TOOLS', 'DEDALO_BINARY_BASE', 'DEDALO_AI_MODEL_STORE'],
	'DEDALO_DIFFUSION_FILES_ROOT',
]);

/** A folder or a program on the old server's disk. */
const MACHINE_PATH = /_(?:PATH|DIR|FILE)$/;
/** …and the ones that only look like it: the media folder's name in the URL. */
const NOT_A_PATH: ReadonlySet<string> = new Set(['DEDALO_MEDIA_DIR']);

/** The settings domains the engine reads while the install runs (nothing secret lives there). */
const BOOT_DOMAINS: ReadonlySet<string> = new Set([
	'entity',
	'langs',
	'locale',
	'defaults',
	'media',
]);

/** A switch or a number is no credential, whatever its name (IS_A_CODE_SERVER, …_MAX_TOKENS). */
const PLAIN_TYPES: ReadonlySet<string> = new Set(['boolean', 'number']);

/** Must its value never reach a screen or a log? */
const isCredential = (key: string): boolean =>
	CONFIG_CATALOG[key]?.scope === 'secret' ||
	(/CODE|TOKEN|PASS|_KEY/.test(key) && !PLAIN_TYPES.has(CONFIG_CATALOG[key]?.type ?? ''));

const isMachineKey = (key: string): boolean =>
	MACHINE_KEYS.has(key) || (MACHINE_PATH.test(key) && !NOT_A_PATH.has(key));

/** The connections a carried file brings: true on the old server, to be checked on this one. */
const CONNECTIONS: readonly { readonly key: string; readonly what: string }[] = Object.freeze([
	{ key: 'DEDALO_DIFFUSION_DB_USER', what: 'the publication database' },
	{ key: 'DEDALO_SMTP_HOST', what: 'the mail relay' },
	{ key: 'DEDALO_RAG_DB_NAME', what: 'the semantic-search database' },
	{ key: 'DEDALO_SITE_BUILDER_SOCKET', what: 'the site builder' },
]);

interface Understood {
	/** key → value, before the machine's own keys are taken out. */
	readonly values: Readonly<Record<string, string>>;
	readonly leftOut?: readonly string[];
	readonly byHand?: readonly string[];
	readonly notices?: readonly string[];
	readonly toolMoves?: readonly ToolConfigMovePlan[];
	readonly legacyKey?: LegacyKeyMaterial | null;
	readonly problems: readonly string[];
}

/** The files a kind of settings is made of; a sentence when `path` is not of that kind. */
function filesNamed(kind: ProjectConfigFiles['kind'], path: string): string[] | string {
	const isDirectory = statSync(path).isDirectory();
	if (kind === 'v7_env') return isDirectory ? 'a folder — name the .env file itself' : [path];
	return isDirectory
		? V6_CONFIG_FILES.map((file) => join(path, file))
		: 'not a folder — name the v6 config directory';
}

/** The texts of `names`, the absent ones left out; a sentence when one cannot be read. */
function textsOf(names: readonly string[]): ProjectConfigFiles['files'] | string {
	const files: { path: string; content: string }[] = [];
	for (const path of names) {
		const read = readOperatorText(path, MAX_FILE_BYTES);
		if ('text' in read) files.push({ path, content: read.text });
		else if (!read.absent) return `'${path}' cannot be read: ${read.problem}`;
	}
	return files.length > 0
		? files
		: `holds none of ${names.map((name) => basename(name)).join(', ')}`;
}

function filesOf(kind: ProjectConfigFiles['kind'], path: string): ProjectConfigFiles | string {
	const names = filesNamed(kind, path);
	const files = typeof names === 'string' ? names : textsOf(names);
	return typeof files === 'string' ? files : { kind, files };
}

/** Read the files the answers name; a sentence when they cannot be read. */
export function readProjectConfigFiles(a: {
	readonly project?: unknown;
	readonly project_config?: unknown;
	readonly project_config_path?: unknown;
}): ProjectConfigFiles | string | null {
	if (!configCarried(a)) return null;
	const path = String(a.project_config_path ?? '');
	const said = `the project's settings at '${path}'`;
	try {
		const read = filesOf(a.project_config as ProjectConfigFiles['kind'], path);
		return typeof read === 'string' ? `${said}: ${read}` : read;
	} catch (error) {
		return `${said} cannot be read: ${(error as NodeJS.ErrnoException).code ?? 'error'}`;
	}
}

/** The canonical v7 spelling of a key: its PHP alias or a retired name renamed. */
const CANONICAL: Readonly<Record<string, string>> = Object.freeze({
	...Object.fromEntries(Object.entries(PHP_KEY_ALIASES).map(([key, alias]) => [alias, key])),
	...RETIRED_ENV_KEYS,
});

/** What is wrong with a `.env`: the line, never what it holds. */
const envProblem = (error: EnvFileSyntaxError): string =>
	`the project's .env, line ${error.line} (${error.key}): put the comment on a line of its own, or quote the value if the # belongs to it`;

/** The project's v7 `.env`: every setting this release knows, under its own name. */
function understandV7(content: string): Understood {
	try {
		return sortedV7(parseEnvFile(content));
	} catch (error) {
		if (!(error instanceof EnvFileSyntaxError)) throw error;
		return { values: {}, problems: [envProblem(error)] };
	}
}

/** Is it a setting a person gives (not one an engine works out, nor an unknown name)? */
const isGiven = (key: string): boolean =>
	['operator', 'secret'].includes(CONFIG_CATALOG[key]?.scope ?? '');

function sortedV7(read: Record<string, string>): Understood {
	const values: Record<string, string> = {};
	const leftOut: string[] = [];
	for (const [name, value] of Object.entries(read)) {
		const key = CANONICAL[name] ?? name;
		// The engine reads the key before its older spelling: so does this.
		if (key !== name && read[key] !== undefined) continue;
		if (isGiven(key)) values[key] = value;
		else leftOut.push(name);
	}
	return { values, leftOut, problems: [] };
}

/** The project's v6 config directory, through the migration's own plan. */
function understandV6(files: ProjectConfigFiles['files']): Understood {
	const extracted = extractDefines(files.map(({ path, content }) => ({ path, content })));
	const plan = planV6Migration(extracted.records);
	const tools = planToolConfigMoves(extracted.records);
	// `NAME → where`: one this install sets itself needs nobody's hand.
	const isOwn = (line: string): boolean => isMachineKey(line.slice(line.lastIndexOf(' → ') + 3));
	const problems: string[] = [];
	if (v6ConfigElsewhere(extracted, plan.planned.length).elsewhere) {
		problems.push(
			'the v6 settings are (partly) in a file its config directory only includes: name the directory that holds the define() lines',
		);
	}
	if (plan.unknown.length > 0) {
		problems.push(
			`the v6 configuration has settings this release does not know: ${plan.unknown.join(', ')}. If they are your own, remove those lines from a COPY of the config directory and name the copy; if they are v6's, report them`,
		);
	}
	return {
		values: Object.fromEntries(plan.planned.map(({ key, value }) => [key, value])),
		leftOut: [
			...[...plan.droppedByReason.values()].flat(),
			...plan.notMigratable.filter(isOwn).map((line) => line.slice(0, line.indexOf(' → '))),
		],
		// What the value was is not said (it can be a credential).
		byHand: [
			...plan.notMigratable.filter((line) => !isOwn(line)),
			...tools.runtime,
			...tools.invalid.map(withoutValue),
		],
		notices: [
			...plan.notices,
			...(extracted.duplicates.length === 0
				? []
				: [
						`defined more than once in v6, the first one is used: ${extracted.duplicates.join(', ')}`,
					]),
		],
		toolMoves: tools.moves,
		legacyKey: legacyKeyOf(extracted.records),
		problems,
	};
}

/** `NAME = <value> → tool …` without the value (planToolConfigMoves' `invalid` prints it). */
function withoutValue(line: string): string {
	const from = line.indexOf(' = ');
	const to = line.lastIndexOf(' → ');
	return from < 0 || to < from ? line : line.slice(0, from) + line.slice(to);
}

function written(value: string): string | null {
	try {
		return formatEnvValue(value);
	} catch {
		// swallow:probe the refusal IS the answer: no line can hold it
		return null;
	}
}

/** The keys whose value no `.env` line can hold. */
function unwritable(values: Readonly<Record<string, string>>): string[] {
	return Object.keys(values)
		.filter((key) => written(values[key] ?? '') === null)
		.map((key) => `${key} holds a line break: write it on one line in the project's settings`);
}

/** What the engine cannot start without and the file does not say (the database is this install's). */
function missing(values: Readonly<Record<string, string>>, kind: string): string[] {
	const planned = Object.entries(values).map(([key, value]) => ({ key, value }));
	const keys = unresolvedBeside(planned, {}).filter((key) => !isMachineKey(key));
	if (keys.length === 0) return [];
	const cure =
		kind === 'v6_config'
			? 'v6 computes them when it runs. Write the settings to a file with bun run dedalo:migrate-config --config-dir=<v6>/config --out=<file>, add them there, and give that file as project_config v7_env. That file holds neither the v6 password values nor the tool settings: give DEDALO_INSTALL_V6_INFORMATION and DEDALO_INSTALL_V6_INFO_KEY as well, and set the tool settings by hand'
			: 'add them to that file';
	return [`the project's settings do not say ${keys.join(', ')}: ${cure}`];
}

/** The connections carried as they were: whether this server reaches them is not known here. */
function connectionNotices(assignments: Readonly<Record<string, string>>): string[] {
	const carried = CONNECTIONS.filter(({ key }) => (assignments[key] ?? '') !== '');
	if (carried.length === 0) return [];
	return [
		`${carried.map(({ what }) => what).join(', ')}: the connection is carried as it was — check that this server reaches it`,
	];
}

const NOTHING_READ: Required<Omit<Understood, 'values' | 'problems'>> = Object.freeze({
	leftOut: [],
	byHand: [],
	notices: [],
	toolMoves: [],
	legacyKey: null,
});

/** Of the project's settings, the ones the engine's configuration starts with (no credential). */
export function bootSettings(values: Readonly<Record<string, string>>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(values).filter(
			([key]) => !isMachineKey(key) && BOOT_DOMAINS.has(KEY_DOMAIN[key] ?? ''),
		),
	);
}

/** The settings files, understood (pure). */
function understandProjectConfig(source: ProjectConfigFiles): ProjectConfig {
	const v7 = source.kind === 'v7_env';
	const read = {
		...NOTHING_READ,
		...(v7 ? understandV7(source.files[0]?.content ?? '') : understandV6(source.files)),
	};
	const entries = Object.entries(read.values);
	const assignments = Object.fromEntries(entries.filter(([key]) => !isMachineKey(key)));
	return {
		assignments,
		boot: bootSettings(assignments),
		secrets: [
			...entries.filter(([key]) => isCredential(key)).map(([, value]) => value),
			...Object.values(read.legacyKey ?? {}),
		].filter((value) => value !== ''),
		leftOut: [...entries.map(([key]) => key).filter(isMachineKey), ...read.leftOut],
		byHand: read.byHand,
		notices: [...read.notices, ...connectionNotices(assignments)],
		toolMoves: read.toolMoves,
		legacyKey: read.legacyKey,
		problems: [
			...read.problems,
			...unwritable(assignments),
			// Settings that were not understood at all miss everything: said once.
			...(read.problems.length > 0 ? [] : missing(assignments, source.kind)),
		],
	};
}

/** The credentials a written `.env` holds, to keep them out of every printed line. */
export function credentialsIn(env: Readonly<Record<string, string>>): string[] {
	return Object.entries(env)
		.filter(([key, value]) => isCredential(key) && value !== '' && value !== env.ENTITY)
		.map(([, value]) => value);
}

/**
 * Every value a run must never print. v6 usually seeds its passwords with the entity's
 * own name: that is no secret, and hiding it would blank it in every path and answer.
 */
export function redactedValues(
	secrets: Secrets,
	entity: unknown,
	settings: ProjectConfig | undefined,
): string[] {
	const name = settings?.assignments.ENTITY ?? entity;
	return [...Object.values(secrets), ...(settings?.secrets ?? [])].filter(
		(value): value is string => typeof value === 'string' && value !== name,
	);
}

/** Settings that cannot be read, as a config that refuses the plan. */
const unreadable = (problem: string): ProjectConfig => ({
	...understandProjectConfig({ kind: 'v7_env', files: [] }),
	problems: [problem],
});

/** The answers' settings, read and understood; undefined when the answers carry none. */
export function projectConfigOf(
	a: Parameters<typeof readProjectConfigFiles>[0],
	handed: ProjectConfigFiles | null = null,
): ProjectConfig | undefined {
	if (!configCarried(a)) return undefined;
	const files = handed ?? readProjectConfigFiles(a);
	if (files === null) return undefined;
	return typeof files === 'string' ? unreadable(files) : understandProjectConfig(files);
}

export const __test = { understandProjectConfig };

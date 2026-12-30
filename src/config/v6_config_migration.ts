/**
 * The v6 → v7 config migration's PLAN: everything that decides WHAT is written. HOW it is
 * merged into a `.env` is scripts/lib/v6_config_migration.ts; the CLI
 * (scripts/migrate_v6_config.ts) owns reading the v6 directory, the report and the
 * TOOL_CONFIG database moves.
 * The installer carries an existing project's v6 settings by the same code
 * (core/install/project_config.ts).
 *
 * Gate: test/unit/config_migration.test.ts.
 */

import { existsSync, readFileSync } from 'node:fs';
import { formatEnvValue, PHP_KEY_ALIASES, parseEnvFile, RETIRED_ENV_KEYS } from './env.ts';
import { encodeEnvValue, type MigrationRule, V6_MIGRATION } from './migration_map.ts';
import type { DefineRecord, ExtractResult } from './php_defines.ts';
import { updateServerNotices } from './update_hosts.ts';

/** The v6 files that hold a project's settings, all in its config directory. */
export const V6_CONFIG_FILES = [
	'config.php',
	'config_db.php',
	'config_areas.php',
	'config_core.php',
] as const;

/**
 * Do (some of) the settings live in a file these four only include (the
 * `../private/config.inc` layout)? Then the plan is incomplete, and must not be
 * used. An include statement need not name the file (`include $path;`), so nothing
 * to migrate beside a skipped include counts too. Includes of code are expected.
 */
export function v6ConfigElsewhere(
	extracted: Pick<ExtractResult, 'includes'>,
	planned: number,
): { elsewhere: boolean; empty: boolean; codeIncludes: number } {
	const config = extracted.includes.filter(
		({ raw }) =>
			/private|config\.inc|config\.local|config_db\.inc/i.test(raw) &&
			!V6_CONFIG_FILES.some((file) => raw.includes(file)),
	);
	const empty = planned === 0 && extracted.includes.length > 0;
	return {
		elsewhere: config.length > 0 || empty,
		empty,
		codeIncludes: extracted.includes.length - config.length,
	};
}

/** One key the migration writes: the v7 key, its VALUE (unquoted — the writer quotes), where it came from. */
export interface PlannedKey {
	readonly key: string;
	readonly value: string;
	readonly from: string;
	readonly rule: MigrationRule;
}

interface V6MigrationPlan {
	readonly planned: readonly PlannedKey[];
	readonly skippedNull: readonly string[];
	/** A real target, but the v6 value is computed at runtime. */
	readonly notMigratable: readonly string[];
	readonly droppedByReason: ReadonlyMap<string, readonly string[]>;
	readonly unknown: readonly string[];
	/** DEDALO_DIFFUSION_LANGS equalled the project languages and was therefore NOT pinned. */
	readonly diffusionLangsDerived: boolean;
	/** DEDALO_DIFFUSION_LANGS was planned (as an override or unprovable). */
	readonly diffusionLangsPlanned: boolean;
	readonly projectLangsPlanned: boolean;
	/**
	 * Loud, operator-facing notices about a v6 value the migration deliberately does NOT
	 * carry with its v6 meaning (E6). Printed in the report's warning block.
	 */
	readonly notices: readonly string[];
}

/**
 * E6 (owner ruling 2026-12-11, RCY-418): v6's `DEDALO_PROTECT_MEDIA_FILES=false` is the v6
 * SAMPLE default, not a decision, and v7 never reads it as "media open to everyone": the
 * v7 media tree is fail-closed ('publication') unless DEDALO_MEDIA_ACCESS_MODE says
 * otherwise. The migration says so loudly, because an install that really served open
 * media in v6 changes behaviour at the first v7 boot — anonymous users then see only the
 * published records' public qualities.
 */
function legacyMediaProtectionNotice(records: ReadonlyMap<string, DefineRecord>): string | null {
	const legacy = records.get('DEDALO_PROTECT_MEDIA_FILES');
	if (legacy === undefined || legacy.kind !== 'literal') return null;
	// ONE predicate with the transform that writes the key: the notice fires exactly when
	// the value is NOT carried (v6 itself honoured only a strict `true`; `false`, `1`,
	// 'yes'… all meant OFF there, and all land on the fail-closed default here).
	const transform = V6_MIGRATION.DEDALO_PROTECT_MEDIA_FILES?.transform;
	if (transform !== undefined && transform(legacy.value) !== null) return null;
	return [
		`MEDIA ACCESS CHANGES: v6 DEDALO_PROTECT_MEDIA_FILES=${JSON.stringify(legacy.value)} is NOT carried as "open media".`,
		'   v6 protected media only on a strict true; anything else (false is the v6 sample default)',
		'   is not a choice v7 honours, and v7 media is FAIL-CLOSED: logged-in users',
		"   see everything, anonymous users only the published records' public qualities",
		"   (DEDALO_MEDIA_ACCESS_MODE='publication'). If this install REALLY serves its whole media",
		'   tree to anyone, set DEDALO_MEDIA_ACCESS_MODE=false in the .env by hand.',
		'   See docs/administration/configuration/media_protection.md.',
	].join('\n');
}

/** The plan while the defines are read, one by one. */
interface Draft {
	readonly planned: PlannedKey[];
	readonly skippedNull: string[];
	readonly notMigratable: string[];
	readonly droppedByReason: Map<string, string[]>;
	readonly unknown: string[];
}

/** A define v7 has no key for: kept under its reason. */
function dropDefine(draft: Draft, name: string, rule: MigrationRule): void {
	const reason = rule.reason ?? 'no reason recorded';
	draft.droppedByReason.set(reason, [...(draft.droppedByReason.get(reason) ?? []), name]);
}

/** A define with a v7 key: its value planned, or why it cannot be. */
function planDefine(draft: Draft, name: string, record: DefineRecord, rule: MigrationRule): void {
	const key = rule.target as string;
	// A key we DO want, whose v6 value is computed at runtime ($_SERVER, dirname(),
	// a function call): it cannot be baked. Never guess — name it and move on.
	if (record.kind === 'runtime') {
		draft.notMigratable.push(`${name} → ${key}`);
		return;
	}
	const value = encodeEnvValue(rule.transform ? rule.transform(record.value) : record.value);
	// an empty boot-critical value sets nothing: left out, so the verdict names the key
	if (value === null || !setsBootCritical(key, value)) {
		draft.skippedNull.push(name);
		return;
	}
	draft.planned.push({ key, value, from: name, rule });
}

/** One define, by its rule. */
function classifyDefine(draft: Draft, name: string, record: DefineRecord): void {
	const rule = V6_MIGRATION[name];
	if (rule === undefined) draft.unknown.push(name);
	else if (rule.cls === 'DROPPED') dropDefine(draft, name, rule);
	// TOOL_CONFIG moves into a tool's configuration, not the .env — planned by planToolConfigMoves.
	else if (rule.cls !== 'TOOL_CONFIG') planDefine(draft, name, record, rule);
}

/**
 * DEDALO_DIFFUSION_LANGS is DERIVED, never pinned. A stock v6 config says
 * `define('DEDALO_DIFFUSION_LANGS', DEDALO_PROJECTS_DEFAULT_LANGS)` — a pure ALIAS of the
 * project languages. v7 resolves an unset DEDALO_DIFFUSION_LANGS to the project languages,
 * so a pinned copy would leave publication behind the day a project language is added.
 * Written ONLY when v6 really overrode it. The comparison is on the ENCODED values (what v7
 * reads back), so a reordering counts as an override (the first language is the main one).
 */
function diffusionLangsVerdict(
	planned: readonly PlannedKey[],
): Pick<
	V6MigrationPlan,
	'diffusionLangsDerived' | 'diffusionLangsPlanned' | 'projectLangsPlanned'
> {
	const diffusion = planned.find((p) => p.key === 'DEDALO_DIFFUSION_LANGS')?.value;
	const project = planned.find((p) => p.from === 'DEDALO_PROJECTS_DEFAULT_LANGS')?.value;
	const derived = diffusion !== undefined && diffusion === project;
	return {
		diffusionLangsDerived: derived,
		diffusionLangsPlanned: diffusion !== undefined && !derived,
		projectLangsPlanned: project !== undefined,
	};
}

/** Classify every extracted define into what is written, what is reported, and why. */
export function planV6Migration(records: ReadonlyMap<string, DefineRecord>): V6MigrationPlan {
	const draft: Draft = {
		planned: [],
		skippedNull: [],
		notMigratable: [],
		droppedByReason: new Map(),
		unknown: [],
	};
	for (const [name, record] of records) classifyDefine(draft, name, record);
	const langs = diffusionLangsVerdict(draft.planned);
	const mediaNotice = legacyMediaProtectionNotice(records);
	return {
		...draft,
		planned: draft.planned.filter(
			({ key }) => !(langs.diffusionLangsDerived && key === 'DEDALO_DIFFUSION_LANGS'),
		),
		...langs,
		notices: [...(mediaNotice === null ? [] : [mediaNotice]), ...updateServerNotices(records)],
	};
}

/** One migrated `.env` line, in the writer grammar parseEnvFile reads back exactly (RCY-310). */
export function migratedEnvLine(planned: Pick<PlannedKey, 'key' | 'value'>): string {
	return `${planned.key}=${formatEnvValue(planned.value)}`;
}

/** A planned key the target already defines, and the spelling it is defined under. */
export interface AlreadyDefined extends PlannedKey {
	/** `key` itself, its PHP-catalog alias, or a retired spelling of it (RCZ-146). */
	readonly presentAs: string;
}

/**
 * Every spelling under which `key` is defined in a `.env` (RCZ-146): the key, its
 * PHP-catalog alias (readEnv falls back to it — env.ts PHP_KEY_ALIASES) and any retired
 * spelling renamed to it (config.ts refuses the boot on one: the operator renames it,
 * never the migration over it). The key itself first.
 */
function spellingsOf(key: string): string[] {
	const alias = PHP_KEY_ALIASES[key];
	const retired = Object.keys(RETIRED_ENV_KEYS).filter((old) => RETIRED_ENV_KEYS[old] === key);
	return [key, ...(alias === undefined ? [] : [alias]), ...retired];
}

/** The spelling `key` is defined under in `existing`, or null. */
export function presentSpelling(
	existing: Readonly<Record<string, string>>,
	key: string,
): string | null {
	return spellingsOf(key).find((spelling) => spelling in existing) ?? null;
}

/** A value a required STRING key accepts (readers.ts requireString: any but the empty one). */
const holdsText = (value: string): boolean => value.trim() !== '';

/** The entries a JSON value holds, and whether it is a list; null for anything else. */
function entriesOf(value: string): { list: boolean; count: number } | null {
	try {
		const parsed: unknown = JSON.parse(value);
		if (typeof parsed !== 'object' || parsed === null) return null;
		return { list: Array.isArray(parsed), count: Object.keys(parsed).length };
	} catch {
		// swallow:probe not JSON: the engine refuses the value too
		return null;
	}
}

/** A value a required language LIST key accepts (readers.ts requireList: a non-empty array). */
function holdsList(value: string): boolean {
	const entries = entriesOf(value);
	return entries?.list === true && entries.count > 0;
}

/** A value a required language MAP key accepts (readers.ts requireMap: a non-empty object). */
function holdsMap(value: string): boolean {
	const entries = entriesOf(value);
	return entries !== null && !entries.list && entries.count > 0;
}

/**
 * Without these a CONFIGURED install crash-loops on boot (config.ts's required set + the
 * language block), each with the values the engine's own reader accepts. Named by their v7
 * spelling.
 */
const BOOT_CRITICAL: Readonly<Record<string, (value: string) => boolean>> = {
	ENTITY: holdsText,
	DB_NAME: holdsText,
	DB_HOST: holdsText,
	DB_USER: holdsText,
	DEDALO_APPLICATION_LANGS: holdsMap,
	DEDALO_APPLICATION_LANGS_DEFAULT: holdsText,
	DEDALO_DATA_LANG_DEFAULT: holdsText,
	DEDALO_PROJECTS_DEFAULT_LANGS: holdsList,
};

/** False when `key` is boot-critical and the engine would refuse `value` for it (RDA-1720). */
function setsBootCritical(key: string, value: string): boolean {
	return BOOT_CRITICAL[key]?.(value) ?? true;
}

/** The variables a `.env` file defines (none when it does not exist). */
function definedIn(target: string): Record<string, string> {
	return existsSync(target) ? parseEnvFile(readFileSync(target, 'utf8')) : {};
}

/**
 * The boot-critical keys that would stay unset once `planned` is merged into `target`:
 * neither planned nor defined there by hand, under any spelling the engine reads. Judged on
 * the plan alone, a value v6 computes at runtime (or holds as null) refused every run, the
 * key set by hand as this tool asks included (RDA-197). A value the engine refuses (empty,
 * an empty language list) sets nothing, planned or present (RDA-1720).
 */
export function unresolvedBootCriticalKeys(
	planned: readonly Pick<PlannedKey, 'key' | 'value'>[],
	target: string,
): string[] {
	return unresolvedBeside(planned, definedIn(target));
}

/** The same verdict, beside variables already read (`existing`). */
export function unresolvedBeside(
	planned: readonly Pick<PlannedKey, 'key' | 'value'>[],
	existing: Readonly<Record<string, string>>,
): string[] {
	const willSet = new Set(
		planned.filter((p) => setsBootCritical(p.key, p.value)).map((p) => p.key),
	);
	return Object.keys(BOOT_CRITICAL).filter((key) => {
		const presentAs = presentSpelling(existing, key);
		// merged, a key the target defines is never written: its line decides
		if (presentAs !== null) return !setsBootCritical(key, existing[presentAs] ?? '');
		return !willSet.has(key);
	});
}

export const __test = { legacyMediaProtectionNotice };

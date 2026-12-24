/**
 * The v6 → v7 config migration's PURE halves — the plan and the `.env` merge — so the gate
 * drives the code that writes the operator's file, not a copy of it (RCY-402: the old
 * '.env writer MERGES' leg re-implemented the merge in the test body, so a mutant that
 * dropped the existing-key filter in the CLI left it green).
 *
 * The CLI (scripts/migrate_v6_config.ts) owns reading the v6 directory, the report and the
 * TOOL_CONFIG database moves; everything that decides WHAT is written, and HOW, is here.
 *
 * Gate: test/unit/config_migration.test.ts.
 */

import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
	formatEnvValue,
	PHP_KEY_ALIASES,
	parseEnvFile,
	RETIRED_ENV_KEYS,
} from '../../src/config/env.ts';
import {
	encodeEnvValue,
	type MigrationRule,
	V6_MIGRATION,
} from '../../src/config/migration_map.ts';
import type { DefineRecord } from '../../src/config/php_defines.ts';
import { updateServerNotices } from '../../src/config/update_hosts.ts';
import { writeAllSync } from '../../src/core/files/durable.ts';

/** One key the migration writes: the v7 key, its VALUE (unquoted — the writer quotes), where it came from. */
export interface PlannedKey {
	readonly key: string;
	readonly value: string;
	readonly from: string;
	readonly rule: MigrationRule;
}

export interface V6MigrationPlan {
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
export function legacyMediaProtectionNotice(
	records: ReadonlyMap<string, DefineRecord>,
): string | null {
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

/** Classify every extracted define into what is written, what is reported, and why. */
export function planV6Migration(records: ReadonlyMap<string, DefineRecord>): V6MigrationPlan {
	const planned: PlannedKey[] = [];
	const skippedNull: string[] = [];
	const notMigratable: string[] = [];
	const droppedByReason = new Map<string, string[]>();
	const unknown: string[] = [];

	for (const [name, record] of records) {
		const rule = V6_MIGRATION[name];
		if (rule === undefined) {
			unknown.push(name);
			continue;
		}
		// Moved into a tool's configuration, not the .env — planned by planToolConfigMoves.
		if (rule.cls === 'TOOL_CONFIG') continue;
		if (rule.cls === 'DROPPED') {
			const reason = rule.reason ?? 'no reason recorded';
			const bucket = droppedByReason.get(reason) ?? [];
			bucket.push(name);
			droppedByReason.set(reason, bucket);
			continue;
		}
		// A key we DO want, whose v6 value is computed at runtime ($_SERVER, dirname(),
		// a function call): it cannot be baked. Never guess — name it and move on.
		if (record.kind === 'runtime') {
			notMigratable.push(`${name} → ${rule.target}`);
			continue;
		}
		const value = encodeEnvValue(rule.transform ? rule.transform(record.value) : record.value);
		// an empty boot-critical value sets nothing: left out, so the verdict names the key
		if (value === null || !setsBootCritical(rule.target as string, value)) {
			skippedNull.push(name);
			continue;
		}
		planned.push({ key: rule.target as string, value, from: name, rule });
	}

	// --- DEDALO_DIFFUSION_LANGS: DERIVED, never pinned ----------------------------
	// A stock v6 config says `define('DEDALO_DIFFUSION_LANGS', DEDALO_PROJECTS_DEFAULT_LANGS)`
	// — a pure ALIAS of the project languages. v7 resolves an unset DEDALO_DIFFUSION_LANGS
	// to the project languages, so a pinned copy would leave publication behind the day a
	// project language is added. Written ONLY when v6 really overrode it. The comparison is
	// on the ENCODED values (what v7 reads back), so a reordering counts as an override
	// (the first language is the main one).
	const diffusionLangs = planned.find((p) => p.key === 'DEDALO_DIFFUSION_LANGS');
	const projectLangs = planned.find((p) => p.from === 'DEDALO_PROJECTS_DEFAULT_LANGS');
	const diffusionLangsDerived =
		diffusionLangs !== undefined &&
		projectLangs !== undefined &&
		diffusionLangs.value === projectLangs.value;
	if (diffusionLangsDerived && diffusionLangs !== undefined) {
		planned.splice(planned.indexOf(diffusionLangs), 1);
	}

	const notices: string[] = [];
	const mediaNotice = legacyMediaProtectionNotice(records);
	if (mediaNotice !== null) notices.push(mediaNotice);
	notices.push(...updateServerNotices(records));

	return {
		planned,
		skippedNull,
		notMigratable,
		droppedByReason,
		unknown,
		diffusionLangsDerived,
		diffusionLangsPlanned: diffusionLangs !== undefined && !diffusionLangsDerived,
		projectLangsPlanned: projectLangs !== undefined,
		notices,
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
function presentSpelling(existing: Readonly<Record<string, string>>, key: string): string | null {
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
	const willSet = new Set(
		planned.filter((p) => setsBootCritical(p.key, p.value)).map((p) => p.key),
	);
	const existing = definedIn(target);
	return Object.keys(BOOT_CRITICAL).filter((key) => {
		const presentAs = presentSpelling(existing, key);
		// merged, a key the target defines is never written: its line decides
		if (presentAs !== null) return !setsBootCritical(key, existing[presentAs] ?? '');
		return !willSet.has(key);
	});
}

export interface MergeResult {
	/** Keys appended. */
	readonly fresh: readonly PlannedKey[];
	/** Keys the target already defines, under any spelling the engine reads — left untouched. */
	readonly already: readonly AlreadyDefined[];
	/** The previous file's backup, when there was a previous file and something was written. */
	readonly backupPath: string | null;
}

/** Write `body` at 0600 and fsync it before the caller renames or relies on it. */
function writeDurably(path: string, body: string): void {
	const fd = openSync(path, 'w', 0o600);
	try {
		writeAllSync(fd, body);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

/** fsync a directory so a rename into it survives a crash (no-op where unsupported). */
function syncDirectory(dir: string): void {
	let fd: number | null = null;
	try {
		fd = openSync(dir, 'r');
		fsyncSync(fd);
	} catch {
		// Some filesystems refuse fsync on a directory; the rename is still atomic there.
	} finally {
		if (fd !== null) closeSync(fd);
	}
}

/**
 * MERGE the planned keys into `target`, never rewriting it: `../private/.env` is
 * append-only. A key the target already defines — under its own name, its PHP-catalog
 * alias or a retired spelling (RCZ-146: the engine reads the alias when the key is
 * absent, so an appended key would silently overrule it) — is left exactly as the
 * operator wrote it (the parser's last-definition-wins would otherwise let the migrated
 * v6 value overrule it); new keys are appended as one commented block; the previous file is kept as
 * `<target>.bak.<now>` and the new body lands by tmp + rename at 0600.
 *
 * Every line is formatted BEFORE anything is written, so a value no `.env` line can hold
 * (EnvValueRefusal) leaves the target untouched.
 */
export function mergeMigratedEnv(options: {
	readonly target: string;
	readonly planned: readonly PlannedKey[];
	/** The comment block's header lines (source files, stamp) — written as `# …` lines. */
	readonly header: readonly string[];
	readonly now?: number;
}): MergeResult {
	const { target, planned, header } = options;
	const previous = existsSync(target) ? readFileSync(target, 'utf8') : null;
	const existing = previous === null ? {} : parseEnvFile(previous);
	const fresh = planned.filter((p) => presentSpelling(existing, p.key) === null);
	const already = planned.flatMap((p) => {
		const presentAs = presentSpelling(existing, p.key);
		return presentAs === null ? [] : [{ ...p, presentAs }];
	});
	if (fresh.length === 0) return { fresh, already, backupPath: null };

	const block = ['', ...header.map((line) => `# ${line}`), ...fresh.map(migratedEnvLine), ''].join(
		'\n',
	);
	const body = (previous === null ? '' : previous.replace(/\n*$/, '\n')) + block;

	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	let backupPath: string | null = null;
	if (previous !== null) {
		backupPath = `${target}.bak.${options.now ?? Date.now()}`;
		writeDurably(backupPath, previous);
	}
	const tmp = `${target}.tmp.${process.pid}`;
	try {
		writeDurably(tmp, body);
		renameSync(tmp, target);
	} finally {
		// A failed write must not leave a 0600 copy of the whole merged .env (secrets) behind.
		rmSync(tmp, { force: true });
	}
	syncDirectory(dirname(target));
	return { fresh, already, backupPath };
}

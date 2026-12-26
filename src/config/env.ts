/**
 * Environment loader for the Dédalo TS server.
 *
 * Secrets and per-instance settings live OUTSIDE the web root in `../private/.env`
 * (a sibling `private/` directory next to this repo — the same convention the PHP
 * tree uses, but a SEPARATE directory: the two servers never share config files,
 * per spec §5 "Config & independence").
 *
 * Bun auto-loads `.env` from the project cwd only, so we read the private file
 * explicitly. Precedence (highest wins):
 *   1. real process environment variables (lets CI/systemd override anything)
 *   2. ../private/.env
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Absolute path of the repo root (this file lives at <root>/src/config/env.ts). */
export const projectRoot: string = resolve(import.meta.dir, '../..');

/**
 * The private config directory: sibling of the repo, outside any web root.
 * Relocatable via DEDALO_PRIVATE_DIR (read from the real process env at
 * bootstrap — this is the loader itself, so it cannot use readEnv). Both the
 * READ side (this file's `.env` load) and the WRITE side (the installer) honor
 * it, so the whole private tree can move together (containers, install drives).
 */
export const privateDir: string =
	process.env.DEDALO_PRIVATE_DIR !== undefined && process.env.DEDALO_PRIVATE_DIR !== ''
		? resolve(process.env.DEDALO_PRIVATE_DIR)
		: resolve(projectRoot, '../private');

/**
 * Parse a dotenv-style file into a plain map.
 * Supports `KEY=value`, blank lines, `#` comments ON THEIR OWN LINE, and
 * single/double-quoted values.
 * Intentionally minimal — no interpolation, no multiline values (boring on purpose).
 *
 * AN INLINE COMMENT IS REFUSED, NOT GUESSED (RCX-054). `KEY=2   # note` has three
 * readings among the parsers that read this same file — compose strips the
 * tail, systemd's EnvironmentFile= keeps it, the rollback and watchdog
 * shell readers keep it — and this one kept it too, so a documented tuning
 * line silently fell back to the default (`Number('2   # note')` is NaN). The
 * one grammar every reader agrees on is "no such line": an unquoted value with
 * whitespace before a `#`, or a quoted value with text after its closing
 * quote, throws EnvFileSyntaxError naming the line and key (never the value —
 * it may be a secret). A `#` with no whitespace before it (`a#b`, a URL
 * fragment) is part of the value, as everywhere; a value that needs ` #` is
 * quoted, which envQuote (core/install/config_persist.ts) already writes.
 * Gate: test/unit/env_inline_comment_refusal.test.ts.
 *
 * THE BACKUP SCRIPTS READ THE SAME FILE BY THESE RULES, in shell (deploy/dedalo-db-backup.sh
 * and dedalo-tree-backup.sh, `--env-file`): a rule changed here is changed there.
 * Gate: test/unit/env_file_shell_reader_native.test.ts (one corpus, both readers).
 */
export function parseEnvFile(fileContent: string): Record<string, string> {
	const parsedEntries: Record<string, string> = {};
	const lines = fileContent.split('\n');
	for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
		const line = (lines[lineIndex] as string).trim();
		if (line.length === 0 || line.startsWith('#')) {
			continue;
		}
		const separatorIndex = line.indexOf('=');
		if (separatorIndex <= 0) {
			continue; // not a KEY=value line; ignore silently like dotenv does
		}
		const key = line.slice(0, separatorIndex).trim();
		const tail = line.slice(separatorIndex + 1);
		let value = tail.trim();
		// The check reads the UNTRIMMED tail too (RCY-409): `KEY= # note` trims to
		// '# note', which has no whitespace before its `#` any more — compose reads
		// that line as EMPTY, so a value may begin with `#` only when quoted.
		if (isAmbiguousEnvValue(value) || /^\s+#/.test(tail)) {
			throw new EnvFileSyntaxError(lineIndex + 1, key);
		}
		// Strip one matching pair of surrounding quotes, if present. Inside DOUBLE
		// quotes `\"` is an escaped quote — the exact inverse of the installer's
		// envQuote (core/install/config_persist.ts), so a written value containing
		// `"` (a database or SMTP password) reads back as written. Before
		// 2026-10-11 the backslash stayed in (`a\"b`), so a resumed install compared
		// the right password against a corrupted copy. Single quotes are literal.
		if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
			value = unescapeDoubleQuoted(value.slice(1, -1));
		} else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
			value = value.slice(1, -1);
		}
		parsedEntries[key] = value;
	}
	return parsedEntries;
}

/**
 * A .env line no reader can agree on (see parseEnvFile). Names line + key, never the value.
 *
 * The KEY is named only when it is a well-formed key name (RCY-199): it is raw text from a
 * file the service user may write, and this message reaches root's terminal (the
 * installer's --refresh-units verb, a boot refusal on a supervised console). A key that
 * carries escape sequences or anything else outside the key grammar is described, never
 * echoed — an echoed ESC/OSC sequence can repaint the screen or write root's clipboard.
 */
export class EnvFileSyntaxError extends Error {
	readonly line: number;
	/** The key as it may be displayed: the key itself, or a description when it is not printable. */
	readonly key: string;
	constructor(line: number, key: string) {
		const shownKey = displayableEnvKey(key);
		super(
			`.env line ${line} (${shownKey}): a '#' after the value is not a comment here — ` +
				'move the comment to its own line, or quote the value if the # belongs to it',
		);
		this.name = 'EnvFileSyntaxError';
		this.line = line;
		this.key = shownKey;
	}
}

/** The key grammar every .env reader and writer of the engine uses. */
const ENV_KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A raw key from a .env line as it may be shown on a terminal: itself when well-formed, else a description. */
export function displayableEnvKey(key: string): string {
	return ENV_KEY_NAME.test(key) ? key : 'a malformed key name';
}

/**
 * True when a trimmed value carries text a reader may take as a comment: an
 * unquoted value with whitespace before a `#`, or a value that OPENS a quote
 * and does not end with the same quote (`"a" # note`, `'a`).
 */
function isAmbiguousEnvValue(value: string): boolean {
	const opener = value[0];
	if (opener === '"' || opener === "'") {
		return value.length < 2 || !value.endsWith(opener);
	}
	return /\s#/.test(value);
}

/**
 * THE WRITER GRAMMAR — the exact inverse of parseEnvFile (RCY-310):
 * `parseEnvFile(`K=${formatEnvValue(v)}`).K === v` for every value a `.env` line can hold.
 * It is DEFINED by that round trip, so it cannot drift from the reader: a value the
 * parser reads back verbatim is written verbatim (a JSON list stays a readable plain
 * line) unless it holds a backslash, which systemd's EnvironmentFile= — how a backup unit
 * rendered before 2026-12-26 reads the same file — drops from an unquoted value (RDA-747); otherwise it is single-quoted (literal inside — the remedy the refusal message
 * names for a value holding ` #`); a value that itself holds a `'` is double-quoted with
 * each `"` escaped. Empty is written `""`. A CR, LF or NUL cannot live on one line — a
 * newline would START A NEW `KEY=` LINE (key injection, OPS-02) — so it is refused, never
 * written. The installer's envQuote (core/install/config_persist.ts) writes a stricter
 * subset of the same reader's grammar. Gate: test/unit/config_migration.test.ts.
 */
export function formatEnvValue(value: string): string {
	if (/[\r\n\0]/.test(value)) throw new EnvValueRefusal();
	if (value === '') return '""';
	if (!value.includes('\\') && readsBackAs(value, value)) return value;
	if (!value.includes("'")) return `'${value}'`;
	return `"${value.replace(/"/g, '\\"')}"`;
}

/** Does the line `K=<written>` parse back to exactly `expected`? */
function readsBackAs(written: string, expected: string): boolean {
	try {
		return parseEnvFile(`K=${written}`).K === expected;
	} catch {
		return false;
	}
}

/** A value no `.env` line can hold (a CR, LF or NUL). Never echoes the value — it may be a secret. */
export class EnvValueRefusal extends Error {
	constructor() {
		super('a configuration value contains a line break or NUL, which a .env line cannot hold');
		this.name = 'EnvValueRefusal';
	}
}

/**
 * `\"` → `"`, scanning left to right (a `\` not followed by `"` is literal), so
 * every value envQuote writes — which escapes each `"` and nothing else — has
 * exactly one reading. Gate: test/unit/install_persist_config.test.ts.
 */
function unescapeDoubleQuoted(inner: string): string {
	let out = '';
	for (let index = 0; index < inner.length; index++) {
		const char = inner[index] as string;
		if (char === '\\' && inner[index + 1] === '"') {
			out += '"';
			index++;
		} else {
			out += char;
		}
	}
	return out;
}

/** Values read from ../private/.env (empty object when the file does not exist yet). */
const privateFileValues: Record<string, string> = (() => {
	const envFilePath = join(privateDir, '.env');
	if (!existsSync(envFilePath)) {
		return {};
	}
	return parseEnvFile(readFileSync(envFilePath, 'utf-8'));
})();

/**
 * Read a RETIRED key's value under its replacement name for the rest of this
 * process (env_retired_rename.ts — the ONE caller): after the boot appended the
 * replacement line to the file, or when the smoke child tolerates a key the
 * real boot will rename. The parsed map is the file's mirror, so it learns the
 * line the boot itself wrote.
 */
export function adoptRenamedEnvValue(key: string, value: string): void {
	privateFileValues[key] = value;
}

/**
 * Run `work` as if the configuration file held `key=value`, then put back exactly what the
 * file's mirror held before (the line, or its absence) — TEST ISOLATION ONLY: the mirror is
 * process-wide, so a gate that borrowed it and wrote anything else back would leak into every
 * later file of the run. Awaits `work` when it is async.
 */
export async function withPrivateFileValueForTests<R>(
	key: string,
	value: string,
	work: () => R | Promise<R>,
): Promise<R> {
	const had = Object.hasOwn(privateFileValues, key);
	const prior = privateFileValues[key];
	privateFileValues[key] = value;
	try {
		return await work();
	} finally {
		if (had) privateFileValues[key] = prior as string;
		else delete privateFileValues[key];
	}
}

/**
 * PHP-catalog constant names honored as FALLBACK spellings of TS-native keys,
 * so an administrator migrating from the PHP server can carry their existing
 * `DEDALO_*` .env lines over unchanged. The TS-native name always wins when
 * both are set; keys whose VALUE SHAPE differs between the engines (e.g.
 * APPLICATION_LANGS list vs DEDALO_APPLICATION_LANGS map) are intentionally
 * NOT aliased. Census: ../private/sample.env.
 */
export const PHP_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
	ENTITY: 'DEDALO_ENTITY',
	MAIN_SECTION: 'MAIN_FALLBACK_SECTION',
	DB_NAME: 'DEDALO_DATABASE_CONN',
	DB_HOST: 'DEDALO_HOSTNAME_CONN',
	DB_PORT: 'DEDALO_DB_PORT_CONN',
	DB_USER: 'DEDALO_USERNAME_CONN',
	DB_PASSWORD: 'DEDALO_PASSWORD_CONN',
	DB_SOCKET: 'DEDALO_SOCKET_CONN',
	MEDIA_PATH: 'DEDALO_MEDIA_PATH',
	MENU_SKIP_TIPOS: 'DEDALO_ENTITY_MENU_SKIP_TIPOS',
	DEDALO_SLOW_QUERY_MS: 'SLOW_QUERY_MS',
	DEDALO_RAG_EMBEDDING_PROVIDER: 'DEDALO_RAG_PROVIDER',
	DEDALO_RAG_EMBEDDING_MODEL: 'DEDALO_RAG_MODEL',
	DEDALO_RAG_EMBEDDING_ENDPOINT: 'DEDALO_RAG_ENDPOINT',
	DEDALO_RAG_DB_NAME: 'DEDALO_RAG_DB_DATABASE_CONN',
});

/**
 * Keys RETIRED by a rename, mapped to their replacement. A retired spelling is
 * NOT an alias: it no longer configures anything, so leaving it in place would
 * silently fall back to the new key's default — the exact "silent scope
 * narrowing" the hard rules ban. `config.ts` refuses the boot when a retired key
 * is set and its replacement is not; `config/migration_map.ts` turns the same
 * table into the v6→v7 rename rules. It lives HERE, in the vocabulary module, so
 * neither consumer has to import (and thereby BUILD) the frozen config.
 */
export const RETIRED_ENV_KEYS: Readonly<Record<string, string>> = Object.freeze({
	DEDALO_PREFIX_TIPOS: 'ACTIVE_ONTOLOGY_TLDS', // renamed 2026-07-11 (WC-028)
	// renamed 2026-07-25: it was indistinguishable from DEDALO_MEDIA_WEB_BASE (both
	// are an origin + '/dedalo/<mediaDir>' prefix appended to the same media-root
	// relative file_path). The pair now names its AUDIENCE: WEB_BASE = the client,
	// EXPORT_BASE = content that leaves the application.
	DEDALO_MEDIA_BASE_URL: 'DEDALO_MEDIA_EXPORT_BASE',
	// renamed 2026-11-22 (owner ruling): the TS-era spelling broke the catalog's
	// naming — its siblings are DEDALO_DATA_LANG_SELECTOR / _DEFAULT, and v6 named
	// it DEDALO_DATA_LANG_SYNC (which was an ALIAS of it until now).
	DATA_LANG_SYNC: 'DEDALO_DATA_LANG_SYNC',
	// renamed 2026-11-22 (owner ruling, same reason): the other un-prefixed
	// language keys take their DEDALO_ (v6) names; each was an ALIAS of the v6
	// spelling until now.
	APPLICATION_LANG: 'DEDALO_APPLICATION_LANG',
	DATA_LANG: 'DEDALO_DATA_LANG',
	PROJECTS_DEFAULT_LANGS: 'DEDALO_PROJECTS_DEFAULT_LANGS',
});

/** Both spellings of one retired key: the early v7 one and the v6 one. */
const NOLAN_RETIRED = 'data without language is always stored under the code lg-nolan';

/**
 * Keys RETIRED WITHOUT A REPLACEMENT, each with what the engine does instead. A line that
 * still sets one configures nothing and never stops the boot: the server's boot log says it
 * is ignored (core/boot/phases/preflight.ts `warnRetiredIgnoredKeys`) and the v6 migration
 * drops it with the same sentence (migration_map.ts). Owner rulings J-2 to J-4 and OQ-2 to OQ-5
 * (2026-12-24).
 */
export const RETIRED_IGNORED_KEYS: Readonly<Record<string, string>> = Object.freeze({
	DEDALO_SESSION_CACHE_EXPIRE:
		'it was only shown, and no upload expired by it; an abandoned upload is removed after 24 hours without a change',
	DEDALO_SECTION_USERS_TIPO: 'the user accounts are always kept in the section dd128',
	DEDALO_NOTIFICATIONS:
		'nothing read it; the notice that somebody else is editing a field belongs to DEDALO_LOCK_COMPONENTS',
	DEDALO_DATA_NOLAN: NOLAN_RETIRED,
	DATA_NOLAN: NOLAN_RETIRED,
	DEDALO_RAG_CHUNK_STRATEGY:
		'nothing applied it; every text is cut by its own structure (DEDALO_RAG_CHUNK_TOKENS sets the size)',
	DEDALO_RAG_SEMANTIC_BREAKPOINT_THRESHOLD: 'nothing applied it; no text is cut by meaning',
	DEDALO_FILE_BIN_PATH: 'nothing ran it; an upload is checked by the engine itself',
	DEDALO_AI_MODEL_ALLOW_HUB:
		'the browser always reads the models from the local store (DEDALO_AI_MODEL_STORE)',
});

/**
 * Read one env value with the documented precedence (process env > private .env),
 * then the same chain under the key's PHP-catalog alias name, if it has one.
 * Returns undefined when the key is set nowhere.
 *
 * THERE IS NO `fallback` PARAMETER, AND THAT IS THE POINT.
 *
 * It used to take one, and ~160 call sites passed a literal — so a key's default lived
 * wherever its reader happened to be called. `DEDALO_HOST` ended up with two different
 * defaults depending on which file you landed in, `APPLICATION_LANGS` was hardcoded to
 * `lg-spa,lg-cat,lg-eng` in three of them, and a generated census could only ever document
 * whichever one it happened to read. Defaults now live in `src/config/catalog/` — one per
 * key, next to the prose that describes it — and are resolved by `readers.ts`
 * (`readString`, `readNumber`, `readBool`, `readList`, …), which take a key and nothing
 * else.
 *
 * Deleting this parameter is what turns that rule from a convention into a GATE: passing a
 * default here is now a compile error (TS2554), not a code-review opinion. Use the typed
 * readers. Use bare `readEnv(key)` only where ABSENCE is itself meaningful and the consumer
 * derives its own behavior from it.
 */
export function readEnv(key: string): string | undefined {
	const direct = process.env[key] ?? privateFileValues[key];
	if (direct !== undefined) return direct;
	const alias = PHP_KEY_ALIASES[key];
	if (alias !== undefined) {
		const aliased = process.env[alias] ?? privateFileValues[alias];
		if (aliased !== undefined) return aliased;
	}
	return undefined;
}

/**
 * One value as `../private/.env` ITSELF names it — the FILE half of readEnv's
 * chain only (the key, then its PHP-catalog alias), never the process
 * environment. For a decision that
 * must know the INSTALLATION's own value even after a test preload rewrote
 * process.env (src/config/suite_database.ts: "is this the application
 * database?"). Reads the map parsed once at load: no I/O.
 */
export function privateFileValue(key: string): string | undefined {
	const alias = PHP_KEY_ALIASES[key];
	return privateFileValues[key] ?? (alias === undefined ? undefined : privateFileValues[alias]);
}

/**
 * One value as the PROCESS environment names it — the process half of readEnv's
 * chain only (the key, then its PHP-catalog alias), never `../private/.env`.
 * The mirror of privateFileValue. For a decision that must know what the LAUNCH
 * declared, not what the shared config file says: `../private/.env` is read by
 * every launch method alike, so a value there cannot tell a supervised process
 * from an unsupervised one (src/core/update/supervision.ts). Read live, never
 * snapshotted.
 */
export function processEnvValue(key: string): string | undefined {
	const direct = process.env[key];
	if (direct !== undefined) return direct;
	const alias = PHP_KEY_ALIASES[key];
	return alias === undefined ? undefined : process.env[alias];
}

/**
 * Write entries into the process environment. The installer CLI's pre-config
 * bootstrap (scripts/install.ts): the frozen config reads its mandatory keys at
 * import, so the install answers must be in the environment BEFORE the engine
 * modules load. This is the ONE process.env writer outside this loader — a
 * caller outside src/config/ goes through it, never through `process.env`.
 */
export function seedProcessEnv(values: Readonly<Record<string, string>>): void {
	for (const [key, value] of Object.entries(values)) {
		process.env[key] = value;
	}
}

/**
 * Remove entries from the process environment — the mirror of seedProcessEnv,
 * and the same ONE-writer rule. The installer CLI reads its secrets
 * (DEDALO_INSTALL_*_PASSWORD) once and then drops them. A child spawned
 * afterwards lacks them ONLY when it is given `env: liveProcessEnv()` (or an
 * env built from envSnapshot): Bun.spawn/spawnSync without `env` hand the child
 * the process's ORIGINAL environ, deletes ignored (see liveProcessEnv).
 */
export function unsetProcessEnv(keys: readonly string[]): void {
	for (const key of keys) {
		delete process.env[key];
	}
}

/**
 * The process environment AS IT IS NOW (every seedProcessEnv/unsetProcessEnv
 * applied), for a child's explicit `env`. Measured on Bun 1.4.2: Bun.spawn and
 * Bun.spawnSync WITHOUT `env` pass the ORIGINAL environ — a key removed by
 * `delete process.env[k]` still reaches the child (node's spawnSync does not).
 * No `../private/.env` value is added (unlike envSnapshot): a child that needs
 * config reads it itself. Built fresh per call.
 */
export function liveProcessEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	return env;
}

/**
 * A merged env MAP with the same precedence readEnv applies (process env wins
 * over ../private/.env). For modules whose API takes an injectable env map
 * (e.g. ai/rag/multimodal_config.ts) — defaulting such a parameter to bare
 * `process.env` silently drops the private-file half of the precedence chain
 * (audit S2-21), which is exactly the trap this helper closes.
 *
 * Built fresh per call: tests mutate process.env at runtime and must see the
 * current values, so this must not be a boot-time snapshot.
 */
export function envSnapshot(): Record<string, string | undefined> {
	return { ...privateFileValues, ...process.env };
}

/** Like readEnv but throws a clear boot-time error when the key is missing. */
export function requireEnv(key: string): string {
	const value = readEnv(key);
	if (value === undefined || value === '') {
		throw new Error(
			`Missing required config key '${key}'. Set it in ${join(privateDir, '.env')} or as a process environment variable. See private/sample.env.`,
		);
	}
	return value;
}

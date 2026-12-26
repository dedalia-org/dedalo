/**
 * CATALOG-BACKED READERS — one argument, never a fallback.
 *
 * Every default the engine uses comes from `catalog/`, so a default cannot be restated at
 * a call site. That is the whole point: before this, ~160 call sites carried inline
 * literals, `DEDALO_HOST` had two different ones depending on the file, and the generated
 * census would have documented whichever the author of the catalog happened to copy.
 *
 * A reader takes a KEY and nothing else:
 *
 *     readString('DEDALO_TIMEZONE')      // not readEnv('DEDALO_TIMEZONE', 'Europe/Madrid')
 *     readNumber('DB_POOL_MAX')          // not readNumber('DB_POOL_MAX', 10)
 *
 * Once every call site is converted, `readEnv`'s `fallback` parameter is DELETED, and a
 * re-introduced inline default stops being a lint opinion and becomes a compile error.
 *
 * EMPTY-VALUE FIDELITY. `readEnv(k, 'x')` returns '' for a key explicitly set to empty,
 * while readNumber/readListEnv treat '' as unset. That difference is load-bearing —
 * `DB_PASSWORD=''` means trust/peer auth, NOT "use the default" — so it is declared per
 * entry (`emptyIsUnset`) rather than left to whichever reader happened to be called.
 */

import { CONFIG_CATALOG, catalogEntry } from './catalog/index.ts';
import type { CatalogEntry, ComputedDefault } from './catalog_types.ts';
import { readEnv, requireEnv } from './env.ts';
import { UNCONFIGURED } from './install_state.ts';
import { trimEndChars } from './linear_text.ts';
import { OFFICIAL_UPDATE_SERVER, retiredUpdateHost } from './update_hosts.ts';

/**
 * Does an empty value mean "unset"?
 *
 * The default reproduces the pre-catalog behavior EXACTLY, which differed by reader family:
 *   - `readEnv(k, 'x')` returned '' for a key set to empty. Every string AND every boolean
 *     came through it (`readEnv(k,'true') === 'true'`), so for those, empty is a VALUE:
 *     `DB_PASSWORD=` means trust/peer auth, and `SOME_FLAG=` means false, not "use default".
 *   - readNumber/readListEnv/readJsonMap treated '' as unset and fell back.
 *
 * Get this wrong and a boot changes behavior silently, so it is declared, not inferred.
 */
function emptyIsUnset(entry: CatalogEntry): boolean {
	const emptyIsAValue = entry.type === 'string' || entry.type === 'boolean';
	return entry.emptyIsUnset ?? !emptyIsAValue;
}

/** The raw configured value, or undefined when the key is unset (per the entry's rule). */
function raw(key: string): string | undefined {
	const value = readEnv(key);
	if (value === undefined) return undefined;
	if (emptyIsUnset(catalogEntry(key)) && value.trim() === '') return undefined;
	return value;
}

/** Resolve the catalog default, running the thunk when it is a computed one. */
function defaultOf(key: string): unknown {
	const { default: value } = catalogEntry(key);
	return typeof value === 'function' ? (value as ComputedDefault)(readString) : value;
}

function resolve(key: string): unknown {
	const configured = raw(key);
	if (configured !== undefined) return configured;
	return defaultOf(key);
}

/**
 * On an unconfigured box the sentinel wins OUTRIGHT — it is not a fallback consulted after
 * the env. (Such a box never serves: server.ts refuses to start on it. The sentinels exist
 * so `config` can still be IMPORTED there — by the install probe child, by `config:gen` in
 * CI, and by the server on its way to that refusal.)
 *
 * This is subtle and it bit once. UNCONFIGURED is decided by treating an EMPTY required key
 * as unset, but a string reader treats empty as a VALUE (`DB_PASSWORD=` means trust auth).
 * So on a box with `ENTITY=`, "consult the env first, then fall back to the sentinel"
 * yields '' where the pre-catalog `requireOrInstallSentinel` returned 'install'. Check
 * UNCONFIGURED FIRST, exactly as it did.
 */
function requiredValue(key: string): unknown {
	const entry = catalogEntry(key);
	if (UNCONFIGURED && entry.installSentinel !== undefined) return entry.installSentinel;
	return requireEnv(key);
}

// ---------------------------------------------------------------------------
// Scalars
// ---------------------------------------------------------------------------

/**
 * A key's value as text. A key the catalog types `number` answers its
 * readNumber value (RCX-053): the raw configured text of a number key is never
 * handed out, so `Number(readString(k))` — spelled at many call sites — cannot
 * see `7200 # 2h` / `12h` and turn it into a NaN that silently switches off
 * every comparison it feeds (idle expiry, the login throttle). An unset key
 * with no default stays ''.
 */
export function readString(key: string): string {
	if (catalogEntry(key).type === 'number') {
		const value = readNumber(key);
		return Number.isFinite(value) ? String(value) : '';
	}
	const value = resolve(key);
	const text = value === undefined ? '' : String(value);
	const { choices } = catalogEntry(key);
	return choices === undefined ? text : oneOfChoices(key, text, choices);
}

/**
 * A configured value outside its key's closed `choices` set — a BOOT refusal (config
 * is built at import), never a wire error. `src/config/` may not import `src/core/`,
 * so it is its own typed class (the DevListenerTlsRefusal precedent), not a
 * DedaloError. `message` is the operator's sentence (key + set named, the value never
 * echoed); `key`/`choices` are for a caller that wants to say more.
 */
export class ConfigValueRefusal extends Error {
	constructor(
		readonly key: string,
		readonly choices: readonly string[],
	) {
		super(
			`Config key '${key}' must be one of: ${choices.join(', ')} (case-insensitive). See install/sample.env.`,
		);
		this.name = 'ConfigValueRefusal';
	}
}

/**
 * A `choices` key's value as its lower-cased member, or a ConfigValueRefusal naming
 * the key and the set — at config build, i.e. a boot refusal.
 */
function oneOfChoices(key: string, text: string, choices: readonly string[]): string {
	const normalized = text.trim().toLowerCase();
	if (choices.includes(normalized)) return normalized;
	throw new ConfigValueRefusal(key, choices);
}

/** For a key whose ABSENCE is meaningful (the consumer derives its own behavior). */
export function readOptionalString(key: string): string | undefined {
	const configured = raw(key);
	if (configured !== undefined) return configured;
	const value = defaultOf(key);
	return value === undefined ? undefined : String(value);
}

export function readNumber(key: string): number {
	const entry = catalogEntry(key);
	const configured = raw(key);
	let value: number;
	if (configured === undefined) {
		value = Number(defaultOf(key));
	} else {
		const parsed = Number(configured);
		if (Number.isFinite(parsed)) value = parsed;
		else {
			value = Number(defaultOf(key));
			reportConfigValue(
				key,
				'is not a number in the configuration — using its default. A value must be a plain number: no unit, no inline comment.',
			);
		}
	}
	const { clamp } = entry;
	if (clamp !== undefined) {
		if (clamp.min !== undefined) value = Math.max(clamp.min, value);
		if (clamp.max !== undefined) value = Math.min(clamp.max, value);
	}
	refuseTimerOverflow(key, value, entry.timerUnit);
	return value;
}

/** The longest wait a JS timer takes, in ms; a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** A timeout longer than any timer can wait — a BOOT refusal, like ConfigValueRefusal. */
class ConfigTimerRefusal extends Error {
	constructor(
		readonly key: string,
		/** The largest value the key takes, in its own unit. */
		readonly limit: number,
		unit: 'ms' | 's',
	) {
		super(
			`Config key '${key}' is longer than a timer can wait: the most it takes is ${limit} ${unit === 's' ? 'seconds' : 'milliseconds'} (about 24 days). See install/sample.env.`,
		);
		this.name = 'ConfigTimerRefusal';
	}
}

/** Refuse a timeout key's value past the timer limit (see CatalogEntry.timerUnit). */
function refuseTimerOverflow(key: string, value: number, unit: CatalogEntry['timerUnit']): void {
	if (unit === undefined) return;
	const limit = unit === 's' ? Math.floor(MAX_TIMER_MS / 1000) : MAX_TIMER_MS;
	if (value > limit) throw new ConfigTimerRefusal(key, limit, unit);
}

/**
 * EVERY timeout key is read ONCE at config build, so one that is too long refuses the boot
 * and not the first request that arms its timer (owner ruling T-4, 2026-12-24).
 */
export function assertTimerConfigValues(): void {
	for (const [key, entry] of Object.entries(CONFIG_CATALOG)) {
		if ((entry as CatalogEntry).timerUnit !== undefined) readNumber(key);
	}
}

/** Lines already said — a reader may run on every request, its complaint is one per process. */
const reportedValues = new Set<string>();

/** Say, once per process, what the engine does with a key's unusable value. Never echoes the value. */
export function reportConfigValue(key: string, sentence: string): void {
	const line = `[config] ${key} ${sentence}`;
	if (reportedValues.has(line)) return;
	reportedValues.add(line);
	console.error(line);
}

/**
 * A boolean key whose configured value has no single reading — a BOOT refusal, like
 * ConfigValueRefusal (RCY-326). Names the key, never the value.
 */
export class ConfigBooleanRefusal extends Error {
	constructor(
		readonly key: string,
		readonly empty: boolean,
	) {
		super(
			empty
				? `Config key '${key}' is set to an EMPTY value. It is a true/false setting whose default is true, and the engine's readers do not agree on what empty means: write ${key}=true or ${key}=false, or delete the line to use the default. See install/sample.env.`
				: `Config key '${key}' must be exactly true or false (lower-case, no quotes needed). Another spelling (TRUE, 1, yes, on) is not read as true. See install/sample.env.`,
		);
		this.name = 'ConfigBooleanRefusal';
	}
}

/**
 * EVERY `type: 'boolean'` key's configured value is checked ONCE, at config build (i.e.
 * at boot), and anything without one reading refuses the boot (RCY-326).
 *
 * Why at the value and not at each reader: the engine reads its 34 boolean keys at ~50
 * sites spelled three ways (`=== 'true'`, `!== 'true'`, `!== 'false'`), through
 * readString, readBool and raw readEnv. Each of those spellings is right for exactly two
 * values — `true` and `false` — and silently wrong for every other: `DEDALO_SINGLE_SESSION=TRUE`
 * booted green with single-session OFF, `DEDALO_ACCESS_LOG=1` logged nothing,
 * `DEDALO_LOCK_COMPONENTS=TRUE` turned the default-on lock OFF. Holding the VALUE to those
 * two spellings makes every reader correct at once, including readers this file never
 * sees, so no new site can reintroduce the class. The rule is exact — no trim, no case
 * fold — because the sites compare exactly.
 *
 * EMPTY is a value for a boolean (see emptyIsUnset): on a key whose default is `false`
 * every reader takes it as false — the default — so it stands. On a key whose default is
 * TRUE the readers split (`=== 'true'` reads off, `!== 'false'` reads on), so it refuses
 * rather than pick one. `read` is injectable so a gate drives it without the environment.
 * Gate: test/unit/config_boolean_refusal_native.test.ts.
 */
export function assertBooleanConfigValues(
	read: (key: string) => string | undefined = readEnv,
): void {
	for (const [key, entry] of Object.entries(CONFIG_CATALOG)) {
		if (entry.type !== 'boolean') continue;
		const value = read(key);
		if (value === undefined || value === 'true' || value === 'false') continue;
		if (value === '' && entry.default === false) continue;
		throw new ConfigBooleanRefusal(key, value.trim() === '');
	}
}

/**
 * EVERY key with a closed `choices` set is checked ONCE, at config build (i.e. at
 * boot), exactly as `readString` judges it: a value outside the set refuses the boot
 * (ConfigValueRefusal) instead of throwing on the first request that reads it
 * (RCY-161 — TRUSTED_PROXY_TRANSPORT was read per request, so a typo there served,
 * attributing every socket caller to one address).
 */
export function assertChoiceConfigValues(): void {
	for (const [key, entry] of Object.entries(CONFIG_CATALOG)) {
		if ((entry as CatalogEntry).choices !== undefined) readString(key);
	}
}

export function readBool(key: string): boolean {
	const configured = raw(key);
	if (configured === undefined) return defaultOf(key) === true;
	return configured === 'true';
}

// ---------------------------------------------------------------------------
// Collections
// ---------------------------------------------------------------------------

/**
 * The members of a list value written as a JSON array; null when it is no array, said: the
 * value is then cut at its commas, so `["a","b"` gives names that match nothing.
 */
function jsonListOf(key: string, text: string): readonly string[] | null {
	try {
		const parsed: unknown = JSON.parse(text);
		if (Array.isArray(parsed)) return Object.freeze(parsed.map(String));
	} catch {
		// swallow:probe the line below says it
	}
	reportConfigValue(
		key,
		'starts like a JSON array but is not valid JSON — it is read as a comma-separated list, brackets and quotes included. Correct the value.',
	);
	return null;
}

/** JSON array OR comma list — the shape most Dédalo list settings accept. */
export function readList(key: string): readonly string[] {
	const configured = raw(key);
	if (configured === undefined) {
		return Object.freeze([...((defaultOf(key) as readonly string[] | undefined) ?? [])]);
	}
	const trimmed = configured.trim();
	const fromJson = trimmed.startsWith('[') ? jsonListOf(key, trimmed) : null;
	if (fromJson !== null) return fromJson;
	return Object.freeze(
		trimmed
			.split(',')
			.map((entry) => entry.trim())
			.filter((entry) => entry !== ''),
	);
}

/**
 * A list of NAMES compared case-insensitively — host names and service identifiers.
 *
 * It exists so no caller ever splits one of these strings itself. The external-services
 * host allowlist is the reason it is its own reader rather than `readList`: that list is a
 * SECURITY decision (empty = every outbound request refused), and a decision enforced by
 * comparing strings must not turn on whether the operator typed `Zenon.DAINST.org`. Lower,
 * trim and de-duplicate once, here, so every comparison downstream is a plain equality on
 * an already-normalized value.
 */
export function readNameList(key: string): readonly string[] {
	const seen = new Set<string>();
	for (const entry of readList(key)) {
		const name = entry.trim().toLowerCase();
		if (name !== '') seen.add(name);
	}
	return Object.freeze([...seen]);
}

/**
 * Like readList, but UNSET (null) is distinguishable from an explicitly EMPTY list ([]).
 * The media public-quality list needs it: unset derives the install's delivery qualities,
 * while [] means no folder is public at all.
 */
export function readOptionalList(key: string): readonly string[] | null {
	if (raw(key) === undefined) return null;
	return readList(key);
}

/**
 * STRICTLY JSON — never a comma list. MEDIA_HTACCESS_ADDONS carries raw web-server
 * directives, and a directive legitimately contains commas (`RewriteRule ^ - [R=404,L]`);
 * a comma fallback would shred one directive into two broken rules and emit them into a
 * live web-server config. A malformed value logs and falls back — never junk rules.
 */
export function readJsonArray(key: string): readonly string[] {
	const configured = raw(key);
	const fallback = (): readonly string[] =>
		Object.freeze([...((defaultOf(key) as readonly string[] | undefined) ?? [])]);
	if (configured === undefined) return fallback();
	try {
		const parsed: unknown = JSON.parse(configured.trim());
		if (Array.isArray(parsed)) return Object.freeze(parsed.map(String));
	} catch {
		/* fall through to the loud refusal */
	}
	console.error(`[config] ${key} must be a JSON array of strings — ignoring the value.`);
	return fallback();
}

export function readMap(key: string): Readonly<Record<string, string>> {
	const configured = raw(key);
	const fallback = (): Readonly<Record<string, string>> =>
		Object.freeze({ ...((defaultOf(key) as Record<string, string> | undefined) ?? {}) });
	if (configured === undefined) return fallback();
	try {
		const parsed: unknown = JSON.parse(configured);
		if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
			const entries: Record<string, string> = {};
			for (const [mapKey, mapValue] of Object.entries(parsed)) entries[mapKey] = String(mapValue);
			return Object.freeze(entries);
		}
	} catch {
		/* fall through to the default */
	}
	return fallback();
}

// ---------------------------------------------------------------------------
// Bespoke shapes
// ---------------------------------------------------------------------------

/**
 * Media access mode: DEDALO_MEDIA_ACCESS_MODE when it names a real mode, an explicit
 * opt-out on THAT key when the operator asked for none, the legacy
 * DEDALO_PROTECT_MEDIA_FILES=true as 'private', else the FAIL-CLOSED default
 * 'publication'. Two keys, one answer — which is why it cannot be a generic reader.
 *
 * THE DEFAULT IS CLOSED (2026-08-24). It used to be `false`, and
 * `resolveModeSource()` reported that state, verbatim, as "default — no media protection
 * configured (media is world-readable)": an install that never made a decision published
 * its entire media tree — including unpublished records, master-quality originals and
 * rights-restricted material — to anyone who could guess a URL. A heritage system's
 * default must be the safe one; "the operator will configure it" is not a mechanism.
 *
 * 'publication' rather than 'private', deliberately. On an install with no publications
 * the two behave identically (the `pub/` marker dir is empty, so every anonymous request
 * fails rule B and 404s). They diverge only later — and there, `private` would silently
 * 404 the archive's OWN published site the day diffusion writes its first marker. A
 * default that becomes wrong once the system is used as intended is a trap; this one
 * is closed now and still correct then.
 *
 * An explicit `false` on the MODE key stays a real opt-out: an operator who deliberately
 * serves an open media tree (a fully public collection behind its own web server rules)
 * said so, and this must not silently overrule them. What is refused is SILENCE — and
 * the legacy key's `false`, which is the v6 sample default, not a choice (E6).
 */
export function readMediaAccessMode(
	read: (key: string) => string | undefined = readEnv,
): 'private' | 'publication' | false {
	// RAW reads, never readString (RCX-051): readString folds an ABSENT mode key into the
	// catalog default 'publication', so the legacy branch below ran only for a mode key
	// that was PRESENT and EMPTY — and absent is exactly the state a v6-migrated .env is
	// in (it carries DEDALO_PROTECT_MEDIA_FILES alone). `read` is the env reader; a gate
	// injects a map to drive true absence, which process.env + the private file cannot.
	const mode = read('DEDALO_MEDIA_ACCESS_MODE')?.trim();
	if (mode === 'private' || mode === 'publication') return mode;
	// The EXPLICIT opt-out, on the mode key. `readBool` is not used for the mode key
	// because it must distinguish "the operator wrote false" from "unset".
	if (mode === 'false' || mode === 'off' || mode === '0') return false;
	// The legacy key, consulted whenever the mode key is absent OR empty, and ONLY for its
	// `true` (→ 'private'). Its `false` is NOT an opt-out (owner ruling E6, 2026-12-11,
	// RCY-418): `define('DEDALO_PROTECT_MEDIA_FILES', false)` is the v6 SAMPLE default, so
	// the `false` every migrated install carries is a value nobody chose — reading it as
	// "the operator chose an open tree" handed the world-readable v6 behaviour back to
	// exactly the installs this default exists for. Legacy `false` (and its empty value,
	// which is absence) falls through to the fail-closed default; an install that really
	// wants open media says so on the v7 key (`DEDALO_MEDIA_ACCESS_MODE=false`). The v6
	// config migration warns about it (scripts/lib/v6_config_migration.ts), and the
	// media_control widget names the ignored key (core/media/protection.ts).
	const legacy = read('DEDALO_PROTECT_MEDIA_FILES')?.trim();
	if (legacy === 'true' && (mode === undefined || mode === '')) return 'private';
	// A non-empty value that is neither a known mode nor an opt-out is almost
	// certainly a typo ('privat', 'public'). It used to coerce to OFF — a typo that
	// opened the whole media tree. It now falls through to the fail-closed default,
	// which is the direction a typo must fail in, and is still logged loudly.
	if (mode !== undefined && mode !== '') {
		console.error(
			`[config] DEDALO_MEDIA_ACCESS_MODE='${mode}' is not a valid mode ('private' | 'publication' | 'false') — falling back to the fail-closed default 'publication'. Fix the value or unset it.`,
		);
	}
	return 'publication';
}

/**
 * THE parse of every key that holds a JSON array of OBJECTS: null when it is unset or
 * empty, and null — loudly, naming the key, the consequence and the shape — when it is not
 * JSON or not an array. The entries are the caller's to judge, and every dropped one owes a
 * line (RDA-1309: a list that parsed on its own was silent).
 */
function objectListOf(key: string, consequence: string, shape: string): unknown[] | null {
	const configured = raw(key);
	if (configured === undefined || configured.trim() === '') return null;
	let problem = 'is valid JSON but not an ARRAY';
	try {
		const parsed: unknown = JSON.parse(configured);
		if (Array.isArray(parsed)) return parsed;
	} catch (error) {
		// swallow:probe the refusal below says it, with the parser's own reason
		problem = `is not valid JSON (${error instanceof Error ? error.message : 'parse error'})`;
	}
	console.error(
		`[config] ${key} ${problem} — ${consequence}. It must be a JSON array of ${shape}.`,
	);
	return null;
}

/**
 * A JSON array of {name,url,code} server descriptors; invalid entries are dropped.
 *
 * A MALFORMED value used to degrade to `[]` in total silence, and the two keys
 * this reads (CODE_SERVERS, ONTOLOGY_SERVERS) are hand-edited in an append-only
 * `.env`, so the typo that produces one is ordinary. Measured on the museum
 * install 2026-08-24: a third object appended OUTSIDE the array
 * (`…}],{"name":"Local code server"…`) silently dropped ALL THREE servers,
 * including the two official ones, and the update panel rendered an empty
 * server list with nothing anywhere saying why. Same posture as
 * readMediaAccessMode: the resolved state is unchanged, but it is LOUD.
 */
export function readServerList(
	key: string,
): readonly { name: string; url: string; code: string }[] {
	const parsed = objectListOf(key, 'NO servers are configured from it', '{name,url,code}');
	if (parsed === null) return Object.freeze([]);
	const kept = parsed.filter(
		(entry): entry is { name: string; url: string; code: string } =>
			entry !== null &&
			typeof entry === 'object' &&
			typeof (entry as { name: unknown }).name === 'string' &&
			typeof (entry as { url: unknown }).url === 'string' &&
			typeof (entry as { code: unknown }).code === 'string',
	);
	if (kept.length !== parsed.length) {
		console.error(
			`[config] ${key}: ${parsed.length - kept.length} of ${parsed.length} entries were DROPPED (each needs string name, url and code).`,
		);
	}
	return Object.freeze(kept);
}

/**
 * THE UPDATE-SOURCE TRANSPORT RULE (update audit 2026-10-29, U-24): a code or
 * ontology master is `https://`, or plain http on THIS machine (loopback — the
 * two-server dev flow), or plain http anywhere
 * when the development seam DEDALO_UPDATE_HTTP_SOURCES_DEV is on. The shared
 * `code` and the archives must never cross a network in clear. Pure; the
 * downloaders re-check every URL with it (src/core/update/code_download.ts,
 * src/core/ontology/data_io_import.ts).
 */
export function isSecureUpdateSource(url: string, allowHttp: boolean): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol === 'https:') return true;
	if (parsed.protocol !== 'http:') return false;
	return allowHttp || ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
}

/** Docs anchors a stale-host line points at, by list key. */
const STALE_HOST_DOCS: Readonly<Record<string, string>> = Object.freeze({
	CODE_SERVERS: 'docs/administration/configuration/config.md#defining-server-code-provider',
	ONTOLOGY_SERVERS: 'docs/administration/configuration/config.md#ontology-servers',
});

/**
 * ONE actionable line per list when any entry still names a retired official host
 * (update_hosts.ts: the v6 master, v7's first address). The
 * entry is NOT rewritten or dropped: the operator edits `../private/.env`.
 */
export function warnRetiredUpdateHost(
	key: string,
	servers: readonly { readonly url: string }[],
): void {
	const stale = servers
		.map((entry) => retiredUpdateHost(entry.url))
		.filter((host) => host !== null);
	if (stale.length === 0) return;
	console.error(
		`[config] ${key}: an entry still points at ${[...new Set(stale)].join(' and ')}, which is retired for v7 installations — edit ${key} in ../private/.env to ${OFFICIAL_UPDATE_SERVER.url} (release) or https://beta7.dedalo.dev/dedalo/core/api/v1/json/ (opt-in beta, own access code) and restart. See ${STALE_HOST_DOCS[key] ?? 'docs/administration/configuration/config.md'}.`,
	);
}

/**
 * ONE boot line naming the CODE-ONLY entries of ONTOLOGY_SERVERS on an ontology
 * server (entries without `tlds`): they supply an accepted access code and are
 * not pull providers. Returns the list unchanged.
 */
export function warnCodeOnlyOntologyServers<
	T extends { readonly url: string; readonly tlds?: readonly string[] },
>(isOntologyServer: boolean, servers: readonly T[]): readonly T[] {
	if (!isOntologyServer) return servers;
	const codeOnly = servers.filter((entry) => entry.tlds === undefined || entry.tlds.length === 0);
	if (codeOnly.length === 0) return servers;
	console.error(
		`[config] ONTOLOGY_SERVERS: ${codeOnly.length} code-only entr${codeOnly.length === 1 ? 'y' : 'ies'} (no tlds) on this ontology server — accepted access code(s) only, nothing is pulled from: ${codeOnly.map((entry) => entry.url).join(', ')}`,
	);
	return servers;
}

/**
 * ONE boot line when the RETIRED `ONTOLOGY_SERVER_CODE` is still set on an ontology
 * server. The key authorises nothing: clients presenting that code get 'Invalid
 * code' until it moves into an ONTOLOGY_SERVERS entry. The value is never logged.
 */
export function warnRetiredOntologyServerCode(
	isOntologyServer: boolean,
	retiredCode: string | undefined,
): void {
	if (!isOntologyServer || retiredCode === undefined || retiredCode.trim() === '') return;
	console.error(
		'[config] ONTOLOGY_SERVER_CODE is retired and NOT honoured — clients presenting that code get "Invalid code". Move its value into an ONTOLOGY_SERVERS entry (code-only entry: {"name","url","code"}, https url) in ../private/.env, remove the ONTOLOGY_SERVER_CODE line and restart. See docs/administration/configuration/config.md#ontology-servers.',
	);
}

/**
 * ONE boot line when a RETIRED error-report transport key is still set (HTTP relay
 * and pre-auth intake, retired 2026-11-19): reports are stored locally and mailed to
 * DEDALO_ERROR_REPORT_EMAIL. Values are never logged.
 */
export function warnRetiredErrorReportKeys(
	masterUrl: string | undefined,
	receiver: string | undefined,
): void {
	const set = [
		masterUrl !== undefined && masterUrl.trim() !== '' ? 'DEDALO_ERROR_REPORT_MASTER_URL' : null,
		receiver !== undefined && receiver.trim() !== '' ? 'DEDALO_ERROR_REPORT_RECEIVER' : null,
	].filter((key): key is string => key !== null);
	if (set.length === 0) return;
	console.error(
		`[config] ${set.join(', ')} retired and NOT honoured — error reports are no longer relayed over HTTP. They are stored on this installation and emailed to DEDALO_ERROR_REPORT_EMAIL when set. Remove the line(s) from ../private/.env. See docs/administration/configuration/config.md.`,
	);
}

/** A server list with every entry breaking the transport rule DROPPED, loudly. */
export function secureServerList<T extends { readonly url: string }>(
	key: string,
	servers: readonly T[],
	allowHttp: boolean,
): readonly T[] {
	warnRetiredUpdateHost(key, servers);
	const kept = servers.filter((entry) => isSecureUpdateSource(entry.url, allowHttp));
	// The development seam is a test_seam key, but nothing stops it on a production
	// install: every boot that ADMITS a plain-http master says so, by key and url.
	for (const entry of kept.filter((candidate) => !isSecureUpdateSource(candidate.url, false))) {
		console.error(
			`[config] ${key}: plain-http update master ${entry.url} ADMITTED by DEDALO_UPDATE_HTTP_SOURCES_DEV — the shared access code and the update bytes cross the network in clear. A development seam: never set it on a production install.`,
		);
	}
	for (const entry of servers.filter((candidate) => !kept.includes(candidate))) {
		console.error(
			`[config] ${key}: the entry for ${entry.url} was DROPPED — an update master must be https:// (plain http is allowed only on localhost).`,
		);
	}
	return kept.length === servers.length ? servers : Object.freeze(kept);
}

/**
 * ONTOLOGY_SERVERS: the server list, each entry keeping an optional `tlds`
 * (the shared TLDs this install takes from that master — update design D-8:
 * every shared TLD comes from exactly ONE source). A `tlds` that is not an
 * array of strings drops the entry, loudly, like any other malformed field.
 */
export function readOntologyServerList(
	key: string,
): readonly { name: string; url: string; code: string; tlds?: readonly string[] }[] {
	const base = readServerList(key);
	const configured = raw(key);
	if (base.length === 0 || configured === undefined) return base;
	const parsed = JSON.parse(configured) as { url?: unknown; tlds?: unknown }[];
	const kept: { name: string; url: string; code: string; tlds?: readonly string[] }[] = [];
	for (const entry of base) {
		const tlds = parsed.find((candidate) => candidate?.url === entry.url)?.tlds;
		if (tlds === undefined) {
			kept.push(entry);
		} else if (Array.isArray(tlds) && tlds.every((tld) => typeof tld === 'string')) {
			kept.push({ ...entry, tlds: Object.freeze([...tlds]) });
		} else {
			console.error(
				`[config] ${key}: the entry for ${entry.url} was DROPPED (tlds must be an array of strings).`,
			);
		}
	}
	return Object.freeze(kept);
}

/**
 * Additional tool roots (JSON `[{"path":...,"url":...}]`). Entries missing a path/url, or
 * with a non-root-relative (cross-origin) url, are DROPPED — the browser import()s tool JS
 * from these urls, so they MUST be same-origin — each with a line saying which and why.
 */
export function readToolRoots(key: string): readonly { path: string; url: string }[] {
	const parsed = objectListOf(key, 'NO additional tool root is configured from it', '{path,url}');
	const roots: { path: string; url: string }[] = [];
	for (const [index, entry] of (parsed ?? []).entries()) {
		const root = toolRootOf(entry);
		if (typeof root !== 'string') roots.push(root);
		else console.error(`[config] ${key}: entry ${index + 1} was DROPPED (${root}).`);
	}
	return Object.freeze(roots);
}

/** One tool root, or why the entry is none. */
function toolRootOf(entry: unknown): { path: string; url: string } | string {
	const { path, url } = (entry ?? {}) as { path?: unknown; url?: unknown };
	if (typeof path !== 'string' || typeof url !== 'string') return 'it needs string path and url';
	if (!url.startsWith('/') || url.startsWith('//')) {
		return `its url '${url}' is not an address of this site: it must start with one /`;
	}
	return { path, url: url.replace(/\/$/, '') };
}

/** An address the browser may open: http(s) or root-relative — never `//host`, `javascript:`, `data:`. */
function isBrowserAddress(value: string): boolean {
	return /^https?:\/\//i.test(value) || (value.startsWith('/') && !value.startsWith('//'));
}

/**
 * Publication server API v2 base URL (BASE_PATH included, no trailing slash): the explicit
 * override for a v2 API that was not paired through the panel. The browser opens
 * `<url>/docs`, so only an ABSOLUTE http(s) address survives. A root-relative value is
 * refused, loudly: the browser resolves it against the WORK host, which never serves the v2
 * API (the measured 404 of 2026-11-28) — a paired host's button comes from the pairing
 * (area_maintenance/widgets/publication_api.ts). Anything else is ignored the same way.
 */
export function readPublicationApiV2Url(key: string): string | null {
	const value = raw(key)?.trim();
	if (value === undefined || value === '') return null;
	if (value.startsWith('/') && !value.startsWith('//')) {
		console.error(
			`[config] ${key} is root-relative ('${value}') — ignoring the value. It would open the v2 docs on THIS (work) host, which never serves the v2 API; set the absolute https:// address of the publication host, or leave it unset when the host is paired (the panel derives its button from the pairing).`,
		);
		return null;
	}
	const url = trimEndChars(value, '/');
	// The host must survive the strip: `https://` alone is no address.
	if (!/^https?:\/\/[^/]/i.test(url)) {
		console.error(`[config] ${key} is not an absolute http(s) address — ignoring the value.`);
		return null;
	}
	return url;
}

/**
 * Publication server API v1 users (JSON `[{"db_name":...,"code":...,"api_ui":...}]`).
 * An entry without string db_name/code is DROPPED, loudly. `api_ui` is optional and is
 * opened by the browser, so only an http(s) or root-relative address survives — any other
 * scheme (`javascript:`, `data:`) is dropped and the entry falls back to the default docu.
 */
export function readPublicationApiUsers(
	key: string,
): readonly { db_name: string; code: string; api_ui: string | null }[] {
	const parsed = objectListOf(key, 'ignoring the value', '{db_name,code,api_ui?}');
	if (parsed === null) return Object.freeze([]);
	const users: { db_name: string; code: string; api_ui: string | null }[] = [];
	for (const entry of parsed) {
		const dbName = (entry as { db_name?: unknown })?.db_name;
		const code = (entry as { code?: unknown })?.code;
		if (typeof dbName !== 'string' || dbName === '' || typeof code !== 'string') continue;
		const apiUi = (entry as { api_ui?: unknown })?.api_ui;
		const safeUi = typeof apiUi === 'string' && isBrowserAddress(apiUi) ? apiUi : null;
		if (apiUi !== undefined && apiUi !== null && apiUi !== '' && safeUi === null) {
			console.error(
				`[config] ${key}: api_ui of '${dbName}' is not an http(s) or root-relative address — using the default docu path.`,
			);
		}
		users.push(Object.freeze({ db_name: dbName, code, api_ui: safeUi }));
	}
	if (users.length !== parsed.length) {
		console.error(
			`[config] ${key}: ${parsed.length - users.length} of ${parsed.length} entries were DROPPED (each needs string db_name and code).`,
		);
	}
	return Object.freeze(users);
}

// ---------------------------------------------------------------------------
// Required (install-sentinel aware)
// ---------------------------------------------------------------------------

export function requireString(key: string): string {
	return String(requiredValue(key));
}

/**
 * A required JSON array. Owner rule (2026-07-09): LANGUAGE definitions are install
 * configuration — a missing or malformed value must REFUSE THE BOOT, never fall back to a
 * hardcoded list. An unconfigured box reads the sentinel so `config` stays importable there
 * (the server itself refuses to start on it — src/config/install_state.ts).
 */
export function requireList(key: string): readonly string[] {
	const entry = catalogEntry(key);
	if (UNCONFIGURED && entry.installSentinel !== undefined) {
		return Object.freeze([...(entry.installSentinel as readonly string[])]);
	}
	const value = requireEnv(key);
	try {
		const parsed: unknown = JSON.parse(value);
		if (Array.isArray(parsed) && parsed.length > 0) return Object.freeze(parsed.map(String));
	} catch {
		/* fall through to the loud refusal */
	}
	throw new Error(
		`Config key '${key}' must be a non-empty JSON array (e.g. ["lg-spa","lg-eng"]). See install/sample.env.`,
	);
}

/** Required JSON-map twin of requireList (same owner rule). */
export function requireMap(key: string): Readonly<Record<string, string>> {
	const entry = catalogEntry(key);
	if (UNCONFIGURED && entry.installSentinel !== undefined) {
		return Object.freeze({ ...(entry.installSentinel as Record<string, string>) });
	}
	const value = requireEnv(key);
	try {
		const parsed: unknown = JSON.parse(value);
		if (
			parsed !== null &&
			typeof parsed === 'object' &&
			!Array.isArray(parsed) &&
			Object.keys(parsed).length > 0
		) {
			const entries: Record<string, string> = {};
			for (const [mapKey, mapValue] of Object.entries(parsed)) entries[mapKey] = String(mapValue);
			return Object.freeze(entries);
		}
	} catch {
		/* fall through to the loud refusal */
	}
	throw new Error(
		`Config key '${key}' must be a non-empty JSON object map (e.g. {"lg-spa":"Castellano"}). See install/sample.env.`,
	);
}

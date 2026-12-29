/**
 * THE LEGACY-AWARE DEFAULT DIRECTORY — pure read-only question.
 *
 * A config-layer leaf: it imports only `env.ts` and node read helpers, never
 * the catalog and never `src/core/`. It never writes: recording the derived
 * decision durably in `ts_state.json` lives at boot in
 * `src/core/install/legacy_dir_sticky.ts` (`recordLegacyAwareDefaultDir`),
 * which delegates the write to `src/core/resolve/server_state.ts` (the single
 * writer of `ts_state.json`).
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { privateDir, projectRoot, readEnv } from './env.ts';

/**
 * Legacy-dir probe (2026-08-23 review, FINDING 1). Three honest answers:
 *  - 'content':    the dir exists and holds ANY entry — dot-entries INCLUDED.
 *    `.publication` (the media ACCESS-CONTROL marker tree,
 *    core/media/protection.ts) lives at `<mediaRoot>/.publication`, and so does
 *    anything else an operator put there; the old non-dotfile filter read a
 *    marker-only legacy dir as "empty" and silently repointed the root,
 *    orphaning the access-control state.
 *  - 'empty':      the dir does not exist, or exists and is empty.
 *  - 'unreadable': the dir exists but readdir failed (EACCES, an NFS blip) —
 *    NEVER "empty": a transient error must not repoint a live media root.
 */
export type LegacyDirProbe = 'content' | 'empty' | 'unreadable';

function probeLegacyDir(path: string): LegacyDirProbe {
	if (!existsSync(path)) return 'empty';
	try {
		return readdirSync(path).length > 0 ? 'content' : 'empty';
	} catch {
		return 'unreadable';
	}
}

/**
 * Where the boot-resolved facts live: a mirror of core/resolve/server_state.ts
 * `statePath()` WITHOUT its mkdir side effect — the runtime-path census calls
 * through here as a PURE question, and server_state's `statePath()` creates the
 * private dir (a write the pure question must not make). Extra keys in
 * ts_state.json survive server_state's read-spread/write cycle, so both share
 * the same file. One difference from `statePathOf()`, kept as it was: an EMPTY
 * override counts as unset here.
 */
export function legacyDirStateFilePath(): string {
	const override = readEnv('DEDALO_TS_STATE_PATH');
	if (override !== undefined && override !== '') return override;
	return join(privateDir, 'ts_state.json');
}

/**
 * Which home a key resolved to: 'legacy' = in the code tree, 'modern' = inside the private
 * dir, 'sibling' = beside the private dir (MEDIA_PATH only, see resolveMediaRootDefault). The
 * words are stored in ts_state.json: never rename one.
 */
export type LegacyDirDecision = 'legacy' | 'modern' | 'sibling';

/** The recorded (sticky) legacy-vs-modern decisions, keyed by config key. */
function readStickyDecisions(): Record<string, LegacyDirDecision> {
	try {
		const state = JSON.parse(readFileSync(legacyDirStateFilePath(), 'utf8')) as {
			legacy_dir_fallback?: Record<string, LegacyDirDecision>;
		};
		const map = state.legacy_dir_fallback;
		return map !== null && typeof map === 'object' ? map : {};
	} catch {
		return {};
	}
}

/**
 * LEGACY-AWARE DEFAULT for a runtime data directory that historically lived
 * INSIDE the code tree (2026-08-23, the runtime-path census: a code update
 * renames the whole tree away, so in-tree defaults silently move an install's
 * data into the backup dir — src/core/install/runtime_paths.ts).
 *
 * The default is now `<private dir>/<privateRel>`, but a location change must
 * NEVER move anyone's files: when the key is unset and the legacy in-tree
 * directory still holds content, the legacy path keeps being used and a
 * one-line warning names the key that ends the fallback. Only an install with
 * no legacy data gets the new default. A key whose legacy dir SHIPS release
 * content passes its own `probe`, which answers 'empty' for what the release
 * ships (ONTOLOGY_DATA_IO_DIR: the vendored `install/import/ontology/7.0/`
 * seeds would otherwise make "legacy is non-empty" permanently true —
 * catalog/maintenance.ts probeOntologyLegacyDir). `preferPrivateWhenExists`
 * lets an operator end the fallback by creating the private-dir home.
 *
 * It lives in this config-layer LEAF (plan Q3.10, 2026-12-20; Q2.8, 2026-12-22):
 * its callers are the catalog's default thunks (catalog/tools.ts,
 * catalog/maintenance.ts) and the boot
 * recorder (core/install/legacy_dir_sticky.ts). It imports only `env.ts` and
 * node read helpers, so every caller reaches it without a cycle and
 * `src/config/` holds zero fs writes and zero edges to `src/core/`.
 *
 * THE DECISION IS STICKY (2026-08-23 review, FINDING 1). The first derivation
 * is RECORDED in `ts_state.json` (`legacy_dir_fallback`) at server boot
 * (`core/install/legacy_dir_sticky.ts`), and every later call returns the
 * recorded answer. It changes only when an operator sets the key explicitly,
 * which bypasses this function entirely. Note `DEDALO_TEST_MEDIA_ROOT` outranks
 * all of this: both config.ts and the census resolve it BEFORE reaching this
 * default.
 */
export function legacyAwareDefaultDir(
	key: string,
	legacyRel: readonly string[],
	privateRel: readonly string[],
	options: LegacyDirOptions = {},
): string {
	return resolveLegacyAwareDefaultDir(key, legacyRel, privateRel, options).dir;
}

/** How one legacy-aware default is asked (see legacyAwareDefaultDir). */
export interface LegacyDirOptions {
	preferPrivateWhenExists?: boolean;
	warn?: boolean;
	probe?: (path: string) => LegacyDirProbe;
}

/**
 * The answer, and the decision when it was DERIVED now (null when it came from
 * the sticky record or the private home's existence) — PURE: the boot recorder
 * (`src/core/install/legacy_dir_sticky.ts`) persists `derived`, while
 * `legacyAwareDefaultDir` drops it.
 */
export function resolveLegacyAwareDefaultDir(
	key: string,
	legacyRel: readonly string[],
	privateRel: readonly string[],
	options: LegacyDirOptions = {},
): { dir: string; derived: LegacyDirDecision | null } {
	const legacy = join(projectRoot, ...legacyRel);
	const modern = join(privateDir, ...privateRel);
	if (options.preferPrivateWhenExists === true && existsSync(modern)) {
		return { dir: modern, derived: null };
	}
	const probe = options.probe ?? probeLegacyDir;
	const { decision, derived } = recordedOrDerived(key, legacy, probe);
	if (decision === 'modern') return { dir: modern, derived };
	if (options.warn === true) warnAtStart(legacyDirWarning(key, legacy, modern, probe(legacy)));
	return { dir: legacy, derived };
}

/** The ONE console door of this leaf: config loads before the engine's logger, and may not import it. */
function warnAtStart(line: string): void {
	console.warn(line);
}

/** The start-up line of a legacy default in use. The decision is recorded, so the directory
 * may have been emptied since: the line says what is there NOW (RDA-1208). */
function legacyDirWarning(
	key: string,
	legacy: string,
	modern: string,
	found: LegacyDirProbe,
): string {
	if (found === 'empty') {
		return `[config] ${key} is unset and the LEGACY in-tree default '${legacy}' is still in use, but it is missing or empty. Moving the directory does not change where the engine looks: set ${key} to the place its files are now (e.g. '${modern}') and restart.`;
	}
	return `[config] ${key} is unset and the LEGACY in-tree default '${legacy}' holds data — keeping it so nothing moves, but a code update renames the whole tree away. Set ${key} (e.g. to '${modern}') and move the directory to end this warning.`;
}

/** The homes a derived media root can have. */
export interface MediaRootHomes {
	/** `<projectRoot>/media` — the PHP-era place; a code update renames it away. */
	readonly legacy: string;
	/** `<privateDir>/media` — the default from 2026-08-23 to 2026-12-29. */
	readonly modern: string;
	/** `media` beside the private dir — THE default (owner ruling 2026-12-29); null = none. */
	readonly sibling: string | null;
}

/**
 * The homes of an installation. A RELOCATED private dir (DEDALO_PRIVATE_DIR) has no
 * sibling home: two instances may keep `private_a` and `private_b` under one parent, and
 * one shared `media` there would let the same record id overwrite the other's file. It
 * keeps the home inside its own private dir (a container's `/private` volume too).
 */
function mediaRootHomes(codeRoot: string, privateRoot: string): MediaRootHomes {
	const installFolder = dirname(codeRoot);
	return Object.freeze({
		legacy: join(codeRoot, 'media'),
		modern: join(privateRoot, 'media'),
		sibling:
			samePlace(privateRoot, join(installFolder, 'private')) === true
				? join(installFolder, 'media')
				: null,
	});
}

/**
 * THE MEDIA_PATH DEFAULT: `media` BESIDE the private dir, never inside it (owner ruling
 * 2026-12-29) — outside the code tree too, so a code update cannot carry it away.
 *
 * The change must not move anyone's library, so an earlier home in use is kept:
 *  - a recorded 'legacy' or 'sibling' stands;
 *  - otherwise `<private>/media` stands while ANYTHING is there, an empty directory or a
 *    dangling link included (what an unmounted volume leaves);
 *  - with nothing recorded, content in the code tree comes first, as it always did.
 *
 * PURE: `derived` is what the boot recorder stores. A recorded 'modern' whose directory is
 * gone is re-recorded only once the new home holds content: until then the old one may
 * still come back, and stands again when it does.
 */
export function resolveMediaRootDefault(options: { warn?: boolean; homes?: MediaRootHomes } = {}): {
	dir: string;
	derived: LegacyDirDecision | null;
} {
	const homes = options.homes ?? mediaRootHomes(projectRoot, privateDir);
	const recorded = readStickyDecisions().MEDIA_PATH;
	const { decision, dir } = mediaDecision(recorded, homes);
	if (options.warn === true) warnMediaRoot(recorded, decision, homes);
	const undecided = recorded === 'modern' && probeLegacyDir(dir) === 'empty';
	return { dir, derived: decision === recorded || undecided ? null : decision };
}

/** The directory alone (config.ts, the catalog default, the runtime-path census). */
export function mediaRootDefaultDir(options: { warn?: boolean } = {}): string {
	return resolveMediaRootDefault(options).dir;
}

function mediaDecision(
	recorded: LegacyDirDecision | undefined,
	homes: MediaRootHomes,
): { decision: LegacyDirDecision; dir: string } {
	if (codeTreeHomeStands(recorded, homes)) return { decision: 'legacy', dir: homes.legacy };
	const { sibling } = homes;
	if (sibling === null) return { decision: 'modern', dir: homes.modern };
	return recorded !== 'sibling' && isPresent(homes.modern) !== false
		? { decision: 'modern', dir: homes.modern }
		: { decision: 'sibling', dir: sibling };
}

/** The code tree's home: as recorded; with nothing recorded, when it holds content. */
function codeTreeHomeStands(
	recorded: LegacyDirDecision | undefined,
	{ legacy }: MediaRootHomes,
): boolean {
	if (recorded === 'modern' || recorded === 'sibling') return false;
	return (
		recorded === 'legacy' || deriveLegacyDecision('MEDIA_PATH', legacy, probeLegacyDir) === 'legacy'
	);
}

/** The start-up line of a derived media root, when an administrator has something to check. */
function warnMediaRoot(
	recorded: LegacyDirDecision | undefined,
	used: LegacyDirDecision,
	homes: MediaRootHomes,
): void {
	const { legacy, modern, sibling } = homes;
	if (used === 'legacy') {
		warnAtStart(legacyDirWarning('MEDIA_PATH', legacy, sibling ?? modern, probeLegacyDir(legacy)));
		return;
	}
	const why = mediaRootChange(recorded, used, homes) ?? secondMediaHome(used, homes);
	if (why === null) return;
	warnAtStart(
		`[config] MEDIA_PATH is unset and '${used === 'modern' ? modern : sibling}' is used as the media directory. ${why} Set MEDIA_PATH to the directory that holds the media library and restart.`,
	);
}

/** The recorded home is not the one used now: say where the library was. */
function mediaRootChange(
	recorded: LegacyDirDecision | undefined,
	used: LegacyDirDecision,
	{ modern }: MediaRootHomes,
): string | null {
	if (recorded === undefined || recorded === used) return null;
	return recorded === 'modern'
		? `Until now it was '${modern}', and nothing is there any more.`
		: 'Until now it was the one beside the private directory, which has been moved since (DEDALO_PRIVATE_DIR).';
}

/** The home NOT used holds content too: the library may be there, and nothing else would say so. */
function secondMediaHome(used: LegacyDirDecision, homes: MediaRootHomes): string | null {
	const other = used === 'modern' ? homes.sibling : homes.modern;
	if (other === null || probeLegacyDir(other) === 'empty') return null;
	return `'${other}' also holds content and is NOT used.`;
}

/** Whether two paths are one directory, symbolic links followed; null when one cannot be resolved. */
function samePlace(a: string, b: string): boolean | null {
	if (a === b) return true;
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		// swallow:probe a directory that cannot be resolved is not known to be the other one
		return null;
	}
}

/** Whether anything stands at `path` — a dangling link counts; null when it cannot be asked. */
function isPresent(path: string): boolean | null {
	try {
		return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
	} catch {
		// swallow:probe a place that cannot be asked is unknown, never absent
		return null;
	}
}

/**
 * Whether the media root is the DERIVED default: neither the test seam nor MEDIA_PATH is
 * set (config.ts decides the root by the same two keys). The boot recorder's question —
 * asked here, so the raw key is read inside `src/config/` only: a reader outside it sees
 * the resolved `config.media.rootPath` and nothing else.
 */
export function mediaRootIsDerived(): boolean {
	return !isSet('DEDALO_TEST_MEDIA_ROOT') && !isSet('MEDIA_PATH');
}

function isSet(key: string): boolean {
	const value = readEnv(key);
	return value !== undefined && value !== '';
}

/** The recorded (sticky) decision; else one derived now, returned as `derived` too. */
function recordedOrDerived(
	key: string,
	legacy: string,
	probe: (path: string) => LegacyDirProbe,
): { decision: LegacyDirDecision; derived: LegacyDirDecision | null } {
	const sticky = readStickyDecisions()[key];
	if (sticky === 'legacy' || sticky === 'modern') return { decision: sticky, derived: null };
	const decision = deriveLegacyDecision(key, legacy, probe);
	return { decision, derived: decision };
}

/** First-time derivation from the legacy dir's contents. */
function deriveLegacyDecision(
	key: string,
	legacy: string,
	probeDir: (path: string) => LegacyDirProbe,
): LegacyDirDecision {
	const probe = probeDir(legacy);
	if (probe === 'unreadable') {
		// Assume-legacy on error: keeping a dir that turns out empty costs
		// nothing; repointing a root that turns out full loses the library.
		warnAtStart(
			`[config] ${key} is unset and the legacy in-tree directory '${legacy}' exists but CANNOT BE READ — assuming it holds data and keeping it (nothing moves on a guess). Fix its permissions, or set ${key} explicitly.`,
		);
		return 'legacy';
	}
	return probe === 'content' ? 'legacy' : 'modern';
}

/** Reached by the gates only. */
export const __test = { mediaRootHomes };

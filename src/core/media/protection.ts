/**
 * MEDIA PROTECTION — Rule A (back-office auth) + the generated web-server rules.
 * Native TS port of the PHP oracle `core/media_protection/class.media_protection.php`
 * (frozen tree), which the cutover left behind: PHP minted the auth cookie, wrote the
 * `auth/` markers and generated `media/.htaccess`, and PHP is gone. Closes audit
 * MEDIA-01 / SECURITY_DECISIONS DECISION 1 option (B). Definition of the whole
 * subsystem: engineering/MEDIA_PROTECTION.md.
 *
 * ONE media tree serves two audiences at the same URLs, with no file duplication:
 *
 *  - Rule A (work system): a logged-in user carries the FIXED-NAME cookie
 *    `dedalo_media_auth`, whose per-session value must exist as a zero-byte marker
 *    in <media>/.publication/auth/{value}. Grants unrestricted media access.
 *  - Rule B (publication): an anonymous user may read only files of PUBLISHED records,
 *    and only inside the configured public quality folders. The web server stats
 *    <media>/.publication/pub/{section_tipo}_{section_id}, with the record identity
 *    parsed out of the media FILE NAME. Those markers are written by the diffusion
 *    engine (diffusion/targets/mediastore/media_index.ts) — never here.
 *
 * THE WEB SERVER ENFORCES, NOT THIS PROCESS. Authorization is one stat() per request,
 * performed by Apache/nginx itself, so multi-GB files keep native sendfile/Range and
 * the H.264 / nginx-mp4 `?start=` clipping handlers. No Bun process ever sits in the
 * media-serving path — the gate can never break streaming. This module only MAINTAINS
 * the artifacts the web server reads: the auth markers and the two rule files.
 *
 * FAIL CLOSED, AND AS 404 — never 403: the existence of unpublished media is not
 * disclosed. Every failure path (missing marker, malformed cookie, non-grammar
 * filename) denies. Rule A markers are engine-owned and independent of publication
 * state, so a diffusion failure can never lock editors out.
 *
 * MARKER-STORE OWNERSHIP IS EXCLUSIVE. Under <media>/.publication/:
 *   auth/{cookie_value}   ← THIS module, and only this module
 *   pub/{key}, dbs/…      ← media_index.ts, and only media_index.ts
 */

import { createHash, randomBytes } from 'node:crypto';
import {
	closeSync,
	existsSync,
	constants as fsConstants,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { config } from '../../config/config.ts';
import { privateDir, readEnv } from '../../config/env.ts';
import { trimChars, trimEndChars } from '../../config/linear_text.ts';
import { readMediaAccessMode, readString } from '../../config/readers.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { writeAllSync } from '../files/durable.ts';
import { type BoundedDirLister, openBoundedDirLister } from '../publication_host/bounded_dir.ts';
import { getServerState } from '../resolve/server_state.ts';
import { writeAtomicallySync } from './atomic.ts';
import {
	INSTANCE_ID_REGEX,
	type MarkerOwner,
	markerOwnerText,
	readBounded,
	readMarkerOwner,
} from './marker_owner.ts';
import {
	imageEnvelopePcre,
	MEDIA_ACTIVE_DOCUMENT_EXTENSIONS,
	MEDIA_NOSNIFF,
	SVG_ENVELOPE_CSP,
	SVG_QUARANTINE_CSP,
	SVG_QUARANTINE_DISPOSITION,
	SVG_QUARANTINE_EXTENSIONS,
	svgQuarantinePcre,
} from './svg_safety.ts';
import { assertTestMediaRoot } from './test_media_root.ts';
import { mediaTypeFolderNames, qualityPositionNames } from './type_folders.ts';

/**
 * The auth cookie NAME is fixed; only its VALUE changes (one per session, since
 * 2026-08-24 — `session_media.ts`). This is what lets the generated rules stay static
 * and lets nginx validate without a config reload — the marker file is named by the
 * value, so the rules never mention a value at all.
 * NEVER reintroduce rotating cookie NAMES (the pre-v7 design; it forced a reload).
 */
export const MEDIA_AUTH_COOKIE = 'dedalo_media_auth';

/**
 * Bump whenever a rule TEMPLATE below changes. It is folded into the config hash, so
 * bumping it is the ONLY thing that makes an existing install regenerate rule files
 * whose inputs are otherwise unchanged. Forget it and installs keep the old rules
 * forever.
 */
/** SEC-088: script extensions never served or executed under the media root. ONE list
 * for the Apache FilesMatch (htaccessHardeningBlock) and nginx (nginxHardeningLocations). */
export const MEDIA_SCRIPT_DENY_PATTERN = 'phps?|phtml|phar|pht|cgi|pl|py|rb|sh|lua|asp|aspx|jsp';

// 4 (F2): the working-file deny reached nginx (both profiles — it was Apache-only, so a
// published record's .tmp/.csv was served by nginx) and became a case-insensitive 404
// rewrite on Apache (was a case-SENSITIVE 403 FilesMatch: `.TMP` on APFS/SMB was served).
// (F3, same unreleased series, no second bump): the Apache script deny is a 404 rewrite
// too (was an unconditional 403 FilesMatch); the FilesMatch is now the no-mod_rewrite fallback.
// 5 (RC remediation C5, 2026-12-11): every media URL outside a media TYPE folder is a 404
// in every mode (RCX-251: the upload staging tree was readable by any session); every
// `deleted/` dir is a 404 to everyone (RCX-254: Rule B's descent served soft-deleted
// files of published records); Rule B crosses an initial_media_path segment (RCY-219) but
// never a master tier, a hidden or a deleted/ segment; the nginx work profile is ONE
// outer `^~` location (RCX-096: a plain prefix lost to any server-level regex location);
// MEDIA_HTACCESS_ADDONS is a closed grammar (RCX-245).
// 6 (RC remediation C5, 2026-12-11, RCX-095): without mod_headers the image envelope is
// denied too (it was granted with no CSP — its bytes are a curator drawing).
// 7 (C5 review, 2026-12-11): Rule B's gap BEFORE the public quality no longer crosses a
// quality-position name (another tier, the thumb, posterframe) — a bucket named like the
// public tier under a private one was served anonymously.
// 8 (Z5 RCZ-149, ffbfd40405 + 9068ab9ca3): Rule B's quality-position names are every one
// the engine writes — the SVG envelope folder, the av transcription tier and the
// config-named subtitles / web folders (type_folders.ts) — so a bucket named like one of
// them under a private tier is no longer served through Rule B's gap.
// 9 (SEC7-006/032): case-insensitive nginx MEDIA-03 map regexes (`~*`) so uppercase
// .SVG/.XML/.XSL/.XSLT extensions cannot bypass quarantine headers on case-insensitive mounts.
// 10 (RDA-242/395): the hash is taken from the rendered text, so every value in it counts;
// a neutral rule after MEDIA_HTACCESS_ADDONS keeps the default deny unconditional.
// 11 (RDA-876): the nginx header names the refresh of root's copy (comment only).
// 12 (2026-12-29): the nginx rules carry `alias "<MEDIA_PATH>/"`, so the media may be in any
// folder and the site needs no `root` around it.
export const TEMPLATE_VERSION = 12;

/** The effective access mode. 'off' is a GENERATOR-only value — never returned here. */
export type MediaAccessMode = 'private' | 'publication' | false;
/** What the rule generators accept ('off' = write the hardening block, no gate). */
export type RuleMode = 'off' | 'private' | 'publication';

/** A cookie value is a sha512 hex digest. It becomes a literal FILENAME in auth/, so
 * this pattern is the path-traversal guard — nothing else may ever reach the disk. */
const COOKIE_VALUE_REGEX = /^[a-f0-9]{128}$/;

/**
 * Permissions for the auth marker directory. The FILENAMES in it are live media
 * credentials, so other local users must not be able to list it — 0750, never 0755.
 * Named once because two writers create the directory (a login lays one marker, a
 * reconcile lays the live set), and two mode literals are two chances to drift.
 */
const AUTH_MARKER_DIR_MODE = 0o750;

/** Quality folder names an admin may configure. Deliberately strict (these land in a
 * regex alternation inside a web-server config). */
const QUALITY_REGEX = /^[A-Za-z0-9_./-]+$/;

/**
 * The filename→record grammar. LOAD-BEARING, and stated in THREE places that must stay
 * in lockstep: this constant (which both generated rule files interpolate) and
 * `KEY_REGEX` in diffusion/targets/mediastore/media_index.ts. The lockstep is enforced
 * mechanically by test/unit/media_protection_tripwire.test.ts.
 *
 *   ...{component_tipo}_{section_tipo}_{section_id}[_lg-xxx].{ext}
 *
 * The GREEDY prefix (`[^/]*_`) pins the capture groups to the LAST TWO underscore
 * tokens, so a component tipo — which also contains underscores — can never be
 * mistaken for the section tipo. Files that do NOT parse (e.g. images renamed through
 * `properties.image_id` or an external_source) stay login-only BY DESIGN: they simply
 * never match rule B. Do not "fix" them by loosening this — that hands anonymous
 * users every unparseable file in a public quality folder.
 */
export const MEDIA_FILENAME_GRAMMAR =
	'[^/]*_([a-z0-9]+)_([0-9]+)(?:_lg-[a-zA-Z0-9-]{2,12})?\\.[A-Za-z0-9]+$';

/**
 * WORKING-FILE suffixes under the media root — soft-deleted, temp, import and CSV
 * files the hardening denies to EVERYONE, logged in or not, as a case-insensitive 404
 * (htaccessHardeningBlock AND nginxHardeningLocations, so both profiles of both
 * servers). ONE definition: the generated rules interpolate it, and any engine door
 * that hands out a media file without the web server in the byte path (tool_export's
 * media ZIP) refuses the same names.
 */
export const MEDIA_WORKING_FILE_EXTENSIONS = ['deleted', 'temp', 'tmp', 'import', 'csv'] as const;

/**
 * Test seam. Redirects BOTH filesystem homes (the media root and the auth store) at a
 * scratch dir. Guarded to temp paths exactly like `overrideMediaIndexBaseForTests` —
 * a test must never be able to point these writers at a real media tree or at the real
 * <private>/ dir. null restores the configured resolution.
 */
let pathOverridesForTests: { mediaRoot: string; authStorePath: string } | null = null;
export function overrideMediaProtectionPathsForTests(
	overrides: { mediaRoot: string; authStorePath: string } | null,
): void {
	if (overrides !== null) {
		for (const path of [overrides.mediaRoot, overrides.authStorePath]) {
			if (!/\/(tmp|T)\//.test(path) && !path.startsWith('/tmp')) {
				throw new Error('overrideMediaProtectionPathsForTests only accepts temp-dir paths');
			}
		}
	}
	pathOverridesForTests = overrides;
}

/**
 * The media root, or null when unset (feature off — every function no-ops).
 *
 * A ROOT RESOLVER, so the test-media guard sits here too: this module WRITES
 * inside the media tree (the `.publication` marker store, the auth marker dir,
 * the generated web-server rule files), and it reaches the root without going
 * through `path.ts`. Inert outside the test seam (core/media/test_media_root.ts);
 * armed, it refuses an unmarked root — the tmp-only test override included, so a
 * scratch tree is a DECLARED scratch tree.
 */
export function mediaRoot(): string | null {
	const root =
		pathOverridesForTests !== null ? pathOverridesForTests.mediaRoot : config.media.rootPath;
	if (root === null) return null;
	return assertTestMediaRoot(root, 'media_protection.mediaRoot');
}

/** The marker store base. Shared with media_index.ts, which owns pub/ and dbs/. */
export function markerStoreBase(): string | null {
	const root = mediaRoot();
	return root === null ? null : join(root, '.publication');
}

/** The auth marker dir — the ONE directory this module writes inside the media tree. */
export function authMarkerDir(): string | null {
	const base = markerStoreBase();
	return base === null ? null : join(base, 'auth');
}

/**
 * Is the media tree actually THERE? Returns the reason it is not, or null when it is.
 *
 * A MEDIA ROOT THAT CANNOT BE REACHED IS NOT AN UNPROTECTED MEDIA ROOT. The fail-loud
 * posture of this module rests on one premise: if the gate artifacts cannot be written,
 * the web server serves the tree WITHOUT them. That premise holds only while there is a
 * tree to serve. When the root itself is missing — an external volume that is not
 * mounted (`/Volumes/…`), a network share that dropped, a path typed wrong — the web
 * server resolves every media URL to nothing and answers 404. There is no exposure to
 * fail loud about, and refusing to mint a media credential must never become refusing
 * to LOG IN: media availability is not an authorization input for the archive's records.
 *
 * The distinction drawn here is EXISTENCE, never writability. A root that exists but
 * whose `.publication` store cannot be created (read-only mount, wrong owner) IS being
 * served unprotected, so that failure still throws exactly as before.
 *
 * WHICH IS WHY THE ERRNO LIST IS CLOSED AND SHORT. "Any stat failure" would be exactly
 * the conflation this function exists to prevent: `MEDIA_PATH=/srv/media` under a `/srv`
 * this process may not traverse answers EACCES — while the web server's own user
 * traverses it perfectly well and serves every file in the tree. Degrading there hides a
 * world-readable media tree behind a console line. Only ENOENT (nothing at that path),
 * ENOTDIR (a path component is a file) and ESTALE (an NFS handle whose export went away)
 * mean ABSENT; every other errno falls through to the writer, which throws as it always
 * did.
 *
 * (!) NOT A CURE FOR EVERY UNMOUNTED VOLUME. macOS removes `/Volumes/<name>` when the
 * disk goes, so the probe sees ENOENT — the reported case. A Linux mount point is a
 * directory that SURVIVES the unmount, usually root-owned: the probe correctly says
 * "reachable" (the web server serves that empty directory), and a login on such a box
 * still throws on the unwritable root. That is the right answer for the wrong-feeling
 * case: the tree IS being served, it is merely empty.
 */
export function mediaTreeUnreachableReason(): string | null {
	// The RAW root, deliberately not `mediaRoot()`: this is a read-only existence probe,
	// not a write door, and it has to be answerable while the test-media guard is armed
	// (a root that is gone cannot carry the `.dedalo_test_media` marker, so asking the
	// guard first would turn "the disk is unplugged" into a refusal — the very confusion
	// this function exists to separate). Every caller still goes through `mediaRoot()`
	// for the paths it actually writes.
	const root =
		pathOverridesForTests !== null ? pathOverridesForTests.mediaRoot : config.media.rootPath;
	if (root === null) return null; // unset is a different condition, handled by callers
	try {
		if (!statSync(root).isDirectory()) return `${root} exists but is not a directory`;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== undefined && ABSENT_ROOT_ERRNOS.has(code)) {
			return `${root} cannot be reached (${code})`;
		}
		// EACCES, EPERM, ELOOP, EIO… — the path may well be there and served. Say
		// nothing: the caller's write will throw, which is the correct, loud outcome.
		return null;
	}
	return null;
}

/**
 * THIS work system's marker store, as facts for the publication hosts panel (review
 * febefad040 F3): is `<media>/.publication` there, and how many records are published (the
 * regular files of `pub/`, which media_index.ts owns — READ here, never written). A shared
 * publication host reads this very store through its mount, so these are what it must be
 * seeing: a host that counts no marker while this counts some has no export mounted (or the
 * wrong media root), which the host alone cannot tell from "nothing was published yet"
 * (publication_host/host_status.ts emptyStoreCheck).
 *
 * `markers`: 0 when `pub/` is not there (its one writer makes it with the first marker); null
 * when it is there and cannot be listed — "nothing published" is then not ours to say. An unset
 * media root has no store and no markers. The RAW root, as mediaTreeUnreachableReason reads it:
 * a read-only probe, answerable while the test-media guard is armed. The count stops at
 * MARKER_COUNT_CAP (`markers_capped`: "the cap or more") — RCY-257.
 */
export async function markerStoreFacts(): Promise<{
	present: boolean;
	markers: number | null;
	markers_capped: boolean;
}> {
	const root =
		pathOverridesForTests !== null ? pathOverridesForTests.mediaRoot : config.media.rootPath;
	if (root === null) return { present: false, markers: 0, markers_capped: false };
	const base = join(root, '.publication');
	const present = await stat(base).then(
		(found) => found.isDirectory(),
		() => false,
	);
	const counted = countRegularFilesBounded(join(base, 'pub'), MARKER_COUNT_CAP);
	if (typeof counted === 'string') {
		return { present, markers: counted === 'absent' ? 0 : null, markers_capped: false };
	}
	return { present, markers: counted.count, markers_capped: counted.capped };
}

/**
 * How far a marker count reads before it stops (RCY-257). `pub/` holds ONE file per
 * published record — hundreds of thousands on a real archive — and its readers (the
 * publication-hosts panel, polled every 5 s during a push; the media_control widget)
 * only ever ask "none, or how many-ish". A full readdir materialised the whole directory
 * per read; this stops at the cap and says so (`markers_capped`: "the cap or more").
 */
export const MARKER_COUNT_CAP = 1000;

/**
 * The regular files of `dir`, counted ONE ENTRY AT A TIME through libc
 * (publication_host/bounded_dir.ts — RCZ-165): `{count, capped}`, or 'absent' (nothing
 * there: ABSENT_ROOT_ERRNOS) / 'unreadable' (there, and not listable — not ours to call
 * empty). Bun's `opendirSync` was the RCY-257 iterator, but its first `readSync` lists the
 * WHOLE directory, so a 500 000-marker `pub/` cost a full listing per poll on the event
 * loop; entries read here are at most cap + 1. `lister` is injectable for the gate.
 */
export function countRegularFilesBounded(
	dir: string,
	cap: number,
	lister: BoundedDirLister = openBoundedDirLister(),
): { count: number; capped: boolean } | 'absent' | 'unreadable' {
	try {
		const cursor = lister.open(dir);
		if (cursor === null) return absentOrUnreadable(dir);
		try {
			let count = 0;
			for (let entry = cursor.next(); entry !== null; entry = cursor.next()) {
				if (entry.kind !== 'file') continue;
				if (count === cap) return { count, capped: true };
				count++;
			}
			return { count, capped: false };
		} finally {
			cursor.close();
		}
	} finally {
		lister.close();
	}
}

/** Why `dir` could not be opened: nothing there (ABSENT_ROOT_ERRNOS), or there and not listable. */
function absentOrUnreadable(dir: string): 'absent' | 'unreadable' {
	try {
		statSync(dir);
		return 'unreadable';
	} catch (error) {
		return ABSENT_ROOT_ERRNOS.has((error as NodeJS.ErrnoException).code ?? '')
			? 'absent'
			: 'unreadable';
	}
}

/**
 * The errnos that mean THERE IS NOTHING AT THAT PATH — see the closed-list paragraph in
 * `mediaTreeUnreachableReason`. Anything not listed is a root that may exist and be
 * served, and must reach the throwing path.
 */
const ABSENT_ROOT_ERRNOS: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR', 'ESTALE']);

/**
 * The RETIRED day-global auth store, kept addressable for exactly one reason: a
 * migrating install has one on disk and it must be got rid of.
 *
 * It held today's and yesterday's install-wide cookie values so a second login the same
 * day recycled them instead of invalidating everyone's cookie — which is also why a
 * stolen cookie could not be revoked by anything a user or an admin could do. Since
 * 2026-08-24 the credential is per SESSION and lives on the session row, so there is no
 * shared value to persist and this file is only ever DELETED (see retireLegacyAuthStore).
 *
 * It lived in <private>/, NOT in the media tree: its contents were valid media
 * credentials, and a fetchable store would have handed any anonymous visitor a working
 * cookie for up to 48 hours, leaving no trace.
 */
export function authStorePath(): string {
	if (pathOverridesForTests !== null) return pathOverridesForTests.authStorePath;
	return join(privateDir, 'media_auth.json');
}

/** The rule files this module generates and the web server reads. */
export interface RuleFileStatus {
	/** Absolute path, or null when the media root is unset. */
	path: string | null;
	exists: boolean;
	/** true when the file is EXACTLY what the current config generates (whole body);
	 * null when the media root is unset (nothing to compare against). */
	up_to_date: boolean | null;
}

// ---------------------------------------------------------------------------
// Mode resolution
// ---------------------------------------------------------------------------

/**
 * The effective access mode. Precedence:
 *
 *  1. ts_state.json `media_access_mode` — the runtime override the media_control widget
 *     writes (root-only). The TS-native equivalent of PHP's DEDALO_MEDIA_ACCESS_MODE_CUSTOM;
 *     `../private/.env` is append-only, so a UI-settable mode CANNOT live there.
 *     `null`/absent = no override.
 *  2. .env DEDALO_MEDIA_ACCESS_MODE (via the typed catalog).
 *  3. the legacy DEDALO_PROTECT_MEDIA_FILES=true, honored as 'private' (also step 2's job).
 *
 * Nothing set resolves to 'publication' (fail-closed default since 2026-08-24,
 * `readMediaAccessMode`); only an explicit opt-out resolves to false (protection off).
 * getServerState() re-reads the state file per call, so a mode change from the widget
 * takes effect immediately — no restart.
 */
export function resolveMediaAccessMode(): MediaAccessMode {
	return resolveMediaAccessModeDetail().mode;
}

/**
 * Where the effective mode CAME FROM, alongside the mode itself.
 *
 * The source is not cosmetic. Since the default became fail-closed (2026-08-24) there
 * are two very different states that both answer 'publication':
 *
 *  - an operator CONFIGURED it. Then a media root that cannot be written is a
 *    misconfiguration the operator must see, and the engine's own media fallback route
 *    must stand down because the generated web-server rules are authoritative.
 *  - NOBODY configured anything and the safe default applied. Then the same two
 *    situations must degrade instead: a login may not fail because MEDIA_PATH is unset,
 *    and an install with no web server in front of its media (the documented
 *    dev_quickstart flow) must still show its editors their images — otherwise a
 *    security default silently breaks every fresh install, and the first thing every
 *    operator learns is how to turn it off.
 *
 * Collapsing the two is how a fail-closed default turns into a fail-closed PRODUCT.
 */
export function resolveMediaAccessModeDetail(): {
	mode: MediaAccessMode;
	source: 'state' | 'env' | 'legacy' | 'default';
} {
	if (hasStateOverride()) {
		return { mode: stateOverrideMode(getServerState().media_access_mode), source: 'state' };
	}
	return resolveConfigLayerMode();
}

/**
 * The mode the CONFIGURATION decides, and which layer of it — the state override
 * (ts_state.json) set aside. What `resolveMediaAccessModeDetail` answers when no override
 * is stored, and what the media_control widget's "use the config file value" option
 * names (with an override stored, the effective detail no longer tells it).
 */
export function resolveConfigLayerMode(): {
	mode: MediaAccessMode;
	source: 'env' | 'legacy' | 'default';
} {
	// The catalog already folds DEDALO_MEDIA_ACCESS_MODE + the legacy flag into one value;
	// only the SOURCE has to be recovered from the raw keys here.
	const mode = config.features.mediaAccessMode;
	if (getConfigFileMode() !== null) return { mode, source: 'env' };
	// Only the legacy key's `true` decides anything (readMediaAccessMode, E6): its
	// `false` is the v6 SAMPLE default, ignored — the mode then IS the default, and its
	// source must say so (a 'legacy' source there would make an unchosen fail-closed
	// default look configured, and stop it degrading where nobody chose — see above).
	if (getLegacyProtectFlag() === true) return { mode, source: 'legacy' };
	return { mode, source: 'default' };
}

/**
 * Whether ts_state.json carries a media_access_mode OVERRIDE at all. `false` is a real
 * override ("protection explicitly off") and must be distinguished from absent/null
 * ("no opinion — defer to .env"). The state file is hand-editable, so an empty string is
 * tolerated as "absent" rather than trusted as a mode.
 */
function hasStateOverride(): boolean {
	const override: unknown = getServerState().media_access_mode;
	return override !== null && override !== undefined && override !== '';
}

/** The runtime override as stored (null = none). The widget shows it verbatim, so an
 * operator can tell "no override" from an explicit "off". */
export function getStateOverride(): 'private' | 'publication' | false | null {
	if (!hasStateOverride()) return null;
	return stateOverrideMode(getServerState().media_access_mode);
}

/** The words the ts_state.json override may hold (the .env key's grammar). */
const STATE_OVERRIDE_WORDS: ReadonlySet<string> = new Set([
	'private',
	'publication',
	'false',
	'off',
	'0',
]);

/** The override value as text: `false` → 'false', a string trimmed, anything else undefined. */
function stateOverrideText(raw: unknown): string | undefined {
	if (raw === false) return 'false';
	return typeof raw === 'string' ? raw.trim() : undefined;
}

/** The override's word when the grammar admits it (STATE_OVERRIDE_WORDS), else undefined. */
function stateOverrideWord(raw: unknown): string | undefined {
	const text = stateOverrideText(raw);
	return text !== undefined && STATE_OVERRIDE_WORDS.has(text) ? text : undefined;
}

/**
 * The override AS STORED and whether the one grammar reads it (RCZ-029 / RCZ-254): the
 * media_control widget shows an invalid one verbatim beside the fail-closed reading in
 * force, judged by THIS grammar — never a second copy of it. No override: raw null, valid.
 */
export function storedOverrideState(): { raw: unknown; valid: boolean } {
	if (!hasStateOverride()) return { raw: null, valid: true };
	const raw: unknown = getServerState().media_access_mode;
	return { raw, valid: stateOverrideWord(raw) !== undefined };
}

/**
 * THE ONE PARSER for the ts_state.json override (RCZ-254): the .env key's
 * (config/readers.ts readMediaAccessMode), so the override layer fails CLOSED the same
 * way — `private` / `publication`; `false` (or 'false' / 'off' / '0') is the explicit
 * opt-out; anything else (a hand-edited typo, `true`, a number) is the fail-closed
 * `publication`, logged loudly on every resolution until it is fixed. It used to read
 * as OFF: a typo in the layer that WINS opened the whole media tree.
 */
function stateOverrideMode(raw: unknown): MediaAccessMode {
	const text = stateOverrideWord(raw);
	if (text === undefined) {
		console.error(
			`[media_protection] ts_state.json media_access_mode=${JSON.stringify(raw)} is not a valid mode ('private' | 'publication' | false) — the fail-closed 'publication' applies. Set it again in the media_control widget.`,
		);
		return 'publication';
	}
	return readMediaAccessMode((key) => (key === 'DEDALO_MEDIA_ACCESS_MODE' ? text : undefined));
}

/** The RAW .env mode key (not the catalog value, which has already folded the legacy
 * flag into 'private' — the widget shows the two layers separately). */
export function getConfigFileMode(): string | null {
	const raw = readEnv('DEDALO_MEDIA_ACCESS_MODE');
	return raw === undefined || raw === '' ? null : raw;
}

/** The deprecated DEDALO_PROTECT_MEDIA_FILES flag, or null when unset. */
export function getLegacyProtectFlag(): boolean | null {
	const raw = readEnv('DEDALO_PROTECT_MEDIA_FILES');
	return raw === undefined || raw === '' ? null : raw === 'true';
}

/** Where the effective mode came from — surfaced by the widget so an operator can see
 * WHY the mode is what it is (a stale ts_state override is otherwise invisible). */
export function resolveModeSource(): string {
	if (hasStateOverride()) {
		return 'ts_state.json (media_access_mode, set from this widget)';
	}
	if (getConfigFileMode() !== null) {
		return '../private/.env (DEDALO_MEDIA_ACCESS_MODE)';
	}
	if (getLegacyProtectFlag() === true) {
		return '../private/.env (legacy DEDALO_PROTECT_MEDIA_FILES)';
	}
	const ignoredLegacy =
		getLegacyProtectFlag() === false
			? ' The legacy DEDALO_PROTECT_MEDIA_FILES=false is IGNORED: it is the v6 sample default, not a choice — an install that wants world-readable media sets DEDALO_MEDIA_ACCESS_MODE=false.'
			: '';
	return `default — fail-closed ('publication'): logged-in users see everything, anonymous users only published records in the public quality folders. No mode is configured; set DEDALO_MEDIA_ACCESS_MODE to make the choice explicit.${ignoredLegacy}`;
}

// ---------------------------------------------------------------------------
// Public qualities (rule B's folder allowlist)
// ---------------------------------------------------------------------------

/**
 * The delivery-grade quality folders anonymous users may read when a record is
 * published. DERIVED FROM THE TYPED CATALOG, not hardcoded: an install that renames a
 * quality (DEDALO_IMAGE_QUALITY_DEFAULT, DEDALO_AV_QUALITY_DEFAULT, …) must get rules
 * that match its own folder names, or rule B silently matches nothing.
 *
 * Master/work folders are intentionally ABSENT — see getPublicQualities()'s hard filter.
 */
export function getDefaultPublicQualities(): string[] {
	const media = config.media;
	const folder = (value: string): string => trimChars(value, '/');
	const webFolder = folder(readString('DEDALO_IMAGE_WEB_FOLDER'));
	return [
		`${folder(media.av.folder)}/${media.av.defaultQuality}`,
		`${folder(media.av.folder)}/posterframe`,
		`${folder(media.av.folder)}/${folder(media.avExtras.subtitlesFolder)}`,
		`${folder(media.image.folder)}/${media.image.defaultQuality}`,
		`${folder(media.image.folder)}/${media.thumb.quality}`,
		// rich-text images (TODO-066): record-keyed names, so rule B gates them like any quality
		...(webFolder === '' ? [] : [`${folder(media.image.folder)}/${webFolder}`]),
		`${folder(media.pdf.folder)}/${media.pdf.defaultQuality}`,
		`${folder(media.svg.folder)}/${media.svg.defaultQuality}`,
		`${folder(media.threeD.folder)}/${media.threeD.defaultQuality}`,
	];
}

/**
 * The VALIDATED public quality folders: the DEDALO_MEDIA_PUBLIC_QUALITIES override when
 * set, else the derived defaults — each passed through a hard security filter that no
 * configuration can defeat:
 *
 *  - master/work qualities are REFUSED (the per-type `originalQuality`, the retouched
 *    twin, and the literal names 'original'/'modified'). Masters are the source of
 *    truth and multi-GB; they must never be anonymously reachable, whatever an admin
 *    types. This is STRICTER than PHP, which only refused the two literal names — an
 *    install that renamed its original quality could configure it public.
 *  - a bare top-level media folder (`image`/`av`/…) is REFUSED (MEDIA-05): it is the
 *    ANCESTOR of that type's master dir, and rule B descends from an allowed quality
 *    into any subdir, so a bare folder would expose the sibling `original/` master. A
 *    real public quality is a specific quality UNDER a type folder (≥2 segments).
 *  - path traversal ('..') is refused;
 *  - anything outside [A-Za-z0-9_./-] is refused (these strings are interpolated into a
 *    web-server regex alternation).
 *
 * A refused entry is dropped and logged — never silently accepted, never fatal.
 */
export function getPublicQualities(): string[] {
	return filterPublicQualities(config.media.publicQualities ?? getDefaultPublicQualities());
}

/**
 * Every quality name that identifies a MASTER/work copy on this install — the
 * archival originals and the retouched work copies. Installs rename these
 * tiers, so nothing may hardcode 'original'/'modified'.
 *
 * ONE definition, deliberately: the web-serving filter below uses it to decide
 * what may be exposed, and any other subsystem that reads bytes off the media
 * tree (the RAG image source feeding an embedder) uses the same set to decide
 * what it may open. Two copies would drift, and the drift would be silent until
 * something shipped a master.
 */
export function masterQualities(): ReadonlySet<string> {
	return new Set<string>([
		'original',
		'modified',
		config.media.image.originalQuality,
		config.media.av.originalQuality,
		config.media.pdf.originalQuality,
		config.media.svg.originalQuality,
		config.media.threeD.originalQuality,
		config.media.imageQualityRetouched,
	]);
}

/**
 * masterQualities() LOWERCASED — the set every master check compares against.
 * Case-insensitive on purpose: on APFS/SMB/NTFS `image/ORIGINAL/` IS
 * `image/original/`, so a case-sensitive compare let a configured
 * `image/ORIGINAL` through the filter and serve the masters anonymously.
 * Callers lowercase the probed segment too (both sides, never one).
 */
function masterQualitiesFolded(): ReadonlySet<string> {
	return new Set([...masterQualities()].map((quality) => quality.toLowerCase()));
}

/** Whether a BARE quality tier name is an archival master (any letter case). */
export function isMasterQuality(quality: string): boolean {
	return masterQualitiesFolded().has(trimChars(quality, '/').toLowerCase());
}

/**
 * The hard filter itself, as a PURE function over an arbitrary list — this is the
 * security-critical half of getPublicQualities(), so it is directly callable (and
 * directly testable) rather than reachable only through the frozen config catalog.
 */
export function filterPublicQualities(configured: readonly string[]): string[] {
	const forbidden = masterQualitiesFolded();

	const qualities: string[] = [];
	for (const raw of configured) {
		const quality = trimChars(String(raw), '/');
		if (quality === '' || quality.includes('..') || !QUALITY_REGEX.test(quality)) {
			console.error(`[media_protection] refused invalid public media quality: ${String(raw)}`);
			continue;
		}
		const segments = quality.split('/');
		if (segments.some((segment) => forbidden.has(segment.toLowerCase()))) {
			console.error(
				`[media_protection] refused MASTER quality folder in the public list: ${quality}`,
			);
			continue;
		}
		// MEDIA-05: refuse a bare TOP-LEVEL media folder (`image`/`av`/`pdf`/…). It
		// has no forbidden segment of its own, but it is the ANCESTOR of that type's
		// master dir, and rule B's `(?:.+/)?` descends from an allowed quality into
		// ANY subdir — so a public `image` matched `image/original/0/…rsc.tif` and
		// served the multi-GB master anonymously. A real public quality is always a
		// specific quality UNDER a type folder (≥2 segments; every default is), which
		// cannot reach a sibling `original/`. Also closes the empty-default trigger
		// (DEDALO_*_QUALITY_DEFAULT="" → `image/` → bare `image`) by failing CLOSED:
		// no public image quality rather than an exposed master.
		if (segments.length < 2) {
			console.error(
				`[media_protection] refused bare/ancestor public media quality (would expose its master subfolder): ${quality}`,
			);
			continue;
		}
		qualities.push(quality);
	}
	return [...new Set(qualities)];
}

/**
 * MEDIA_HTACCESS_ADDONS, through the CLOSED GRAMMAR (RCX-245, owner ruling 2026-12-10).
 *
 * The lines land in Apache configuration that root copies and Apache parses for EVERY
 * vhost on the machine, and the value comes from the instance's own `.env` — which the
 * instance user writes. "The operator owns their syntax; we only place them" (the old
 * contract) let that file carry `SetHandler server-status`, a proxy or handler flag, or a
 * header that switches off the SVG quarantine into the shared web server. So an addon is
 * one of the few shapes the media gate legitimately needs, and nothing else:
 *
 *   RewriteCond <%{VAR} from ADDON_COND_VARIABLES> <regex, never a file/int test> [NC|OR]
 *   RewriteRule <regex> - [L] | [R=404,L]                — the substitution is always `-`
 *   AddHandler default-handler .<ext>…                    — makes files NOT executable
 *   SetEnvIf <ADDON_SETENVIF_ATTRIBUTES> <regex> DEDALO_<NAME>[=<value>]
 *   Header [always|onsuccess] set|append|merge|add|setifempty|unset
 *          <ADDON_HEADER_NAMES> [<value>] [env=[!]DEDALO_<NAME>]   — CORS / caching only
 *   <IfModule mod_headers.c|mod_setenvif.c|mod_rewrite.c> … </IfModule>, balanced
 *   blank lines and `#` comments
 *
 * (The CORS shape is what a credentialed cross-origin client needs — this project's own
 * dev install serves the client on another port.) No `${…}` define expansion, no control
 * character, exact directive spelling. Rewrite addons sit AFTER rules A and B and before
 * the default deny, so they can only ever ADD access; header addons can name no MEDIA-03
 * header (CSP, Content-Disposition, X-Content-Type-Options). An invalid set is refused
 * WHOLE (a half-applied policy is a policy nobody wrote) — refusing is the closed
 * direction — loudly, and the refusal is surfaced by getRulesStatus for the widget.
 */
const ADDON_COND_VARIABLES: ReadonlySet<string> = new Set([
	'%{HTTP_COOKIE}',
	'%{HTTP_REFERER}',
	'%{HTTP_USER_AGENT}',
	'%{REMOTE_ADDR}',
	'%{REQUEST_URI}',
	'%{QUERY_STRING}',
]);
/** The whole flag token a RewriteRule addon may carry: allow, or deny as 404. */
const ADDON_RULE_FLAGS: ReadonlySet<string> = new Set(['[L]', '[R=404,L]']);
const ADDON_COND_FLAGS: ReadonlySet<string> = new Set(['[NC]', '[OR]', '[NC,OR]', '[OR,NC]']);
const ADDON_SETENVIF_ATTRIBUTES: ReadonlySet<string> = new Set([
	'Origin',
	'Referer',
	'Host',
	'Remote_Addr',
	'Request_URI',
	'Request_Method',
]);
/** Response headers an addon may touch: CORS and caching. Case-folded on compare. */
const ADDON_HEADER_NAMES: ReadonlySet<string> = new Set([
	'access-control-allow-origin',
	'access-control-allow-credentials',
	'access-control-allow-methods',
	'access-control-allow-headers',
	'access-control-expose-headers',
	'access-control-max-age',
	'timing-allow-origin',
	'vary',
	'cache-control',
]);
const ADDON_HEADER_ACTIONS: ReadonlySet<string> = new Set([
	'set',
	'append',
	'merge',
	'add',
	'setifempty',
	'unset',
]);
/** The modules an addon's `<IfModule>` may name (exported: an Apache instance's own backend loads each — web/apache_backend.ts BACKEND_MODULES). */
export const ADDON_IFMODULES: ReadonlySet<string> = new Set([
	'mod_headers.c',
	'mod_setenvif.c',
	'mod_rewrite.c',
]);
/** An env variable an addon may set or test: the DEDALO_ namespace only (Apache gives
 * meaning to many bare names — no-gzip, nokeepalive, force-response-1.0…). */
const ADDON_ENV_NAME = /^DEDALO_[A-Z0-9_]+$/;
/**
 * A token: a double-quoted one (backslash escapes) or a bare one. On a line the
 * grammar accepts this IS Apache's split (core ap_getword_conf / mod_rewrite
 * parseargline), because everything they read differently is refused before it
 * (RCZ-044, RCZ-064 — K5, the grammar as Apache tokenizes it): a line ending in
 * `\` (ap_cfg_getline joins it with the next — a comment too), a single quote
 * (Apache reads `'…'` as one word), a quote inside a word or an unterminated one
 * (Apache keeps `a"b` as ONE word), a backslash before a blank or a quote
 * (mod_rewrite's parseargline reads `\ ` as an escaped blank and ends a quoted
 * word at the first quote, escaped or not; core's ap_getword_conf unescapes
 * `\"`), and every token must be whitespace-bounded. Gate: the Apache
 * differential in media_rules_copy_native (4b).
 */
const ADDON_TOKEN = /"(?:[^"\\]|\\.)*"|[^\s"]+/g;

/** The whitespace-bounded tokens covering `text` entirely, or null when Apache would split it otherwise. */
export function addonTokens(text: string): string[] | null {
	const tokens: string[] = [];
	let end = 0;
	for (const match of text.matchAll(ADDON_TOKEN)) {
		const gap = text.slice(end, match.index);
		if (tokens.length === 0 ? gap.trim() !== '' : !/^[ \t]+$/.test(gap)) return null;
		tokens.push(match[0]);
		end = match.index + match[0].length;
	}
	return text.slice(end).trim() === '' ? tokens : null;
}

function addonFlagsValid(token: string | undefined, allowed: ReadonlySet<string>): boolean {
	return token === undefined || allowed.has(token);
}

function addonPatternValid(token: string | undefined): boolean {
	if (token === undefined || token === '') return false;
	const bare = token.startsWith('"') ? token.slice(1, -1) : token;
	const pattern = bare.startsWith('!') ? bare.slice(1) : bare;
	// `-f`/`-d`/`-s`/`-l`/`-x`/`-U`/`-F`/`-eq`… are FILE and INTEGER tests, not patterns:
	// a probe of arbitrary paths from a config the instance user writes.
	return pattern !== '' && !pattern.startsWith('-');
}

function rewriteRuleRefusal(args: readonly string[]): string | null {
	const [pattern, substitution, flags, ...rest] = args;
	if (!addonPatternValid(pattern)) return 'a RewriteRule without a regex pattern';
	if (substitution !== '-') return "a RewriteRule substitution other than '-'";
	if (rest.length > 0 || flags === undefined || !addonFlagsValid(flags, ADDON_RULE_FLAGS)) {
		return `RewriteRule flags other than ${[...ADDON_RULE_FLAGS].join(' or ')}`;
	}
	return null;
}

function rewriteCondRefusal(args: readonly string[]): string | null {
	const [variable, pattern, flags, ...rest] = args;
	if (variable === undefined || !ADDON_COND_VARIABLES.has(variable)) {
		return `a RewriteCond test string outside ${[...ADDON_COND_VARIABLES].join(' ')}`;
	}
	if (!addonPatternValid(pattern)) return 'a RewriteCond file/integer test (or no pattern)';
	if (rest.length > 0 || !addonFlagsValid(flags, ADDON_COND_FLAGS)) {
		return `RewriteCond flags other than ${[...ADDON_COND_FLAGS].join(' ')}`;
	}
	return null;
}

/** The variable a SetEnvIf assignment (`NAME`, `NAME=value`, `!NAME`) names. */
function assignedEnvName(assignment: string | undefined): string {
	return (assignment ?? '').replace(/^!/, '').split('=', 1)[0] ?? '';
}

function setEnvIfRefusal(args: readonly string[]): string | null {
	const [attribute = '', pattern, assignment, ...rest] = args;
	if (!ADDON_SETENVIF_ATTRIBUTES.has(attribute)) {
		return `a SetEnvIf attribute outside ${[...ADDON_SETENVIF_ATTRIBUTES].join(' ')}`;
	}
	if (!addonPatternValid(pattern)) return 'a SetEnvIf without a regex pattern';
	return rest.length === 0 && ADDON_ENV_NAME.test(assignedEnvName(assignment))
		? null
		: 'a SetEnvIf that sets anything but one DEDALO_* variable';
}

/** `env=DEDALO_X` / `env=!DEDALO_X`, the one condition a Header addon may carry. */
function headerConditionValid(token: string | undefined): boolean {
	if (token === undefined) return true;
	return token.startsWith('env=') && ADDON_ENV_NAME.test(token.slice(4).replace(/^!/, ''));
}

/** A Header addon's parts: `[always|onsuccess] <action> <name> [<value>] [<condition>]`. */
function headerParts(args: readonly string[]): {
	action: string;
	name: string;
	value: string | undefined;
	condition: string | undefined;
	extra: readonly string[];
} {
	const rest = args[0] === 'always' || args[0] === 'onsuccess' ? args.slice(1) : args;
	const [action = '', name = '', ...tail] = rest;
	// unset takes no value; every other action takes exactly one, then the condition
	if (action === 'unset') {
		const [condition, ...extra] = tail;
		return { action, name, value: undefined, condition, extra };
	}
	const [value, condition, ...extra] = tail;
	return { action, name, value, condition, extra };
}

/** The ONE format specifier a value may carry: an env var of the grammar's own namespace (the CORS echo). */
const ADDON_HEADER_ENV_SPECIFIER = /%\{DEDALO_[A-Z0-9_]+\}e/g;

/**
 * A literal value, or one echoing a DEDALO_* env var (`%{DEDALO_CORS_ORIGIN}e`,
 * the documented CORS shape — set only by a grammar SetEnvIf). Refused: `expr=`
 * in any case (an ap_expr — file(), -f… — evaluated per request; mod_headers
 * matches it case-insensitively) and every other `%` (a mod_headers format
 * specifier: `%{VAR}s` an SSL variable, `%{VAR}e` an env var outside the
 * namespace, `%t`/`%D`…). RCZ-064, the RCY-103 law (pubhost directives.ts) with
 * the one CORS carve-out.
 */
function headerValueValid(action: string, value: string | undefined): boolean {
	if (action === 'unset') return true;
	if (value === undefined) return false;
	const literal = value.replace(/^"/, '');
	if (/^expr=/i.test(literal)) return false;
	return !literal.replace(ADDON_HEADER_ENV_SPECIFIER, '').includes('%');
}

function headerRefusal(args: readonly string[]): string | null {
	const header = headerParts(args);
	if (!ADDON_HEADER_ACTIONS.has(header.action)) {
		return `a Header action outside ${[...ADDON_HEADER_ACTIONS].join('|')}`;
	}
	if (!ADDON_HEADER_NAMES.has(header.name.toLowerCase())) {
		return `a Header name outside ${[...ADDON_HEADER_NAMES].join(' ')}`;
	}
	const shapeValid =
		headerValueValid(header.action, header.value) &&
		header.extra.length === 0 &&
		headerConditionValid(header.condition);
	return shapeValid ? null : 'a Header value/condition outside `<value> [env=[!]DEDALO_*]`';
}

function ifModuleRefusal(args: readonly string[]): string | null {
	const module = args.length === 1 ? (args[0] ?? '').replace(/>$/, '') : '';
	return ADDON_IFMODULES.has(module) && (args[0] ?? '').endsWith('>')
		? null
		: `an <IfModule> outside ${[...ADDON_IFMODULES].join(' ')}`;
}

/** `AddHandler default-handler .ext…` — makes files NOT executable; nothing else. */
function addHandlerRefusal(args: readonly string[]): string | null {
	const [handler, ...extensions] = args;
	return handler === 'default-handler' &&
		extensions.length > 0 &&
		extensions.every((ext) => /^\.[A-Za-z0-9]+$/.test(ext))
		? null
		: 'an AddHandler other than `default-handler .<ext>…`';
}

const ADDON_DIRECTIVES: Readonly<Record<string, (args: readonly string[]) => string | null>> = {
	RewriteRule: rewriteRuleRefusal,
	AddHandler: addHandlerRefusal,
	RewriteCond: rewriteCondRefusal,
	SetEnvIf: setEnvIfRefusal,
	Header: headerRefusal,
	'<IfModule': ifModuleRefusal,
	'</IfModule>': (args) => (args.length === 0 ? null : 'a malformed </IfModule>'),
};

/**
 * A line-level refusal before any token is read: a control character, a define,
 * and — comments included — a final backslash: Apache's ap_cfg_getline joins
 * that line with the next one BEFORE deciding what either is, so a judged line
 * could pull an unjudged comment into its arguments (RCZ-044).
 */
function addonTextRefusal(line: string): string | null {
	const control = [...line].some((char) => {
		const code = char.codePointAt(0) ?? 0;
		return (code < 0x20 && char !== '\t') || code === 0x7f;
	});
	if (control) return 'a control character';
	if (/\\[ \t]*$/.test(line)) return 'a line ending in a backslash (Apache joins it with the next)';
	return line.includes('${') ? 'a ${…} define expansion' : null;
}

/** Why one addon line is outside the grammar, or null when it is inside it. */
export function addonLineRefusal(line: string): string | null {
	const textRefusal = addonTextRefusal(line);
	if (textRefusal !== null) return textRefusal;
	const trimmed = line.trim();
	if (trimmed === '' || trimmed.startsWith('#')) return null; // blank / comment
	return addonDirectiveRefusal(trimmed);
}

/** A non-blank, non-comment addon line: its quoting, its words, its directive's grammar. */
function addonDirectiveRefusal(trimmed: string): string | null {
	const quoting = addonQuotingRefusal(trimmed);
	if (quoting !== null) return quoting;
	const tokens = addonTokens(trimmed);
	if (tokens === null) return 'a quote inside a word, or an unterminated quote';
	const [directive = '', ...args] = tokens;
	const validator = addonValidatorOf(directive);
	if (validator === undefined) {
		return `the directive ${JSON.stringify(directive)} (only ${Object.keys(ADDON_DIRECTIVES).join(' ')})`;
	}
	return validator(args);
}

/** A quote or escape Apache would read with other words than the engine. */
function addonQuotingRefusal(trimmed: string): string | null {
	if (trimmed.includes("'")) return 'a single quote (Apache reads a quoted word)';
	if (/\\[ \t"]/.test(trimmed))
		return 'a backslash before a blank or a quote (Apache reads it as an escape)';
	return null;
}

/** The grammar's validator for one directive name; undefined when it is not allowed. */
function addonValidatorOf(directive: string): (typeof ADDON_DIRECTIVES)[string] | undefined {
	return Object.hasOwn(ADDON_DIRECTIVES, directive) ? ADDON_DIRECTIVES[directive] : undefined;
}

/** Ends the addon block of the .htaccess; root's script reads the block up to it (addons_of). */
const ADDONS_END_LINE = '# End of MEDIA_HTACCESS_ADDONS. A condition left open ends here.';

/**
 * A RewriteCond with no RewriteRule of its own set after it. Apache applies a condition to
 * the next RewriteRule, across comments and </IfModule>: left open at the end of the set it
 * reached the gate's default deny and made it conditional — the tree was served to anyone
 * the condition did not match (RDA-395). An <IfModule> boundary counts as the end: the
 * rule beyond it may not be there.
 */
function danglingCondRefusal(lines: readonly string[]): string | null {
	const why = 'a RewriteCond with no RewriteRule after it (Apache would apply it to the deny)';
	// Only these lines matter to an open condition: a rule closes it, the others do not.
	const steps = lines
		.map((line) => line.trim().split(/\s+/, 1)[0] as string)
		.filter((directive) => /^(?:RewriteCond|RewriteRule|<IfModule|<\/IfModule>)$/.test(directive));
	const dangling = steps.some(
		(directive, index) =>
			directive === 'RewriteCond' && !/^Rewrite/.test(steps[index + 1] ?? 'the end'),
	);
	return dangling ? why : null;
}

/** The `<IfModule>` nesting of a set: balanced, or why not. */
function ifModuleBalanceRefusal(lines: readonly string[]): string | null {
	let depth = 0;
	for (const line of lines) {
		const directive = line.trim().split(/\s+/, 1)[0];
		if (directive === '<IfModule') depth++;
		if (directive === '</IfModule>') depth--;
		if (depth < 0) return 'a </IfModule> with no <IfModule>';
	}
	return depth === 0 ? null : 'an <IfModule> that is never closed';
}

/** The addon set through the grammar: the lines, or the refusal of the WHOLE set. */
export function validateHtaccessAddons(lines: readonly string[]): {
	lines: string[];
	refused: string | null;
} {
	const refuse = (why: string) => ({
		lines: [],
		refused: `MEDIA_HTACCESS_ADDONS ${why}; the whole set is refused (no addon is emitted)`,
	});
	for (const [index, line] of lines.entries()) {
		const refusal = addonLineRefusal(line);
		if (refusal !== null) return refuse(`line ${index + 1} has ${refusal}`);
	}
	const shape = ifModuleBalanceRefusal(lines) ?? danglingCondRefusal(lines);
	if (shape !== null) return refuse(`has ${shape}`);
	return { lines: [...lines], refused: null };
}

/** Addon lines appended before the final deny (MEDIA_HTACCESS_ADDONS), through the
 * closed grammar above — an invalid set yields NO addons (writeRuleFiles says so, loudly;
 * addonRefusal() names the refused line). */
export function getAddonLines(): string[] {
	return validAddonLines();
}

/** The RAW configured addon lines, before the grammar — the one read of the key (and the
 * seam a gate injects through: config is frozen at import). */
export function configuredAddonLines(): readonly string[] {
	return config.media.htaccessAddons;
}

function validAddonLines(): string[] {
	return validateHtaccessAddons(configuredAddonLines()).lines;
}

/** The refusal of the configured addon set, or null (none configured, or all valid). */
export function addonRefusal(): string | null {
	return validateHtaccessAddons(configuredAddonLines()).refused;
}

// ---------------------------------------------------------------------------
// The rule templates (PURE — no filesystem, freely callable for preview/diff)
// ---------------------------------------------------------------------------

/** What the hash line holds while the text is being hashed (sealRuleText). */
const UNSEALED_HASH = '0'.repeat(64);

/** The `# config-hash:` line of a rule text under construction. */
export function configHashLine(): string {
	return `# config-hash: ${UNSEALED_HASH}`;
}

/**
 * Fill a rendered rule text's own hash line. The hash is taken FROM THE TEXT (plus
 * TEMPLATE_VERSION), never from a list of the settings that shaped it: root's copies are
 * judged current by this hash alone (served_rule_copies.ts), and a hand-kept list had
 * forgotten the type folders and the master qualities — a renamed folder answered 404 for
 * everyone while the panel called the served copy up to date (RDA-242).
 */
export function sealRuleText(text: string): string {
	const hash = createHash('sha256').update(`${TEMPLATE_VERSION}\n${text}`).digest('hex');
	return text.replace(configHashLine(), `# config-hash: ${hash}`);
}

/** The config-hash a sealed rule text carries. */
export function ruleTextHash(text: string): string {
	const hash = /^# config-hash: ([0-9a-f]{64})$/m.exec(text)?.[1];
	if (hash === undefined) {
		throw new DedaloError('internal.unexpected', { message: 'rule text without a config-hash' });
	}
	return hash;
}

/**
 * The map file's own hash. It is shaped by a DIFFERENT input set than the two rule
 * files — no mode, no qualities, no addons; only the template version and the two
 * config values the MEDIA-03 URI patterns interpolate. Judging it by the rule files'
 * hash would rewrite it on every quality change (noise) and, worse, miss a change to
 * the image folder (a stale envelope pattern = blank edit views).
 *
 * EXPORTED for the publication host's host-wide map (`rules.map`, PUBLICATION_HOST_SPEC):
 * the push sends buildNginxMap() with this hash and the panel compares the agent's
 * contribution hash against it — the one function, never re-derived.
 */
export function nginxMapConfigHash(): string {
	return createHash('sha256')
		.update(
			JSON.stringify({
				version: TEMPLATE_VERSION,
				media_dir: config.mediaDir,
				image_folder: config.media.image.folder,
				cookie: MEDIA_AUTH_COOKIE,
			}),
		)
		.digest('hex');
}

/**
 * The always-on hardening block. Emitted in EVERY mode, including 'off' — none of it is
 * part of the access gate, and all of it must hold even when protection is disabled.
 *
 *  - SEC-088 script execution: the media root is full of USER-UPLOADED files, and the web
 *    server must never interpret one as code.
 *  - MEDIA-03 response headers (2026-08-24): SVG is the one image format that is also a
 *    DOCUMENT. Blocking script EXTENSIONS does nothing about it — `.svg` is a legitimate,
 *    accepted media extension (component_svg), and served inline from this origin an
 *    uploaded one is stored XSS against a curator's session. The two populations get
 *    opposite treatment and the rule comes from ONE definition, ./svg_safety.ts, shared
 *    with the Bun media route. See DECISION 2's "MEDIA-03 refined close", whose closing
 *    requirement — that this template mirror the two path-scoped rules — is what this is.
 *  - Active-document extensions no media model accepts (html/swf/hta…) are DENIED, not
 *    quarantined: nothing legitimate under the media root has those names.
 *  - The marker store deny: STRICTER THAN PHP, whose 'off' template omitted it. The
 *    filenames under `.publication/auth/` ARE valid media credentials and the ones under
 *    `pub/` enumerate every published record id. Neither is ever something to serve, in
 *    any mode — and "protection is off today" must not mean "the credentials that work
 *    tomorrow were harvestable yesterday". The gated modes deny it again in the rewrite
 *    stage (rule 0); this is the belt to that pair of braces.
 *
 * (!) HEADERS MAY NOT FAIL OPEN. mod_headers is not guaranteed to be loaded, and an
 * install without it would silently serve every uploaded SVG inline with no CSP — the
 * exact hole this closes, invisible because the rule file LOOKS right. So the
 * `<IfModule !mod_headers.c>` branch DENIES every SVG/XML outright — the image envelope
 * too (RCX-095): its bytes are NOT a fixed template but the curator's drawing
 * (`svg_file_data`), judged at write by svgEnvelopeRefusal, and an envelope written
 * before that law may carry anything; served with no CSP, it would run. An install
 * without mod_headers shows images without their drawing overlay, and no raw SVG
 * downloads, until mod_headers is enabled; it never loses the guarantee.
 */
export function htaccessHardeningBlock(): string {
	const quarantine = SVG_QUARANTINE_EXTENSIONS.join('|');
	const activeDocs = MEDIA_ACTIVE_DOCUMENT_EXTENSIONS.join('|');
	const working = MEDIA_WORKING_FILE_EXTENSIONS.join('|');
	const envelope = imageEnvelopePcre();
	return [
		'# SEC-088: block script execution inside the media root.',
		'<FilesMatch "(?i)\\.(phps?|phtml|phar|pht)$">',
		'\tSetHandler none',
		'</FilesMatch>',
		// F3: the script population is DENIED as 404, never 403 (§2) — a rewrite, for the
		// same measured reason as the active-document deny below (authz answers before the
		// per-dir rewrite, so a `Require all denied` here 403s and confirms the upload).
		// `SetHandler none` above stays: denial and non-execution are separate guarantees.
		'# Script uploads are denied as 404 (a 403 would confirm the file exists).',
		'<IfModule mod_rewrite.c>',
		'RewriteEngine On',
		`RewriteRule (?i)\\.(${MEDIA_SCRIPT_DENY_PATTERN})$ - [R=404,L]`,
		'</IfModule>',
		'# FAIL CLOSED without mod_rewrite: refused (403) rather than served.',
		'<IfModule !mod_rewrite.c>',
		`\t<FilesMatch "(?i)\\.(${MEDIA_SCRIPT_DENY_PATTERN})$">`,
		'\t\tRequire all denied',
		'\t</FilesMatch>',
		'</IfModule>',
		// MEDIA-03: active-document extensions no media model accepts are never served.
		//
		// A REWRITE, not `Require all denied`, and the difference was measured rather
		// than reasoned: in a .htaccess mod_rewrite runs in the FIXUP phase, which is
		// AFTER authorization — so a `Require all denied` alongside this answers first
		// and the client gets 403, which CONFIRMS the file exists. This subsystem denies
		// as 404, never 403 (§2), and the nginx side already did. Verified against
		// Apache 2.4.66 and nginx 1.29: both now answer 404 for the same request.
		//
		// Losing the authz belt costs nothing real: every rule in this file below the
		// hardening block is a RewriteRule, so an install without mod_rewrite has no
		// access gate at all — a belt for one extension list would not save it.
		'<IfModule mod_rewrite.c>',
		'RewriteEngine On',
		`RewriteRule (?i)\\.(${activeDocs})$ - [R=404,L]`,
		'</IfModule>',
		'# MEDIA-03: SVG/XML is a DOCUMENT, not just an image. Uploader-supplied vector',
		'# and XML is handed over as a download inside an opaque origin; the',
		'# server-generated image envelope stays inline (the edit view embeds it through',
		'# <object> and needs same-origin contentDocument access) but can run no script.',
		'# The <If> is merged AFTER <FilesMatch>, so the envelope override wins.',
		'<IfModule mod_headers.c>',
		`\tHeader always set X-Content-Type-Options "${MEDIA_NOSNIFF}"`,
		`\t<FilesMatch "(?i)\\.(${quarantine})$">`,
		`\t\tHeader always set Content-Disposition "${SVG_QUARANTINE_DISPOSITION}"`,
		`\t\tHeader always set Content-Security-Policy "${SVG_QUARANTINE_CSP}"`,
		'\t</FilesMatch>',
		`\t<If "%{REQUEST_URI} =~ m#${envelope}#">`,
		'\t\tHeader always unset Content-Disposition',
		`\t\tHeader always set Content-Security-Policy "${SVG_ENVELOPE_CSP}"`,
		'\t</If>',
		'</IfModule>',
		'# (!) FAIL CLOSED: without mod_headers the CSP above cannot be emitted, so EVERY',
		'# SVG/XML — the image envelope included (its bytes are a curator drawing) — is',
		'# refused rather than served inline unprotected.',
		'<IfModule !mod_headers.c>',
		`\t<FilesMatch "(?i)\\.(${quarantine})$">`,
		'\t\tRequire all denied',
		'\t</FilesMatch>',
		'</IfModule>',
		'# Protect working files from prying eyes.',
		'# 404 (never 403) and case-insensitive: on an APFS/SMB mount `.TMP` opens `.tmp`.',
		'<IfModule mod_rewrite.c>',
		'RewriteEngine On',
		`RewriteRule (?i)\\.(${working})$ - [R=404,L]`,
		'</IfModule>',
		'# FAIL CLOSED without mod_rewrite: refused (403) rather than served.',
		'<IfModule !mod_rewrite.c>',
		`\t<FilesMatch "(?i)\\.(${working})$">`,
		'\t\tRequire all denied',
		'\t</FilesMatch>',
		'</IfModule>',
		'# The marker store is NEVER served, in any mode: auth/ filenames are live media',
		'# credentials and pub/ filenames enumerate every published record.',
		'<IfModule mod_rewrite.c>',
		'RewriteEngine On',
		'RewriteRule (^|/)\\.publication(/|$) - [R=404,L]',
		'</IfModule>',
		...apacheServedTreeLines(),
		'Options -Indexes -ExecCGI',
		'AddHandler default-handler .php .phtml .phar .pht',
		'',
	].join('\n');
}

/**
 * THE SERVED TREE (RCX-251, RCX-254): what may be a media URL at all, decided BEFORE any
 * access rule and in EVERY mode, for both servers and both profiles.
 *
 *  - Only the media TYPE folders (`image/`, `av/`…, derived from the media specs —
 *    type_folders.ts, the same list the engine's own media route allows). The media root
 *    also holds the upload STAGING tree (`upload/<user>/…`, another user's un-ingested
 *    files), the generated rule files and whatever a future feature puts beside them; an
 *    allowlist makes each of those unreachable by default instead of reachable until
 *    someone remembers to name it. Rule A used to serve all of it to ANY session.
 *  - Never a `deleted/` directory, at any depth and in any letter case: the soft-delete
 *    store (`<dir>/deleted/` and the bulk `<dir>/deleted/<process>/`, whose files keep
 *    their grammar-valid names) is retired media. Rule B descends from a public quality
 *    into its subdirs, so a published record's retired files were anonymously readable.
 *    Nothing in the client links into it; editors restore through the engine.
 */
export function servedTypeFolders(): string[] {
	return mediaTypeFolderNames();
}

/**
 * The type-folder alternation every served-tree rule carries (`3d|av|image|pdf|svg`
 * by default). CONFIG-DERIVED (DEDALO_*_FOLDER), so root's copy script reads it as a
 * hole judged by grammar, never as fixed text (scripts/media_rules_templates.ts
 * @TYPEFOLDERS@, RCZ-043).
 */
export function typeFolderAlternation(): string {
	return servedTypeFolders().map(escapeRegexLiteral).join('|');
}

/** The served-tree rules as Apache lines (see servedTypeFolders). */
function apacheServedTreeLines(): string[] {
	const url = escapeRegexLiteral(`/dedalo/${config.mediaDir}`);
	return [
		'# Only the media TYPE folders are ever served (the upload staging tree, the rule',
		'# files and anything else beside them are not media), and no `deleted/` directory',
		'# at any depth: soft-deleted files keep grammar-valid names. Both as a 404.',
		'<IfModule mod_rewrite.c>',
		'RewriteEngine On',
		`RewriteRule !^(?:${typeFolderAlternation()})/ - [R=404,L]`,
		'RewriteRule (?i)(^|/)deleted/ - [R=404,L]',
		'</IfModule>',
		'# FAIL CLOSED without mod_rewrite: refused (403) rather than served.',
		'<IfModule !mod_rewrite.c>',
		`\t<If "%{REQUEST_URI} !~ m#^${url}/(?:${typeFolderAlternation()})/# || %{REQUEST_URI} =~ m#/deleted/#i">`,
		'\t\tRequire all denied',
		'\t</If>',
		'</IfModule>',
	];
}

/** The served-tree rules as nginx locations (see servedTypeFolders). */
function nginxServedTreeLocations(url: string): string[] {
	const escaped = escapeRegexLiteral(url);
	return [
		'# Only the media TYPE folders are ever served; no `deleted/` dir at any depth.',
		`location ~ ^${escaped}/(?!(?:${typeFolderAlternation()})/) {`,
		'\tdeny all;',
		'\treturn 404;',
		'}',
		`location ~* ^${escaped}/(?:.+/)?deleted/ {`,
		'\tdeny all;',
		'\treturn 404;',
		'}',
		'',
	];
}

/** A literal that matches in ANY letter case, in every regex dialect involved (PCRE,
 * nginx, JS) — no inline `(?i:…)` group, which JS engines only recently accept. */
function anyCaseLiteral(value: string): string {
	return [...value]
		.map((char) =>
			char.toLowerCase() !== char.toUpperCase()
				? `[${char.toLowerCase()}${char.toUpperCase()}]`
				: escapeRegexLiteral(char),
		)
		.join('');
}

/**
 * One directory segment Rule B may CROSS, with its trailing slash: never a hidden one,
 * never a master tier and never `deleted` (any letter case — on APFS/SMB `ORIGINAL/` IS
 * `original/`), nor any of `alsoRefused`.
 */
function ruleBSegment(alsoRefused: readonly string[] = []): string {
	return `(?!(?:${ruleBRefusedAlternation(alsoRefused)})/)[^/.][^/]*/`;
}

/**
 * The names a Rule B segment refuses, case-classed and `|`-joined: every master tier
 * (DEDALO_*_QUALITY_ORIGINAL, DEDALO_IMAGE_QUALITY_RETOUCHED — CONFIG-DERIVED, so a
 * grammar-judged hole for root's copy script, @MASTERS@, RCZ-043), `deleted`, and
 * `alsoRefused`.
 */
export function ruleBRefusedAlternation(alsoRefused: readonly string[] = []): string {
	return [...new Set([...masterQualitiesFolded(), 'deleted', ...alsoRefused])]
		.map(anyCaseLiteral)
		.join('|');
}

/**
 * A segment no surface serves, at ANY depth (RCZ-271): hidden, a master tier, or `deleted`
 * (the soft-delete and bulk stores — the hardening 404s them everywhere) — Rule B's own
 * case-classed names. THE one compile of them, for the copy round (copy_scope.ts, media_copy.ts)
 * and the public-gate probe files (publication_host/probe.ts); per judge: the master tiers are
 * config-derived. An anchored literal alternation (ReDoS-exempt with its timing proof).
 */
export function refusedSegmentMatcher(): (segment: string) => boolean {
	const refused = new RegExp(`^(?:${ruleBRefusedAlternation()})$`);
	return (segment) => segment.startsWith('.') || refused.test(segment);
}

/**
 * Rule B's PATH pattern (relative to the media URL/root, no anchor), shared by Apache,
 * nginx and the publication-host profile. Captures: exactly the grammar's two (section
 * tipo, section id) — everything else is non-capturing, so Apache's `$1_$2` holds.
 *
 * A public quality `image/1.5MB` is `<type folder>/<quality>`, but the engine writes a
 * file at `<type folder><initial_media_path>/<quality><bucket>` (path.ts): a section
 * whose node declares `initial_media_path` puts its segments BETWEEN the two (RCY-219),
 * and Rule B anchored the quality right after the folder, so every published file of
 * such a section was a 404. Both gaps — before the quality and below it — admit any
 * number of crossable segments (ruleBSegment), so neither can reach a master tier, a
 * soft-delete dir or a hidden one, whatever an ontology or a bucket names. The gap
 * BEFORE the quality also refuses every name the engine writes AT the quality
 * position (qualityPositionNames): crossing `6MB/` there would let a bucket named
 * `1.5MB` stand in for the public tier and serve the private one (review of RCY-219).
 */
/** The quality names (first segment after the folder) the public list holds under `folder`. */
function publicQualityNamesIn(qualities: readonly string[], folder: string): string[] {
	return qualities
		.map((quality) => quality.split('/'))
		.filter(([head, name]) => head === folder && name !== undefined && name !== '')
		.map(([, name]) => name as string);
}

export function ruleBPathPattern(qualities: readonly string[]): string {
	const segment = ruleBSegment();
	const alternation = qualities
		.map((quality) => {
			const [folder = '', ...rest] = quality.split('/');
			const leading = ruleBSegment([
				...qualityPositionNames(folder),
				...publicQualityNamesIn(qualities, folder),
			]);
			return `${escapeRegexLiteral(folder)}/(?:${leading})*${escapeRegexLiteral(rest.join('/'))}`;
		})
		.join('|');
	return `(?:${alternation})/(?:${segment})*${MEDIA_FILENAME_GRAMMAR}`;
}

/**
 * Rule B as Apache lines: the publication-marker RewriteCond and the RewriteRule it
 * belongs to. Shared by the work profile (buildHtaccess) and the publication-host
 * profile (publication_host_rules.ts), so the pattern the two gates stat can never drift.
 *
 * (!) $1_$2, NOT %1_%2 — the captures of the RewriteRule that FOLLOWS the condition.
 * The two lines must stay adjacent.
 */
export function ruleBApacheLines(root: string, qualities: readonly string[]): string[] {
	return [
		'',
		'# 2. Rule B: public quality folders, gated by the publication marker the',
		'#    diffusion engine maintains. The file name identifies the record:',
		'#    ...{component_tipo}_{section_tipo}_{section_id}[_lg-xxx].ext',
		`RewriteCond "${root}/.publication/pub/$1_$2" -f`,
		`RewriteRule ^${ruleBPathPattern(qualities)} - [L]`,
	];
}

/**
 * The Apache gate: the full text of <media>/.htaccess. PURE.
 *
 * Stage order is the whole design:
 *   0. the marker store itself is never served;
 *   1. rule A — a valid auth cookie whose value exists as a marker → allow everything;
 *   2. rule B — (publication mode) a public quality folder AND a pub/ marker for the
 *      record the FILENAME identifies → allow;
 *   3. default deny, as 404.
 *
 * (!) The rewrite substitution is ALWAYS '-' and the query string is never touched, so
 * Range requests and the H.264 `?start=` clipping handler keep working.
 *
 * (!) Rule B's RewriteCond uses `$1_$2` — the captures of the RewriteRule that FOLLOWS
 * it — not `%1`, which would reference rule A's last RewriteCond capture. This was a
 * real, shipped bug. The RewriteRule must stay immediately after its RewriteCond.
 */
export function buildHtaccess(
	mode: RuleMode,
	qualities: string[] = [],
	addons: string[] = [],
): string {
	const root = trimEndChars(mediaRoot() ?? '', '/');

	const lines: string[] = [
		'# Dédalo media access control — GENERATED by src/core/media/protection.ts.',
		'# Do not edit: this file is overwritten whenever the configuration changes.',
		configHashLine(),
		'',
		htaccessHardeningBlock(),
	];

	// 'off': hardening only. Used when an admin disables protection, so the previously
	// generated deny rules do not linger and keep denying.
	if (mode === 'off') {
		return sealRuleText(lines.join('\n'));
	}

	lines.push(
		'<IfModule mod_rewrite.c>',
		'RewriteEngine On',
		'',
		'# 0. The marker store itself is never served.',
		'RewriteRule (^|/)\\.publication(/|$) - [R=404,L]',
		'',
		'# 1. Rule A: logged-in Dédalo users. Fixed cookie name; the per-session value',
		'#    must exist as an auth marker (laid at login, unlinked when the session ends).',
		`RewriteCond %{HTTP_COOKIE} (?:^|;\\s*)${MEDIA_AUTH_COOKIE}=([a-f0-9]{128}) [NC]`,
		`RewriteCond "${root}/.publication/auth/%1" -f`,
		'RewriteRule ^ - [L]',
	);

	if (mode === 'publication' && qualities.length > 0) {
		lines.push(...ruleBApacheLines(root, qualities));
	}

	if (addons.length > 0) {
		// The rule after the addons takes any RewriteCond they leave open (Apache hands one
		// to the NEXT rule, whatever stands between): the deny below has no condition,
		// whatever the set holds. The grammar refuses such a set too (danglingCondRefusal).
		lines.push(
			'',
			'# MEDIA_HTACCESS_ADDONS (from config)',
			...addons,
			'',
			ADDONS_END_LINE,
			'RewriteRule ^ -',
		);
	}

	lines.push(
		'',
		'# 3. Default deny: 404 hides the existence of unpublished media.',
		'RewriteRule ^ - [R=404,L]',
		'</IfModule>',
		'',
	);

	return sealRuleText(lines.join('\n'));
}

/**
 * The nginx gate: an include-able server{}-context block. PURE.
 *
 * (!) THE TS URL/ROOT SPLIT. PHP hardcoded `/media/` and `$document_root/media/…`.
 * Here the media URL is `/dedalo/<mediaDir>` (config.mediaDir; see
 * resolve/environment.ts DEDALO_MEDIA_URL) and the filesystem root is MEDIA_PATH,
 * which is INDEPENDENT of it. A block copied from the PHP sample would match nothing
 * and enforce nothing while looking perfectly correct — so both are interpolated here.
 *
 * (!) ONE OUTER `^~` LOCATION, everything NESTED (RCX-096, 2026-12-11). Rule A used to
 * be a plain prefix `location <url>/ {…}` beside a sibling Rule B regex, on the reasoning
 * that a `^~` there skips the sibling regex. True of a SIBLING — and the plain prefix
 * lost to ANY server-level regex location: an operator's `location ~* \.(jpg|mp4)$
 * { expires 30d; }` took every media request and served masters and unpublished files
 * from the server root, the gate never consulted. Nested regex locations ARE evaluated
 * under a `^~` (the publication-host profile measured it first, nginx 1.31), so the
 * hardening, the served-tree allowlist and Rule B nest inside, in that order, and Rule A
 * is the outer location's own default.
 *
 * The `map` that sanitizes the cookie to hex-only belongs in the http{} context, so it
 * cannot live inside this server{} block: it is emitted as a separate file by
 * writeRuleFiles() and must be included in http{}. Without it $dedalo_auth_key is empty
 * and rule A fails closed for everyone.
 */
export function buildNginxConf(mode: RuleMode, qualities: string[] = []): string {
	const root = trimEndChars(mediaRoot() ?? '', '/');
	const url = `/dedalo/${config.mediaDir}`;
	const nest = (line: string): string => (line === '' ? '' : `\t${line}`);

	const lines: string[] = [
		'# Dédalo media access control — GENERATED by src/core/media/protection.ts.',
		'# Do not edit: this file is overwritten whenever the configuration changes.',
		configHashLine(),
		'#',
		"# WIRING (two includes of ROOT'S COPIES — nginx requires it, a `map` is http{}-only):",
		'#   http   { include /etc/nginx/dedalo/<instance>/media_protection_map.conf; }',
		'#   server { include /etc/nginx/dedalo/<instance>/media_protection.conf;     }',
		'# Omit the map and nginx REFUSES TO START ("unknown $dedalo_auth_key") — loud,',
		'# which is the intent: a half-wired gate must never boot half-open.',
		'#',
		"# (!) REFRESH REQUIRED. The site includes ROOT'S COPY of this file, never this one:",
		'# after a mode change, refresh the copy as root with dedalo-media-rules.sh (it tests',
		'# and reloads nginx) or the OLD rules keep serving. The command is in',
		'# docs/install/production.md, "Changing the media access mode". The nginx container of',
		'# the full Docker stack does it by itself. A site that includes this file directly needs',
		"# `nginx -t && nginx -s reload`. A new session's cookie VALUE needs none of it: that",
		'# is why the cookie NAME is fixed.',
		'#',
		'# Operational notes:',
		'#  - Do NOT enable open_file_cache on these locations (or keep open_file_cache_valid',
		'#    <= 2s): it caches stat() results and delays an unpublish taking effect.',
		'#  - On NFS/shared storage the marker stat() honors the attribute cache, so an',
		'#    unpublish can lag a few seconds across web-farm hosts.',
		'#  - Behind a CDN, PURGE the record media paths on unpublish (especially .vtt',
		'#    subtitles): the origin denies immediately, downstream caches do not.',
		'',
		'# ONE outer `^~` prefix: no server-level regex location (a static-asset rule, a',
		'# php handler) can take a media request away from this gate. Regex locations',
		'# NESTED here are still evaluated, in order — the hardening, then Rule B.',
		`location ^~ ${url}/ {`,
		'\t# The files, from MEDIA_PATH itself: the site needs no `root` that ends at it.',
		`\talias "${root}/";`,
		...nginxHardeningLocations(url).map(nest),
	];

	if (mode === 'publication' && qualities.length > 0) {
		lines.push(
			'\t# 2. Rule B: public quality folders. Allowed when the publication marker exists',
			'\t#    OR the logged-in auth cookie is valid. The file name identifies the record.',
			// The regex MUST be double-quoted. nginx's CONFIG lexer (not its regex engine)
			// treats `{` and `}` as block delimiters, so an unquoted pattern containing the
			// grammar's `{2,12}` repetition quantifier is truncated mid-token and nginx
			// REFUSES TO START ("pcre2_compile() failed: missing closing parenthesis").
			// Verified against nginx 1.31.2 — publication mode was unusable without this.
			`\tlocation ~ "^${escapeRegexLiteral(url)}/${nginxNamedRuleB(qualities)}" {`,
			'\t\tset $dd_pass 0;',
			`\t\tif (-f ${root}/.publication/auth/$dedalo_auth_key) { set $dd_pass 1; }`,
			`\t\tif (-f ${root}/.publication/pub/\${dd_s}_\${dd_i})   { set $dd_pass 1; }`,
			'\t\tif ($dd_pass = 0) { return 404; }',
			...nginxSvgHeaderLines().map(nest),
			"\t\tmp4;   # ngx_http_mp4_module: '?start='/'?end=' clipping (no-op for non-mp4)",
			'\t}',
			'',
		);
	}

	if (mode === 'off') {
		lines.push(
			'\t# Protection is OFF: no ACCESS gate. The hardening above and the MEDIA-03',
			'\t# response headers below still apply — "off" means no per-record authorization,',
			'\t# never "serve uploaded documents inline with no CSP" nor the staging tree.',
		);
	} else {
		lines.push(
			'\t# 1. Rule A, the outer default: everything else is for logged-in users only.',
			`\tif (!-f ${root}/.publication/auth/$dedalo_auth_key) { return 404; }`,
		);
	}
	lines.push(...nginxSvgHeaderLines(), "\tmp4;   # '?start='/'?end=' clipping", '}', '');

	return sealRuleText(lines.join('\n'));
}

/** Rule B's path pattern with nginx's NAMED captures (see nginxNamedGrammar). */
export function nginxNamedRuleB(qualities: readonly string[]): string {
	return ruleBPathPattern(qualities).replace(MEDIA_FILENAME_GRAMMAR, nginxNamedGrammar());
}

/**
 * The always-on nginx hardening locations: rule 0 (marker store), SEC-088 (scripts),
 * MEDIA-03 (active documents), working files, the served tree (type folders only, no
 * `deleted/` — nginxServedTreeLocations). ONE builder for BOTH profiles — the work conf
 * (buildNginxConf) and the publication-host include (publication_host_rules.ts) — so an
 * extension added here reaches both; the tripwire pins both outputs to this function.
 * Regex locations match in order, so these must precede every byte-serving location.
 */
export function nginxHardeningLocations(url: string): string[] {
	const escaped = escapeRegexLiteral(url);
	return [
		'# 0. The marker store itself is never served. `^~` beats every regex below.',
		`location ^~ ${url}/.publication/ { deny all; return 404; }`,
		'',
		// SEC-088. Emitted in EVERY mode, including 'off' — this is NOT part of the access
		// gate. The media root is full of user-uploaded files; a server with PHP-FPM wired
		// would otherwise happily execute an uploaded .php. Regex locations match in order,
		// so this must precede rule B.
		'# SEC-088: never serve or execute scripts under the media root (uploaded files!).',
		`location ~* ^${escaped}/.+\\.(${MEDIA_SCRIPT_DENY_PATTERN})$ {`,
		'\tdeny all;',
		'\treturn 404;',
		'}',
		'',
		// The Apache twin of this lives in htaccessHardeningBlock(); the three-surface
		// lockstep gate compares them, so a deny added to one and forgotten in the other
		// is red rather than a quiet asymmetry between two installs of the same version.
		'# MEDIA-03: active-document extensions no media model accepts are never served.',
		`location ~* ^${escaped}/.+\\.(${MEDIA_ACTIVE_DOCUMENT_EXTENSIONS.join('|')})$ {`,
		'\tdeny all;',
		'\treturn 404;',
		'}',
		'',
		// Apache twin: the working-file rewrite in htaccessHardeningBlock(). Without it a
		// published record's grammar-valid `.tmp`/`.csv` passed Rule B and was served.
		'# Working files (soft-deleted, temp, import, CSV) are never served, to anyone.',
		`location ~* ^${escaped}/.+\\.(${MEDIA_WORKING_FILE_EXTENSIONS.join('|')})$ {`,
		'\tdeny all;',
		'\treturn 404;',
		'}',
		'',
		...nginxServedTreeLocations(url),
	];
}

/**
 * The filename grammar with NAMED captures, for nginx.
 *
 * Named captures are MANDATORY here, not cosmetic: the `if (-f …)` directives inside the
 * location run their own regex, which resets nginx's numeric captures ($1…$9). A rule
 * built on $1/$2 would silently stat `pub/_` for every request and deny everything.
 * Derived from the ONE grammar constant so the two can never drift.
 */
export function nginxNamedGrammar(): string {
	return MEDIA_FILENAME_GRAMMAR.replace('([a-z0-9]+)', '(?<dd_s>[a-z0-9]+)').replace(
		'([0-9]+)',
		'(?<dd_i>[0-9]+)',
	);
}

/**
 * The http{}-context companion. Two jobs, both of which a `map` can do and a `server{}`
 * block cannot:
 *
 *  1. sanitize the auth cookie to hex-only BEFORE it is ever used in a filesystem path;
 *  2. MEDIA-03: classify the request URI into one of the three SVG populations, so the
 *     byte-serving locations can emit the right headers with ONE `add_header` line each
 *     instead of a new regex location — a new location would shadow rule B and take the
 *     publication marker gate with it. An empty map value makes nginx omit the header.
 *
 * (!) NOT STATIC ANY MORE. Until 2026-08-24 this file was written only when ABSENT (it
 * carried no config hash, because the cookie name never changes). Adding variables here
 * while the server block starts referencing them would mean every EXISTING install keeps
 * its old map, and nginx then refuses to reload with `unknown "dd_svg_csp" variable` —
 * the media gate down, on upgrade, everywhere. So it now carries its own `# config-hash:`
 * and is rewritten on drift like the other two artifacts. Bump TEMPLATE_VERSION when its
 * text changes, or installs whose other inputs are unchanged never regenerate it.
 */
export function buildNginxMap(): string {
	const hash = nginxMapConfigHash();
	return [
		'# Dédalo media access control — GENERATED by src/core/media/protection.ts.',
		'# Include this in the http{} context (a map cannot live inside server{}).',
		`# config-hash: ${hash}`,
		'# It sanitizes the auth cookie to hex-only before it is used in a file path,',
		'# and classifies the URI for the MEDIA-03 response headers.',
		`map $cookie_${MEDIA_AUTH_COOKIE} $dedalo_auth_key {`,
		'\t"~^(?<h>[a-f0-9]{128})$"  $h;',
		'\tdefault                   "_invalid_";',
		'}',
		'',
		'# MEDIA-03: the ENVELOPE pattern must come FIRST — nginx map regexes are tested in',
		'# order and an envelope is also an `.svg`. Getting this order wrong sends every',
		'# server-generated envelope down the attachment branch and blanks the edit view.',
		'map $uri $dedalo_svg_disposition {',
		`\t"~*${imageEnvelopePcre()}"  "";`,
		`\t"~*${svgQuarantinePcre()}"  "${SVG_QUARANTINE_DISPOSITION}";`,
		'\tdefault                    "";',
		'}',
		'',
		'map $uri $dedalo_svg_csp {',
		`\t"~*${imageEnvelopePcre()}"  "${SVG_ENVELOPE_CSP}";`,
		`\t"~*${svgQuarantinePcre()}"  "${SVG_QUARANTINE_CSP}";`,
		'\tdefault                    "";',
		'}',
		'',
	].join('\n');
}

/**
 * The MEDIA-03 response headers, for one nginx location. Emitted in EVERY byte-serving
 * location and in every mode — `add_header` does NOT inherit into a location that
 * declares any add_header of its own, so there is no server-level shortcut here; each
 * location must carry the full set or it silently serves bare.
 */
export function nginxSvgHeaderLines(): string[] {
	return [
		`\tadd_header X-Content-Type-Options "${MEDIA_NOSNIFF}" always;`,
		'\tadd_header Content-Disposition $dedalo_svg_disposition always;',
		'\tadd_header Content-Security-Policy $dedalo_svg_csp always;',
	];
}

/** Escape a literal for embedding in an Apache/nginx regex (quality folders carry '.'
 * and '/', e.g. 'image/1.5MB' — an unescaped '.' would match any character). */
export function escapeRegexLiteral(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// The generated artifacts on disk
// ---------------------------------------------------------------------------

/** Absolute paths of the three generated files (null when the media root is unset). */
export function ruleFilePaths(): { htaccess: string; nginx: string; nginxMap: string } | null {
	const root = mediaRoot();
	if (root === null) return null;
	return {
		htaccess: join(root, '.htaccess'),
		nginx: join(root, 'dedalo_media_protection.nginx.conf'),
		nginxMap: join(root, 'dedalo_media_protection_map.nginx.conf'),
	};
}

/** The rule mode the generated files carry for a resolved access mode: `false` is 'off'. */
function ruleModeOf(mode: MediaAccessMode): RuleMode {
	return mode === false ? 'off' : mode;
}

interface RuleArtifact {
	readonly path: string;
	readonly text: string;
}

/**
 * The three generated artifacts for `mode`, each carrying the hash of its OWN text
 * (sealRuleText): MEDIA_HTACCESS_ADDONS is Apache syntax and reaches the .htaccess only,
 * so an addon never makes the nginx file look out of date. 'off' carries no addons and
 * no qualities: its template emits neither.
 */
function ruleArtifacts(
	paths: { htaccess: string; nginx: string; nginxMap: string },
	mode: RuleMode,
): RuleArtifact[] {
	const qualities = mode === 'publication' ? getPublicQualities() : [];
	const addons = mode === 'off' ? [] : validAddonLines();
	return [
		{ path: paths.htaccess, text: buildHtaccess(mode, qualities, addons) },
		{ path: paths.nginx, text: buildNginxConf(mode, qualities) },
		{ path: paths.nginxMap, text: buildNginxMap() },
	];
}

/**
 * Write the rule files when missing or when their content is no longer exactly what the
 * current configuration generates. Idempotent: on a normal login this reads three small
 * files, compares, and writes nothing.
 *
 * `modeOverride` is REQUIRED by the widget: after changing the mode, the caller cannot
 * re-resolve it, because `config` is a frozen module-level const evaluated once at import
 * (the .env layer is stale for the life of the process). Pass the new mode explicitly.
 *
 * EVERY MODE WRITES (2026-12-11, RCX-245). A resolved `false` writes the 'off' template
 * (hardening only) — it used to leave whatever was on disk alone, so an install whose
 * .env said "off" kept serving an older gate's rules, and one that never had a mode had
 * NO file: nothing for root to copy into the web server's own configuration, which is
 * where the rules are served from now (Apache: AllowOverride None + an Include of a
 * root-owned copy; nginx: the same, since RCX-087). The hardening block is not the
 * access gate and must hold in every mode.
 *
 * Throws on write failure: a gate that cannot be written is a misconfiguration the
 * operator MUST see (CONVENTIONS §1 — the default is fail-loud).
 */
export function writeRuleFiles(modeOverride?: RuleMode): boolean {
	const mode: RuleMode = modeOverride ?? ruleModeOf(resolveMediaAccessMode());

	// Nothing to write into — and nothing being served out of it either, so the absent
	// rules gate nothing. Reported as "not written", never as a throw; and not reported at
	// all with protection off (an install that turned it off gets no boot-time error line
	// about a tree whose gate it does not run).
	const unreachable = mediaTreeUnreachableReason();
	if (unreachable !== null) return unreachableTreeOutcome(mode, unreachable);

	const paths = ruleFilePaths();
	if (paths === null) return mode === 'off'; // media root unset — feature off

	const refused = addonRefusal();
	if (refused !== null && mode !== 'off') console.error(`[media_protection] ${refused}.`);
	writeRuleArtifacts(ruleArtifacts(paths, mode));
	return true;
}

/** writeRuleFiles on a tree it cannot reach: silent with protection off, else reported. */
function unreachableTreeOutcome(mode: RuleMode, unreachable: string): boolean {
	if (mode === 'off') return true;
	console.error(`[media_protection] media rule files not written: ${unreachable}.`);
	return false;
}

/**
 * Write each generated artifact unless the one on disk is already EXACTLY it.
 *
 * ATOMIC (RCX-103/RCY-039): temp sibling, fsync, rename. The previous
 * `writeFileSync(path)` truncated the live gate first, so ENOSPC/EIO/a crash mid-write
 * left an empty or partial .htaccess — an Apache directory with no RewriteRule serves
 * the whole media tree anonymously. Now a failed write leaves the previous gate in place
 * and throws.
 *
 * WHOLE-BODY idempotency: the guard compared a `# config-hash:` SUBSTRING, which sits on
 * line 3 — so a file truncated after its header (the failure above, from any earlier
 * writer) counted as current and was never repaired. Comparing the full expected text
 * repairs it on the next login.
 */
function writeRuleArtifacts(artifacts: readonly RuleArtifact[]): void {
	for (const artifact of artifacts) {
		if (existsSync(artifact.path) && readFileSync(artifact.path, 'utf8') === artifact.text) {
			continue;
		}
		writeAtomicallySync(artifact.path, (temp) => {
			const fd = openSync(temp, 'w', 0o644);
			try {
				// THE WHOLE TEXT (RCZ-213): writeSync may write fewer bytes (ENOSPC is the
				// case this writer exists for); writeAllSync loops, and the size is
				// checked before the rename installs it.
				const bytes = Buffer.from(artifact.text, 'utf8');
				writeAllSync(fd, bytes);
				fsyncSync(fd);
				if (fstatSync(fd).size !== bytes.byteLength) {
					throw new DedaloError('media.operation_failed', {
						message: `${temp}: short write (${fstatSync(fd).size} of ${bytes.byteLength} bytes)`,
					});
				}
			} finally {
				closeSync(fd);
			}
		});
	}
}

/**
 * The config-hash each nginx artifact must carry for the CURRENT config — the
 * server-scope rules and the map. The served-copy check (served_rule_copies.ts, RCX-087)
 * judges the root-owned copies nginx includes by these, as getRulesStatus judges the
 * engine's own files. With protection off the 'off' template is expected (the engine
 * writes it in every mode); `server` stays nullable for the copy checker's type.
 */
export function expectedNginxRuleHashes(): { server: string | null; map: string } {
	const mode = ruleModeOf(resolveMediaAccessMode());
	const qualities = mode === 'publication' ? getPublicQualities() : [];
	return { server: ruleTextHash(buildNginxConf(mode, qualities)), map: nginxMapConfigHash() };
}

/**
 * The config-hash the Apache rules must carry for the CURRENT config — what the
 * root-owned copy Apache Includes is judged by (served_rule_copies.ts, RCX-245).
 */
export function expectedApacheRuleHash(): string {
	const mode = ruleModeOf(resolveMediaAccessMode());
	const qualities = mode === 'publication' ? getPublicQualities() : [];
	return ruleTextHash(buildHtaccess(mode, qualities, mode === 'off' ? [] : validAddonLines()));
}

/** Read-only inspection of the generated files against the current config, for the
 * media_control widget. Never writes. `up_to_date` is a WHOLE-BODY compare with what
 * writeRuleFiles would write now (null only with the media root unset). A map of RULE
 * FILES only (the update's media_rules reconciler reads every entry as one): a refused
 * MEDIA_HTACCESS_ADDONS set is addonRefusal()'s answer. */
export function getRulesStatus(): {
	htaccess: RuleFileStatus;
	nginx: RuleFileStatus;
	nginx_map: RuleFileStatus;
} {
	const paths = ruleFilePaths();
	if (paths === null) {
		const unset: RuleFileStatus = { path: null, exists: false, up_to_date: null };
		return { htaccess: unset, nginx: unset, nginx_map: unset };
	}
	const [htaccess, nginx, map] = ruleArtifacts(paths, ruleModeOf(resolveMediaAccessMode())).map(
		(artifact): RuleFileStatus => {
			const exists = existsSync(artifact.path);
			return {
				path: artifact.path,
				exists,
				up_to_date: exists && readFileSync(artifact.path, 'utf8') === artifact.text,
			};
		},
	);
	return {
		htaccess: htaccess as RuleFileStatus,
		nginx: nginx as RuleFileStatus,
		nginx_map: map as RuleFileStatus,
	};
}

// ---------------------------------------------------------------------------
// Rule A: the auth cookie and its markers
// ---------------------------------------------------------------------------

/** A fresh cookie value: 128 lowercase hex chars (sha512 of CSPRNG bytes). */
export function mintAuthCookieValue(): string {
	return createHash('sha512').update(randomBytes(64)).digest('hex');
}

/**
 * Delete the retired day-global auth store, once, on the way past.
 *
 * A migrating install has `<private>/media_auth.json` on disk holding two INSTALL-WIDE
 * cookie values. Their markers are gone the moment the marker set becomes a projection
 * of the sessions table, so the file is dead — but a file full of credentials that is
 * dead and still on disk is exactly the kind of thing that gets restored from a backup
 * or copied to a new host years later. Renamed rather than unlinked (`.migrated`) so an
 * operator debugging an upgrade can still see what was there; best-effort, never fatal.
 */
export function retireLegacyAuthStore(): void {
	const path = authStorePath();
	if (!existsSync(path)) return;
	try {
		renameSync(path, `${path}.migrated`);
		console.warn(
			`[media_protection] the day-global media auth store is retired — the media credential is now per SESSION, so logout and password reset actually revoke it. Moved ${path} to ${path}.migrated; holders of the old cookie are re-issued on their next authenticated request.`,
		);
	} catch (error) {
		console.error(`[media_protection] could not retire the legacy auth store ${path}:`, error);
	}
}

/**
 * Mirror the valid cookie values (the live sessions' keys) as zero-byte marker files: the
 * web server authorizes rule A with `-f auth/{cookie_value}`. Any OTHER file in the dir
 * is removed — that is what expires the credential of a session that has ended.
 *
 * Called by `reconcileAuthMarkers` (login and the hourly session sweeper), so the store
 * self-heals after a redeploy or a wiped media dir without anyone having to notice.
 *
 * The marker files hold no content: THE FILENAME IS THE CREDENTIAL. Values are therefore
 * validated as strict sha512 hex before they can reach the disk (path traversal).
 */
export function syncAuthMarkers(
	values: string[],
	reapGraceMs = 0,
	ownership: MarkerOwnership | null = null,
): string[] {
	// Same as layAuthMarker: an absent tree is not an unprotected tree, and this runs from
	// the hourly session sweeper — which must not start throwing because a disk was
	// unplugged.
	const unreachable = mediaTreeUnreachableReason();
	if (unreachable !== null) {
		console.error(`[media_protection] auth markers not reconciled: ${unreachable}.`);
		return [];
	}
	const dir = authMarkerDir();
	if (dir === null) return []; // media root unset — feature off

	mkdirSync(dir, { recursive: true, mode: AUTH_MARKER_DIR_MODE });
	const keep = layValidMarkers(dir, values, ownership?.self ?? registeredMarkerOwner);

	rotateAuthMarkers(dir, keep, reapGraceMs, ownership);
	return settledIssuedKeys(dir, keep, ownership);
}

/**
 * Rotation: drop markers for values that are no longer valid — of THIS store only, or
 * old enough to be nobody's (RCY-114, markerMinAgeMs).
 */
function rotateAuthMarkers(
	dir: string,
	keep: ReadonlySet<string>,
	reapGraceMs: number,
	ownership: MarkerOwnership | null,
): void {
	for (const entry of readdirSync(dir)) {
		if (keep.has(entry)) continue;
		const minAgeMs = markerMinAgeMs(dir, entry, reapGraceMs, ownership);
		if (minAgeMs !== null) dropRotatedMarker(join(dir, entry), Date.now() - minAgeMs, minAgeMs);
	}
}

/**
 * WHOSE MARKERS A RECONCILE MAY COLLECT (RCY-114). The marker dir is in the MEDIA ROOT,
 * shared by every instance serving that tree (engineering/PRODUCTION.md §8.1), while the
 * live set is ONE store's. `issued`: the keys this store minted (session_store's
 * media_key_ledger) — collected after the login grace, as before. Any other marker is
 * another instance's, or a legacy / dead-instance orphan: collected only once it is
 * older than any session can live (`foreignMinAgeMs`; null = never here).
 */
export interface MarkerOwnership {
	readonly issued: ReadonlySet<string>;
	readonly foreignMinAgeMs: number | null;
	/**
	 * Keys of LIVE sessions this pass must not honour (RCY-420 / E7: a non-root session
	 * under maintenance) — unlinked at once, no login grace: the session row exists, so
	 * this is a revocation, never a login in flight. Absent = none.
	 */
	readonly withheld?: ReadonlySet<string>;
	/**
	 * THIS instance (RCZ-261): a marker whose content names this instance is collected
	 * after the login grace whatever STORE laid it — a replaced or restored store reaps
	 * its own instance's orphans. Absent = the registered owner (session_store).
	 */
	readonly self?: MarkerOwner | null;
}

/**
 * The owner the session store registered at open (RCZ-261) — what every marker this
 * process lays records. Null until then (or when the instance id is unusable): markers
 * are laid ownerless, the pre-RCZ-261 behaviour.
 */
let registeredMarkerOwner: MarkerOwner | null = null;

/**
 * Create `marker` if absent and make its content `text` — through ONE descriptor
 * (create-if-absent, never a check-then-write on the path). The file EXISTS from the
 * open on, so the credential never blinks while the owner line is rewritten; an
 * unchanged marker is not written at all (its mtime, the reconcile's age, stays).
 */
export function stampMarker(marker: string, text: string): void {
	const fd = openMarkerForStamp(marker);
	try {
		// OWNERLESS (no registered owner): create only — never wipe a line another
		// writer put there (CodeQL #9413/#9503: a racing writer's content survives).
		if (text === '') return;
		const wanted = Buffer.from(text, 'utf8');
		if (markerHolds(fd, wanted)) return;
		ftruncateSync(fd, 0); // rewritten IN PLACE: same inode, a reader never sees it vanish
		writeAllSync(fd, wanted);
	} finally {
		closeSync(fd);
	}
}

/** Whether the open marker already holds exactly `wanted` (a re-stamp writes nothing). */
function markerHolds(fd: number, wanted: Buffer): boolean {
	const size = fstatSync(fd).size;
	if (size !== wanted.length) return false;
	const held = Buffer.alloc(size);
	return readSync(fd, held, 0, size, 0) === size && held.equals(wanted);
}

/** O_RDWR | O_CREAT | O_APPEND ('a+'), never through a symlink. */
const MARKER_STAMP_FLAGS =
	fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW;

/**
 * Open a marker to stamp it — a REGULAR file only (review-6 of RCZ-261). A symlink (the
 * open refuses it: ELOOP) or a FIFO / socket at a marker's name is not ours to write
 * through: the entry is unlinked (logged) and a regular marker created in its place, so a
 * stamp never truncates or writes a file outside auth/.
 */
const NOT_A_MARKER_CODES: ReadonlySet<string> = new Set(['ELOOP', 'ENXIO', 'EOPNOTSUPP']);

function openMarkerForStamp(marker: string): number {
	const first = openRegularMarker(marker, false);
	if (first !== null) return first;
	console.warn(`[media protection] ${marker} is not a regular file — replaced`);
	unlinkSync(marker);
	const second = openRegularMarker(marker, true);
	if (second !== null) return second;
	throw new DedaloError('media.invalid_path', {
		message: `stampMarker: ${marker} is not a regular file`,
	});
}

/**
 * One open of a marker to stamp: the fd of a REGULAR file, or null when the entry is
 * not one (closed again). ELOOP (a symlink, O_NOFOLLOW) and ENXIO / EOPNOTSUPP (a socket,
 * Linux / macOS) are "not one" on the first try; `strict` (the retry) rethrows every error.
 */
function openRegularMarker(marker: string, strict: boolean): number | null {
	let fd: number;
	try {
		fd = openSync(marker, MARKER_STAMP_FLAGS, 0o666);
	} catch (error) {
		const code = String((error as NodeJS.ErrnoException).code);
		if (strict || !NOT_A_MARKER_CODES.has(code)) throw error;
		return null;
	}
	if (fstatSync(fd).isFile()) return fd;
	closeSync(fd);
	return null;
}

/**
 * The instance id kept at `sidecar` (RCZ-261): `<uuid> <the sidecar's own absolute path>`.
 * Minted when absent, and RE-minted when the line is not one or names another path — a
 * private dir copied to build a SECOND instance (a clone at another path) must not share
 * the first one's identity, or each would reap the other's live markers. A fresh id is
 * always fail-safe: it only turns the old id's markers foreign (they wait out the session
 * cap). The same path on two machines (a copied container volume) cannot be told apart
 * here — the docs say to delete the sidecar when cloning.
 *
 * Null — markers then stay ownerless, the pre-RCZ-261 behaviour — when the sidecar cannot
 * be written: logged, never thrown (the session store opens at import; an identity problem
 * must not stop logins).
 */
export function readOrCreateInstanceId(sidecar: string): string | null {
	const at = resolve(sidecar);
	const held = instanceIdHeldAt(at);
	if (held !== null) return held;
	const id = crypto.randomUUID();
	try {
		writeAtomicallySync(at, (temp) => {
			writeFileSync(temp, `${id} ${at}\n`, { flag: 'wx', mode: 0o600 });
		});
		return id;
	} catch (error) {
		console.error(
			`[media_protection] instance id not written at ${at}: ${(error as Error).message} — media auth markers stay ownerless`,
		);
		return null;
	}
}

/** The id the sidecar at `at` holds FOR `at`; null when absent, garbage or another path's. */
function instanceIdHeldAt(at: string): string | null {
	let line: string;
	try {
		line = readBounded(at, INSTANCE_SIDECAR_MAX_BYTES).trimEnd();
	} catch {
		return null;
	}
	const space = line.indexOf(' ');
	const id = line.slice(0, space);
	return space > 0 && INSTANCE_ID_REGEX.test(id) && line.slice(space + 1) === at ? id : null;
}

/** A sidecar is one id and one absolute path (PATH_MAX 4096 on Linux). */
const INSTANCE_SIDECAR_MAX_BYTES = 4200;

/** Called once by session_store at open: whose markers this process lays and reaps. */
export function registerMarkerOwner(owner: MarkerOwner | null): void {
	registeredMarkerOwner = owner;
}

/** The owner markers laid now record. */
export function currentMarkerOwner(): MarkerOwner | null {
	return registeredMarkerOwner;
}

/** The age a not-live marker must reach before this pass unlinks it; null = never. */
function markerMinAgeMs(
	dir: string,
	entry: string,
	reapGraceMs: number,
	ownership: MarkerOwnership | null,
): number | null {
	if (ownership === null) return reapGraceMs;
	if (ownership.withheld?.has(entry) === true) return 0;
	if (ownership.issued.has(entry)) return reapGraceMs;
	return isThisInstances(join(dir, entry), ownership.self ?? registeredMarkerOwner)
		? reapGraceMs
		: ownership.foreignMinAgeMs;
}

/** Does the marker record THIS instance as its owner (any store)? */
function isThisInstances(marker: string, self: MarkerOwner | null): boolean {
	if (self === null) return false;
	return readMarkerOwner(marker)?.instanceId === self.instanceId;
}

/** The issued, not-live keys whose marker is gone after the pass — the ledger may forget them. */
function settledIssuedKeys(
	dir: string,
	keep: ReadonlySet<string>,
	ownership: MarkerOwnership | null,
): string[] {
	if (ownership === null) return [];
	return [...ownership.issued].filter((key) => !keep.has(key) && !existsSync(join(dir, key)));
}

/**
 * Lay a marker for every VALID value and answer the set that must survive the
 * rotation below.
 *
 * Split out of syncAuthMarkers (2026-09-21) for the complexity ratchet. It is also
 * where the shape check belongs: a value that is not sha512 hex never becomes a
 * filename, and it never enters `keep` either — so a malformed value cannot
 * protect a marker from rotation by being passed in.
 */
function layValidMarkers(dir: string, values: string[], owner: MarkerOwner | null): Set<string> {
	const keep = new Set<string>();
	for (const value of values) {
		if (typeof value !== 'string' || !COOKIE_VALUE_REGEX.test(value)) {
			console.error('[media_protection] refused invalid auth cookie value (expected sha512 hex)');
			continue;
		}
		keep.add(value);
		// ONE descriptor (CodeQL #9503): create-if-absent, no window between an existence
		// check and the write; a live key of this store is (re)stamped as this owner's.
		stampMarker(join(dir, value), markerOwnerText(owner));
	}
	return keep;
}

/**
 * Unlink ONE rotated-out marker, unless it is a LOGIN IN FLIGHT.
 *
 * `login()` lays this session's marker BEFORE it inserts the session row (protection
 * must fail loud before there is a session to orphan), and between the two it awaits a
 * database round-trip. A reconcile landing in that window sees a marker no live session
 * claims and would unlink it — the user finishes authenticating and every media file
 * 404s until the next login, with nothing in any log to explain it. `reapGraceMs` is
 * that window: a marker younger than it is left alone, and the next pass collects it if
 * it really was an orphan.
 *
 * A REAL revocation never comes through here — it is `dropAuthMarker`, by value, with no
 * age test at all — so the grace can delay collection but can never keep a revoked
 * credential alive.
 */
function dropRotatedMarker(marker: string, youngerThan: number, reapGraceMs: number): void {
	try {
		const stat = statSync(marker);
		if (!stat.isFile()) return;
		if (reapGraceMs > 0 && stat.mtimeMs > youngerThan) return;
		unlinkSync(marker);
	} catch {
		// Raced with another login's rotation — the file is already gone. Benign.
	}
}

/**
 * Bring the marker directory into agreement with the CURRENT set of live sessions.
 *
 * `syncAuthMarkers` already does the work — it lays what it is given and unlinks
 * everything else — so reconciliation is just "give it the live keys". Used when
 * protection is re-enabled from the widget (so editors who already hold a cookie keep
 * media access instead of 404ing until their next login) and to collect orphans: a
 * marker can outlive its row only if the process died between the DELETE and the
 * unlink, or if the session database was replaced underneath it. A replaced store's ledger
 * is empty, but each marker records its OWNER (RCZ-261, marker_owner.ts): one of THIS
 * instance is collected after the login grace whichever store laid it; another
 * instance's, and an ownerless legacy one, wait out SESSION_ABSOLUTE_TTL_SECONDS + 1 min.
 *
 * (!) NOT CALLED AT BOOT, deliberately. The session store is repointable
 * (DEDALO_SESSION_DB_PATH) while the media root is not: the update's smoke boot starts
 * the candidate tree with an EMPTY throwaway session store and the inherited MEDIA_PATH,
 * so a boot-time reconcile would unlink every live editor's marker on the production
 * tree — on every `bun run test:update` and every real update.
 *
 * TWO CALLERS, both holding the real session store: the operator's media_control widget,
 * and the hourly sweeper (`session_media.startExpiredSessionSweeper`, SEC-09) whose first
 * pass is delayed five minutes past boot for the same reason. Both run after a prune.
 *
 * Every reconcile carries `MARKER_REAP_GRACE_MS`, because the hourly one can now land
 * mid-login — see the rotation loop in `syncAuthMarkers` for why a marker younger than
 * the grace is a login in flight rather than an orphan.
 */
export function reconcileAuthMarkers(
	liveKeys: string[],
	ownership: MarkerOwnership,
	reapGraceMs = MARKER_REAP_GRACE_MS,
): string[] {
	return syncAuthMarkers(liveKeys, reapGraceMs, ownership);
}

/**
 * How young a marker must be for a reconcile to treat it as a login in flight rather
 * than an orphan. Sixty seconds is generous by three orders of magnitude for the one
 * database round-trip that sits between `layAuthMarker` and the session INSERT, and it
 * costs at most one extra hourly pass before a genuine orphan is collected. A constant,
 * not a config key: `../private/.env` is append-only, and a knob nobody would turn rots.
 */
export const MARKER_REAP_GRACE_MS = 60_000;

/**
 * Lay ONE session's marker without disturbing anyone else's.
 *
 * `syncAuthMarkers` cannot be used for this: it unlinks every marker it was not given,
 * which is correct for a reconcile and catastrophic for a login (it would log every
 * other editor out of the media tree). The value becomes a literal FILENAME, so it is
 * validated against the strict hex grammar first — that check is the path-traversal
 * guard, not a formality.
 */
export function layAuthMarker(
	value: string,
	owner: MarkerOwner | null = registeredMarkerOwner,
): void {
	// The tree is GONE (unmounted volume, dropped share): nothing is served out of it, so
	// no marker can be missing from a gate no request ever reaches. Degrade — a throw here
	// takes down the login door, and this also runs per session on the authenticated hot
	// path (server.ts sessionMediaKeyFor). FIRST, before any path is resolved.
	const unreachable = mediaTreeUnreachableReason();
	if (unreachable !== null) {
		console.error(
			`[media_protection] no media auth marker laid: ${unreachable}. The media tree is not being served, so nothing is exposed; media files 404 until it is back.`,
		);
		return;
	}
	const dir = authMarkerDir();
	if (dir === null) return; // media root unset — feature off
	if (!COOKIE_VALUE_REGEX.test(value)) {
		console.error('[media_protection] refused invalid auth cookie value (expected sha512 hex)');
		return;
	}
	mkdirSync(dir, { recursive: true, mode: AUTH_MARKER_DIR_MODE });
	// ONE descriptor (CodeQL #9413): create-if-absent; the content records the OWNER
	// (RCZ-261, marker_owner.ts) — the filename stays the credential.
	stampMarker(join(dir, value), markerOwnerText(owner));
}

/**
 * Revoke ONE session's media credential. This is the whole point of the per-session
 * design: logout and password reset can now actually take the cookie away, where before
 * the value was install-global and unlinking it would have locked out every other
 * editor — so nothing was unlinked, and a stolen cookie stayed valid for up to ~48h.
 */
export function dropAuthMarker(value: string): void {
	const dir = authMarkerDir();
	if (dir === null) return;
	if (!COOKIE_VALUE_REGEX.test(value)) return; // never build a path from an unvetted value
	try {
		unlinkSync(join(dir, value));
	} catch {
		// Already gone (a concurrent logout, a reconcile). Revocation is idempotent.
	}
}

/**
 * Mint this session's media credential and lay its marker. The login hook.
 *
 * Returns the cookie value the response must set, or null when protection is off or the
 * media root is unset under the fail-closed DEFAULT (a total no-op: no cookie, no
 * marker, no files). Replaces `initMediaAuthCookie`, whose value was one per INSTALL
 * per DAY.
 *
 * Throws on filesystem failure for a CONFIGURED mode (CONVENTIONS §1: fail-loud) — a
 * gate that cannot be written must not degrade into silently unprotected media. It runs
 * BEFORE createSession deliberately, so a throw leaves no orphan session behind.
 *
 * (!) The DEFAULT source degrades instead of throwing. An operator who wrote a mode and
 * no MEDIA_PATH has a misconfiguration and must be stopped; an install that configured
 * nothing and got the safe default has not made a mistake, and a security default that
 * makes login impossible is not a safe default.
 */
export function issueSessionMediaKey(): string | null {
	const { mode, source } = resolveMediaAccessModeDetail();
	if (mode === false) return null;
	// AN ABSENT TREE IS NOT AN UNPROTECTED TREE (mediaTreeUnreachableReason). Return no
	// cookie instead of throwing, because the caller is login() and a media volume that is
	// not mounted must not lock the archive's editors out of their DATA. Loud, so the
	// operator learns the volume is down. Before the `mediaRoot() === null` branch: this
	// is a CONFIGURED root that is merely not there, a different fault from an unset one.
	const treeGone = mediaTreeUnreachableReason();
	if (treeGone !== null) {
		console.error(
			`[media_protection] media protection is '${mode}' but ${treeGone}. No media cookie is issued and no rule files are written: the web server resolves this tree to nothing, so nothing is exposed. LOGIN PROCEEDS — media files 404 until the tree is back.`,
		);
		return null;
	}
	if (mediaRoot() === null) {
		if (source === 'default') {
			console.error(
				`[media_protection] media protection defaults to '${mode}' (fail-closed) but MEDIA_PATH is not configured, so no gate can be written and no media cookie is issued. This process serves no media tree — nothing is exposed. Configure MEDIA_PATH, or set DEDALO_MEDIA_ACCESS_MODE explicitly.`,
			);
			return null;
		}
		throw new Error(
			`[media_protection] DEDALO_MEDIA_ACCESS_MODE is '${mode}' but MEDIA_PATH is not configured — the gate cannot be written and media would be served unprotected.`,
		);
	}

	const value = mintAuthCookieValue();
	layAuthMarker(value);
	// Rule files are refreshed at LOGIN as well as at boot, because a fresh deploy or a
	// wiped media dir must not serve the tree unprotected until someone happens to
	// restart. Config-hash guarded, so this is normally two hash compares.
	writeRuleFiles();
	return value;
}

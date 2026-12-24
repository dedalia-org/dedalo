/**
 * THE WRITABLE ROOTS CHECK (owner ruling C32, 2026-11-13).
 *
 * A production instance's server unit runs `ProtectSystem=strict`: the whole
 * file system is read-only to the engine except the roots its drop-in lists in
 * `ReadWritePaths=` (src/core/install/host/systemd/render.ts writableRoots —
 * the install folder, the backup dir, the web root and the published client,
 * the socket dirs, the temp dirs). The installer writes that same list as a JSON
 * manifest beside the drop-in and names it in DEDALO_WRITABLE_ROOTS_MANIFEST.
 *
 * At boot, BEFORE any listener or writer, the engine reads the manifest and
 * checks every path it is configured to write against the roots. One outside →
 * the boot is REFUSED with NOT_INSTALLED_EXIT_CODE (78, EX_CONFIG — the class the
 * units never restart), one stderr line naming the path, the roots and the ROOT
 * command that re-renders the units from the install's plan. Why a refusal and
 * not a warning: under `strict` the path would fail at its FIRST WRITE — in the
 * middle of an upload, a backup or an export — with an EROFS nobody connects to a
 * `.env` edit; a refusal at boot names the cause while the operator is at the
 * keyboard. The remedy is the one that FIXES the cause (RCD-33): a re-render
 * renders the install's PLAN, never `.env`, so it is named only for a planned
 * place the units predate; a planned key moved in `.env` (MEDIA_PATH,
 * DEDALO_BACKUP_DIR, SERVER_UNIX_SOCKET — the manifest's `planned` map) is put
 * back (other storage is mounted at the planned place), any other path is moved
 * under a listed root. A path is judged as written, and the media root and its
 * type folders by their REAL place too (RDA-897): ProtectSystem= judges the
 * resolved path, so `<media>/av` linked to another volume passes the first
 * judgement and fails at its first write; the remedy is a mount there. A manifest that is named but unreadable or malformed refuses too
 * (fail closed: the unit SAYS there is one). Unset: no check — every installation
 * that is not a production systemd instance (docker, trial, developer).
 *
 * The paths it judges are the engine's configured writers: THE RUNTIME-PATH
 * CENSUS (src/core/install/runtime_paths.ts — read from env live, cycle-free:
 * it imports only src/config and leaf core modules), one list, there.
 * Gate: test/unit/install_state_boot.test.ts (writable roots; RCX-186 census legs).
 */

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { projectRoot, readEnv } from '../../config/env.ts';
import { NOT_INSTALLED_EXIT_CODE } from '../../config/install_state.ts';
import { unitsRefreshClause } from '../../config/units_refresh_command.ts';
import { isJsonObject } from '../concepts/guards.ts';
import { INSTANCE_PATTERN } from './instance_name.ts';
import { RUNTIME_PATH_CENSUS } from './runtime_paths.ts';

/** The `--instance` of a refusal that cannot tell the instance (the manifest unreadable): the operator's to give. */
const UNNAMED = '<i>';

/** The stamp of an instance built by hand, in its manifest and its drop-ins (docs/install/manual_install.md › host_units). */
export const MANUAL_STAMP = 'manual';

/** Where a hand-built instance's units come from: no install record exists, so the installer's verb refuses it. */
const MANUAL_REWRITE =
	'write its server drop-in and this manifest again from the Install by hand page of the release this instance runs (docs/install/manual_install.md#manual-host_units), then `systemctl daemon-reload`';

/**
 * The re-render clause for this manifest's instance — DERIVED, never the
 * manifest's own `refresh` (RCD-04): one rendered before 2026-11-28 names a
 * script inside the instance's tree, which its service user can rewrite.
 */
function refreshOf(manifest: Pick<WritableRootsManifest, 'instance'>): string {
	return unitsRefreshClause(INSTANCE_PATTERN.test(manifest.instance) ? manifest.instance : UNNAMED);
}

/** How root puts this manifest's units right, as one clause: the verb, or the manual page for a hand-built instance. */
function unitsRemedy(manifest: Pick<WritableRootsManifest, 'instance' | 'stamp'>): string {
	return manifest.stamp === MANUAL_STAMP
		? `this instance was installed by hand: as root, ${MANUAL_REWRITE}`
		: `re-render the units as root — ${refreshOf(manifest)}`;
}

/** The same clause when the manifest cannot be read: both kinds of instance, the operator knows which. */
const REFRESH_UNKNOWN = `re-render the units as root from the install's plan — ${unitsRefreshClause(UNNAMED)}; an instance installed by hand has no plan: ${MANUAL_REWRITE}`;

export const WRITABLE_ROOTS_MANIFEST_FORMAT = 1;

export interface WritableRootsManifest {
	format: number;
	instance: string;
	stamp: string;
	/** The roots the unit's ReadWritePaths= opened, absolute, as the installer derived them. */
	read_write_paths: string[];
	/**
	 * The ROOT command that re-renders the units (and this manifest), as the
	 * installer wrote it. INFORMATIONAL: the engine derives the command from
	 * `instance` (refreshOf) — a manifest older than RCD-04 names a script inside
	 * the instance's tree here.
	 */
	refresh: string;
	/**
	 * The places the install's PLAN fixes, by .env key (RCD-33): MEDIA_PATH,
	 * DEDALO_BACKUP_DIR, SERVER_UNIX_SOCKET. A re-render reads the plan, never
	 * `.env`, and the web server site, the backup units and the proxy follow the
	 * plan too — so a key moved away from its planned value is put BACK, not
	 * re-rendered. Empty on a manifest written before 2026-11-28 (no judgement).
	 */
	planned: Record<string, string>;
	/**
	 * The code-backup root the rollback and watchdog units are pinned to with
	 * `--backup-root` (RCX-070): the code update refuses a swap whose root is not
	 * it (code_update.ts supervisorBackupRootRefusal). Absent on a manifest
	 * rendered before 2026-11-30: the layout's root, the only one ever pinned.
	 */
	code_backup_root?: string;
}

/** The .env keys whose place the install's plan fixes (render.ts writableRootsManifest writes them). */
export const PLANNED_KEYS = ['MEDIA_PATH', 'DEDALO_BACKUP_DIR', 'SERVER_UNIX_SOCKET'] as const;
export type PlannedKey = (typeof PLANNED_KEYS)[number];

/** A configured path the engine writes under, with the name an operator knows it by. */
export interface ConfiguredWritablePath {
	label: string;
	path: string;
	/** The .env key when it is a planned one (PLANNED_KEYS), with its configured value, absolute. */
	key?: string;
	value?: string;
	/** The place, when `path` is where the symbolic link at that place leads (RDA-897). */
	linkedAt?: string;
}

/** Is `path` equal to `root` or below it? (`/` covers everything.) The installer's twin: render.ts pathUnderRoot. */
export function pathUnderRoot(path: string, root: string): boolean {
	if (root === '/') return true;
	return path === root || path.startsWith(`${root}/`);
}

/** The manifest's shape, or the reason it is not one. */
export function parseWritableRootsManifest(text: string): WritableRootsManifest | string {
	let parsed: Partial<WritableRootsManifest>;
	try {
		parsed = JSON.parse(text) as Partial<WritableRootsManifest>;
	} catch {
		return 'not JSON';
	}
	if (parsed === null || typeof parsed !== 'object') return 'not an object';
	if (parsed.format !== WRITABLE_ROOTS_MANIFEST_FORMAT)
		return `format ${String(parsed.format)}, expected ${WRITABLE_ROOTS_MANIFEST_FORMAT}`;
	if (typeof parsed.instance !== 'string' || parsed.instance === '') return 'no instance';
	if (typeof parsed.refresh !== 'string' || parsed.refresh === '') return 'no refresh command';
	if (
		!Array.isArray(parsed.read_write_paths) ||
		parsed.read_write_paths.length === 0 ||
		parsed.read_write_paths.some((root) => typeof root !== 'string' || !root.startsWith('/'))
	) {
		return 'read_write_paths is not a non-empty list of absolute paths';
	}
	const planned = parsePlanned(parsed.planned);
	if (planned === null) return 'planned is not a map of absolute paths';
	if (parsed.code_backup_root !== undefined && !isAbsolutePath(parsed.code_backup_root)) {
		return 'code_backup_root is not an absolute path';
	}
	return {
		format: parsed.format,
		instance: parsed.instance,
		stamp: typeof parsed.stamp === 'string' ? parsed.stamp : '',
		read_write_paths: parsed.read_write_paths,
		refresh: parsed.refresh,
		planned,
		...(parsed.code_backup_root === undefined ? {} : { code_backup_root: parsed.code_backup_root }),
	};
}

/** The manifest's `planned` map ({} when absent — a pre-RCD-33 manifest), or null when it is not one. */
function parsePlanned(value: unknown): Record<string, string> | null {
	if (value === undefined) return {};
	if (!isJsonObject(value)) return null;
	const entries = Object.entries(value);
	return entries.every(([, path]) => isAbsolutePath(path))
		? Object.fromEntries(entries as [string, string][])
		: null;
}

function isAbsolutePath(value: unknown): value is string {
	return typeof value === 'string' && value.startsWith('/');
}

/** Every configured path that lies under NO root, as `<label> <path>`. */
export function writableRootsViolations(
	roots: readonly string[],
	paths: readonly ConfiguredWritablePath[],
): string[] {
	return outsideEveryRoot(roots, paths).map(({ label, path }) => `${label} ${path}`);
}

/** The configured paths under NO root. */
function outsideEveryRoot(
	roots: readonly string[],
	paths: readonly ConfiguredWritablePath[],
): ConfiguredWritablePath[] {
	return paths.filter(({ path }) => !roots.some((root) => pathUnderRoot(path, root)));
}

/**
 * The paths THIS engine writes — absolute, deduplicated. THE RUNTIME-PATH
 * CENSUS (src/core/install/runtime_paths.ts RUNTIME_PATH_CENSUS) is the list
 * (RCX-186: a hand list here missed most of it — the media process dir, the
 * state file, the code backup root, the file-format publication root… — so a
 * key aimed outside the roots passed the boot and met EROFS at its first
 * write): every entry the census does not exempt (`bootCheck`) is judged, its
 * label its .env key (or census id). Plus the two writers no key moves: the
 * instance dir the code update swaps the tree inside, and the temp dir.
 * A PLANNED key (PLANNED_KEYS) carries its configured value, for the remedy.
 */
export function configuredWritablePaths(): ConfiguredWritablePath[] {
	const entries: { label: string; path: string | null; key?: string; value?: string }[] = [];
	for (const entry of RUNTIME_PATH_CENSUS) {
		const check = entry.bootCheck;
		if (typeof check === 'object' && 'exempt' in check) continue;
		const raw = typeof check === 'object' ? check.path() : entry.resolve();
		if (raw === null || raw.trim() === '') continue;
		const name = entry.envKey ?? entry.id;
		const label = check === 'directory' ? `${name} (its directory)` : name;
		const path = check === 'directory' ? dirname(resolve(raw)) : raw;
		const planned = (PLANNED_KEYS as readonly string[]).includes(name);
		entries.push(planned ? { label, path, key: name, value: resolve(raw) } : { label, path });
	}
	entries.push(
		{
			label: 'the instance directory (the code update renames the tree inside it)',
			path: dirname(projectRoot),
		},
		{ label: 'the temp directory', path: tmpdir() },
	);
	const seen = new Set<string>();
	const paths: ConfiguredWritablePath[] = [];
	for (const { label, path: value, key, value: keyed } of entries) {
		if (value === null) continue;
		const path = resolve(value);
		if (seen.has(path)) continue;
		seen.add(path);
		paths.push(key === undefined ? { label, path } : { label, path, key, value: keyed });
	}
	return paths;
}

/** Where a path really is (every symbolic link resolved), or null when nothing answers there. */
function realPlace(path: string): string | null {
	try {
		return realpathSync(path);
	} catch {
		// swallow:probe nothing exists there yet, or it cannot be read: its own writer reports that
		return null;
	}
}

/** The entries directly under `directory` that are symbolic links to a directory; null when it cannot be listed. */
function linkedDirectories(directory: string): string[] | null {
	try {
		return readdirSync(directory, { withFileTypes: true })
			.filter((entry) => entry.isSymbolicLink())
			.map((entry) => join(directory, entry.name))
			.filter((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true);
	} catch {
		// swallow:probe no media tree yet, or one this account cannot list: no link to judge
		return null;
	}
}

/**
 * The real places of the media root and of its linked type folders, where they
 * differ from the configured ones (RDA-897). Other links are not followed: the
 * manual names this layout only, and the walk must stay one directory long.
 */
function linkedMediaPlaces(paths: readonly ConfiguredWritablePath[]): ConfiguredWritablePath[] {
	const root = paths.find(({ label }) => label === 'MEDIA_PATH')?.path;
	if (root === undefined) return [];
	return [root, ...(linkedDirectories(root) ?? [])].flatMap((place) => {
		const target = realPlace(place);
		if (target === null || target === place) return [];
		const name = place === root ? 'MEDIA_PATH' : `MEDIA_PATH/${basename(place)}`;
		return [{ label: `${name} (a symbolic link to ${target})`, path: target, linkedAt: place }];
	});
}

/**
 * Every judged path outside the roots: as written, then the media places a link
 * takes out of them (a media root already outside as written is not judged twice).
 */
function everyPathOutside(
	roots: readonly string[],
	configured: readonly ConfiguredWritablePath[],
): ConfiguredWritablePath[] {
	const outside = outsideEveryRoot(roots, configured);
	const under = configured.filter((entry) => !outside.includes(entry));
	const realRoots = roots.map(realPlace).filter((root): root is string => root !== null);
	return [...outside, ...outsideEveryRoot([...roots, ...realRoots], linkedMediaPlaces(under))];
}

/** Why one path outside the roots is outside, by remedy (RCD-33: a re-render renders the PLAN, not .env). */
type ViolationClass = 'linked' | 'moved' | 'unrendered' | 'unplanned';

/**
 * - `linked`: a media place under a root whose symbolic link leads out of them.
 * - `moved`: a planned key whose value is not the plan's — put it back (a
 *   re-render renders the plan's place again; the web server and the backup
 *   units serve that place too).
 * - `unrendered`: a planned key AT the plan's value, still uncovered — the
 *   units predate this release's roots: the re-render opens it.
 *   On a manifest older than `planned` a planned key is `moved` too (the
 *   value it goes back to is the install's, unknown to that manifest).
 * - `unplanned`: no plan names it (an export / IO / geoip dir…) — move it
 *   under a listed root.
 */
export function violationClass(
	entry: ConfiguredWritablePath,
	planned: Readonly<Record<string, string>>,
): ViolationClass {
	if (entry.linkedAt !== undefined) return 'linked';
	if (entry.key === undefined) return 'unplanned';
	const plannedValue = planned[entry.key];
	// a manifest older than `planned`: the key is still an install answer, its value unknown here
	if (plannedValue === undefined) return 'moved';
	return resolve(plannedValue) === entry.value ? 'unrendered' : 'moved';
}

/** The remedy sentence of one class of violations (empty list → none). */
function remedySentence(
	kind: ViolationClass,
	entries: readonly ConfiguredWritablePath[],
	manifest: WritableRootsManifest,
): string | null {
	if (entries.length === 0) return null;
	if (kind === 'linked') return entries.map(linkedSentence).join('; ');
	if (kind === 'moved') return entries.map((entry) => movedSentence(entry, manifest)).join('; ');
	const named = entries.map(({ label }) => label).join(', ');
	if (kind === 'unrendered') {
		const [is, it] = entries.length === 1 ? ['is', 'it'] : ['are', 'them'];
		return `${named} ${is} where the install's plan puts ${it}, but the units predate the roots that cover ${it}: ${unitsRemedy(manifest)}`;
	}
	return `move ${named} back under a listed root in .env (or mount the other storage under one): the units' roots are rendered from the install's plan, not from .env, so a re-render cannot open a new place`;
}

/**
 * Does the manifest carry every place the plan fixes (PLANNED_KEYS)? A manifest
 * rendered before RCD-33 (2026-11-14..11-27 releases) carries none: a refusal on
 * it cannot name the value to put back, and only a re-render writes them in.
 * Read by the boot refusal (movedSentence) and by the update run's host_units
 * post-verify (update/run/host_units.ts), which offers that re-render.
 */
export function manifestCarriesPlan(manifest: Pick<WritableRootsManifest, 'planned'>): boolean {
	return PLANNED_KEYS.every((key) => manifest.planned[key] !== undefined);
}

/** The remedy of one planned key moved in .env: back to the plan's value; other storage is MOUNTED there. */
function movedSentence(entry: ConfiguredWritablePath, manifest: WritableRootsManifest): string {
	const planned = manifest.planned[entry.key as string];
	const place = planned ?? 'the value the install wrote';
	const back =
		planned === undefined
			? `set ${entry.key} in .env back to ${place}`
			: `set ${entry.key}=${planned} in .env again`;
	const sentence = `${entry.key} is an install answer (the plan puts it at ${place}; the units, the web server and the backup units follow the plan, and a re-render renders that place again, never .env): ${back} — to use other storage, mount it at ${planned ?? 'that place'}`;
	if (planned !== undefined) return sentence;
	// RCD-33 review: a manifest older than `planned` cannot say the value — the
	// re-render writes the plan's places into it (it opens nothing new: the next
	// start still refuses, now naming the value to set back)
	return `${sentence} (this manifest predates the plan's places, so it cannot name that value: ${unitsRemedy(manifest)} — and the next start names it)`;
}

/** The remedy of one linked media place: the volume is MOUNTED there; .env and the units stay as they are. */
function linkedSentence(entry: ConfiguredWritablePath): string {
	return `replace the link with a mount of that volume at ${entry.linkedAt} (a bind mount of ${entry.path} works): the service unit judges where a link leads, not where it is`;
}

/** The refusal of the configured paths outside every root, each class with the remedy that fixes it. */
function outsideRefusal(
	manifest: WritableRootsManifest,
	outside: readonly ConfiguredWritablePath[],
): string {
	const named = outside.map(({ label, path }) => `${label} ${path}`).join('; ');
	const classes: ViolationClass[] = ['linked', 'moved', 'unrendered', 'unplanned'];
	const remedies = classes
		.map((kind) =>
			remedySentence(
				kind,
				outside.filter((entry) => violationClass(entry, manifest.planned) === kind),
				manifest,
			),
		)
		.filter((sentence): sentence is string => sentence !== null);
	const sentences = remedies.map((sentence) => `${sentence[0]?.toUpperCase()}${sentence.slice(1)}`);
	return `${named} ${outside.length === 1 ? 'lies' : 'lie'} outside every writable root of the service unit (${manifest.read_write_paths.join(' ')}): under ProtectSystem=strict the first write there would fail. ${sentences.join('. ')}. Then start the instance again`;
}

/**
 * Why this engine must not start under its unit's writable roots, or null: no
 * manifest named (no check), or every configured path under a listed root.
 * `manifestPath` and `paths` are seams for the gate; production passes none.
 */
export function writableRootsRefusal(
	manifestPath: string | undefined = readEnv('DEDALO_WRITABLE_ROOTS_MANIFEST'),
	paths:
		| readonly ConfiguredWritablePath[]
		| (() => readonly ConfiguredWritablePath[]) = configuredWritablePaths,
): string | null {
	if (manifestPath === undefined || manifestPath.trim() === '') return null;
	let text: string;
	try {
		text = readFileSync(manifestPath, 'utf8');
	} catch (error) {
		return `writable-roots manifest ${manifestPath} (DEDALO_WRITABLE_ROOTS_MANIFEST) cannot be read (${(error as { code?: string }).code ?? 'error'}): the service unit runs under ProtectSystem=strict and this engine cannot tell which paths it may write. To repair it, ${REFRESH_UNKNOWN} — then start it again`;
	}
	const manifest = parseWritableRootsManifest(text);
	if (typeof manifest === 'string') {
		return `writable-roots manifest ${manifestPath} is malformed (${manifest}): ${REFRESH_UNKNOWN} — then start it again`;
	}
	const configured = typeof paths === 'function' ? paths() : paths;
	const outside = everyPathOutside(manifest.read_write_paths, configured);
	if (outside.length === 0) return null;
	return outsideRefusal(manifest, outside);
}

/** Print the refusal and exit 78 when a configured path is outside the unit's writable roots; return otherwise. */
export function refuseBootOutsideWritableRoots(): void {
	const refusal = writableRootsRefusal();
	if (refusal === null) return;
	console.error(
		`[boot] REFUSED — ${refusal} (exit ${NOT_INSTALLED_EXIT_CODE}; supervisors must not restart)`,
	);
	process.exit(NOT_INSTALLED_EXIT_CODE);
}

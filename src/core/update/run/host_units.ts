/**
 * THE HOST'S SYSTEMD TEMPLATES, JUDGED AGAINST THIS RELEASE'S TEMPLATES (owner
 * ruling C33, 2026-11-13) — the read behind the update run's `host_units`
 * post-verify predicate (verify.ts).
 *
 * A code update runs as the SERVICE USER and never writes /etc/systemd; the
 * templates a host runs are whatever release installed them (or the last
 * re-render). After a swap this read tells whether they are this release's,
 * and when they are not, the run OFFERS the one root command that re-renders
 * them from the install's plan — the installer's `--refresh-units` verb from a
 * sha-verified release (RCD-04, src/config/units_refresh_command.ts) — it never
 * runs it, and gains no privilege (the owner's C33 boundary).
 *
 * How the run knows it is a production systemd instance and which command to
 * name: the server drop-in sets DEDALO_WRITABLE_ROOTS_MANIFEST (C32), and the
 * manifest beside the drop-in names the instance. The command is DERIVED from
 * that name, never read from the manifest's `refresh`: a manifest rendered
 * before RCD-04 names a script inside the instance's own tree, which its
 * service user can rewrite — echoing it would hand root that file. Unset AND no installer template on the host (docker, trial,
 * developer): nothing to judge. Unset WITH the templates on the host: an
 * instance installed before C32 (its drop-in names no manifest and opens no
 * ReadWritePaths=) — the re-render is offered unconditionally, the command
 * named from the unit this process runs as when it is an installer unit
 * (`dedalo-ts@<i>`), else from the HOST REGISTRY (`legacy`, RCD-32: the
 * instance is the registry entry whose install folder holds the tree, never
 * the folder's name — the installer's default folder is /home/ded_<i>) — unless
 * the unit is no installer unit (a hand-deployed `dedalo-ts@master7.dedalo.dev`),
 * then the units are `hand_managed` and nothing is offered. A manifest stamped
 * `manual` — or, before the manifest, a server drop-in with that stamp — is a hand
 * install's (`hand_installed`, RDA-1047): the command reads an install record it does
 * not have, so what it owes is named with the manual's own remedy and nothing is
 * offered. The templates are root's,
 * world-readable (0644), so the service user reads them.
 *
 * WHY THIS MODULE RENDERS NOTHING THROUGH src/core/install/host/: that tree is
 * the ROOT installer's and is kept OFF the server's import closure
 * (install_host_privilege_tripwire (d)). The templates are read here as the
 * files of deploy/systemd/ (every `.service`/`.timer` — the installer's
 * UNIT_TEMPLATES, pinned equal to that listing by install_host_render_tripwire),
 * and a host file is this release's when it equals the source with its ONE
 * placeholder, `@@PG_SERVICE@@`, filled by some PostgreSQL unit name — the
 * installer's OS rows substitute exactly that, so no host fact is needed.
 */

import { readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { projectRoot, readEnv } from '../../../config/env.ts';
import { unitsRefreshCommand } from '../../../config/units_refresh_command.ts';
import { INSTANCE_PATTERN } from '../../install/instance_name.ts';
import {
	MANUAL_STAMP,
	manifestCarriesPlan,
	parseWritableRootsManifest,
	type WritableRootsManifest,
} from '../../install/writable_roots.ts';
import {
	type ServedApacheRulesState,
	type ServedRulesState,
	servedApacheRulesState,
	servedRulesState,
} from '../../media/served_rule_copies.ts';

/** Where the installer writes the templates (host/systemd/render.ts SYSTEMD_DIR — spelled here to stay off host/). */
const SYSTEMD_DIR = '/etc/systemd/system';
const TEMPLATES_DIR = 'deploy/systemd';
/** The host registry, one root:root 0644 `<i>.json` per installer-made instance (host/registry.ts — spelled here to stay off host/). */
export const HOST_REGISTRY_DIR = '/var/lib/dedalo-install/instances';
/** The `--instance` argument of a legacy offer whose instance the registry does not tell: the operator's to give. */
export const UNNAMED_INSTANCE = '<i>';
/** The one placeholder a template carries, and what the installer fills it with (an OS row's PostgreSQL unit). */
const PG_SERVICE_PLACEHOLDER = '@@PG_SERVICE@@';
const PG_SERVICE_NAME = String.raw`postgresql(?:-\d+)?\.service`;

/** What the run learnt of the host's templates. */
export type HostUnitsState =
	/** Not a production systemd instance (no manifest named, no template on the host): nothing to judge. */
	| { kind: 'not_systemd' }
	/**
	 * A systemd instance installed BEFORE the writable-roots release (C32): the
	 * installer's templates are on the host but no manifest is named — its drop-in
	 * predates `ProtectSystem=strict` and carries no `ReadWritePaths=`. The
	 * re-render is owed whatever the templates say: a template already upgraded by
	 * another instance's install would run THIS instance read-only at its next
	 * restart. `refresh` is the verb for `instance`; `instance` is the
	 * running `dedalo-ts@<i>` unit's `<i>`, else (unit unreadable) the host
	 * registry entry whose install folder holds the tree, or null when neither
	 * tells (unregistered, ambiguous) — then the command carries UNNAMED_INSTANCE,
	 * the sentence says so and it is NOT offered (a pasted `<i>` is a shell
	 * redirection); `templates` are the ones not this release's.
	 */
	| {
			kind: 'legacy';
			instance: string | null;
			/** The install folder the registry was asked about (the tree's parent). */
			installDir: string;
			refresh: string;
			templates: string[];
	  }
	/**
	 * No manifest, templates on the host, but this process runs under a unit the
	 * installer never makes (not `dedalo-ts@<i>` with `<i>` of INSTANCE_PATTERN —
	 * e.g. a hand-deployed `dedalo-ts@master7.dedalo.dev.service`): its units are
	 * hand-managed, no re-render command can serve it, so none is offered.
	 * `templates` are the ones not this release's.
	 */
	| { kind: 'hand_managed'; unit: string; templates: string[] }
	/** The manifest is named but unreadable or malformed: the engine would not even boot (C32) — said, not hidden. */
	| { kind: 'manifest_unreadable'; path: string; reason: string }
	/**
	 * Every template is this release's, but the manifest predates the plan's
	 * places (`planned`, RCD-33 — a 2026-11-14..11-27 render): a boot refused on
	 * a moved MEDIA_PATH / DEDALO_BACKUP_DIR / SERVER_UNIX_SOCKET could not name
	 * the value to put back. The re-render rewrites the manifest from the plan —
	 * offered like a template difference (the templates alone never show it).
	 */
	| { kind: 'manifest_predates_plan'; path: string; refresh: string }
	/**
	 * Every template is this release's, but a media-rule COPY the web server
	 * includes — nginx's (/etc/nginx/dedalo/<i>/, RCX-087) or Apache's
	 * (/etc/{apache2,httpd}/dedalo/<i>/, RCX-245: `AllowOverride None` + Include)
	 * — is older than the rules the engine generated: the update rewrote the
	 * engine's files, never root's copies. The same root verb copies them again
	 * (and reloads the web server, either one — RCY-058) — offered.
	 */
	| { kind: 'media_rules_stale'; refresh: string; copies: string[] }
	/**
	 * An instance manual_install.md built (its manifest, or the server drop-in of a
	 * beta.6-beta.8 page that wrote none, is stamped `manual` — RDA-1047): no install
	 * record, so the re-render command always refuses it — none is offered.
	 * `templates` / `copies` as above; `manifest`: `none` named by the drop-in, one
	 * that `predates_plan` (no `planned`), or `current`. At least one is owed.
	 */
	| {
			kind: 'hand_installed';
			instance: string;
			templates: string[];
			copies: string[];
			manifest: 'none' | 'predates_plan' | 'current';
	  }
	/** Every template is this release's (`refresh`: the command of an instance that has one). */
	| { kind: 'current'; refresh?: string }
	/** Templates that are not this release's (absent counts), and the root command that re-renders them. */
	| { kind: 'differs'; refresh: string; templates: string[] };

/** The seams: the manifest path (DEDALO_WRITABLE_ROOTS_MANIFEST), the host's file reads, the source tree. */
export interface HostUnitsReads {
	manifestPath?: string | undefined;
	/** A host file's text, or null when it is not there (the manifest and /etc/systemd/system/<template>). */
	readText?: (path: string) => Promise<string | null>;
	/** A host directory's entry names, [] when it cannot be listed (the host registry). */
	listDir?: (path: string) => Promise<string[]>;
	/** The tree whose deploy/systemd/ is this release's (default: the running one). */
	source?: string;
	/** The media-rule copies nginx serves for an instance (served_rule_copies.ts; a seam for the gates). */
	servedRules?: (instance: string) => ServedRulesState;
	/** The media-rule copy Apache serves for an instance (served_rule_copies.ts; a seam for the gates). */
	servedApacheRules?: (instance: string) => ServedApacheRulesState;
}

async function readTextOrNull(path: string): Promise<string | null> {
	try {
		return await readFile(path, 'utf8');
	} catch {
		return null;
	}
}

async function listDirOrEmpty(path: string): Promise<string[]> {
	try {
		return await readdir(path);
	} catch {
		return [];
	}
}

/** The template names this release ships: every unit file of deploy/systemd/, sorted. */
export async function shippedTemplateNames(source: string = projectRoot): Promise<string[]> {
	return (await readdir(join(source, TEMPLATES_DIR)))
		.filter((name) => name.endsWith('.service') || name.endsWith('.timer'))
		.sort();
}

/** Is `onDisk` this template's source with its placeholder filled by a PostgreSQL unit name? */
export function isReleaseRender(templateSource: string, onDisk: string): boolean {
	// (a plain `includes`, never a /g regex's stateful `.test` — its lastIndex alternates answers)
	if (!templateSource.includes(PG_SERVICE_PLACEHOLDER)) return templateSource === onDisk;
	return matchesFilledTemplate(templateSource.split(PG_SERVICE_PLACEHOLDER), onDisk);
}

/** One PostgreSQL unit name, read at a position (`y`): what fills the placeholder. */
const PG_SERVICE_NAME_AT = new RegExp(PG_SERVICE_NAME, 'y');

/**
 * Does `onDisk` read `literals[0] <unit> literals[1] <unit> … literals[n]` —
 * the retired `new RegExp(`^${escaped template with PG_SERVICE_NAME filled in}$`)`
 * (W3 ReDoS lint: a pattern built from a runtime text cannot be checked). The
 * walk is exact, not an approximation: a unit name is `postgresql`, an optional
 * `-<digits>` and `.service` — after `postgresql` the next character alone
 * (`-` or `.`) decides, and the digit run ends at the `.` — so each position
 * has ONE parse and no backtracking can find another.
 */
function matchesFilledTemplate(literals: readonly string[], onDisk: string): boolean {
	let cursor = 0;
	for (const [index, literal] of literals.entries()) {
		if (!onDisk.startsWith(literal, cursor)) return false;
		cursor += literal.length;
		if (index === literals.length - 1) break;
		PG_SERVICE_NAME_AT.lastIndex = cursor;
		const unit = PG_SERVICE_NAME_AT.exec(onDisk);
		if (unit === null) return false;
		cursor += unit[0].length;
	}
	return cursor === onDisk.length;
}

/** The manifest, or the state that says why it could not be read. */
async function readManifest(
	manifestPath: string,
	readText: (path: string) => Promise<string | null>,
): Promise<WritableRootsManifest | Extract<HostUnitsState, { kind: 'manifest_unreadable' }>> {
	const text = await readText(manifestPath);
	if (text === null) {
		return { kind: 'manifest_unreadable', path: manifestPath, reason: 'cannot be read' };
	}
	const manifest = parseWritableRootsManifest(text);
	if (typeof manifest === 'string') {
		return { kind: 'manifest_unreadable', path: manifestPath, reason: manifest };
	}
	// RCD-04: the offered command names the instance — a name that is none is no command
	if (!INSTANCE_PATTERN.test(manifest.instance)) {
		const reason = `its instance '${manifest.instance}' is not an instance name`;
		return { kind: 'manifest_unreadable', path: manifestPath, reason };
	}
	return manifest;
}

/** The templates whose host file is absent or not this release's render, by name. */
async function differingTemplates(
	source: string,
	readText: (path: string) => Promise<string | null>,
): Promise<string[]> {
	const templates: string[] = [];
	for (const name of await shippedTemplateNames(source)) {
		const shipped = await readFile(join(source, TEMPLATES_DIR, name), 'utf8');
		const onDisk = await readText(join(SYSTEMD_DIR, name));
		if (onDisk === null || !isReleaseRender(shipped, onDisk)) templates.push(name);
	}
	return templates;
}

/** The manifest the seam or DEDALO_WRITABLE_ROOTS_MANIFEST names, null when none (blank counts as none). */
function namedManifest(reads: HostUnitsReads): string | null {
	const named = reads.manifestPath ?? readEnv('DEDALO_WRITABLE_ROOTS_MANIFEST') ?? '';
	return named.trim() === '' ? null : named;
}

/** The seams resolved: the manifest path (or null — not a systemd instance), the reader, the source tree. */
function resolvedReads(reads: HostUnitsReads): {
	manifestPath: string | null;
	readText: (path: string) => Promise<string | null>;
	listDir: (path: string) => Promise<string[]>;
	source: string;
} {
	return {
		manifestPath: namedManifest(reads),
		readText: reads.readText ?? readTextOrNull,
		listDir: reads.listDir ?? listDirOrEmpty,
		source: reads.source ?? projectRoot,
	};
}

/**
 * The template names this tree ships, or null when it ships NO deploy/systemd/
 * at all — the container image's layout (the Dockerfile COPY allowlist omits
 * deploy/, audit OPS-01; RCD-10). Only absence is that layout: any other read
 * failure (not a directory, no permission) is a broken tree and throws.
 */
async function shippedTemplateNamesIfAny(source: string): Promise<string[] | null> {
	try {
		return await shippedTemplateNames(source);
	} catch (error) {
		if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
		throw error;
	}
}

/**
 * Which of this release's templates are present on the host at all (a pre-C32
 * instance is known by them). A tree that ships none (the image) has none present.
 */
async function presentTemplates(
	source: string,
	readText: (path: string) => Promise<string | null>,
): Promise<string[]> {
	const present: string[] = [];
	for (const name of (await shippedTemplateNamesIfAny(source)) ?? []) {
		if ((await readText(join(SYSTEMD_DIR, name))) !== null) present.push(name);
	}
	return present;
}

/** The install folder a tree lives in (layout `<install dir>/<tree>`). */
function installDirOf(source: string): string {
	return dirname(resolve(source));
}

/** A registry entry's object, or null when it is not one (unreadable, not JSON, not an object). */
function parseEntry(text: string | null): Record<string, unknown> | null {
	try {
		const entry: unknown = JSON.parse(text ?? 'null');
		return entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/**
 * A folder as the disk names it: realpath, else (not on this disk) the lexical
 * resolve. Both sides of the registry match go through it — the running tree is
 * already realpath-resolved (import.meta.dir), an entry is written as typed, so a
 * symlinked component (/home -> var/home) must not make one folder two spellings.
 */
async function canonicalFolder(path: string): Promise<string> {
	try {
		return await realpath(resolve(path));
	} catch {
		return resolve(path);
	}
}

/** One registry entry's instance when its install folder is `installDir` (canonical; the file's name when the entry names none), else null. */
async function entryInstance(
	name: string,
	text: string | null,
	installDir: string,
): Promise<string | null> {
	const entry = parseEntry(text);
	const folder = entry?.install_dir;
	if (typeof folder !== 'string' || (await canonicalFolder(folder)) !== installDir) return null;
	const instance = entry?.instance;
	return typeof instance === 'string' && instance !== '' ? instance : name.slice(0, -5);
}

/**
 * The instance whose install folder holds the tree (layout `<install dir>/<tree>`,
 * writable_roots.ts reads the same): the ONE host-registry entry naming that
 * folder, or null — none (not an installer-made instance) or several (never
 * one of them guessed).
 */
async function registeredInstance(
	source: string,
	readText: (path: string) => Promise<string | null>,
	listDir: (path: string) => Promise<string[]>,
): Promise<string | null> {
	const installDir = await canonicalFolder(installDirOf(source));
	const matches: string[] = [];
	for (const name of (await listDir(HOST_REGISTRY_DIR)).filter((n) => n.endsWith('.json'))) {
		const instance = await entryInstance(
			name,
			await readText(join(HOST_REGISTRY_DIR, name)),
			installDir,
		);
		if (instance !== null) matches.push(instance);
	}
	return matches.length === 1 ? (matches[0] as string) : null;
}

/** The re-render command of an instance whose drop-in names no manifest: the verb, `<i>` when the instance is not known. */
function legacyRefreshCommand(instance: string | null): string {
	return unitsRefreshCommand(instance ?? UNNAMED_INSTANCE);
}

/** Where the running process's systemd unit is read (the last `.service` segment of its cgroup). */
const SELF_CGROUP = '/proc/self/cgroup';

/**
 * The unit this process runs as, or null when it cannot be told (no /proc, or
 * not under a service unit). The instance name comes from here first (the host
 * registry only when it cannot be read), never from the tree's directory:
 * install_dir is an operator answer (default /home/ded_<i>).
 */
export async function runningUnit(
	readText: (path: string) => Promise<string | null>,
): Promise<string | null> {
	const cgroup = await readText(SELF_CGROUP);
	return cgroup?.match(/\/([^/\n]+\.service)$/m)?.[1] ?? null;
}

/** The instance name of a `dedalo-ts@<i>.service` unit this installer makes, else null. */
export function installerInstance(unit: string | null): string | null {
	const instance = /^dedalo-ts@(.+)\.service$/.exec(unit ?? '')?.[1];
	return instance !== undefined && INSTANCE_PATTERN.test(instance) ? instance : null;
}

/** An instance's server drop-in (host/systemd/render.ts dropinPath). */
function serverDropinPath(instance: string): string {
	return join(SYSTEMD_DIR, `dedalo-ts@${instance}.service.d`, '10-dedalo-install.conf');
}

/** `instance` when the hand-install page wrote its server drop-in — the first line says so (`# dedalo-install <i> manual`) —, else null. */
async function instanceStampedByHand(
	instance: string | null,
	readText: (path: string) => Promise<string | null>,
): Promise<string | null> {
	if (instance === null) return null;
	const stamp = (await readText(serverDropinPath(instance)))?.split('\n', 1)[0]?.trim();
	return stamp === `# dedalo-install ${instance} ${MANUAL_STAMP}` ? instance : null;
}

/**
 * No manifest: a pre-C32 production instance (templates on the host) or not a
 * systemd instance at all (none, or a tree shipping no templates — the docker
 * image, RCD-10) — told apart by the host, not assumed. A NAMED manifest with no
 * templates in the tree is a broken tree: it throws in the caller's path.
 */
async function unmanifestedState(reads: HostUnitsReads): Promise<HostUnitsState> {
	const { readText, listDir, source } = resolvedReads(reads);
	if ((await presentTemplates(source, readText)).length === 0) return { kind: 'not_systemd' };
	const templates = await differingTemplates(source, readText);
	// the running unit first (it IS the instance); the registry when it cannot be read
	const unit = await runningUnit(readText);
	const fromUnit = installerInstance(unit);
	if (unit !== null && fromUnit === null) return { kind: 'hand_managed', unit, templates };
	const instance = fromUnit ?? (await registeredInstance(source, readText, listDir));
	const byHand = await instanceStampedByHand(instance, readText);
	if (byHand !== null) {
		const copies = staleServedCopies(reads, byHand);
		return { kind: 'hand_installed', instance: byHand, templates, copies, manifest: 'none' };
	}
	return {
		kind: 'legacy',
		instance,
		installDir: installDirOf(source),
		refresh: legacyRefreshCommand(instance),
		templates,
	};
}

/** A hand-installed instance: everything it owes at once — each part is written by hand. */
function handInstalledState(
	manifest: WritableRootsManifest,
	templates: string[],
	copies: string[],
): HostUnitsState {
	const planned = manifestCarriesPlan(manifest);
	if (templates.length + copies.length === 0 && planned) return { kind: 'current' };
	return {
		kind: 'hand_installed',
		instance: manifest.instance,
		templates,
		copies,
		manifest: planned ? 'current' : 'predates_plan',
	};
}

/** Judge the host's templates (see the header). Never throws on a host fact: every outcome is a state. */
export async function readHostUnitsState(reads: HostUnitsReads = {}): Promise<HostUnitsState> {
	const { manifestPath, readText, source } = resolvedReads(reads);
	if (manifestPath === null) return unmanifestedState(reads);
	const manifest = await readManifest(manifestPath, readText);
	if ('kind' in manifest) return manifest;
	const templates = await differingTemplates(source, readText);
	if (manifest.stamp === MANUAL_STAMP) {
		return handInstalledState(manifest, templates, staleServedCopies(reads, manifest.instance));
	}
	return plannedState(manifest, manifestPath, templates, reads);
}

/**
 * The same judgement from an administrator's SHELL (`bun run update status`), which has
 * none of the unit's environment: the manifest is the one the server drop-in of this
 * tree's registered instance names. No such line: judged as a process with no manifest.
 */
export async function readHostUnitsStateFromShell(
	reads: HostUnitsReads = {},
): Promise<HostUnitsState> {
	const { manifestPath, readText, listDir, source } = resolvedReads(reads);
	if (manifestPath !== null) return readHostUnitsState(reads);
	const instance = await registeredInstance(source, readText, listDir);
	if (instance === null) return readHostUnitsState(reads);
	const manifest = manifestNamedIn(await readText(serverDropinPath(instance)));
	return readHostUnitsState({ ...reads, manifestPath: manifest });
}

/** The manifest path a server drop-in's text names, '' when none. */
function manifestNamedIn(dropin: string | null): string {
	const line = /^Environment="?DEDALO_WRITABLE_ROOTS_MANIFEST=([^"\n]+)"?$/m.exec(dropin ?? '');
	return line?.[1] ?? '';
}

/** An instance the installer rendered: the first thing root's command would repair. */
function plannedState(
	manifest: WritableRootsManifest,
	manifestPath: string,
	templates: string[],
	reads: HostUnitsReads,
): HostUnitsState {
	// derived from the instance, never the manifest's own `refresh` (see the header)
	const refresh = unitsRefreshCommand(manifest.instance);
	if (templates.length > 0) return { kind: 'differs', refresh, templates };
	if (!manifestCarriesPlan(manifest)) {
		return { kind: 'manifest_predates_plan', path: manifestPath, refresh };
	}
	const copies = staleServedCopies(reads, manifest.instance);
	if (copies.length === 0) return { kind: 'current', refresh };
	return { kind: 'media_rules_stale', refresh, copies };
}

/** Every media-rule copy a web server serves for `instance` that is behind the engine's rules. */
function staleServedCopies(reads: HostUnitsReads, instance: string): string[] {
	return [
		...staleNginxCopies((reads.servedRules ?? servedRulesState)(instance)),
		...staleApacheCopies((reads.servedApacheRules ?? servedApacheRulesState)(instance)),
	];
}

/** The nginx copies older than the engine's rules, or expected and absent (RCX-087). */
function staleNginxCopies(served: ServedRulesState): string[] {
	if (served.kind === 'none' || !served.stale) return [];
	return [served.server, served.map]
		.filter((copy) => copy.up_to_date === false || !copy.exists)
		.map((copy) => copy.path);
}

/** The Apache copy, when older than the engine's rules (RCX-245: Apache serves root's copy too). */
function staleApacheCopies(served: ServedApacheRulesState): string[] {
	return served.kind === 'checked' && served.stale ? [served.conf.path] : [];
}

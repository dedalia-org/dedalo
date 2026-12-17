/**
 * ROOT'S AGENT RUNTIME COPY (owner ruling 2026-12-16, RCZ-057: "(a) root-owned copy. Agent + v2 units
 * run a root copy of bun + agent tree under <host_base>/<i>/; agent_dir is source-only") — what
 * `provision apply` installs into `<host_base>/runtime/<instance>/` (layout agentRuntimeRoot; the units
 * name its `current` link, layout agentRuntimeDir), and the
 * rules that decide what it holds and when it is replaced.
 *
 * WHY A COPY. The agent unit (Restart=always) ran the pinned Bun and agent_dir's code straight from
 * the declaration's paths, which in the home layout sit under the site account's home. A home given
 * back to that account (a hosting panel's "fix permissions") gave it code execution AS THE AGENT —
 * the account holding the root-reaching configtest grant (a planted `LoadModule` in the rules include
 * makes `sudo -n apache2ctl -t` dlopen it as root) — and the agent's own "refuse to start" check ran
 * inside the very bytes planted. The v2 units gave the same account code as the v2 user through
 * bun_bin. Now the three units run ONLY root's copy: `<dir>/bun` (the instance's verified Bun), the
 * agent's code tree below `<dir>` (runtimeFileSet), an empty `<dir>/empty.bunfig.toml` (passed as
 * `--config=`) and a `VERSION` record written LAST. The copy is root:root, directories 0755, files
 * 0644, the Bun 0755: nothing the agent, v2 or a site account can write is run by any unit
 * (gate: tests/provision_agent_runtime.test.ts, the unit census).
 *
 * WHAT IT HOLDS, DERIVED, NEVER LISTED BY HAND (runtimeFileSet): every regular file of `src/` (the
 * daemon's code, whatever it imports — a whole-tree superset cannot miss a module a new import
 * reaches), `package.json` (src/routes/status.ts imports it) and every regular file of each
 * production dependency's package directory, `node_modules/<name>/`, the dependencies read from
 * package.json `dependencies` and, transitively, from each dependency's own. Nothing else: no
 * `.env.test`, no `.test-tmp/`, no `bunfig.toml`, no devDependency — a test-mode fallback
 * (src/config.ts) has nothing to find in the copy. A symbolic link or special file on the way is a
 * REFUSAL (the copy reads each file through O_NOFOLLOW; a link would hand root bytes the trust walk
 * never judged), never skipped. The gate RUNS the agent's entry from such a copy, alone.
 *
 * WHERE THE BYTES COME FROM: agent_dir and bun_bin at apply time, judged first — every entry of the
 * agent tree root's and not group/world-writable (plan.ts agentTreeTrustRefusals) and bun_bin
 * pinned code (plan.ts PINNED). A copy is only as trusted as its source at copy time; after it, the
 * source no longer matters to any unit.
 *
 * REPLACED BY DIGEST, PER INSTANCE (the audit rotator's rule, audit_rotator.ts): the digest covers
 * the file set AND the Bun, so a code upgrade or a Bun-only upgrade reinstalls it; the agent is
 * restarted after a reinstall (it runs the code it loaded at start), v2 when the copied Bun changed
 * (plan.ts planAgentRuntime).
 *
 * SWITCHED WHOLE, NEVER PATCHED IN PLACE (review finding 7). `<host_base>/runtime/<instance>/` is the
 * instance's own real directory (root 0755, layout agentRuntimeRoot). A version is installed into a
 * FRESH directory beside the one serving, named by its digest (`<digest>/`: the content names it),
 * VERSION written last and fsynced; then the root-owned link `current` (layout agentRuntimeDir, the
 * path every unit names) is pointed at it by rename — the releases' `current` switch — and only after
 * the units restarted is the previous version removed (the plan's tail). An apply killed anywhere
 * before the rename leaves `current` naming the previous version, whole and serving; a half-made
 * directory is never named and is cleared by the next apply. A version directory is never written
 * again once named: a module a new version dropped is simply not in its directory. WHY BESIDE, IN
 * THE INSTANCE'S OWN DIRECTORY (not `runtime/<instance>.<digest>`): fapolicyd's `dir=` and SELinux's
 * file contexts match the RESOLVED path, so every version lies under the one directory the
 * instance's rules already name (fapolicyd_instance.ts, selinux.ts row P) — no rule widens.
 * THE SAME SHAPE AND DOOR FOR EVERY ROOT COPY (coordinator ruling 2026-12-17, under the owner's
 * delegation): the audit rotator's (`<host_base>/audit_rotator/<instance>/`, rows Q, Q/bun) and the
 * host map renderer's (`<host_base>/map_renderer/`, rows R, R/bun — its `identities.json` stays
 * beside `current`) are installed by the same `runtime-install` action and switched the same way: a
 * copy taken while its source changes is never named, never read half-written (plan.ts planRootCopy).
 *
 * PURE, ZERO-DEPENDENCY: node: builtins, host_map_renderer.ts (the digest and VERSION format) and
 * layout.ts's types.
 */
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
	MAP_RENDERER_BUN,
	MAP_RENDERER_BUNFIG,
	MAP_RENDERER_VERSION_FILE,
	parseRendererVersion,
	type RendererVersion,
	renderRendererVersion,
} from './host_map_renderer';
import type { AgentLayout } from './layout';
import { AGENT_RUNTIME_CURRENT } from './layout';

export { AGENT_RUNTIME_CURRENT };

/** The entry the agent unit runs, below the copy's directory (and agent_dir, its source). */
export const AGENT_RUNTIME_ENTRY = 'src/index.ts';
/** The code tree copied whole. */
export const AGENT_RUNTIME_CODE_ROOT = 'src';
/** The package manifest: imported by the code (src/routes/status.ts), and where the dependencies are read. */
export const AGENT_RUNTIME_MANIFEST = 'package.json';
/** The same three names as the renderer and rotator copies: the Bun, the empty bunfig, the record. */
export const AGENT_RUNTIME_BUN = MAP_RENDERER_BUN;
export const AGENT_RUNTIME_BUNFIG = MAP_RENDERER_BUNFIG;
export const AGENT_RUNTIME_VERSION_FILE = MAP_RENDERER_VERSION_FILE;
/** The names the copy holds beside the file set: never stale, never part of the set. */
export const AGENT_RUNTIME_OWN_NAMES: readonly string[] = Object.freeze([
	AGENT_RUNTIME_BUN,
	AGENT_RUNTIME_BUNFIG,
	AGENT_RUNTIME_VERSION_FILE,
]);
/** The VERSION format's grammar field (the copy has no wire grammar: fixed). */
export const AGENT_RUNTIME_GRAMMAR = 1;

/** The copy's Bun: what the agent unit and both v2 units exec (never bun_bin itself). */
export function runtimeBun(layout: Pick<AgentLayout, 'agentRuntimeDir'>): string {
	return join(layout.agentRuntimeDir, AGENT_RUNTIME_BUN);
}

/** An npm package name as `node_modules/<name>` holds it (scoped or not): no '..', no other separator. */
const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** One entry of agent_dir's walked tree, package-relative ('' is agent_dir itself), lstat type. */
export interface RuntimeTreeEntry {
	readonly rel: string;
	readonly type: 'file' | 'dir' | 'symlink' | 'other';
}

/** The copy's file set, or why it cannot be built (each problem names its entry). */
export interface RuntimeFileSet {
	readonly files: readonly string[];
	readonly problems: readonly string[];
}

interface ManifestDependencies {
	readonly names: readonly string[];
	readonly problem: string | null;
}

/** A manifest's `dependencies` value (undefined = none), or the problem that stops it being read. */
function dependenciesValue(
	text: string | null,
	where: string,
): { readonly deps?: unknown; readonly problem: string | null } {
	if (text === null) return { problem: `'${where}' cannot be read` };
	try {
		return {
			deps: (JSON.parse(text) as { dependencies?: unknown } | null)?.dependencies,
			problem: null,
		};
	} catch {
		return { problem: `'${where}' is not JSON` };
	}
}

/** `dependencies` as package.json means it: a plain object of name → range. */
function isDependencyMap(deps: unknown): deps is Record<string, unknown> {
	return typeof deps === 'object' && deps !== null && !Array.isArray(deps);
}

/** The production dependency names of one package.json text; a problem when it is not readable as such. */
export function manifestDependencies(text: string | null, where: string): ManifestDependencies {
	const { deps, problem } = dependenciesValue(text, where);
	if (problem !== null || deps === undefined) return { names: [], problem };
	if (!isDependencyMap(deps))
		return { names: [], problem: `'${where}' dependencies is not an object` };
	const names = Object.keys(deps).sort();
	const bad = names.find((name) => !PACKAGE_NAME.test(name));
	return bad === undefined
		? { names, problem: null }
		: { names: [], problem: `'${where}' names a dependency '${bad}' that is no package name` };
}

/** `node_modules/@s/x` → ['node_modules', 'node_modules/@s', 'node_modules/@s/x']: every directory a root needs, parents first. */
function rootComponents(root: string): string[] {
	const parts = root.split('/');
	return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

/** Every directory on the way to `root` (and `root` itself) must be a real directory of the walked tree. */
function rootProblem(
	root: string,
	types: ReadonlyMap<string, RuntimeTreeEntry['type']>,
): string | null {
	for (const component of rootComponents(root)) {
		const type = types.get(component);
		if (type === undefined) return `'${component}' is missing`;
		if (type !== 'dir') return `'${component}' is a ${type}, not a real directory`;
	}
	return null;
}

/** The entries below `root`: its regular files, and a problem per link or special file. */
function filesBelow(
	root: string,
	entries: readonly RuntimeTreeEntry[],
	files: string[],
	problems: string[],
): void {
	for (const entry of entries) {
		if (!entry.rel.startsWith(`${root}/`)) continue;
		if (entry.type === 'file') files.push(entry.rel);
		else if (entry.type !== 'dir')
			problems.push(`'${entry.rel}' is a ${entry.type} (the copy takes regular files only)`);
	}
}

/**
 * The production dependencies, transitively: package.json's, then each one's own manifest's
 * (`node_modules/<name>/package.json`, read through `readManifest`). Flat node_modules (bun's
 * layout): every package is a top-level `node_modules/<name>`.
 */
function dependencyClosure(
	readManifest: (rel: string) => string | null,
	problems: string[],
): string[] {
	const top = manifestDependencies(readManifest(AGENT_RUNTIME_MANIFEST), AGENT_RUNTIME_MANIFEST);
	if (top.problem !== null) problems.push(top.problem);
	const seen = new Set<string>();
	const queue = [...top.names];
	while (queue.length > 0) {
		const name = queue.shift() as string;
		if (seen.has(name)) continue;
		seen.add(name);
		const where = `node_modules/${name}/${AGENT_RUNTIME_MANIFEST}`;
		const own = manifestDependencies(readManifest(where), where);
		if (own.problem !== null) problems.push(own.problem);
		queue.push(...own.names);
	}
	return [...seen].sort();
}

/** package.json must be a regular file of the tree: [] when it is, else the one problem. */
function manifestProblem(type: RuntimeTreeEntry['type'] | undefined): string[] {
	if (type === 'file') return [];
	return [
		`'${AGENT_RUNTIME_MANIFEST}' is ${type === undefined ? 'missing' : `a ${type}, not a regular file`}`,
	];
}

/**
 * THE FILE SET (see the header): `entries` is agent_dir's walked tree (complete — the caller refuses
 * an incomplete walk), `readManifest` reads a package-relative manifest (null = unreadable). Sorted,
 * package-relative; any problem means no copy is installed.
 */
export function runtimeFileSet(
	entries: readonly RuntimeTreeEntry[],
	readManifest: (rel: string) => string | null,
): RuntimeFileSet {
	const types = new Map(entries.map((entry) => [entry.rel, entry.type] as const));
	const manifestType = types.get(AGENT_RUNTIME_MANIFEST);
	const problems = manifestProblem(manifestType);
	// No manifest, no dependency list: said once, never again as "cannot be read".
	const dependencies = manifestType === 'file' ? dependencyClosure(readManifest, problems) : [];
	const roots = [AGENT_RUNTIME_CODE_ROOT, ...dependencies.map((name) => `node_modules/${name}`)];
	const files: string[] = manifestType === 'file' ? [AGENT_RUNTIME_MANIFEST] : [];
	for (const root of roots) {
		const problem = rootProblem(root, types);
		if (problem !== null) problems.push(problem);
		else filesBelow(root, entries, files, problems);
	}
	return { files: [...new Set(files)].sort(), problems };
}

/** A version directory's name: the digest of what it holds (lowercase sha256 hex) — nothing else is one. */
export const AGENT_RUNTIME_VERSION_NAME = /^[0-9a-f]{64}$/;

/**
 * The temp link hostIo.switchLink makes beside `current` (`<link>` + apply.ts TEMP_SUFFIX, gated
 * equal): a switch killed before its rename leaves it, and the next switch clears that name itself —
 * so an install's plan never removes it too (review round 3 #0: the removal would find it gone).
 */
export const AGENT_RUNTIME_SWITCH_TEMP = `${AGENT_RUNTIME_CURRENT}.dedalo-provision.tmp`;
/** The provisioner's temp suffix (apply.ts TEMP_SUFFIX, gated equal): a name the write door owns and clears itself. */
export const PROVISION_TEMP_SUFFIX = '.dedalo-provision.tmp';

/**
 * host_map_renderer.ts rendererDigest, from each file's sha256 instead of its bytes (gated equal): the
 * install hashes what it WROTE as it writes it, and must make the digest its directory is named by
 * before VERSION and the switch (review round 3 #4) — without holding the whole copy in memory.
 */
export function digestOfFileHashes(
	files: readonly { readonly path: string; readonly sha256: string }[],
): string {
	const hash = createHash('sha256');
	for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
		hash.update(`${file.path}\0${file.sha256}\n`);
	}
	return hash.digest('hex');
}

/** One entry of a root copy's real directory (`<host_base>/runtime/<instance>/` and its twins), lstat type (never followed). */
export interface RuntimeRootEntry {
	readonly name: string;
	readonly type: 'file' | 'dir' | 'symlink' | 'other';
}

/** `current` as observed: lstat (never followed), the link's own text, and the facts of the directory it names. */
export interface RuntimeLinkFacts {
	readonly type: RuntimeRootEntry['type'];
	readonly uid: number;
	/** The link's text (readlink), null when it is no link. */
	readonly text: string | null;
	/** The entry the text names beside it, lstat (null = none). */
	readonly named: {
		readonly type: RuntimeRootEntry['type'];
		readonly uid: number;
		readonly mode: number;
	} | null;
}

/** Root by uid: 0, or the host's own `root` uid. */
function isRoot(uid: number, rootUid: number): boolean {
	return uid === 0 || uid === rootUid;
}

/** What `current`'s text names: a version name beside it, a root-owned directory closed to group and others — or why not. */
function namedProblem(
	text: string,
	named: RuntimeLinkFacts['named'],
	rootUid: number,
): string | null {
	if (!AGENT_RUNTIME_VERSION_NAME.test(text))
		return `names '${text}', not a version directory beside it`;
	const closed = named?.type === 'dir' && isRoot(named.uid, rootUid) && (named.mode & 0o022) === 0;
	return closed
		? null
		: `names '${text}', which is not a root-owned directory closed to group and others`;
}

/** Why `current` is not root's switch, or null: a link, root's, naming a judged version directory. */
function linkProblem(facts: RuntimeLinkFacts, rootUid: number): string | null {
	if (facts.type !== 'symlink') return `is a ${facts.type}, not the link root switches`;
	if (!isRoot(facts.uid, rootUid)) return `is owned by uid ${facts.uid}, not root`;
	return namedProblem(facts.text ?? '', facts.named, rootUid);
}

/**
 * Whether `current` is root's switch: absent (nothing installed yet), or a link owned by root whose
 * text is a version name beside it, naming a root-owned directory closed to group and others.
 * Anything else is a PROBLEM, refused — the directory is root's alone, so only root put it there:
 * never replaced on a guess. `link`: the path, and `copy`: whose link it is, for the words.
 */
export function runtimeLinkVerdict(
	link: string,
	facts: RuntimeLinkFacts | null,
	rootUid: number,
	copy = "root's agent runtime copy",
): { readonly active: string | null; readonly problem: string | null } {
	if (facts === null) return { active: null, problem: null };
	const why = linkProblem(facts, rootUid);
	if (why === null) return { active: facts.text, problem: null };
	return {
		active: null,
		problem: `${copy}: its link '${link}' ${why} — remove ${dirname(link)} as root (the next provision apply rebuilds it)`,
	};
}

/** What a switch leaves to remove: every entry of a root copy's real directory but `current` and the names in `keep`. */
export function runtimeRemovals(
	entries: readonly RuntimeRootEntry[],
	keep: ReadonlySet<string>,
): RuntimeRootEntry[] {
	return entries
		.filter((entry) => entry.name !== AGENT_RUNTIME_CURRENT && !keep.has(entry.name))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export type AgentRuntimeDecision =
	| { readonly install: true; readonly why: 'absent' | 'digest' }
	| { readonly install: false; readonly why: 'same' };

/** Install when nothing (readable) is installed or the installed digest is not this agent's (the rotator's rule). */
export function agentRuntimeDecision(
	installedText: string | null,
	ownDigest: string,
): AgentRuntimeDecision {
	const installed = parseRendererVersion(installedText);
	if (installed === null) return { install: true, why: 'absent' };
	return installed.digest === ownDigest
		? { install: false, why: 'same' }
		: { install: true, why: 'digest' };
}

/** The VERSION body the install writes last. */
export function renderAgentRuntimeVersion(digest: string, from: string): string {
	const version: RendererVersion = { grammar: AGENT_RUNTIME_GRAMMAR, digest, from };
	return renderRendererVersion(version);
}

/**
 * ONE INSTANCE'S FAPOLICYD RULE SET (C7 campaign 2026-11-30, S4: RHEL 10.2, fapolicyd running with
 * its defaults) — what `provision apply` writes as `40-dedalo-pubhost-<instance>.rules` through the
 * one renderer (fapolicyd_rules.ts: its header says why directories and never trust entries, and
 * why the name sorts where it does). DERIVED from the layout, never from an argument:
 *
 *   allow perm=execute all : dir=<host_base>/runtime/<instance>/
 *       root's agent runtime copy (agent_runtime.ts, owner ruling 2026-12-16, RCZ-057): the Bun the
 *       agent and both v2 units run, beside the agent's code they run — every version directory
 *       (`<digest>/`) the `current` link switches between (finding 7);
 *   allow perm=execute all : dir=<dirname(bun_bin)>/
 *       the instance's pinned Bun — no unit runs it any more: root's own commands do (`provision
 *       apply`, the guided install's re-run), on agent_dir, the SOURCE the copy is made from;
 *   allow perm=open dir=<runtime>/ : dir=<tree>/        one line per runtime and tree of instanceTrees():
 *       <agent_dir>      the agent's code as root's commands run it (the copy's source);
 *       <state_root>     the instance's state: every v2 release (its code and its node_modules) —
 *                        the directory, so a release installed tomorrow needs nothing: no trust
 *                        entry, no root step at a push — and the shared API config, the marker,
 *                        the audit trail and the rule files, all written by the agent or by root;
 *       <config_base>/<instance>         what the provisioner wrote for the instance;
 *       <INIT_BASE>/<instance>           the guided install's own state: its journal,
 *                        and the templates it keeps for re-runs (one is a PHP sample);
 *       <host_base>      the host-wide state root's: the agent runtime copy (the code the
 *                        agent runs), the host-map renderer's and audit rotator's copies, the
 *                        policy module's source;
 *   allow perm=open dir=<dirname(bun_bin)>/ : path=<config_base>/<instance>.json
 *       the declaration — one file: the directory holds every other instance's;
 *   nginx `conf_d` — the same lines for root's host-map renderer (its own Bun and its own copy of
 *       the code, both under `<host_base>/map_renderer/`);
 *   allow perm=open all : dir=<state_root>/publication_api/v1/releases/      (v1 served)
 *   allow perm=open all : dir=<state_root>/publication_api/v1/shared/        (v1 served)
 *       a v1 release is PHP, and it `require`s the instance's config from shared/: php-fpm serves
 *       it, `php -l` checks it, and (allow_filesystem_mark = 1) the web server reads its files —
 *       no Bun. Every program may OPEN them (fapolicyd_rules.ts openTrees says what that gives);
 *   allow perm=open all : path=<the instance's polkit rule>
 *       polkitd reads its rules as language files (application/javascript): with
 *       allow_filesystem_mark = 1 an unlisted rule fails to load and the agent's grant is gone
 *       (measured, RHEL 10.2 two-machine drill, 2026-10-09).
 *
 * WHAT THIS REPLACED. `trust.d/dedalo_<instance>` listed `<path> <size> <sha256>` for bun_bin, every
 * file of agent_dir, the polkit rule and every file of each API's current and previous release,
 * rewritten by a root oneshot the agent started at every install and rollback. ONE v2 release is
 * 40 713 files (its node_modules): fapolicyd's trust database (LMDB, 15 MiB by default) answered
 * `MDB_MAP_FULL`, kept its previous contents, and the first push of a fresh host was refused
 * `trust_failed` — blamed on a 20 s timeout. The trade against that design, stated: a trust entry
 * carries a hash (with `integrity = sha256`, a file changed after it was trusted is denied); a
 * directory rule does not. The releases are written by the agent's account alone, which is the
 * account that asked root to trust them — the hash never protected against it.
 *
 * THE TREES ARE EVERYTHING OF DÉDALO'S THE RUNTIME OPENS (review febefad040 F2). With the per-file
 * trust retired, this file is ALL that admits the installed Bun: the agent, the v2 service, and
 * `provision init` on a re-run (deploy/install.sh hands over to the installed Bun; the every-file
 * rule is the staged Bun's alone). fapolicyd's 70-trusted-lang denies EVERY program an untrusted
 * file it types as a language, wherever it lies — so a re-run died hashing the PHP sample it
 * keeps (`<INIT_BASE>/<instance>/kept/sample.server_config_api.php`), outside the two trees the
 * file named then. The list is not kept by hand against that: tests/init_run.test.ts records
 * every path whose content init opens under the installed Bun, in every scenario of that file,
 * and holds each one to runtimeOpenClass() below — named by this file, or the host's own.
 *
 * THE RUNTIME DIRECTORY IS JUDGED, NEVER ASSUMED (fapolicyd_rules.ts RootOnlyRuntime): the execute
 * line lets every account run any program under it, so it and every directory above it is a real
 * directory, root's, closed to group and others — the law the plan already holds bun_bin to
 * (plan.ts judgeAncestors), read here from the same observed facts. And it holds the Bun ALONE
 * (runtimeStrangers): a bun_bin declared in a shared program directory gets no rule.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import { basename, dirname } from 'node:path';
import type {
	FapolicydRules,
	RootOnlyRuntime,
	RuntimeJudgeOptions,
	RuntimeLstat,
	RuntimeVerdict,
} from './fapolicyd_rules';
import {
	FAPOLICYD_RULE_DIR,
	fapolicydRulesCover,
	judgeRuntimeDir,
	RECOMMENDED_RUNTIME_ROOT,
} from './fapolicyd_rules';
import type { AgentLayout } from './layout';
import { initFapolicydRulesName } from './layout';
import { INIT_BASE } from './lock';

/** Who the rendered file names as its writer. */
export function instanceRulesWriter(instance: string): string {
	return `the publication host provisioner (instance ${instance})`;
}

/**
 * THE GUIDED INSTALL'S OWN RULE SET (fapolicyd_rules.ts header: the installer's own runtime): the
 * staged Bun's directory may run, and open every file. `runtime` is judgeClosedRuntimeDir's.
 * deploy/install.sh writes these bytes (its twin `init_rules_text`).
 */
export function installerFapolicydRules(
	instance: string,
	runtime: RootOnlyRuntime,
): FapolicydRules {
	return {
		...installRunFapolicydRules(instance, [runtime], []),
		writer: `deploy/install.sh (the guided install of instance ${instance})`,
	};
}

/**
 * The same file as init rewrites it for `bun.install` (init/bun_admit.ts, C8 campaign S4 F1): the
 * CLOSED runtimes (the staged Bun's directory when there is one, and the extract directory) may run
 * and open every file; the directory of the Bun being installed may only RUN. Same name (one file
 * of the guided install's) — install.sh's next run puts its own bytes back, init withdraws it when
 * its run ends.
 */
export function installRunFapolicydRules(
	instance: string,
	closed: readonly RootOnlyRuntime[],
	executeOnly: readonly RootOnlyRuntime[],
): FapolicydRules {
	return {
		name: initFapolicydRulesName(instance),
		writer: `provision init (the guided install of instance ${instance}, installing its Bun)`,
		runtimes: closed,
		trees: [],
		...(executeOnly.length > 0 ? { executeOnly } : {}),
		everyFile: true,
	};
}

/**
 * The directories whose Bun the rules let run: the instance's (root's own commands on agent_dir),
 * root's agent runtime copy (RCZ-057: the agent and v2 units run `<dir>/bun`, never the pinned Bun),
 * root's audit-rotator copy (RCY-100: the hourly root rotation runs `<dir>/bun`), and on nginx
 * `conf_d` root's host-map renderer's.
 */
export function instanceRuntimeDirs(
	layout: AgentLayout,
): { readonly dir: string; readonly created: boolean }[] {
	return [
		{ dir: dirname(layout.bunBin), created: false },
		// The plan creates the runtime copy's directory itself (root 0755) and fills it from agent_dir:
		// the instance's REAL directory, never `current` (a link: fapolicyd matches the resolved path,
		// so one rule covers every version directory beside it — finding 7).
		{ dir: layout.agentRuntimeRoot, created: true },
		// The plan creates the rotator's and the renderer's real directories itself (root 0755), each
		// holding `current` and its version directories like the runtime copy's: the REAL directory is
		// named, never `current` (coordinator ruling 2026-12-17) — a level not there yet is its own.
		{ dir: layout.auditRotatorRoot, created: true },
		{ dir: layout.rulesApplierRoot, created: true },
		...(layout.web.nginxMap === 'conf_d'
			? [{ dir: layout.host.mapRendererRoot, created: true }]
			: []),
	];
}

/** `<INIT_BASE>/<instance>`: the guided install's own state (its journal, the kept templates, the stage). */
export function initStateDir(instance: string): string {
	return `${INIT_BASE}/${instance}`;
}

/** `path` is `tree` or lies under it. */
function within(tree: string, path: string): boolean {
	return path === tree || path.startsWith(`${tree}/`);
}

/**
 * The trees those runtimes open (see the header): the agent's code, the instance's state, what
 * the provisioner wrote for it, the guided install's state, and the host-wide state (the renderer's
 * own copy lies there). A tree inside another named one is not named twice.
 */
export function instanceTrees(layout: AgentLayout): string[] {
	const all = [
		layout.agentDir,
		layout.state.root,
		layout.instanceDir,
		initStateDir(layout.instance),
		layout.host.base,
	];
	return all.filter(
		(tree, index) =>
			!all.some(
				(other, at) => at !== index && within(other, tree) && (other !== tree || at < index),
			),
	);
}

/** The single files those runtimes open: the declaration (its directory holds every instance's). */
export function instanceRuntimeFiles(layout: AgentLayout): string[] {
	return instanceTrees(layout).some((tree) => within(tree, layout.declarationPath))
		? []
		: [layout.declarationPath];
}

/** The v1 trees, when v1 is served: PHP, opened by programs that are not Bun — the releases, and the config they require. */
export function instanceOpenTrees(layout: AgentLayout): string[] {
	return layout.v1 === null ? [] : [layout.v1.dirs.releases, layout.v1.dirs.shared];
}

export type InstanceRules =
	| { readonly ok: true; readonly rules: FapolicydRules }
	| { readonly ok: false; readonly reasons: readonly string[] };

/** The names in one directory, or null when it could not be listed. */
export type RuntimeListing = (dir: string) => readonly string[] | null;

/** How many strangers a refusal names before it counts the rest. */
const STRANGERS_NAMED = 5;

/**
 * WHAT A BUN DIRECTORY HOLDS BESIDE THE BUN (review febefad040 F5). The execute line names the
 * DIRECTORY of bun_bin, whole: every program in it may be run by every account. Root's alone is
 * not enough — a declared `/usr/local/bin/bun` is in a directory that is root's alone, and the
 * line would let every account run everything else an administrator ever put in /usr/local/bin,
 * past fapolicyd. So the directory holds the Bun and what is Bun's own, or no rule is written:
 * `bunx` (the second name Bun's installer gives the same binary) and the temp init writes the
 * binary through (host_io.ts initTempPath: a crash's leftover, removed by the next install).
 */
export function runtimeStrangers(bunBin: string, names: readonly string[]): string[] {
	const bun = basename(bunBin);
	const own = new Set([bun, 'bunx', `.${bun}.dedalo-init.tmp`]);
	return names.filter((name) => !own.has(name)).sort();
}

/**
 * May an execute rule name `bun`'s directory, for a Bun at `bun`? — THE ONE DOOR (RCY-123). Every
 * writer of an execute rule for a Bun asks it: the instance's own rule file (judgedRuntime), the
 * install's own Bun (init/bun_admit.ts) and the work system's (init/pair.ts workRuleFiles).
 * Two laws, both needed: the directory and every one above it are root's alone (judgeRuntimeDir),
 * and the directory holds the Bun and nothing else (runtimeStrangers) — root's-alone was the
 * only judgement once, and a /usr/local/bin/bun rendered "every account may run every program
 * under /usr/local/bin/". A directory that could not be listed is refused: what else it holds is
 * unknown. `strangers` says which law refused (the callers word their advice by it).
 */
export function executeRuleRuntime(
	bun: string,
	lstat: RuntimeLstat,
	list: RuntimeListing,
	options: RuntimeJudgeOptions = {},
): RuntimeVerdict | { readonly ok: false; readonly reason: string; readonly strangers: true } {
	const dir = dirname(bun);
	const verdict = judgeRuntimeDir(dir, lstat, options);
	if (!verdict.ok) return verdict;
	const names = options.absent === 'root_creates' && lstat(dir) === null ? [] : list(dir);
	if (names === null)
		return {
			ok: false,
			reason: `${dir} could not be listed (what else it holds is unknown)`,
			strangers: true,
		};
	const strangers = runtimeStrangers(bun, names);
	if (strangers.length === 0) return verdict;
	const shown = strangers
		.slice(0, STRANGERS_NAMED)
		.map((name) => JSON.stringify(name).slice(1, -1));
	const rest =
		strangers.length > shown.length ? ` and ${strangers.length - shown.length} more` : '';
	return { ok: false, reason: `${dir} also holds ${shown.join(', ')}${rest}`, strangers: true };
}

/** One runtime directory judged: the value an execute rule may name, or why none is rendered for it. */
function judgedRuntime(
	layout: AgentLayout,
	entry: { readonly dir: string; readonly created: boolean },
	lstat: RuntimeLstat,
	list: RuntimeListing,
): RootOnlyRuntime | string {
	// The renderer's directory is created and filled by the plan itself: nothing of anyone else's is
	// in it, so only the tree is judged. The Bun's directory passes the one door.
	const verdict = entry.created
		? judgeRuntimeDir(entry.dir, lstat, { absent: 'root_creates' })
		: executeRuleRuntime(layout.bunBin, lstat, list);
	if (verdict.ok) return verdict.runtime;
	if ('strangers' in verdict)
		return `${verdict.reason}, which the same rule would let every account run. Bun belongs in a directory of its own: install it under ${RECOMMENDED_RUNTIME_ROOT}/<version>/ (root-owned, mode 0755), declare that path as bun_bin, then run the guided install again`;
	return `${verdict.reason}. A rule lets every account run any program under the directory it names, so that directory and every one above it must be root's alone`;
}

/** Each runtime directory judged root's alone — and the Bun's, the Bun's alone; a refusal is said with what the rule would have given away. */
function judgedRuntimes(
	layout: AgentLayout,
	lstat: RuntimeLstat,
	list: RuntimeListing,
	reasons: string[],
): RootOnlyRuntime[] {
	const runtimes: RootOnlyRuntime[] = [];
	for (const entry of instanceRuntimeDirs(layout)) {
		const judged = judgedRuntime(layout, entry, lstat, list);
		if (typeof judged === 'string')
			reasons.push(`fapolicyd: no rule can let the Bun under ${entry.dir} run — ${judged}`);
		else runtimes.push(judged);
	}
	return runtimes;
}

/** The paths a rule line cannot carry, said by name. */
function unnameable(paths: readonly string[]): string[] {
	return paths
		.filter((path) => !FAPOLICYD_RULE_DIR.test(path))
		.map(
			(path) =>
				`fapolicyd: '${JSON.stringify(path).slice(1, -1)}' cannot be named in a rule (a space or a sign fapolicyd reads apart) — move it to a plain path`,
		);
}

/** THE DERIVATION (see the header). `lstat`: the host as observed, never followed; `list`: what the Bun's directory holds. */
export function instanceFapolicydRules(
	layout: AgentLayout,
	lstat: RuntimeLstat,
	list: RuntimeListing,
): InstanceRules {
	const fapolicyd = layout.fapolicyd;
	if (fapolicyd === null)
		throw new Error(`fapolicyd rules: '${layout.instance}' has none (fapolicyd is not installed)`);
	const reasons: string[] = [];
	const runtimes = judgedRuntimes(layout, lstat, list, reasons);
	const trees = instanceTrees(layout);
	const openTrees = instanceOpenTrees(layout);
	const runtimeFiles = instanceRuntimeFiles(layout);
	const openFiles = [layout.polkitPath];
	reasons.push(...unnameable([...trees, ...runtimeFiles, ...openTrees, ...openFiles]));
	if (reasons.length > 0) return { ok: false, reasons };
	return {
		ok: true,
		rules: {
			name: fapolicyd.rulesName,
			writer: instanceRulesWriter(layout.instance),
			runtimes,
			trees,
			runtimeFiles,
			openTrees,
			openFiles,
		},
	};
}

/**
 * THE HOST'S OWN FILES: what a host program reads as ITS configuration, in its own format, with
 * or without Dédalo — the kernel's views, the system's and the web server's configuration (ours
 * among it: a unit, a pool, a sudoers file are that program's files once written). fapolicyd's
 * verdict on such a file is the host's: a file there that it denies is denied to the program it
 * is for, and no rule of an instance may open another program's configuration tree. NOT here, and
 * so held to the rule file: every directory that is Dédalo's alone.
 */
export const HOST_OWN_READS: readonly RegExp[] = Object.freeze([
	/^\/proc\//,
	/^\/sys\//,
	/^\/etc\//,
	/^\/usr\/lib\//,
	/^\/run\//,
]);

export type RuntimeOpenClass = 'rule' | 'declaration' | 'host';

/**
 * THE CENSUS'S JUDGE (review febefad040 F2): how a file whose content the instance's Bun opens is
 * admitted on a fapolicyd host, or null — NOTHING admits it, and a file there that fapolicyd types
 * as a language stops the run with EPERM.
 *   'rule'         the instance's rule file names it for that Bun (the rendered lines, read back);
 *   'declaration'  another instance's declaration, `<config_base>/<name>.json`: read to derive the
 *                  host-wide facts, parsed as JSON or refused — never a language file;
 *   'host'         the host's own (HOST_OWN_READS), outside Dédalo's configuration base.
 */
export function runtimeOpenClass(
	layout: AgentLayout,
	rulesText: string,
	path: string,
): RuntimeOpenClass | null {
	if (fapolicydRulesCover([rulesText], layout.bunBin, path)) return 'rule';
	if (within(layout.configBase, path))
		return dirname(path) === layout.configBase && path.endsWith('.json') ? 'declaration' : null;
	return HOST_OWN_READS.some((pattern) => pattern.test(path)) ? 'host' : null;
}

/**
 * ONE INSTANCE'S FAPOLICYD RULE SET (C7 campaign 2026-11-30, S4: RHEL 10.2, fapolicyd running with
 * its defaults) — what `provision apply` writes as `40-dedalo-pubhost-<instance>.rules` through the
 * one renderer (fapolicyd_rules.ts: its header says why directories and never trust entries, and
 * why the name sorts where it does). DERIVED from the layout, never from an argument:
 *
 *   allow perm=execute all : dir=<dirname(bun_bin)>/
 *       the instance's pinned Bun (the agent's and the v2 service's runtime) may run;
 *   allow perm=open dir=<dirname(bun_bin)>/ : dir=<agent_dir>/
 *       it may open the agent's own code (root's, read-only to the agent);
 *   allow perm=open dir=<dirname(bun_bin)>/ : dir=<state_root>/publication_api/v2/releases/
 *       and every v2 release (its code and its node_modules) — the directory, so a release
 *       installed tomorrow needs nothing: no trust entry, no root step at a push;
 *   nginx `conf_d` — the same two kinds of line for root's host-map renderer (its own Bun and its
 *       own copy of the code, both under `<host>/map_renderer/`);
 *   allow perm=open all : dir=<state_root>/publication_api/v1/releases/      (v1 served)
 *       a v1 release is PHP: php-fpm serves it, `php -l` checks it, and (allow_filesystem_mark = 1)
 *       the web server reads its files — no Bun. Every program may OPEN it; none may run from it;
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
 * THE RUNTIME DIRECTORY IS JUDGED, NEVER ASSUMED (fapolicyd_rules.ts RootOnlyRuntime): the execute
 * line lets every account run any program under it, so it and every directory above it is a real
 * directory, root's, closed to group and others — the law the plan already holds bun_bin to
 * (plan.ts judgeAncestors), read here from the same observed facts.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import { dirname } from 'node:path';
import type { FapolicydRules, RootOnlyRuntime, RuntimeLstat } from './fapolicyd_rules';
import { FAPOLICYD_RULE_DIR, judgeRuntimeDir } from './fapolicyd_rules';
import type { AgentLayout } from './layout';
import { initFapolicydRulesName } from './layout';

/** Who the rendered file names as its writer. */
export function instanceRulesWriter(instance: string): string {
  return `the publication host provisioner (instance ${instance})`;
}

/**
 * THE GUIDED INSTALL'S OWN RULE SET (fapolicyd_rules.ts header: the installer's own runtime): the
 * staged Bun's directory may run, and open every file. `runtime` is judgeClosedRuntimeDir's.
 * deploy/install.sh writes these bytes (its twin `init_rules_text`).
 */
export function installerFapolicydRules(instance: string, runtime: RootOnlyRuntime): FapolicydRules {
  return {
    name: initFapolicydRulesName(instance),
    writer: `deploy/install.sh (the guided install of instance ${instance})`,
    runtimes: [runtime],
    trees: [],
    everyFile: true,
  };
}

/** The directories whose Bun the rules let run: the instance's, and on nginx `conf_d` root's host-map renderer's. */
export function instanceRuntimeDirs(layout: AgentLayout): { readonly dir: string; readonly created: boolean }[] {
  return [
    { dir: dirname(layout.bunBin), created: false },
    // The plan creates the renderer's directory itself (root 0755): a level not there yet is its own.
    ...(layout.web.nginxMap === 'conf_d' ? [{ dir: layout.host.mapRendererDir, created: true }] : []),
  ];
}

/** The trees those runtimes open: the agent's code, the v2 releases, and the renderer's own copy. */
export function instanceTrees(layout: AgentLayout): string[] {
  return [layout.agentDir, layout.state.apis.v2.releases, ...(layout.web.nginxMap === 'conf_d' ? [layout.host.mapRendererDir] : [])];
}

/** The v1 releases, when v1 is served: PHP, opened by programs that are not Bun. */
export function instanceOpenTrees(layout: AgentLayout): string[] {
  return layout.v1 === null ? [] : [layout.v1.dirs.releases];
}

export type InstanceRules = { readonly ok: true; readonly rules: FapolicydRules } | { readonly ok: false; readonly reasons: readonly string[] };

/** Each runtime directory judged root's alone; a refusal is said with what the rule would have given away. */
function judgedRuntimes(layout: AgentLayout, lstat: RuntimeLstat, reasons: string[]): RootOnlyRuntime[] {
  const runtimes: RootOnlyRuntime[] = [];
  for (const { dir, created } of instanceRuntimeDirs(layout)) {
    const verdict = judgeRuntimeDir(dir, lstat, created ? { absent: 'root_creates' } : {});
    if (verdict.ok) runtimes.push(verdict.runtime);
    else reasons.push(`fapolicyd: no rule can let the Bun under ${dir} run — ${verdict.reason}. A rule lets every account run any program under the directory it names, so that directory and every one above it must be root's alone`);
  }
  return runtimes;
}

/** The paths a rule line cannot carry, said by name. */
function unnameable(paths: readonly string[]): string[] {
  return paths
    .filter(path => !FAPOLICYD_RULE_DIR.test(path))
    .map(path => `fapolicyd: '${JSON.stringify(path).slice(1, -1)}' cannot be named in a rule (a space or a sign fapolicyd reads apart) — move it to a plain path`);
}

/** THE DERIVATION (see the header). `lstat`: the host as observed, never followed. */
export function instanceFapolicydRules(layout: AgentLayout, lstat: RuntimeLstat): InstanceRules {
  const fapolicyd = layout.fapolicyd;
  if (fapolicyd === null) throw new Error(`fapolicyd rules: '${layout.instance}' has none (fapolicyd is not installed)`);
  const reasons: string[] = [];
  const runtimes = judgedRuntimes(layout, lstat, reasons);
  const trees = instanceTrees(layout);
  const openTrees = instanceOpenTrees(layout);
  const openFiles = [layout.polkitPath];
  reasons.push(...unnameable([...trees, ...openTrees, ...openFiles]));
  if (reasons.length > 0) return { ok: false, reasons };
  return { ok: true, rules: { name: fapolicyd.rulesName, writer: instanceRulesWriter(layout.instance), runtimes, trees, openTrees, openFiles } };
}

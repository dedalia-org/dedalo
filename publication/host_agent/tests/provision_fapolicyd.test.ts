/**
 * FAPOLICYD IN THE PROVISIONER (C7 campaign 2026-11-30, S4: RHEL 10.2, fapolicyd's defaults). ONLY
 * where fapolicyd is installed (derive()'s DeriveHost.fapolicyd) an instance gets ONE RULE FILE,
 * `/etc/fapolicyd/rules.d/40-dedalo-pubhost-<instance>.rules` — its Bun directory may run and open
 * the agent's code and the releases BY DIRECTORY — written by `provision apply` on drift, loaded
 * (`fagenrules --load`) in the tail BEFORE any unit starts. Nothing is added to fapolicyd's trust
 * database: the trust file this replaced listed every file of every release (40 713 lines for one
 * v2 release) and overflowed it at the first push. Held here:
 *
 *   - the rule set, line by line, per shape (v2 only, v1 + v2, nginx conf_d) — and that it does
 *     not change when a release arrives (the regression: nothing to do at a push);
 *   - what is right about the file's owner (root:fapolicyd is, as fapolicyd's own files are);
 *   - the upgrade: a host that has the retired trust file, its oneshot unit and its record loses
 *     all three — only when they are ours — and fapolicyd is told;
 *   - a failed load is said with fapolicyd's own words;
 *   - fapolicyd uninstalled: the rule file is retired — only when it is ours.
 */
import { describe, expect, test } from 'bun:test';
import { dirname, join } from 'node:path';
import { apply, fapolicydFailure } from '../src/provision/apply';
import { EXIT } from '../src/provision/cli';
import { instanceFapolicydRules, instanceTrees, runtimeStrangers } from '../src/provision/fapolicyd_instance';
import { fapolicydRuleLines, fapolicydRulesCover, fapolicydRulesPath, isOurFapolicydRules, renderFapolicydRules } from '../src/provision/fapolicyd_rules';
import { stamp } from '../src/provision/hash';
import type { AgentLayout, HostDeclaration } from '../src/provision/layout';
import { derive, fapolicydRulesName, instanceFapolicydRulesPath } from '../src/provision/layout';
import type { Action, HostState } from '../src/provision/plan';
import { describe as describeAction, fapolicydLoadedRecord, PlanRefused, plan, planReport, renderAll, runtimeLstat } from '../src/provision/plan';
import { agentEnvVars } from '../src/provision/render/env';
import { restartOwedPath } from '../src/provision/restart_owed';
import { encodeRecord, parseRecord, recordPath, TRUST_KIND, TRUST_UNIT_KIND } from '../src/provision/retire';
import { unixDeclaration, v2OnlySiteDeclaration } from './fixtures/provision_declaration';
import { applyByCli } from './support/apply_by_cli';
import { FakeInitHost } from './support/provision_fake_host';

const RULES_DIR = '/etc/fapolicyd/rules.d';
const RULES_FILE = `${RULES_DIR}/40-dedalo-pubhost-test.rules`;
/** What a host provisioned before this change carries (the retired design). */
const TRUST_FILE = '/etc/fapolicyd/trust.d/dedalo_test';
const TRUST_UNIT = '/etc/systemd/system/dedalo-pubhost-trust-test.service';
const TRUST_RESULT = '/etc/dedalo_publication_host/test/fapolicyd_trust.json';
const LOADED_RECORD = '/etc/dedalo_publication_host/test/fapolicyd_rules.loaded';

/** A Bun directory that holds the Bun alone. */
const ALONE = () => ['bun'];
const withFapolicyd = (decl: HostDeclaration = v2OnlySiteDeclaration()): AgentLayout => derive(decl, { fapolicyd: true });
const without = (): AgentLayout => derive(v2OnlySiteDeclaration());

class Host extends FakeInitHost {}

function host(layout: AgentLayout, seedRulesDir = true): Host {
  const h = new Host(layout, { os: 'el', selinux: 'absent' });
  h.seedDir('/var/lib');
  if (seedRulesDir) h.seedDir(RULES_DIR);
  h.seedFile(join(layout.agentDir, 'package.json'), '{"name":"agent"}');
  return h;
}

function refusals(layout: AgentLayout, state: HostState): readonly string[] {
  try {
    plan(layout, state);
  } catch (error) {
    if (error instanceof PlanRefused) return error.reasons;
    throw error;
  }
  throw new Error('the plan was not refused');
}

function converge(layout: AgentLayout, h: Host): Action[] {
  const actions = plan(layout, h.stateFor(layout));
  const report = apply(actions, h);
  if (!report.ok) throw new Error(`apply failed: ${report.failure?.detail}`);
  return actions;
}

const opsOf = (actions: readonly Action[]): string[] => actions.map(action => (action.op === 'restart' ? `restart ${action.unit}` : action.op));

/** The whole rule file the plan would write for `layout` (every runtime directory root's alone). */
function renderOf(layout: AgentLayout): string {
  const derived = instanceFapolicydRules(layout, () => ({ type: 'dir', uid: 0, mode: 0o755 }), ALONE);
  if (!derived.ok) throw new Error(derived.reasons.join('; '));
  return renderFapolicydRules(derived.rules);
}

/** The rule lines the plan would write for `layout` on a host where every runtime directory is root's alone. */
function linesOf(layout: AgentLayout): string[] {
  const derived = instanceFapolicydRules(layout, () => ({ type: 'dir', uid: 0, mode: 0o755 }), ALONE);
  if (!derived.ok) throw new Error(derived.reasons.join('; '));
  return fapolicydRuleLines(derived.rules);
}

describe('rendered only where fapolicyd is installed', () => {
  test('no fapolicyd: no rule file, no env key', () => {
    expect(without().fapolicyd).toBeNull();
    expect(Object.keys(agentEnvVars(without()))).not.toContain('FAPOLICYD_RULES_FILE');
  });

  test('fapolicyd: the layout names ONE rule file, read before every rule of fapolicyd that denies; the env names it', () => {
    const layout = withFapolicyd();
    expect(layout.fapolicyd).toEqual({ rulesName: 'pubhost-test', rules: RULES_FILE, legacyResult: TRUST_RESULT, loaded: LOADED_RECORD });
    expect(agentEnvVars(layout)).toMatchObject({ FAPOLICYD_RULES_FILE: RULES_FILE });
    // layout.ts spells the path itself (it may not import the renderer): held equal to the renderer's.
    expect(instanceFapolicydRulesPath('test')).toBe(fapolicydRulesPath(fapolicydRulesName('test')));
    expect(instanceFapolicydRulesPath('a_b9')).toBe(fapolicydRulesPath('pubhost-a_b9'));
  });

  test('the retired trust oneshot is rendered by nothing: no unit, no polkit pair, no env key — with or without fapolicyd', () => {
    for (const layout of [without(), withFapolicyd()]) {
      expect(renderAll(layout).some(art => (art.kind as string) === TRUST_UNIT_KIND || art.path.includes('dedalo-pubhost-trust'))).toBe(false);
      expect(Object.keys(agentEnvVars(layout)).filter(key => key.startsWith('TRUST_'))).toEqual([]);
    }
    // fapolicyd adds nothing to what the agent may ask systemd for.
    const body = (layout: AgentLayout) => renderAll(layout).find(art => art.kind === 'polkit')?.body;
    expect(body(withFapolicyd())).toBe(body(without()) as string);
    expect(body(withFapolicyd())).not.toContain('dedalo-pubhost-trust');
  });
});

describe('the rule set: by directory, derived from the layout', () => {
  test("a v2-only site: the Bun directory may run; it may open everything of Dédalo's it reads — the agent code, the instance's state (the v2 releases in it), its configuration, the guided install's state, the host-wide state — and its declaration; polkitd may read the instance rule", () => {
    const layout = withFapolicyd();
    const bunDir = dirname(layout.bunBin);
    // RCY-100: root's audit-rotator copy runs its own Bun (`<auditRotatorRoot>/<digest>/bun`) — a runtime
    // like the instance's, named by its REAL directory (fapolicyd matches the resolved path, never `current`).
    const rotator = layout.auditRotatorRoot;
    const applier = layout.rulesApplierRoot;
    // RCZ-057: root's agent runtime copy — the Bun the agent and v2 run — is a runtime the same way.
    // The instance's REAL runtime directory, never `current` (fapolicyd matches resolved paths: finding 7).
    const runtime = layout.agentRuntimeRoot;
    const opens = (dir: string) => [
      `allow perm=open dir=${dir}/ : dir=${layout.agentDir}/`,
      `allow perm=open dir=${dir}/ : dir=${layout.state.root}/`,
      `allow perm=open dir=${dir}/ : dir=${layout.instanceDir}/`,
      `allow perm=open dir=${dir}/ : dir=/var/lib/dedalo_publication_host_init/test/`,
      `allow perm=open dir=${dir}/ : dir=${layout.host.base}/`,
    ];
    expect(rotator).toBe('/var/lib/dedalo_publication_host/_host/audit_rotator/test');
    expect(linesOf(layout)).toEqual([
      `allow perm=execute all : dir=${bunDir}/`,
      `allow perm=execute all : dir=${runtime}/`,
      `allow perm=execute all : dir=${rotator}/`,
      `allow perm=execute all : dir=${applier}/`,
      ...opens(bunDir),
      ...opens(runtime),
      ...opens(rotator),
      ...opens(applier),
      `allow perm=open dir=${bunDir}/ : path=${layout.declarationPath}`,
      `allow perm=open dir=${runtime}/ : path=${layout.declarationPath}`,
      `allow perm=open dir=${rotator}/ : path=${layout.declarationPath}`,
      `allow perm=open dir=${applier}/ : path=${layout.declarationPath}`,
      `allow perm=open all : path=${layout.polkitPath}`,
    ]);
    // The rotator's own entry is covered, and opened: its copy lies under the host base.
    expect(fapolicydRulesCover([renderOf(layout)], join(rotator, 'bun'), join(rotator, 'src', 'audit_rotate_main.ts'))).toBe(true);
    // The agent's and v2's Bun (the copy) opens its own code, and v2's releases.
    expect(fapolicydRulesCover([renderOf(layout)], join(runtime, 'bun'), join(runtime, 'src', 'index.ts'))).toBe(true);
    expect(fapolicydRulesCover([renderOf(layout)], join(runtime, 'bun'), join(layout.state.apis.v2.releases, '7.0.1_aaaaaaa', 'src', 'index.ts'))).toBe(true);
    // The releases are named by the state root that holds them: a release installed tomorrow is covered.
    const text = renderOf(layout);
    expect(fapolicydRulesCover([text], layout.bunBin, join(layout.state.apis.v2.releases, '7.0.1_aaaaaaa', 'node_modules', 'zod', 'index.js'))).toBe(true);
    expect(fapolicydRulesCover([text], layout.bunBin, join(layout.state.apis.v2.shared, '.env'))).toBe(true);
    // One file of the configuration base, never the base: another instance's directory is not opened.
    expect(fapolicydRulesCover([text], layout.bunBin, join(layout.configBase, 'other', 'credentials', 'SERVICE_TOKEN'))).toBe(false);
    expect(fapolicydRulesCover([text], layout.bunBin, join(layout.configBase, 'other.json'))).toBe(false);
    expect(fapolicydRulesCover([text], layout.bunBin, '/var/lib/dedalo_publication_host_init/other/kept/sample.server_config_api.php')).toBe(false);
  });

  test('a tree inside another named tree is not named twice (a state root that holds the agent code)', () => {
    const layout = withFapolicyd();
    const nested = { ...layout, agentDir: join(layout.state.root, 'host_agent') } as AgentLayout;
    expect(instanceTrees(nested)).toEqual([layout.state.root, layout.instanceDir, '/var/lib/dedalo_publication_host_init/test', layout.host.base]);
    expect(instanceTrees({ ...layout, agentDir: layout.state.root } as AgentLayout)).toEqual(instanceTrees(nested));
  });

  test('v1 served: its releases are PHP — every program may OPEN them (php-fpm, php -l, the web server); nothing may run from them', () => {
    const layout = withFapolicyd(unixDeclaration());
    const lines = linesOf(layout);
    const v1 = layout.v1?.dirs.releases as string;
    expect(lines).toContain(`allow perm=open all : dir=${v1}/`);
    // Review febefad040 F9: a release requires the instance's config from shared/, PHP as well — the same programs open it.
    expect(lines).toContain(`allow perm=open all : dir=${layout.v1?.dirs.shared}/`);
    // …for every program: the instance's own Bun is one of them (cover reads the "all" lines too).
    expect(fapolicydRulesCover([renderOf(layout)], layout.bunBin, join(layout.v1?.dirs.shared as string, 'server_config_api.php'))).toBe(true);
    expect(lines.filter(line => line.startsWith('allow perm=execute'))).toEqual([
      `allow perm=execute all : dir=${dirname(layout.bunBin)}/`,
      `allow perm=execute all : dir=${layout.agentRuntimeRoot}/`,
      `allow perm=execute all : dir=${layout.auditRotatorRoot}/`,
      `allow perm=execute all : dir=${layout.rulesApplierRoot}/`,
    ]);
    expect(lines.some(line => line.includes('perm=any'))).toBe(false);
  });

  test("nginx conf_d: root's host-map renderer (its own Bun, its own copy of the code) gets the same two kinds of line", () => {
    const layout = withFapolicyd(v2OnlySiteDeclaration({ web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } }));
    const renderer = layout.host.mapRendererRoot;
    const lines = linesOf(layout);
    expect(lines).toContain(`allow perm=execute all : dir=${renderer}/`);
    // Its own copy lies under the host-wide state root, which is named whole.
    expect(lines).toContain(`allow perm=open dir=${renderer}/ : dir=${layout.host.base}/`);
    expect(fapolicydRulesCover([renderOf(layout)], join(renderer, 'bun'), join(renderer, 'src', 'provision', 'host_map_renderer.ts'))).toBe(true);
  });

  test('no line names a file of a release, a hash or a trust flag: nothing here grows with a release', () => {
    for (const decl of [v2OnlySiteDeclaration(), unixDeclaration()]) {
      const text = linesOf(withFapolicyd(decl)).join('\n');
      expect(text).not.toMatch(/trust=|sha256|releases\/[^\n ]/);
    }
  });

  test('a Bun directory that is not root\'s alone gets NO rule: the derivation refuses naming fapolicyd and the level, and the plan writes nothing', () => {
    const layout = withFapolicyd();
    const bunDir = dirname(layout.bunBin);
    const loose = instanceFapolicydRules(layout, path => ({ type: 'dir', uid: 0, mode: path === bunDir ? 0o775 : 0o755 }), ALONE);
    expect(loose.ok).toBe(false);
    expect(loose.ok ? [] : loose.reasons).toEqual([
      `fapolicyd: no rule can let the Bun under ${bunDir} run — ${bunDir} is writable by group or others (0775). A rule lets every account run any program under the directory it names, so that directory and every one above it must be root's alone`,
    ]);
    const linked = instanceFapolicydRules(layout, path => ({ type: path === '/home' ? 'symlink' : 'dir', uid: 0, mode: 0o755 }), ALONE);
    expect(linked.ok ? '' : linked.reasons.join('\n')).toContain('/home is a symbolic link');
    const foreign = instanceFapolicydRules(layout, path => ({ type: 'dir', uid: path === '/home/example.org' ? 1000 : 0, mode: 0o755 }), ALONE);
    expect(foreign.ok ? '' : foreign.reasons.join('\n')).toContain("/home/example.org is not root's (uid 1000)");
    // The plan holds bun_bin to the same law before it reaches fapolicyd: refused, and no rule file is planned.
    const h = host(layout);
    const entry = h.entries.get(bunDir);
    if (entry === undefined) throw new Error('the fixture has no Bun directory');
    h.entries.set(bunDir, { ...entry, mode: 0o775 });
    expect(refusals(layout, h.stateFor(layout)).join('\n')).toContain(`'${bunDir}'`);
    expect(h.body(RULES_FILE)).toBeUndefined();
  });

  test('a path a rule cannot carry is refused by name, never rendered', () => {
    const layout = withFapolicyd();
    const spaced = { ...layout, agentDir: '/home/example.org/host agent' } as AgentLayout;
    const refused = instanceFapolicydRules(spaced, () => ({ type: 'dir', uid: 0, mode: 0o755 }), ALONE);
    expect(refused.ok ? '' : refused.reasons.join('\n')).toContain("fapolicyd: '/home/example.org/host agent' cannot be named in a rule");
    expect(() => instanceFapolicydRules(without(), () => null, ALONE)).toThrow('fapolicyd is not installed');
  });

  // Review febefad040 F5: the execute line names bun_bin's DIRECTORY whole. Root's alone was the
  // only judgement, and /usr/local/bin is root's alone: a declared /usr/local/bin/bun rendered
  // "every account may run every program under /usr/local/bin/", past fapolicyd.
  describe("the Bun's directory holds the Bun alone, or no rule is written", () => {
    const ROOTS = () => ({ type: 'dir', uid: 0, mode: 0o755 });
    const shared = (): AgentLayout => ({ ...withFapolicyd(), bunBin: '/usr/local/bin/bun' }) as AgentLayout;
    const reasonsOf = (layout: AgentLayout, names: readonly string[] | null): readonly string[] => {
      const derived = instanceFapolicydRules(layout, ROOTS, () => names);
      return derived.ok ? [] : derived.reasons;
    };

    test('a bun_bin declared in a shared program directory: refused, the strangers named, and where Bun belongs said', () => {
      expect(reasonsOf(shared(), ['bun', 'composer', 'wp'])).toEqual([
        "fapolicyd: no rule can let the Bun under /usr/local/bin run — /usr/local/bin also holds composer, wp, which the same rule would let every account run. Bun belongs in a directory of its own: install it under /opt/dedalo/bun/<version>/ (root-owned, mode 0755), declare that path as bun_bin, then run the guided install again",
      ]);
      const many = reasonsOf(shared(), ['bun', 'g', 'f', 'e', 'd', 'c', 'b', 'a']).join('\n');
      expect(many).toContain('also holds a, b, c, d, e and 2 more, which');
      // A name is printed as text, never as terminal control.
      expect(reasonsOf(shared(), ['bun', 'x\u001b[2Jy']).join('\n')).toContain('also holds x\\u001b[2Jy,');
    });

    test("what is Bun's own stays: bunx, and the temp init writes the binary through — under the name bun_bin has", () => {
      expect(reasonsOf(shared(), ['bun', 'bunx', '.bun.dedalo-init.tmp'])).toEqual([]);
      expect(runtimeStrangers('/opt/x/bun-1.4', ['bun-1.4', '.bun-1.4.dedalo-init.tmp', 'bun', '.bun.dedalo-init.tmp'])).toEqual(['.bun.dedalo-init.tmp', 'bun']);
    });

    test('a directory that could not be listed is refused: what it holds is unknown', () => {
      expect(reasonsOf(shared(), null).join('\n')).toContain('/usr/local/bin could not be listed (what else it holds is unknown)');
    });

    test('the plan: a stranger beside the Bun refuses it and writes nothing; removed, the same host converges', () => {
      const layout = withFapolicyd();
      const h = host(layout);
      const stranger = join(dirname(layout.bunBin), 'node');
      h.seedFile(stranger, 'ELF', 0o755);
      expect(refusals(layout, h.stateFor(layout)).join('\n')).toContain(`${dirname(layout.bunBin)} also holds node, which the same rule would let every account run`);
      expect(h.body(RULES_FILE)).toBeUndefined();
      h.entries.delete(stranger);
      converge(layout, h);
      expect(h.body(RULES_FILE)).toContain(`allow perm=execute all : dir=${dirname(layout.bunBin)}/`);
    });

    test("root's host-map renderer directory is the plan's own (it creates and fills it): its code beside its Bun is no stranger", () => {
      const layout = withFapolicyd(v2OnlySiteDeclaration({ web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } }));
      const derived = instanceFapolicydRules(layout, ROOTS, dir => (dir === layout.host.mapRendererRoot ? ['current', 'a'.repeat(64), 'identities.json'] : ['bun']));
      expect(derived.ok).toBe(true);
    });
  });

  test('runtimeLstat: the plan\'s own facts — root is the plan\'s root, a scratch trust root is not judged, an unobserved level is absent', () => {
    const paths = new Map([
      ['/scratch/opt', { type: 'dir' as const, uid: 501, gid: 20, mode: 0o755 }],
      ['/scratch/opt/other', { type: 'dir' as const, uid: 0, gid: 0, mode: 0o755 }],
    ]);
    const lstat = runtimeLstat({ paths, trustRoot: '/scratch' }, 501);
    expect(lstat('/')).toEqual({ type: 'dir', uid: 0, mode: 0o755 });
    expect(lstat('/scratch')).toEqual({ type: 'dir', uid: 0, mode: 0o755 });
    expect(lstat('/scratch/opt')).toEqual({ type: 'dir', uid: 0, mode: 0o755 });
    // Real root's directory under a scratch root whose "root" is uid 501: NOT the plan's root.
    expect(lstat('/scratch/opt/other')?.uid).not.toBe(0);
    expect(lstat('/scratch/nowhere')).toBeNull();
    // Production: '/' itself is judged from the facts, never assumed.
    expect(runtimeLstat({ paths: new Map(), trustRoot: '/' }, 0)('/')).toBeNull();
    expect(runtimeLstat({ paths: new Map([['/', { type: 'dir' as const, uid: 7, gid: 0, mode: 0o755 }]]), trustRoot: '/' }, 0)('/')?.uid).toBe(7);
  });
});

describe('provision apply writes the rule file, then has fapolicyd read it before anything starts', () => {
  test('a converge: the file is the renderer\'s bytes, ours by its first line; the load precedes every start/restart; a second plan is empty', () => {
    const layout = withFapolicyd();
    const h = host(layout);
    const actions = converge(layout, h);
    const body = h.body(RULES_FILE) ?? '';
    const derived = instanceFapolicydRules(layout, runtimeLstat(h.stateFor(layout), 0), ALONE);
    expect(derived.ok && body === renderFapolicydRules(derived.rules)).toBe(true);
    expect(isOurFapolicydRules(body, 'pubhost-test')).toBe(true);
    expect(h.entries.get(RULES_FILE)).toMatchObject({ uid: 0, gid: 0, mode: 0o644 });
    const ops = actions.map(action => action.op);
    const load = ops.indexOf('fapolicyd-rules-load');
    expect(load).toBeGreaterThan(-1);
    for (const op of ['enable', 'start', 'restart'] as const) {
      const at = ops.indexOf(op);
      if (at !== -1) expect(at).toBeGreaterThan(load);
    }
    expect(h.calls).toContain('fagenrules --load');
    expect(h.fapolicydDaemon.loaded.get(RULES_FILE)).toBe(body);
    expect(describeAction(actions[load] as Action)).toBe(`fagenrules --load (fapolicyd reads ${RULES_FILE})`);
    // Nothing is ever added to the trust database.
    expect(h.calls).not.toContain('fapolicyd-cli --update');
    expect([...h.entries.keys()].filter(path => path.startsWith('/etc/fapolicyd/trust.d'))).toEqual([]);
    expect(plan(layout, h.stateFor(layout))).toEqual([]);
  });

  test('THE C7 REGRESSION: a release arrives (and another, and the current one changes) — the plan has nothing to do, the file is the same bytes', () => {
    const layout = withFapolicyd();
    const h = host(layout);
    converge(layout, h);
    const before = h.body(RULES_FILE);
    const releases = layout.state.apis.v2.releases;
    for (const id of ['7.0.0_162594d-unreleased', '7.0.1_aaaaaaa']) {
      for (let n = 0; n < 50; n += 1) h.seedFile(join(releases, id, 'node_modules', `pkg${n}`, 'index.js'), `module.exports = ${n};`);
      h.seedFile(join(releases, id, 'src', 'index.ts'), 'export {};');
    }
    h.seedLink(layout.state.apis.v2.current, 'releases/7.0.1_aaaaaaa');
    const again = plan(layout, h.stateFor(layout));
    expect(again.filter(action => action.op === 'write' || action.op.startsWith('fapolicyd'))).toEqual([]);
    expect(h.body(RULES_FILE)).toBe(before as string);
    expect(planReport(layout, h.stateFor(layout)).facts.join('\n')).toContain(`fapolicyd: ${RULES_FILE} lets the Bun under ${dirname(layout.bunBin)} run`);
  });

  test('polkit is restarted AFTER the load of our rule file (polkitd read its rule before fapolicyd allowed it); not on a run that does not write the file', () => {
    // Measured on RHEL 10.2 (two-machine drill, 2026-10-09): polkitd loaded the new rules file at
    // once, fapolicyd (allow_filesystem_mark = 1) denied it, and the agent's every reload asked for
    // authentication until polkit happened to reload.
    const layout = withFapolicyd();
    const h = host(layout);
    const ops = opsOf(converge(layout, h));
    expect(ops.indexOf('fapolicyd-rules-load')).toBeGreaterThan(-1);
    expect(ops.indexOf('restart polkit')).toBeGreaterThan(ops.indexOf('fapolicyd-rules-load'));
    expect(h.calls).toContain('restart polkit');
    h.seedFile(join(layout.agentDir, 'src', 'zz.ts'), 'new agent code needs no new rule');
    expect(plan(layout, h.stateFor(layout)).some(action => action.op === 'restart' && action.unit === 'polkit')).toBe(false);
  });

  // RDA-795: the load is on record, the restart that makes it count was not. Killed at every command of the run, by the command itself.
  test('stopped ANYWHERE, polkit has been restarted after the load once an apply succeeds', () => {
    const layout = withFapolicyd();
    let kills = 0;
    for (let n = 0, stopped = true; stopped; n += 1) {
      const h = host(layout);
      converge(without(), h); // fapolicyd installed on a host that was provisioned before it
      const [record, start] = [h.calls.push.bind(h.calls), h.calls.length];
      stopped = false;
      h.calls.push = (...made: string[]) => {
        stopped ||= h.calls.length - start >= n;
        if (stopped) throw new Error('killed here');
        return record(...made);
      };
      const code = applyByCli(v2OnlySiteDeclaration(), h, () => h.stateFor(layout), { fapolicyd: true });
      h.calls.push = record;
      expect(code === EXIT.OK).toBe(!stopped);
      kills += stopped ? 1 : 0;
      const at = `after ${n} calls (${h.calls.at(-1)})`;
      expect(applyByCli(v2OnlySiteDeclaration(), h, () => h.stateFor(layout), { fapolicyd: true }), at).toBe(EXIT.OK);
      expect(h.calls.lastIndexOf('restart polkit'), at).toBeGreaterThan(h.calls.lastIndexOf('fagenrules --load'));
      expect(h.entries.has(restartOwedPath(layout)), at).toBe(false);
    }
    expect(kills).toBeGreaterThan(10);
  });

  test.each(['daemon-reload', 'start dedalo-publication-host-test'])('a FIRST apply that fails at %s after the load owes the restart too', step => {
    const layout = withFapolicyd();
    const h = host(layout);
    h.failOn = step;
    expect(applyByCli(v2OnlySiteDeclaration(), h, () => h.stateFor(layout), { fapolicyd: true })).toBe(EXIT.FAILED);
    expect(h.calls).toContain('fagenrules --load');
    expect(h.calls).not.toContain('restart polkit');
    h.failOn = null;
    expect(applyByCli(v2OnlySiteDeclaration(), h, () => h.stateFor(layout), { fapolicyd: true })).toBe(EXIT.OK);
    expect(h.calls).toContain('restart polkit');
  });

  test('a drifted file is rewritten and loaded again', () => {
    const layout = withFapolicyd();
    const h = host(layout);
    converge(layout, h);
    h.seedFile(RULES_FILE, `${(h.body(RULES_FILE) ?? '').split('\n').slice(0, 5).join('\n')}\n`);
    expect(opsOf(plan(layout, h.stateFor(layout)))).toEqual(['write', 'fapolicyd-rules-load', 'restart polkit']);
  });

  // Review febefad040 F1: the load was planned only by the run that WROTE the file. apply() stops at
  // its first failure and the load is in the tail, so a file written by a failed run was never
  // loaded by any later one (text === body: nothing to do) while apply said "re-run".
  test('FILE RIGHT, DAEMON STALE — the load itself failed: the next plan loads again (and restarts polkit), and only a load that exited 0 is recorded', () => {
    const layout = withFapolicyd();
    const h = host(layout);
    h.failOn = 'fagenrules --load';
    const failed = apply(plan(layout, h.stateFor(layout)), h);
    expect(failed.ok).toBe(false);
    const body = h.body(RULES_FILE) as string;
    expect(body).toBeDefined();
    expect(h.fapolicydDaemon.loaded.get(RULES_FILE)).toBeUndefined();
    expect(h.body(LOADED_RECORD)).toBeUndefined();
    h.failOn = null;
    const again = plan(layout, h.stateFor(layout));
    const ops = opsOf(again);
    expect(again.some(action => action.op === 'write' && action.path === RULES_FILE)).toBe(false);
    expect(ops.indexOf('fapolicyd-rules-load')).toBeGreaterThan(-1);
    expect(ops.indexOf('restart polkit')).toBeGreaterThan(ops.indexOf('fapolicyd-rules-load'));
    expect(apply(again, h).ok).toBe(true);
    expect(h.fapolicydDaemon.loaded.get(RULES_FILE)).toBe(body);
    expect(h.body(LOADED_RECORD)).toBe(fapolicydLoadedRecord(body));
    expect(h.entries.get(LOADED_RECORD)).toMatchObject({ uid: 0, gid: 0, mode: 0o644 });
    expect(plan(layout, h.stateFor(layout))).toEqual([]);
  });

  test('FILE RIGHT, DAEMON STALE — an action BEFORE the load failed: the tail never ran, and the next plan still loads', () => {
    const layout = withFapolicyd();
    const h = host(layout);
    const first = plan(layout, h.stateFor(layout));
    const load = first.findIndex(action => action.op === 'fapolicyd-rules-load');
    expect(load).toBeGreaterThan(-1);
    // Every action up to the load (the rule file's write among them), then the run dies.
    expect(apply(first.slice(0, load), h).ok).toBe(true);
    expect(h.body(RULES_FILE)).toBeDefined();
    expect(h.calls).not.toContain('fagenrules --load');
    const ops = opsOf(plan(layout, h.stateFor(layout)));
    expect(ops).toContain('fapolicyd-rules-load');
    expect(ops).toContain('restart polkit');
  });

  test('the record is of THESE bytes: a record of other bytes is no proof, and a stopped daemon is asked nothing', () => {
    const layout = withFapolicyd();
    const h = host(layout);
    converge(layout, h);
    h.seedFile(LOADED_RECORD, fapolicydLoadedRecord('allow perm=any all : all\n'));
    expect(opsOf(plan(layout, h.stateFor(layout)))).toEqual(['fapolicyd-rules-load', 'restart polkit']);
    h.fapolicydDaemon.active = false;
    expect(plan(layout, h.stateFor(layout))).toEqual([]);
  });

  test('the daemon not running: the file is written, nothing is loaded (fapolicyd compiles rules.d when it starts)', () => {
    const layout = withFapolicyd();
    const h = host(layout);
    h.fapolicydDaemon.active = false;
    const actions = converge(layout, h);
    expect(actions.some(action => action.op === 'fapolicyd-rules-load')).toBe(false);
    expect(h.calls).not.toContain('fagenrules --load');
    expect(h.body(RULES_FILE)).toBeDefined();
  });

  test('refused: fapolicyd not observed, a file of that name that is not ours, no rules.d', () => {
    const layout = withFapolicyd();
    const h = host(layout);
    expect(refusals(layout, h.state()).join('\n')).toContain("its state on this host was not observed — the rule file of 'test' cannot be judged");
    const foreign = host(layout);
    foreign.seedFile(RULES_FILE, 'allow perm=any all : all\n');
    expect(refusals(layout, foreign.stateFor(layout)).join('\n')).toContain(`'${RULES_FILE}' does not start with Dédalo's marker for 'pubhost-test' — it is not ours to rewrite`);
    expect(foreign.body(RULES_FILE)).toBe('allow perm=any all : all\n');
    const bare = host(layout, false);
    bare.seedDir('/etc/fapolicyd');
    expect(refusals(layout, bare.stateFor(layout)).join('\n')).toContain(`fapolicyd's rules directory '${RULES_DIR}' does not exist`);
  });

  test('a load fapolicyd refuses fails the apply with ITS words — never a timeout of ours', () => {
    const layout = withFapolicyd();
    const h = host(layout);
    h.failOn = 'fagenrules --load';
    const report = apply(plan(layout, h.stateFor(layout)), h);
    expect(report.ok).toBe(false);
    const detail = report.failure?.detail ?? '';
    expect(detail).toContain('fapolicyd: fagenrules --load exited 1: fagenrules --load: simulated failure');
    expect(detail).toContain(`'${RULES_FILE}' is written but fapolicyd did not load it`);
    expect(detail).toContain('journalctl -u fapolicyd');
    expect(detail).not.toMatch(/\d+ ms/);
  });

  test('fapolicydFailure: the exit, the first line it said (stderr first), the consequence; silence is said too', () => {
    expect(fapolicydFailure('fagenrules --load', { code: 1, stdout: 'out', stderr: '\nRule parse error line 9\nmore' }, 'so X')).toBe(
      'fapolicyd: fagenrules --load exited 1: Rule parse error line 9; so X',
    );
    expect(fapolicydFailure('fapolicyd-cli --update', { code: 2, stdout: 'only stdout', stderr: ' ' }, 'so Y')).toBe('fapolicyd: fapolicyd-cli --update exited 2: only stdout; so Y');
    expect(fapolicydFailure('fagenrules --load', { code: 124, stdout: '', stderr: '' }, 'so Z')).toBe('fapolicyd: fagenrules --load exited 124 and said nothing; so Z');
  });
});

describe("the file's owner and mode: what the service that owns the directory sets is right (C7 S4 F4)", () => {
  function settled(): { layout: AgentLayout; h: Host } {
    const layout = withFapolicyd();
    const h = host(layout);
    converge(layout, h);
    return { layout, h };
  }
  const regroup = (h: Host, change: { uid?: number; gid?: number; mode?: number }): void => {
    const entry = h.entries.get(RULES_FILE);
    if (entry === undefined) throw new Error('no rule file');
    h.entries.set(RULES_FILE, { ...entry, ...change });
  };

  test("root:fapolicyd 0644 — fapolicyd's own convention for the files under /etc/fapolicyd — is RIGHT: a re-run asks for nothing", () => {
    const { layout, h } = settled();
    regroup(h, { gid: h.fapolicydDaemon.gid as number });
    expect(plan(layout, h.stateFor(layout))).toEqual([]);
  });

  test('any other group, another owner, or another mode is still fixed', () => {
    const { layout, h } = settled();
    regroup(h, { gid: 4242 });
    expect(plan(layout, h.stateFor(layout)).map(action => action.op)).toEqual(['chown']);
    regroup(h, { gid: 0, uid: 1000 });
    expect(plan(layout, h.stateFor(layout)).map(action => action.op)).toEqual(['chown']);
    // fapolicyd's group does not excuse another OWNER.
    regroup(h, { gid: h.fapolicydDaemon.gid as number, uid: 1000 });
    expect(plan(layout, h.stateFor(layout)).map(action => action.op)).toEqual(['chown']);
    regroup(h, { gid: 0, uid: 0, mode: 0o664 });
    expect(plan(layout, h.stateFor(layout)).map(action => action.op)).toEqual(['chmod']);
  });

  test('a host with no fapolicyd group: only root:root is right', () => {
    const { layout, h } = settled();
    h.fapolicydDaemon.gid = null;
    regroup(h, { gid: 973 });
    expect(plan(layout, h.stateFor(layout)).map(action => action.op)).toEqual(['chown']);
  });
});

describe('the upgrade: a host provisioned with the trust file loses it, its oneshot and its record — ours only', () => {
  /** A converged host as an EARLIER provisioner left it: the trust file, the unit, the record naming both, the oneshot's result. */
  function earlier(trustBody: string): { layout: AgentLayout; h: Host } {
    const layout = withFapolicyd();
    const h = host(layout);
    converge(layout, h);
    h.seedFile(TRUST_FILE, trustBody, 0o644, 0, 973);
    h.seedFile(TRUST_UNIT, stamp(TRUST_UNIT_KIND, 'test', '[Unit]\nDescription=old\n'));
    h.seedFile(TRUST_RESULT, '{"v":1,"outcome":"failed"}\n');
    const record = parseRecord(h.body(recordPath(layout)));
    if (record === null) throw new Error('no provision record');
    h.seedFile(
      recordPath(layout),
      encodeRecord({ ...record, artifacts: [...record.artifacts, { kind: TRUST_UNIT_KIND, path: TRUST_UNIT }, { kind: TRUST_KIND, path: TRUST_FILE }] }),
    );
    return { layout, h };
  }
  const ours = stamp(TRUST_KIND, 'test', `# 40 713 lines\n/home/example.org/.bun/bin/bun 1 ${'a'.repeat(64)}\n`);

  test('the three go; systemd forgets the unit; fapolicyd forgets the lines AFTER it read the rule file; a second plan is empty', () => {
    const { layout, h } = earlier(ours);
    const actions = plan(layout, h.stateFor(layout));
    const removed = actions.filter(action => action.op === 'remove').map(action => (action as { path: string }).path).sort();
    expect(removed).toEqual([TRUST_FILE, TRUST_RESULT, TRUST_UNIT].sort());
    const ops = actions.map(action => action.op);
    expect(ops).toContain('daemon-reload');
    expect(ops).toContain('fapolicyd-update');
    const update = actions[ops.indexOf('fapolicyd-update')] as Action;
    expect(describeAction(update)).toBe(`fapolicyd-cli --update (fapolicyd forgets the retired ${TRUST_FILE})`);
    const report = apply(actions, h);
    expect(report.ok).toBe(true);
    for (const path of [TRUST_FILE, TRUST_UNIT, TRUST_RESULT]) expect(h.body(path)).toBeUndefined();
    expect(h.calls).toContain('fapolicyd-cli --update');
    expect(h.body(RULES_FILE)).toBeDefined();
    expect(plan(layout, h.stateFor(layout))).toEqual([]);
  });

  test('written and removed in ONE run (the rule file is new too): the rule load precedes the trust update', () => {
    const { layout, h } = earlier(ours);
    h.entries.delete(RULES_FILE);
    const ops = plan(layout, h.stateFor(layout)).map(action => action.op);
    expect(ops.indexOf('fapolicyd-rules-load')).toBeGreaterThan(-1);
    expect(ops.indexOf('fapolicyd-update')).toBeGreaterThan(ops.indexOf('fapolicyd-rules-load'));
  });

  test('the daemon not running: the files go, nothing is told', () => {
    const { layout, h } = earlier(ours);
    h.fapolicydDaemon.active = false;
    const actions = plan(layout, h.stateFor(layout));
    expect(actions.some(action => action.op === 'fapolicyd-update')).toBe(false);
    expect(actions.filter(action => action.op === 'remove')).toHaveLength(3);
  });

  test("a trust file that is not ours — no stamp, another instance's, edited by hand — is refused and stays", () => {
    for (const [body, said] of [
      ['/usr/bin/evil 1 aa\n', 'was not written by this provisioner (no stamp)'],
      [stamp(TRUST_KIND, 'other', '/x 1 aa\n'), "stamped for 'other fapolicyd_trust'"],
      [`${ours}/usr/bin/evil 1 ${'0'.repeat(64)}\n`, 'edited by hand'],
    ] as const) {
      const { layout, h } = earlier(body);
      expect(refusals(layout, h.stateFor(layout)).join('\n')).toContain(said);
      expect(h.body(TRUST_FILE)).toBe(body);
    }
  });

  test('a failed update is said with fapolicyd\'s words and what it leaves', () => {
    const { layout, h } = earlier(ours);
    h.failOn = 'fapolicyd-cli --update';
    const report = apply(plan(layout, h.stateFor(layout)), h);
    expect(report.ok).toBe(false);
    expect(report.failure?.detail).toContain('fapolicyd: fapolicyd-cli --update exited 1: fapolicyd-cli --update: simulated failure');
    expect(report.failure?.detail).toContain(`'${TRUST_FILE}' is removed`);
    // What the message promises is what a re-run does: the file is gone, so no later plan asks for the update.
    expect(report.failure?.detail).toContain('a re-run will not ask it to (the file is gone) — run: fapolicyd-cli --update');
    h.failOn = null;
    expect(plan(layout, h.stateFor(layout)).some(action => action.op === 'fapolicyd-update')).toBe(false);
  });
});

describe('fapolicyd uninstalled: the rule file is retired — ours only', () => {
  test('removed, the env key goes; a second plan is empty', () => {
    const layout = withFapolicyd();
    const h = host(layout);
    converge(layout, h);
    const later = without();
    const actions = plan(later, h.stateFor(later));
    expect(actions.filter(action => action.op === 'remove').map(action => (action as { path: string }).path).sort()).toEqual([LOADED_RECORD, RULES_FILE].sort());
    expect(actions.some(action => action.op.startsWith('fapolicyd'))).toBe(false);
    expect(apply(actions, h).ok).toBe(true);
    expect(h.body(RULES_FILE)).toBeUndefined();
    expect(h.body(LOADED_RECORD)).toBeUndefined();
    expect(plan(later, h.stateFor(later))).toEqual([]);
  });

  test("a file of that name without Dédalo's first line is yours: refused, never removed", () => {
    const layout = withFapolicyd();
    const h = host(layout);
    converge(layout, h);
    h.seedFile(RULES_FILE, 'allow perm=any all : all\n');
    const later = without();
    expect(refusals(later, h.stateFor(later)).join('\n')).toContain("does not start with Dédalo's marker for 'test' — it is not removed: it is yours");
    expect(h.body(RULES_FILE)).toBe('allow perm=any all : all\n');
  });
});

/**
 * The S9 label table (spec S9, §9 provision_selinux): both layouts and every flavour; spec
 * escaping; the import grammar and its mutations; `-d` lines; restorecon targets; the only rule on
 * the home is the exact `-f d` H row; never a rule on `/`, `/home`, `/srv`, `/var/www`; NO rule
 * covers `S/publication_api/v2` or `S/audit` with an httpd-readable type; the disabled-with-store
 * branch; the Remi socket directory is never in the table.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { SELINUX_BOOLEANS as EXEC_BOOLEANS } from '../src/provision/exec_contract';
import type { HostDeclaration } from '../src/provision/layout';
import { derive } from '../src/provision/layout';
import type { SelinuxObserved } from '../src/provision/plan';
import { ruleFacts } from '../src/provision/plan';
import {
  DEFAULT_RULE_FACTS,
  dedicatedBunDir,
  EL_DRILL_INPUTS,
  encodeSelinuxState,
  escapeSpec,
  fcontextEntry,
  HOME_TRAVERSE_TYPE,
  HTTPD_READABLE_TYPES,
  HTTPD_UNREADABLE_TYPES,
  IMPORT_LINE_PATTERN,
  importLines,
  isHomeLayout,
  labelScope,
  moduleNeeded,
  NO_EQUIVALENCES,
  parseSelinuxState,
  portEntry,
  REMOVABLE_SELINUX_TYPES,
  RETIRED_SELINUX_TYPES,
  restoreconTargets,
  SELINUX_BOOLEANS,
  SELINUX_TYPES,
  selinuxRules,
} from '../src/provision/selinux';
import { NO_MODULE, V2_TREE_TYPE } from '../src/provision/selinux_module';
import { unixDeclaration } from './fixtures/provision_declaration';

const HOME = '/home/museum.example.org';

function homeDecl(flavor: 'debian' | 'el' | 'remi' = 'debian', extra: Partial<HostDeclaration> = {}): HostDeclaration {
  return {
    ...unixDeclaration(),
    agent_dir: `${HOME}/host_agent`,
    state_root: `${HOME}/dedalo`,
    bun_bin: `${HOME}/.bun/bin/bun`,
    site: { domain: 'museum.example.org', fpm: { flavor, version: flavor === 'remi' ? '8.3' : '8.2' } },
    ...extra,
  };
}
function systemDecl(flavor: 'debian' | 'el' | 'remi' = 'el', extra: Partial<HostDeclaration> = {}): HostDeclaration {
  return {
    ...unixDeclaration(),
    web: { server: 'apache', unit: 'httpd' },
    agent_dir: '/opt/dedalo_publication_host/host_agent',
    state_root: '/srv/dedalo_publication_host/test',
    bun_bin: '/opt/dedalo_publication_host/bun/bin/bun',
    site: { domain: 'museum.example.org', fpm: { flavor, version: flavor === 'remi' ? '8.3' : '8.2' } },
    ...extra,
  };
}

const rowsOf = (decl: HostDeclaration, facts = DEFAULT_RULE_FACTS) =>
  selinuxRules(derive(decl), facts).map(r => [r.row, r.fileType, r.type, r.spec] as const);

/** A rule COVERS `path` when it names it, or names an ancestor recursively. */
function covers(rule: { path: string; recursive: boolean }, path: string): boolean {
  return rule.path === path || (rule.recursive && path.startsWith(`${rule.path}/`));
}

/**
 * render/ modules a systemd renderer RUNS but whose bytes the EL drill need not re-prove — each
 * with its reason. Outside render/ (layout, hash, init constants) is the platform-neutral layer the
 * hermetic byte gates (tests/provision_examples) prove on every host; render/ writes the unit bytes.
 */
const RENDER_EXEMPT: Readonly<Record<string, string>> = {
  'src/provision/render/types.ts': "every renderer's artifact envelope (mode row, stamp): platform-neutral, held byte-for-byte by tests/provision_examples",
};

/** The render/ modules `roots` reach through value imports, transitively (roots included). */
function renderClosure(pkg: string, roots: readonly string[]): string[] {
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const { path } of transpiler.scanImports(readFileSync(join(pkg, file), 'utf8'))) {
      if (!path.startsWith('.')) continue;
      const target = relative(pkg, resolve(dirname(join(pkg, file)), path)).replace(/(\.ts)?$/, '.ts');
      if (target.startsWith('src/provision/render/')) queue.push(target);
    }
  }
  return [...seen].sort();
}

/** The reached modules neither an input nor exempted. */
function missingInputs(reached: readonly string[], inputs: readonly string[]): string[] {
  return reached.filter(path => !inputs.includes(path) && !(path in RENDER_EXEMPT));
}

describe('the closed sets', () => {
  test('SELINUX_TYPES / HTTPD_READABLE_TYPES / HOME_TRAVERSE_TYPE values; the booleans are the exec set', () => {
    expect([...SELINUX_TYPES]).toEqual([
      'usr_t',
      'bin_t',
      'home_root_t',
      'httpd_sys_content_t',
      'httpd_sys_rw_content_t',
      'httpd_log_t',
      'httpd_config_t',
      'dedalo_publication_v2_t',
      'dedalo_publication_v2_run_t', // v2's socket tree (Q6, owner ruling 2026-12-17)
    ]);
    // The module's type (the v2 tree, every layout) is ours and is given to httpd by no rule at all.
    expect(SELINUX_TYPES).toContain(V2_TREE_TYPE);
    expect(HTTPD_READABLE_TYPES).not.toContain(V2_TREE_TYPE);
    // data_home_t (the home layout's v2 tree until 2026-10-09) is RETIRED: never registered again,
    // admitted only in a -d line (the re-type of our recorded rule).
    expect([...RETIRED_SELINUX_TYPES]).toEqual(['data_home_t']);
    expect(SELINUX_TYPES).not.toContain('data_home_t');
    expect([...REMOVABLE_SELINUX_TYPES]).toEqual([...SELINUX_TYPES, 'data_home_t']);
    // RDA-1631: every type this program itself gives httpd's trees is in the list, with the policy's shared ones.
    expect(HTTPD_READABLE_TYPES).toEqual(expect.arrayContaining(['usr_t', 'bin_t', 'etc_t', ...SELINUX_TYPES.filter(type => type.startsWith('httpd_')), 'httpd_sys_ra_content_t', 'public_content_t', 'public_content_rw_t']));
    expect(HTTPD_UNREADABLE_TYPES.filter(type => HTTPD_READABLE_TYPES.includes(type))).toEqual([]);
    expect(HOME_TRAVERSE_TYPE).toBe('home_root_t');
    expect(SELINUX_TYPES).toContain(HOME_TRAVERSE_TYPE);
    expect(SELINUX_BOOLEANS).toBe(EXEC_BOOLEANS);
  });
});

describe('the S9 table', () => {
  test('home layout (Debian apache): H exact, S and S/publication_api search-only, v1 content, rules config, code usr_t, bun bin_t, V (no logs: they are in /var/log/<server>, typed by the policy)', () => {
    expect(isHomeLayout(derive(homeDecl()))).toBe(true);
    expect(rowsOf(homeDecl())).toEqual([
      ['H', 'd', 'home_root_t', '/home/museum\\.example\\.org'],
      ['S', 'd', 'usr_t', '/home/museum\\.example\\.org/dedalo'],
      ['S/publication_api', 'd', 'usr_t', '/home/museum\\.example\\.org/dedalo/publication_api'],
      ['S/publication_api/v1', 'a', 'httpd_sys_content_t', '/home/museum\\.example\\.org/dedalo/publication_api/v1(/.*)?'],
      // systemd (init_t) must read v2.env and the agent's current/scratch links: not under user_home_t.
      ['S/publication_api/v2', 'a', 'dedalo_publication_v2_t', '/var/lib/dedalo_publication_host/_host/api_v2/test(/.*)?'],
      // v2's socket tree (Q6): httpd_t connects to v2 through it (selinux_module.ts V2_RUN_TYPE).
      ['Y', 'a', 'dedalo_publication_v2_run_t', '/run/dedalo_publication_v2/test(/.*)?'],
      ['S/rules', 'a', 'httpd_config_t', '/home/museum\\.example\\.org/dedalo/rules(/.*)?'],
      ['A', 'a', 'usr_t', '/home/museum\\.example\\.org/host_agent(/.*)?'],
      ['dirname(B)', 'a', 'usr_t', '/home/museum\\.example\\.org/\\.bun/bin(/.*)?'],
      ['B', 'f', 'bin_t', '/home/museum\\.example\\.org/\\.bun/bin/bun'],
      // Root's agent runtime copy the agent and v2 run (RCZ-057): code usr_t, its Bun bin_t — on the
      // instance's real directory and every version directory's Bun (a context matches resolved paths: finding 7).
      ['P', 'a', 'usr_t', '/var/lib/dedalo_publication_host/_host/runtime/test(/.*)?'],
      ['P/bun', 'f', 'bin_t', '/var/lib/dedalo_publication_host/_host/runtime/test/[0-9a-f]{64}/bun'],
      // The audit rotator's root-owned copy (RCY-100): code usr_t, its Bun bin_t — switched like P
      // (coordinator ruling 2026-12-17): the real directory, every version directory's Bun.
      ['Q', 'a', 'usr_t', '/var/lib/dedalo_publication_host/_host/audit_rotator/test(/.*)?'],
      ['Q/bun', 'f', 'bin_t', '/var/lib/dedalo_publication_host/_host/audit_rotator/test/[0-9a-f]{64}/bun'],
      ['T', 'a', 'usr_t', '/var/lib/dedalo_publication_host/_host/rules_applier/test(/.*)?'],
      ['T/bun', 'f', 'bin_t', '/var/lib/dedalo_publication_host/_host/rules_applier/test/[0-9a-f]{64}/bun'],
      ['V/tmp', 'a', 'httpd_sys_rw_content_t', '/var/lib/dedalo_publication_host/test/v1/tmp(/.*)?'],
      ['V/log', 'a', 'httpd_log_t', '/var/lib/dedalo_publication_host/test/v1/log(/.*)?'],
    ]);
  });

  test('system layout: no H, no H/logs; the rest identical in shape', () => {
    const rows = rowsOf(systemDecl()).map(r => r[0]);
    expect(isHomeLayout(derive(systemDecl()))).toBe(false);
    expect(rows).toEqual(['S', 'S/publication_api', 'S/publication_api/v1', 'S/publication_api/v2', 'Y', 'S/rules', 'A', 'dirname(B)', 'B', 'P', 'P/bun', 'Q', 'Q/bun', 'T', 'T/bun', 'V/tmp', 'V/log']);
  });

  test('the v2 tree: the module type under EVERY layout (one v2 type), always the whole subtree; every layout needs the module', () => {
    const v2 = (decl: HostDeclaration) => selinuxRules(derive(decl)).find(r => r.row === 'S/publication_api/v2');
    for (const decl of [homeDecl(), homeDecl('remi'), systemDecl(), systemDecl('remi'), { ...unixDeclaration() }]) {
      const layout = derive(decl);
      const rule = v2(decl);
      expect([rule?.type, rule?.fileType, rule?.recursive, rule?.path]).toEqual([V2_TREE_TYPE, 'a', true, layout.state.apis.v2.root]);
      expect(moduleNeeded(layout)).toBe(true);
    }
    expect(isHomeLayout(derive(homeDecl('remi')))).toBe(true);
  });

  test('no site: no V rows; every flavour gives the same table (the FPM socket directory is never ours)', () => {
    expect(rowsOf({ ...unixDeclaration() }).map(r => r[0])).toEqual(['S', 'S/publication_api', 'S/publication_api/v1', 'S/publication_api/v2', 'Y', 'S/rules', 'A', 'B', 'P', 'P/bun', 'Q', 'Q/bun', 'T', 'T/bun']);
    expect(rowsOf(systemDecl('remi'))).toEqual(rowsOf(systemDecl('el')));
    expect(rowsOf(homeDecl('remi'))).toEqual(rowsOf(homeDecl('debian')));
    for (const flavor of ['debian', 'el', 'remi'] as const) {
      for (const r of selinuxRules(derive(systemDecl(flavor)))) {
        expect(r.path.startsWith('/var/opt/remi')).toBe(false);
        expect(r.path.startsWith('/run/php')).toBe(false);
      }
    }
  });

  test('the only rule on the home is the exact `-f d` H row (never recursive)', () => {
    const rules = selinuxRules(derive(homeDecl()));
    const onHome = rules.filter(r => covers(r, HOME));
    expect(onHome.map(r => [r.row, r.fileType, r.recursive])).toEqual([['H', 'd', false]]);
    expect(rules.find(r => r.row === 'H')?.spec.endsWith('(/.*)?')).toBe(false);
  });

  test('NO rule covers S/publication_api/v2 or S/audit with an httpd-readable type (both layouts, every option)', () => {
    for (const decl of [homeDecl(), systemDecl(), homeDecl('remi'), { ...unixDeclaration() }]) {
      for (const facts of [DEFAULT_RULE_FACTS, { ...DEFAULT_RULE_FACTS, sharedMediaAccepted: true }]) {
        const layout = derive(decl);
        const secrets = [layout.state.apis.v2.root, layout.state.apis.v2.shared, `${layout.state.apis.v2.shared}/v2.env`, layout.state.audit, layout.state.auditFile];
        for (const r of selinuxRules(layout, facts)) {
          for (const secret of secrets) {
            if (covers(r, secret)) expect(HTTPD_READABLE_TYPES).not.toContain(r.type);
          }
        }
      }
    }
  });

  test('never a rule on /, /home, /srv, /var/www', () => {
    for (const decl of [homeDecl(), systemDecl()]) {
      for (const r of selinuxRules(derive(decl), { ...DEFAULT_RULE_FACTS, sharedMediaAccepted: true })) {
        expect(['/', '/home', '/srv', '/var/www', '/var/www/html']).not.toContain(r.path);
      }
    }
  });

  test('M: copy mode labelled; shared only once accepted; never on an unlabelable (network, no seclabel) mount', () => {
    const copy = systemDecl('el', { media: { mode: 'copy', root: '/srv/pubmedia' } });
    expect(rowsOf(copy).find(r => r[0] === 'M')).toEqual(['M', 'a', 'httpd_sys_content_t', '/srv/pubmedia(/.*)?']);
    expect(rowsOf(copy, { ...DEFAULT_RULE_FACTS, mediaLabelable: false }).find(r => r[0] === 'M')).toBeUndefined();
    const shared = systemDecl();
    expect(rowsOf(shared).find(r => r[0] === 'M')).toBeUndefined();
    expect(rowsOf(shared, { ...DEFAULT_RULE_FACTS, sharedMediaAccepted: true }).find(r => r[0] === 'M')?.[3]).toBe('/mnt/dedalo_media(/.*)?');
  });

  test("shared media is accepted by the declaration's media.selinux_label only (init's selinux.media_access=act)", () => {
    const observed = (state: string | null): SelinuxObserved => ({
      mode: 'enforcing',
      storePresent: true,
      localFcontext: [],
      equivalences: NO_EQUIVALENCES,
      localPorts: [],
      portTypes: new Map(),
      pending: [],
      state,
      booleans: {},
      mediaLabelable: true,
      module: NO_MODULE,
    });
    const recorded = encodeSelinuxState({ v: 1, fcontext: [{ spec: '/mnt/dedalo_media(/.*)?', fileType: 'a', type: 'httpd_sys_content_t' }], ports: [] });
    const consented = derive(systemDecl('el', { media: { mode: 'shared', root: '/mnt/dedalo_media', selinux_label: true } }));
    expect(consented.media.selinuxLabel).toBe(true);
    expect(ruleFacts(consented, observed(null)).sharedMediaAccepted).toBe(true);
    // Withdrawn: a recorded registration does not keep it (plan then removes the stale rule).
    const plain = derive(systemDecl());
    expect(plain.media.selinuxLabel).toBe(false);
    expect(ruleFacts(plain, observed(recorded)).sharedMediaAccepted).toBe(false);
    // Only shared mode carries the consent; only `true` is a value.
    expect(() => derive(systemDecl('el', { media: { mode: 'copy', root: '/srv/pubmedia', selinux_label: true } }))).toThrow(/media\.selinux_label: only for media\.mode 'shared'/);
    expect(() => derive(systemDecl('el', { media: { mode: 'shared', root: '/mnt/dedalo_media', selinux_label: false as never } }))).toThrow(/must be true or absent/);
  });

  test('nginx conf_d: N httpd_config_t, R usr_t, R/bun bin_t; not on apache or nginx none', () => {
    const decl = systemDecl('el', { web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } });
    expect(rowsOf(decl).filter(r => ['N', 'R', 'R/bun'].includes(r[0]))).toEqual([
      ['N', 'a', 'httpd_config_t', '/var/lib/dedalo_publication_host/_host/nginx_map(/.*)?'],
      ['R', 'a', 'usr_t', '/var/lib/dedalo_publication_host/_host/map_renderer(/.*)?'],
      ['R/bun', 'f', 'bin_t', '/var/lib/dedalo_publication_host/_host/map_renderer/[0-9a-f]{64}/bun'],
    ]);
    expect(rowsOf(systemDecl('el', { web: { server: 'nginx', unit: 'nginx' } })).some(r => r[0] === 'N')).toBe(false);
  });

  test('home traversed by httpd_enable_homedirs instead: no H row', () => {
    expect(rowsOf(homeDecl(), { ...DEFAULT_RULE_FACTS, homeTraverseByBoolean: true }).some(r => r[0] === 'H')).toBe(false);
  });

  test('spec escaping: only `.` is escaped; a path outside the grammar is refused', () => {
    expect(escapeSpec('/home/a.b/c-d_e')).toBe('/home/a\\.b/c-d_e');
    expect(() => escapeSpec("/home/a'b")).toThrow(/clean absolute/);
    expect(() => escapeSpec('/home/../etc')).toThrow(/clean absolute/);
    expect(() => escapeSpec('/home/a b')).toThrow(/clean absolute/);
  });
});

describe('port, restorecon targets, scope', () => {
  test('restorecon: H, S, S/publication_api and the exact files without -R; subtrees with -R', () => {
    const targets = restoreconTargets(derive(homeDecl()));
    const byPath = new Map(targets.map(t => [t.path, t.recursive]));
    expect(byPath.get(HOME)).toBe(false);
    expect(byPath.get(`${HOME}/dedalo`)).toBe(false);
    expect(byPath.get(`${HOME}/dedalo/publication_api`)).toBe(false);
    expect(byPath.get(`${HOME}/.bun/bin/bun`)).toBe(false);
    expect(byPath.get(`${HOME}/dedalo/publication_api/v1`)).toBe(true);
    // owner decision 1(c): the site logs are outside the home (/var/log/<server>/<domain>, httpd_log_t by the policy).
    expect(byPath.has(`${HOME}/logs`)).toBe(false);
    expect([...byPath.keys()].some(path => path.startsWith('/var/log/'))).toBe(false);
    expect(new Set(targets.map(t => t.path)).size).toBe(targets.length);
  });

  test('labelScope: enforcing/permissive register and relabel; disabled with a store registers only; else nothing', () => {
    expect(labelScope('enforcing', true)).toEqual({ register: true, relabel: true });
    expect(labelScope('permissive', false)).toEqual({ register: true, relabel: true });
    expect(labelScope('disabled', true)).toEqual({ register: true, relabel: false });
    expect(labelScope('disabled', false)).toEqual({ register: false, relabel: false });
    expect(labelScope('absent', true)).toEqual({ register: false, relabel: false });
  });
});

describe('the import grammar (spec §5.9)', () => {
  const rules = selinuxRules(derive(homeDecl()));

  test('every table rule renders an -a line the closed pattern admits; -d lines first', () => {
    const lines = importLines(rules.map(fcontextEntry), [portEntry(3099)]);
    expect(lines[0]).toBe('port -d -t http_port_t -p tcp 3099');
    expect(lines).toContain("fcontext -a -f a -t httpd_sys_content_t '/home/museum\\.example\\.org/dedalo/publication_api/v1(/.*)?'");
    expect(lines).toContain("fcontext -a -f f -t bin_t '/home/museum\\.example\\.org/\\.bun/bin/bun'");
    expect(lines).toContain("fcontext -a -f d -t home_root_t '/home/museum\\.example\\.org'");
    for (const line of lines) expect(IMPORT_LINE_PATTERN.test(line)).toBe(true);
    expect(importLines([portEntry(3100)])).toEqual(['port -a -t http_port_t -p tcp 3100']);
  });

  test('mutations are refused: a quote in a path, a foreign type, port 0/65536, -f d with (/.*)?, -d with a foreign type, a rule on /home', () => {
    expect(() => importLines([{ kind: 'fcontext', fileType: 'a', type: 'usr_t', spec: "/srv/x'(/.*)?" }])).toThrow(/refusing/);
    expect(() => importLines([{ kind: 'fcontext', fileType: 'a', type: 'shadow_t', spec: '/srv/x(/.*)?' }])).toThrow(/refusing/);
    expect(() => importLines([portEntry(0)])).toThrow(/refusing/);
    expect(() => importLines([portEntry(65536)])).toThrow(/refusing/);
    expect(() => importLines([{ kind: 'port', type: 'ssh_port_t', port: 3100 }])).toThrow(/refusing/);
    expect(() => importLines([{ kind: 'fcontext', fileType: 'd', type: 'usr_t', spec: '/srv/x(/.*)?' }])).toThrow(/exact/);
    expect(() => importLines([], [{ kind: 'fcontext', fileType: 'a', type: 'etc_t', spec: '/srv/x(/.*)?' }])).toThrow(/refusing/);
    // A retired type: admitted in a -d line only, never registered again.
    expect(importLines([], [{ kind: 'fcontext', fileType: 'a', type: 'data_home_t', spec: '/srv/x(/.*)?' }])).toEqual(["fcontext -d -f a -t data_home_t '/srv/x(/.*)?'"]);
    expect(() => importLines([{ kind: 'fcontext', fileType: 'a', type: 'data_home_t', spec: '/srv/x(/.*)?' }])).toThrow(/refusing/);
    expect(() => importLines([{ kind: 'fcontext', fileType: 'a', type: 'usr_t', spec: '/home(/.*)?' }])).toThrow(/refusing a rule on '\/home'/);
    expect(() => importLines([{ kind: 'fcontext', fileType: 'a', type: 'usr_t', spec: '/srv/x(/.*)?\nport -a -t http_port_t -p tcp 1' }])).toThrow(/refusing/);
    expect(importLines([portEntry(65535)])).toEqual(['port -a -t http_port_t -p tcp 65535']);
  });

  test('a relocation / port change: the -d forms of the previous rules', () => {
    const before = selinuxRules(derive(homeDecl())).map(fcontextEntry);
    const lines = importLines([], [...before.slice(0, 2), portEntry(3100)]);
    expect(lines).toEqual([
      "fcontext -d -f d -t home_root_t '/home/museum\\.example\\.org'",
      "fcontext -d -f d -t usr_t '/home/museum\\.example\\.org/dedalo'",
      'port -d -t http_port_t -p tcp 3100',
    ]);
  });
});

describe('selinux.state', () => {
  test('round trip, canonical (sorted), and anything malformed reads as none', () => {
    const body = encodeSelinuxState({ v: 1, fcontext: [{ spec: '/b', fileType: 'a', type: 'usr_t' }, { spec: '/a', fileType: 'd', type: 'usr_t' }], ports: [3100, 3100] });
    expect(parseSelinuxState(body)).toEqual({ v: 1, fcontext: [{ spec: '/a', fileType: 'd', type: 'usr_t' }, { spec: '/b', fileType: 'a', type: 'usr_t' }], ports: [3100] });
    for (const bad of [null, 'x', '{"v":2,"fcontext":[],"ports":[]}', '{"v":1,"fcontext":[{"spec":1}],"ports":[]}', '{"v":1,"fcontext":[],"ports":[0]}']) {
      expect(parseSelinuxState(bad)).toBeNull();
    }
  });
});

describe('system trees are never relabelled', () => {
  test('a bun in a shared bin directory gets only its own bin_t rule, never a usr_t on the directory', () => {
    const rows = rowsOf({ ...unixDeclaration() });
    expect(rows.find(r => r[0] === 'dirname(B)')).toBeUndefined();
    expect(rows.find(r => r[0] === 'B')).toEqual(['B', 'f', 'bin_t', '/usr/local/bin/bun']);
    expect(dedicatedBunDir('/usr/local/bin/bun')).toBeNull();
    expect(dedicatedBunDir('/opt/dedalo_publication_host/bun/bin/bun')).toBe('/opt/dedalo_publication_host/bun/bin');
    expect(dedicatedBunDir('/home/x.org/.dedalo_bun/bin/bun')).toBe('/home/x.org/.dedalo_bun/bin');
  });

  test('a rule on a system tree is refused by the import grammar', () => {
    for (const path of ['/usr/local/bin', '/etc', '/var/lib', '/opt']) {
      expect(() => importLines([{ kind: 'fcontext', fileType: 'a', type: 'usr_t', spec: `${path}(/.*)?` }])).toThrow(/refusing a rule/);
    }
  });
});

describe('EL_DRILL_INPUTS (the EL drill record ratchet input list)', () => {
  test('sorted, unique, package-relative, every entry an existing file, this module and install.sh in', () => {
    expect([...EL_DRILL_INPUTS]).toEqual([...new Set(EL_DRILL_INPUTS)].sort());
    for (const path of EL_DRILL_INPUTS) {
      expect(path.startsWith('/') || path.includes('..')).toBe(false);
      expect(statSync(join(import.meta.dir, '..', path)).isFile()).toBe(true);
    }
    expect(EL_DRILL_INPUTS).toContain('src/provision/selinux.ts');
    expect(EL_DRILL_INPUTS).toContain('deploy/install.sh');
  });

  test('CENSUS, from what is RENDERED (review of f625296fa1 #4): every renderer whose artifacts are systemd files is owned by a module that is an input, and the audit rotation it runs', async () => {
    const PACKAGE = join(import.meta.dir, '..');
    // the systemd kinds: every artifact the examples render under /etc/systemd/ (rendered.index is
    // held equal to a fresh renderAll of every example by tests/provision_examples.test.ts)
    const index = readFileSync(join(PACKAGE, 'deploy/examples/rendered.index'), 'utf8');
    const systemdKinds = new Set(
      index.split('\n').map(line => line.trim().split(/\s+/)).filter(cols => cols.length === 4 && (cols[3] as string).startsWith('/etc/systemd/')).map(cols => cols[2] as string),
    );
    expect(systemdKinds.size).toBeGreaterThanOrEqual(6);
    // the module that OWNS each registered renderer: the one exporting that very object, anywhere under src/provision/
    const { RENDERERS } = await import('../src/provision/plan');
    const owner = new Map<string, string>();
    for (const file of readdirSync(join(PACKAGE, 'src/provision'), { recursive: true }).map(String).filter(f => f.endsWith('.ts'))) {
      const mod = (await import(join(PACKAGE, 'src/provision', file))) as Record<string, unknown>;
      for (const value of Object.values(mod))
        if ((RENDERERS as readonly unknown[]).includes(value)) owner.set((value as { kind: string }).kind, `src/provision/${file}`);
    }
    expect([...owner.keys()].sort()).toEqual(RENDERERS.map(r => r.kind).sort()); // every renderer found
    for (const kind of systemdKinds) {
      expect(owner.has(kind), `renderer of ${kind}`).toBe(true);
      expect(EL_DRILL_INPUTS, `the module rendering ${kind}`).toContain(owner.get(kind) as string);
    }
    for (const path of ['src/audit_chain.ts', 'src/audit_rotate_main.ts', 'src/audit_append.ts']) expect(EL_DRILL_INPUTS).toContain(path);
    // and what those owners RUN (review of 047266ae2d #2): every render/ module their value imports
    // reach, transitively (Bun.Transpiler: type-only imports are dropped), is an input too — the
    // shared directive floors included — unless exempted below with its reason
    const owners = [...systemdKinds].map(kind => owner.get(kind) as string);
    const reached = renderClosure(PACKAGE, owners);
    expect(reached).toContain('src/provision/render/systemd_floors.ts');
    for (const [path, why] of Object.entries(RENDER_EXEMPT)) {
      expect(reached, `exemption ${path} (${why}) is reached`).toContain(path); // never a stale exemption
    }
    expect(missingInputs(reached, EL_DRILL_INPUTS)).toEqual([]);
    // planted: the floors dropped from the inputs is red; a renderer importing a new render/ helper is red
    expect(missingInputs(reached, EL_DRILL_INPUTS.filter(p => p !== 'src/provision/render/systemd_floors.ts'))).toEqual(['src/provision/render/systemd_floors.ts']);
    expect(missingInputs([...reached, 'src/provision/render/new_helper.ts'], EL_DRILL_INPUTS)).toEqual(['src/provision/render/new_helper.ts']);
  });
});

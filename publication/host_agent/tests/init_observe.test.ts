/**
 * init/observe.ts — both discovery passes over fake hosts built from the §3.2 fixtures:
 *   - EL 9 (Rocky, captured package output) with SELinux ENFORCING (typed), httpd, AppStream +
 *     Remi php82 (no CLI) + php84 (inactive), a template work unit; the same world over the
 *     captured EL 10 (Rocky 10) output, and Remi's mod_php under prefork (captured on Rocky 10);
 *   - Debian 12 Apache (captured -S, sites-enabled → sites-available links), SELinux absent;
 *   - Debian 12 nginx (typed -T with the guide's hand map), FPM 8.2 + 8.4 (captured -tt).
 * The fake exec is a Proxy that throws on any command it was not given and records every
 * call: discovery must be READ-ONLY. Seam: ObservePorts / DeclaredPorts (no host is touched).
 */

import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { provisionExec } from '../src/exec';
import type { InitExec, ProvisionExec } from '../src/provision/exec_contract';
import { compare } from '../src/provision/init/compare';
import { MARIADB_UNIT_NAMES } from '../src/provision/init/constants';
import { completeDraft, homeCannotBeRoot } from '../src/provision/init/draft';
import { initHostIo } from '../src/provision/init/host_io';
import { hasControl } from '../src/provision/init/item_rules';
import type { DeclaredPorts, ObserveFs, ObservePorts } from '../src/provision/init/observe';
import {
  declaredWritePaths,
  ENGINE_FRAGMENT_NAME,
  hostObserveFs,
  INSTALLER_MAP_MARKER,
  OUR_MAP_VARIABLES,
  observeDeclared,
  observeHostWide,
} from '../src/provision/init/observe';
import { sandboxHides } from '../src/provision/init/parse/systemd';
import type { TreeReader } from '../src/provision/init/tree_copy';
import { treeDigest } from '../src/provision/init/tree_copy';
import type { ExecResult, HostFacts } from '../src/provision/init/types';
import { DEFAULT_PATHS, derive } from '../src/provision/layout';
import type { HostState, PathFacts } from '../src/provision/plan';
import { PlanRefused } from '../src/provision/plan';
import { FINGERPRINT_PENDING } from '../src/provision/render/engine_fragment';
import { parseDeclaration } from '../src/provision/schema';
import { HOME_TRAVERSE_TYPE } from '../src/provision/selinux';
import { fixture } from './fixtures/init/load';
import { compareCtx } from './fixtures/init_drafts';
import { freshScratch } from './fixtures/instance';

type AnyExec = ProvisionExec & InitExec;
type Handlers = Partial<Record<keyof AnyExec, (...args: never[]) => unknown>>;

const r = (stdout: string, code = 0, stderr = ''): ExecResult => ({ code, stdout, stderr });

/** Every command discovery may run. Anything else (a creator, setsebool, an import, a reload) is a defect. */
const READ_ONLY = new Set<string>([
  'unameMachine',
  'passwdDb',
  'groupDb',
  'unitShow',
  'listCandidateUnits',
  'polkitVersion',
  'apacheVhosts',
  'apacheModules',
  'fpmDump',
  'phpVersion',
  'webVersion',
  'bunVersion',
  'selinuxMode',
  'semanageLocal',
  'semanagePortList',
  'getsebool',
  'systemdVersion',
  'selinuxLabel',
  'nginxDump',
  'unitState',
  'restorecon', // dry-run only: asserted per call below
]);

function fakeExec(handlers: Handlers, calls: { name: string; args: unknown[] }[]): AnyExec {
  return new Proxy({} as AnyExec, {
    get(_, name: string) {
      return (...args: unknown[]) => {
        calls.push({ name, args });
        const handler = handlers[name as keyof AnyExec] as ((...a: unknown[]) => unknown) | undefined;
        if (handler === undefined) throw new Error(`fake exec: unexpected command ${name}`);
        return handler(...args);
      };
    },
  });
}

const DIR = (uid = 0, mode = 0o755): PathFacts => ({ type: 'dir', uid, gid: uid, mode });
const FILE = (uid = 0, mode = 0o644): PathFacts => ({ type: 'file', uid, gid: uid, mode });

interface FakeHost {
  readonly files: Map<string, string>;
  readonly proc: Map<string, string>;
  readonly entries: Map<string, PathFacts>;
  readonly dirs: Map<string, string[]>;
  readonly links: Map<string, string>;
  readonly handlers: Handlers;
  readonly calls: { name: string; args: unknown[] }[];
}

function newHost(): FakeHost {
  return { files: new Map(), proc: new Map(), entries: new Map(), dirs: new Map(), links: new Map(), handlers: {}, calls: [] };
}

/** Adds a file (and its text) with root-owned ancestors. */
function put(host: FakeHost, path: string, text: string | null, facts: PathFacts = FILE()): void {
  if (text !== null) host.files.set(path, text);
  host.entries.set(path, facts);
  for (let dir = path.slice(0, path.lastIndexOf('/')); dir !== ''; dir = dir.slice(0, dir.lastIndexOf('/'))) {
    if (!host.entries.has(dir)) host.entries.set(dir, DIR());
  }
  host.entries.set('/', host.entries.get('/') ?? DIR());
}

function fakeFs(host: FakeHost): ObserveFs {
  return {
    lstat: path => host.entries.get(path) ?? null,
    readDir: path => (host.dirs.has(path) ? [...(host.dirs.get(path) as string[])].sort() : null),
    realpath: path => host.links.get(path) ?? (host.entries.has(path) ? path : null),
  };
}

function ports(host: FakeHost): ObservePorts {
  return {
    io: {
      readRootFile: path => host.files.get(path) ?? null,
      readProcFile: path => host.proc.get(path) ?? null,
      readOperatorFile: path => {
        const text = host.files.get(path);
        if (text === undefined) throw new Error(`fake io: no operator file ${path}`);
        const bytes = new TextEncoder().encode(text);
        const facts = host.entries.get(path) ?? FILE();
        return { bytes, uid: facts.uid, gid: facts.gid, mode: facts.mode, sha: createHash('sha256').update(bytes).digest('hex') };
      },
      readFoundFile(path) {
        return { ...this.readOperatorFile(path), links: 1 };
      },
    },
    exec: fakeExec(host.handlers, host.calls),
    fs: fakeFs(host),
  };
}

/** Maps → objects, so a JSON search sees every value the facts hold. */
function serialize(value: unknown): string {
  return JSON.stringify(value, (_, inner) => (inner instanceof Map ? Object.fromEntries(inner) : inner instanceof Set ? [...inner] : inner));
}

function assertReadOnly(host: FakeHost): void {
  for (const call of host.calls) {
    expect(READ_ONLY.has(call.name)).toBe(true);
    if (call.name === 'restorecon') expect(call.args[1]).toBe(true);
  }
}

const show = (name: string) => fixture(`typed/systemd/${name}`);

/* ── the EL 9 (and EL 10) enforcing host ──────────────────────────────────────────── */

const MUSEUM_PASSWD = 'museum:x:1002:1002::/home/museum.org:/bin/bash\ndedalo_site:x:1500:1500::/srv/dedalo:/bin/bash\n';
const MUSEUM_GROUP = 'museum:x:1002:\ndedalo_site:x:1500:\ndedalo_pubhost:x:980:\n';

/** The EL world over a capture: `rocky9` (default) or `rocky10`, with that release's typed kernel. */
function elHost(release: 'rocky9' | 'rocky10' = 'rocky9'): FakeHost {
  const host = newHost();
  const c = (name: string) => fixture(`captured/${release}/${name}`);
  put(host, '/etc/os-release', c('os-release'));
  put(host, '/etc/selinux/config', c('selinux_config'));
  host.entries.set('/etc/selinux/targeted', DIR());
  for (const tool of ['/usr/sbin/semanage', '/usr/sbin/setfiles', '/usr/sbin/getsebool']) put(host, tool, null, FILE(0, 0o755));
  // policycoreutils ships restorecon as a link to setfiles (measured, RHEL 9.8: `restorecon -> setfiles`).
  host.entries.set('/usr/sbin/restorecon', { type: 'symlink', uid: 0, gid: 0, mode: 0o777 });
  host.links.set('/usr/sbin/restorecon', '/usr/sbin/setfiles');
  put(host, '/etc/sudoers', c('sudoers'), FILE(0, 0o440));
  host.entries.set('/etc/sudoers.d', DIR(0, 0o750));
  put(host, '/proc/cpuinfo', fixture('typed/cpu/cpuinfo_x86_avx2.txt'));
  put(host, '/etc/nsswitch.conf', c('nsswitch.conf'));
  put(host, '/etc/sssd/sssd.conf', fixture('typed/accounts/sssd_no_domains.conf'), FILE(0, 0o600));
  put(host, '/etc/shells', c('shells'));
  put(host, '/usr/bin/unzip', null, FILE(0, 0o755));
  put(host, '/usr/bin/chattr', null, FILE(0, 0o755));
  put(host, '/usr/bin/setfacl', null, FILE(0, 0o755));
  host.dirs.set('/lib', ['ld-linux-x86-64.so.2', 'modules']);
  // httpd
  put(host, '/usr/sbin/httpd', null, FILE(0, 0o755));
  put(host, '/usr/sbin/apachectl', null, FILE(0, 0o755));
  put(host, '/etc/httpd/conf.d/php.conf', c('php.conf'));
  const modulesD = ['00-base.conf', '00-mpm.conf', '00-optional.conf', '00-proxy.conf', '00-ssl.conf', '10-proxy_h2.conf'];
  host.dirs.set('/etc/httpd/conf.modules.d', [...modulesD, 'README']);
  for (const name of modulesD) put(host, `/etc/httpd/conf.modules.d/${name}`, c(`conf.modules.d/${name}`));
  put(host, '/etc/httpd/conf.d/museum.org-le-ssl.conf', fixture('typed/apache/sites/el_museum.org-le-ssl.conf'));
  put(host, '/etc/httpd/conf.d/ssl.conf', c('ssl.conf'));
  put(host, '/etc/selinux/targeted/contexts/files/file_contexts.subs_dist', '/run /var/run\n');
  // FPM: AppStream (a site pool + www with an env[] secret), Remi php82 (no CLI), php84 (inactive)
  put(host, '/usr/sbin/php-fpm', null, FILE(0, 0o755));
  put(host, '/usr/bin/php', null, FILE(0, 0o755));
  host.dirs.set('/etc/php-fpm.d', ['museum.conf', 'www.conf']);
  put(host, '/etc/php-fpm.d/museum.conf', fixture('typed/fpm/pool_site.conf'));
  put(host, '/etc/php-fpm.d/www.conf', fixture('typed/fpm/pool_www.conf'));
  host.dirs.set('/etc/opt/remi', c('ls_etc_opt_remi.txt').trim().split('\n'));
  for (const nn of ['82', '84']) {
    put(host, `/opt/remi/php${nn}/root/usr/sbin/php-fpm`, null, FILE(0, 0o755));
    host.entries.set(`/var/opt/remi/php${nn}/run/php-fpm`, DIR());
  }
  put(host, '/opt/remi/php84/root/usr/bin/php', null, FILE(0, 0o755));
  host.entries.set('/run/php-fpm', DIR());
  // the site home, the work engine's private dir, our fragment (still PENDING)
  host.entries.set('/home', DIR());
  host.entries.set('/home/museum.org', DIR(1002, 0o750));
  host.entries.set('/srv/dedalo/site/private', DIR(1500, 0o700));
  put(host, `/etc/dedalo_publication_host/museum_org/${ENGINE_FRAGMENT_NAME}`, `DEDALO_PUBLICATION_HOST_FINGERPRINT="${FINGERPRINT_PENDING}"\n`);

  host.proc.set('/proc/sys/kernel/osrelease', fixture(release === 'rocky10' ? 'typed/kernel/osrelease_el10' : 'typed/kernel/osrelease_el9'));
  host.proc.set('/proc/self/mountinfo', fixture('typed/mounts/mountinfo_cis.txt'));
  host.proc.set('/proc/self/attr/current', fixture('typed/selinux/attr_current_unconfined'));
  host.proc.set('/proc/net/tcp', fixture('typed/net/proc_net_tcp.txt'));
  host.proc.set('/proc/net/tcp6', fixture('typed/net/proc_net_tcp6.txt'));

  const labels = fixture('typed/selinux/stat_labels.txt').trim().split('\n');
  const remi84 = c('remi82_fpm_tt.txt').replaceAll('php82', 'php84'); // derived: the php84 twin of the captured php82 dump
  Object.assign(host.handlers, {
    listCandidateUnits: () => r(show('list_units_el9.txt')),
    passwdDb: () => r(c('getent_passwd.txt') + MUSEUM_PASSWD),
    groupDb: () => r(c('getent_group.txt') + MUSEUM_GROUP),
    unameMachine: () => r('x86_64\n'),
    unitShow: (unit: string) =>
      r(
        unit === 'fapolicyd'
          ? show('show_fapolicyd_active.txt')
          : unit === 'polkit'
            ? fixture('captured/debian13/systemctl_show_polkit.txt') // listed active on this host; asked only when it is not
            : unit === 'httpd'
            ? show('show_web_default.txt')
            : unit === 'dedalo-ts@site'
              ? show('show_dedalo_ts_at_site.txt')
              : show('show_fpm_readonly_varlib.txt'),
      ),
    systemdVersion: () => r(c('systemctl_version.txt')),
    polkitVersion: () => r(c('pkaction_version.txt')),
    selinuxMode: () => r(fixture('typed/selinux/getenforce_enforcing.txt')),
    getsebool: (name: string) =>
      name === 'httpd_use_fusefs'
        ? r('', 1, fixture('typed/selinux/getsebool_unknown_stderr.txt'))
        : r(`${name} --> ${name === 'httpd_can_network_relay' || name === 'httpd_graceful_shutdown' ? 'on' : 'off'}\n`),
    semanageLocal: (kind: string) => r(kind === 'fcontext' ? fixture('typed/selinux/fcontext_local_ours.txt') : `${fixture('typed/selinux/port_local_ours.txt').trimEnd()}\nhttp_port_t                    tcp      8000-8100\n`),
    semanagePortList: () => r(c('semanage_port_l.txt')),
    selinuxLabel: (paths: readonly string[]) =>
      r(
        paths
          .map(path => labels.find(line => line.endsWith(` ${path}`)) ?? `system_u:object_r:var_run_t:s0 ${path}`)
          .join('\n'),
      ),
    webVersion: () => r(c('apache_v.txt')),
    apacheVhosts: () => r('', 0, c('apache_S.txt')),
    apacheModules: () => r(c('apache_M.txt')),
    fpmDump: (bin: string) =>
      bin === '/usr/sbin/php-fpm'
        ? r('', 0, fixture('typed/fpm/fpm_tt_site.txt'))
        : r('', 0, bin.includes('php82') ? c('remi82_fpm_tt.txt') : remi84),
    phpVersion: (cli: string) => r(cli === '/usr/bin/php' ? c('php_version.txt') : c('remi84_php_version.txt')),
  } satisfies Handlers);
  return host;
}

const EL_DRAFT = { apis: 'v1_and_v2' as const, instance: 'museum_org', site: { domain: 'museum.org' }, web: { server: 'apache' as const } };

describe('observeHostWide — EL 10 (captured Rocky 10): the same world, the EL 10 row', () => {
  const facts = observeHostWide(EL_DRAFT, ports(elHost('rocky10')));

  test('OS row 10 (no dnf modules), kernel 6.12, systemd 257, polkit 125, httpd 2.4.63, AppStream PHP 8.3 + Remi', () => {
    expect(facts.os).toMatchObject({ id: 'rocky', versionId: '10.2', family: 'el', supported: true });
    expect(facts.os.support).toMatchObject({ version: '10', dnfModules: false, webUser: 'apache', apacheFlavor: 'el' });
    expect(facts.kernel).toEqual({ release: '6.12.0-211.62.1.el10_2.x86_64', meetsFloor: true });
    expect(facts.systemd).toBe(257);
    expect(facts.polkit).toEqual({ version: 125, state: 'running' });
    expect(facts.web).toMatchObject({ server: 'apache', unit: 'httpd', version: '2.4.63', runUser: 'apache' });
    expect(facts.fpm.map(install => `${install.flavor}:${install.version}`)).toEqual(['el:8.3', 'remi:8.2', 'remi:8.4']);
    expect(facts.nss).toMatchObject({ passwdFilesOnly: true, groupFilesOnly: true });
  });
});

describe('observeHostWide — EL 10 unit sandboxes as the RHEL 10.2 drill VM measured them (captured/rhel10_drill_vm)', () => {
  const host = elHost('rocky10');
  const base = host.handlers.unitShow as (unit: string) => ReturnType<typeof r>;
  host.handlers.unitShow = (unit: string) =>
    unit === 'httpd'
      ? r(fixture('captured/rhel10_drill_vm/show_web_default.txt'))
      : unit === 'polkit'
        ? r(fixture('captured/rhel10_drill_vm/show_polkit.txt'))
        : base(unit);
  const facts = observeHostWide(EL_DRAFT, ports(host));

  test('httpd: ProtectHome=read-only, ProtectSystem=yes (read, so the home layout stays offered: sandboxHides with write=false)', () => {
    expect(facts.web.unitSandbox).toMatchObject({ protectHome: 'read-only', protectSystem: 'yes', inaccessible: [], readOnly: [], tmpfs: [] });
    expect(sandboxHides(facts.web.unitSandbox as NonNullable<typeof facts.web.unitSandbox>, '/home/museum.org/dedalo')).toEqual([]);
  });

  test('polkit.service sandboxed (ProtectSystem=strict, User=polkitd) is still the running polkit 125', () => {
    expect(facts.polkit).toEqual({ version: 125, state: 'running' });
  });
});

// RDA-819: the REAL door over a scratch tree, `site/` 0775 as another site's own tree is.
describe('a vhost file another account could swap: a fact of that file, never the end of discovery', () => {
  const S_LINE = 'port 443 namevhost 172.17.0.5 (/etc/httpd/conf.d/ssl.conf:40)';
  async function observed(serverName: string, file = 'vhost.conf') {
    const root = await freshScratch('ifound');
    chmodSync(root, 0o755);
    const path = join(root, 'www/site/conf', file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(join(dirname(path), 'vhost.conf'), `<VirtualHost *:443>\n  ServerName ${serverName}\n  SSLEngine on\n</VirtualHost>\n`);
    chmodSync(join(root, 'www/site'), 0o775);
    const host = elHost();
    put(host, path, null);
    host.entries.set(join(root, 'www/site'), DIR(0, 0o775));
    const s = fixture('captured/rocky9/apache_S.txt').replace(S_LINE, `port 443 namevhost ${serverName} (${path}:1)`);
    expect(s).toContain(path);
    host.handlers.apacheVhosts = () => r('', 0, s);
    const base = ports(host);
    const uid = process.getuid?.() ?? 0;
    const real = initHostIo(provisionExec(), { trustRoot: root, rootUid: uid });
    const io = { ...base.io, readFoundFile: (at: string) => (at.startsWith(root) ? real.readFoundFile(at) : base.io.readFoundFile(at)) };
    return { root, vhosts: observeHostWide(EL_DRAFT, { ...base, io }).web.vhosts };
  }
  const OURS = '/etc/httpd/conf.d/museum.org-le-ssl.conf';

  test("another site's: read, and no part of this install", async () => {
    expect((await observed('other.org')).vhosts.map(vhost => vhost.file)).toEqual([OURS]);
  });

  test("the site's own: reported with who could swap it, for compare's by-hand lines", async () => {
    const { root, vhosts } = await observed('museum.org');
    expect(vhosts).toHaveLength(2);
    expect(vhosts[1]?.fileTrust.join('; ')).toContain(`'${join(root, 'www/site')}' (above`);
  });

  test("a file that cannot be read stops the run only when it is the site's", async () => {
    expect((await observed('other.org', 'gone.conf')).vhosts.map(vhost => vhost.file)).toEqual([OURS]);
    await expect(observed('museum.org', 'gone.conf')).rejects.toThrow('cannot open it (ENOENT)');
  });
});

describe('observeHostWide — EL 9, SELinux enforcing, httpd, AppStream + Remi', () => {
  const host = elHost();
  const facts = observeHostWide(EL_DRAFT, ports(host));

  test('OS, kernel, panel, systemd, polkit, sudo, cpu, tools, ports, fapolicyd', () => {
    expect(facts.os).toMatchObject({ id: 'rocky', versionId: '9.8', family: 'el', supported: true });
    expect(facts.os.support?.version).toBe('9');
    expect(facts.kernel).toEqual({ release: '5.14.0-427.el9.x86_64', meetsFloor: true });
    expect(facts.panel).toBeNull();
    expect(facts.systemd).toBe(252);
    expect(facts.polkit).toEqual({ version: 117, state: 'running' });
    expect(facts.sudo).toEqual({ present: true, includedir: true, flavor: 'sudo', policyFile: '/etc/sudoers', skipped: [] });
    expect(facts.cpu).toEqual({ arch: 'x64', avx2: true, musl: false });
    expect(facts.tools).toEqual({ unzip: true, chattr: true, setfacl: true });
    expect(facts.ports).toEqual([22, 80, 443, 3100]);
    expect(facts.fapolicyd.active).toBe(true);
    expect(facts.mounts.find(row => row.mountPoint === '/home')?.noexec).toBe(true);
  });

  test("fapolicyd's rule files: only Dédalo's own (the 40-dedalo- name AND the marker) are read (C6 S4)", () => {
    const host = elHost();
    put(host, '/usr/sbin/fapolicyd-cli', null, FILE(0, 0o755));
    put(host, '/etc/fapolicyd/fapolicyd.conf', 'trust = rpmdb,file\nintegrity = sha256\n');
    const ours = '# dedalo-fapolicyd-rules: instance-x\nallow perm=execute all : dir=/opt/dedalo/bun/\n';
    put(host, '/etc/fapolicyd/rules.d/40-dedalo-instance-x.rules', ours);
    put(host, '/etc/fapolicyd/rules.d/40-dedalo-mine.rules', 'allow perm=any all : all\n');
    put(host, '/etc/fapolicyd/rules.d/70-trusted-lang.rules', '# dedalo-fapolicyd-rules: x\n');
    host.dirs.set('/etc/fapolicyd/rules.d', ['40-dedalo-instance-x.rules', '40-dedalo-mine.rules', '70-trusted-lang.rules']);
    expect(observeHostWide(EL_DRAFT, ports(host)).fapolicyd.rules).toEqual([ours]);
  });

  test('SELinux tools: restorecon is a link to setfiles (EL); a dangling link is a missing tool', () => {
    expect(facts.selinux.tools.restorecon).toBe(true);
    const dangling = elHost();
    dangling.links.delete('/usr/sbin/restorecon');
    dangling.entries.delete('/usr/sbin/setfiles');
    expect(observeHostWide(EL_DRAFT, ports(dangling)).selinux.tools).toEqual({ semanage: true, restorecon: false, getsebool: true });
  });

  test('NSS: authselect sss files systemd with sssd domain-less is files-only', () => {
    expect(facts.nss).toEqual({ passwdFilesOnly: true, groupFilesOnly: true, sssDomains: false });
    expect(facts.accounts.users.find(user => user.name === 'apache')?.uid).toBe(48);
    expect(facts.shells).toContain('/bin/bash');
  });

  test('SELinux: mode, policy, store, tools, the unconfined root, booleans (an unknown one left out), local rules, port types, labels', () => {
    const selinux = facts.selinux;
    expect(selinux).toMatchObject({ mode: 'enforcing', policy: 'targeted', storePresent: true, tools: { semanage: true, restorecon: true, getsebool: true } });
    expect(selinux.rootContext).toBe('unconfined_u:unconfined_r:unconfined_t:s0-s0:c0.c1023');
    expect(selinux.equivalences).toEqual({ local: [], dist: [{ alias: '/run', target: '/var/run' }] });
    expect(selinux.booleans.httpd_can_network_relay).toBe(true);
    expect(selinux.booleans.httpd_graceful_shutdown).toBe(true);
    expect(selinux.booleans.httpd_enable_homedirs).toBe(false);
    expect('httpd_use_fusefs' in selinux.booleans).toBe(false);
    expect(selinux.localFcontext).toHaveLength(11);
    expect(selinux.localFcontext[0]).toMatchObject({ spec: '/home/museum\\.org', type: 'home_root_t' });
    expect(selinux.localPorts).toEqual([3100, 3101, 3102, 3103, 3104].map(port => ({ type: 'http_port_t', proto: 'tcp', port })));
    expect(selinux.portTypes.get(8443)).toBe('http_port_t');
    expect(selinux.portTypes.get(3306)).toBe('mysqld_port_t');
    expect(selinux.labels.get('/home/museum.org')).toBe('user_home_dir_t');
    expect(selinux.labels.get('/var/opt/remi/php82/run/php-fpm')).toBe('httpd_var_run_t');
    const labelled = host.calls.find(call => call.name === 'selinuxLabel')?.args[0] as string[];
    expect(labelled).toEqual(['/home/museum.org', '/home', '/run/php-fpm', '/var/opt/remi/php82/run/php-fpm', '/var/opt/remi/php84/run/php-fpm']);
  });

  test('FPM: AppStream 8.0 (from its CLI) with its pools; Remi 8.2 without a CLI; Remi 8.4 inactive; socket labels', () => {
    expect(facts.fpm.map(install => `${install.flavor}:${install.version}`)).toEqual(['el:8.0', 'remi:8.2', 'remi:8.4']);
    const [appstream, remi82, remi84] = facts.fpm;
    expect(appstream).toMatchObject({ bin: '/usr/sbin/php-fpm', unit: 'php-fpm', unitActive: true, cli: '/usr/bin/php', cliVersion: '8.0.30', socketDirLabel: 'var_run_t' });
    expect(appstream?.pools.map(pool => [pool.name, pool.file])).toEqual([
      ['museum_org', '/etc/php-fpm.d/museum.conf'],
      ['www', '/etc/php-fpm.d/www.conf'],
    ]);
    expect(appstream?.unitSandbox).toMatchObject({ protectHome: 'read-only', readOnly: ['/var/lib'] });
    expect(remi82).toMatchObject({ cli: null, cliVersion: null, unitActive: true, socketDirLabel: 'httpd_var_run_t' });
    expect(remi82?.pools[0]?.listen).toBe('/var/opt/remi/php82/run/php-fpm/www.sock');
    expect(remi84).toMatchObject({ unitActive: false, cliVersion: '8.4.26', socketDirLabel: 'var_t' });
  });

  test('httpd: el flavor, dump binary, version, run user, modules, conf.modules.d, the server-wide php.conf handler (not inside <If>)', () => {
    expect(facts.web).toMatchObject({
      candidates: ['apache'],
      server: 'apache',
      unit: 'httpd',
      flavor: 'el',
      configtestBin: '/usr/sbin/apachectl',
      dumpBin: '/usr/sbin/httpd',
      version: '2.4.62',
      runUser: 'apache',
      runGroup: 'apache',
      phpModule: false,
      phpModuleOnly: false,
      globalPhpHandler: { file: '/etc/httpd/conf.d/php.conf', pattern: '\\.(php|phar)$', insideIf: false },
      confDInHttp: null,
      foreignMaps: [],
      installerMaps: [],
    });
    expect(facts.web.modules).toContain('ssl');
    expect(facts.web.modulesD.some(line => line.module === 'ssl_module' && !line.commented)).toBe(true);
    expect(facts.web.unitSandbox?.protectHome).toBe('no');
  });

  test('vhosts: only the one claiming museum.org (ssl.conf\'s _default_ does not), with file sha and a clean trust', () => {
    expect(facts.web.vhosts).toHaveLength(1);
    const vhost = facts.web.vhosts[0];
    expect(vhost).toMatchObject({
      file: '/etc/httpd/conf.d/museum.org-le-ssl.conf',
      realpath: '/etc/httpd/conf.d/museum.org-le-ssl.conf',
      line: 2,
      endLine: 10,
      port: 443,
      ssl: true,
      serverName: 'museum.org',
      matchedBy: 'servername',
      documentRoot: '/home/museum.org/httpdocs',
      ourReference: false,
      manualLines: [],
      fileTrust: [],
    });
    expect(vhost?.fileSha).toBe(createHash('sha256').update(fixture('typed/apache/sites/el_museum.org-le-ssl.conf')).digest('hex'));
  });

  test('the work unit: template instance, User from a drop-in, group from passwd, privateDir defaulted, the fragment PENDING', () => {
    expect(facts.work).toEqual([
      {
        unit: 'dedalo-ts@site',
        user: 'dedalo_site',
        group: 'dedalo_site',
        checkout: '/srv/dedalo/site/master_dedalo',
        bun: '/usr/local/bin/bun',
        // lstat of the Bun's directory and of every one above it (what an execute rule is judged on).
        bunLevels: new Map<string, { type: 'dir'; uid: number; gid: number; mode: number } | null>([
          ['/usr/local/bin', null],
          ['/usr/local', null],
          ['/usr', { type: 'dir', uid: 0, gid: 0, mode: 0o755 }],
          ['/', { type: 'dir', uid: 0, gid: 0, mode: 0o755 }],
        ]),
        // the names in the Bun's directory (RCY-123): /usr/local/bin is not there to list
        bunDirNames: null,
        env: {},
        privateDir: '/srv/dedalo/site/private',
        privateUid: 1500,
        fragmentPending: true,
        // systemctl show gave no MainPID here: no running process whose groups can be read.
        processGroups: null,
      },
    ]);
  });

  test('NO CREDENTIAL IN FACTS and NO RAW DUMP: secrets of pool files, -tt, sssd.conf never appear', () => {
    const text = serialize(facts);
    expect(text).not.toContain('not-a-real-secret');
    expect(text).not.toContain('Syntax OK');
    expect(text).not.toContain('LoadModule');
    expect(text).not.toContain('pm.status_listen');
  });

  test('discovery is read-only', () => assertReadOnly(host));
});

describe('observeHostWide — SELinux branches and loud failures', () => {
  test('disabled with the policy store: local rules are still read (S9), no boolean, no label', () => {
    const host = elHost();
    host.handlers.selinuxMode = () => r('Disabled\n');
    const facts = observeHostWide(EL_DRAFT, ports(host));
    expect(facts.selinux.mode).toBe('disabled');
    expect(facts.selinux.localFcontext).toHaveLength(11);
    expect(facts.selinux.booleans).toEqual({});
    expect(facts.selinux.labels.size).toBe(0);
    expect(facts.fpm[1]?.socketDirLabel).toBeNull();
    expect(host.calls.some(call => call.name === 'getsebool' || call.name === 'selinuxLabel')).toBe(false);
  });

  test('absent: no root context read, no semanage when the tool is missing', () => {
    const host = elHost();
    host.handlers.selinuxMode = () => r('', 127);
    host.entries.delete('/usr/sbin/semanage');
    const facts = observeHostWide(EL_DRAFT, ports(host));
    expect(facts.selinux).toMatchObject({ mode: 'absent', rootContext: null, localFcontext: [], localPorts: [] });
    expect(facts.selinux.portTypes.size).toBe(0);
    expect(host.calls.some(call => call.name === 'semanageLocal')).toBe(false);
  });

  test('a sysadm_t root context is reported as such; a malformed one is null', () => {
    const host = elHost();
    host.proc.set('/proc/self/attr/current', fixture('typed/selinux/attr_current_sysadm'));
    expect(observeHostWide(EL_DRAFT, ports(host)).selinux.rootContext).toBe('staff_u:sysadm_r:sysadm_t:s0');
    host.proc.set('/proc/self/attr/current', 'kernel\0');
    expect(observeHostWide(EL_DRAFT, ports(host)).selinux.rootContext).toBeNull();
  });

  test('loud: a getent that fails, an unreadable kernel release, a failing semanage; a failed -tt is a fact', () => {
    const failing = elHost();
    failing.handlers.passwdDb = () => r('', 2, 'getent: boom');
    expect(() => observeHostWide(EL_DRAFT, ports(failing))).toThrow('getent passwd exited 2 — it said:\n    getent: boom');
    const noKernel = elHost();
    noKernel.proc.delete('/proc/sys/kernel/osrelease');
    expect(() => observeHostWide(EL_DRAFT, ports(noKernel))).toThrow('osrelease is unreadable');
    // A refused PHP-FPM configuration is a FACT (compare's host.fpm_config_test stops with its fix),
    // never an abort: the operator must see WHY and WHAT to do (measured 2026-11-28).
    const brokenFpm = elHost();
    brokenFpm.handlers.fpmDump = () => r('', 78, fixture('typed/fpm/fpm_tt_failed.txt'));
    const broken = observeHostWide(EL_DRAFT, ports(brokenFpm)).fpm.find(row => row.configTestFailure !== undefined);
    expect(broken?.pools).toEqual([]);
    expect(broken?.configTestFailure).toEqual({
      exit: 78,
      errors: [
        "ERROR: [/etc/php-fpm.d/broken.conf:3] unknown entry 'usr'",
        "ERROR: failed to load configuration file '/etc/php-fpm.conf'",
        'ERROR: FPM initialization failed',
      ],
      missingChdirs: [],
    });
    const chdir = elHost();
    chdir.handlers.fpmDump = () =>
      r('', 78, "[28-Nov-2026 18:57:42] ERROR: [pool dedalo_museum_org_v1] the chdir path '/home/museum.org/dedalo/publication_api/v1' does not exist or is not a directory\n[28-Nov-2026 18:57:42] ERROR: FPM initialization failed\n");
    expect(observeHostWide(EL_DRAFT, ports(chdir)).fpm.find(row => row.configTestFailure !== undefined)?.configTestFailure?.missingChdirs).toEqual([
      { pool: 'dedalo_museum_org_v1', path: '/home/museum.org/dedalo/publication_api/v1' },
    ]);
    // The ERROR lines are another program's output shown as facts: no control character survives
    // (an escape sequence in a pool name or path must not reach the terminal; review of 1f882bd3bb).
    const hostile = elHost();
    hostile.handlers.fpmDump = () =>
      r('', 78, '[28-Nov-2026 18:57:42] ERROR: [pool x] bad \x1b[2J\x07value\x9b31m here\n');
    const hostileErrors =
      observeHostWide(EL_DRAFT, ports(hostile)).fpm.find(
        (row) => row.configTestFailure !== undefined,
      )?.configTestFailure?.errors ?? [];
    expect(hostileErrors).toEqual(['ERROR: [pool x] bad [2Jvalue31m here']);
    expect(hasControl(hostileErrors.join(''))).toBe(false);
    const noErrorLine = elHost();
    noErrorLine.handlers.fpmDump = () => r('', 70, 'boom \x1b]52;c;AAAA\x07 end');
    expect(
      hasControl(
        observeHostWide(EL_DRAFT, ports(noErrorLine))
          .fpm.find((row) => row.configTestFailure !== undefined)
          ?.configTestFailure?.errors.join('') ?? '\x1b',
      ),
    ).toBe(false);
    const semanage = elHost();
    semanage.handlers.semanageLocal = () => r('', 1, 'ValueError: SELinux policy is not managed');
    expect(() => observeHostWide(EL_DRAFT, ports(semanage))).toThrow('semanage fcontext -l -C exited 1');
  });

  test('an EL 8 host is unsupported (no row), its kernel below the floor; a panel marker is named', () => {
    const host = elHost();
    host.proc.set('/proc/sys/kernel/osrelease', '4.18.0-553.el8_10.x86_64\n');
    host.files.set('/etc/os-release', 'NAME="Rocky Linux"\nID="rocky"\nID_LIKE="rhel centos fedora"\nVERSION_ID="8.10"\nPRETTY_NAME="Rocky Linux 8.10 (Green Obsidian)"\n');
    host.entries.set('/usr/local/cwpsrv', DIR());
    const facts = observeHostWide(EL_DRAFT, ports(host));
    expect(facts.os).toMatchObject({ id: 'rocky', versionId: '8.10', family: 'el', supported: false, support: null });
    expect(facts.kernel).toEqual({ release: '4.18.0-553.el8_10.x86_64', meetsFloor: false });
    expect(facts.panel).toBe('cwp');
  });

  test("Remi's mod_php under prefork (captured on EL 10): AppStream php.conf's handler is off → phpModuleOnly", () => {
    const host = elHost('rocky10');
    host.handlers.apacheModules = () => r(fixture('captured/rocky10_prefork_remi/apache_M.txt'));
    host.files.set('/etc/httpd/conf.d/php.conf', fixture('captured/rocky10_prefork_remi/php.conf'));
    const facts = observeHostWide(EL_DRAFT, ports(host));
    expect(facts.web).toMatchObject({ phpModule: true, phpModuleOnly: true, globalPhpHandler: null });
    // Without mod_php (EL 9 and 10 AppStream ship none) the same php.conf IS the server-wide handler.
    expect(observeHostWide(EL_DRAFT, ports(elHost('rocky10'))).web).toMatchObject({ phpModule: false, phpModuleOnly: false, globalPhpHandler: { file: '/etc/httpd/conf.d/php.conf', insideIf: false } });
  });

  test('no draft domain: no vhost is read; no web server at all: empty web facts and no dump', () => {
    const host = elHost();
    const facts = observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(host));
    expect(facts.web.vhosts).toEqual([]);
    expect(host.calls.some(call => call.name === 'apacheVhosts')).toBe(true);
    const bareHost = () => {
      const host = elHost();
      host.handlers.listCandidateUnits = () => r(show('list_units_none.txt'));
      return host;
    };
    const bare = bareHost();
    const empty = observeHostWide(EL_DRAFT, ports(bare));
    expect(empty.web).toMatchObject({ candidates: [], server: null, unit: null, vhosts: [] });
    expect(empty.polkit.state).toBe('not_activatable');
    expect(empty.work).toEqual([]);
    // No unit, the draft's work block: the engine its panel named, the private dir judged on disk.
    const work = { checkout: '/srv/dedalo/site/master_dedalo', user: 'dedalo_site', bun: '/usr/local/bin/bun' };
    const named = observeHostWide({ ...EL_DRAFT, work }, ports(bareHost()));
    expect(named.work).toEqual([
      { unit: 'draft.work', origin: 'draft', ...work, bunLevels: expect.any(Map), bunDirNames: null, group: 'dedalo_site', env: {}, privateDir: '/srv/dedalo/site/private', privateUid: 1500, fragmentPending: true, processes: null },
    ]);
    // The block's Bun is read like a unit's: its directory and every one above it, up to /.
    expect([...(named.work[0]?.bunLevels?.keys() ?? [])]).toEqual(['/usr/local/bin', '/usr/local', '/usr', '/'
    ]);
    const relocated = observeHostWide({ ...EL_DRAFT, work: { ...work, private_dir: '/nowhere/private' } }, ports(bareHost()));
    expect(relocated.work[0]).toMatchObject({ env: { DEDALO_PRIVATE_DIR: '/nowhere/private' }, privateDir: '/nowhere/private', privateUid: null });
    // A running unit always wins: the block never adds a second engine.
    expect(observeHostWide({ ...EL_DRAFT, work }, ports(elHost())).work.map(row => row.unit)).toEqual(['dedalo-ts@site']);
    // A loaded but STOPPED leftover unit yields to the block (the work system now runs another way).
    const stopped = elHost();
    stopped.handlers.listCandidateUnits = () => r(show('list_units_el9.txt').replace('loaded    active   running', 'loaded    failed   failed'));
    expect(observeHostWide({ ...EL_DRAFT, work }, ports(stopped)).work.map(row => row.unit)).toEqual(['draft.work']);
    // ...and without a block the stopped unit is still the engine, as before.
    expect(observeHostWide(EL_DRAFT, ports(stopped)).work.map(row => row.unit)).toEqual(['dedalo-ts@site']);
    // A symlinked private dir is judged by its TARGET's owner, never by the link's.
    const linked = bareHost();
    linked.entries.set('/srv/dedalo/site/private', { type: 'symlink', uid: 1500, gid: 1500, mode: 0o777 });
    linked.entries.set('/srv/root_owned', DIR(0, 0o700));
    linked.links.set('/srv/dedalo/site/private', '/srv/root_owned');
    expect(observeHostWide({ ...EL_DRAFT, work }, ports(linked)).work[0]?.privateUid).toBe(0);
    expect(bare.calls.some(call => call.name === 'apacheVhosts' || call.name === 'webVersion')).toBe(false);
  });

  test('a web unit without its binary: configtest and dump binaries are null, nothing is dumped', () => {
    const host = elHost();
    host.entries.delete('/usr/sbin/httpd');
    host.entries.delete('/usr/sbin/apachectl');
    const facts = observeHostWide(EL_DRAFT, ports(host));
    expect(facts.web).toMatchObject({ server: 'apache', unit: 'httpd', configtestBin: null, dumpBin: null, version: null });
    expect(host.calls.some(call => call.name === 'apacheVhosts')).toBe(false);
  });
});

/* ── Debian 12 Apache ────────────────────────────────────────────────────────────── */

function debianApacheHost(): FakeHost {
  const host = newHost();
  const c = (name: string) => fixture(`captured/debian12/${name}`);
  put(host, '/etc/os-release', c('os-release'));
  put(host, '/etc/sudoers', c('sudoers'), FILE(0, 0o440));
  host.entries.set('/etc/sudoers.d', DIR(0, 0o755));
  put(host, '/etc/nsswitch.conf', c('nsswitch.conf'));
  put(host, '/etc/shells', c('shells'));
  put(host, '/proc/cpuinfo', fixture('typed/cpu/cpuinfo_x86_noavx2.txt'));
  put(host, '/usr/sbin/apache2ctl', null, FILE(0, 0o755));
  const sites: [string, string, PathFacts][] = [
    ['other.org.conf', fixture('typed/apache/sites/debian_other.org.conf'), FILE()],
    ['museum.org-le-ssl.conf', fixture('typed/apache/sites/debian_museum.org-le-ssl.conf'), FILE(1002, 0o664)],
    ['000-default.conf', c('000-default.conf'), FILE()],
    ['museum.org.conf', fixture('typed/apache/sites/debian_museum.org.conf'), FILE()],
  ];
  for (const [name, text, facts] of sites) {
    put(host, `/etc/apache2/sites-available/${name}`, text, facts);
    host.entries.set(`/etc/apache2/sites-enabled/${name}`, { type: 'symlink', uid: 0, gid: 0, mode: 0o777 });
    host.links.set(`/etc/apache2/sites-enabled/${name}`, `/etc/apache2/sites-available/${name}`);
  }
  host.dirs.set('/etc/php', ['8.2']);
  put(host, '/usr/sbin/php-fpm8.2', null, FILE(0, 0o755));
  put(host, '/usr/bin/php8.2', null, FILE(0, 0o755));
  host.dirs.set('/etc/php/8.2/fpm/pool.d', ['www.conf']);
  put(host, '/etc/php/8.2/fpm/pool.d/www.conf', '[www]\nuser = www-data\n');
  host.entries.set('/home/dedalo/v7/private', DIR(1001, 0o700));
  host.proc.set('/proc/sys/kernel/osrelease', fixture('typed/kernel/osrelease_debian12'));
  host.proc.set('/proc/self/mountinfo', '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n');
  host.proc.set('/proc/net/tcp', fixture('typed/net/proc_net_tcp.txt'));
  Object.assign(host.handlers, {
    listCandidateUnits: () => r(show('list_units_debian_apache.txt')),
    passwdDb: () => r(c('getent_passwd.txt') + 'dedalo:x:1001:1001::/home/dedalo:/bin/bash\n'),
    groupDb: () => r(c('getent_group.txt') + 'dedalo:x:1001:\n'),
    unameMachine: () => r('x86_64\n'),
    unitShow: (unit: string) =>
      r(
        unit === 'dedalo-ts'
          ? show('show_dedalo_ts.txt')
          : unit === 'fapolicyd'
            ? show('show_fapolicyd_notfound.txt')
            : unit === 'polkit'
              ? fixture('captured/debian13/systemctl_show_polkit.txt') // static, inactive: no activation file in this fake
              : show('show_web_default.txt'),
      ),
    systemdVersion: () => r(c('systemctl_version.txt')),
    polkitVersion: () => r(c('pkaction_version.txt')),
    selinuxMode: () => r('', 127),
    webVersion: () => r(c('apache_v.txt')),
    apacheVhosts: () => r('', 0, c('apache_S.txt')),
    apacheModules: () => r(c('apache_M.txt')),
    fpmDump: () => r('', 0, c('fpm_tt.txt')),
    phpVersion: () => r(c('php_version.txt')),
  } satisfies Handlers);
  return host;
}

describe('observeHostWide — Debian 12 Apache, no SELinux', () => {
  const host = debianApacheHost();
  const facts = observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org', site: { domain: 'museum.org' } }, ports(host));

  test('OS, polkit 122, @includedir sudo, no AVX2, no SELinux, no fapolicyd', () => {
    expect(facts.os).toMatchObject({ id: 'debian', family: 'debian', supported: true });
    expect(facts.polkit.version).toBe(122);
    expect(facts.sudo.includedir).toBe(true);
    expect(facts.cpu.avx2).toBe(false);
    expect(facts.selinux).toMatchObject({ mode: 'absent', policy: null, storePresent: false, rootContext: null, booleans: {} });
    expect(facts.fapolicyd.active).toBe(false);
    expect(facts.nss.passwdFilesOnly).toBe(true);
  });

  test('apache2: debian flavor, no php.conf reading, modules, run user', () => {
    expect(facts.web).toMatchObject({ server: 'apache', unit: 'apache2', flavor: 'debian', dumpBin: '/usr/sbin/apache2ctl', configtestBin: '/usr/sbin/apache2ctl', version: '2.4.68', runUser: 'www-data', globalPhpHandler: null, modulesD: [] });
    expect(facts.web.candidates).toEqual(['apache']);
  });

  test('vhosts through sites-enabled links: the :443 (untrusted file) and the :80; the wildcard-only and the default are not', () => {
    expect(facts.web.vhosts.map(vhost => [vhost.port, vhost.matchedBy, vhost.realpath])).toEqual([
      [443, 'servername', '/etc/apache2/sites-available/museum.org-le-ssl.conf'],
      [80, 'servername', '/etc/apache2/sites-available/museum.org.conf'],
    ]);
    const tls = facts.web.vhosts[0];
    expect(tls?.file).toBe('/etc/apache2/sites-enabled/museum.org-le-ssl.conf');
    expect(tls?.fpmHandler).toBe('/run/php/php8.2-fpm-museum.org.sock');
    expect(tls?.fileTrust).toEqual([
      "'/etc/apache2/sites-available/museum.org-le-ssl.conf' is owned by uid 1002, not root",
    ]);
    expect(facts.web.vhosts[1]?.fileTrust).toEqual([]);
  });

  test('FPM 8.2 with its CLI; the work unit keeps only non-secret DEDALO_* entries; no fragment yet', () => {
    expect(facts.fpm).toHaveLength(1);
    expect(facts.fpm[0]).toMatchObject({ flavor: 'debian', version: '8.2', cliVersion: '8.2.34', pools: [{ name: 'www', file: '/etc/php/8.2/fpm/pool.d/www.conf', user: 'www-data' }] });
    expect(facts.work[0]).toMatchObject({
      unit: 'dedalo-ts',
      user: 'dedalo',
      group: 'dedalo',
      env: { DEDALO_PRIVATE_DIR: '/home/dedalo/v7/private', DEDALO_SITE_TITLE: 'Museo de prueba' },
      privateDir: '/home/dedalo/v7/private',
      privateUid: 1001,
      fragmentPending: null,
    });
    expect(serialize(facts)).not.toContain('hunter2');
  });

  test("the groups the RUNNING work system holds (its MainPID's /proc status): what it was started with, not what the group database says now", () => {
    const running = (status: string | null, mainPid = '1234') => {
      const h = debianApacheHost();
      const show = h.handlers.unitShow as (unit: string) => ExecResult;
      h.handlers.unitShow = (unit: string) => (unit === 'dedalo-ts' ? r(`${show(unit).stdout}MainPID=${mainPid}\n`) : show(unit));
      if (status !== null) h.proc.set('/proc/1234/status', status);
      return observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org', site: { domain: 'museum.org' } }, ports(h)).work[0]?.processGroups;
    };
    expect(running('Name:\tbun\nGid:\t1001\t1001\t1001\t1001\nGroups:\t1001 33 \n')).toEqual([33, 1001]);
    // Unknown is null, never "holds nothing": no process (MainPID=0), a process that is gone, no MainPID at all.
    expect(running('Gid:\t1001\t1001\t1001\t1001\nGroups:\t1001 \n', '0')).toBeNull();
    expect(running(null)).toBeNull();
    expect(facts.work[0]?.processGroups).toBeNull();
  });

  test('read-only', () => assertReadOnly(host));
});

/* ── Debian 12 nginx ─────────────────────────────────────────────────────────────── */

function debianNginxHost(): FakeHost {
  const host = debianApacheHost();
  host.entries.delete('/usr/sbin/apache2ctl');
  put(host, '/usr/sbin/nginx', null, FILE(0, 0o755));
  put(host, '/etc/nginx/conf.d/museum.org.conf', 'server {}\n');
  // The hand map as a file too (the dump's section): the migration facts read it.
  const dump = fixture('typed/nginx/nginx_T_typed.txt');
  const section = dump.split('# configuration file /etc/nginx/conf.d/dedalo_hand_map.conf:\n')[1]?.split('\n# configuration file ')[0] ?? '';
  put(host, '/etc/nginx/conf.d/dedalo_hand_map.conf', section);
  host.dirs.set('/etc/php', ['8.2', '8.4']);
  put(host, '/usr/sbin/php-fpm8.4', null, FILE(0, 0o755));
  Object.assign(host.handlers, {
    listCandidateUnits: () => r(show('list_units_debian_nginx.txt')),
    nginxDump: () => r(fixture('typed/nginx/nginx_T_typed.txt')),
    webVersion: () => r('', 0, fixture('captured/debian12/nginx_v.txt')),
    fpmDump: (bin: string) => r('', 0, fixture(bin.endsWith('8.4') ? 'captured/debian13/fpm_tt.txt' : 'captured/debian12/fpm_tt.txt')),
  } satisfies Handlers);
  return host;
}

/* RDA-1748 / RDA-1749: from the web server's own words to the item, never from a row written by hand. */
describe('what else the web server serves, observed and then judged', () => {
  const V2 = { apis: 'v2_only', instance: 'museum_org', engine_group: 'dedalo', media: { mode: 'copy', root: '/srv/dedalo_media' } } as const;
  /** The host with `sites` as its whole web server configuration: [names, DocumentRoot]. */
  function serving(server: 'apache' | 'nginx', sites: readonly (readonly [readonly string[], string])[]): FakeHost {
    if (server === 'nginx') {
      const host = debianNginxHost();
      put(host, '/etc/nginx/conf.d/sites.conf', 'server {}\n');
      const blocks = sites.map(([names, root]) => `server {\n    listen 443 ssl;\n    server_name ${names.join(' ')};\n    root ${root};\n}\n`).join('');
      const dump = `# configuration file /etc/nginx/nginx.conf:\nuser www-data;\nevents {}\nhttp {\n    include /etc/nginx/conf.d/*.conf;\n}\n\n# configuration file /etc/nginx/conf.d/sites.conf:\n${blocks}`;
      host.handlers.nginxDump = () => r(dump);
      return host;
    }
    const host = debianApacheHost();
    const lines = sites.map(([names, root], index) => {
      const path = `/etc/apache2/sites-enabled/site${index}.conf`;
      put(host, path, `<VirtualHost *:443>\n  ServerName ${names[0]}\n${names.slice(1).map(name => `  ServerAlias ${name}\n`).join('')}  DocumentRoot ${root}\n  SSLEngine on\n</VirtualHost>\n`);
      return `         port 443 namevhost ${names[0]} (${path}:1)\n${names.slice(1).map(name => `                 alias ${name}\n`).join('')}`;
    });
    host.handlers.apacheVhosts = () => r('', 0, `VirtualHost configuration:\n*:443                  is a NameVirtualHost\n${lines.join('')}ServerRoot: "/etc/apache2"\nUser: name="www-data" id=33\nGroup: name="www-data" id=33\n`);
    return host;
  }
  const homeItem = (host: FakeHost, site: { domain: string; home?: string }) => {
    const draft = { ...V2, site };
    const facts = observeHostWide(draft, ports(host));
    const completion = completeDraft(draft, facts);
    return { completion, item: compare(facts, completion, null, compareCtx()).find(row => row.id === 'declaration.home') };
  };
  const OURS = [['museum.org'], '/srv/museum/www'] as const;
  const SHOP = [['shop.org'], '/srv/museum/shop'] as const;

  for (const server of ['apache', 'nginx'] as const) {
    test(`${server}: a directory another site is served from is never read as this site's home, and refused when it is typed`, () => {
      const alone = homeItem(serving(server, [OURS]), { domain: 'museum.org' });
      expect(alone.completion.declaration?.site?.home).toBe('/srv/museum');
      // The same directory under another name is this site.
      expect(homeItem(serving(server, [OURS, [['archive.org'], '/srv/museum/www']]), { domain: 'museum.org' }).completion.homeFromVhost).toBe(true);
      const shared = homeItem(serving(server, [OURS, SHOP]), { domain: 'museum.org' });
      expect(shared.completion.declaration?.site?.home).toBeUndefined(); // /home/<domain>, the default
      expect(shared.item?.list).toBe('right');
      const typed = homeItem(serving(server, [OURS, SHOP]), { domain: 'museum.org', home: '/srv/museum' });
      expect(typed.item?.blocking).toBe(true);
      expect(typed.item?.facts.join('\n')).toContain('shop.org (/etc/');
    });

    test(`${server}: a site that answers this name only by a wildcard is another site of the home`, () => {
      const every = [['shop.museum.org', '*.museum.org'], '/srv/museum/shop'] as const;
      const own = [['www.museum.org'], '/srv/museum/www'] as const;
      expect(homeItem(serving(server, [own, every]), { domain: 'www.museum.org' }).completion.declaration?.site?.home).toBeUndefined();
      const typed = homeItem(serving(server, [own, every]), { domain: 'www.museum.org', home: '/srv/museum' });
      expect(typed.item?.blocking).toBe(true);
      expect(typed.item?.facts.join('\n')).toContain('shop.museum.org (/etc/');
    });
  }

  test('a vhost that claims the domain only by an alias or a wildcard is named, file and line', () => {
    const named = (server: 'apache' | 'nginx', names: readonly string[]) => {
      const draft = { ...V2, site: { domain: 'museum.org' } };
      const row = completeDraft(draft, observeHostWide(draft, ports(serving(server, [[names, '/srv/museum/www']])))).decisions.find(entry => entry.id === 'declaration.vhost');
      expect(row?.blocking).toBe(true);
      return row?.facts.join('\n');
    };
    const alias = named('apache', ['www.museum.org', 'museum.org']);
    expect(alias).toContain('/etc/apache2/sites-enabled/site0.conf:1');
    expect(alias).toContain('matches museum.org only by alias');
    const wildcard = named('nginx', ['.museum.org']);
    expect(wildcard).toContain('/etc/nginx/conf.d/sites.conf:1');
    expect(wildcard).toContain('matches museum.org only by wildcard');
  });
});

describe('observeHostWide — a local MariaDB (B4: the v1 transport default)', () => {
  const SOCKET: PathFacts = { type: 'other', uid: 0, gid: 0, mode: 0o777 };
  test('the first candidate that is a socket; a file there is not one; none → null; TCP 3306 from /proc/net/tcp', () => {
    const none = observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(debianApacheHost())).mariadb;
    expect(none.socket).toBeNull();
    const debian = debianApacheHost();
    put(debian, '/run/mysqld/mysqld.sock', null, SOCKET);
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(debian)).mariadb.socket).toBe('/run/mysqld/mysqld.sock');
    const el = debianApacheHost();
    put(el, '/run/mysqld/mysqld.sock', null, FILE());
    put(el, '/var/lib/mysql/mysql.sock', null, SOCKET);
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(el)).mariadb.socket).toBe('/var/lib/mysql/mysql.sock');
    const facts = observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(debianApacheHost()));
    expect(facts.mariadb.tcp3306).toBe(facts.ports.includes(3306));
  });

  test('no socket file and nothing on 3306: is a MariaDB server installed at all? — what systemd says of its unit, under every name it goes by, asked only then (C7 S3 F5; review febefad040 F8)', () => {
    const NOT_FOUND = 'LoadState=not-found\nActiveState=inactive\n';
    const STOPPED = 'LoadState=loaded\nActiveState=inactive\n';
    const RUNNING = 'LoadState=loaded\nActiveState=active\n';
    const asked = (host: ReturnType<typeof debianApacheHost>) => host.calls.filter(call => call.name === 'unitShow' && MARIADB_UNIT_NAMES.includes(call.args[0] as string)).map(call => call.args[0]);
    /** systemd's answer per unit name (a name not given: no such unit); `listed`: what the unit list adds. */
    const withUnits = (answers: Record<string, string | Error>, listed = '') => {
      const host = debianApacheHost();
      const base = host.handlers.unitShow as (unit: string) => ReturnType<typeof r>;
      host.handlers.unitShow = (unit: string) => {
        if (!MARIADB_UNIT_NAMES.includes(unit)) return base(unit);
        const text = answers[unit] ?? NOT_FOUND;
        if (text instanceof Error) throw text;
        return r(text);
      };
      if (listed !== '') {
        const list = host.handlers.listCandidateUnits as () => ReturnType<typeof r>;
        host.handlers.listCandidateUnits = () => r(`${list().stdout}${listed}`);
      }
      return host;
    };
    const mariadbOf = (host: ReturnType<typeof debianApacheHost>) => observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(host)).mariadb;
    const NONE = { socket: null, tcp3306: false, admin: { reachable: false, reason: 'no_socket' } } as const;
    const absent = withUnits({});
    expect(mariadbOf(absent)).toEqual({ ...NONE, server: 'absent' });
    // Every name is asked before "not installed" is said: mariadb, mysql, mysqld.
    expect(asked(absent)).toEqual(['mariadb', 'mysql', 'mysqld']);
    expect(mariadbOf(withUnits({ mariadb: STOPPED }))).toEqual({ ...NONE, server: 'stopped', serverUnit: 'mariadb' });
    expect(mariadbOf(withUnits({ mariadb: 'LoadState=masked\nActiveState=failed\n' })).server).toBe('stopped');

    // THE FINDING: a server whose unit is not `mariadb.service` read as "not installed".
    expect(mariadbOf(withUnits({ mysqld: STOPPED }))).toEqual({ ...NONE, server: 'stopped', serverUnit: 'mysqld' });
    expect(mariadbOf(withUnits({ mysql: STOPPED }))).toEqual({ ...NONE, server: 'stopped', serverUnit: 'mysql' });
    // Debian's aliases answer for all three names: the packaged one is the one named.
    expect(mariadbOf(withUnits({ mariadb: STOPPED, mysql: STOPPED, mysqld: STOPPED })).serverUnit).toBe('mariadb');
    // One of them RUNS (on a socket file or a port discovery does not look at): asked where, never stopped.
    for (const name of ['mariadb', 'mysql', 'mysqld']) expect('server' in mariadbOf(withUnits({ [name]: RUNNING }))).toBe(false);
    expect('server' in mariadbOf(withUnits({ mariadb: STOPPED, mysqld: RUNNING }))).toBe(false);
    // A multi-instance server (mariadb@<instance>.service) is only in the unit list.
    expect('server' in mariadbOf(withUnits({}, 'mariadb@museum.service loaded active running MariaDB\n'))).toBe(false);
    expect(mariadbOf(withUnits({}, 'mysqld@a.service loaded inactive dead MySQL\n'))).toEqual({ ...NONE, server: 'stopped', serverUnit: 'mysqld@a' });
    expect(mariadbOf(withUnits({}, 'mariadb@gone.service not-found inactive dead mariadb@gone.service\n')).server).toBe('absent');
    expect(mariadbOf(withUnits({}, 'mariadb-backup.service loaded active running not a server\n')).server).toBe('absent');

    // systemd says nothing of one of them: never guessed.
    for (const text of ['', 'ActiveState=inactive\n', new Error('exec: systemctl')]) {
      expect('server' in mariadbOf(withUnits({ mariadb: text }))).toBe(false);
      expect('server' in mariadbOf(withUnits({ mysqld: text }))).toBe(false);
    }
    // A MariaDB that was found is not asked about: its socket file, or something listening on 3306.
    const found = withUnits({});
    put(found, '/run/mysqld/mysqld.sock', null, SOCKET);
    expect('server' in mariadbOf(found)).toBe(false);
    expect(asked(found)).toEqual([]);
    const listening = withUnits({});
    listening.proc.set('/proc/net/tcp', `${listening.proc.get('/proc/net/tcp') ?? ''}   9: 0100007F:0CEA 00000000:0000 0A 00000000:00000000 00:00000000 00000000   110        0 22222 1 0000000000000000 100 0 0 10 0\n`);
    const facts = mariadbOf(listening);
    expect(facts.tcp3306).toBe(true);
    expect('server' in facts).toBe(false);
    expect(asked(listening)).toEqual([]);
  });

  test('is init its administrator? (owner decision 2026-11-30) — asked through the socket file found, three read-only questions; never asked without one', () => {
    const asked = (host: ReturnType<typeof debianApacheHost>) => host.calls.filter(call => call.name.startsWith('mariadbAdmin')).map(call => [call.name, ...call.args]);
    // No socket file: nothing is asked of MariaDB.
    const none = debianApacheHost();
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(none)).mariadb.admin).toEqual({ reachable: false, reason: 'no_socket' });
    expect(asked(none)).toEqual([]);
    // root through the socket file: the administrator, with what MariaDB holds.
    const admin = debianApacheHost();
    put(admin, '/run/mysqld/mysqld.sock', null, SOCKET);
    Object.assign(admin.handlers, {
      mariadbAdminDatabases: () => r('information_schema\nmysql\nweb_museum\n'),
      mariadbAdminGrants: () => r("GRANT ALL PRIVILEGES ON *.* TO `root`@`localhost` IDENTIFIED VIA mysql_native_password USING 'invalid' OR unix_socket WITH GRANT OPTION\n"),
      mariadbAdminAccounts: () => r('mariadb.sys\tlocalhost\nmuseum_ro\t%\nroot\tlocalhost\n'),
    } satisfies Handlers);
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(admin)).mariadb.admin).toEqual({
      reachable: true,
      // MariaDB's own schemas are never a database the APIs could read (RCY-261): not listed.
      databases: ['web_museum'],
      accounts: [{ user: 'mariadb.sys', host: 'localhost' }, { user: 'museum_ro', host: '%' }, { user: 'root', host: 'localhost' }],
    });
    expect(asked(admin)).toEqual([
      ['mariadbAdminDatabases', '/run/mysqld/mysqld.sock'],
      ['mariadbAdminGrants', '/run/mysqld/mysqld.sock'],
      ['mariadbAdminAccounts', '/run/mysqld/mysqld.sock'],
    ]);
    // root has a password there: said as that, and the two later questions are not asked.
    const refused = debianApacheHost();
    put(refused, '/run/mysqld/mysqld.sock', null, SOCKET);
    refused.handlers.mariadbAdminDatabases = () => r('', 1, "ERROR 1698 (28000): Access denied for user 'root'@'localhost'");
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(refused)).mariadb.admin).toEqual({ reachable: false, reason: 'refused' });
    expect(asked(refused)).toEqual([['mariadbAdminDatabases', '/run/mysqld/mysqld.sock']]);
    // A door that throws is "no answer": the observation of the host does not fail with it.
    const thrown = debianApacheHost();
    put(thrown, '/run/mysqld/mysqld.sock', null, SOCKET);
    thrown.handlers.mariadbAdminDatabases = () => {
      throw new Error('exec: the MariaDB option directory base is not absolute');
    };
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(thrown)).mariadb.admin).toEqual({ reachable: false, reason: 'no_answer' });
  });
});

describe('observeHostWide — Debian 12 nginx, the guide\'s hand map', () => {
  const host = debianNginxHost();
  const facts = observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org', site: { domain: 'museum.org' } }, ports(host));

  test('nginx facts: version, run user, conf.d in http{}, the hand map as foreign, our map include excluded', () => {
    expect(facts.web).toMatchObject({ server: 'nginx', unit: 'nginx', flavor: 'debian', configtestBin: '/usr/sbin/nginx', dumpBin: '/usr/sbin/nginx', version: '1.22.1', runUser: 'nginx', runGroup: 'nginx', confDInHttp: true });
    expect(facts.web.foreignMaps.map(map => map.variable)).toEqual([...OUR_MAP_VARIABLES]);
    expect(facts.web.foreignMaps.every(map => map.file === '/etc/nginx/conf.d/dedalo_hand_map.conf')).toBe(true);
    // The migration facts (compare web.nginx_manual_map): hashed, stand-alone, and — this typed map
    // is not the generated one — a grammar problem named, so the seed is never offered for it.
    const row = facts.web.foreignMaps[0] as { fileSha?: string; standalone?: boolean; parseProblem?: string | null };
    expect(row.fileSha).toMatch(/^[0-9a-f]{64}$/);
    expect(row.standalone).toBe(true);
    expect(row.parseProblem).toMatch(/^line \d+: /);
  });

  test('vhosts: the exact server ONCE for both listens (443 + [::]:443), our reference, guide lines; the .x wildcard (a redirect); the uncompilable regex claims', () => {
    expect(facts.web.vhosts.map(vhost => [vhost.port, vhost.matchedBy, vhost.serverName, vhost.addresses, vhost.redirectOnly])).toEqual([
      [443, 'servername', 'museum.org', ['*', '[::]'], false],
      [80, 'wildcard', '_', ['*'], true],
      [8080, 'regex', '~^www\\d+\\.museum\\.org$', ['127.0.0.1'], false],
    ]);
    expect(facts.web.vhosts[0]).toMatchObject({ ourReference: true, fpmHandler: '/run/php-fpm/www.sock', ssl: true, documentRoot: '/home/museum.org/httpdocs' });
    expect(facts.web.vhosts[0]?.manualLines).toHaveLength(10);
  });

  test('FPM 8.2 + 8.4; polkit inactive; a hand map in our own host dir would not be foreign', () => {
    expect(facts.fpm.map(install => install.version)).toEqual(['8.2', '8.4']);
    expect(facts.fpm[1]?.pools[0]?.listen).toBe('/run/php/php8.4-fpm.sock');
    expect(facts.fpm[1]?.cli).toBeNull();
    // Not listed, and this fake's polkit unit is not D-Bus-activatable: nothing starts it.
    expect(facts.polkit.state).toBe('not_activatable');
    const own = debianNginxHost();
    own.handlers.nginxDump = () =>
      r(fixture('typed/nginx/nginx_T_typed.txt').replace('/etc/nginx/conf.d/dedalo_hand_map.conf', '/var/lib/dedalo_publication_host/_host/nginx_map/dedalo_media_map.nginx.conf'));
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(own)).web.foreignMaps).toEqual([]);
  });

  /* The work system's own map, as Dédalo's Production installer places it (C7 S3 F2): its include
     file (the marker on line 1) names a root-owned copy of the map BY NAME. */
  const INSTALLER_INCLUDE = '/etc/nginx/conf.d/dedalo-00-media-map.conf';
  const INSTALLER_COPY = '/etc/nginx/dedalo/museo/media_protection_map.conf';
  const HOST_LIVE = '/var/lib/dedalo_publication_host/_host/nginx_map/dedalo_media_map.nginx.conf';
  const HASH_A = 'a1'.repeat(32);
  const HASH_B = 'b2'.repeat(32);
  /** The typed dump with the hand map turned into `include` → `copy` (in the hand map's place), then `tail` sections. */
  function mapHost(shape: { firstLine: string; include?: string; includeFile?: string; hash?: string | null; tail?: string }): FakeHost {
    const typed = fixture('typed/nginx/nginx_T_typed.txt');
    const handHeader = '# configuration file /etc/nginx/conf.d/dedalo_hand_map.conf:\n';
    const [before, rest] = typed.split(handHeader) as [string, string];
    const cut = rest.indexOf('# configuration file ');
    const mapText = `${shape.hash === null ? '' : `# config-hash: ${shape.hash ?? HASH_A}\n`}${rest.slice(0, cut)}`;
    const includeFile = shape.includeFile ?? INSTALLER_INCLUDE;
    const dump = [
      before,
      `# configuration file ${includeFile}:\n${shape.firstLine}\ninclude ${shape.include ?? INSTALLER_COPY};\n\n`,
      `# configuration file ${INSTALLER_COPY}:\n${mapText}`,
      rest.slice(cut),
      shape.tail ?? '',
    ].join('');
    const host = debianNginxHost();
    put(host, INSTALLER_COPY, mapText);
    host.handlers.nginxDump = () => r(dump);
    return host;
  }
  const liveMap = (hash: string) => `\n# configuration file ${HOST_LIVE}:\n# config-hash: ${hash}\nmap $uri $dedalo_svg_csp { default ""; }\n`;
  const webOf = (host: FakeHost) => observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(host)).web;
  const MARKED = `${INSTALLER_MAP_MARKER} — WRITTEN BY THE INSTALLER. The media gate's map variables`;

  test("the work system's own map (the installer's marked include) is never a hand map: named, compared with the host map, left alone", () => {
    const none = webOf(mapHost({ firstLine: MARKED }));
    expect(none.foreignMaps).toEqual([]);
    expect(none.installerMaps).toEqual([{ file: INSTALLER_COPY, include: INSTALLER_INCLUDE, hostMap: 'none' }]);
    // The host map loaded too: one hash → the same map; another → they differ, the later one is in effect.
    expect(webOf(mapHost({ firstLine: MARKED, tail: liveMap(HASH_A) })).installerMaps).toEqual([{ file: INSTALLER_COPY, include: INSTALLER_INCLUDE, hostMap: 'same' }]);
    const differs = webOf(mapHost({ firstLine: MARKED, tail: liveMap(HASH_B) }));
    expect(differs.installerMaps).toEqual([{ file: INSTALLER_COPY, include: INSTALLER_INCLUDE, hostMap: 'differs', inEffect: HOST_LIVE }]);
    expect(differs.foreignMaps).toEqual([]);
  });

  test('MUTATION: "in effect" is the file nginx loads LAST, read from the dump\'s order; a map with no hash line never counts as the same', () => {
    // The installer's include loaded AFTER the host map (the dump prints files in first-load order).
    const typed = fixture('typed/nginx/nginx_T_typed.txt').replace(/# configuration file \/etc\/nginx\/conf\.d\/dedalo_hand_map\.conf:\n[\s\S]*?(?=# configuration file )/, '');
    const late = debianNginxHost();
    const copy = `# config-hash: ${HASH_A}\nmap $uri $dedalo_svg_csp { default ""; }\n`;
    put(late, INSTALLER_COPY, copy);
    late.handlers.nginxDump = () => r(`${typed}${liveMap(HASH_B)}\n# configuration file /etc/nginx/conf.d/zz.conf:\n${MARKED}\ninclude ${INSTALLER_COPY};\n# configuration file ${INSTALLER_COPY}:\n${copy}`.replace('include /etc/nginx/conf.d/*.conf;', 'include /etc/nginx/conf.d/*.conf;\n    include /var/lib/dedalo_publication_host/_host/nginx_map/*.conf;'));
    expect(webOf(late).installerMaps).toEqual([{ file: INSTALLER_COPY, include: '/etc/nginx/conf.d/zz.conf', hostMap: 'differs', inEffect: INSTALLER_COPY }]);
    const unhashed = webOf(mapHost({ firstLine: MARKED, tail: liveMap(HASH_A).replace(/# config-hash: .*\n/, '') }));
    expect(unhashed.installerMaps[0]).toMatchObject({ hostMap: 'differs' });
    // …not even when NEITHER carries one: two unknowns are not known to be equal.
    const neither = webOf(mapHost({ firstLine: MARKED, hash: null, tail: liveMap(HASH_A).replace(/# config-hash: .*\n/, '') }));
    expect(neither.installerMaps[0]).toMatchObject({ hostMap: 'differs', inEffect: HOST_LIVE });
  });

  test('MUTATION: without the marker on the include\'s first line the same file is a hand map — and one an include names plainly is never removed whole', () => {
    for (const firstLine of ['# my own include', `# see ${INSTALLER_MAP_MARKER}`, `${INSTALLER_MAP_MARKER.replace('dedalo-install', 'dedalo-installer')} x`]) {
      const web = webOf(mapHost({ firstLine }));
      expect(web.installerMaps).toEqual([]);
      expect(web.foreignMaps.map(map => map.file)).toEqual([INSTALLER_COPY, INSTALLER_COPY, INSTALLER_COPY]);
      // It holds only the maps, yet `include <its name>;` (line 2 of the include file) would fail without it.
      expect(web.foreignMaps[0]).toMatchObject({ standalone: false, namedBy: `${INSTALLER_INCLUDE}:2` });
    }
    // Loaded through a wildcard: nginx accepts the file's absence, so a maps-only file can go.
    const globbed = webOf(mapHost({ firstLine: '# my own include', include: `${INSTALLER_COPY.slice(0, -1)}[f]` })).foreignMaps[0] as unknown as Record<string, unknown>;
    expect(globbed).toMatchObject({ standalone: true });
    expect('namedBy' in globbed).toBe(false);
    // The typed hand map (conf.d/*.conf loads it) stays stand-alone, as before.
    const hand = facts.web.foreignMaps[0] as unknown as Record<string, unknown>;
    expect(hand.standalone).toBe(true);
    expect('namedBy' in hand).toBe(false);
    expect(facts.web.installerMaps).toEqual([]);
  });

  test('both servers installed: the draft picks; without one, no server is chosen', () => {
    const both = debianNginxHost();
    put(both, '/usr/sbin/apache2ctl', null, FILE(0, 0o755));
    both.handlers.listCandidateUnits = () => r(show('list_units_both.txt'));
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org', web: { server: 'nginx' } }, ports(both)).web).toMatchObject({ candidates: ['apache', 'nginx'], server: 'nginx' });
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(both)).web).toMatchObject({ candidates: ['apache', 'nginx'], server: null, unit: null });
  });

  test.each(['ubuntu2404_drill_vm', 'ubuntu2604_drill_vm'])('both installed, only nginx running (%s keeps a stopped, disabled apache2 loaded — measured): nginx is observed', vm => {
    const both = debianNginxHost();
    put(both, '/usr/sbin/apache2ctl', null, FILE(0, 0o755));
    both.handlers.listCandidateUnits = () => r(fixture(`captured/${vm}/list_units_debian.txt`));
    const web = observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(both)).web;
    expect(web).toMatchObject({ candidates: ['apache', 'nginx'], server: 'nginx', unit: 'nginx' });
    expect(web.configtestBin).toBe('/usr/sbin/nginx');
    expect(web.confDInHttp).toBe(true);
    // The draft still wins over the running one.
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org', web: { server: 'apache' } }, ports(both)).web).toMatchObject({ server: 'apache' });
  });

  test('read-only', () => assertReadOnly(host));
});

/* ── pass 2 ──────────────────────────────────────────────────────────────────────── */

const HOME_DECLARATION = {
  instance: 'museum_org',
  listen: { kind: 'unix' },
  agent_user: 'museum_org_agent',
  engine_group: 'dedalo_site',
  agent_dir: '/home/museum.org/host_agent',
  web: { server: 'apache', unit: 'httpd' },
  site: { domain: 'museum.org', fpm: { flavor: 'remi', version: '8.2' } },
  v1: { user: 'museum_org_v1' },
  state_root: '/home/museum.org/dedalo',
  media: { mode: 'none' },
  php_bin: '/usr/bin/php',
  bun_bin: '/home/museum.org/.bun/bin/bun',
  v2: { unit: 'museum_org_v2', user: 'museum_org_v2', group: 'museum_org_v2', health_url: 'http://localhost/health' },
};

const SYSTEM_SIBLING = {
  ...HOME_DECLARATION,
  instance: 'other_org',
  agent_user: 'other_org_agent',
  agent_dir: '/opt/dedalo_publication_host/host_agent',
  site: undefined,
  v1: { user: 'other_org_v1' },
  state_root: '/srv/dedalo_publication_host/other_org',
  bun_bin: '/opt/dedalo_publication_host/bun/bin/bun',
  v2: { unit: 'other_org_v2', user: 'other_org_v2', group: 'other_org_v2', health_url: 'http://localhost/health' },
};

const EMPTY_HOST_STATE: HostState = {
  trustRoot: '/',
  appendOnly: new Set(),
  paths: new Map(),
  contents: new Map(),
  users: new Map(),
  groups: new Map(),
  units: new Map(),
  accountGroups: new Map(),
  agentTree: { paths: [], incomplete: null },
};

function treeReader(files: Record<string, string>): TreeReader {
  const root = '/home/museum.org/host_agent';
  return {
    lstat: path => (path === root || path === `${root}/src` ? DIR() : files[path] !== undefined ? FILE() : null),
    readdir: path => (path === root ? ['package.json', 'src'] : path === `${root}/src` ? ['index.ts'] : []),
    readlink: () => {
      throw new Error('no links');
    },
    realpath: path => path,
    readFile: path => new TextEncoder().encode(files[path] ?? ''),
  };
}

function declaredHost(homeUid = 1002): { host: FakeHost; declared: DeclaredPorts; layout: ReturnType<typeof derive> } {
  const host = elHost();
  const { layout } = parseDeclaration(JSON.parse(JSON.stringify(HOME_DECLARATION)), '/etc/dedalo_publication_host/museum_org.json');
  const H = '/home/museum.org';
  host.entries.set(H, DIR(homeUid, homeUid === 0 ? 0o755 : 0o750));
  host.dirs.set(H, ['.bash_history', 'dedalo', 'host_agent', 'httpdocs', 'logs', '.bun']);
  host.entries.set(`${H}/.bash_history`, FILE(1002, 0o600));
  host.entries.set(`${H}/httpdocs`, DIR(1002));
  host.dirs.set(`${H}/httpdocs`, ['index.html', 'private.php', 'deep']);
  host.entries.set(`${H}/httpdocs/index.html`, FILE(1002, 0o644));
  host.entries.set(`${H}/httpdocs/private.php`, FILE(1002, 0o640));
  host.entries.set(`${H}/httpdocs/deep`, DIR(1002));
  host.dirs.set(`${H}/httpdocs/deep`, ['too_deep.html']);
  host.entries.set(`${H}/httpdocs/deep/too_deep.html`, FILE(1002, 0o644));
  host.entries.set(`${H}/logs`, DIR(1002));
  host.dirs.set(`${H}/logs`, ['access.log']);
  host.entries.set(`${H}/logs/access.log`, FILE(1002, 0o644));
  host.entries.set(`${H}/host_agent`, DIR());
  host.entries.set(`${H}/.bun`, DIR());
  host.entries.set(`${H}/.bun/bin`, DIR());
  host.entries.set(`${H}/.bun/bin/bun`, FILE(0, 0o755));
  host.entries.set(`${H}/dedalo`, DIR());
  host.dirs.set(`${H}/dedalo`, ['.dedalo_host_agent_instance', 'publication_api']);
  put(host, `${H}/dedalo/.dedalo_host_agent_instance`, 'museum_org\n');
  put(host, `${H}/dedalo/publication_api/v2/shared/v2.env`, null, FILE(0, 0o640));
  host.entries.set(layout.host.locksDir, DIR(0, 0o750));
  // The renderer version `current` names (coordinator ruling 2026-12-17): its VERSION is read in the
  // real directory — the root read refuses a link on its path.
  const rendererVersion = `${layout.host.mapRendererRoot}/${'a'.repeat(64)}`;
  put(host, `${rendererVersion}/VERSION`, `${JSON.stringify({ digest: 'a'.repeat(64), from: 'other_org', grammar: 2 })}\n`);
  host.entries.set(layout.host.mapRendererDir, { type: 'symlink', uid: 0, gid: 0, mode: 0o777, target: rendererVersion });
  host.links.set(layout.host.mapRendererDir, rendererVersion);
  // A `_seed.json` an earlier run left (RCY-262: the hand-map seed is offered only onto none).
  host.entries.set(`${layout.host.nginxContribDir}/_seed.json`, FILE(0, 0o644));
  host.files.set('/etc/dedalo_publication_host/other_org.json', JSON.stringify(SYSTEM_SIBLING));
  host.files.set('/etc/dedalo_publication_host/broken.json', '{ not json');
  Object.assign(host.handlers, {
    restorecon: () => r(fixture('typed/selinux/restorecon_n.txt')),
    unitState: () => ({ enabled: false, active: false }),
    bunVersion: () => r('1.4.3\n'),
  } satisfies Handlers);
  const base = ports(host);
  const declared: DeclaredPorts = {
    ...base,
    observeHost: () => EMPTY_HOST_STATE,
    listDeclarations: dir =>
      dir === '/etc/dedalo_publication_host'
        ? ['/etc/dedalo_publication_host/broken.json', '/etc/dedalo_publication_host/museum_org.json', '/etc/dedalo_publication_host/other_org.json']
        : [],
    treeReader: treeReader({ '/home/museum.org/host_agent/package.json': '{}', '/home/museum.org/host_agent/src/index.ts': 'export {};\n' }),
  };
  return { host, declared, layout };
}

/* ── dual stack: one vhost per VHOST, not per listen address ──────────────────────── */

/**
 * The guided install on a site served on IPv4 + IPv6 (the bug: init blocked with a manual-only
 * "crowded" decision). Each world is the Debian 12 host with its vhosts replaced by a typed
 * dual-stack case; the gate runs discovery AND the draft completion: one site, no decision.
 */
describe('observeHostWide → completeDraft — dual-stack sites resolve to ONE vhost, no blocking decision', () => {
  const DRAFT = { apis: 'v1_and_v2', instance: 'museum_org', site: { domain: 'museum.org' }, media: { mode: 'shared', root: '/mnt/dedalo_media' } } as const;
  const dual = (name: string) => fixture(`typed/apache/dualstack/${name}`);
  const nginxDual = (name: string) => fixture(`typed/nginx/dualstack/${name}`);

  /** The Debian Apache world with these `-S` text and vhost files (real files at the -S paths, no links). */
  function apacheWorld(sText: string, files: Readonly<Record<string, string>>): FakeHost {
    const host = debianApacheHost();
    for (const [path, text] of Object.entries(files)) {
      host.links.delete(path);
      put(host, path, text);
    }
    host.handlers.apacheVhosts = () => r('', 0, sText);
    return host;
  }

  /** The Debian nginx world with this `-T` dump; every dumped file also on disk (observe hashes it). */
  function nginxWorld(dump: string): FakeHost {
    const host = debianNginxHost();
    const sections = dump.split(/^# configuration file (\/.+):$/m);
    for (let index = 1; index < sections.length; index += 2) put(host, sections[index] as string, sections[index + 1] ?? '');
    host.handlers.nginxDump = () => r(dump);
    return host;
  }

  const SITES = '/etc/apache2/sites-enabled';
  const resolve = (host: FakeHost) => {
    const facts = observeHostWide(DRAFT, ports(host));
    const completion = completeDraft(DRAFT, facts);
    return { facts, completion, decision: completion.decisions.find(row => row.id === 'declaration.vhost') };
  };

  test('Apache, ONE block on 192.0.2.1:443 + [2001:db8::1]:443 and a dual-stack :80 redirect: one row each, the redirect excluded, no decision', () => {
    const host = apacheWorld(dual('one_block_S.txt'), {
      [`${SITES}/museum.org-le-ssl.conf`]: dual('one_block.conf'),
      [`${SITES}/museum.org.conf`]: dual('redirect.conf'),
    });
    const { facts, completion, decision } = resolve(host);
    expect(facts.web.vhosts.map(row => [row.port, row.addresses, row.redirectOnly])).toEqual([
      [443, ['192.0.2.1', '[2001:db8::1]'], false],
      [80, ['*', '[::]'], true],
    ]);
    expect(decision).toBeUndefined();
    expect(completion.vhost).toMatchObject({ port: 443, line: 2, ssl: true, addresses: ['192.0.2.1', '[2001:db8::1]'] });
    expect(completion.vhostTwins).toEqual([]);
    assertReadOnly(host);
  });

  test('Apache, the :80 certbot redirect + a TLS site that redirects ONLY www → bare: the TLS site still serves, is chosen, no decision (review lane A)', () => {
    // Before: any %{HTTP_HOST} condition counted as "selects the host only", so the TLS site came
    // out redirect-only and init blocked on "the vhost they send to (the TLS one) is missing".
    const site = dual('one_block.conf').replace(
      '    SSLEngine on\n',
      '    RewriteEngine On\n    RewriteCond %{HTTP_HOST} ^www\\.museum\\.org$ [NC]\n    RewriteRule ^(.*)$ https://museum.org$1 [R=301,L]\n    SSLEngine on\n',
    );
    expect(site).toContain('RewriteCond %{HTTP_HOST}');
    const host = apacheWorld(dual('one_block_S.txt'), {
      [`${SITES}/museum.org-le-ssl.conf`]: site,
      [`${SITES}/museum.org.conf`]: dual('redirect.conf'),
    });
    const { facts, completion, decision } = resolve(host);
    expect(facts.web.vhosts.map(row => [row.port, row.redirectOnly])).toEqual([
      [443, false],
      [80, true],
    ]);
    expect(decision).toBeUndefined();
    expect(completion.vhost).toMatchObject({ port: 443, line: 2, ssl: true });
  });

  test('Apache, one block PER FAMILY (0.0.0.0:443 and [::]:443, separate files) + two :80 redirect blocks: one site of two twins, no decision', () => {
    const host = apacheWorld(dual('two_blocks_S.txt'), {
      [`${SITES}/museum.org-v4.conf`]: dual('two_blocks_v4.conf'),
      [`${SITES}/museum.org-v6.conf`]: dual('two_blocks_v6.conf'),
      [`${SITES}/museum.org-redirect.conf`]: dual('two_blocks_redirect.conf'),
    });
    const { facts, completion, decision } = resolve(host);
    expect(facts.web.vhosts.map(row => [row.port, row.addresses, row.redirectOnly])).toEqual([
      [443, ['0.0.0.0'], false],
      [443, ['[::]'], false],
      [80, ['0.0.0.0'], true],
      [80, ['[::]'], true],
    ]);
    expect(decision).toBeUndefined();
    expect(completion.vhost?.realpath).toBe(`${SITES}/museum.org-v4.conf`);
    expect(completion.vhostTwins.map(row => row.realpath)).toEqual([`${SITES}/museum.org-v6.conf`]);
  });

  test('nginx, ONE server with `listen 443 ssl; listen [::]:443 ssl;` and a dual-stack :80 `return 301`: one row each, no decision', () => {
    const { facts, completion, decision } = resolve(nginxWorld(nginxDual('one_block_T.txt')));
    expect(facts.web.vhosts.map(row => [row.port, row.ssl, row.addresses, row.redirectOnly])).toEqual([
      [80, false, ['*', '[::]'], true],
      [443, true, ['*', '[::]'], false],
    ]);
    expect(decision).toBeUndefined();
    expect(completion.vhost).toMatchObject({ port: 443, line: 7 });
    expect(completion.vhostTwins).toEqual([]);
  });

  test('nginx, one server PER FAMILY in one file (+ a :80 redirect per family): one site of two twins in the same file, no decision', () => {
    const { completion, decision } = resolve(nginxWorld(nginxDual('two_blocks_T.txt')));
    expect(decision).toBeUndefined();
    expect([completion.vhost?.line, completion.vhost?.addresses]).toEqual([12, ['*']]);
    expect(completion.vhostTwins.map(row => [row.line, row.addresses])).toEqual([[19, ['[::]']]]);
  });

  test('NEGATIVE: two genuinely different TLS blocks for one name on one family stay crowded — blocking, manual only (Apache and nginx)', () => {
    const apache = resolve(
      apacheWorld(dual('crowded_S.txt'), { [`${SITES}/museum.org.conf`]: dual('crowded_a.conf'), [`${SITES}/museum-old.conf`]: dual('crowded_b.conf') }),
    );
    expect(apache.decision).toMatchObject({ blocking: true, defaultOption: 'manual' });
    expect(apache.decision?.options.map(option => option.id)).toEqual(['manual']);
    expect(apache.decision?.facts[0]).toBe('port 443 has 2 different vhosts claiming ServerName museum.org:');
    expect(apache.decision?.facts[1]).toContain('on *, [::] (TLS)');
    expect(apache.completion.vhost).toBeNull();
    const nginx = resolve(nginxWorld(nginxDual('crowded_T.txt')));
    expect(nginx.decision).toMatchObject({ blocking: true, defaultOption: 'manual' });
    expect(nginx.completion.vhost).toBeNull();
  });
});

describe('observeDeclared — shared media served by a work instance backend (layout.media.backend)', () => {
  test('the media access is judged as the BACKEND account (dw_<i>), never the host web server\'s apache', () => {
    const { host, declared } = declaredHost();
    host.entries.set('/srv/dedalo', DIR());
    host.entries.set('/srv/dedalo/museo', DIR(4800, 0o750));
    host.entries.set('/srv/dedalo/museo/dedalo', DIR(4800, 0o750));
    host.entries.set('/srv/dedalo/museo/dedalo/media', DIR(4800, 0o750));
    const seen = observeHostWide(EL_DRAFT, ports(host));
    const facts = {
      ...seen,
      accounts: {
        users: [...seen.accounts.users, { name: 'dw_museo', uid: 4801, gid: 4800, home: '/nonexistent', shell: '/usr/sbin/nologin' }],
        groups: [...seen.accounts.groups, { name: 'ded_museo', gid: 4800, members: [] }],
      },
    };
    const layout = derive({
      ...JSON.parse(JSON.stringify(HOME_DECLARATION)),
      media: {
        mode: 'shared',
        root: '/srv/dedalo/museo/dedalo/media',
        backend: { unit: 'dedalo-web@museo', user: 'dw_museo', group: 'ded_museo', port: 648, config: '/etc/httpd/dedalo/museo/backend.conf', httpd: '/usr/sbin/httpd', path: '/dedalo/media' },
      },
    });
    expect(facts.web.runUser).toBe('apache');
    const access = observeDeclared(layout, facts, declared).mediaWebAccess;
    expect(access?.user).toBe('dw_museo');
    // the instance group passes every 0750 level: nothing blocked, so no ACL is proposed for anyone
    expect(access?.blocked ?? null).toBeNull();
  });
});

describe('observeDeclared — the home layout on the EL 9 enforcing host', () => {
  const { host, declared, layout } = declaredHost();
  const facts = observeHostWide(EL_DRAFT, ports(host));
  const result = observeDeclared(layout, facts, declared);

  test('paths and ancestry: the user-owned home is named above every path under it', () => {
    expect(result.paths.get(layout.state.root)?.type).toBe('dir');
    expect(result.ancestorProblems.get(layout.bunBin)).toEqual([{ dir: '/home/museum.org', text: "'/home/museum.org' (above '/home/museum.org/.bun/bin/bun') is owned by uid 1002, not root" }]);
    expect(result.ancestorProblems.get(layout.state.root)).toEqual([{ dir: '/home/museum.org', text: "'/home/museum.org' (above '/home/museum.org/dedalo') is owned by uid 1002, not root" }]);
    // The home itself is judged as a path, not as its own ancestor; /etc paths are clean.
    expect(result.ancestorProblems.has('/home/museum.org')).toBe(false);
    expect(result.ancestorProblems.has(layout.configBase)).toBe(false);
    expect(declaredWritePaths(layout)).toContain('/etc/opt/remi/php82/php-fpm.d');
    expect(declaredWritePaths(layout)).toContain('/var/lib/dedalo_publication_host/museum_org');
  });

  // SEC7-174, COMPOSED (observe → homeCannotBeRoot): whoever writes the directory ABOVE the home can put
  // another in its place after home.root. `declared.paths` never holds a parent, so rows forged there prove nothing.
  test('observe → homeCannotBeRoot: a parent of the home others can write, or not root’s, is a reason — the home there or not yet', () => {
    const reasonsWith = (parent: ReturnType<typeof DIR> | null, homeThere: boolean) => {
      const other = declaredHost();
      if (parent !== null) other.host.entries.set('/home', parent);
      if (!homeThere) {
        for (const path of [...other.host.entries.keys()]) if (path === '/home/museum.org' || path.startsWith('/home/museum.org/')) other.host.entries.delete(path);
      }
      const seenFacts = observeHostWide(EL_DRAFT, ports(other.host));
      return homeCannotBeRoot('/home/museum.org', seenFacts, null, observeDeclared(other.layout, seenFacts, other.declared)).filter(reason => reason.startsWith('/home (an ancestor'));
    };
    for (const homeThere of [true, false]) {
      expect(reasonsWith(null, homeThere)).toEqual([]);
      expect(reasonsWith(DIR(0, 0o775), homeThere)[0]).toMatch(/group- or world-writable/);
      expect(reasonsWith(DIR(1000), homeThere)[0]).toMatch(/uid 1000, not root/);
    }
  });

  test('the pinned Bun does not run while its ancestry is untrusted', () => {
    expect(result.bunVersion).toBeNull();
    expect(host.calls.some(call => call.name === 'bunVersion')).toBe(false);
  });

  // COMPOSED (observe → compare), the producer's own output: a home the site account still owns is
  // home.root's to fix, so bun.install is PLANNED. compare once keyed on this module's sentence
  // (`'<dir>' (above `) while its rows forged that sentence by hand — a rewording here would have
  // blocked every home-layout install with every row green. No string of this judge is restated below.
  test('observe → compare: the user-owned home does not block bun.install; an account-owned level below it does', () => {
    // This fixture's /home is mounted noexec, which makes the home one root cannot take at all
    // (a different refusal, its own gate): compare is asked about the same host with exec allowed.
    const bunOf = (seen: typeof result, observed: typeof facts) => {
      const seenFacts = { ...observed, mounts: observed.mounts.map(mount => ({ ...mount, noexec: false })) };
      const completion = completeDraft({ ...EL_DRAFT, layout: 'home', media: { mode: 'shared', root: '/mnt/dedalo_media' } }, seenFacts, { existing: null, answers: new Map(), declared: seen });
      // Anti-vacuity: compare reads the problems of ITS layout's bun_bin — the one observed here.
      expect(completion.layout?.bunBin).toBe(layout.bunBin);
      return compare(seenFacts, completion, seen, compareCtx()).find(row => row.id === 'bun.install');
    };
    expect(result.ancestorProblems.get(layout.bunBin)?.map(problem => problem.dir)).toEqual(['/home/museum.org']);
    const planned = bunOf(result, facts);
    expect(planned?.list).toBe('change');
    expect(planned?.action?.kind).toBe('bun_install');
    // Control: the same host with `.bun/bin` the account's — that level is nobody else's to fix.
    const other = declaredHost();
    other.host.entries.set('/home/museum.org/.bun/bin', DIR(1002));
    const otherFacts = observeHostWide(EL_DRAFT, ports(other.host));
    const blocked = bunOf(observeDeclared(other.layout, otherFacts, other.declared), otherFacts);
    expect(blocked?.blocking).toBe(true);
    expect(blocked?.facts.some(fact => fact.includes('/home/museum.org/.bun/bin'))).toBe(true);
    expect(blocked?.facts.some(fact => fact.startsWith("'/home/museum.org' "))).toBe(false);
  });

  test('the agent tree digest is treeDigest over the same reader', () => {
    expect(result.agentTreeDigest).toBe(treeDigest(layout.agentDir, declared.treeReader));
    expect(result.agentTreeDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  test('siblings: the parseable one only (refusals are siblingProblems\'); anyHomeBound', () => {
    expect(result.siblings.map(sibling => sibling.layout.instance)).toEqual(['other_org']);
    expect(result.hostShared.anyHomeBound).toBe(true);
  });

  test('state root ours; home facts: entries, the home of museum, pool refs, layout dirs, traversable=false, the world-readable files ≤ depth 2', () => {
    expect(result.stateRoot).toBe('ours');
    expect(result.home.facts?.uid).toBe(1002);
    expect(result.home.fsType).toBe('xfs');
    expect(result.home.topEntries.map(entry => entry.name)).toContain('.bash_history');
    expect(result.home.homeOf).toEqual(['museum']);
    expect(result.home.poolRefs).toEqual([
      '/etc/php-fpm.d/museum.conf: [museum_org] chdir = /home/museum.org/httpdocs',
      '/etc/php-fpm.d/museum.conf: [museum_org] php_admin_value[error_log] = /home/museum.org/logs/php_error.log',
    ]);
    expect(result.home.layoutDirs['.bun']?.type).toBe('dir');
    expect(result.home.traversable).toBe(false);
    expect(result.home.worldReadable).toEqual(['dedalo/.dedalo_host_agent_instance', 'httpdocs/index.html', 'logs/access.log']);
    expect(result.home.worldReadableCount).toBe(3);
  });

  test('pending relabels from a dry run of existing targets only', () => {
    expect(result.selinuxPending).toEqual([
      { path: '/home/museum.org', from: 'user_home_dir_t', to: 'home_root_t' },
      { path: '/home/museum.org/dedalo/publication_api/v1', from: 'user_home_t', to: 'httpd_sys_content_t' },
    ]);
    const call = host.calls.find(entry => entry.name === 'restorecon');
    const targets = call?.args[0] as { path: string }[];
    expect(call?.args[1]).toBe(true);
    for (const target of targets) expect(host.entries.has(target.path)).toBe(true);
    expect(targets.map(target => target.path)).toContain('/home/museum.org');
  });

  test('host-wide state, API config metadata, the plan refused (accounts missing), the units', () => {
    expect(result.hostShared).toMatchObject({ group: true, nginxMap: null, mapInclude: null, renderer: { grammar: 2, digest: 'a'.repeat(64) } });
    // the host map's files that are there: the seed, not the live map
    expect(result.hostShared.hostMap).toEqual([`${layout.host.nginxContribDir}/_seed.json`]);
    expect(result.hostShared.locks?.mode).toBe(0o750);
    // v2.env is still in the state tree (a beta.10 host, 0640): answered as what provision.apply makes of it, so
    // init neither asks for a database account again nor writes a second file over the one in use.
    expect(result.apiConfig.v2).toEqual({ exists: true, uid: 0, gid: 0, mode: 0o600 });
    expect(result.apiConfig.v1).toBeNull();
    expect(result.plan).toBeInstanceOf(PlanRefused);
    expect(result.hostState).toBe(EMPTY_HOST_STATE);
    expect(result.agentUnit).toEqual({ enabled: false, active: false });
  });

  test('read-only', () => assertReadOnly(host));
});

describe('observeDeclared — branches', () => {
  test('a root-owned home: the pinned Bun runs and answers', () => {
    const { host, declared, layout } = declaredHost(0);
    const result = observeDeclared(layout, observeHostWide(EL_DRAFT, ports(host)), declared);
    expect(result.ancestorProblems.size).toBe(0);
    expect(result.bunVersion).toBe('1.4.3');
  });

  test('traversable: home_root_t, or httpd_enable_homedirs; null without SELinux; the home probed when pass 1 did not', () => {
    const labelled = declaredHost();
    const facts = observeHostWide(EL_DRAFT, ports(labelled.host));
    const relabelled = { ...facts, selinux: { ...facts.selinux, labels: new Map([['/home/museum.org', HOME_TRAVERSE_TYPE]]) } } as HostFacts;
    expect(observeDeclared(labelled.layout, relabelled, labelled.declared).home.traversable).toBe(true);
    const boolean = { ...facts, selinux: { ...facts.selinux, booleans: { ...facts.selinux.booleans, httpd_enable_homedirs: true } } } as HostFacts;
    expect(observeDeclared(labelled.layout, boolean, labelled.declared).home.traversable).toBe(true);
    const unprobed = { ...facts, selinux: { ...facts.selinux, labels: new Map() } } as HostFacts;
    expect(observeDeclared(labelled.layout, unprobed, labelled.declared).home.traversable).toBe(false);
    expect(labelled.host.calls.filter(call => call.name === 'selinuxLabel').at(-1)?.args[0]).toEqual(['/home/museum.org']);
    const off = { ...facts, selinux: { ...facts.selinux, mode: 'disabled' } } as HostFacts;
    const result = observeDeclared(labelled.layout, off, labelled.declared);
    expect(result.home.traversable).toBeNull();
    expect(result.selinuxPending).toEqual([]);
  });

  test('state root: absent, empty (ours), another instance\'s marker (foreign), a file (foreign)', () => {
    const { host, declared, layout } = declaredHost();
    const facts = observeHostWide(EL_DRAFT, ports(host));
    host.files.set(layout.state.marker, 'other_org\n');
    expect(observeDeclared(layout, facts, declared).stateRoot).toBe('foreign');
    host.dirs.set(layout.state.root, []);
    expect(observeDeclared(layout, facts, declared).stateRoot).toBe('ours');
    host.entries.set(layout.state.root, FILE());
    expect(observeDeclared(layout, facts, declared).stateRoot).toBe('foreign');
    host.entries.delete(layout.state.root);
    expect(observeDeclared(layout, facts, declared).stateRoot).toBe('absent');
  });

  // RCY-102: the account that held the home before init can plant the names root removes, renames or
  // takes over: the code tree's working names, a relocated agent_dir, the state root. Each is OBSERVED as
  // not root's (compare blocks code.install / declaration.state_root on it); root's own are not.
  test('RCY-102: account-owned code-tree names and an account-owned (even empty) state root are observed as such', () => {
    const { host, declared, layout } = declaredHost();
    const facts = observeHostWide(EL_DRAFT, ports(host));
    expect(observeDeclared(layout, facts, declared).agentTreeStrangers).toEqual([]);
    host.entries.set(`${layout.agentDir}.dedalo-init.new`, DIR(1002));
    host.entries.set(`${layout.agentDir}.dedalo-init.prev`, DIR(0));
    expect(observeDeclared(layout, facts, declared).agentTreeStrangers).toEqual([{ path: `${layout.agentDir}.dedalo-init.new`, uid: 1002 }]);
    host.entries.set(`${layout.agentDir}.dedalo-init.prev`, DIR(1002));
    host.entries.set(layout.agentDir, DIR(1002));
    expect(observeDeclared(layout, facts, declared).agentTreeStrangers.map(stranger => stranger.path)).toEqual([layout.agentDir, `${layout.agentDir}.dedalo-init.new`, `${layout.agentDir}.dedalo-init.prev`]);
    host.dirs.set(layout.state.root, []);
    host.entries.set(layout.state.root, DIR(1002));
    expect(observeDeclared(layout, facts, declared).stateRoot).toBe('foreign');
    host.entries.set(layout.state.root, DIR(0));
    expect(observeDeclared(layout, facts, declared).stateRoot).toBe('ours');
  });

  test('a system layout: no home facts; no agent dir → no digest; a secret path that is a symlink is not a file', () => {
    const { host, declared } = declaredHost();
    const { layout } = parseDeclaration(JSON.parse(JSON.stringify(SYSTEM_SIBLING)), '/etc/dedalo_publication_host/other_org.json');
    host.entries.set(`${layout.v1!.dirs.shared}/server_config_api.php`, { type: 'symlink', uid: 1000, gid: 1000, mode: 0o777 });
    const result = observeDeclared(layout, observeHostWide(EL_DRAFT, ports(host)), declared);
    expect(result.home).toMatchObject({ facts: null, traversable: null, topEntries: [], worldReadableCount: 0 });
    expect(result.agentTreeDigest).toBeNull();
    expect(result.apiConfig.v1).toEqual({ exists: false, uid: 1000, gid: 1000, mode: 0o777 });
    // museum_org.json is not readable here: no sibling, and a system layout alone is not home-bound.
    expect(result.siblings).toEqual([]);
    expect(result.hostShared.anyHomeBound).toBe(false);
    // S10: once the home-bound sibling is read, ProtectHome=read-only is host-wide.
    host.files.set('/etc/dedalo_publication_host/museum_org.json', JSON.stringify(HOME_DECLARATION));
    const withSibling = observeDeclared(layout, observeHostWide(EL_DRAFT, ports(host)), declared);
    expect(withSibling.siblings.map(sibling => sibling.layout.instance)).toEqual(['museum_org']);
    expect(withSibling.hostShared.anyHomeBound).toBe(true);
  });

  test('RCZ-197: init plans on a host state observed WITH the sibling declarations, as cli.ts does', () => {
    const { host, declared, layout } = declaredHost();
    const seen: (readonly string[] | undefined)[] = [];
    const recording: DeclaredPorts = {
      ...declared,
      observeHost: (_layout, siblings) => (seen.push(siblings?.map(sibling => sibling.layout.instance)), EMPTY_HOST_STATE),
    };
    const result = observeDeclared(layout, observeHostWide(EL_DRAFT, ports(host)), recording);
    expect(seen).toEqual([result.siblings.map(sibling => sibling.layout.instance)]);
    expect(seen[0]).toEqual(['other_org']); // the sibling declaration declaredHost plants
  });

  test('an error from the host reader propagates (only PlanRefused becomes a fact)', () => {
    const { host, declared, layout } = declaredHost();
    const facts = observeHostWide(EL_DRAFT, ports(host));
    const broken: DeclaredPorts = {
      ...declared,
      observeHost: () => {
        throw new TypeError('host reader broke');
      },
    };
    expect(() => observeDeclared(layout, facts, broken)).toThrow('host reader broke');
  });
});

describe('contracts held equal', () => {
  test("ENGINE_FRAGMENT_NAME is derive()'s engineFragmentPath basename", () => {
    const { layout } = parseDeclaration(JSON.parse(JSON.stringify(HOME_DECLARATION)), 'x.json');
    expect(layout.engineFragmentPath).toBe(`${layout.instanceDir}/${ENGINE_FRAGMENT_NAME}`);
    expect(layout.configBase).toBe(DEFAULT_PATHS.configBase);
  });

  test('hostObserveFs reads the real filesystem without following links', () => {
    const fs = hostObserveFs();
    expect(fs.lstat(import.meta.dir)?.type).toBe('dir');
    expect(fs.readDir(import.meta.dir)).toContain('init_observe.test.ts');
    expect(fs.readDir('/nonexistent/dedalo')).toBeNull();
    expect(fs.realpath('/nonexistent/dedalo')).toBeNull();
    expect(fs.realpath(import.meta.dir)).not.toBeNull();
  });
});

/* ── polkit on demand, and sudo-rs's own policy file ─────────────────────────────── */

describe('observeHostWide — D-Bus-activated polkit (captured, systemd PID 1) and sudo-rs', () => {
  for (const release of ['debian13', 'ubuntu2604']) {
    test(`${release}: polkit not listed, static, inactive, activation file naming polkit.service → activatable (the drill's idle host)`, () => {
      const host = debianApacheHost();
      const shown = host.handlers.unitShow as (unit: string) => ExecResult;
      const listed = host.handlers.listCandidateUnits as () => ExecResult;
      // Captured: list-units prints nothing for polkit.service before the first request.
      host.handlers.listCandidateUnits = () => r(listed().stdout.split('\n').filter(line => !line.startsWith('polkit.service')).join('\n'));
      host.handlers.unitShow = (unit: string) => (unit === 'polkit' ? r(fixture(`captured/${release}/systemctl_show_polkit.txt`)) : shown(unit));
      put(host, '/usr/share/dbus-1/system-services/org.freedesktop.PolicyKit1.service', fixture(`captured/${release}/dbus_polkit.service`));
      const facts = observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(host));
      expect(facts.polkit).toEqual({ version: 122, state: 'activatable' });
      expect(host.calls.filter(call => call.name === 'unitShow').map(call => call.args[0])).toContain('polkit');
    });
  }

  test('listed active: running, and systemctl show is not asked', () => {
    const host = debianApacheHost(); // list_units_debian_apache lists polkit.service active
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(host)).polkit.state).toBe('running');
    expect(host.calls.some(call => call.name === 'unitShow' && call.args[0] === 'polkit')).toBe(false);
  });

  const sudoRs = (withOwnPolicy: string | null): FakeHost => {
    const host = debianApacheHost();
    host.files.set('/etc/sudoers', fixture('captured/ubuntu2604_sudo_rs/sudoers'));
    put(host, '/usr/lib/cargo/bin/sudo', null, FILE(0, 0o4755));
    host.entries.set('/usr/bin/sudo', { type: 'symlink', uid: 0, gid: 0, mode: 0o777 });
    host.links.set('/usr/bin/sudo', fixture('captured/ubuntu2604_sudo_rs/realpath.txt').trim());
    if (withOwnPolicy !== null) put(host, '/etc/sudoers-rs', fixture(`typed/sudo/${withOwnPolicy}`), FILE(0, 0o440));
    put(host, '/etc/sudoers-rs.local', fixture('typed/sudo/sudoers-rs.local'), FILE(0, 0o440));
    return host;
  };

  test('sudo-rs without /etc/sudoers-rs reads /etc/sudoers (the stock Ubuntu 26.04 server)', () => {
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(sudoRs(null))).sudo).toEqual({ present: true, includedir: true, flavor: 'sudo-rs', policyFile: '/etc/sudoers', skipped: [] });
  });

  test('sudo-rs with /etc/sudoers-rs reads THAT file: no include there → not policy, although /etc/sudoers includes sudoers.d', () => {
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(sudoRs('sudoers-rs'))).sudo).toEqual({ present: true, includedir: false, flavor: 'sudo-rs', policyFile: '/etc/sudoers-rs', skipped: [] });
  });

  test('sudo-rs with /etc/sudoers-rs reaching sudoers.d through a relative @include: policy', () => {
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(sudoRs('sudoers-rs_include'))).sudo).toEqual({ present: true, includedir: true, flavor: 'sudo-rs', policyFile: '/etc/sudoers-rs', skipped: [] });
  });

  test("S3-3: an included file sudo would not read (writable by others) is not followed, and host.sudo names it", () => {
    const host = sudoRs('sudoers-rs_include');
    put(host, '/etc/sudoers-rs.local', fixture('typed/sudo/sudoers-rs.local'), FILE(0, 0o666));
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(host)).sudo).toEqual({
      present: true,
      includedir: false,
      flavor: 'sudo-rs',
      policyFile: '/etc/sudoers-rs',
      skipped: ['/etc/sudoers-rs.local: mode 0666 is group- or world-writable — sudo does not read it'],
    });
  });

  test('classic sudo ignores an /etc/sudoers-rs', () => {
    const host = debianApacheHost();
    put(host, '/etc/sudoers-rs', fixture('typed/sudo/sudoers-rs'), FILE(0, 0o440));
    expect(observeHostWide({ apis: 'v1_and_v2', instance: 'museum_org' }, ports(host)).sudo).toEqual({ present: true, includedir: true, flavor: 'sudo', policyFile: '/etc/sudoers', skipped: [] });
  });
});

describe('observeHostWide — a v2-only draft runs no PHP discovery', () => {
  test('no FPM install, no PHP binary run (php -v, php-fpm -tt), no php.conf read; the rest observed as before', () => {
    const host = elHost('rocky9');
    const base = ports(host);
    const operatorReads: string[] = [];
    const recording: ObservePorts = {
      ...base,
      io: { ...base.io, readOperatorFile: path => (operatorReads.push(path), base.io.readOperatorFile(path)) },
    };
    const { apis: _apis, ...v2Only } = EL_DRAFT;
    const facts = observeHostWide(v2Only, recording);
    expect(facts.fpm).toEqual([]);
    expect(host.calls.some(call => call.name === 'fpmDump' || call.name === 'phpVersion')).toBe(false);
    expect(operatorReads).not.toContain('/etc/httpd/conf.d/php.conf');
    expect(facts.web.globalPhpHandler).toBeNull();
    expect(facts.web.phpModuleOnly).toBe(false);
    expect(facts.web).toMatchObject({ server: 'apache', unit: 'httpd', runUser: 'apache' });
    // The contrast: the same host with v1 discovers the installs.
    const withV1 = elHost('rocky9');
    expect(observeHostWide(EL_DRAFT, ports(withV1)).fpm.length).toBeGreaterThan(0);
    expect(withV1.calls.some(call => call.name === 'fpmDump')).toBe(true);
  });
});

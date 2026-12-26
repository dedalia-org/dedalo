/**
 * init/run.ts — THE INTEGRATION (spec §9 init_run cases 1-21): runInit end to end on a FakeInitHost
 * (tests/support/provision_fake_host.ts) dressed as a whole host — os-release, the unit list, the
 * Apache `-S` / `-M` / DUMP_INCLUDES answers (computed from the vhost file the run edits), the FPM
 * install, /proc, the mount table, SELinux (EL) — so the REAL observe passes, draft, compare, act,
 * plan/apply (in-process, through cli.ts run), web_txn, bun_install, verify and pair all run on it.
 * Nothing touches the machine: every door is the fake's. Seams: InitWorld (run.ts), the fake
 * LockIo's clock, a scripted prompter (tty.ts scriptedPrompter), a fake health fetch, and two
 * hooks on the fake exec (a configtest that fails, a master that dies on reload).
 */

import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ProvisionDeps } from '../src/provision/cli';
import { EXIT, run } from '../src/provision/cli';
import type { ExecResult } from '../src/provision/exec_contract';
import { generatedPassword } from '../src/provision/init/api_config';
import { allApiQuestions, createdAccountFact, foundSocketFact, keptAccountFact, reusedAccountFact, sameAccountFact } from '../src/provision/init/api_questions';
import { MARIADB_CONFIGURED_FACT } from '../src/provision/init/compare';
import { INSTALL_SH_TRAILER, QUESTIONS_STAGE_PREFIX, RERUN_ARGS_NAME } from '../src/provision/init/constants';
import { classifyDecision } from '../src/provision/init/decision_class';
import type { DraftDeclaration } from '../src/provision/init/draft';
import { vhostSha8 } from '../src/provision/init/draft';
import { lastKept } from '../src/provision/init/draft_kept';
import { INIT_HANDOVER_NAME, INIT_RULE_KEPT_NAME } from '../src/provision/init/handover';
import { READ_CAP_BYTES } from '../src/provision/init/host_io';
import { restartByHandLine } from '../src/provision/init/item_text';
import { decodeJournal, encodeRecord } from '../src/provision/init/journal_format';
import { registeredDecisionItem } from '../src/provision/init/pair';
import { parseRestoreconDryRun } from '../src/provision/init/parse/selinux';
import { questionLines } from '../src/provision/init/questions';
import type { InitWorld, Unasked } from '../src/provision/init/run';
import { STOP_SIGNALS } from '../src/provision/init/stop_signals';
import { FakeStopSignals } from './support/fake_stop_signals';

/** A whole install.sh as the fake source and kept copy hold it: its last line the trailer (finding 6). */
const WHOLE_INSTALL_SH = `#!/bin/sh\n${INSTALL_SH_TRAILER}\n`;

import { segmentName, startLine } from '../src/audit_chain';
import { digestOfFileHashes, renderAgentRuntimeVersion, runtimeFileSet } from '../src/provision/agent_runtime';
import { observedContentPaths } from '../src/provision/apply';
import { AUDIT_ROTATOR_FILES } from '../src/provision/audit_rotator';
import type { RuntimeOpenClass } from '../src/provision/fapolicyd_instance';
import { instanceFapolicydRules, runtimeOpenClass } from '../src/provision/fapolicyd_instance';
import { renderFapolicydRules } from '../src/provision/fapolicyd_rules';
import { pendingIdentity, pendingRunTimes } from '../src/provision/init/answers_pending';
import { APACHE_ENVVARS } from '../src/provision/init/observe';
import { RERUN_ARGS_MAX } from '../src/provision/init/rerun_args';
import {
  footgunProblems,
  INTERRUPTED_ITEM,
  initHostDeps,
  invocationLine,
  keptConfirmation,
  keptInstallOf,
  PREREQUISITE_STOP_TAIL,
  productionWorld,
  rerunCommand,
  runInit,
  SECRET_PROMPTS,
  settleDecisions,
  stopsBeforeQuestions,
} from '../src/provision/init/run';
import { sourceDigest } from '../src/provision/init/source';
import type { ScriptedAnswers } from '../src/provision/init/tty';
import { Interrupted, SCRIPTED_ENTER, scriptedPrompter } from '../src/provision/init/tty';
import type { Item, ItemOption, MountRow, Prompter } from '../src/provision/init/types';
import { AUDIT_SCAN_BUDGET_BYTES } from '../src/provision/init/types';
import type { AgentLayout, HostDeclaration } from '../src/provision/layout';
import { canonicalDeclaration, derive, HOME_TREES } from '../src/provision/layout';
import { acquireInstanceLockSync, INIT_BASE, instanceLockPath } from '../src/provision/lock';
import { openPairingPackage } from '../src/provision/pairing_package';
import type { HostState, SelinuxObserved } from '../src/provision/plan';
import { RENDERERS, renderAll, ruleFacts } from '../src/provision/plan';
import type { PublicUrl } from '../src/provision/public_urls';
import { publicApiUrls } from '../src/provision/public_urls';
import { PENDING_FACTS } from '../src/provision/render/types';
import { parseRecord, recordPath, recordWatch } from '../src/provision/retire';
import { RULES_APPLIER_FILES } from '../src/provision/rules_applier';
import { DEFAULT_RULE_FACTS, restoreconTargets, selinuxRules } from '../src/provision/selinux';
import { v2MovePaths } from '../src/provision/v2_move';
import { envelopePcre, NGINX_MAP_PINS } from '../src/rules/directives';
import { renderHostMap } from '../src/rules/host_map';
import { instanceFingerprint } from '../src/security/pairing';
import { fixture } from './fixtures/init/load';
import { PANEL_ONE_MACHINE_DRAFT, PANEL_ONE_MACHINE_DRAFT_V1_V2 } from './fixtures/init_drafts';
import { jargonIn } from './fixtures/init_jargon';
import { abortForgotLine, abortNothingLine, INIT_SPEAKER } from './support/kept_answers_words';
import type { FakeOs } from './support/provision_fake_host';
import { FAKE_TOKEN, FakeInitHost } from './support/provision_fake_host';

const REPO = join(import.meta.dir, '..', '..', '..');
const INIT = '/var/lib/dedalo_publication_host_init';
const STAGE = `${INIT}/test/stage`;
const SOURCE = `${STAGE}/source`;
const ARCHIVE = `${STAGE}/bun/bun-linux-x64.zip`;
const JOURNAL = `${INIT}/test/journal.jsonl`;
const PIN = '1.4.3';
const HOME = '/home/example.org';
const SITE_UID = 1001;
const ZIP = 'a fake bun zip';
const PASSWORD = 'correct-horse-battery';
const WEB_CODE = 'web-user-code-123';
const MARKER = 'vhost_reference';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const OK: ExecResult = { code: 0, stdout: '', stderr: '' };

/* ── the two host profiles ───────────────────────────────────────────────────────── */

interface Profile {
  readonly os: FakeOs;
  readonly server: 'apache' | 'nginx';
  readonly osRelease: string;
  readonly vhost: string;
  readonly webUnit: string;
  readonly configtestBin: string;
  readonly dumpBin: string;
  readonly fpm: { readonly flavor: 'debian' | 'el'; readonly version: string; readonly unit: string; readonly bin: string; readonly cli: string; readonly poolDir: string };
  readonly runUser: string;
}

const PROFILES: Readonly<Record<FakeOs, Profile>> = {
  debian: {
    os: 'debian',
    server: 'apache',
    osRelease: 'captured/debian12/os-release',
    vhost: '/etc/apache2/sites-enabled/example.org.conf',
    webUnit: 'apache2',
    configtestBin: '/usr/sbin/apache2ctl',
    dumpBin: '/usr/sbin/apache2ctl',
    fpm: { flavor: 'debian', version: '8.4', unit: 'php8.4-fpm', bin: '/usr/sbin/php-fpm8.4', cli: '/usr/bin/php8.4', poolDir: '/etc/php/8.4/fpm/pool.d' },
    runUser: 'www-data',
  },
  el: {
    os: 'el',
    server: 'apache',
    osRelease: 'captured/rocky9/os-release',
    vhost: '/etc/httpd/conf.d/example.org.conf',
    webUnit: 'httpd',
    configtestBin: '/usr/sbin/apachectl',
    dumpBin: '/usr/sbin/httpd',
    fpm: { flavor: 'el', version: '8.2', unit: 'php-fpm', bin: '/usr/sbin/php-fpm', cli: '/usr/bin/php', poolDir: '/etc/php-fpm.d' },
    runUser: 'apache',
  },
};

/** EL 10 (Rocky 10, captured os-release): AppStream PHP 8.3, no dnf modules, kernel 6.12. */
const EL10_PROFILE: Profile = {
  ...PROFILES.el,
  osRelease: 'captured/rocky10/os-release',
  fpm: { ...PROFILES.el.fpm, version: '8.3' },
};

/** Debian with nginx: conf.d is included inside http{}, so the host map is provisioned (Q1). */
const NGINX_PROFILE: Profile = {
  ...PROFILES.debian,
  server: 'nginx',
  vhost: '/etc/nginx/sites-enabled/example.org',
  webUnit: 'nginx',
  configtestBin: '/usr/sbin/nginx',
  dumpBin: '/usr/sbin/nginx',
};
const HAND_MAP = '/etc/nginx/conf.d/dedalo_hand_map.conf';

/** The .bun-sha256 table for the fake archive (the other two assets' lines are placeholders). */
function shaTable(): string {
  return [`# bun-v${PIN}`, `# signed-by: ${'A'.repeat(40)}`, `${'1'.repeat(64)}  bun-linux-aarch64.zip`, `${'2'.repeat(64)}  bun-linux-x64-baseline.zip`, `${sha(ZIP)}  bun-linux-x64.zip`, ''].join('\n');
}

function mountinfo(rows: readonly MountRow[]): string {
  return rows
    .map((row, index) => {
      const options = [row.readOnly ? 'ro' : 'rw', ...(row.noexec ? ['noexec'] : []), ...(row.context ? [`context="${row.context}"`] : [])].join(',');
      return `${20 + index} 1 8:${index} / ${row.mountPoint} ${options} shared:1 - ${row.fsType} /dev/x${index} rw${row.seclabel ? ',seclabel' : ''}`;
    })
    .join('\n');
}

/** The final declaration the default draft completes to. */
function expectedDeclaration(profile: Profile, overrides: Partial<HostDeclaration> = {}): HostDeclaration {
  return {
    instance: 'test',
    listen: { kind: 'unix' },
    agent_user: 'test_agent',
    engine_group: 'dedalo',
    agent_dir: `${HOME}/host_agent`,
    web: profile.server === 'nginx' ? { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } : { server: 'apache', unit: profile.webUnit },
    // The fake vhost names no log file of its own: nothing of the site needs a log directory (site.web_logs, read by init).
    site: { domain: 'example.org', web_logs: 'elsewhere', fpm: { flavor: profile.fpm.flavor, version: profile.fpm.version } },
    v1: { user: 'test_v1' },
    state_root: `${HOME}/dedalo`,
    media: { mode: 'copy', root: '/srv/dedalo_media' },
    php_bin: profile.fpm.cli,
    bun_bin: `${HOME}/.bun/bin/bun`,
    v2: { unit: 'dedalo-publication-api-v2-test', user: 'test_v2', group: 'test_v2', health_url: 'http://localhost/health' },
    ...overrides,
  };
}

/* ── the world ───────────────────────────────────────────────────────────────────── */

interface World {
  readonly host: FakeInitHost;
  readonly world: InitWorld;
  readonly profile: Profile;
  readonly layout: AgentLayout;
  readonly out: string[];
  readonly err: string[];
  readonly proc: Map<string, string>;
  /** The vhost text -S reports (null: the vhost is not configured). */
  vhostText: string | null;
  /** -S's view of the vhost (its server names). */
  serverLine: string;
  health: { status: number; body: string } | 'down';
  /** A configtest fails while this answers true. */
  configtestFails: (host: FakeInitHost) => boolean;
  /** The unit's master dies at this reload. */
  reloadKills: (unit: string, host: FakeInitHost) => boolean;
  prompter: Prompter & { readonly asked?: string[] };
}

interface WorldOptions {
  readonly os?: FakeOs;
  /** Debian with nginx instead of Apache. */
  readonly nginx?: boolean;
  readonly answers?: ScriptedAnswers;
  readonly declaration?: HostDeclaration;
  /** EL 10 instead of EL 9 (with `os: 'el'`). */
  readonly el10?: boolean;
}

function seedSource(host: FakeInitHost): void {
  host.seedFile(`${SOURCE}/.bun-version`, `${PIN}\n`, 0o644);
  host.seedFile(`${SOURCE}/.bun-sha256`, shaTable(), 0o644);
  const agent = `${SOURCE}/publication/host_agent`;
  host.seedFile(`${agent}/package.json`, JSON.stringify({ dependencies: { zod: '^4' }, devDependencies: { typescript: '^7' } }));
  host.seedFile(`${agent}/src/index.ts`, 'export {};\n');
  host.seedFile(`${agent}/deploy/install.sh`, WHOLE_INSTALL_SH);
  host.seedFile(`${agent}/src/provision/init/run.ts`, 'export {};\n');
  host.seedFile(`${agent}/node_modules/zod/package.json`, '{}');
  host.seedFile(`${SOURCE}/publication/server_api/v2/.env.example`, readFileSync(join(REPO, 'publication/server_api/v2/.env.example'), 'utf8'));
  host.seedFile(
    `${SOURCE}/publication/server_api/v1/config_api/sample.server_config_api.php`,
    readFileSync(join(REPO, 'publication/server_api/v1/config_api/sample.server_config_api.php'), 'utf8'),
  );
  host.seedFile(ARCHIVE, ZIP, 0o600);
  host.seedFile(`${STAGE}/empty.bunfig.toml`, '', 0o600);
  host.seedFile(`${STAGE}/bun/bun`, 'BUN', 0o755);
  for (const dir of [INIT, `${INIT}/test`, STAGE, `${STAGE}/bun`]) Object.assign(host.entries.get(dir) as object, { mode: 0o700 });
}

/** The fake's SELinux store as apply.ts observeHost would report it (S9). */
function selinuxObserved(host: FakeInitHost, layout: AgentLayout): SelinuxObserved {
  const base: SelinuxObserved = {
    mode: host.selinuxMode,
    storePresent: host.selinuxMode !== 'absent',
    localFcontext: host.fcontext.map(rule => ({ spec: rule.spec, type: rule.type })), equivalences: host.equivalences,
    localPorts: [...host.localPorts].map(([port, type]) => ({ type, proto: 'tcp', port })),
    portTypes: new Map([...host.portTypes, ...host.localPorts]),
    pending: [],
    state: host.readRootFile(join(layout.instanceDir, 'selinux.state')),
    booleans: Object.fromEntries(host.booleans),
    mediaLabelable: true,
    module: host.moduleObserved(),
  };
  if (host.selinuxMode !== 'enforcing' && host.selinuxMode !== 'permissive') return base;
  const targets = restoreconTargets(layout, ruleFacts(layout, base)).filter(target => host.lstat(target.path) !== null);
  const dry = targets.length === 0 ? OK : host.exec.restorecon(targets, true);
  return { ...base, pending: parseRestoreconDryRun(dry.stdout) };
}

function makeWorld(options: WorldOptions = {}): World {
  const profile = options.nginx === true ? NGINX_PROFILE : options.el10 === true ? EL10_PROFILE : PROFILES[options.os ?? 'debian'];
  const declaration = options.declaration ?? expectedDeclaration(profile);
  const layout = derive(declaration, { isRealFile: path => path === profile.configtestBin });
  const host = new FakeInitHost(layout, { os: profile.os, selinux: profile.os === 'el' ? 'enforcing' : 'absent' });
  // A FRESH host: nothing of ours under the site home (FakeHost seeds the layout's own paths).
  for (const path of [...host.entries.keys()]) if (path === HOME || path.startsWith(`${HOME}/`)) host.entries.delete(path);
  host.seedDir(HOME);
  Object.assign(host.entries.get(HOME) as object, { uid: SITE_UID, gid: SITE_UID, mode: 0o700 });
  host.seedFile(`${HOME}/public_html/index.html`, '<p>hi</p>', 0o644, SITE_UID, SITE_UID);
  host.users.set('site', SITE_UID);
  host.groups.set('site', SITE_UID);
  host.groups.delete('dedalo_pubhost');
  host.users.set(profile.runUser, profile.os === 'el' ? 48 : 33);
  host.groups.set(profile.runUser, profile.os === 'el' ? 48 : 33);
  // The OS.
  host.seedFile('/etc/os-release', fixture(profile.osRelease));
  host.seedFile('/etc/sudoers', `${profile.os === 'el' ? '#' : '@'}includedir /etc/sudoers.d\n`, 0o440);
  host.seedFile('/etc/nsswitch.conf', 'passwd: files systemd\ngroup: files systemd\n');
  host.seedFile('/etc/shells', '/bin/sh\n/bin/bash\n');
  host.seedFile('/proc/cpuinfo', 'flags\t\t: fpu sse avx2\n');
  host.seedFile('/usr/bin/unzip', '', 0o755);
  host.seedFile('/usr/bin/chattr', '', 0o755);
  host.seedFile('/usr/bin/setfacl', '', 0o755);
  host.seedDir('/lib');
  host.seedDir('/srv/dedalo_media');
  // The web server and PHP-FPM.
  host.candidateUnits.push(`${profile.webUnit}.service`, `${profile.fpm.unit}.service`, 'polkit.service');
  host.units.set(profile.fpm.unit, { enabled: true, active: true });
  host.seedFile(profile.configtestBin, '', 0o755);
  host.seedFile(profile.dumpBin, '', 0o755);
  if (profile.server === 'nginx') {
    host.entries.delete('/usr/sbin/apache2ctl');
    host.units.delete('apache2');
    host.units.set('nginx', { enabled: true, active: true });
    host.seedFile('/etc/nginx/nginx.conf', 'user www-data;\nevents {}\nhttp {\n    include /etc/nginx/conf.d/*.conf;\n    include /etc/nginx/sites-enabled/*;\n}\n');
  }
  if (profile.os === 'el') {
    host.entries.delete('/usr/sbin/apache2ctl');
    for (const mod of ['proxy_fcgi', 'rewrite']) host.apacheMods.add(mod);
    host.seedDir('/run/php-fpm');
    host.seedFile('/etc/selinux/config', 'SELINUX=enforcing\nSELINUXTYPE=targeted\n');
    host.seedDir('/etc/selinux/targeted');
    for (const tool of ['/usr/sbin/semanage', '/usr/sbin/setfiles', '/usr/sbin/getsebool']) host.seedFile(tool, '', 0o755);
    host.seedLink('/usr/sbin/restorecon', 'setfiles', '/usr/sbin/setfiles'); // policycoreutils' shape (measured, RHEL 9.8)
    host.seedFile('/sys/fs/selinux/enforce', '1');
    host.labels.set(HOME, 'user_home_dir_t');
    host.labels.set('/home', 'home_root_t');
    host.mounts.splice(0, host.mounts.length, { mountPoint: '/', fsType: 'xfs', readOnly: false, noexec: false, seclabel: true, context: null });
    host.kernelRelease = profile === EL10_PROFILE ? '6.12.0-211.62.1.el10_2.x86_64' : '5.14.0-427.el9.x86_64';
  } else {
    host.seedDir('/etc/php');
    host.seedDir('/run/php');
  }
  host.seedDir(profile.fpm.poolDir);
  host.seedFile(profile.fpm.bin, '', 0o755);
  host.seedFile(profile.fpm.cli, '', 0o755);
  host.outputs.set(
    `web -v ${profile.dumpBin}`,
    profile.server === 'nginx'
      ? { code: 0, stdout: '', stderr: 'nginx version: nginx/1.22.1\n' }
      : { code: 0, stdout: `Server version: Apache/${profile === EL10_PROFILE ? '2.4.63' : '2.4.62'} (${profile.os === 'el' ? 'Rocky Linux' : 'Debian'})\n`, stderr: '' },
  );
  host.outputs.set(`php version ${profile.fpm.cli}`, { code: 0, stdout: `${profile.fpm.version}.11`, stderr: '' });
  host.outputs.set(`fpm -tt ${profile.fpm.bin}`, { code: 0, stdout: '', stderr: fixture('captured/debian12/fpm_tt.txt') });
  // The source install.sh staged, and the Bun it verified.
  seedSource(host);
  host.bunVersions.set(layout.bunBin, PIN);

  const proc = new Map<string, string>([
    ['/proc/self/environ', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin\0HOME=/root\0LC_ALL=C\0'],
    ['/proc/self/cmdline', `${STAGE}/bun/bun\0--no-env-file\0--no-install\0--config=${STAGE}/empty.bunfig.toml\0${SOURCE}/publication/host_agent/src/provision/cli.ts\0init\0test\0`],
    ['/proc/self/attr/current', 'unconfined_u:unconfined_r:unconfined_t:s0-s0:c0.c1023\n'],
  ]);
  const out: string[] = [];
  const err: string[] = [];

  const w = {
    host,
    profile,
    layout,
    out,
    err,
    proc,
    vhostText:
      profile.server === 'nginx'
        ? 'server {\n    listen 443 ssl;\n    server_name example.org;\n    root /home/example.org/public_html;\n}\n'
        : '<VirtualHost *:443>\n  ServerName example.org\n  DocumentRoot /home/example.org/public_html\n  SSLEngine on\n</VirtualHost>\n',
    serverLine: 'example.org',
    health: { status: 200, body: '' },
    configtestFails: () => false,
    reloadKills: () => false,
    prompter: scriptedPrompter(options.answers ?? { interactive: false }),
  } as unknown as World;
  if (w.vhostText !== null) host.seedFile(profile.vhost, w.vhostText);

  const include = join(layout.instanceDir, 'web.apache.conf');
  const apacheS = () =>
    `VirtualHost configuration:\n${host.body(profile.vhost) === undefined ? '' : `*:443                  ${w.serverLine} (${profile.vhost}:1)\n`}` +
    `ServerRoot: "/etc/apache2"\nUser: name="${profile.runUser}" id=33\nGroup: name="${profile.runUser}" id=33\n`;
  const dumpIncludes = (l: AgentLayout = layout) => {
    const lines = ['Included configuration files:', '  (*) /etc/apache2/apache2.conf', `    (1) ${profile.vhost}`];
    const own = join(l.instanceDir, 'web.apache.conf');
    if ((host.body(profile.vhost) ?? '').includes(`IncludeOptional ${own}`) && host.body(own) !== undefined) lines.push(`      (2) ${own}`);
    return `${lines.join('\n')}\n`;
  };
  void include;
  /** `nginx -T`: every file under /etc/nginx, our include when the vhost references it, the live map when the include exists. */
  const nginxT = (l: AgentLayout = layout): string => {
    // The main file first, as nginx -T prints it.
    const files = [...host.entries.keys()]
      .filter(path => path.startsWith('/etc/nginx/') && host.entries.get(path)?.type === 'file')
      .sort((a, b) => (a === '/etc/nginx/nginx.conf' ? -1 : b === '/etc/nginx/nginx.conf' ? 1 : a < b ? -1 : 1));
    const own = join(l.instanceDir, 'web.nginx.conf');
    if ((host.body(profile.vhost) ?? '').includes(`include ${own.slice(0, -1)}[f];`) && host.body(own) !== undefined) files.push(own);
    const live = join(l.host.nginxMapDir, 'dedalo_media_map.nginx.conf');
    if (host.body(l.host.nginxMapInclude) !== undefined && host.body(live) !== undefined) files.push(live);
    return `nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\n${files.map(path => `# configuration file ${path}:\n${host.body(path)}\n`).join('')}`;
  };
  const exec = new Proxy(host.exec, {
    get(target, name: string) {
      const real = Reflect.get(target, name) as (...args: unknown[]) => ExecResult;
      if (name === 'apacheVhosts') return () => ({ code: 0, stdout: apacheS(), stderr: '' });
      if (name === 'apacheIncludes') return () => ({ code: 0, stdout: dumpIncludes(), stderr: '' });
      if (name === 'nginxDump') return () => ({ code: 0, stdout: nginxT(), stderr: '' });
      if (name === 'webConfigtest' || name === 'fpmConfigtest') {
        return (...args: unknown[]) => {
          const result = real(...args);
          return result.code === 0 && w.configtestFails(host) ? { code: 1, stdout: '', stderr: 'syntax error' } : result;
        };
      }
      if (name === 'reloadUnit') {
        return (unit: string) => {
          const result = real(unit);
          if (result.code === 0 && w.reloadKills(unit, host)) host.units.set(unit, { ...(host.units.get(unit) ?? { enabled: true }), active: false });
          return result;
        };
      }
      if (name === 'unzipBun') {
        return (zip: string, asset: string, dest: string) => {
          const result = real(zip, asset, dest);
          host.seedFile(`${dest}/bun`, 'BUN', 0o755);
          host.bunVersions.set(`${dest}/bun`, PIN);
          return result;
        };
      }
      return real;
    },
  });
  const readProc = (path: string) => proc.get(path) ?? (path === '/proc/self/mountinfo' ? mountinfo(host.mounts) : host.readProcFile(path));
  const io = new Proxy(host, {
    get(target, name: string) {
      if (name === 'readProcFile') return readProc;
      const value = Reflect.get(target, name);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as InitWorld['io'];
  const readDir = (path: string): string[] | null =>
    host.entries.get(path)?.type === 'dir'
      ? [...host.entries.keys()].filter(p => p !== path && dirname(p) === path).map(p => p.slice(path === '/' ? 1 : path.length + 1)).sort()
      : null;
  const listDeclarations = (dir: string) => (readDir(dir) ?? []).filter(name => name.endsWith('.json')).map(name => join(dir, name));
  const observeHost = (l: AgentLayout): HostState => ({
    // stateFor: plus the fapolicyd observation on a fapolicyd layout (the daemon's state and its group).
    ...host.stateFor(l),
    systemdVersion: host.systemd,
    selinux: selinuxObserved(host, l),
    webReference:
      l.site === null
        ? null
        : l.web.server === 'nginx'
          ? nginxT(l).includes(`# configuration file ${join(l.instanceDir, 'web.nginx.conf')}:`)
          : dumpIncludes(l).includes(join(l.instanceDir, 'web.apache.conf')),
  });
  const provisionDeps: ProvisionDeps = {
    hostIds: () => null, // no host user table in the fake: declared group names only
    readDeclaration: path => host.readRootFile(path),
    listDeclarations,
    canonical: path => path,
    lstat: path => host.lstat(path),
    isRealFile: path => host.lstat(path)?.type === 'file',
    isRoot: () => true,
    observeHost: l => observeHost(l),
    io: () => host,
    readRootFile: path => host.readRootFile(path),
    now: () => new Date('2026-10-08T12:00:00Z'),
    lock: (instance, mode, verb) => acquireInstanceLockSync(instance, mode, { base: INIT, io: host.lockIo, verb, pid: 5151 }),
  };
  const world: InitWorld = {
    io,
    exec: exec as InitWorld['exec'],
    lock: host.lockIo,
    get prompter() {
      return w.prompter;
    },
    out: line => out.push(line),
    err: line => err.push(line),
    now: () => new Date('2026-10-08T12:00:00Z'),
    euid: () => 0,
    execPath: `${STAGE}/bun/bun`,
    codeDir: `${SOURCE}/publication/host_agent/src/provision/init`,
    cwd: STAGE,
    fs: { lstat: path => host.lstat(path), readDir, realpath: path => host.realpath(path) },
    tree: { reader: host.treeReader, writer: host.treeWriter },
    listDeclarations,
    observeHost,
    provisionDeps,
    sleepSync: ms => host.lockIo.sleepSync(ms),
    sleep: async ms => host.lockIo.sleepSync(ms),
    healthFetch: async () => {
      const answer = w.health;
      if (answer === 'down') throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      const body = answer.body === '' ? JSON.stringify({ status: 'ok', instance_fingerprint: instanceFingerprint('test', FAKE_TOKEN) }) : answer.body;
      return new Response(body, { status: answer.status });
    },
    initBase: INIT,
    root: { uid: 0, gid: 0 },
    trustRoot: '/',
    // Never the test process's own signals: a gate delivers them (stop_signals.ts).
    signals: new FakeStopSignals(),
  };
  (w as { world: InitWorld }).world = world;
  return w;
}

/** The draft install.sh copies into the stage. */
function writeDraft(w: World, draft: DraftDeclaration): string {
  w.host.seedFile(`${STAGE}/draft.json`, JSON.stringify(draft), 0o600);
  return `${STAGE}/draft.json`;
}

const DRAFT: DraftDeclaration = {
  instance: 'test',
  layout: 'home',
  apis: 'v1_and_v2',
  engine_group: 'dedalo',
  site: { domain: 'example.org' },
  media: { mode: 'copy', root: '/srv/dedalo_media' },
};

function sourceArgs(w: World): string[] {
  return ['--source', SOURCE, '--source-digest-confirmed', sourceDigest(SOURCE, w.host.treeReader), '--bun-archive', ARCHIVE];
}

/** A first run's argv: the draft, the source and its digest, the Bun archive. */
function firstRun(w: World, draft: DraftDeclaration = DRAFT, extra: readonly string[] = []): string[] {
  return ['test', '--draft', writeDraft(w, draft), ...sourceArgs(w), ...extra];
}

/**
 * Re-run mode (install.sh step 6): the stage is recreated empty, Bun is the installed bun_bin and
 * the entry is the installed agent_dir's cli.ts.
 */
function rerunMode(w: World): void {
  w.host.seedDir(STAGE);
  Object.assign(w.host.entries.get(STAGE) as object, { mode: 0o700 });
  w.host.seedFile(`${STAGE}/empty.bunfig.toml`, '', 0o600);
  const world = w.world as { -readonly [K in keyof InitWorld]: InitWorld[K] };
  world.execPath = w.layout.bunBin;
  world.codeDir = `${w.layout.agentDir}/src/provision/init`;
  w.proc.set('/proc/self/cmdline', `${w.layout.bunBin}\0--no-env-file\0--no-install\0--config=${STAGE}/empty.bunfig.toml\0${w.layout.agentDir}/src/provision/cli.ts\0init\0test\0`);
}

/** Source mode again (install.sh step 5): the stage re-staged, Bun and the entry from it. */
function sourceMode(w: World): void {
  seedSource(w.host);
  const world = w.world as { -readonly [K in keyof InitWorld]: InitWorld[K] };
  world.execPath = `${STAGE}/bun/bun`;
  world.codeDir = `${SOURCE}/publication/host_agent/src/provision/init`;
  w.proc.set('/proc/self/cmdline', `${STAGE}/bun/bun\0--no-env-file\0--no-install\0--config=${STAGE}/empty.bunfig.toml\0${SOURCE}/publication/host_agent/src/provision/cli.ts\0init\0test\0`);
}

/**
 * THE CENSUS IS INVERTED (RCY-368): the fake's calls that only READ are listed here, and every
 * other call is a mutation — a door added to the fake tomorrow counts until someone proves it
 * reads. (A list of known mutators failed open: removeOperatorFile, `fagenrules --load`, a
 * fapolicyd restart, semodule -i, a restorecon without -n, unzip, chattr… all counted as nothing.)
 */
const READ_ONLY = new RegExp(
  `^(?:${[
    'systemctl (?:--version|list-units|show)\\b',
    'getent (?:passwd|group)\\b',
    'getsebool ',
    'uname -m$',
    'getenforce$',
    'pkaction --version$',
    'bun --version ',
    'web -v ',
    'apache -M',
    'php version ',
    'fpm -tt ',
    'fpm-configtest ',
    'configtest ',
    'restorecon -n ',
    'semanage (?:fcontext|port) -l',
    'semodule -E ',
    'stat %C ',
    'show (?:grants|databases) ',
    'admin (?:accounts|databases|grants) ',
    'access as ',
    'probe ',
    'pair add \\S+ --dry-run$',
    'visudo ',
  ].join('|')})`,
);

/**
 * The host's mutations: every call that is not READ_ONLY — but for the named exemptions, each a
 * write these legs allow ON PURPOSE:
 *   - init's own stage (`removeTree <STAGE>`, and `takeHandover`, the stage's handover mark):
 *     install.sh's, removed on every way out, recreated by install.sh.
 */
function hostMutations(w: World): string[] {
  return w.host.calls.filter(call => call !== '' && !READ_ONLY.test(call) && !call.startsWith(`removeTree ${STAGE}`) && call !== 'takeHandover');
}

/**
 * THE DRY RUN'S ONE WRITE, NAMED (RCY-368/369): the guided install's own fapolicyd rule file,
 * withdrawn on the way out under the instance lock taken for that alone (run.ts withdrawAtTheEnd)
 * — and nothing else. A dry-run leg asserts its mutations EQUAL this, never filters it away.
 */
function dryRunWithdrawal(rulesPath: string): string[] {
  return [`removeOperatorFile ${rulesPath}`, 'fagenrules --load'];
}

/**
 * EVERY line every scenario of this file prints, for the census at the end of the file (clarity
 * plan §3.4: internal words stay internal). Collected here, in the one door every case runs init
 * through, so a new case is judged without asking for it.
 */
const PRINTED = new Set<string>();

/**
 * THE RUNTIME-OPENS CENSUS (review febefad040 F2). With fapolicyd's per-file trust retired, the
 * instance's rule file is ALL that admits the INSTALLED Bun — and `provision init` runs under it
 * on every re-run. So every path whose CONTENT init opens while the installed Bun runs it (the
 * read doors of the fake host, plus the list provision's own observeHost reads), in EVERY case of
 * this file, is judged here by fapolicyd_instance.ts runtimeOpenClass against the rule file that
 * declaration renders: named by the rule, another instance's declaration, or the host's own.
 * Anything else lands in UNADMITTED with the case's argv, and the census at the end of the file
 * is red. Collected in the one door every case runs init through: a new case is judged unasked.
 */
/** A Bun directory that holds the Bun alone. */
const ALONE = () => ['bun'];
const ADMITTED = new Map<string, RuntimeOpenClass>();
const UNADMITTED = new Set<string>();

/** The layout the declaration on the host derives on a fapolicyd host, or null (none written yet, or not parseable). */
function declaredFapolicydLayout(w: World): AgentLayout | null {
  try {
    const text = w.host.body(w.layout.declarationPath);
    return text === undefined ? null : derive(JSON.parse(text) as HostDeclaration, { fapolicyd: true, isRealFile: path => path === w.profile.configtestBin });
  } catch {
    return null;
  }
}

function judgeOpened(w: World, opened: ReadonlySet<string>): void {
  const layout = declaredFapolicydLayout(w);
  if (layout === null) return;
  const derived = instanceFapolicydRules(layout, () => ({ type: 'dir', uid: 0, mode: 0o755 }), ALONE);
  if (!derived.ok) throw new Error(`census: no rule file for this case's layout: ${derived.reasons.join('; ')}`);
  const rules = renderFapolicydRules(derived.rules);
  const recorded = recordWatch(parseRecord(w.host.body(recordPath(layout))) ?? { v: 1, artifacts: [], trees: [] }).files;
  const provision = observedContentPaths(layout, renderAll(layout, PENDING_FACTS, RENDERERS).map(art => art.path), recorded);
  for (const path of [...opened, ...provision]) {
    const admitted = runtimeOpenClass(layout, rules, path);
    if (admitted === null) UNADMITTED.add(path);
    else ADMITTED.set(path, admitted);
  }
}

async function init(w: World, argv: readonly string[]): Promise<number> {
  // The installed Bun runs this case (rerunMode): what it opens is the census's.
  const installed = w.world.execPath === w.layout.bunBin;
  w.host.opened.clear();
  // Each run is a new process, started by install.sh IN its stage (C10 S2/S3 F1: the working
  // directory is modelled — a removed one throws as Bun's process.cwd() does).
  w.host.cwd = w.world.cwd;
  const code = await runInit(argv, {
    out: (line) => w.out.push(line),
    err: (line) => w.err.push(line),
    world: () => w.world,
    // install.sh's stage as the process found it (rerun_args.ts): the fake host's door, as the real one judges
    stage: { cwd: w.world.cwd, read: (dir, name, cap) => w.host.readStageFile(dir, name, cap) },
  });
  for (const line of [...w.out, ...w.err]) PRINTED.add(line);
  if (installed) judgeOpened(w, new Set(w.host.opened));
  return code;
}

const vhostId = (w: World) => `web.vhost.${vhostSha8({ realpath: w.profile.vhost, port: 443, serverName: 'example.org' })}`;
const SECRETS: ScriptedAnswers['secrets'] = {
  [SECRET_PROMPTS.v2.password]: PASSWORD,
  [SECRET_PROMPTS.v1.password]: PASSWORD,
  [SECRET_PROMPTS.v1.webUserCode]: WEB_CODE,
};
const VISIBLE: ScriptedAnswers['visible'] = {
  [SECRET_PROMPTS.v2.user]: 'web_user',
  [SECRET_PROMPTS.v2.names]: 'web_db',
  [SECRET_PROMPTS.v1.user]: 'web_user',
  [SECRET_PROMPTS.v1.db]: 'web_db',
};
/** An operator who answers everything (interactive). */
function operator(w: World, choices: Record<string, string> = {}): ScriptedAnswers {
  // `home.root`: the fake site home is the site account's — giving it to root is asked, typed (C6).
  return { confirm: true, secrets: SECRETS, visible: VISIBLE, choices: { 'api_config.v1_db_transport': 'socket', [vhostId(w)]: 'act', 'home.root': 'act', ...choices } };
}

/** The commands a stopped run lists as taking its changes back, in the order printed. */
function undoListed(w: World): string[] {
  const at = w.out.findIndex(line => line.startsWith('to undo what this run changed — ONLY if you abandon the install'));
  const rest = at < 0 ? [] : w.out.slice(at + 1);
  const end = rest.findIndex(line => !line.startsWith('  $ '));
  return (end < 0 ? rest : rest.slice(0, end)).map(line => line.slice(4));
}

function useOperator(w: World, choices: Record<string, string> = {}): void {
  w.prompter = scriptedPrompter(operator(w, choices));
}

/**
 * Where an item's block starts in the printed report. Lists 1 and 2 tag a block with `[id]`; a
 * DECISION is headed by its title alone and names its id once, in its `--decide` line (clarity
 * plan §3.4) — so its block is found from that line, walking back to the heading.
 */
function blockStart(w: World, id: string): number {
  const tagged = w.out.findIndex((line) => line.startsWith(`  [${id}]`));
  if (tagged >= 0) return tagged;
  const hint = w.out.findIndex(
    (line) => line.startsWith('      ') && line.includes(`--decide ${id}=`),
  );
  for (let at = hint; at >= 0; at -= 1) if (!(w.out[at] as string).startsWith('      ')) return at;
  return -1;
}

/** The lines of one item in the printed report. */
function reportOf(w: World, id: string): string[] {
  const start = blockStart(w, id);
  if (start < 0) return [];
  const end = w.out.findIndex((line, index) => index > start && !line.startsWith('      '));
  return w.out.slice(start, end < 0 ? undefined : end);
}

/** Which list an item was printed in (1, 2, 3 or 4 — "needs your action", P2), or null. */
function listOf(w: World, id: string): 1 | 2 | 3 | 4 | null {
  const at = blockStart(w, id);
  if (at < 0) return null;
  const header = w.out.slice(0, at).reverse().find(line => /^[1234]\. /.test(line));
  return header === undefined ? null : (Number(header[0]) as 1 | 2 | 3 | 4);
}

/* ── 1. converge, and a second run is all right ──────────────────────────────────── */

/* C7 campaign 2026-11-30, S1 F5: Ctrl-C at a question ended that question only — init showed the
   next one, and after four Ctrl-C refused "these need your decision". */
describe('Ctrl-C at a question stops the whole run', () => {
  /** The operator's answers, until the `at`-th question of `kind`, where Ctrl-C is pressed (tty.ts throws Interrupted). */
  function interruptAt(w: World, kind: 'choose' | 'confirm' | 'secret' | 'visible', at: number): { asked: string[] } {
    const scripted = scriptedPrompter(operator(w));
    const asked: string[] = [];
    let seen = 0;
    const gate = <A extends unknown[], R>(name: string, inner: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        asked.push(name);
        if (name === kind) {
          seen += 1;
          if (seen === at) throw new Interrupted();
        }
        return inner(...args);
      };
    w.prompter = {
      ...scripted,
      choose: gate('choose', item => scripted.choose(item)),
      confirm: gate('confirm', question => scripted.confirm(question)),
      secret: gate('secret', label => scripted.secret(label)),
      visible: gate('visible', (label, value) => scripted.visible(label, value)),
    };
    return { asked };
  }

  test('at the first decision: exit 130, no later question, nothing changed, the lock released, and the journal says where it stopped', async () => {
    const w = makeWorld();
    const { asked } = interruptAt(w, 'choose', 1);
    expect(await init(w, firstRun(w))).toBe(EXIT.INTERRUPTED);
    expect(EXIT.INTERRUPTED).toBe(130);
    expect(asked).toEqual(['choose']);
    expect(hostMutations(w).filter(call => !call.includes(JOURNAL))).toEqual([]);
    expect(w.host.lstat(w.layout.declarationPath)).toBeNull();
    expect(w.host.lockIo.heldBySelf(instanceLockPath(INIT, 'test'))).toBeNull();
    const records = decodeJournal(w.host.body(JOURNAL) ?? '').records;
    expect(records.at(-1)).toMatchObject({ item: INTERRUPTED_ITEM, phase: 'noop', detail: { reason: 'stopped by the operator (Ctrl-C) at a question: nothing was changed after this point' } });
    expect(w.err).toEqual([
      'provision init: STOPPED — you pressed Ctrl-C at a question. Nothing was changed after that point, and no later question was answered for you.',
      'provision init: the journal records where it stopped. Run init again to go on (the command below): init reads this server again and asks what is still open.',
      expect.stringMatching(/^then re-run: .*install\.sh test\b/),
    ]);
    // C10 S4 F4: the exact command, never "the same command" to reconstruct.
    expect(w.err.join('\n')).not.toContain('Run the same command again');
    expect(w.err.join('\n')).not.toMatch(/REFUSED|FAILED|need your decision/);
  });

  test('at "Apply these N changes?": exit 130 and nothing applied — never read as "no"', async () => {
    const w = makeWorld();
    interruptAt(w, 'confirm', 1);
    expect(await init(w, firstRun(w))).toBe(EXIT.INTERRUPTED);
    expect(hostMutations(w).filter(call => !call.includes(JOURNAL))).toEqual([]);
    expect(w.host.lstat(w.layout.declarationPath)).toBeNull();
    expect(decodeJournal(w.host.body(JOURNAL) ?? '').records.at(-1)?.item).toBe(INTERRUPTED_ITEM);
  });

  test('at a secret: exit 130, nothing changed', async () => {
    const w = makeWorld();
    interruptAt(w, 'secret', 1);
    expect(await init(w, firstRun(w))).toBe(EXIT.INTERRUPTED);
    expect(hostMutations(w).filter(call => !call.includes(JOURNAL))).toEqual([]);
  });

  test('the next run is a normal one: no --resume asked for, the same questions, and it converges', async () => {
    const w = makeWorld();
    interruptAt(w, 'choose', 1);
    expect(await init(w, firstRun(w))).toBe(EXIT.INTERRUPTED);
    w.err.length = 0;
    useOperator(w);
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(w.err.join('\n')).not.toContain('--resume');
    expect(w.host.lstat(w.layout.declarationPath)).not.toBeNull();
  });
});

describe('case 1: a fresh host converges; a second run is all right with zero mutations', () => {
  for (const variant of ['debian', 'el', 'el10'] as const) {
    const os = variant === 'debian' ? 'debian' : 'el';
    test(variant, async () => {
      const w = makeWorld({ os, el10: variant === 'el10' });
      useOperator(w, os === 'el' ? {} : {});
      const code = await init(w, firstRun(w));
      expect(w.err.filter(line => !line.includes('apply:'))).toEqual([]);
      expect(code).toBe(EXIT.OK);
      // What the run made: the accounts, the home, Bun, the code, the declaration, the API configs, the vhost.
      for (const name of ['test_agent', 'test_v1', 'test_v2']) expect(w.host.users.has(name)).toBe(true);
      expect(w.host.groups.has('dedalo_pubhost')).toBe(true);
      expect(w.host.lstat(HOME)).toMatchObject({ uid: 0, gid: 0, mode: 0o755 });
      expect(w.host.lstat(w.layout.bunBin)?.type).toBe('file');
      expect(w.host.lstat(`${w.layout.agentDir}/src/index.ts`)?.type).toBe('file');
      expect(w.host.body(w.layout.declarationPath)).toBe(canonicalDeclaration(expectedDeclaration(w.profile)));
      expect(w.host.lstat(join(w.layout.state.apis.v2.shared, 'v2.env'))).toMatchObject({ uid: 0, mode: 0o600 });
      expect(w.host.lstat(join(w.layout.v1!.dirs.shared, 'server_config_api.php'))).toMatchObject({ mode: 0o400 });
      expect(w.host.body(w.profile.vhost)).toContain(`IncludeOptional ${w.layout.instanceDir}/web.apache.conf`);
      // Q12 (owner ruling 2026-12-17): keep_ref kept install.sh and wrote no rerun.env (the paths are the declaration's).
      expect(w.host.lstat(`${INIT}/test/kept/install.sh`)).not.toBeNull();
      expect(w.host.lstat(`${INIT}/test/rerun.env`)).toBeNull();
      // RCZ-053 (owner ruling 2026-12-16): root's own copy of install.sh, and the re-run line names IT —
      // never a path under agent_dir (in this home layout, under the site's home).
      const kept = `${INIT}/test/kept/install.sh`;
      expect(w.host.lstat(kept)).toMatchObject({ type: 'file', uid: 0, gid: 0, mode: 0o600 });
      expect(w.host.body(kept)).toBe(WHOLE_INSTALL_SH);
      const rerun = rerunCommand('test', keptInstallOf(w.world, `${INIT}/test`));
      expect(rerun).toBe(`sh ${kept} test`);
      expect(HOME_TREES.test(w.layout.agentDir)).toBe(true); // anti-vacuity: agent_dir IS in a home here
      for (const word of rerun.split(' ').filter(part => part.startsWith('/'))) {
        expect(word.startsWith(`${w.layout.agentDir}/`) || HOME_TREES.test(word)).toBe(false);
      }
      expect(w.host.lstat(STAGE)).toBeNull(); // removed on success
      if (os === 'el') {
        // SELinux: the S9 rules registered, nothing pending, the home made traversable by its exact rule.
        expect(w.host.fcontext.length).toBeGreaterThan(0);
        expect(w.host.fcontext.some(rule => rule.spec === '/home/example\\.org' && rule.ftype === 'd' && rule.type === 'home_root_t')).toBe(true);
      }
      // The second run: re-run mode (no source), everything right, nothing touched.
      const before = hostMutations(w).length;
      w.out.length = 0;
      rerunMode(w);
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
      expect(w.out.find(line => line.startsWith('2. will change'))).toBe('2. will change (0)');
      expect(hostMutations(w).slice(before)).toEqual([]);
      expect(w.out).toContain("provision init: instance 'test' is right; nothing was changed");
    });
  }
});

/* ── 1b. a v2-only site (no v1 block): no PHP anywhere ──────────────────────────────── */

/** The v2-only declaration the v2-only draft completes to: no v1, no php_bin, no site.fpm. */
function expectedV2Only(profile: Profile): HostDeclaration {
  const { v1: _v1, php_bin: _php, ...rest } = expectedDeclaration(profile);
  return { ...rest, site: { domain: 'example.org', os_family: profile.os === 'el' ? 'el' : 'debian', web_logs: 'elsewhere' } };
}

describe('case 1b: a v2-only draft converges with no PHP anywhere; a second run is all right', () => {
  for (const os of ['debian', 'el'] as const) {
    test(os, async () => {
      const w = makeWorld({ os, declaration: expectedV2Only(PROFILES[os]) });
      useOperator(w);
      const { apis: _apis, ...v2Draft } = DRAFT;
      expect(await init(w, firstRun(w, v2Draft))).toBe(EXIT.OK);
      expect(w.host.body(w.layout.declarationPath)).toBe(canonicalDeclaration(expectedV2Only(w.profile)));
      expect(w.host.users.has('test_v1')).toBe(false);
      expect(w.host.lstat(join(w.layout.state.apis.v2.shared, 'v2.env'))).toMatchObject({ uid: 0, mode: 0o600 });
      expect(w.host.lstat(`${w.layout.state.publicationApi}/v1`)).toBeNull();
      expect(w.host.lstat(`${w.profile.fpm.poolDir}/dedalo_test_v1.conf`)).toBeNull();
      expect(w.host.lstat('/var/lib/dedalo_publication_host/test')).toBeNull();
      expect(w.host.lstat('/etc/logrotate.d/dedalo_test_v1')).toBeNull();
      const apacheConf = w.host.body(`${w.layout.instanceDir}/web.apache.conf`);
      expect(apacheConf).not.toMatch(/^Alias /m);
      expect(apacheConf).not.toMatch(/SetHandler|fcgi/);
      expect(w.host.body(w.layout.envFile)).not.toContain('PHP_BIN');
      // No PHP binary ran, no PHP item was printed, no v1 secret was asked.
      expect(w.host.calls.some(call => /php/i.test(call))).toBe(false);
      for (const id of ['host.php_mode', 'host.fpm_install', 'host.fpm_cli', 'declaration.fpm', 'declaration.v1_user', 'account.v1_user', 'api_config.v1_db_transport', 'api_config.v1_config']) {
        expect(listOf(w, id)).toBeNull();
      }
      expect(reportOf(w, 'declaration.apis').join('\n')).toContain('v2 only: no PHP anywhere');
      const before = hostMutations(w).length;
      w.out.length = 0;
      rerunMode(w);
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
      expect(hostMutations(w).slice(before)).toEqual([]);
    });
  }
});

describe("case 1c: an optional decision answered with its default `skip` holds nothing back", () => {
  // Measured on Ubuntu 24.04.5 (two-machine drill, 2026-10-09): the stock vhost logs into
  // ${APACHE_LOG_DIR}/<site>-error.log, so web.logs is an optional decision whose default is
  // `skip`; init.keep_ref ran `after` every earlier item, so the default answer dropped it and
  // init refused: "skipping leaves required items undone: init.keep_ref" (exit 3).
  const LOGGED =
    '<VirtualHost *:443>\n  ServerName example.org\n  DocumentRoot /home/example.org/public_html\n  SSLEngine on\n' +
    '  ErrorLog /var/log/apache2/example.org-error.log\n  CustomLog /var/log/apache2/example.org-access.log combined\n</VirtualHost>\n';
  test('a terminal operator typing the default: converges, the templates are kept', async () => {
    const w = makeWorld();
    w.host.seedFile(w.profile.vhost, LOGGED);
    useOperator(w, { 'web.logs': 'skip' });
    const code = await init(w, firstRun(w));
    expect(w.err.filter(line => !line.includes('apply:'))).toEqual([]);
    expect(code).toBe(EXIT.OK);
    expect(listOf(w, 'web.logs')).toBe(3);
    expect(w.host.lstat(`${INIT}/test/kept/install.sh`)).not.toBeNull();
    // The vhost's own log lines were left as they are.
    expect(w.host.body(w.profile.vhost)).toContain('ErrorLog /var/log/apache2/example.org-error.log');
  });
  // C6 (Ubuntu 24.04 F6, Debian 13 F5, RHEL 10 F6): those logs ARE rotated — by the web server
  // package's own /etc/logrotate.d file. init reads it and asks nothing.
  test('C6: logs the distribution already rotates (its own logrotate file says so) are right — no question', async () => {
    const w = makeWorld();
    w.host.seedFile(w.profile.vhost, LOGGED.replaceAll('-error.log', '_error.log').replaceAll('-access.log', '_access.log'));
    w.host.seedFile('/etc/logrotate.d/apache2', '/var/log/apache2/*.log {\n\tdaily\n\trotate 14\n}\n');
    const prompter = scriptedPrompter(operator(w));
    w.prompter = prompter;
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(prompter.asked).not.toContain('choose web.logs');
    expect(listOf(w, 'web.logs')).toBe(1);
    expect(reportOf(w, 'web.logs').join('\n')).toContain("/var/log/apache2/example.org_error.log: rotated by the distribution's own /etc/logrotate.d/apache2 (/var/log/apache2/*.log); it stays where it is");
    // MUTATION GUARD: without that file nothing says they are rotated — the question stands.
    const bare = makeWorld();
    bare.host.seedFile(bare.profile.vhost, LOGGED);
    const asks = scriptedPrompter(operator(bare, { 'web.logs': 'skip' }));
    bare.prompter = asks;
    expect(await init(bare, firstRun(bare))).toBe(EXIT.OK);
    expect(asks.asked).toContain('choose web.logs');
  });

  // C6 P-A7 (every OS): "Leave the logs where they are" was asked again by every later run, and
  // `Apply these 1 changes?` for templates already kept: a converged host never said "is right".
  test('C6: a SECOND run of a converged host asks nothing — the answer given is remembered, the templates are already kept', async () => {
    const w = makeWorld();
    w.host.seedFile(w.profile.vhost, LOGGED);
    useOperator(w, { 'web.logs': 'skip' });
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    const stage = (again: World) => {
      // install.sh stages the source again for every run (run.ts cleans it after a success).
      seedSource(again.host);
      again.out.length = 0;
      again.err.length = 0;
    };
    stage(w);
    const second = scriptedPrompter({});
    w.prompter = second;
    const before = hostMutations(w).length;
    expect(await init(w, ['test', ...sourceArgs(w)])).toBe(EXIT.OK);
    expect(second.asked).toEqual([]);
    expect(w.out).toContain('2. will change (0)');
    expect(w.out).toContain('3. needs your decision (0)');
    expect(w.out).toContain("provision init: instance 'test' is right; nothing was changed");
    expect(hostMutations(w)).toHaveLength(before);
    expect(listOf(w, 'web.logs')).toBe(1);
    expect(reportOf(w, 'web.logs').join('\n')).toContain('left as it is: "Leave the logs where they are" is what you answered in an earlier run');
    expect(listOf(w, 'init.keep_ref')).toBe(1);
    // --decide asks init to decide again; and a log that moved is another decision: asked again.
    stage(w);
    expect(await init(w, ['test', ...sourceArgs(w), '--dry-run', '--decide', 'web.logs=manual'])).not.toBe(EXIT.FAILED);
    expect(listOf(w, 'web.logs')).toBe(3);
    stage(w);
    w.host.seedFile(w.profile.vhost, (w.host.body(w.profile.vhost) ?? '').replace('example.org-error.log', 'example.org-errors.txt'));
    const third = scriptedPrompter({ choices: { 'web.logs': 'skip' } });
    w.prompter = third;
    await init(w, ['test', ...sourceArgs(w)]);
    expect(third.asked).toContain('choose web.logs');
  });

  // Measured 2026-11-28 (a Debian site, unsandboxed apache2): the vhost logged under the home, so
  // web.logs was REQUIRED yet offered `skip`; the answer refused the run naming web.logs and
  // init.keep_ref. Unsandboxed, the server runs: skip is a recommendation declined, nothing held back.
  test('logs under the home, unsandboxed: skip converges, the templates are kept', async () => {
    const w = makeWorld();
    w.host.seedFile(w.profile.vhost, LOGGED.replace('/var/log/apache2/example.org-error.log', `${HOME}/logs/error_log`).replace('/var/log/apache2/example.org-access.log', `${HOME}/logs/access_log`));
    useOperator(w, { 'web.logs': 'skip' });
    const code = await init(w, firstRun(w));
    expect(w.err.join('\n')).not.toContain('skipping leaves required items undone');
    expect(code).toBe(EXIT.OK);
    expect(w.host.lstat(`${INIT}/test/kept/install.sh`)).not.toBeNull();
    expect(w.host.body(w.profile.vhost)).toContain(`ErrorLog ${HOME}/logs/error_log`);
  });
  test('--yes --decide web.logs=skip (no terminal) converges too', async () => {
    const w = makeWorld();
    w.host.seedFile(w.profile.vhost, LOGGED);
    w.prompter = scriptedPrompter({ interactive: false });
    const code = await init(w, firstRun(w, DRAFT, ['--yes', '--decide', `${vhostId(w)}=act`, '--decide', 'api_config.v1_db_transport=socket', '--decide', 'web.logs=skip', '--decide', 'home.root=act']));
    expect(w.err.join('\n')).not.toContain('skipping leaves required items undone');
    // Without a terminal the typed secrets stay open: exit 3 names them (keep_ref waits for them, as it should).
    expect(code).toBe(EXIT.REFUSED);
    expect(w.err.at(-2) ?? '').toContain(`write ${join(w.layout.state.apis.v2.shared, 'v2.env')}`);
    // Everything before them ran: the vhost include is in, the logs left as they are.
    expect(w.host.body(w.profile.vhost)).toContain(`IncludeOptional ${w.layout.instanceDir}/web.apache.conf`);
  });
});

/** A converged host (case 1's first run), the operator's answers given. */
async function converged(os: FakeOs = 'debian', choices: Record<string, string> = {}): Promise<World> {
  const w = makeWorld({ os });
  useOperator(w, choices);
  expect(await init(w, firstRun(w))).toBe(EXIT.OK);
  w.out.length = 0;
  w.err.length = 0;
  rerunMode(w);
  return w;
}

function journalText(w: World): string {
  return w.host.body(JOURNAL) ?? '';
}

function instanceLockOpens(w: World): number {
  return w.host.lockIo.calls.filter(call => call === `open ${instanceLockPath(INIT, 'test')}`).length;
}

/* ── 2-4. dry run, no TTY, --yes ─────────────────────────────────────────────────── */

describe('B4: the v1 transport defaults follow discovery', () => {
  test('TCP: the typed host defaults to 127.0.0.1 (never localhost: the PHP driver reads it as the socket), the port to 3306', async () => {
    const w = makeWorld({ os: 'debian' });
    useOperator(w, { 'api_config.v1_db_transport': 'tcp' });
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    const v1 = w.host.body(join(w.layout.v1!.dirs.shared, 'server_config_api.php')) ?? '';
    expect(v1).toContain("define('MYSQL_DEDALO_HOSTNAME_CONN', '127.0.0.1');");
    expect(v1).toContain("define('MYSQL_DEDALO_DB_PORT_CONN', 3306);");
    // v2 too: no local socket on this fake host, so its socket default is empty (TCP) and its host the loopback.
    const v2 = w.host.body(join(w.layout.state.apis.v2.shared, 'v2.env')) ?? '';
    expect(v2).toContain("DB_HOST='127.0.0.1'");
    expect(v2).toMatch(/DB_SOCKET=(''|)\n/);
  });
});

describe('case 2: --dry-run', () => {
  test('exit 1, zero mutations, no lock, no journal', async () => {
    const w = makeWorld();
    useOperator(w);
    expect(await init(w, firstRun(w, DRAFT, ['--dry-run']))).toBe(EXIT.DRIFT);
    expect(hostMutations(w)).toEqual([]);
    expect(w.host.lockIo.files.size).toBe(0);
    expect(w.host.lockIo.calls).toEqual([]);
    expect(w.host.lstat(JOURNAL)).toBeNull();
    expect(w.prompter.asked ?? []).toEqual([]); // a dry run asks nothing
    // 15 + the site home, which is a decision of its own (never changed inside "Apply these N changes?").
    expect(w.out).toContain('2. will change (15)');
    expect(listOf(w, 'home.root')).toBe(3);
  });

  test('a converged host answers 0', async () => {
    const w = await converged();
    expect(await init(w, ['test', '--dry-run'])).toBe(EXIT.OK);
  });
});

describe('case 3: no TTY without --yes is a dry run', () => {
  test('exit 1, the hint, zero mutations, no lock', async () => {
    const w = makeWorld();
    expect(await init(w, firstRun(w))).toBe(EXIT.DRIFT);
    expect(w.out).toContain('not a terminal: re-run with --yes (and --decide …) to act');
    expect(hostMutations(w)).toEqual([]);
    expect(w.host.lockIo.files.size).toBe(0);
  });
});

describe('case 4: --yes without a TTY', () => {
  for (const os of ['debian', 'el'] as const) {
    // C6 (every OS): init took the museum's site home for root inside "Apply these N changes?".
    test(`${os}: --yes NEVER changes the owner of the site's home — it stays the site account's, nothing is done, the refusal names --decide home.root`, async () => {
      const w = makeWorld({ os });
      const before = w.host.lstat(HOME);
      expect(before).toMatchObject({ uid: SITE_UID });
      expect(await init(w, firstRun(w, DRAFT, ['--yes']))).toBe(EXIT.REFUSED);
      expect(w.host.lstat(HOME)).toEqual(before);
      expect(hostMutations(w)).toEqual([]);
      expect(w.err[0]).toBe(`provision init: these need your decision before anything is done: give ${HOME} to root`);
      expect(w.err.join('\n')).toContain('--decide home.root=<act | manual>');
      expect(w.err.join('\n')).toContain(`$ chown root:root ${HOME} && chmod 0755 ${HOME}`);
      expect(w.err.at(-1)).toEndWith('#init-refused-decision');
    });

    test(`${os}: with --decide home.root=act it applies the changes, leaves every other decision open, edits no vhost, sets no boolean, ends REFUSED naming them`, async () => {
      const w = makeWorld({ os });
      const vhostBefore = w.host.body(w.profile.vhost);
      const booleans = new Map(w.host.booleans);
      expect(await init(w, firstRun(w, DRAFT, ['--yes', '--decide', 'home.root=act']))).toBe(EXIT.REFUSED);
      expect(w.host.lstat(HOME)).toMatchObject({ uid: 0, gid: 0, mode: 0o755 }); // home.root, decided
      expect(w.host.users.has('test_agent')).toBe(true);
      expect(w.host.body(w.profile.vhost)).toBe(vhostBefore);
      expect(w.host.booleans).toEqual(booleans);
      expect(w.host.calls.some(call => call.startsWith('setsebool'))).toBe(false);
      // The secrets became decisions: nothing typed, nothing written.
      expect(w.host.lstat(join(w.layout.state.apis.v2.shared, 'v2.env'))).toBeNull();
      const refusal = w.err.at(-2) ?? '';
      expect(refusal).toStartWith('provision init: REFUSED — still open:');
      // Named by TITLE; an id appears only where a script needs it — each open decision's --decide line.
      expect(refusal).toContain('how v1 reaches MariaDB');
      expect(refusal).toContain(`write ${join(w.layout.state.apis.v2.shared, 'v2.env')}`);
      for (const id of [vhostId(w), 'api_config.v1_db_transport', 'api_config.v2_env'])
        expect(refusal).not.toContain(id);
      for (const id of [vhostId(w), 'api_config.v1_db_transport'])
        expect(w.err.join('\n')).toContain(`--decide ${id}=<`);
    });
  }
});

/* ── 5-6. configtest and reload failures ─────────────────────────────────────────── */

describe('case 5: a failing configtest restores, (Debian) disables the modules it enabled, tests again, never reloads', () => {
  test('debian: the web.modules transaction', async () => {
    const w = makeWorld();
    useOperator(w);
    w.configtestFails = host => host.apacheMods.has('rewrite');
    expect(await init(w, firstRun(w))).toBe(EXIT.FAILED);
    const calls = w.host.calls;
    const enabled = calls.indexOf('a2enmod proxy_fcgi rewrite');
    expect(enabled).toBeGreaterThan(-1);
    const after = calls.slice(enabled);
    expect(after.filter(call => call === 'configtest apache')).toHaveLength(2);
    expect(after).toContain('a2dismod rewrite proxy_fcgi');
    expect(after.some(call => call.startsWith('reload '))).toBe(false);
    expect(w.host.apacheMods.has('rewrite')).toBe(false);
    expect(journalText(w)).toContain('"item":"web.modules","phase":"rolled_back"');
    // C11 review #8: the cause of THIS branch (fails only with init's change), the configtest's own words under it.
    const at = w.err.findIndex(line => line.startsWith('[rolled_back] web.modules: '));
    expect(w.err[at]).toContain('nothing was reloaded: it fails with this change and passes without it');
    expect(w.err[at]).not.toContain('already broken before this change');
    expect(w.err.slice(at + 1, at + 3)).toEqual(["    the web server's configuration test said:", '      syntax error']);
  });

  // RDA-1476: the modules are a step of their own; the vhost's rollback never disabled them, and no line said so.
  test('debian: the vhost step failing after the modules step — the modules stay, and their undo is listed', async () => {
    const w = makeWorld();
    useOperator(w);
    w.configtestFails = host => (host.body(w.profile.vhost) ?? '').includes(MARKER);
    expect(await init(w, firstRun(w))).toBe(EXIT.FAILED);
    expect(w.host.apacheMods.has('rewrite')).toBe(true);
    expect(undoListed(w)).toContain('a2dismod rewrite proxy_fcgi && systemctl reload apache2');
  });

  test('el: the vhost transaction restores the file and never runs a2dismod', async () => {
    const w = makeWorld({ os: 'el' });
    useOperator(w);
    const before = w.host.body(w.profile.vhost);
    w.configtestFails = host => (host.body(w.profile.vhost) ?? '').includes(MARKER);
    expect(await init(w, firstRun(w))).toBe(EXIT.FAILED);
    expect(w.host.body(w.profile.vhost)).toBe(before);
    expect(w.host.calls.some(call => call.startsWith('a2dismod') || call.startsWith('a2enmod'))).toBe(false);
    expect(w.err.join('\n')).toContain(vhostId(w));
  });
});

describe('case 6: a master that dies at the reload is restored and restarted', () => {
  test('provision apply: PHP-FPM inactive after its reload → the pool restored, FPM restarted', async () => {
    const w = makeWorld();
    useOperator(w);
    w.host.reloadKills.add('php8.4-fpm'); // apply reloads through the host's own exec
    expect(await init(w, firstRun(w))).toBe(EXIT.FAILED);
    expect(w.host.calls).toContain('restart php8.4-fpm');
    expect(w.host.lstat(w.layout.site?.v1?.fpm.poolFile ?? '')).toBeNull();
    expect(w.host.units.get('php8.4-fpm')?.active).toBe(true);
    expect(w.err.join('\n')).toContain('rolled_back');
  });

  test('provision apply (EL): the web server inactive after a reload that passed configtest → restore, configtest, restart', async () => {
    const w = makeWorld({ os: 'el' });
    useOperator(w);
    w.host.reloadKills.add('httpd'); // apply reloads through the host's own exec
    expect(await init(w, firstRun(w))).toBe(EXIT.FAILED);
    const reload = w.host.calls.indexOf('reload httpd');
    expect(reload).toBeGreaterThan(-1);
    expect(w.host.calls.slice(reload)).toEqual(expect.arrayContaining(['configtest apache', 'restart httpd']));
    expect(w.host.lstat(join(w.layout.instanceDir, 'web.apache.conf'))).toBeNull();
    expect(w.err.join('\n')).toContain('rolled_back{reload}');
  });

  test('web_txn: the web server inactive after the vhost reload → the vhost restored, configtest, restart', async () => {
    const w = makeWorld();
    useOperator(w);
    const before = w.host.body(w.profile.vhost);
    w.reloadKills = (unit, host) => unit === 'apache2' && (host.body(w.profile.vhost) ?? '').includes(MARKER);
    expect(await init(w, firstRun(w))).toBe(EXIT.FAILED);
    expect(w.host.body(w.profile.vhost)).toBe(before);
    expect(w.host.units.get('apache2')?.active).toBe(true);
    expect(w.err.join('\n')).toContain('rolled_back{reload}');
    expect(journalText(w)).toContain(`"item":"${vhostId(w)}","phase":"rolled_back"`);
  });
});

/* ── 7-10. resume, TOCTOU, an aborted prompt, the password ───────────────────────── */

function appendBegin(w: World, item: string, detail: Record<string, unknown>): void {
  const records = journalText(w).split('\n').filter(line => line !== '');
  const line = encodeRecord({ v: 1, seq: records.length + 1, at: '2026-10-08T12:00:00.000Z', run: 'ffffffffffffffff', item, phase: 'begin', detail });
  w.host.seedFile(JOURNAL, `${journalText(w)}${line}`, 0o600);
}

describe('case 7: a crash after a begin', () => {
  test('without --resume: REFUSED naming the item; with --resume: settled and reconverged', async () => {
    const w = await converged();
    appendBegin(w, 'home.dirs', { path: `${HOME}/logs`, uid: 0, gid: 0, mode: 0o755 });
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.REFUSED);
    expect(w.err.join('\n')).toContain('an earlier run did not finish: home.dirs — re-run with --resume');
    rerunMode(w);
    expect(await init(w, ['test', '--yes', '--resume'])).toBe(EXIT.OK);
    expect(w.out).toContain('resume: home.dirs is re-run below');
    // Closed: the next run starts clean.
    rerunMode(w);
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
  });

  // RDA-853: every exit was REFUSED and nothing could end the record.
  test('an operator file corrected by hand after the crash: init asks, the web server judges, and the record ends', async () => {
    const w = await converged();
    const vhost = w.profile.vhost;
    const own = `${w.host.body(vhost)}# corrected by hand\n`;
    const backup = `${INIT}/test/backup/7-example.org.conf`;
    w.host.seedFile(backup, 'what it held', 0o600);
    w.host.seedFile(vhost, own);
    appendBegin(w, vhostId(w), { target: vhost, backup, beforeSha: sha('what it held'), afterSha: sha('what init wrote'), mode: 0o644, uid: 0, gid: 0 });
    // No terminal: both ways to end it are named, and nothing is touched.
    w.prompter = scriptedPrompter({ interactive: false });
    expect(await init(w, ['test', '--yes', '--resume'])).toBe(EXIT.REFUSED);
    const said = w.err.join('\n');
    expect(said).toContain(vhost);
    expect(said).toContain(`cat ${backup} > ${vhost}`);
    expect(said).toContain('answer yes');
    // On a terminal, the web server refusing its configuration keeps the record open.
    rerunMode(w);
    useOperator(w);
    w.configtestFails = () => true;
    w.err.length = 0;
    expect(await init(w, ['test', '--resume'])).toBe(EXIT.REFUSED);
    expect(w.err.join('\n')).toContain('the web server refuses its configuration as it stands');
    w.configtestFails = () => false;
    rerunMode(w);
    expect(await init(w, ['test', '--resume'])).toBe(EXIT.OK);
    expect(w.out).toContain(`resume: [kept] ${vhostId(w)}: ${vhost} stays as it is (the web server accepted it)`);
    expect(w.host.body(vhost)).toBe(own);
    rerunMode(w);
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
  });

  test('a code tree swapped in by a run that died: --resume puts the previous tree back', async () => {
    const w = await converged();
    const dst = w.layout.agentDir;
    w.host.renameDir(dst, `${dst}.dedalo-init.prev`);
    w.host.seedFile(`${dst}/src/index.ts`, 'half-installed', 0o644);
    appendBegin(w, 'code.install', { src: `${SOURCE}/publication/host_agent`, dst, new: `${dst}.dedalo-init.new`, prev: `${dst}.dedalo-init.prev`, digest: 'f'.repeat(64) });
    // The operator starts install.sh again with --source (the installed tree is not one to run).
    sourceMode(w);
    expect(await init(w, ['test', ...sourceArgs(w), '--yes', '--resume'])).toBe(EXIT.OK);
    expect(w.out.some(line => line.startsWith('resume: [rolled_back] code.install'))).toBe(true);
    expect(w.host.body(`${dst}/src/index.ts`)).toBe('export {};\n');
  });
});

// RDA-798: `mkdir … (keystone_agent:keystone_agent 0750)` was judged a credential by init's own guard,
// the finished apply was called refused, and the code was taken back.
describe('an account whose name holds a credential word', () => {
  test('agent_user keystone_agent: the first run converges, every line printed', async () => {
    const decl = expectedDeclaration(NGINX_PROFILE, { agent_user: 'keystone_agent' });
    const w = makeWorld({ nginx: true, declaration: decl });
    w.host.seedDir(w.layout.host.nginxConfD);
    // The map's contributions are listed, as on a real host: apply reserves this instance's own file.
    const { observeHost } = w.world.provisionDeps;
    Object.assign(w.world.provisionDeps, { observeHost: (l: AgentLayout) => ({ ...observeHost(l, []), siblings: [], contributions: [] }) });
    useOperator(w);
    expect(await init(w, firstRun(w, { ...DRAFT, agent_user: 'keystone_agent' }))).toBe(EXIT.OK);
    const printed = [...w.out, ...w.err].join('\n');
    expect(printed).toContain('(keystone_agent:dedalo_pubhost ');
    expect(printed).not.toContain('withheld');
    expect(w.host.lstat(`${w.layout.agentDir}/src/index.ts`)?.type).toBe('file');
  });
});

describe('case 8: TOCTOU', () => {
  test('a vhost changed between the report and the act is never written', async () => {
    const w = makeWorld();
    const scripted = scriptedPrompter(operator(w));
    w.prompter = {
      ...scripted,
      confirm: async question => {
        w.host.seedFile(w.profile.vhost, `${w.host.body(w.profile.vhost)}# edited meanwhile\n`);
        return scripted.confirm(question);
      },
    };
    expect(await init(w, firstRun(w))).toBe(EXIT.FAILED);
    expect(w.err.join('\n')).toContain('changed since shown; re-run');
    expect(w.host.body(w.profile.vhost)).toEndWith('# edited meanwhile\n');
    expect(w.host.body(w.profile.vhost)).not.toContain(MARKER);
  });
});

describe('case 9: an aborted prompt writes nothing for that item', () => {
  test('the v2 password aborted: no v2.env, its item stays open, REFUSED', async () => {
    const w = makeWorld();
    const answers = operator(w);
    w.prompter = scriptedPrompter({ ...answers, secrets: { ...answers.secrets, [SECRET_PROMPTS.v2.password]: undefined as unknown as string } });
    expect(await init(w, firstRun(w))).toBe(EXIT.REFUSED);
    expect(w.host.lstat(join(w.layout.state.apis.v2.shared, 'v2.env'))).toBeNull();
    expect(journalText(w)).not.toContain('api_config.v2_env');
    expect(w.err.at(-2)).toContain(`write ${join(w.layout.state.apis.v2.shared, 'v2.env')}`);
  });

  test('a decision aborted: the vhost is not edited', async () => {
    const w = makeWorld();
    const answers = operator(w);
    w.prompter = scriptedPrompter({ ...answers, choices: { 'api_config.v1_db_transport': 'socket' } });
    const before = w.host.body(w.profile.vhost);
    expect(await init(w, firstRun(w))).toBe(EXIT.REFUSED);
    expect(w.host.body(w.profile.vhost)).toBe(before);
  });
});

describe('case 9b: a refused provision apply answered `manual` stops what depends on it', () => {
  // Measured on RHEL 10.2 (two-machine drill, 2026-10-09): a copy-mode media root whose parent
  // did not exist refused apply; `manual` was the only answer, and init then ran
  // api_config.v2_env anyway — it died on the missing state root (ENOENT), exit 4, the operator
  // told "a change failed" instead of "do this first".
  test('the dependents are not run, no journal entry, REFUSED naming them; the refusal reason is printed', async () => {
    const missing = '/srv/no_such_parent/media';
    const declaration = { ...expectedV2Only(PROFILES.el), media: { mode: 'copy' as const, root: missing } };
    const w = makeWorld({ os: 'el', declaration });
    w.host.entries.delete(missing);
    w.host.entries.delete(dirname(missing));
    const { apis: _apis, ...v2Draft } = DRAFT;
    useOperator(w);
    // The first run: the steps before apply run, apply is recomputed after them and refuses (by design).
    expect(await init(w, firstRun(w, { ...v2Draft, media: { mode: 'copy', root: missing } }))).toBe(EXIT.REFUSED);
    expect(w.err.join('\n')).toContain(`parent directory '${dirname(missing)}' of '${missing}' does not exist`);
    // The re-run (install.sh --kit again): apply is now a blocking refusal whose only answer is `manual`.
    // Answered EXPLICITLY (--decide): since P2 a manual-only decision is not asked, and init's own
    // manual answer stops the run before anything is done (the 'P2 in a whole run' gates); an
    // explicit `manual` keeps this contract — the independent changes run, the dependents do not.
    w.out.length = 0;
    w.err.length = 0;
    sourceMode(w);
    useOperator(w);
    const code = await init(w, firstRun(w, { ...v2Draft, media: { mode: 'copy', root: missing } }, ['--decide', 'provision.apply=manual']));
    expect(reportOf(w, 'provision.apply').join('\n')).toContain(`parent directory '${dirname(missing)}' of '${missing}' does not exist`);
    expect(w.err.filter(line => line.includes('[failed]'))).toEqual([]);
    expect(code).toBe(EXIT.REFUSED);
    expect(w.host.lstat(join(w.layout.state.apis.v2.shared, 'v2.env'))).toBeNull();
    expect(journalText(w)).not.toContain('api_config.v2_env');
    const refusal = w.err.at(-2) ?? '';
    expect(refusal).toContain(`not done: restart dedalo-publication-host-test; write ${join(w.layout.state.apis.v2.shared, 'v2.env')}`);
    expect(refusal).toContain(
      'they wait for provision apply is refused, which you chose to do by hand',
    );
    // Review C9 #7: the summary before acting names what the run WILL do — a change held back by
    // that blocking manual answer is not under "init will do" (it was, though the run then did not).
    const summaries = w.out.filter(line => /^provision init: (init will do|you decide|only you can do)/.test(line));
    expect(summaries.length).toBeGreaterThan(0);
    for (const line of summaries) {
      // "init will do: …" up to the next part (titles hold dots: a path, a domain).
      const willDo = line.startsWith('provision init: init will do: ') ? (line.slice('provision init: init will do: '.length).split(/\. (?:you decide|only you can do): /)[0] ?? '') : '';
      expect(willDo).not.toContain(`write ${join(w.layout.state.apis.v2.shared, 'v2.env')}`);
    }
    expect(summaries.some(line => line.includes('only you can do: provision apply is refused'))).toBe(true);
    // not vacuous: the summary does name what the run will do (the independent changes)
    expect(summaries.some(line => line.startsWith('provision init: init will do: '))).toBe(true);
  });
});

describe('case 10: a typed password never leaves the file it is written to', () => {
  test('not in out, err, the journal, any argv or any child environment', async () => {
    const w = makeWorld();
    useOperator(w);
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    const v2 = w.host.body(join(w.layout.state.apis.v2.shared, 'v2.env')) ?? '';
    expect(v2).toContain(`DB_PASSWORD='${PASSWORD}'`); // anti-vacuity: it was typed and written
    for (const secret of [PASSWORD, WEB_CODE]) {
      expect(w.out.join('\n')).not.toContain(secret);
      expect(w.err.join('\n')).not.toContain(secret);
      expect(journalText(w)).not.toContain(secret);
      expect(w.host.calls.join('\n')).not.toContain(secret);
      expect(JSON.stringify(w.host.pairCalls)).not.toContain(secret);
    }
  });
});

/* ── 11. the footgun guards ──────────────────────────────────────────────────────── */

describe('case 11: the footgun guards', () => {
  const cases: [string, (w: World) => void, string][] = [
    ['a bunfig.toml in the working directory', w => w.host.seedFile(`${STAGE}/bunfig.toml`, ''), "the working directory holds 'bunfig.toml'"],
    ['an .env file in the working directory', w => w.host.seedFile(`${STAGE}/.env.local`, ''), "the working directory holds '.env.local'"],
    ['BUN_OPTIONS in the environment', w => w.proc.set('/proc/self/environ', 'PATH=/usr/bin\0BUN_OPTIONS=--preload x\0'), 'the environment holds BUN_OPTIONS'],
    ['Bun started without --no-install', w => w.proc.set('/proc/self/cmdline', (w.proc.get('/proc/self/cmdline') ?? '').replace('--no-install\0', '')), 'Bun was started without --no-install'],
    ['Bun started with -c instead of --config=', w => w.proc.set('/proc/self/cmdline', (w.proc.get('/proc/self/cmdline') ?? '').replace(`--config=${STAGE}`, `-c\0${STAGE}`)), `Bun was started without --config=${STAGE}/empty.bunfig.toml`],
    ['a sysadm_t root (SELinux)', w => {
      w.host.seedFile('/sys/fs/selinux/enforce', '1');
      w.proc.set('/proc/self/attr/current', 'staff_u:sysadm_r:sysadm_t:s0');
    }, "root's SELinux context is sysadm_t, not unconfined_t"],
    ['not root', w => Object.assign(w.world, { euid: () => 1000 }), 'init runs as root (this process runs as uid 1000)'],
    ['code a non-root account can write', w => Object.assign(w.host.entries.get(STAGE) as object, { mode: 0o777 }), `the working directory '${STAGE}' is`],
  ];
  for (const [name, arrange, says] of cases) {
    test(`${name} → REFUSED, nothing done`, async () => {
      const w = makeWorld();
      useOperator(w);
      arrange(w);
      expect(await init(w, firstRun(w))).toBe(EXIT.REFUSED);
      expect(w.err.some(line => line.includes(says) && line.endsWith('start init through deploy/install.sh'))).toBe(true);
      expect(hostMutations(w)).toEqual([]);
      expect(w.host.lockIo.calls).toEqual([]);
    });
  }

  test('the guards pass on the world install.sh builds', () => {
    expect(footgunProblems(makeWorld().world)).toEqual([]);
  });
});

/* ── 12-14. shared code, an alias-only vhost, a home on NFS ──────────────────────── */

/** The sibling 'other''s accounts, as its own install made them: its provision apply can converge. */
function seedSiblingAccounts(w: World): void {
  const ids: [string, number][] = [['other_agent', 1901], ['other_v1', 1902], ['other_v2', 1903]];
  for (const [name, id] of ids) {
    w.host.users.set(name, id);
    w.host.groups.set(name, id);
    w.host.accountGroups.set(name, { primary: id, all: [id] });
  }
  w.host.seedDir('/srv/other_media');
}

/**
 * G3-R6-publication#1-1: the services run ROOT'S copy of the code and of Bun (RCZ-057), which only
 * provision apply refreshes. The plan of a converged host is empty over the old bytes, so an upgrade that changes
 * no rendered file replaced agent_dir, restarted the old copy and answered "converged".
 */
describe('case 11b: a guided upgrade of a converged host reaches the copy the services run', () => {
  /** The world with root's runtime copy observed and written (the shared fake host leaves it unobserved). */
  function withRuntimeCopy(w: World): World {
    const { host } = w;
    const sha = (path: string): { path: string; sha256: string } => ({ path, sha256: new Bun.CryptoHasher('sha256').update(host.body(path) ?? '').digest('hex') });
    const observe = (l: AgentLayout, base: HostState): HostState => {
      const tree = (base.agentTree?.paths ?? []).map(path => ({ rel: path === l.agentDir ? '' : path.slice(l.agentDir.length + 1), type: host.entries.get(path)?.type ?? ('other' as const) }));
      const set = runtimeFileSet(tree, rel => host.body(join(l.agentDir, rel)) ?? null);
      const active = host.entries.get(l.agentRuntimeDir)?.link ?? null;
      const serving = active === null ? null : join(l.agentRuntimeRoot, active);
      const hashes = [...set.files.map(rel => ({ ...sha(join(l.agentDir, rel)), path: rel })), { ...sha(l.bunBin), path: 'bun' }];
      return {
        ...base,
        agentRuntime: {
          installed: serving === null ? null : (host.body(join(serving, 'VERSION')) ?? null),
          active,
          linkProblem: null,
          entries: [...host.entries].filter(([path]) => dirname(path) === l.agentRuntimeRoot).map(([path, entry]) => ({ name: basename(path), type: entry.type })),
          files: set.files,
          problems: set.problems,
          ownDigest: digestOfFileHashes(hashes),
          bunCurrent: serving === null ? null : host.body(join(serving, 'bun')) === host.body(l.bunBin),
        },
      };
    };
    Object.assign(host, {
      installFile: (from: string, to: string, mode: number): string => {
        host.seedFile(to, host.body(from) as string, mode);
        return sha(from).sha256;
      },
      switchLink: (link: string, target: string): void => host.seedLink(link, target, join(dirname(link), target)),
    });
    const world = w.world as { -readonly [K in keyof InitWorld]: InitWorld[K] };
    const inner = world.observeHost;
    world.observeHost = l => observe(l, inner(l));
    world.provisionDeps = { ...world.provisionDeps, observeHost: l => observe(l, inner(l)) };
    return w;
  }
  const runtime = (w: World, file: string): string | null => {
    const active = w.host.entries.get(w.layout.agentRuntimeDir)?.link ?? 'none';
    return w.host.body(join(w.layout.agentRuntimeRoot, active, file)) ?? null;
  };
  async function settled(): Promise<World> {
    const w = withRuntimeCopy(makeWorld());
    useOperator(w);
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    rerunMode(w);
    expect(await init(w, ['test', '--dry-run'])).toBe(EXIT.OK); // converged
    w.out.length = 0;
    w.host.calls.length = 0;
    return w;
  }

  test('new agent code, the same templates: the runtime copy is the new code, the agent restarted on it', async () => {
    const w = await settled();
    expect(runtime(w, 'src/index.ts')).toBe('export {};\n');
    sourceMode(w);
    w.host.seedFile(`${SOURCE}/publication/host_agent/src/index.ts`, 'export const next = 2;\n');
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(listOf(w, 'provision.apply')).toBe(2);
    expect(runtime(w, 'src/index.ts')).toBe('export const next = 2;\n');
    expect(w.host.calls).toContain(`restart ${w.layout.agentUnitName}`);
    rerunMode(w);
    expect(await init(w, ['test', '--dry-run'])).toBe(EXIT.OK);
  });

  test('a new Bun alone: the runtime copy is the new binary', async () => {
    const w = await settled();
    const pinned = w.host.body(w.layout.bunBin) as string;
    // The host as an older release left it: its Bun, and root's copy of that Bun under its own digest.
    const served = w.host.entries.get(w.layout.agentRuntimeDir)?.link as string;
    w.host.seedFile(w.layout.bunBin, 'AN OLDER BUN', 0o755);
    const older = w.world.observeHost(w.layout).agentRuntime?.ownDigest as string; // so today's plan is empty
    for (const path of [...w.host.entries.keys()].filter(key => key.startsWith(join(w.layout.agentRuntimeRoot, served)))) w.host.entries.delete(path);
    w.host.seedFile(join(w.layout.agentRuntimeRoot, older, 'bun'), 'AN OLDER BUN', 0o755);
    w.host.seedFile(join(w.layout.agentRuntimeRoot, older, 'VERSION'), renderAgentRuntimeVersion(older, 'test'), 0o644);
    w.host.seedLink(w.layout.agentRuntimeDir, older, join(w.layout.agentRuntimeRoot, older));
    w.host.bunVersions.get = path => (w.host.body(path) === 'AN OLDER BUN' ? '1.0.0' : PIN); // by its bytes, not its path
    sourceMode(w);
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(listOf(w, 'bun.install')).toBe(2);
    expect(listOf(w, 'provision.apply')).toBe(2);
    expect(runtime(w, 'bun')).toBe(pinned);
  });

  describe('case 12a: a shared Bun replaced, and the run stops before the sibling is applied (RDA-1664)', () => {
    const system = { agent_dir: '/opt/dedalo_publication_host/host_agent', state_root: '/srv/dedalo_publication_host/test', bun_bin: '/opt/dedalo_publication_host/bun/bin/bun' };
    const draft: DraftDeclaration = { ...DRAFT, layout: 'system' };
    /** Two converged instances, then the host as an older release left it: its Bun, and both root copies of it. */
    async function olderBun(): Promise<{ w: World; siblingBun: () => string | null }> {
      const w = withRuntimeCopy(makeWorld({ declaration: expectedDeclaration(PROFILES.debian, system) }));
      w.host.addSibling({
        instance: 'other',
        listen: { kind: 'unix' },
        agent_user: 'other_agent',
        engine_group: 'dedalo',
        agent_dir: system.agent_dir,
        web: { server: 'apache', unit: 'apache2' },
        v1: { user: 'other_v1' },
        state_root: '/srv/dedalo_publication_host/other',
        media: { mode: 'copy', root: '/srv/other_media' },
        php_bin: '/usr/bin/php8.4',
        bun_bin: system.bun_bin,
        v2: { unit: 'dedalo-publication-api-v2-other', user: 'other_v2', group: 'other_v2', health_url: 'http://localhost/health' },
      });
      seedSiblingAccounts(w);
      useOperator(w, { 'declaration.shared_code': 'act' });
      expect(await init(w, firstRun(w, draft))).toBe(EXIT.OK);
      w.host.seedFile(system.bun_bin, 'AN OLDER BUN', 0o755);
      const older = w.world.observeHost(w.layout).agentRuntime?.ownDigest as string;
      const copies = ['test', 'other'].map(name => ({ name, root: join(dirname(w.layout.agentRuntimeRoot), name) }));
      for (const { name, root } of copies) {
        const served = w.host.entries.get(join(root, 'current'))?.link as string;
        for (const path of [...w.host.entries.keys()].filter(key => key.startsWith(join(root, served)))) w.host.entries.delete(path);
        w.host.seedFile(join(root, older, 'bun'), 'AN OLDER BUN', 0o755);
        w.host.seedFile(join(root, older, 'VERSION'), renderAgentRuntimeVersion(older, name), 0o644);
        w.host.seedLink(join(root, 'current'), older, join(root, older));
      }
      w.host.bunVersions.get = path => (w.host.body(path) === 'AN OLDER BUN' ? '1.0.0' : PIN);
      const siblingBun = () => {
        const root = join(dirname(w.layout.agentRuntimeRoot), 'other');
        return w.host.body(join(root, w.host.entries.get(join(root, 'current'))?.link ?? 'none', 'bun')) ?? null;
      };
      expect(siblingBun()).toBe('AN OLDER BUN');
      return { w, siblingBun };
    }
    const again = async (w: World, answer: string) => {
      sourceMode(w);
      w.out.length = 0;
      useOperator(w, { 'declaration.shared_code': answer });
      return await init(w, firstRun(w, draft));
    };

    test('the next run still asks about it, updates it, and the one after asks nothing', async () => {
      const { w, siblingBun } = await olderBun();
      // Run 1: the Bun goes in, then this instance's own apply fails: the sibling is never reached.
      w.host.failOn = 'restart dedalo-publication-host-test';
      expect(await again(w, 'act')).toBe(EXIT.FAILED);
      expect(w.host.body(system.bun_bin)).not.toBe('AN OLDER BUN');
      expect(siblingBun()).toBe('AN OLDER BUN');
      w.host.failOn = null;
      // Run 2: nothing shared changes in it, and the sibling still runs the old one.
      expect(await again(w, 'act')).toBe(EXIT.OK);
      expect(listOf(w, 'declaration.shared_code')).toBe(3);
      expect(reportOf(w, 'declaration.shared_code').length).toBeGreaterThan(0);
      expect(siblingBun()).toBe(w.host.body(system.bun_bin) as string);
      expect(await again(w, 'act')).toBe(EXIT.OK);
      expect(listOf(w, 'declaration.shared_code')).toBe(1);
    });

    test('the run died just after the Bun was in place: --resume asks about it too', async () => {
      const { w, siblingBun } = await olderBun();
      w.host.seedFile(system.bun_bin, 'THE NEW BUN', 0o755);
      appendBegin(w, 'bun.install', { pin: PIN, path: system.bun_bin, temps: [] });
      sourceMode(w);
      w.out.length = 0;
      useOperator(w, { 'declaration.shared_code': 'act' });
      expect(await init(w, [...firstRun(w, draft), '--resume'])).toBe(EXIT.OK);
      expect(listOf(w, 'declaration.shared_code')).toBe(3);
      expect(siblingBun()).toBe('THE NEW BUN');
    });

    test('answered "I update them myself": the question is settled, not asked for ever', async () => {
      const { w, siblingBun } = await olderBun();
      expect(await again(w, 'manual')).toBe(EXIT.OK);
      expect(siblingBun()).toBe('AN OLDER BUN');
      expect(await again(w, 'manual')).toBe(EXIT.OK);
      expect(listOf(w, 'declaration.shared_code')).toBe(1);
    });
  });
});

describe('case 12: a shared agent_dir (system layout) applies the sibling only on act', () => {
  const system = { agent_dir: '/opt/dedalo_publication_host/host_agent', state_root: '/srv/dedalo_publication_host/test', bun_bin: '/opt/dedalo_publication_host/bun/bin/bun' };
  function sharedWorld(): World {
    const w = makeWorld({ declaration: expectedDeclaration(PROFILES.debian, system) });
    w.host.addSibling({
      instance: 'other',
      listen: { kind: 'unix' },
      agent_user: 'other_agent',
      engine_group: 'dedalo',
      agent_dir: system.agent_dir,
      web: { server: 'apache', unit: 'apache2' },
      v1: { user: 'other_v1' },
      state_root: '/srv/dedalo_publication_host/other',
      media: { mode: 'copy', root: '/srv/other_media' },
      php_bin: '/usr/bin/php8.4',
      bun_bin: system.bun_bin,
      v2: { unit: 'dedalo-publication-api-v2-other', user: 'other_v2', group: 'other_v2', health_url: 'http://localhost/health' },
    });
    seedSiblingAccounts(w);
    return w;
  }
  const draft: DraftDeclaration = { ...DRAFT, layout: 'system' };
  for (const [answer, restarts] of [['act', true], ['manual', false]] as const) {
    test(`declaration.shared_code=${answer}`, async () => {
      const w = sharedWorld();
      useOperator(w, { 'declaration.shared_code': answer });
      const code = await init(w, firstRun(w, draft));
      expect(code).toBe(EXIT.OK);
      expect(reportOf(w, 'declaration.shared_code').length).toBeGreaterThan(0);
      // act: the sibling's OWN provision apply runs (its runtime copy rebuilt from the new code, its
      // agent (re)started by that apply), never a bare restart of its old copy (owner ruling 2026-12-17).
      expect(w.host.calls.includes('rename /etc/dedalo_publication_host/other/provisioned.json')).toBe(restarts);
      expect(w.host.calls.includes('restart dedalo-publication-host-other')).toBe(false);
      expect(w.host.calls).toContain('restart dedalo-publication-host-test');
    });
  }

  // RDA-437: the question was asked at every run of a converged host (so `--yes` always ended refused), and
  // `act` applied the sibling and restarted this instance for nothing.
  for (const answer of ['act', 'manual'] as const) {
    test(`a second run on a converged host asks nothing and touches nothing (first answered ${answer})`, async () => {
      const w = sharedWorld();
      useOperator(w, { 'declaration.shared_code': answer });
      expect(await init(w, firstRun(w, draft))).toBe(EXIT.OK);
      const before = hostMutations(w).length;
      w.out.length = 0;
      sourceMode(w); // the kit again, the same code and Bun
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, [...firstRun(w, draft), '--yes'])).toBe(EXIT.OK);
      expect(listOf(w, 'declaration.shared_code')).toBe(1);
      expect(hostMutations(w).slice(before).filter(call => /^restart|other/.test(call))).toEqual([]);
    });
  }

  // RDA-508: a run killed between the swap and the restart leaves `.dedalo-init.prev`; the next run found the
  // code right, never removed it, and the next version could not be installed.
  test('a run killed after the code swap: the next run restarts, clears the previous copy, and the next version installs', async () => {
    const w = sharedWorld();
    useOperator(w, { 'declaration.shared_code': 'act' });
    expect(await init(w, firstRun(w, draft))).toBe(EXIT.OK);
    const prev = `${system.agent_dir}.dedalo-init.prev`;
    w.host.seedDir(prev);
    w.host.seedFile(join(prev, 'old.ts'), 'old');
    const restarts = () => w.host.calls.filter(call => call === 'restart dedalo-publication-host-test').length;
    const before = restarts();
    sourceMode(w);
    useOperator(w, { 'declaration.shared_code': 'act' });
    expect(await init(w, firstRun(w, draft))).toBe(EXIT.OK);
    expect(restarts()).toBe(before + 1);
    expect(w.host.lstat(prev)).toBeNull();
  });
});

describe('case 12b: a restart that fails restores the shared code and re-applies every instance on it (owner ruling 2026-12-17, Q7)', () => {
  test("this instance's apply and the sibling's run after the restore, the sibling's under its own lock and declaration", async () => {
    const system = { agent_dir: '/opt/dedalo_publication_host/host_agent', state_root: '/srv/dedalo_publication_host/test', bun_bin: '/opt/dedalo_publication_host/bun/bin/bun' };
    const w = makeWorld({ declaration: expectedDeclaration(PROFILES.debian, system) });
    w.host.addSibling({
      instance: 'other',
      listen: { kind: 'unix' },
      agent_user: 'other_agent',
      engine_group: 'dedalo',
      agent_dir: system.agent_dir,
      web: { server: 'apache', unit: 'apache2' },
      v1: { user: 'other_v1' },
      state_root: '/srv/dedalo_publication_host/other',
      media: { mode: 'copy', root: '/srv/other_media' },
      php_bin: '/usr/bin/php8.4',
      bun_bin: system.bun_bin,
      v2: { unit: 'dedalo-publication-api-v2-other', user: 'other_v2', group: 'other_v2', health_url: 'http://localhost/health' },
    });
    seedSiblingAccounts(w);
    // The tree being replaced is one this version's apply can serve (RDA-818 covers the one that is not).
    for (const file of [...AUDIT_ROTATOR_FILES, ...RULES_APPLIER_FILES]) w.host.seedFile(join(system.agent_dir, file), 'code');
    useOperator(w, { 'declaration.shared_code': 'act' });
    w.host.restartFails.add('dedalo-publication-host-test');
    expect(await init(w, firstRun(w, { ...DRAFT, layout: 'system' }))).toBe(EXIT.FAILED);
    const printed = [...w.out, ...w.err].join('\n');
    expect(printed).toContain('provision apply test after the restore: its runtime copy matches the restored code');
    // The sibling's apply ran on the new code before the restart, and again on the restored code.
    expect(printed.match(/apply: provision: instance 'other' /g)?.length).toBe(2);
    expect(printed).toContain('provision apply other after the restore: its runtime copy matches the restored code');
  });
});

describe('case 13: an alias-only vhost match', () => {
  test('is a blocking decision: nothing is done', async () => {
    const w = makeWorld();
    w.serverLine = 'other.org';
    w.host.seedFile(w.profile.vhost, '<VirtualHost *:443>\n  ServerName other.org\n  ServerAlias example.org\n  SSLEngine on\n</VirtualHost>\n');
    expect(await init(w, firstRun(w, DRAFT, ['--yes']))).toBe(EXIT.REFUSED);
    expect(listOf(w, 'declaration.vhost')).toBe(3); // no terminal: manual-only stays an open decision (--yes resolves none; review lane A)
    expect(reportOf(w, 'declaration.vhost')[0]).toContain(
      '(nothing is changed until this is settled',
    );
    expect(w.err[0]).toContain(
      'need your decision before anything is done: the vhost that serves example.org',
    );
    expect(w.err.join('\n')).toContain('--decide declaration.vhost=manual');
    expect(hostMutations(w)).toEqual([]);
  });
});

describe('case 13b: PHP-FPM refuses its own configuration (an earlier run left our pool, its directory gone)', () => {
  test('a blocking item with the directory to create, never "FAILED: init observe"; nothing is done', async () => {
    const w = makeWorld();
    const chdir = '/home/example.org/dedalo/publication_api/v1';
    w.host.outputs.set(`fpm -tt ${w.profile.fpm.bin}`, {
      code: 78,
      stdout: '',
      stderr: `[28-Nov-2026 10:00:00] ERROR: [pool dedalo_test_v1] the chdir path '${chdir}' does not exist or is not a directory\n[28-Nov-2026 10:00:00] ERROR: failed to post process the configuration\n[28-Nov-2026 10:00:00] ERROR: FPM initialization failed\n`,
    });
    expect(await init(w, firstRun(w, DRAFT, ['--yes']))).toBe(EXIT.REFUSED);
    expect(w.err.join('\n')).not.toContain('FAILED: init observe');
    const report = reportOf(w, 'host.fpm_config_test').join('\n');
    expect(report).toContain('(nothing is changed until this is settled');
    expect(report).toContain(`install -d -o root -g root -m 0755 ${chdir}`);
    expect(report).toContain("THIS instance's own v1 pool");
    expect(hostMutations(w)).toEqual([]);
  });
});

describe('case 14: a home on nfs4', () => {
  test('declaration.layout offers system and manual only; system yields the system paths and no home.root', async () => {
    const w = makeWorld();
    w.host.mounts.push({ mountPoint: '/home', fsType: 'nfs4', readOnly: false, noexec: false, seclabel: false, context: null });
    const draft: DraftDeclaration = { ...DRAFT, layout: undefined };
    expect(await init(w, firstRun(w, draft, ['--dry-run']))).toBe(EXIT.DRIFT);
    const layoutItem = reportOf(w, 'declaration.layout');
    expect(layoutItem.filter((line) => /^ {6}\d\) /.test(line))).toHaveLength(2);
    expect(layoutItem.join('\n')).toContain('--decide declaration.layout=<system | manual>');
    expect(layoutItem.join('\n')).toContain('nfs4');
    w.out.length = 0;
    expect(await init(w, firstRun(w, draft, ['--dry-run', '--decide', 'declaration.layout=system']))).toBe(EXIT.DRIFT);
    expect(w.out.join('\n')).toContain('state_root = /srv/dedalo_publication_host/test');
    expect(reportOf(w, 'home.root')).toEqual([]);
  });
});

/* ── 15. EL enforcing ────────────────────────────────────────────────────────────── */

describe('case 15: EL with SELinux enforcing', () => {
  test('the registered rules are exactly the S9 table for this layout', async () => {
    const w = await converged('el');
    const expected = selinuxRules(w.layout, DEFAULT_RULE_FACTS)
      .map(rule => `${rule.fileType} ${rule.type} ${rule.spec}`)
      .sort();
    expect(w.host.fcontext.map(rule => `${rule.ftype} ${rule.type} ${rule.spec}`).sort()).toEqual(expected);
    expect([...w.host.localPorts]).toEqual([]); // RCZ-049: v2 holds no port to label
  });

  test('an operator rule on one of our specs with another type is a blocking decision', async () => {
    const w = await converged('el');
    const rule = w.host.fcontext.find(row => row.spec.endsWith('/publication_api/v1(/.*)?'));
    if (rule === undefined) throw new Error('fixture: no v1 rule');
    rule.type = 'httpd_sys_rw_content_t';
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.REFUSED);
    expect(listOf(w, 'provision.apply')).toBe(4); // manual-only: "needs your action" (P2)
    expect(reportOf(w, 'provision.apply').join('\n')).toContain('semanage fcontext -l -C');
  });

  test('RCZ-049: a port the policy types otherwise is no concern of v2 any more: no v2 port item', async () => {
    const w = makeWorld({ os: 'el' });
    w.host.portTypes.set(3100, 'mysqld_port_t');
    expect(await init(w, firstRun(w, DRAFT, ['--dry-run']))).toBe(EXIT.DRIFT);
    expect(reportOf(w, 'declaration.v2_port')).toEqual([]);
  });
});

describe('case 15b: EL 10 as the RHEL 10.2 drill VM measured it (captured/rhel10_drill_vm)', () => {
  const props = (name: string) =>
    Object.fromEntries(
      fixture(`captured/rhel10_drill_vm/${name}`)
        .split('\n')
        .filter(line => line.includes('='))
        .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );

  test('httpd ProtectHome=read-only + ProtectSystem=yes, polkit.service sandboxed, rules.d root:polkitd 0750: the home layout converges', async () => {
    const w = makeWorld({ os: 'el', el10: true });
    const httpd = props('show_web_default.txt');
    expect(httpd).toMatchObject({ ProtectHome: 'read-only', ProtectSystem: 'yes', DropInPaths: '/etc/systemd/system/httpd.service.d/php-fpm.conf' });
    w.host.unitProps.set('httpd', httpd);
    const polkit = props('show_polkit.txt');
    expect(polkit).toMatchObject({ User: 'polkitd', ProtectHome: 'yes', ProtectSystem: 'strict', UnitFileState: 'static' });
    w.host.unitProps.set('polkit', polkit);
    // The package's rules directory (measured: `root:polkitd 750 /etc/polkit-1/rules.d`).
    const rulesD = fixture('captured/rhel10_drill_vm/polkit_rules_d.txt').split('\n').find(line => line.endsWith(' /etc/polkit-1/rules.d'));
    expect(rulesD).toBe('root:polkitd 750 /etc/polkit-1/rules.d');
    w.host.users.set('polkitd', 994);
    w.host.groups.set('polkitd', 994);
    Object.assign(w.host.entries.get(dirname(w.layout.polkitPath)) as object, { uid: 0, gid: 994, mode: 0o750 });
    useOperator(w);
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(listOf(w, 'host.unit_sandbox')).toBe(1);
    expect(reportOf(w, 'host.unit_sandbox').join('\n')).toContain('no unit sandbox hides the declared paths');
    expect(listOf(w, 'host.polkit')).toBe(1);
    expect(w.host.body(w.layout.polkitPath)).toBeDefined();
  });
});

/* ── 16. the locks ───────────────────────────────────────────────────────────────── */

describe('case 16: the instance lock', () => {
  const lockPath = instanceLockPath(INIT, 'test');

  test('held by a running apply: init waits, then REFUSED naming it', async () => {
    const w = makeWorld();
    useOperator(w);
    const started = w.host.lockIo.clock;
    w.host.lockIo.holders.push({ path: lockPath, mode: 'ex', pid: 777, untilMs: Number.POSITIVE_INFINITY });
    w.host.lockIo.records.set(`${lockPath}.owner`, JSON.stringify({ pid: 777, verb: 'apply', started: '2026-10-08T11:59:00Z' }));
    expect(await init(w, firstRun(w))).toBe(EXIT.REFUSED);
    expect(w.err[0]).toBe("provision init: instance 'test' is locked by apply pid 777 since 2026-10-08T11:59:00Z; wait or check that process");
    expect(w.host.lockIo.clock - started).toBeGreaterThanOrEqual(5000);
    expect(hostMutations(w)).toEqual([]);
  });

  test("init's in-process apply runs under init's own lock: it is opened once, never waited on", async () => {
    const w = makeWorld();
    useOperator(w);
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(instanceLockOpens(w)).toBe(1);
    expect(w.host.lockIo.heldBySelf(lockPath)).toBeNull(); // released at the end
  });

  test('check during init ends 5 (BUSY); two checks run together', async () => {
    const w = await converged();
    const check = () => run(['check', 'test'], { deps: w.world.provisionDeps, out: line => w.out.push(line), err: line => w.err.push(line) });
    w.host.lockIo.holders.push({ path: lockPath, mode: 'ex', pid: 778, untilMs: w.host.lockIo.clock + 60_000 });
    expect(check()).toBe(EXIT.BUSY);
    w.host.lockIo.holders.splice(0, 1, { path: lockPath, mode: 'sh', pid: 779, untilMs: Number.POSITIVE_INFINITY });
    expect(check()).toBe(EXIT.OK);
  });
});

/* ── 17. the nginx hand map ──────────────────────────────────────────────────────── */

describe("case 17: an nginx host with the guide's hand map and loaded media includes", () => {
  const pins = NGINX_MAP_PINS.at(-1) as (typeof NGINX_MAP_PINS)[number];
  const handMap = renderHostMap([{ hash: 'c'.repeat(64), envelope: envelopePcre('media', 'image'), pinsId: pins.id }]).text;
  const mapId = `web.nginx_manual_map.${sha(HAND_MAP).slice(0, 8)}`;
  function nginxWorld(): World {
    const w = makeWorld({ nginx: true });
    w.host.seedFile(HAND_MAP, handMap);
    useOperator(w, { [mapId]: 'act' });
    return w;
  }
  const live = (w: World) => join(w.layout.host.nginxMapDir, 'dedalo_media_map.nginx.conf');

  test('act: the seed converges in ONE configtest and ONE reload; the hand map is gone, the live map is its canonical copy', async () => {
    const w = nginxWorld();
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(w.host.body(HAND_MAP)).toBeUndefined();
    expect(w.host.body(live(w))).toBe(handMap);
    expect(w.host.body(join(w.layout.host.nginxContribDir, '_seed.json'))).toBeDefined();
    const calls = w.host.calls;
    const start = calls.indexOf(`writeBytesAtomic ${live(w)}`);
    const end = calls.indexOf('reload nginx', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(calls.slice(start, end + 1).filter(call => call === 'configtest nginx')).toHaveLength(1);
    // The second run sees no hand map and nothing to do.
    rerunMode(w);
    w.out.length = 0;
    w.prompter = scriptedPrompter({ interactive: false });
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
    expect(reportOf(w, mapId)).toEqual([]);
  });

  test('a failing configtest restores the hand map and removes the seed', async () => {
    const w = nginxWorld();
    w.configtestFails = host => host.body(live(w)) !== undefined;
    expect(await init(w, firstRun(w))).toBe(EXIT.FAILED);
    expect(w.host.body(HAND_MAP)).toBe(handMap);
    expect(w.host.body(live(w))).toBeUndefined();
    expect(w.host.body(join(w.layout.host.nginxContribDir, '_seed.json'))).toBeUndefined();
    expect(w.err.join('\n')).toContain(mapId);
  });
});

describe('case 17b: apache2 and nginx both installed (measured: Ubuntu 24.04 keeps a stopped, disabled apache2 loaded)', () => {
  /** The nginx host with apache2 installed beside it: listed loaded, running or not. */
  function bothWorld(apacheRunning: boolean): World {
    const w = makeWorld({ nginx: true });
    w.host.candidateUnits.push('apache2.service');
    if (!apacheRunning) w.host.listedInactive.add('apache2.service');
    w.host.seedFile('/usr/sbin/apache2ctl', '', 0o755);
    w.host.seedDir('/etc/nginx/conf.d');
    return w;
  }
  const declared = (w: World) => JSON.parse(w.host.body(`/etc/dedalo_publication_host/test.json`) ?? '{}') as { web?: { server?: string; unit?: string } };

  test('the one that runs is proposed and observed: host.web defaults to nginx, its vhost is found, the run converges on nginx', async () => {
    const w = bothWorld(false);
    // The operator types the default, as the pty does (an unanswered decision stays open: REFUSED).
    useOperator(w, { 'host.web': 'nginx' });
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(w.out.join('\n')).toMatch(/both apache and nginx are installed/);
    expect(w.out.some((line) => /^ {6}\d\) nginx \(recommended\)$/.test(line))).toBe(true);
    expect(declared(w).web).toMatchObject({ server: 'nginx', unit: 'nginx' });
  });

  // C11 review #1 (regression from 369d2fea22): a prerequisite stop pointed at "their commands
  // above, under needs your action", but the report was printed BEFORE the answers: host.web=nginx
  // brought host.web_version (nginx below its floor) afterwards, and its command was printed nowhere.
  test('C11 review #1: a prerequisite an answer brought (nginx below its floor) is printed at the stop, with its command', async () => {
    const w = bothWorld(true);
    w.host.outputs.set(`web -v ${w.profile.dumpBin}`, { code: 0, stdout: '', stderr: 'nginx version: nginx/1.12.2\n' });
    useOperator(w, { 'host.web': 'nginx' });
    expect(await init(w, firstRun(w))).toBe(EXIT.REFUSED);
    const reportEnd = w.out.findIndex(line => line.startsWith('provision init: ') && !line.startsWith('provision init: with your answers'));
    // not in the report printed before the answer (there, the same item said apache's version was unread)…
    expect(w.out.slice(0, reportEnd).some(line => line.includes('nginx 1.12.2 is below'))).toBe(false);
    expect(w.out.slice(0, reportEnd).some(line => line.includes('the apache version could not be read'))).toBe(true);
    // …so the stop prints it, with its command, once; and the refusal names it, the re-run once
    const all = [...w.out, ...w.err];
    expect(all.filter(line => line === '      $ apt install nginx')).toHaveLength(1);
    expect(all.some(line => line.includes('nginx 1.12.2 is below 1.14'))).toBe(true);
    expect(w.err.find(line => line.includes('these need your action before anything is done: '))).toBe(`provision init: these need your action before anything is done: web server version — ${PREREQUISITE_STOP_TAIL}`);
    expect(all.filter(line => line.startsWith('then re-run: '))).toHaveLength(1);
  });

  test('both running: the answer to host.web is OBSERVED again (its vhost, its binaries), not only declared', async () => {
    const w = bothWorld(true);
    useOperator(w, { 'host.web': 'nginx' });
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(declared(w).web).toMatchObject({ server: 'nginx', unit: 'nginx' });
  });

  test('--decide host.web=nginx without a terminal observes nginx from the start', async () => {
    const w = bothWorld(true);
    w.prompter = scriptedPrompter({ interactive: false });
    expect(await init(w, [...firstRun(w), '--yes', '--decide', 'host.web=nginx', '--decide', `${vhostId(w)}=act`])).not.toBe(EXIT.USAGE);
    expect(reportOf(w, vhostId(w)).length).toBeGreaterThan(0);
  });
});

/* ── 18-20. hardened hosts, an EL 8 host, home.root's facts ───────────────────── */

describe('case 18: hardened hosts', () => {
  test('a noexec home: only the system layout is offered', async () => {
    const w = makeWorld();
    w.host.mounts.push({ mountPoint: '/home', fsType: 'ext4', readOnly: false, noexec: true, seclabel: false, context: null });
    expect(await init(w, firstRun(w, { ...DRAFT, layout: undefined }, ['--dry-run']))).toBe(EXIT.DRIFT);
    expect(reportOf(w, 'declaration.layout').join('\n')).toContain('noexec');
    expect(reportOf(w, 'declaration.layout').some(line => line.trim().startsWith('home:'))).toBe(false);
  });

  test('a noexec /opt under the system layout: host.noexec blocks', async () => {
    const w = makeWorld();
    w.host.mounts.push({ mountPoint: '/opt', fsType: 'ext4', readOnly: false, noexec: true, seclabel: false, context: null });
    expect(await init(w, firstRun(w, { ...DRAFT, layout: 'system' }, ['--yes']))).toBe(EXIT.REFUSED);
    expect(listOf(w, 'host.noexec')).toBe(3); // no terminal: manual-only stays an open decision (--yes resolves none; review lane A)
    expect(reportOf(w, 'host.noexec')[0]).toContain('(nothing is changed until this is settled');
    expect(hostMutations(w)).toEqual([]);
  });

  /** fapolicyd installed (its CLI a real file), running, with its rules.d; `conf`: the rest of fapolicyd.conf. */
  function withFapolicyd(w: World, conf = 'trust = rpmdb,file\nintegrity = sha256\n'): void {
    w.host.fapolicydActive = true;
    w.host.fapolicydDaemon.active = true;
    w.host.seedFile('/usr/sbin/fapolicyd-cli', '', 0o755);
    w.host.seedFile('/etc/fapolicyd/fapolicyd.conf', `permissive = 0\n${conf}allow_filesystem_mark = 0\n`);
    w.host.seedDir('/etc/fapolicyd/rules.d');
  }
  const RULES_FILE = '/etc/fapolicyd/rules.d/40-dedalo-pubhost-test.rules';

  test('fapolicyd installed and running: host.fapolicyd is RIGHT (nothing by hand) — the converge writes the ONE rule file (the Bun directory, the agent code, the releases: by directory) and has fapolicyd read it BEFORE the agent starts; nothing enters the trust database (C7 S4)', async () => {
    const w = makeWorld();
    withFapolicyd(w);
    useOperator(w);
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(listOf(w, 'host.fapolicyd')).toBe(1);
    expect(listOf(w, 'host.fapolicyd_mounts')).toBe(1);
    expect(reportOf(w, 'host.fapolicyd').join('\n')).toContain(`nothing to run by hand: provision apply writes ${RULES_FILE}`);
    const layout = derive(expectedDeclaration(w.profile), { fapolicyd: true });
    const rules = (w.host.body(RULES_FILE) ?? '').split('\n').filter(line => line.startsWith('allow '));
    expect(rules).toContain(`allow perm=execute all : dir=${dirname(layout.bunBin)}/`);
    expect(rules).toContain(`allow perm=open dir=${dirname(layout.bunBin)}/ : dir=${layout.agentDir}/`);
    expect(rules).toContain(`allow perm=open dir=${dirname(layout.bunBin)}/ : dir=${layout.state.root}/`);
    expect(rules).toContain(`allow perm=open all : path=${layout.polkitPath}`);
    // The retired design leaves no trace on a fresh host: no trust file, no oneshot, no grant, no update.
    expect([...w.host.entries.keys()].filter(path => path.startsWith('/etc/fapolicyd/trust.d'))).toEqual([]);
    expect(w.host.body('/etc/systemd/system/dedalo-pubhost-trust-test.service')).toBeUndefined();
    expect(w.host.body(layout.polkitPath)).not.toContain('dedalo-pubhost-trust');
    expect(w.host.calls).not.toContain('fapolicyd-cli --update');
    const load = w.host.calls.indexOf('fagenrules --load');
    expect(load).toBeGreaterThan(-1);
    const start = w.host.calls.findIndex(call => call.startsWith(`start ${layout.agentUnitName}`) || call.startsWith(`restart ${layout.agentUnitName}`));
    expect(start).toBeGreaterThan(load);
  });

  // Review 5efca2cddb..1f2927897d #1/#5: the run-level wiring of the C8 S4 F1 fix (bun.install's
  // fapolicyd port, bunAdmitDoor) had no gate — only its leaves were driven, with a faked door.
  // Here the fake daemon DENIES any Bun no rule it has read admits, as RHEL 10.2's defaults do.
  describe('bun.install under a running fapolicyd that denies an unadmitted Bun (C8 S4 F1)', () => {
    const INIT_RULES = '/etc/fapolicyd/rules.d/40-dedalo-pubhost-init-test.rules';
    function denying(active: boolean): World {
      const w = makeWorld();
      withFapolicyd(w);
      w.host.fapolicydDeniesUnadmitted = true;
      w.host.entries.delete(w.layout.bunBin); // no Bun installed yet: bun.install runs
      useOperator(w);
      w.host.fapolicydDaemon.active = active;
      return w;
    }

    test('converges: the init rule file is written and READ (the reload: fagenrules --load, NO restart — C11 S4 F1) before the extracted Bun first runs, and names dirname(bun_bin) execute-only', async () => {
      const w = denying(true);
      // What the daemon had READ of the init rule file when the extracted Bun first ran.
      let atRestart: string | undefined;
      const exec = w.world.exec;
      (w.world as { exec: InitWorld['exec'] }).exec = new Proxy(exec, {
        get(target, name: string) {
          const value = Reflect.get(target, name);
          if (name !== 'bunVersion' && name !== 'bunVersionProbe') return typeof value === 'function' ? value.bind(target) : value;
          return (bin: string) => {
            if (bin.endsWith('/bun_extract/bun')) atRestart ??= w.host.fapolicydDaemon.loaded.get(INIT_RULES);
            return (value as (bin: string) => ExecResult).call(target, bin);
          };
        },
      });
      expect(await init(w, firstRun(w))).toBe(EXIT.OK);
      const calls = w.host.calls;
      const unzip = calls.findIndex(call => call.startsWith('unzip '));
      const load = calls.findIndex((call, at) => at > unzip && call === 'fagenrules --load');
      const extractRun = calls.findIndex(call => call.startsWith('bun --version ') && call.endsWith('/bun_extract/bun'));
      expect(unzip).toBeGreaterThan(-1);
      expect(load).toBeGreaterThan(unzip);
      expect(extractRun).toBeGreaterThan(load);
      // fapolicyd never stopped: no restart anywhere in the run (its MainPID unchanged)
      expect(calls).not.toContain('systemctl try-restart fapolicyd');
      expect(w.out.join('\n')).toContain('and had fapolicyd read it without a restart (fagenrules --load)');
      const allows = (atRestart ?? '').split('\n').filter(line => line.startsWith('allow '));
      const binDir = `${dirname(w.layout.bunBin)}/`;
      expect(allows).toContain(`allow perm=execute all : dir=${binDir}`);
      expect(allows.some(line => line.startsWith(`allow perm=open dir=${binDir}`))).toBe(false);
      expect(calls).toContain(`bun --version ${w.layout.bunBin}`);
    });

    // C11 S4 F1: the real daemon rereads LATER than `fagenrules --load` returns — the run's wiring
    // must PROBE the outcome (the extracted Bun runs), never take the load's exit as proof. Here the
    // load of the bun.install rule file is read by the daemon only after a first, denied probe.
    test('the daemon reads the reload LATER: the extracted Bun is probed until it runs — still no restart, converges', async () => {
      const w = denying(true);
      const exec = w.host.fapolicydExec;
      let pending = false;
      Object.defineProperty(w.host, 'fapolicydExec', {
        configurable: true,
        get: () => ({
          ...exec,
          fapolicydRulesLoadBounded: () => {
            if (!pending && (w.host.body(INIT_RULES) ?? '').includes('/bun_extract/')) {
              pending = true; // signalled: read on the daemon's own time
              return { code: 0, stdout: '', stderr: '' };
            }
            return exec.fapolicydRulesLoadBounded();
          },
        }),
      });
      const probes: number[] = [];
      const inner = w.world.exec;
      (w.world as { exec: InitWorld['exec'] }).exec = new Proxy(inner, {
        get(target, name: string) {
          const value = Reflect.get(target, name);
          if (name !== 'bunVersionProbe') return typeof value === 'function' ? value.bind(target) : value;
          return (bin: string) => {
            const result = (value as (bin: string) => ExecResult).call(target, bin);
            if (bin.endsWith('/bun_extract/bun')) {
              probes.push(result.code);
              if (pending && result.code !== 0) {
                pending = false;
                exec.fapolicydRulesLoad(); // the daemon now reads what it was told to
              }
            }
            return result;
          };
        },
      });
      expect(await init(w, firstRun(w))).toBe(EXIT.OK);
      expect(probes[0]).not.toBe(0); // the first probe met the old rules
      expect(probes).toContain(0);
      expect(w.host.calls).not.toContain('systemctl try-restart fapolicyd');
    });

    // beta9 review of 8baab869cf #1: the wiring uses the BOUNDED doors (fagenrules --load and the
    // probe stop at FAPOLICYD_PROBE_TIMEOUT_MS), and a probe the bound stopped is NOT confirmed:
    // bun.install fails, the daemon is NOT restarted, nothing probes after it.
    test('a probe that does not answer within its bound: bun.install NOT confirmed, no restart, no probe after it', async () => {
      const w = denying(true);
      const order: string[] = [];
      const exec = w.host.fapolicydExec;
      Object.defineProperty(w.host, 'fapolicydExec', {
        configurable: true,
        get: () => ({
          ...exec,
          fapolicydRulesLoad: () => {
            order.push('load');
            return exec.fapolicydRulesLoad();
          },
          fapolicydRulesLoadBounded: () => {
            order.push('load bounded');
            return exec.fapolicydRulesLoadBounded();
          },
        }),
      });
      const probes: string[] = [];
      const inner = w.world.exec;
      (w.world as { exec: InitWorld['exec'] }).exec = new Proxy(inner, {
        get(target, name: string) {
          const value = Reflect.get(target, name);
          if (name !== 'bunVersionProbe' && name !== 'bunVersion') return typeof value === 'function' ? value.bind(target) : value;
          return (bin: string) => {
            if (!bin.endsWith('/bun_extract/bun')) return (value as (bin: string) => ExecResult).call(target, bin);
            probes.push(name);
            order.push(name);
            return { code: 124, stdout: '', stderr: 'timed out after 5000 ms' };
          };
        },
      });
      expect(await init(w, firstRun(w))).not.toBe(EXIT.OK);
      expect(probes).toEqual(['bunVersionProbe']);
      expect(w.host.calls).not.toContain('systemctl try-restart fapolicyd');
      expect(w.out.concat(w.err ?? []).join('\n')).toContain('is NOT confirmed: its --version did not answer within 5 s');
      // the reload before the probe was the bounded one (the withdrawal at the run's end is not this door)
      expect(order.slice(0, 2)).toEqual(['load bounded', 'bunVersionProbe']);
    });

    test('control: fapolicyd installed but not running at the step — no init rule written by the step, no restart', async () => {
      const w = denying(false);
      expect(await init(w, firstRun(w))).toBe(EXIT.OK);
      expect(w.host.calls.some(call => call.startsWith('bun --version ') && call.endsWith('/bun_extract/bun'))).toBe(true); // bun.install ran
      expect(w.host.calls).not.toContain('systemctl try-restart fapolicyd');
      expect(w.host.calls.filter(call => call.includes(INIT_RULES) && !call.startsWith('remove'))).toEqual([]);
    });
  });

  test('new agent code on a fapolicyd host: the rule names the DIRECTORY, so the new code runs with nothing rewritten and nothing loaded (it took a rewrite of every hash before: "EPERM reading …/src/index.ts", measured RHEL 10.2)', async () => {
    const w = makeWorld();
    withFapolicyd(w);
    useOperator(w);
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    const before = w.host.body(RULES_FILE);
    // install.sh --kit with the next release: the same draft, one agent file changed, nothing else drifts.
    w.out.length = 0;
    w.err.length = 0;
    sourceMode(w);
    w.host.seedFile(`${SOURCE}/publication/host_agent/src/index.ts`, 'export const next = 2;\n');
    w.host.calls.length = 0;
    useOperator(w);
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(listOf(w, 'code.install')).toBe(2);
    expect(w.host.body(RULES_FILE)).toBe(before as string);
    expect(w.host.calls.filter(call => call.startsWith('fagenrules') || call.startsWith('fapolicyd-cli'))).toEqual([]);
  });

  test("fapolicyd's trust backends and integrity mode are not Dédalo's business any more: whatever they are, nothing is asked and the converge completes", async () => {
    const w = makeWorld();
    withFapolicyd(w, 'trust = rpmdb\nintegrity = none\n');
    useOperator(w);
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(listOf(w, 'host.fapolicyd')).toBe(1);
    expect([...w.out, ...w.err].join('\n')).not.toMatch(/fapolicyd integrity|integrity = sha256|'file' backend/);
    expect(w.host.body(RULES_FILE)).toBeDefined();
  });

  test('a web unit with ProtectHome=yes: only the system layout', async () => {
    const w = makeWorld();
    w.host.unitProps.set('apache2', { LoadState: 'loaded', ActiveState: 'active', ProtectHome: 'yes' });
    expect(await init(w, firstRun(w, { ...DRAFT, layout: undefined }, ['--dry-run']))).toBe(EXIT.DRIFT);
    const item = reportOf(w, 'declaration.layout').join('\n');
    expect(item).toContain('ProtectHome');
    expect(item).not.toMatch(/^ {6}home:/m);
  });
});

describe('case 19: an EL 8 host (unsupported: systemd 239, kernel 4.18)', () => {
  test('host.os and host.kernel block, naming the upgrade and the manual guide', async () => {
    const w = makeWorld({ os: 'el' });
    w.host.seedFile('/etc/os-release', 'NAME="Rocky Linux"\nID="rocky"\nID_LIKE="rhel centos fedora"\nVERSION_ID="8.10"\nPRETTY_NAME="Rocky Linux 8.10 (Green Obsidian)"\n');
    w.host.kernelRelease = '4.18.0-553.el8_10.x86_64';
    expect(await init(w, firstRun(w, DRAFT, ['--dry-run']))).toBe(EXIT.DRIFT);
    expect(listOf(w, 'host.os')).toBe(3); // no terminal: manual-only stays an open decision (--yes resolves none; review lane A)
    expect(reportOf(w, 'host.os').join('\n')).toContain('upgrade to RHEL, Rocky or Alma 9 or 10');
    expect(listOf(w, 'host.kernel')).toBe(3); // no terminal: manual-only stays an open decision (--yes resolves none; review lane A)
    expect(reportOf(w, 'host.kernel')[0]).toContain('(nothing is changed until this is settled');
  });
});

describe('case 20: home.root on a 0700 home', () => {
  test('the facts name the widening and the world-readable files', async () => {
    const w = makeWorld();
    expect(await init(w, firstRun(w, DRAFT, ['--dry-run']))).toBe(EXIT.DRIFT);
    const item = reportOf(w, 'home.root').join('\n');
    expect(item).toContain('the mode widens from 0700 to 0755');
    expect(item).toContain('public_html/index.html');
    expect(item).toContain('chown root:root /home/example.org && chmod 0755 /home/example.org');
  });
});

/* ── 21. a hand-run apply without the host-wide group ────────────────────────────── */

describe('case 21: a hand-run `provision apply` on a host without dedalo_pubhost', () => {
  test('REFUSED with the groupadd line; no unit written', () => {
    const w = makeWorld();
    w.host.seedDir('/etc/dedalo_publication_host');
    w.host.seedFile(w.layout.declarationPath, canonicalDeclaration(expectedDeclaration(w.profile)));
    for (const name of ['test_agent', 'test_v1', 'test_v2']) w.host.users.set(name, 950);
    const err: string[] = [];
    const code = run(['apply', 'test'], { deps: w.world.provisionDeps, out: () => {}, err: line => err.push(line) });
    expect(code).toBe(EXIT.REFUSED);
    expect(err.join('\n')).toContain('groupadd --system dedalo_pubhost');
    expect(w.host.lstat(w.layout.agentUnitPath)).toBeNull();
    expect(hostMutations(w)).toEqual([]);
  });
});

/* ── B5 on one machine ───────────────────────────────────────────────────────────── */

describe('B5: a work engine on this machine', () => {
  function withEngine(): World {
    const w = makeWorld();
    w.host.candidateUnits.push('dedalo-ts.service');
    const props = Object.fromEntries(
      fixture('typed/systemd/show_dedalo_ts.txt')
        .trim()
        .split('\n')
        .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    w.host.unitProps.set('dedalo-ts', props);
    w.host.users.set('dedalo', 1500);
    w.host.accountGroups.set('dedalo', { primary: 1000, all: [1000] });
    w.host.seedDir('/home/dedalo/v7/private');
    Object.assign(w.host.entries.get('/home/dedalo/v7/private') as object, { uid: 1500, gid: 1000, mode: 0o700 });
    useOperator(w);
    return w;
  }

  test('a fresh host pairs after apply wrote the fragment: dry run, then the real pairing, the token on stdin only', async () => {
    const w = withEngine();
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(listOf(w, 'pair.engine')).toBe(2);
    expect(w.host.pairCalls.map(call => [call.verb, call.name, call.dryRun])).toEqual([
      ['add', 'test', true],
      ['add', 'test', false],
    ]);
    expect(w.host.pairCalls.every(call => call.token === FAKE_TOKEN && call.user === 'dedalo')).toBe(true);
    expect(JSON.stringify(w.host.pairCalls.map(call => call.env))).not.toContain('hunter2');
    // Paired in an earlier run: the second run does not pair again (a converged run touches
    // nothing) — and the record is reported AS a record, never as a proof (adjustPairing).
    rerunMode(w);
    w.out.length = 0;
    w.prompter = scriptedPrompter({ interactive: false });
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
    expect(listOf(w, 'pair.engine')).toBe(1);
    expect(w.host.pairCalls).toHaveLength(2);
    expect(w.out.join('\n')).toContain('this run did not verify it');
  });

  // RDA-854: "paired" was one journal word, whatever token and name it was paired with.
  test('the token replaced since the pairing: this run pairs again with the new one, and the next does not', async () => {
    const w = withEngine();
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    const token = w.host.entries.get(w.layout.serviceTokenPath) as { body?: string };
    token.body = 'N'.repeat(43);
    w.health = { status: 200, body: JSON.stringify({ status: 'ok', instance_fingerprint: instanceFingerprint('test', 'N'.repeat(43)) }) }; // restarted with it
    rerunMode(w);
    useOperator(w);
    w.out.length = 0;
    await init(w, ['test']);
    expect(listOf(w, 'pair.engine')).toBe(2);
    expect(reportOf(w, 'pair.engine').join('\n')).toContain('the service token is not the one the run of');
    expect(w.host.pairCalls.slice(2).map(call => [call.name, call.token, call.dryRun])).toEqual([
      ['test', 'N'.repeat(43), true],
      ['test', 'N'.repeat(43), false],
    ]);
    rerunMode(w);
    w.out.length = 0;
    await init(w, ['test']);
    expect(listOf(w, 'pair.engine')).toBe(1);
    expect(w.host.pairCalls).toHaveLength(4);
  });

  test('--pair-name: a new name pairs, and a later run without it keeps the name this host is paired under', async () => {
    const w = withEngine();
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    const again = async (...extra: string[]) => {
      rerunMode(w);
      w.out.length = 0;
      expect(await init(w, ['test', ...extra])).toBe(EXIT.OK);
    };
    await again('--pair-name', 'zzpub');
    expect(w.host.pairCalls.slice(2).map(call => [call.verb, call.name, call.dryRun])).toEqual([
      ['add', 'zzpub', true],
      ['add', 'zzpub', false],
    ]);
    await again();
    expect(listOf(w, 'pair.engine')).toBe(1);
    expect(w.host.pairCalls).toHaveLength(4);
    expect(w.out.at(-2)).toContain("'zzpub'");
  });

  test("'already registered' from the engine: REFUSED, naming --decide pair.engine=replace", async () => {
    const w = withEngine();
    w.host.pairResult = { code: 3, stdout: '', stderr: "provision: 'test' is already registered. Use `replace`" };
    expect(await init(w, firstRun(w))).toBe(EXIT.REFUSED);
    expect(w.err.join('\n')).toContain('--decide pair.engine=replace');
    // RDA-1738: refused after the whole first half ran: what that half created is still listed.
    expect(undoListed(w)).toContain('userdel test_agent');
  });

  /** The work system holds the name for ANOTHER agent: `add` is refused, `replace` goes through. */
  function nameTaken(w: World): void {
    const taken: ExecResult = { code: 3, stdout: '', stderr: "provision: 'test' is already registered. Use `replace`" };
    Object.defineProperty(w.host, 'pairResult', { get: () => (w.host.pairCalls.at(-1)?.verb === 'replace' ? OK : taken) });
  }

  test("'already registered' ON A TERMINAL: asked right then, a numbered choice confirmed by typing — replace pairs again and the run converges", async () => {
    const w = withEngine();
    nameTaken(w);
    const prompter = scriptedPrompter(operator(w, { 'pair.engine': 'replace' }));
    w.prompter = prompter;
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(prompter.asked).toContain('choose pair.engine');
    expect(w.host.pairCalls.map(call => [call.verb, call.dryRun])).toEqual([
      ['add', true],
      ['replace', true],
      ['replace', false],
    ]);
    expect(w.out.filter(line => line.startsWith('[done] pair.engine'))).toHaveLength(1);
    expect(w.err.join('\n')).not.toContain('pair.engine');
    expect(w.out.at(-2)).toBe("Pairing: this host is paired with the work system as 'test'.");
    // The question as the terminal shows it: its why, what each option does, replace typed.
    const item = registeredDecisionItem('test', [{ id: 'replace', label: 'x', resolves: 'replace', confirm: 'typed', effect: 'y' }]);
    expect(classifyDecision(item)).toEqual({ kind: 'typed', enter: null });
    expect(item.noRecommendation).toContain('init cannot tell');
  });

  test('MUTATION: --questions lists this question too — as asked only if the work system holds the name, the SAME item, not counted (review 2026-11-29)', async () => {
    const listed = withEngine();
    expect(await init(listed, [...firstRun(listed), '--questions'])).toBe(EXIT.OK);
    const at = listed.out.indexOf("provision init: asked only if the work system already holds the name 'test' for another agent (the pairing command says so):");
    expect(at).toBeGreaterThan(0);
    // The real run, the name taken: the item it put to the operator.
    const real = withEngine();
    nameTaken(real);
    const prompter = scriptedPrompter(operator(real, { 'pair.engine': 'replace' }));
    const seen: Item[] = [];
    const choose = prompter.choose;
    prompter.choose = async item => (seen.push(item), choose(item));
    real.prompter = prompter;
    expect(await init(real, firstRun(real))).toBe(EXIT.OK);
    const asked = seen.find(item => item.id === 'pair.engine') as Item;
    expect(listed.out[at + 1]).toBe(`  - ${asked.title}  (a numbered choice, confirmed by typing yes)`);
    const block = listed.out.slice(at + 1, listed.out.length - 1).join('\n');
    for (const option of asked.options ?? []) expect(block, option.id).toContain(`) ${option.label}`);
    // Not counted with the questions every run asks (the totals line, the ratchet).
    const total = Number(/^provision init: the (\d+) questions/.exec(listed.out[0] as string)?.[1]);
    expect(listed.out.at(-1)).toStartWith(`provision init: ${total} in all:`);
  });

  test("…answered \"leave the existing registration\": nothing is replaced; the run says it is not paired and how to replace later", async () => {
    const w = withEngine();
    nameTaken(w);
    w.prompter = scriptedPrompter(operator(w, { 'pair.engine': 'skip' }));
    expect(await init(w, firstRun(w))).toBe(EXIT.REFUSED);
    expect(w.host.pairCalls.map(call => call.verb)).toEqual(['add']);
    expect(w.err.join('\n')).toContain('--decide pair.engine=replace');
  });
});

/* ── the agent's socket group on one machine (owner decision 2026-11-29) ─────────── */

describe("the socket group: the work system's installer put www-data in the account's own group (measured, Debian 13, C5 2026-11-28)", () => {
  const GROUP = 'ded_museo_pubagent';
  const PRIVATE = '/home/dedalo/v7/private';
  /** What the Dédalo panel writes now: a group of its own for the account that runs Dédalo. */
  const PANEL_DRAFT: DraftDeclaration = { ...DRAFT, engine_group: GROUP };
  /** dedalo-ts runs as ded_museo; www-data is a member of the group `ded_museo` (the installer's design). */
  function museum(engineGroup = GROUP): World {
    const w = makeWorld({ declaration: expectedDeclaration(PROFILES.debian, { engine_group: engineGroup }) });
    w.host.candidateUnits.push('dedalo-ts.service');
    const props = Object.fromEntries(
      fixture('typed/systemd/show_dedalo_ts.txt')
        .trim()
        .split('\n')
        .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    w.host.unitProps.set('dedalo-ts', { ...props, User: 'ded_museo', Group: 'ded_museo' });
    w.host.units.set('dedalo-ts', { enabled: true, active: true });
    w.host.users.set('ded_museo', 1500);
    w.host.groups.set('ded_museo', 1500);
    w.host.accountGroups.set('ded_museo', { primary: 1500, all: [1500] });
    w.host.accountGroups.set('www-data', { primary: 33, all: [33, 1500] });
    w.host.groupMembers.set('ded_museo', ['www-data']);
    w.host.seedDir(PRIVATE);
    Object.assign(w.host.entries.get(PRIVATE) as object, { uid: 1500, gid: 1500, mode: 0o700 });
    w.host.startWorkProcess('dedalo-ts');
    // The operator presses Enter at the group question: the recommended option.
    useOperator(w, { 'account.engine_group': SCRIPTED_ENTER });
    return w;
  }
  // The AGENT's socket group (engine_group) — never v2's (`<instance>_v2sock`): provision apply puts
  // the web account in THAT one (owner ruling 2026-12-17, Q5), which these tests do not judge.
  const V2_SOCKET_JOIN = `usermod -aG test_v2sock www-data`;
  const socketCalls = (w: World) => w.host.calls.filter(call => /^(groupadd ded_|usermod |restart dedalo-ts)/.test(call) && call !== V2_SOCKET_JOIN);
  const wwwData = (w: World) => {
    const v2Gid = w.host.groups.get('test_v2sock');
    const groups = w.host.accountGroups.get('www-data');
    const all = groups === undefined ? undefined : { ...groups, all: groups.all.filter(gid => gid !== v2Gid) };
    return JSON.stringify([all, w.host.groupMembers.get('ded_museo'), w.host.users.get('www-data'), w.host.groups.get('www-data')]);
  };
  const runningGids = (w: World) => {
    const status = w.host.procFiles.get(`/proc/${w.host.unitProps.get('dedalo-ts')?.MainPID}/status`) ?? '';
    return (/^Groups:\t(.*)$/m.exec(status)?.[1] ?? '').trim().split(' ').map(Number);
  };

  // Review C9 #2: a run that created the group and joined the account, then FAILED later: the exit-4
  // undo takes the member out BEFORE the group goes (gpasswd -d, then groupdel), newest first.
  test('created + joined, then a later step fails: the undo holds gpasswd -d then groupdel, in that order, newest first', async () => {
    const w = museum();
    // A step AFTER the group's (the restart is the group step's own): the web server dies at its reload.
    w.reloadKills = (unit) => unit === 'apache2';
    expect(await init(w, firstRun(w, PANEL_DRAFT))).toBe(EXIT.FAILED);
    expect(socketCalls(w).slice(0, 2)).toEqual([`groupadd ${GROUP}`, `usermod -aG ${GROUP} ded_museo`]);
    const undoAt = w.out.indexOf('to undo what this run changed — ONLY if you abandon the install (a re-run keeps these changes and goes on; do not run them to finish):');
    expect(undoAt).toBeGreaterThan(-1);
    const undo = w.out.slice(undoAt + 1).filter(line => line.startsWith('  $ ')).map(line => line.slice(4));
    const accounts = undo.filter(line => /^(userdel|groupdel|gpasswd) /.test(line));
    const ours = accounts.filter(line => line.endsWith(GROUP));
    expect(ours).toEqual([`gpasswd -d ded_museo ${GROUP}`, `groupdel ${GROUP}`]);
    // Newest first: the group (created after the instance's accounts) comes before their lines.
    expect(accounts.indexOf(`gpasswd -d ded_museo ${GROUP}`)).toBe(0);
    expect(accounts.slice(2).every(line => !line.endsWith(GROUP))).toBe(true);
  });

  test('converges: the group created, ONLY the account added, Dédalo restarted, the pairing run after it — and www-data exactly as it was', async () => {
    const w = museum();
    const before = wwwData(w);
    expect(await init(w, firstRun(w, PANEL_DRAFT))).toBe(EXIT.OK);
    expect(w.err.filter(line => !line.includes('apply:'))).toEqual([]);
    // The one numbered choice, recommended: Enter took it (the operator typed nothing for it).
    expect(listOf(w, 'account.engine_group')).toBe(3);
    const out = w.out.join('\n');
    expect(out).toContain('1) Create ded_museo_pubagent (recommended)');
    expect(out).toContain('adds ded_museo to it, and no other account');
    // Exactly these three commands, in this order, each once.
    expect(socketCalls(w)).toEqual([`groupadd ${GROUP}`, `usermod -aG ${GROUP} ded_museo`, 'restart dedalo-ts']);
    const gid = w.host.groups.get(GROUP) as number;
    expect(w.host.groupMembers.get(GROUP)).toEqual(['ded_museo']);
    // The RUNNING Dédalo has the group (it was restarted after the account joined)…
    expect(runningGids(w)).toContain(gid);
    // …and the group + restart came BEFORE the pairing, whose preconditions then passed.
    const order = w.host.calls.filter(call => /^(usermod |restart dedalo-ts|pair )/.test(call) && call !== V2_SOCKET_JOIN);
    expect(order).toEqual([`usermod -aG ${GROUP} ded_museo`, 'restart dedalo-ts', 'pair add test --dry-run', 'pair add test']);
    expect(w.host.pairCalls.map(call => [call.user, call.dryRun])).toEqual([['ded_museo', true], ['ded_museo', false]]);
    expect(out).not.toContain('is not in the group');
    // ZERO changes to www-data by this item, and the account's own group keeps its member; its one
    // change is provision apply's join of v2's socket group (Q5), and nothing else names it.
    expect(wwwData(w)).toBe(before);
    expect(hostMutations(w).filter(call => /www-data/.test(call))).toEqual([V2_SOCKET_JOIN]);
    // The agent's socket group is the dedicated one.
    expect(w.host.body(w.layout.declarationPath)).toBe(canonicalDeclaration(expectedDeclaration(w.profile, { engine_group: GROUP })));
    // Journaled, as one item.
    const journal = (w.host.body(JOURNAL) ?? '').split('\n').filter(line => line.includes('"account.engine_group"')).map(line => JSON.parse(line) as { phase: string; detail: Record<string, unknown> });
    expect(journal.map(row => row.phase)).toEqual(['begin', 'done']);
    expect(journal[1]?.detail).toEqual({ group: GROUP, user: 'ded_museo', created: true, joined: true, restarted: true, unit: 'dedalo-ts' });
    // The second run: all right, nothing touched — no second restart of Dédalo.
    const mutations = hostMutations(w).length;
    rerunMode(w);
    w.out.length = 0;
    w.prompter = scriptedPrompter({ interactive: false });
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
    expect(listOf(w, 'account.engine_group')).toBe(1);
    expect(hostMutations(w).slice(mutations)).toEqual([]);
    // C10 S2 F3 control: a unit runs Dédalo — its restart was OBSERVED (its process holds the group): nothing owed is said.
    expect(w.out.join('\n')).not.toContain('an earlier run of init');
  });

  test('the draft init fills itself (no engine_group): the same dedicated group is proposed, never the shared one', async () => {
    const w = museum();
    const { engine_group: _dropped, ...noGroup } = DRAFT;
    expect(await init(w, firstRun(w, noGroup as DraftDeclaration))).toBe(EXIT.OK);
    expect(w.host.body(w.layout.declarationPath)).toBe(canonicalDeclaration(expectedDeclaration(w.profile, { engine_group: GROUP })));
    expect(w.host.groupMembers.get(GROUP)).toEqual(['ded_museo']);
    expect(w.host.groupMembers.get('ded_museo')).toEqual(['www-data']);
  });

  test('MUTATION: the existing group has a foreign member → refused naming it, NOTHING changed (no group, no account, no restart, no install)', async () => {
    for (const draft of [PANEL_DRAFT, { ...DRAFT, engine_group: 'ded_museo' }]) {
      const shared = draft.engine_group as string;
      const w = museum(shared);
      if (shared === GROUP) {
        w.host.groups.set(GROUP, 986);
        w.host.groupMembers.set(GROUP, ['ded_museo', 'www-data']);
        w.host.accountGroups.set('ded_museo', { primary: 1500, all: [1500, 986] });
      }
      const before = wwwData(w);
      const members = JSON.stringify([...w.host.groupMembers]);
      const code = await init(w, firstRun(w, draft));
      expect(code).not.toBe(EXIT.OK);
      const out = [...w.out, ...w.err].join('\n');
      expect(out).toContain(`the group '${shared}' is also held by 'www-data'`);
      expect(out).toContain('init never takes an account out of a group');
      // The other group is named as the way out when the shared one is the account's own.
      if (shared !== GROUP) expect(out).toContain(`put '${GROUP}' in the draft as engine_group and run install.sh again`);
      expect(hostMutations(w)).toEqual([]);
      expect(socketCalls(w)).toEqual([]);
      expect(w.host.pairCalls).toEqual([]);
      expect(wwwData(w)).toBe(before);
      expect(JSON.stringify([...w.host.groupMembers])).toBe(members);
      expect(w.host.lstat(w.layout.declarationPath)).toBeNull();
    }
  });

  test('answered by hand: nothing of the group is done and nothing that waits for it runs (no agent, no pairing)', async () => {
    const w = museum();
    useOperator(w, { 'account.engine_group': 'manual' });
    const code = await init(w, firstRun(w, PANEL_DRAFT));
    expect(code).not.toBe(EXIT.OK);
    expect(socketCalls(w)).toEqual([]);
    expect(w.host.pairCalls).toEqual([]);
    expect(w.host.lstat(w.layout.declarationPath)).toBeNull();
    const out = w.out.join('\n');
    for (const command of [`groupadd --system ${GROUP}`, `usermod -aG ${GROUP} ded_museo`, 'systemctl restart dedalo-ts']) expect(out).toContain(command);
  });

  test('--yes without a terminal never creates the group or restarts Dédalo: it stays a question, with its --decide line', async () => {
    const w = museum();
    w.prompter = scriptedPrompter({ interactive: false });
    const code = await init(w, [...firstRun(w, PANEL_DRAFT), '--yes']);
    expect(code).not.toBe(EXIT.OK);
    expect(socketCalls(w)).toEqual([]);
    expect(w.out.join('\n')).toContain('--decide account.engine_group=');
  });

  test('--decide account.engine_group=act answers it without a terminal prompt', async () => {
    const w = museum();
    expect(await init(w, [...firstRun(w, PANEL_DRAFT), '--decide', 'account.engine_group=act'])).toBe(EXIT.OK);
    expect(socketCalls(w)).toEqual([`groupadd ${GROUP}`, `usermod -aG ${GROUP} ded_museo`, 'restart dedalo-ts']);
  });

  test("no service runs Dédalo (the panel's work block): created and joined, the pairing runs (its child takes the account's groups), and the operator is told to restart Dédalo", async () => {
    const w = museum();
    w.host.candidateUnits.splice(w.host.candidateUnits.indexOf('dedalo-ts.service'), 1);
    const work = { checkout: '/home/dedalo/v7/master_dedalo', user: 'ded_museo', bun: '/home/dedalo/.bun/bin/bun', private_dir: PRIVATE };
    expect(await init(w, firstRun(w, { ...PANEL_DRAFT, work }))).toBe(EXIT.OK);
    expect(socketCalls(w)).toEqual([`groupadd ${GROUP}`, `usermod -aG ${GROUP} ded_museo`]);
    expect(w.host.pairCalls.map(call => call.dryRun)).toEqual([true, false]);
    expect(w.out.join('\n')).toContain('Dédalo has the group only once it is started again FROM A NEW LOGIN of ded_museo: stop it, log out and in again (an open shell, or a tmux or screen session, keeps the groups it had)');
  });
});

describe("B5 without a unit: the draft's work block, written by the work system's own panel", () => {
  // Measured 2026-11-28 (a one-machine install whose work system runs under no dedalo-ts unit):
  // init printed the pairing with <work checkout>/<engine user>/<pinned bun> left open, though
  // the panel that wrote the draft knew all three.
  const WORK = { checkout: '/home/dedalo/v7/master_dedalo', user: 'dedalo', bun: '/home/dedalo/.bun/bin/bun', private_dir: '/home/dedalo/v7/private' };
  function withPanelDraft(): World {
    const w = makeWorld();
    w.host.users.set('dedalo', 1500);
    w.host.accountGroups.set('dedalo', { primary: 1000, all: [1000] });
    w.host.seedDir('/home/dedalo/v7/private');
    Object.assign(w.host.entries.get('/home/dedalo/v7/private') as object, { uid: 1500, gid: 1000, mode: 0o700 });
    useOperator(w);
    return w;
  }

  test('no unit, a work block: init pairs by itself, as that user, from that checkout, with its private dir', async () => {
    const w = withPanelDraft();
    expect(await init(w, firstRun(w, { ...DRAFT, work: WORK }))).toBe(EXIT.OK);
    expect(w.host.pairCalls.map(call => [call.verb, call.name, call.dryRun, call.user, call.bun, call.checkout])).toEqual([
      ['add', 'test', true, 'dedalo', WORK.bun, WORK.checkout],
      ['add', 'test', false, 'dedalo', WORK.bun, WORK.checkout],
    ]);
    expect(w.host.pairCalls.every(call => call.env.DEDALO_PRIVATE_DIR === WORK.private_dir)).toBe(true);
    expect(w.out.join('\n')).not.toContain('<work checkout>');
  });

  test('no unit, no work block: the printed instructions, as before', async () => {
    const w = withPanelDraft();
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(w.host.pairCalls).toEqual([]);
    expect(w.out.join('\n')).toContain('<work checkout>');
  });

  test('a work block naming an account outside engine_group: blocked, the pairing printed FILLED, nothing run', async () => {
    const w = withPanelDraft();
    w.host.users.set('other', 1600);
    w.host.accountGroups.set('other', { primary: 1600, all: [1600] });
    Object.assign(w.host.entries.get('/home/dedalo/v7/private') as object, { uid: 1600 });
    await init(w, firstRun(w, { ...DRAFT, work: { ...WORK, user: 'other' } }));
    expect(w.host.pairCalls).toEqual([]);
    const out = w.out.join('\n');
    expect(out).toContain("'other', the account that runs Dédalo, is not in the group 'dedalo'");
    expect(out).toContain(`cd ${WORK.checkout} && sudo -u other env DEDALO_PRIVATE_DIR=${WORK.private_dir} ${WORK.bun} run dedalo:pair-publication-host add test`);
  });
});

describe('B5 on two machines: the sealed pairing package (tls listener)', () => {
  const TLS_LISTEN = { kind: 'tls' as const, host: '10.8.0.2', port: 7443 };
  const PACKAGE = `${INIT}/test/test.pairing`;
  function tlsWorld(): World {
    const { engine_group: _dropped, ...rest } = expectedDeclaration(PROFILES.debian, { listen: TLS_LISTEN });
    const w = makeWorld({ declaration: rest as HostDeclaration });
    useOperator(w);
    return w;
  }
  const tlsDraft: DraftDeclaration = (() => {
    const { engine_group: _dropped, ...rest } = DRAFT;
    return { ...rest, listen: TLS_LISTEN } as DraftDeclaration;
  })();
  const shownPassphrase = (w: World): string => {
    const shown = (w.prompter as { shown?: string[] }).shown ?? [];
    return shown.map(line => line.trim()).find(line => /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/.test(line)) ?? '';
  };

  test('written root 0600 after B4; the passphrase shown once on the terminal only — never in out, err or the journal; it opens the package', async () => {
    const w = tlsWorld();
    expect(await init(w, firstRun(w, tlsDraft))).toBe(EXIT.OK);
    expect(listOf(w, 'pair.package')).toBe(2);
    expect(w.host.lstat(PACKAGE)).toMatchObject({ type: 'file', uid: 0, gid: 0, mode: 0o600 });
    const passphrase = shownPassphrase(w);
    expect(passphrase).not.toBe('');
    for (const text of [w.out.join('\n'), w.err.join('\n'), w.host.body(JOURNAL) ?? '']) {
      expect(text).not.toContain(passphrase);
      expect(text).not.toContain(passphrase.replace(/-/g, ''));
    }
    expect(w.host.calls.join('\n')).not.toContain(passphrase);
    expect(w.out.join('\n')).toContain(`pair: wrote ${PACKAGE} (root 0600)`);
    expect(w.host.pairCalls).toEqual([]); // two machines: nothing is paired from here
    const parts = openPairingPackage(w.host.entries.get(PACKAGE)?.bytes ?? new Uint8Array(), passphrase);
    expect(parts.token).toBe(FAKE_TOKEN);
    expect(parts.fragment).toContain('DEDALO_PUBLICATION_HOST_URL=');
    expect(parts.bundle).toContain('-----BEGIN');
  });

  test('a later run: right (no new passphrase); --decide pair.package=again without a terminal stays open, writes nothing', async () => {
    const w = tlsWorld();
    expect(await init(w, firstRun(w, tlsDraft))).toBe(EXIT.OK);
    const first = w.host.body(PACKAGE);
    rerunMode(w);
    w.out.length = 0;
    w.prompter = scriptedPrompter({ interactive: false });
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
    expect(listOf(w, 'pair.package')).toBe(1);
    rerunMode(w);
    w.out.length = 0;
    expect(await init(w, ['test', '--yes', '--decide', 'pair.package=again'])).toBe(EXIT.OK);
    expect(listOf(w, 'pair.package')).toBe(2);
    expect(w.out.join('\n')).toContain('needs a terminal (the passphrase is shown once)');
    expect(w.host.body(PACKAGE)).toBe(first);
    expect((w.prompter as { shown?: string[] }).shown).toEqual([]);
  });

  /** The agent's trail (provision apply created it, agent-owned, append-only): its bytes only. */
  const trail = (w: World, text: string) => {
    (w.host.entries.get(w.layout.state.auditFile) as { body: string }).body = text;
  };
  /** One audit line as the agent writes it (src/audit.ts). */
  const auditLine = (ts: string, action: string) => `${JSON.stringify({ ts, actor: 'engine', action, outcome: 'ok' })}\n`;

  // C9 follow-up: the trail is append-only and never rotated, so a long-lived host's passes any
  // whole-file cap. It is read FROM ITS END (readRootFileBackward, bounded): a contact near the end
  // is seen whatever the size; one only before the bound is said as such; only a file the door
  // refuses reads "could not read".
  const rerunYes = async (w: World, mode: string[] = ['--yes']) => {
    rerunMode(w);
    w.out.length = 0;
    w.prompter = scriptedPrompter({ interactive: false });
    return init(w, ['test', ...mode]);
  };

  test('a trail OVER the whole-file cap with the contact near its end: seen (stale package; paired), reading one chunk, not the file', async () => {
    const w = tlsWorld();
    expect(await init(w, firstRun(w, tlsDraft))).toBe(EXIT.OK);
    trail(w, `${'x'.repeat(READ_CAP_BYTES + 1)}\n${auditLine('2999-01-01T00:00:00.000Z', 'rules.apply')}`);
    w.host.backwardReads.length = 0;
    await rerunYes(w, ['--dry-run']);
    expect(reportOf(w, 'pair.package').join('\n')).toContain('the sealed pairing package is stale: the work host used its credentials (rules.apply at 2999-01-01T00:00:00.000Z)');
    expect(w.out.join('\n')).not.toContain('could not read the agent');
    const reads = w.host.backwardReads.filter(read => read.path === w.layout.state.auditFile);
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) expect(read).toMatchObject({ ended: 'stopped' });
    for (const read of reads) expect(read.spent).toBeLessThanOrEqual(64 * 1024);
  });

  test('a contact only BEFORE the bound (the newest 8 MiB hold only automatic records): said as not known from what init reads — never "no work-host command", never "could not read"', async () => {
    const w = tlsWorld();
    expect(await init(w, firstRun(w, tlsDraft))).toBe(EXIT.OK);
    const automatic = auditLine('2999-01-01T00:00:01.000Z', 'media.repair');
    trail(w, auditLine('2999-01-01T00:00:00.000Z', 'rules.apply') + automatic.repeat(Math.ceil((AUDIT_SCAN_BUDGET_BYTES + 1) / automatic.length)));
    expect(await rerunYes(w)).toBe(EXIT.OK);
    const item = reportOf(w, 'pair.package').join('\n');
    expect(item).toContain(`the newest 8 MiB of the agent's audit trail (${w.layout.state.auditFile}) record no work-host command and are not the whole trail`);
    expect(item).not.toContain('has recorded no work-host command');
    const all = w.out.join('\n');
    expect(all).toContain(`Pairing: not known — the newest 8 MiB of the agent's audit trail (${w.layout.state.auditFile}) record no work-host command; init does not read further back.`);
    expect(all).not.toContain('could not read the agent');
    expect(all).not.toContain('this host is not paired with a work system yet');
  });

  test('a ROTATED trail (its live START newer than the package, no work-host command after it): not known, said as rotated — never "no work-host command", never "not paired yet"', async () => {
    const w = tlsWorld();
    expect(await init(w, firstRun(w, tlsDraft))).toBe(EXIT.OK);
    trail(w, startLine(2, new Date('2999-01-01T00:00:00.000Z'), segmentName(1)) + auditLine('2999-01-01T00:00:01.000Z', 'media.repair'));
    expect(await rerunYes(w)).toBe(EXIT.OK);
    const item = reportOf(w, 'pair.package').join('\n');
    expect(item).toContain(`the agent's audit trail (${w.layout.state.auditFile}) was rotated since, and its live part records no work-host command`);
    expect(item).not.toContain('has recorded no work-host command');
    const all = w.out.join('\n');
    expect(all).toContain(`Pairing: not known — the agent's audit trail (${w.layout.state.auditFile}) was rotated, and its live part records no work-host command; init does not read the sealed segments.`);
    expect(all).not.toContain('this host is not paired with a work system yet');
    expect(all).not.toContain('could not read the agent');
  });

  test('control: a START OLDER than the package changes nothing — the trail reads as before', async () => {
    const w = tlsWorld();
    expect(await init(w, firstRun(w, tlsDraft))).toBe(EXIT.OK);
    trail(w, startLine(2, new Date('2000-01-01T00:00:00.000Z'), segmentName(1)) + auditLine('2999-01-01T00:00:00.000Z', 'rules.apply'));
    expect(await rerunYes(w)).toBe(EXIT.OK);
    expect(reportOf(w, 'pair.package').join('\n')).toContain('the sealed pairing package is stale: the work host used its credentials (rules.apply at 2999-01-01T00:00:00.000Z)');
    expect(w.out.join('\n')).not.toContain('was rotated');
  });

  test('a trail the door REFUSES (an I/O error): "could not read", named — never "no work-host command", never "not paired yet"', async () => {
    const w = tlsWorld();
    expect(await init(w, firstRun(w, tlsDraft))).toBe(EXIT.OK);
    w.host.readFails.add(w.layout.state.auditFile);
    expect(await rerunYes(w)).toBe(EXIT.OK);
    const item = reportOf(w, 'pair.package').join('\n');
    expect(item).toContain(`init could not read the agent's audit trail (${w.layout.state.auditFile}), so whether a work host has used it is not known`);
    expect(item).not.toContain('has recorded no work-host command');
    const all = w.out.join('\n');
    expect(all).toContain(`Pairing: not known — init could not read the agent's audit trail (${w.layout.state.auditFile})`);
    expect(all).not.toContain('this host is not paired with a work system yet');
    expect(all).not.toContain('this host is paired with the work system');
  });

  test('control: the same trail READABLE — the contact is seen (stale package, paired), nothing said about an unread trail', async () => {
    const w = tlsWorld();
    expect(await init(w, firstRun(w, tlsDraft))).toBe(EXIT.OK);
    trail(w, auditLine('2999-01-01T00:00:00.000Z', 'rules.apply'));
    rerunMode(w);
    w.out.length = 0;
    w.prompter = scriptedPrompter({ interactive: false });
    await init(w, ['test', '--dry-run']);
    expect(reportOf(w, 'pair.package').join('\n')).toContain('the sealed pairing package is stale');
    expect(w.out.join('\n')).not.toContain('could not read the agent');
  });

  test('once the agent records a work-host command after it was written: STALE — the decision to remove it; --decide pair.package=remove removes it, journaled', async () => {
    const w = tlsWorld();
    expect(await init(w, firstRun(w, tlsDraft))).toBe(EXIT.OK);
    // Before any work-host command (the trail empty, or an older one): right, naming the decide.
    rerunMode(w);
    w.out.length = 0;
    w.prompter = scriptedPrompter({ interactive: false });
    trail(w, auditLine('2000-01-01T00:00:00.000Z', 'rules.apply'));
    expect(await init(w, ['test', '--dry-run'])).toBe(EXIT.OK);
    expect(listOf(w, 'pair.package')).toBe(1);
    expect(reportOf(w, 'pair.package').join('\n')).toContain('--decide pair.package=remove');
    // An automatic rollback is not the work host: still not stale.
    trail(w, auditLine('2999-01-01T00:00:00.000Z', 'release.auto_rollback'));
    w.out.length = 0;
    expect(await init(w, ['test', '--dry-run'])).toBe(EXIT.OK);
    expect(listOf(w, 'pair.package')).toBe(1);
    // The work host applied its rules after the package was written: stale.
    trail(w, auditLine('2999-01-01T00:00:00.000Z', 'rules.apply'));
    w.out.length = 0;
    expect(await init(w, ['test', '--dry-run'])).toBe(EXIT.OK);
    expect(listOf(w, 'pair.package')).toBe(3);
    expect(reportOf(w, 'pair.package').join('\n')).toContain('the sealed pairing package is stale: the work host used its credentials (rules.apply at 2999-01-01T00:00:00.000Z)');
    expect(w.host.lstat(PACKAGE)?.type).toBe('file');
    // --yes alone never answers the decision; --decide does.
    w.out.length = 0;
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
    expect(w.host.lstat(PACKAGE)?.type).toBe('file');
    rerunMode(w);
    w.out.length = 0;
    expect(await init(w, ['test', '--yes', '--decide', 'pair.package=remove'])).toBe(EXIT.OK);
    expect(w.host.lstat(PACKAGE)).toBeNull();
    expect(w.host.lstat(`${PACKAGE}.dedalo-init.tmp`)).toBeNull();
    expect(journalText(w)).toMatch(/"item":"pair.package","phase":"done","detail":\{"path":"[^"]+test.pairing"\}/);
    // Gone: right, and never written again.
    rerunMode(w);
    w.out.length = 0;
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
    expect(listOf(w, 'pair.package')).toBe(1);
    expect(reportOf(w, 'pair.package').join('\n')).toContain('was written and is gone');
    expect(w.host.lstat(PACKAGE)).toBeNull();
  });

  test('pair.package=remove leaves in place, by name, a file that is not the package init wrote (another mode, another format)', async () => {
    for (const replace of [{ mode: 0o644, bytes: null }, { mode: 0o600, bytes: 'NOTAPAIRINGFILE-but-long-enough-to-be-one-0123456789-0123456789' }]) {
      const w = tlsWorld();
      expect(await init(w, firstRun(w, tlsDraft))).toBe(EXIT.OK);
      const entry = w.host.entries.get(PACKAGE) as { mode: number; body: string; bytes?: Uint8Array };
      entry.mode = replace.mode;
      if (replace.bytes !== null) {
        entry.body = replace.bytes;
        entry.bytes = new TextEncoder().encode(replace.bytes);
      }
      rerunMode(w);
      w.out.length = 0;
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, ['test', '--yes', '--decide', 'pair.package=remove'])).toBe(EXIT.REFUSED);
      expect(w.err.join('\n')).toContain(`'${PACKAGE}' is not the sealed package init wrote`);
      expect(w.host.lstat(PACKAGE)?.type).toBe('file');
    }
  });

  test('--no-pair: no package, the printed instructions only', async () => {
    const w = tlsWorld();
    expect(await init(w, firstRun(w, tlsDraft, ['--no-pair']))).toBe(EXIT.OK);
    expect(listOf(w, 'pair.package')).toBeNull();
    expect(w.host.lstat(PACKAGE)).toBeNull();
    expect(shownPassphrase(w)).toBe('');
  });
});

/* ── the production world ────────────────────────────────────────────────────────── */

describe('initHostDeps', () => {
  test('builds the world on demand only: a USAGE answer touches nothing', async () => {
    const deps = initHostDeps();
    expect(typeof deps.world).toBe('function');
    const err: string[] = [];
    expect(await runInit(['test', '--declaration', '/x'], { ...deps, err: line => err.push(line), world: () => {
      throw new Error('built');
    } })).toBe(EXIT.USAGE);
    expect(err[0]).toBe('provision init: init writes the declaration; give the draft with --draft');
  });

  test('the production world: INIT_BASE, the real trust root, root 0:0, the tty prompter, both exec sets', () => {
    const world = productionWorld();
    expect(world.initBase).toBe(INIT_BASE);
    expect(world.trustRoot).toBe('/');
    expect(world.root).toEqual({ uid: 0, gid: 0 });
    expect(world.cwd).toBe(process.cwd());
    expect(world.execPath).toBe(process.execPath);
    expect(typeof world.exec.groupAdd).toBe('function');
    expect(typeof world.exec.webConfigtest).toBe('function');
    expect(typeof world.prompter.secret).toBe('function');
    expect(world.fs.lstat('/')?.type).toBe('dir');
  });

  test('an unknown --decide id is USAGE before anything is read', async () => {
    const err: string[] = [];
    expect(await runInit(['test', '--decide', 'nope.item=act'], { out: () => {}, err: line => err.push(line), world: () => {
      throw new Error('built');
    } })).toBe(EXIT.USAGE);
    expect(err).toEqual(['provision init: --decide nope.item: no such item']);
  });

  test('SEC7-199: what a refused command line repeats of itself reaches the terminal without its control bytes', async () => {
    for (const argv of [
      ['test', '--decide', 'nope\u001b[2Jitem\u009b31m=act'],
      ['test', '--no-such\u001b]0;title\u0007flag\u009b2J'],
    ]) {
      const err: string[] = [];
      expect(await runInit(argv, { out: () => {}, err: line => err.push(line), world: () => {
        throw new Error('built');
      } })).toBe(EXIT.USAGE);
      expect(err.length).toBeGreaterThan(0);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
      expect(err.filter(line => /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(line))).toEqual([]);
    }
  });
});

describe('the kit install.sh was given: offered for removal once the install converged', () => {
  const KIT = '/root/museum_org.kit.tar.gz';
  const KIT_BYTES = 'a kit archive, as the work host built it';
  const kitArgs = (digest = sha(KIT_BYTES)) => ['--kit-file', KIT, '--kit-digest-confirmed', digest];

  test('on a terminal: confirmed → removed (only that file, journaled); the run converged first', async () => {
    const w = makeWorld();
    w.host.seedFile(KIT, KIT_BYTES, 0o600);
    w.host.seedFile('/root/other.tar.gz', KIT_BYTES, 0o600);
    useOperator(w);
    expect(await init(w, firstRun(w, DRAFT, kitArgs()))).toBe(EXIT.OK);
    expect(w.prompter.asked?.some(q => q.includes(`Remove the kit ${KIT} you gave install.sh`))).toBe(true);
    expect(w.host.lstat(KIT)).toBeNull();
    expect(w.host.lstat('/root/other.tar.gz')?.type).toBe('file');
    expect(w.out).toContain(`removed the kit ${KIT}`);
    expect(journalText(w)).toMatch(/"item":"kit.remove","phase":"done","detail":\{"path":"\/root\/museum_org.kit.tar.gz"\}/);
  });

  test('declined on a terminal → kept and named; without a terminal only --yes removes it', async () => {
    const w = await converged();
    w.host.seedFile(KIT, KIT_BYTES, 0o600);
    w.prompter = scriptedPrompter({ ...operator(w), confirm: false });
    expect(await init(w, ['test', ...kitArgs()])).toBe(EXIT.OK);
    expect(w.host.lstat(KIT)?.type).toBe('file');
    expect(w.out.join('\n')).toContain(`the kit ${KIT} is no longer needed here`);
    rerunMode(w);
    w.prompter = scriptedPrompter({ interactive: false });
    expect(await init(w, ['test', ...kitArgs()])).toBe(EXIT.OK); // no terminal, no --yes: a dry run
    expect(w.host.lstat(KIT)?.type).toBe('file');
    rerunMode(w);
    expect(await init(w, ['test', '--yes', ...kitArgs()])).toBe(EXIT.OK);
    expect(w.host.lstat(KIT)).toBeNull();
  });

  test('a file that no longer hashes to the confirmed sha256, or a link, is left in place, by name — the run still succeeds', async () => {
    const w = await converged();
    w.host.seedFile(KIT, 'replaced since install.sh verified it', 0o600);
    w.prompter = scriptedPrompter({ interactive: false });
    expect(await init(w, ['test', '--yes', ...kitArgs()])).toBe(EXIT.OK);
    expect(w.host.lstat(KIT)?.type).toBe('file');
    expect(w.err.join('\n')).toContain(`the kit was left in place: init io: refusing to remove '${KIT}': its sha256 is`);
    expect(journalText(w)).toContain('"item":"kit.remove","phase":"failed"');
    w.host.entries.delete(KIT);
    w.host.entries.set(KIT, { type: 'symlink', uid: 0, gid: 0, mode: 0o777, body: '', target: '/etc/passwd' });
    rerunMode(w);
    w.err.length = 0;
    expect(await init(w, ['test', '--yes', ...kitArgs()])).toBe(EXIT.OK);
    expect(w.host.lstat(KIT)?.type).toBe('symlink');
    expect(w.err.join('\n')).toContain('it is a symbolic link');
  });

  // Review febefad040 F4: install.sh's own fapolicyd rule file (the staged Bun: every file) was
  // withdrawn by the LAST statement of the happy path — after the kit question and the last
  // screen. Ctrl-C at that question (exit 130) or a throw from the screen left it loaded, naming
  // a stage directory that no longer exists.
  describe("the guided install's own fapolicyd rule file goes however a converged run ends", () => {
    const INIT_RULES = '/etc/fapolicyd/rules.d/40-dedalo-pubhost-init-test.rules';
    const INIT_RULES_TEXT = `# dedalo-fapolicyd-rules: pubhost-init-test\nallow perm=execute all : dir=${STAGE}/bun/\nallow perm=open dir=${STAGE}/bun/ : all\n`;
    const WITHDRAWN = `provision init: removed ${INIT_RULES} (the rule that let the staged Bun of this install run: the stage is gone); fapolicyd was told to read its rules again (fagenrules --load), but that it did is NOT confirmed: the daemon applies a load moments later, and init does not wait to see it`;
    /** A first run on a host where install.sh wrote its rule file and fapolicyd loaded it. */
    function staged(): World {
      const w = makeWorld();
      w.host.seedFile(KIT, KIT_BYTES, 0o600);
      w.host.seedFile(INIT_RULES, INIT_RULES_TEXT);
      w.host.fapolicydExec.fapolicydRulesLoad();
      w.host.calls.length = 0;
      useOperator(w);
      return w;
    }
    const loadsAfterRemoval = (w: World): boolean => {
      const removed = w.host.calls.indexOf(`removeOperatorFile ${INIT_RULES}`);
      return removed !== -1 && w.host.calls.indexOf('fagenrules --load', removed) > removed;
    };

    test('the happy path: withdrawn LAST, after the kit question and the last screen (this process is that Bun)', async () => {
      const w = staged();
      expect(await init(w, firstRun(w, DRAFT, kitArgs()))).toBe(EXIT.OK);
      expect(w.host.lstat(INIT_RULES)).toBeNull();
      expect(w.host.fapolicydDaemon.loaded.has(INIT_RULES)).toBe(false);
      expect(w.out.at(-1)).toBe(WITHDRAWN);
      expect(w.out.filter(line => line === WITHDRAWN)).toHaveLength(1);
      expect(w.out.indexOf(WITHDRAWN)).toBeGreaterThan(w.out.indexOf(`removed the kit ${KIT}`));
    });

    test('Ctrl-C at the kit question: exit 130, the rule file withdrawn and fapolicyd told all the same; the kit kept; what is said is true of a run that HAD converged', async () => {
      const w = staged();
      const scripted = scriptedPrompter(operator(w));
      w.prompter = {
        ...scripted,
        confirm: async (question: string) => {
          if (question.includes(`Remove the kit ${KIT}`)) throw new Interrupted();
          return scripted.confirm(question);
        },
      };
      expect(await init(w, firstRun(w, DRAFT, kitArgs()))).toBe(EXIT.INTERRUPTED);
      expect(w.host.lstat(INIT_RULES)).toBeNull();
      expect(w.host.fapolicydDaemon.loaded.has(INIT_RULES)).toBe(false);
      expect(loadsAfterRemoval(w)).toBe(true);
      expect(w.out).toContain(WITHDRAWN);
      expect(w.host.lstat(KIT)?.type).toBe('file');
      // The install is done: the declaration is written, the stage gone, the lock released.
      expect(w.host.lstat(w.layout.declarationPath)?.type).toBe('file');
      expect(w.host.lstat(STAGE)).toBeNull();
      expect(w.host.lockIo.heldBySelf(instanceLockPath(INIT, 'test'))).toBeNull();
      expect(w.err).toEqual([
        'provision init: STOPPED — you pressed Ctrl-C at a question. The install had already converged and nothing of it was undone; the kit was left in place and the last screen was not printed.',
        'provision init: run the same command again to see the last screen: init reads this server again and changes nothing that is right.',
      ]);
      expect(w.err.join('\n')).not.toContain('Nothing was changed after that point');
      expect(decodeJournal(w.host.body(JOURNAL) ?? '').records.at(-1)).toMatchObject({
        item: INTERRUPTED_ITEM,
        detail: { reason: 'stopped by the operator (Ctrl-C) at the question about the kit: the install had converged' },
      });
    });

    test('a throw after the stage was removed (here: the output refuses a line of the end): FAILED as before, and the rule file is withdrawn all the same', async () => {
      const w = staged();
      const code = await runInit(firstRun(w, DRAFT, kitArgs()), {
        out: line => {
          if (line === "provision init: instance 'test' converged") throw new Error('the terminal went away');
          w.out.push(line);
        },
        err: line => w.err.push(line),
        world: () => w.world,
      });
      expect(code).toBe(EXIT.FAILED);
      expect(w.err.at(-1)).toBe('provision init: FAILED: the terminal went away');
      expect(w.host.lstat(INIT_RULES)).toBeNull();
      expect(loadsAfterRemoval(w)).toBe(true);
      expect(w.out).toContain(WITHDRAWN);
    });

    // Beta9 on c9f663f151 (S3): the happy path's own removal failing (EROFS) is the end's attempt —
    // the run's `finally` neither tries it again nor says it a second time after FAILED.
    test('a converged, uninterrupted run whose rule removal fails: ONE attempt, FAILED with the cause, no second "could not be removed" after it', async () => {
      const w = staged();
      const io = w.world.io;
      let attempts = 0;
      (w.world as { io: InitWorld['io'] }).io = new Proxy(io, {
        get(target, name: string) {
          if (name === 'removeOperatorFile') {
            return (path: string, digest: string) => {
              if (path === INIT_RULES) {
                attempts += 1;
                throw new Error('EROFS: read-only file system');
              }
              return target.removeOperatorFile(path, digest);
            };
          }
          const value = Reflect.get(target, name);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect(await init(w, firstRun(w, DRAFT, kitArgs()))).toBe(EXIT.FAILED);
      expect(w.out).toContain("provision init: instance 'test' converged"); // the subject: the happy path reached its end
      expect(attempts).toBe(1);
      const failedAt = w.err.findIndex(line => line.startsWith('provision init: FAILED: '));
      expect(w.err[failedAt]).toContain('EROFS: read-only file system');
      expect(w.err.slice(failedAt + 1).filter(line => line.includes('could not be removed'))).toEqual([]);
      expect(w.err.filter(line => line.includes('could not be removed'))).toHaveLength(0);
    });

    test('a withdrawal that itself fails on the way out never replaces what ended the run: 130 stays 130, and the file and the command are named', async () => {
      const w = staged();
      const scripted = scriptedPrompter(operator(w));
      w.prompter = {
        ...scripted,
        confirm: async (question: string) => {
          if (question.includes(`Remove the kit ${KIT}`)) throw new Interrupted();
          return scripted.confirm(question);
        },
      };
      const io = w.world.io;
      (w.world as { io: InitWorld['io'] }).io = new Proxy(io, {
        get(target, name: string) {
          if (name === 'removeOperatorFile') {
            return (path: string, digest: string) => {
              if (path === INIT_RULES) throw new Error('EROFS: read-only file system');
              return target.removeOperatorFile(path, digest);
            };
          }
          const value = Reflect.get(target, name);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect(await init(w, firstRun(w, DRAFT, kitArgs()))).toBe(EXIT.INTERRUPTED);
      expect(w.err[0]).toBe(
        `provision init: ${INIT_RULES} (the rule that let the staged Bun of this install run) could not be removed: EROFS: read-only file system. Remove it: rm ${INIT_RULES} && fagenrules --load`,
      );
      expect(w.err[1]).toContain('STOPPED — you pressed Ctrl-C');
      // the end's attempt settles the rule: the run's `finally` does not try (and say) it again
      expect(w.err.filter(line => line.includes('could not be removed'))).toHaveLength(1);
    });

    // C8 campaign S4 F7: Ctrl-C before convergence (and every other run that did not converge) left
    // the file loaded until a later run converged; F2: so did the census, which said "nothing was
    // changed". The file is for the run it was written for: it goes as that run ends.
    const NOT_CONVERGED = `provision init: removed ${INIT_RULES} (the rule that let the Bun of this run run; install.sh writes it again when it runs again); fapolicyd was told to read its rules again (fagenrules --load), but that it did is NOT confirmed: the daemon applies a load moments later, and init does not wait to see it`;

    test('a run that did NOT converge (refused) withdraws it too, LAST — after the refusal is said; install.sh writes it again for the next run', async () => {
      const w = staged();
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, firstRun(w, DRAFT, ['--yes', ...kitArgs()]))).toBe(EXIT.REFUSED);
      expect(w.host.lstat(INIT_RULES)).toBeNull();
      expect(w.host.fapolicydDaemon.loaded.has(INIT_RULES)).toBe(false);
      expect(loadsAfterRemoval(w)).toBe(true);
      expect(w.out.at(-1)).toBe(NOT_CONVERGED);
    });

    test('Ctrl-C at the first question of a run: exit 130, the rule file withdrawn on the way out', async () => {
      const w = staged();
      const scripted = scriptedPrompter(operator(w));
      w.prompter = { ...scripted, choose: async () => { throw new Interrupted(); } };
      expect(await init(w, firstRun(w, DRAFT, kitArgs()))).toBe(EXIT.INTERRUPTED);
      expect(w.host.lstat(INIT_RULES)).toBeNull();
      expect(loadsAfterRemoval(w)).toBe(true);
      expect(w.out.at(-1)).toBe(NOT_CONVERGED);
      expect(w.err.join('\n')).toContain('STOPPED — you pressed Ctrl-C');
    });

    // C9 follow-up (install.sh d181c5fb3f removes only what it provably made): the census took the
    // instance lock to withdraw the file, creating <INIT_BASE>/<instance>/init.lock (+ owner record,
    // + the directories on a fresh host), which install.sh then left behind. The census creates,
    // changes and removes NOTHING; the file is install.sh's to put back (questions_undo).
    const treeOf = (w: World): string[] => [
      ...[...w.host.entries].map(([path, e]) => `${path} ${e.type} ${e.uid}:${(e as { gid?: number }).gid ?? ''} ${e.mode.toString(8)} ${Bun.hash(e.body ?? '')}`),
      ...[...w.host.lockIo.files].map(([path, f]) => `lock ${path} ${f.type} ${f.uid}:${f.gid} ${f.mode.toString(8)}`),
    ].sort();
    test('the census (--questions) creates no file — no instance lock, no directory — and leaves the rule file to install.sh', async () => {
      for (const w of [staged(), makeWorld()]) {
        const argv = [...firstRun(w, DRAFT), '--questions'];
        const before = treeOf(w);
        const lockPath = instanceLockPath(w.world.initBase, 'test');
        expect(before.some(line => line.includes(`${lockPath} `))).toBe(false); // a fresh host: no instance lock yet
        expect(await init(w, argv)).toBe(EXIT.OK);
        expect(treeOf(w)).toEqual(before);
        expect(hostMutations(w)).toEqual([]);
        expect(w.host.lockIo.calls).toEqual([]); // not even an open: the lock door is never reached
        expect(w.out.join('\n')).not.toContain(INIT_RULES);
      }
      expect(staged().host.body(INIT_RULES)).toBe(INIT_RULES_TEXT); // control: the file the census leaves is there
    });

    // Review 5efca2cddb..1f2927897d #4: a run refused by the footgun guards or by INIT_BASE's
    // ancestry took the instance lock in its `finally` (mkdir + owner record as root, under the
    // chain it had just refused to trust) to withdraw the file. It touches nothing.
    test('a run refused by the footgun guards or by refused.trust takes no lock, writes no owner record and leaves the file', async () => {
      const footgun = staged();
      footgun.proc.set('/proc/self/environ', 'PATH=/usr/bin\0BUN_OPTIONS=--preload x\0');
      const trust = staged();
      // the Bun, the code and the working directory elsewhere (trusted): only INIT_BASE's chain fails
      const away = trust.world as { -readonly [K in keyof InitWorld]: InitWorld[K] };
      away.execPath = '/opt/run/bun';
      away.codeDir = '/opt/run/init';
      away.cwd = '/opt/run';
      trust.host.seedFile('/opt/run/bun', '', 0o755);
      trust.host.seedDir('/opt/run/init');
      trust.proc.set('/proc/self/cmdline', '/opt/run/bun\0--no-env-file\0--no-install\0--config=/opt/run/empty.bunfig.toml\0cli.ts\0init\0test\0');
      trust.host.entries.set('/var/lib', { type: 'dir', uid: 1000, gid: 1000, mode: 0o755, body: '' });
      for (const [w, id] of [[trust, 'refused.trust'], [footgun, 'refused.start']] as const) {
        expect(await init(w, [...firstRun(w, DRAFT), '--questions']), id).toBe(EXIT.REFUSED);
        expect(w.err.join('\n'), id).toContain(id === 'refused.start' ? 'BUN_OPTIONS' : "above the guided install's state directory '/var/lib/dedalo_publication_host_init'");
        expect(w.host.body(INIT_RULES), id).toBe(INIT_RULES_TEXT);
        expect(w.host.calls.filter(call => /lock|removeOperatorFile|fagenrules/.test(call)), id).toEqual([]);
        expect(w.host.lockIo.calls, id).toEqual([]); // the lock door: no mkdir, no open, no owner record
      }
    });

    // beta9 review4 S2 follow-up: install.sh decides by its hand-over mark (<stage>/init_handover).
    // Taken at the CLI entry, an init that then ended at USAGE, with no world, at a footgun guard
    // or at INIT_BASE's ancestry left the staged rule, said by nothing. init takes it only once it
    // can own the rule (worldOfRun): every earlier exit leaves it, and install.sh undoes.
    test('the hand-over mark: every exit before the run owns the rule leaves it; a run past the guards takes it', async () => {
      const MARK = `${STAGE}/${INIT_HANDOVER_NAME}`;
      const marked = (w: World): World => { w.host.seedFile(MARK, '', 0o600); return w; };
      const leaves = async (label: string, w: World, argv: readonly string[], code: number, said: string, world: boolean = true) => {
        w.host.cwd = w.world.cwd;
        const ran = world ? await init(w, argv) : await runInit(argv, { out: line => w.out.push(line), err: line => w.err.push(line) });
        expect(ran, label).toBe(code);
        expect(w.err.join('\n'), label).toContain(said); // refused for THIS reason, not another
        // Review of 5d5736d463 S3 #6: a run given NO world never reached this host — the door to
        // the mark is the world's own (InitIo.takeHandover): for it only the refusal is measured.
        if (!world) return;
        expect(w.host.lstat(MARK), label).not.toBeNull();
        expect(w.host.calls, label).not.toContain('takeHandover');
      };
      expect(staged().world.cwd).toBe(STAGE); // the subject: init runs in the stage
      await leaves('bad flag', marked(staged()), ['test', '--no-such-flag'], EXIT.USAGE, '--no-such-flag');
      await leaves('unknown --decide', marked(staged()), ['test', '--decide', 'no.such=act'], EXIT.USAGE, '--decide no.such: no such item');
      await leaves('no world', marked(staged()), ['test'], EXIT.USAGE, 'no host to act on', false);
      const footgun = marked(staged());
      footgun.proc.set('/proc/self/environ', 'PATH=/usr/bin\0BUN_OPTIONS=--preload x\0');
      await leaves('footgun guard', footgun, [...firstRun(footgun, DRAFT), '--dry-run'], EXIT.REFUSED, 'BUN_OPTIONS');
      // INIT_BASE's chain alone fails: the Bun, the code and the stage (the cwd) elsewhere, trusted
      const trust = staged();
      const away = trust.world as { -readonly [K in keyof InitWorld]: InitWorld[K] };
      away.execPath = '/opt/run/bun';
      away.codeDir = '/opt/run/init';
      away.cwd = '/opt/run/stage';
      trust.host.seedFile('/opt/run/bun', '', 0o755);
      trust.host.seedDir('/opt/run/init');
      trust.host.seedDir('/opt/run/stage');
      trust.host.seedFile(`/opt/run/stage/${INIT_HANDOVER_NAME}`, '', 0o600);
      trust.proc.set('/proc/self/cmdline', '/opt/run/bun\0--no-env-file\0--no-install\0--config=/opt/run/stage/empty.bunfig.toml\0cli.ts\0init\0test\0');
      trust.host.entries.set('/var/lib', { type: 'dir', uid: 1000, gid: 1000, mode: 0o755, body: '' });
      trust.host.cwd = trust.world.cwd;
      expect(await init(trust, [...firstRun(trust, DRAFT), '--dry-run'])).toBe(EXIT.REFUSED);
      expect(trust.err.join('\n')).toContain("above the guided install's state directory");
      expect(trust.host.lstat(`/opt/run/stage/${INIT_HANDOVER_NAME}`)).not.toBeNull();
      expect(trust.host.calls).not.toContain('takeHandover');
      // past the guards: taken, before the run leaves the stage
      const owned = marked(staged());
      await init(owned, [...firstRun(owned, DRAFT), '--dry-run']);
      expect(owned.host.lstat(MARK)).toBeNull();
      expect(owned.host.calls).toContain('takeHandover');
    });

    // beta9 review5 S2: once init took the mark, a TERM (scope stop, group kill), a HUP (the ssh
    // session dropped) or a SIGINT outside a question killed it with the default disposition — no
    // `finally`, the rule left in rules.d, said by nothing. From the take on, each withdraws the
    // rule, then the process ends AS that signal (re-raised once nothing else listens).
    const signalsOf = (w: World): FakeStopSignals => w.world.signals as FakeStopSignals;
    /** A real run that receives `signal` at its Apply confirmation; `asking`: the question owns Ctrl-C. */
    const stoppedAtApply = (w: World, signal: 'SIGTERM' | 'SIGHUP' | 'SIGINT', asking = false) => {
      const seen = { ruleAtDelivery: null as string | null, raisedAfter: [] as string[], abandoned: [] as { stopSaid: boolean }[] };
      w.prompter = {
        ...scriptedPrompter(operator(w)),
        asking: () => asking,
        abandon: () => seen.abandoned.push({ stopSaid: w.err.some(line => line.startsWith('provision init: STOPPED')) }),
        confirm: async () => {
          signalsOf(w).deliver(signal);
          seen.ruleAtDelivery = w.host.lstat(INIT_RULES) === null ? null : 'there';
          signalsOf(w).runLater();
          seen.raisedAfter = [...signalsOf(w).raised];
          return false;
        },
      } as World['prompter'];
      return seen;
    };
    for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) {
      test(`${signal} after the take (not at a question): the rule withdrawn at once, the signal raised again — the process ends as ${signal}`, async () => {
        const w = staged();
        w.host.seedFile(`${STAGE}/${INIT_HANDOVER_NAME}`, '', 0o600);
        const seen = stoppedAtApply(w, signal);
        await init(w, firstRun(w, DRAFT));
        expect(seen.ruleAtDelivery).toBeNull(); // withdrawn in the handler, before the default disposition
        expect(seen.raisedAfter).toEqual([signal]);
        // review of 65653ae3d5 #1/#6: no question open → no stop line, no journal record (a step may be half-done)
        expect(w.err.join('\n')).not.toContain('provision init: STOPPED');
        expect(decodeJournal(w.host.body(JOURNAL) ?? '').records.map(row => row.item)).not.toContain(INTERRUPTED_ITEM);
        expect(seen.abandoned).toEqual([]);
        expect(w.host.lstat(`${STAGE}/${INIT_HANDOVER_NAME}`)).toBeNull();
        expect(signalsOf(w).armed()).toBe(0); // disarmed: the re-raise meets the default disposition
      });
    }
    // Review of 5d5736d463 S2 #4/#5: `converged = true` is set BEFORE endConverged's kit question
    // and last screen, and the handler took that flag for "withdrawn" — a TERM/HUP (or an INT with
    // no question open) there left the rule, the stage gone, said by nothing. The rule goes by its
    // actual state: at the kit question and during the last screen alike.
    for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) {
      test(`${signal} at the kit question of a CONVERGED run: the rule withdrawn at delivery, said once, the signal raised again`, async () => {
        const w = staged();
        w.host.seedFile(`${STAGE}/${INIT_HANDOVER_NAME}`, '', 0o600);
        const scripted = scriptedPrompter(operator(w));
        const seen = { ruleAtDelivery: 'unset' as string | null, raisedAfter: [] as string[], stageAtDelivery: 'unset' as string | null };
        w.prompter = {
          ...scripted,
          asking: () => false, // no question open (the asking side: the converged kit-question legs below)
          confirm: async (question: string) => {
            if (!question.includes(`Remove the kit ${KIT}`)) return scripted.confirm(question);
            seen.stageAtDelivery = w.host.lstat(STAGE) === null ? null : 'there';
            signalsOf(w).deliver(signal);
            seen.ruleAtDelivery = w.host.lstat(INIT_RULES) === null ? null : 'there';
            signalsOf(w).runLater();
            seen.raisedAfter = [...signalsOf(w).raised];
            return false;
          },
        } as World['prompter'];
        await init(w, firstRun(w, DRAFT, kitArgs()));
        expect(seen.stageAtDelivery).toBeNull(); // the subject: converged, the stage already removed
        expect(seen.ruleAtDelivery).toBeNull();
        expect(w.host.fapolicydDaemon.loaded.has(INIT_RULES)).toBe(false);
        expect(seen.raisedAfter).toEqual([signal]);
        expect(w.out.filter(line => line === WITHDRAWN)).toHaveLength(1); // the end's own attempt finds it gone: said once
        expect(w.err.join('\n')).not.toContain('provision init: STOPPED');
        expect(decodeJournal(w.host.body(JOURNAL) ?? '').records.map(row => row.item)).not.toContain(INTERRUPTED_ITEM);
      });
      test(`${signal} during the last screen of a CONVERGED run: the rule withdrawn at delivery, the signal raised again`, async () => {
        const w = staged();
        w.host.seedFile(`${STAGE}/${INIT_HANDOVER_NAME}`, '', 0o600);
        w.prompter = { ...scriptedPrompter(operator(w)), asking: () => false } as World['prompter'];
        const seen = { ruleAtDelivery: 'unset' as string | null, raisedAfter: [] as string[] };
        const code = await runInit(firstRun(w, DRAFT, kitArgs()), {
          out: line => {
            w.out.push(line);
            if (line !== "provision init: instance 'test' converged") return;
            signalsOf(w).deliver(signal);
            seen.ruleAtDelivery = w.host.lstat(INIT_RULES) === null ? null : 'there';
            signalsOf(w).runLater();
            seen.raisedAfter = [...signalsOf(w).raised];
          },
          err: line => w.err.push(line),
          world: () => w.world,
        });
        expect(code).toBe(EXIT.OK); // the fake raise kills nothing: the run goes on to its end
        expect(seen.ruleAtDelivery).toBeNull();
        expect(seen.raisedAfter).toEqual([signal]);
        expect(w.out.filter(line => line === WITHDRAWN)).toHaveLength(1);
        expect(w.err.join('\n')).not.toContain('provision init: STOPPED');
        expect(decodeJournal(w.host.body(JOURNAL) ?? '').records.map(row => row.item)).not.toContain(INTERRUPTED_ITEM);
      });
    }
    // C11 S4b F2: a TERM/HUP while init waited at a question ended 143/129 with only the shell's
    // "Terminated"/"Hangup" — no stop line, no command to run again. Said as a Ctrl-C there is
    // (stop line naming the signal, journal record, `then re-run:`), BEFORE the withdrawal and the re-raise.
    for (const [signal, said] of [
      ['SIGTERM', 'init received SIGTERM (a stop sent from outside — kill, a service manager) while a question waited'],
      ['SIGHUP', 'init received SIGHUP (its terminal or ssh session went away) while a question waited'],
    ] as const) {
      test(`${signal} at an open question: the same stop line and \`then re-run:\` as a Ctrl-C there, then the rule withdrawn and ${signal} raised again`, async () => {
        const w = staged();
        w.host.seedFile(`${STAGE}/${INIT_HANDOVER_NAME}`, '', 0o600);
        const seen = stoppedAtApply(w, signal, true);
        const stop = `provision init: STOPPED — ${said}. Nothing was changed after that point, and no later question was answered for you.`;
        // review of 65653ae3d5 #3/#7: the rule's state when the stop line is said — BEFORE the withdrawal
        const ruleAtStop: (string | null)[] = [];
        const push = w.err.push.bind(w.err);
        w.err.push = (...lines: string[]) => {
          if (lines.includes(stop)) ruleAtStop.push(w.host.lstat(INIT_RULES) === null ? null : 'there');
          return push(...lines);
        };
        await init(w, firstRun(w, DRAFT));
        expect(ruleAtStop).toEqual(['there']);
        // review #5: the question left as its Ctrl-C leaves it (cooked mode, line ended) BEFORE the stop line
        expect(seen.abandoned).toEqual([{ stopSaid: false }]);
        expect(w.err.filter(line => line === stop)).toHaveLength(1);
        const at = w.err.indexOf(stop);
        expect(w.err[at + 1]).toStartWith('provision init: the journal records where it stopped.');
        expect(w.err[at + 2]).toMatch(/^then re-run: .*install\.sh test\b/);
        const records = decodeJournal(w.host.body(JOURNAL) ?? '').records;
        expect(records).toContainEqual(expect.objectContaining({ item: INTERRUPTED_ITEM, phase: 'noop', detail: { reason: `stopped by ${signal} at a question: nothing was changed after this point` } }));
        expect(w.err.join('\n')).not.toContain('you pressed Ctrl-C');
        expect(seen.ruleAtDelivery).toBeNull(); // still withdrawn in the handler
        expect(seen.raisedAfter).toEqual([signal]); // still ends AS the signal
        expect(signalsOf(w).armed()).toBe(0);
      });
    }
    // Review2 of 74c1c15c8d #1/#2: the terminal gone with the HUP — abandon() throws (EIO). The stop is
    // still said and recorded, the rule still withdrawn, the signal still raised once.
    for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
      test(`${signal} at an open question whose terminal is gone (abandon throws EIO): stop line once, journal record, then re-run:, withdrawn, raised once`, async () => {
        const w = staged();
        w.host.seedFile(`${STAGE}/${INIT_HANDOVER_NAME}`, '', 0o600);
        const seen = stoppedAtApply(w, signal, true);
        const thrown: string[] = [];
        (w.prompter as { abandon?: () => void }).abandon = () => {
          thrown.push('EIO');
          throw Object.assign(new Error('write EIO'), { code: 'EIO' });
        };
        await init(w, firstRun(w, DRAFT));
        expect(thrown).toEqual(['EIO']); // the subject: abandon was reached, and threw
        const stops = w.err.filter(line => line.startsWith(`provision init: STOPPED — init received ${signal}`));
        expect(stops).toHaveLength(1);
        const at = w.err.indexOf(stops[0] as string);
        expect(w.err[at + 2]).toMatch(/^then re-run: .*install\.sh test\b/);
        const records = decodeJournal(w.host.body(JOURNAL) ?? '').records;
        expect(records).toContainEqual(expect.objectContaining({ item: INTERRUPTED_ITEM, detail: { reason: `stopped by ${signal} at a question: nothing was changed after this point` } }));
        expect(seen.ruleAtDelivery).toBeNull();
        expect(seen.raisedAfter).toEqual([signal]);
        expect(signalsOf(w).armed()).toBe(0);
      });
    }
    // Review of 65653ae3d5 #2/#4: the CONVERGED side — a TERM/HUP while the kit question waits is said
    // by interruptedAfterConverging with the signal's cause: no `then re-run:` (nothing to go on with).
    for (const [signal, said] of [
      ['SIGTERM', 'init received SIGTERM (a stop sent from outside — kill, a service manager) while a question waited'],
      ['SIGHUP', 'init received SIGHUP (its terminal or ssh session went away) while a question waited'],
    ] as const) {
      test(`${signal} at the OPEN kit question of a converged run: the converged stop line naming ${signal}, its journal record, no re-run line; the rule withdrawn after it; raised once`, async () => {
        const w = staged();
        w.host.seedFile(`${STAGE}/${INIT_HANDOVER_NAME}`, '', 0o600);
        const scripted = scriptedPrompter(operator(w));
        const stop = `provision init: STOPPED — ${said}. The install had already converged and nothing of it was undone; the kit was left in place and the last screen was not printed.`;
        const seen = { ruleAtDelivery: 'unset' as string | null, raisedAfter: [] as string[], ruleAtStop: [] as (string | null)[], abandoned: [] as { stopSaid: boolean }[] };
        let atKit = false;
        w.prompter = {
          ...scripted,
          asking: () => atKit,
          abandon: () => {
            seen.abandoned.push({ stopSaid: w.err.includes(stop) }); // review2 #3: its order, not only its count
          },
          confirm: async (question: string) => {
            if (!question.includes(`Remove the kit ${KIT}`)) return scripted.confirm(question);
            atKit = true;
            signalsOf(w).deliver(signal);
            seen.ruleAtDelivery = w.host.lstat(INIT_RULES) === null ? null : 'there';
            signalsOf(w).runLater();
            seen.raisedAfter = [...signalsOf(w).raised];
            atKit = false;
            return false;
          },
        } as World['prompter'];
        const push = w.err.push.bind(w.err);
        w.err.push = (...lines: string[]) => {
          if (lines.includes(stop)) seen.ruleAtStop.push(w.host.lstat(INIT_RULES) === null ? null : 'there');
          return push(...lines);
        };
        await init(w, firstRun(w, DRAFT, kitArgs()));
        expect(w.err.filter(line => line === stop)).toHaveLength(1);
        expect(seen.ruleAtStop).toEqual(['there']); // said before the withdrawal
        expect(seen.abandoned).toEqual([{ stopSaid: false }]);
        expect(w.err.filter(line => line.startsWith('then re-run: '))).toEqual([]);
        expect(w.err.join('\n')).not.toContain('you pressed Ctrl-C');
        const records = decodeJournal(w.host.body(JOURNAL) ?? '').records;
        expect(records).toContainEqual(expect.objectContaining({ item: INTERRUPTED_ITEM, phase: 'noop', detail: { reason: `stopped by ${signal} at the question about the kit: the install had converged` } }));
        expect(seen.ruleAtDelivery).toBeNull();
        expect(seen.raisedAfter).toEqual([signal]);
      });
    }
    test('SIGINT while a question is open is the question\'s: not withdrawn by the handler, not raised (its Ctrl-C ends the run through `finally`)', async () => {
      const w = staged();
      const seen = stoppedAtApply(w, 'SIGINT', true);
      await init(w, firstRun(w, DRAFT));
      expect(seen.ruleAtDelivery).toBe('there');
      expect(seen.raisedAfter).toEqual([]);
      expect(w.host.lstat(INIT_RULES)).toBeNull(); // the run's own way out withdrew it
      expect(signalsOf(w).armed()).toBe(0);
    });
    // Review of 5d5736d463 S3 #9: WHICH guard refused is pinned, and a positive control shows the
    // arming depends on it; arming comes right after the take (the mark gone when it arms).
    test('no handler before the take: a run refused by the guards arms nothing; the same run past them arms every stop signal, right after the take', async () => {
      const armings = (w: World): { signal: string; markThere: boolean }[] => {
        const rows: { signal: string; markThere: boolean }[] = [];
        const port = signalsOf(w);
        const on = port.on.bind(port);
        port.on = (signal, listener) => { rows.push({ signal, markThere: w.host.lstat(`${STAGE}/${INIT_HANDOVER_NAME}`) !== null }); on(signal, listener); };
        return rows;
      };
      const refused = staged();
      refused.host.seedFile(`${STAGE}/${INIT_HANDOVER_NAME}`, '', 0o600);
      refused.proc.set('/proc/self/environ', 'PATH=/usr/bin\0BUN_OPTIONS=--preload x\0');
      const refusedRows = armings(refused);
      expect(await init(refused, [...firstRun(refused, DRAFT), '--dry-run'])).toBe(EXIT.REFUSED);
      expect(refused.err.join('\n')).toContain('BUN_OPTIONS'); // THIS guard, not another refusal
      expect(refusedRows).toEqual([]);
      expect(refused.host.lstat(`${STAGE}/${INIT_HANDOVER_NAME}`)).not.toBeNull();
      // control: the same world without BUN_OPTIONS
      const control = staged();
      control.host.seedFile(`${STAGE}/${INIT_HANDOVER_NAME}`, '', 0o600);
      const controlRows = armings(control);
      await init(control, [...firstRun(control, DRAFT), '--dry-run']);
      expect(controlRows.map(row => row.signal)).toEqual([...STOP_SIGNALS]);
      expect(controlRows.every(row => !row.markThere)).toBe(true); // armed after the take, never before
      expect(control.host.calls).toContain('takeHandover');
    });
    // install.sh's backstop (f0931a3ea7) reads the verdict IN the stage after init returns: a run
    // that keeps the rule must leave the stage (and the verdict in it), or install.sh sees no
    // init_rule_kept and undoes a rule another run is using. Every path that writes it: a dry run
    // and a real run refused at the instance lock — neither holds the lock, and only a run that
    // holds it and converged removes the stage (cleanupAfterSuccess).
    for (const [label, dry] of [['a dry run', true], ['a real run refused at the busy lock', false]] as const) {
      test(`the kept verdict outlives the run (${label}): stage, verdict and rule all there when init returns; the mark taken`, async () => {
        const w = staged();
        w.host.seedFile(`${STAGE}/${INIT_HANDOVER_NAME}`, '', 0o600);
        const holder = acquireInstanceLockSync('test', 'ex', { base: w.world.initBase, io: w.world.lock, verb: 'init', uid: w.world.root.uid, gid: w.world.root.gid });
        try {
          await init(w, dry ? [...firstRun(w, DRAFT), '--dry-run'] : firstRun(w, DRAFT));
        } finally {
          holder.release();
        }
        expect(w.host.lstat(`${STAGE}/${INIT_HANDOVER_NAME}`)).toBeNull(); // the subject: the mark was taken
        expect(w.host.calls.filter(call => call.startsWith('markRuleKept '))).toEqual([`markRuleKept ${STAGE}`]);
        expect(w.host.lstat(STAGE)?.type).toBe('dir');
        expect(w.host.body(`${STAGE}/${INIT_RULE_KEPT_NAME}`)).toBe("another run of init holds the instance 'test': its rule file may be what that run runs by\n");
        expect(w.host.body(INIT_RULES)).toBe(INIT_RULES_TEXT);
      });
    }
    // The one rule init KEEPS on purpose — another run holds the instance — is said to install.sh in
    // the stage it took the mark from (`init_rule_kept`), never inferred.
    test('a run that took the mark and finds another run holding the instance writes init_rule_kept in the stage, with why', async () => {
      const w = staged();
      w.host.seedFile(`${STAGE}/${INIT_HANDOVER_NAME}`, '', 0o600);
      const holder = acquireInstanceLockSync('test', 'ex', { base: w.world.initBase, io: w.world.lock, verb: 'init', uid: w.world.root.uid, gid: w.world.root.gid });
      try {
        await init(w, [...firstRun(w, DRAFT), '--dry-run']);
      } finally {
        holder.release();
      }
      expect(w.host.body(INIT_RULES)).toBe(INIT_RULES_TEXT);
      expect(w.host.body(`${STAGE}/${INIT_RULE_KEPT_NAME}`)).toBe("another run of init holds the instance 'test': its rule file may be what that run runs by\n");
      // without a mark taken (not under install.sh's window), nothing is written
      const bare = staged();
      const other = acquireInstanceLockSync('test', 'ex', { base: bare.world.initBase, io: bare.world.lock, verb: 'init', uid: 0, gid: 0 });
      try {
        await init(bare, [...firstRun(bare, DRAFT), '--dry-run']);
      } finally {
        other.release();
      }
      expect(bare.host.lstat(`${STAGE}/${INIT_RULE_KEPT_NAME}`)).toBeNull();
    });

    // Review 11 S2 #1: the dry run's own withdrawal (no lock held → taken for that alone, without
    // waiting, released after) — the census no longer goes through it.
    test('a dry run (--dry-run) withdraws it as it ends, under the instance lock taken for that alone and released after', async () => {
      const w = staged();
      expect(await init(w, [...firstRun(w, DRAFT), '--dry-run'])).toBe(EXIT.DRIFT); // a fresh install: changes pending
      expect(w.host.lstat(INIT_RULES)).toBeNull();
      expect(w.host.fapolicydDaemon.loaded.has(INIT_RULES)).toBe(false);
      expect(loadsAfterRemoval(w)).toBe(true);
      expect(w.out.at(-1)).toBe(NOT_CONVERGED);
      expect(w.host.lockIo.calls.length).toBeGreaterThan(0); // the withdrawal took the lock (not vacuous)
      // RCY-368: the withdrawal IS the dry run's only write on the host — named, never invisible.
      expect(hostMutations(w)).toEqual(dryRunWithdrawal(INIT_RULES));
      // released: another taker gets it at once
      const after = acquireInstanceLockSync('test', 'ex', { base: w.world.initBase, io: w.world.lock, verb: 'init', uid: w.world.root.uid, gid: w.world.root.gid, waitMs: 0 });
      after.release();
    });

    test('a dry run while another run holds the instance leaves the file byte-equal: that run may be running by it', async () => {
      const w = staged();
      const holder = acquireInstanceLockSync('test', 'ex', { base: w.world.initBase, io: w.world.lock, verb: 'init', uid: w.world.root.uid, gid: w.world.root.gid });
      // review 14 #4: the withdrawal's lock is tried ONCE (waitMs 0) — it never waits for a holder.
      // The lock door's fake clock only moves when it sleeps: a wait (the 5 s default) moves it.
      const clockBefore = w.host.lockIo.clock;
      try {
        expect(await init(w, [...firstRun(w, DRAFT), '--dry-run'])).toBe(EXIT.DRIFT); // a fresh install: changes pending
      } finally {
        holder.release();
      }
      expect(w.host.lockIo.clock).toBe(clockBefore);
      expect(w.host.body(INIT_RULES)).toBe(INIT_RULES_TEXT);
      expect(w.host.calls).not.toContain(`removeOperatorFile ${INIT_RULES}`);
      // the file left to the holder: this dry run wrote nothing at all
      expect(hostMutations(w)).toEqual([]);
      expect(w.out.join('\n')).not.toContain(NOT_CONVERGED);
    });
  });

  test('a run that does not converge offers nothing', async () => {
    const w = makeWorld();
    w.host.seedFile(KIT, KIT_BYTES, 0o600);
    w.prompter = scriptedPrompter({ interactive: false });
    // --yes without a terminal: the decisions and secrets stay open → REFUSED, the kit untouched.
    expect(await init(w, firstRun(w, DRAFT, ['--yes', ...kitArgs()]))).toBe(EXIT.REFUSED);
    expect(w.host.lstat(KIT)?.type).toBe('file');
  });
});

/* ── P2: how a decision is asked (decision_class.ts, run.ts settleDecisions) ─────── */

describe('P2: settleDecisions asks only what has a real choice', () => {
  const MANUAL_ONLY: ItemOption = {
    id: 'manual',
    label: 'by hand',
    resolves: 'manual',
    effect: 'what choosing it does',
  };
  const base = { list: 'decision' as const, area: 'declaration' as const, title: 't', facts: [], commands: [], after: [], blocking: false, optional: false, operatorFile: false, hostWide: false };
  const items: Item[] = [
    { ...base, id: 'declaration.v2_port', title: 'a port only you can free', options: [MANUAL_ONLY], defaultOption: 'manual', blocking: true },
    {
      ...base,
      id: 'host.web',
      options: [
        { id: 'apache', label: 'apache', resolves: 'act', effect: 'what choosing it does' },
      ],
    },
    {
      ...base,
      id: 'declaration.layout',
      options: [
        { id: 'home', label: 'home', resolves: 'act', effect: 'what choosing it does' },
        { id: 'system', label: 'system', resolves: 'act', effect: 'what choosing it does' },
      ],
      defaultOption: 'home',
    },
    {
      ...base,
      id: 'web.vhost.0123abcd',
      options: [
        {
          id: 'act',
          label: 'do it',
          resolves: 'act',
          confirm: 'typed',
          effect: 'what choosing it does',
        },
        MANUAL_ONLY,
      ],
      defaultOption: 'act',
      operatorFile: true,
    },
  ];
  /** The same decisions, the by-hand one not blocking: the run goes on, so the others are asked. */
  const goesOn: Item[] = items.map(item => (item.id === 'declaration.v2_port' ? { ...item, blocking: false } : item));
  async function settle(choices: Record<string, string>, list: Item[] = goesOn) {
    const prompter = scriptedPrompter({ choices });
    const answers = new Map<string, string>();
    const unasked: Unasked = { needsAction: new Set(), auto: new Map() };
    let recomputed = 0;
    await settleDecisions(prompter, { items: list }, answers, unasked, current => {
      recomputed += 1;
      return current;
    });
    return { prompter, answers, unasked, recomputed };
  }

  test('a manual-only decision is never prompted: answered manual, recorded as needs-action', async () => {
    const { prompter, answers, unasked } = await settle({});
    expect(prompter.asked.some(line => line.includes('declaration.v2_port'))).toBe(false);
    expect(answers.get('declaration.v2_port')).toBe('manual');
    expect([...unasked.needsAction]).toEqual(['declaration.v2_port']);
  });

  test('C6: a prerequisite only the operator can provide is found BEFORE the first question — nothing is asked, so nothing is asked twice', async () => {
    // The blocking by-hand item comes first, as the host's own requirements do (polkitd, Debian 13).
    const { prompter, answers, unasked } = await settle({ 'declaration.layout': SCRIPTED_ENTER, 'web.vhost.0123abcd': 'act' }, items);
    expect(prompter.asked).toEqual([]);
    expect([...unasked.needsAction]).toEqual(['declaration.v2_port']);
    expect(answers.has('declaration.layout')).toBe(false);
    expect(answers.has('web.vhost.0123abcd')).toBe(false);
    expect(stopsBeforeQuestions(items, answers, unasked)).toBe(true);
    // The census goes on past it (run.ts listQuestions): the questions the run asks once it is provided.
    const census = scriptedPrompter({ choices: { 'declaration.layout': SCRIPTED_ENTER, 'web.vhost.0123abcd': 'act' } });
    await settleDecisions(census, { items }, new Map(), { needsAction: new Set(), auto: new Map() }, current => current, { stopAtPrerequisite: false });
    expect(census.asked.filter(line => line.startsWith('choose '))).toEqual(['choose declaration.layout', 'choose web.vhost.0123abcd']);
    // Not blocking, or optional: the run goes on, the questions are asked.
    expect(stopsBeforeQuestions(goesOn, new Map([['declaration.v2_port', 'manual']]), { needsAction: new Set(['declaration.v2_port']) })).toBe(false);
  });

  test('a single-option decision (not manual, not typed) is resolved without asking: "auto: the only option"', async () => {
    const { prompter, answers, unasked } = await settle({});
    expect(prompter.asked.some(line => line.includes('host.web'))).toBe(false);
    expect(answers.get('host.web')).toBe('apache');
    expect([...unasked.auto]).toEqual([['host.web', 'apache']]);
  });

  test('Enter takes the default of an ordinary decision; Enter is refused on a typed one (it stays open)', async () => {
    const { prompter, answers, recomputed } = await settle({ 'declaration.layout': SCRIPTED_ENTER, 'web.vhost.0123abcd': SCRIPTED_ENTER });
    expect(answers.get('declaration.layout')).toBe('home');
    expect(answers.has('web.vhost.0123abcd')).toBe(false);
    expect(prompter.asked).toEqual(['choose declaration.layout', 'enter declaration.layout=home', 'choose web.vhost.0123abcd', 'enter refused web.vhost.0123abcd']);
    // Every answer, asked or not, recomputes the list (an answer can bring a new decision).
    expect(recomputed).toBe(3);
  });

  test('a typed decision answered by typing is taken; --decide-style answers given beforehand are never re-asked', async () => {
    const { answers } = await settle({ 'declaration.layout': 'system', 'web.vhost.0123abcd': 'act' });
    expect(answers.get('web.vhost.0123abcd')).toBe('act');
    const prompter = scriptedPrompter({});
    const given = new Map([['declaration.v2_port', 'manual'], ['host.web', 'apache'], ['declaration.layout', 'system'], ['web.vhost.0123abcd', 'manual']]);
    const unasked: Unasked = { needsAction: new Set(), auto: new Map() };
    await settleDecisions(prompter, { items: goesOn }, given, unasked, current => current);
    expect(prompter.asked).toEqual([]);
    expect([unasked.needsAction.size, unasked.auto.size]).toEqual([0, 0]);
  });

  test("rerunCommand: root's kept install.sh once keep_ref wrote it, else the operator's first command named (RCZ-053)", () => {
    const kept = '/var/lib/dedalo_publication_host_init/test/kept/install.sh';
    expect(rerunCommand('test', kept)).toBe(`sh ${kept} test`);
    const NO_KEPT = 'sh install.sh test --source <dir> (or --kit <file>), once';
    expect(rerunCommand('test', null)).toStartWith(NO_KEPT);
    // C8 S2 F2: install.sh's own line, quoted back exactly — and only that line.
    const line = `cd '/root/my kits' && sh install.sh test --kit kit.tar.gz --kit-sha256 ${'a'.repeat(64)}`;
    expect(rerunCommand('test', null, `${line}\n`)).toBe(line);
    expect(rerunCommand('test', kept, `${line}\n`)).toBe(`sh ${kept} test`); // no source given to this run, or all of it in place
    // RDA-536: a run whose source is not kept yet is repeated with it, never with the previous release's copy.
    expect(rerunCommand('test', kept, `${line}\n`, true)).toBe(line);
    expect(rerunCommand('test', kept, null, true)).toStartWith('sh install.sh test --source <dir> (or --kit <file>), the one you gave this run');
    for (const bad of ['', 'sh install.sh test\n', `${line}\n${line}\n`, `${line}\u001b[2J`, `rm -rf / ; ${line}`, `cd /root && sh ${'x'.repeat(5000)}`]) {
      expect(invocationLine(bad), JSON.stringify(bad.slice(0, 40))).toBeNull();
      expect(rerunCommand('test', null, bad)).toStartWith(NO_KEPT);
    }
    // Q9 (owner ruling 2026-12-17): no fallback — a quoted line without --source/--kit (the old
    // re-run, from the copy in agent_dir) is never given back; the operator runs once with a source.
    const oldRerun = 'cd /root && sh /home/example.org/host_agent/deploy/install.sh test';
    expect(invocationLine(oldRerun)).toBe(oldRerun);
    expect(rerunCommand('test', null, `${oldRerun}\n`)).toStartWith(NO_KEPT);
    expect(rerunCommand('test', null, `cd /root && sh install.sh test --source=/root/src\n`)).toBe('cd /root && sh install.sh test --source=/root/src');
  });
});

describe('RDA-536: a run given a new source that stops is repeated with that source, not with the previous release', () => {
  const UPGRADE = `cd /root && sh install.sh test --kit new.tar.gz`;
  async function upgrade(prepare: (w: World) => void): Promise<{ readonly w: World; readonly code: number; readonly said: string }> {
    const w = makeWorld();
    useOperator(w);
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(w.host.lstat(`${INIT}/test/kept/install.sh`)).not.toBeNull();
    sourceMode(w);
    w.host.seedFile(`${SOURCE}/publication/host_agent/src/new_in_this_version.ts`, 'export {};\n');
    w.host.seedFile(`${STAGE}/invocation`, `${UPGRADE}\n`, 0o600);
    w.out.length = 0;
    w.err.length = 0;
    useOperator(w);
    prepare(w);
    const code = await init(w, firstRun(w));
    return { w, code, said: [...w.out, ...w.err].join('\n') };
  }
  test('a failure (the restart): the old code is back, and the command names the new kit', async () => {
    const { w, code, said } = await upgrade(run => run.host.restartFails.add('dedalo-publication-host-test'));
    expect(code).toBe(EXIT.FAILED);
    expect(w.host.lstat(`${w.layout.agentDir}/src/new_in_this_version.ts`)).toBeNull();
    expect(said).toContain(`then re-run: ${UPGRADE}`);
    expect(said).not.toContain('then re-run: sh /var/lib');
  });
  test('converged: the new code is in place, and the kept copy (now this version) is the command', async () => {
    const { w, code, said } = await upgrade(() => {});
    expect(code).toBe(EXIT.OK);
    expect(w.host.lstat(`${w.layout.agentDir}/src/new_in_this_version.ts`)).not.toBeNull();
    expect(said).not.toContain(UPGRADE);
  });
});

describe('P2 in a whole run', () => {
  test('a blocking manual-only refusal is not asked: listed under "needs your action" with the re-run command; REFUSED', async () => {
    // case 9b's re-run, without the operator typing `manual` for provision.apply.
    const missing = '/srv/no_such_parent/media';
    const declaration = { ...expectedV2Only(PROFILES.el), media: { mode: 'copy' as const, root: missing } };
    const w = makeWorld({ os: 'el', declaration });
    w.host.entries.delete(missing);
    w.host.entries.delete(dirname(missing));
    const { apis: _apis, ...v2Draft } = DRAFT;
    const draft = { ...v2Draft, media: { mode: 'copy' as const, root: missing } };
    useOperator(w);
    expect(await init(w, firstRun(w, draft))).toBe(EXIT.REFUSED);
    w.out.length = 0;
    w.err.length = 0;
    sourceMode(w);
    useOperator(w);
    const mutationsBefore = hostMutations(w).length;
    expect(await init(w, firstRun(w, draft))).toBe(EXIT.REFUSED);
    expect(w.prompter.asked?.some(line => line.includes('provision.apply'))).toBe(false);
    expect(listOf(w, 'provision.apply')).toBe(4);
    // Init answered it, not the operator: nothing is done this time (no confirmation even asked).
    expect(hostMutations(w).length).toBe(mutationsBefore);
    expect(w.prompter.asked?.some(line => line.startsWith('confirm '))).toBe(false);
    expect(w.err.at(-3)).toContain(
      'these need your action before anything is done: provision apply is refused',
    );
    // C11 S2#5: shown once — in the report's list 4 — and the command once, in the refusal.
    const at = w.out.findIndex(line => line.startsWith('4. needs your action ('));
    expect(at).toBeGreaterThanOrEqual(0);
    const summary = w.out.slice(at);
    expect(summary).toContain('  provision apply is refused (nothing is changed until this is settled)');
    // Q8 (owner ruling 2026-12-17): the apply command printed is never a bare Bun on agent_dir — and
    // while no run has kept install.sh, never the kept copy either: the one first run that keeps it.
    const screen = [...w.out, ...w.err].join('\n');
    expect(screen).toContain('sh install.sh test --source <dir> (or --kit <file>), once');
    expect(screen).not.toContain('kept/install.sh');
    expect(screen).not.toMatch(/(^|\s)(bun run )?provision apply test\b/m);
    expect(summary.join('\n')).toContain(`parent directory '${dirname(missing)}' of '${missing}' does not exist`);
    expect(w.out.some(line => line.startsWith('needs your action ('))).toBe(false);
    expect(w.err.at(-2)).toStartWith('then re-run: sh ');
    expect(w.err.at(-2)).toContain(' test');
    expect(journalText(w)).not.toContain('api_config.v2_env');
    // Once a run has kept install.sh, the same stop names root's kept copy `apply`.
    w.host.seedFile(`${INIT}/test/kept/install.sh`, WHOLE_INSTALL_SH, 0o600);
    w.out.length = 0;
    w.err.length = 0;
    useOperator(w);
    expect(await init(w, firstRun(w, draft))).toBe(EXIT.REFUSED);
    const keptScreen = [...w.out, ...w.err].join('\n');
    expect(keptScreen).toContain(`sh ${INIT}/test/kept/install.sh test apply`);
    expect(keptScreen).not.toMatch(/(^|\s)(bun run )?provision apply test\b/m);
    // Review finding 6: a kept copy cut short (empty, or its trailer lost) is never named — the first
    // run that keeps a whole one is, saying why.
    for (const cut of ['#!/bin/sh\n', '']) {
      w.host.seedFile(`${INIT}/test/kept/install.sh`, cut, 0o600);
      w.out.length = 0;
      w.err.length = 0;
      useOperator(w);
      expect(await init(w, firstRun(w, draft))).toBe(EXIT.REFUSED);
      const cutScreen = [...w.out, ...w.err].join('\n');
      expect(cutScreen).not.toContain('kept/install.sh');
      expect(cutScreen).toContain('sh install.sh test --source <dir> (or --kit <file>), once: root keeps no whole copy of install.sh for this instance (none yet, or one cut short)');
    }
  });

  test('a blocking manual-only decision with almost nothing after it still stops the run before anything is done', async () => {
    // case 13 on a terminal: only init.keep_ref runs after declaration.vhost, so an EXPLICIT manual
    // would let the rest run; init's own manual answer must not.
    const w = makeWorld();
    w.serverLine = 'other.org';
    w.host.seedFile(w.profile.vhost, '<VirtualHost *:443>\n  ServerName other.org\n  ServerAlias example.org\n  SSLEngine on\n</VirtualHost>\n');
    useOperator(w);
    const code = await init(w, firstRun(w));
    expect(code).toBe(EXIT.REFUSED);
    expect(w.prompter.asked?.some(line => line.includes('declaration.vhost'))).toBe(false);
    expect(hostMutations(w)).toEqual([]);
    expect(w.out.join('\n')).not.toContain('converged');
    const at = w.out.findIndex(line => line.startsWith('4. needs your action ('));
    expect(w.out.slice(at).some(line => line.startsWith('  the vhost that serves example.org'))).toBe(true);
    // C8 S2 F1: a stop names only what stops it — an optional item (the pairing by hand) belongs to
    // the run that gets through, and may name what this install has not created yet.
    const stop = w.err.find(line => line.includes('these need your action before anything is done: ')) as string;
    expect(stop).toContain('the vhost that serves example.org');
    expect(stop).not.toContain('pair the agent with the work system');
  });

  test('without a terminal nothing is answered for the operator (--yes resolves no decision): the blocking manual-only decision stays open', async () => {
    const w = makeWorld();
    w.serverLine = 'other.org';
    w.host.seedFile(w.profile.vhost, '<VirtualHost *:443>\n  ServerName other.org\n  ServerAlias example.org\n  SSLEngine on\n</VirtualHost>\n');
    expect(await init(w, firstRun(w, DRAFT, ['--yes']))).toBe(EXIT.REFUSED);
    expect(w.err[0]).toContain(
      'need your decision before anything is done: the vhost that serves example.org',
    );
    expect(w.out.some(line => line.startsWith('needs your action ('))).toBe(false);
    expect(hostMutations(w)).toEqual([]);
    // The report says the same as the refusal (review lane A): an open decision in list 3, never
    // "4. needs your action … they are not asked"; named under "you decide"; the refusal names
    // the by-hand work and the re-run command.
    expect(listOf(w, 'declaration.vhost')).toBe(3);
    expect(w.out.some(line => line.startsWith('4. '))).toBe(false);
    // The summary names it under what the operator decides, never under "only you can do".
    const left =
      w.out.find((line) => line.startsWith('provision init: ') && line.includes('you decide: ')) ??
      '';
    expect(left).toContain('the vhost that serves example.org');
    expect(left).not.toContain('only you can do');
    expect(reportOf(w, 'declaration.vhost').join('\n')).toContain('--decide declaration.vhost=manual');
    const cannot = w.err.find((line) =>
      line.startsWith(
        'provision init: init cannot do this for you (the vhost that serves example.org)',
      ),
    );
    expect(cannot).toContain('then: sh install.sh test');
  });

  test('a dry run ON a terminal previews the interactive run: the manual-only decision is in list 4', async () => {
    const w = makeWorld();
    w.serverLine = 'other.org';
    w.host.seedFile(w.profile.vhost, '<VirtualHost *:443>\n  ServerName other.org\n  ServerAlias example.org\n  SSLEngine on\n</VirtualHost>\n');
    useOperator(w);
    expect(await init(w, firstRun(w, DRAFT, ['--dry-run']))).toBe(EXIT.DRIFT);
    expect(listOf(w, 'declaration.vhost')).toBe(4);
    expect(w.prompter.asked ?? []).toEqual([]);
  });

  test('Enter on an ordinary decision takes its default; Enter on the typed vhost edit is refused and the file is untouched', async () => {
    const w = makeWorld();
    const before = w.host.body(w.profile.vhost);
    w.prompter = scriptedPrompter({ ...operator(w), choices: { 'api_config.v1_db_transport': SCRIPTED_ENTER, [vhostId(w)]: SCRIPTED_ENTER, 'home.root': 'act' } });
    const code = await init(w, firstRun(w));
    expect(w.prompter.asked).toContain(`enter refused ${vhostId(w)}`);
    expect(w.prompter.asked?.some(line => line.startsWith('enter api_config.v1_db_transport='))).toBe(true);
    expect(w.host.body(w.profile.vhost)).toBe(before);
    expect(code).toBe(EXIT.REFUSED);
    expect(w.err.join('\n')).toContain(vhostId(w));
  });
});

/* ── the review of 1f882bd3bb: what "by hand" holds back ─────────────────────────── */

describe('declaration.write answered "keep the file on this server" (the draft differs from the host)', () => {
  const DECLARATION = '/etc/dedalo_publication_host/test.json';
  /** A draft whose v2 account differs: every later step would be planned from ANOTHER layout than the host's. (Another v2.unit is refused: RDA-800.) */
  const OTHER: DraftDeclaration = { ...DRAFT, v2: { user: 'other_v2' } };

  async function rerunWithDraft(answer: 'manual' | 'act') {
    const w = await converged();
    const declared = w.host.body(DECLARATION);
    sourceMode(w);
    useOperator(w, { 'declaration.write': answer });
    const before = hostMutations(w).length;
    const code = await init(w, firstRun(w, OTHER));
    return { w, declared, code, mutations: hostMutations(w).slice(before) };
  }

  test('nothing planned from the draft runs: no provision apply, no API configuration, no vhost edit, no restart, no pairing — REFUSED, in words', async () => {
    const { w, declared, code, mutations } = await rerunWithDraft('manual');
    expect(code).toBe(EXIT.REFUSED);
    // The file is the host's own, byte for byte, and no dependent acted on the draft's layout.
    expect(w.host.body(DECLARATION)).toBe(declared);
    expect(
      mutations.filter(
        (call) =>
          /^(restart|reload|start|enable|daemon-reload|pair|setsebool|a2enmod|semanage import) /.test(
            call,
          ) || call === 'daemon-reload',
      ),
    ).toEqual([]);
    expect(
      mutations.filter(
        (call) =>
          call.includes('/etc/dedalo_publication_host/') ||
          call.includes('/etc/systemd/') ||
          call.includes('/etc/apache2/'),
      ),
    ).toEqual([]);
    expect(w.host.pairCalls).toEqual([]);
    const refusal = w.err.at(-2) ?? '';
    expect(refusal).toStartWith('provision init: REFUSED — not done: ');
    expect(refusal).toContain(
      `they wait for the draft differs from ${DECLARATION}, which you chose to do by hand`,
    );
    // The block says how to keep the host's file: a fact, never prose printed as a `$` command.
    const block = reportOf(w, 'declaration.write');
    expect(block.join('\n')).toContain('run init again WITHOUT --draft');
    expect(block.filter((line) => line.trimStart().startsWith('$ '))).toEqual([]);
    expect(block[0]).toContain('(nothing is changed until this is settled)');
  });

  test('control — answered "use the draft", the same run DOES rewrite the file and apply it (the hold-back is the answer\'s, not the scenario\'s)', async () => {
    const { w, declared, code, mutations } = await rerunWithDraft('act');
    expect(code).toBe(EXIT.OK);
    expect(w.host.body(DECLARATION)).not.toBe(declared);
    expect(w.host.body(DECLARATION)).toContain('other_v2');
    expect(mutations.length).toBeGreaterThan(0);
  });

  test('without a terminal and without an answer nothing is done at all: the question is named with its --decide', async () => {
    const w = await converged();
    const declared = w.host.body(DECLARATION);
    sourceMode(w);
    w.prompter = scriptedPrompter({ interactive: false });
    const before = hostMutations(w).length;
    expect(await init(w, firstRun(w, OTHER, ['--yes']))).toBe(EXIT.REFUSED);
    expect(hostMutations(w).length).toBe(before);
    expect(w.host.body(DECLARATION)).toBe(declared);
    expect(w.err[0]).toContain(
      `these need your decision before anything is done: the draft differs from ${DECLARATION}`,
    );
    expect(w.err.join('\n')).toContain('--decide declaration.write=<act | manual>');
  });
});

describe('provision.apply refused by a hand-edited file: init never answers it and goes on', () => {
  test('on a terminal: not asked, nothing done (no restart, no pairing), listed under "needs your action" — REFUSED', async () => {
    const w = await converged();
    // A provisioned file changed after it was written: the plan refuses with "edited by hand".
    const unit = w.layout.agentUnitPath;
    w.host.seedFile(unit, `${w.host.body(unit)}\n# changed by hand\n`);
    useOperator(w);
    const before = hostMutations(w).length;
    const code = await init(w, ['test']);
    expect(reportOf(w, 'provision.apply').join('\n')).toContain('edited by hand');
    expect(listOf(w, 'provision.apply')).toBe(4);
    expect(code).toBe(EXIT.REFUSED);
    expect(hostMutations(w).length).toBe(before);
    expect(w.prompter.asked?.some((line) => line.includes('provision.apply'))).toBe(false);
    expect(w.err.at(-3)).toContain(
      'these need your action before anything is done: a provisioned file was edited by hand',
    );
  });
});

/* ── internal words stay internal: every line every case above printed ────────────── */

/* ── the API databases: names from the draft, one read-only account (owner 2026-11-28) ── */

describe("the API databases: the draft carries only their NAMES; the account is the APIs' own, read-only, asked once", () => {
  // Measured, C5 baseline runs: v1 asked every database answer again right after v2's, an
  // unexplained `v1 API entity`, and no prior word that a MariaDB is needed (Ubuntu 24.04 F8,
  // Debian 13 F5). Owner decision 2026-11-28: the draft carries ONLY the database names.
  const DATABASES = { v2: ['web_museum', 'web_shop'], v1: 'web_museum' };
  const P = SECRET_PROMPTS;
  const questions = (prompter: { readonly asked: string[] }) => prompter.asked.filter(line => /^(visible|secret) /.test(line));
  function typed(w: World, visible: Record<string, string> = {}, secrets: Record<string, string> = {}) {
    const answers = operator(w);
    const prompter = scriptedPrompter({
      ...answers,
      visible: { [P.v2.user]: 'web_ro', ...visible },
      secrets: { [P.v2.password]: PASSWORD, [P.v1.webUserCode]: WEB_CODE, ...secrets },
    });
    w.prompter = prompter;
    return prompter;
  }
  /** A MariaDB on this server: discovery finds its socket file (lstat: neither file, directory nor link). */
  function localMariadb(): World {
    const w = makeWorld();
    w.host.seedDir('/run/mysqld');
    w.host.entries.set('/run/mysqld/mysqld.sock', { type: 'other' as never, uid: 0, gid: 0, mode: 0o777, body: '' });
    return w;
  }
  const v2Env = (w: World) => w.host.body(join(w.layout.state.apis.v2.shared, 'v2.env')) ?? '';
  const v1Config = (w: World) => w.host.body(join(w.layout.v1!.dirs.shared, 'server_config_api.php')) ?? '';

  test('names in the draft: NO name is asked; the account and its password are asked ONCE for both APIs; the exact statements are printed', async () => {
    const w = localMariadb();
    const prompter = typed(w);
    expect(await init(w, firstRun(w, { ...DRAFT, databases: DATABASES }))).toBe(EXIT.OK);
    // The socket found is said, never asked; one account (v1's is the same: said, not asked), one password, v1's code.
    expect(questions(prompter)).toEqual([
      `visible ${P.v2.user}`,
      `secret ${P.v2.password}`,
      `secret ${P.v1.webUserCode}`,
    ]);
    expect(w.out).toContain(sameAccountFact('web_ro'));
    // …and how v1 reaches MariaDB is a fact of this server, not a question (C6).
    expect(prompter.asked).not.toContain('choose api_config.v1_db_transport');
    expect(listOf(w, 'api_config.v1_db_transport')).toBe(1);
    const out = w.out.join('\n');
    // The names are facts: stated in the plan and before the questions, never asked.
    expect(reportOf(w, 'api_config.v2_env').join('\n')).toContain('the work system named, in the draft, the databases it reads: web_museum, web_shop');
    expect(reportOf(w, 'api_config.v2_env').join('\n')).toContain('needs a MariaDB it can reach: one answers on this server (its socket file is /run/mysqld/mysqld.sock)');
    expect(v2Env(w)).toContain("DB_SOCKET='/run/mysqld/mysqld.sock'");
    expect(out).toContain('  API v1 reaches MariaDB through the socket file /run/mysqld/mysqld.sock');
    expect(w.out).toContain(foundSocketFact('v2', '/run/mysqld/mysqld.sock'));
    expect(out).toContain('as the work system named them in the draft (not asked): web_museum, web_shop');
    // Why read-only, and why not the work system's account.
    expect(out).toContain('It is NOT the account the work system uses, and it must be able to READ only');
    expect(out).toContain('a read-only account could not change or delete what is published');
    // The exact statements: the typed account, each named database, the host part of a socket.
    for (const line of [
      "CREATE USER IF NOT EXISTS 'web_ro'@'localhost' IDENTIFIED BY '<the password you will type next>';",
      "GRANT SELECT ON `web\\_museum`.* TO 'web_ro'@'localhost';",
      "GRANT SELECT ON `web\\_shop`.* TO 'web_ro'@'localhost';",
    ]) {
      expect(w.out.map(printed => printed.trim())).toContain(line);
    }
    expect(out).not.toMatch(/GRANT (?!SELECT ON)/);
    expect(out).not.toContain(PASSWORD);
    // The statements come BEFORE the password is asked… (the output and the questions interleave
    // in `asked` order only; the statements are printed by the time the run ends, and the
    // password question's own why refers to them).
    // What was written: the draft's names, the ONE account and password in both files.
    expect(v2Env(w)).toContain("DB_NAMES='web_museum,web_shop'");
    expect(v2Env(w)).toContain("DB_USER='web_ro'");
    expect(v2Env(w)).toContain(`DB_PASSWORD='${PASSWORD}'`);
    expect(v1Config(w)).toContain("$DEFAULT_DDBB = 'web_museum';");
    expect(v1Config(w)).toContain("define('MYSQL_DEDALO_USERNAME_CONN', 'web_ro');");
    expect(v1Config(w)).toContain(`define('MYSQL_DEDALO_PASSWORD_CONN', '${PASSWORD}');`);
    // v1's entity is not asked: the instance name.
    expect(v1Config(w)).toContain("define('API_ENTITY', 'test');");
  });

  test('EVERY question asked says why first (the items\' contract, held for the typed questions too)', async () => {
    const w = makeWorld(); // no local socket: host and port are asked too
    const prompter = typed(w, { [P.v2.names]: 'web_one', [P.v1.user]: 'web_v1' }, { [P.v1.password]: PASSWORD });
    await init(w, firstRun(w));
    const asked = questions(prompter).map(line => line.replace(/^(visible|secret) /, ''));
    expect(asked.length).toBeGreaterThanOrEqual(6);
    const table = new Map(allApiQuestions().map(row => [row.label, row.why]));
    for (const label of asked) {
      expect(table.has(label), label).toBe(true);
      expect(w.out, label).toContain(`Why this is asked: ${table.get(label)}`);
    }
  });

  test('no names in the draft: they are asked, as before — and the plan says so', async () => {
    const w = makeWorld();
    const prompter = typed(w, { [P.v2.names]: 'web_one, web_two' });
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(questions(prompter)).toContain(`visible ${P.v2.names}`);
    expect(questions(prompter)).toContain(`visible ${P.v1.db}`);
    expect(reportOf(w, 'api_config.v2_env').join('\n')).toContain('the draft names no database: init asks for the name after you confirm the changes');
    expect(v2Env(w)).toContain("DB_NAMES='web_one,web_two'");
    // v1's default database is proposed from v2's first name (Enter).
    expect(v1Config(w)).toContain("$DEFAULT_DDBB = 'web_one';");
  });

  test('v1 decided over the network (--decide), a different account for it: its own password is asked, and each account gets its own statements', async () => {
    const w = localMariadb();
    const prompter = typed(w, { [P.v1.user]: 'web_v1' }, { [P.v1.password]: 'another-password-9' });
    expect(await init(w, firstRun(w, { ...DRAFT, databases: DATABASES }, ['--decide', 'api_config.v1_db_transport=tcp']))).toBe(EXIT.OK);
    expect(questions(prompter)).toContain(`visible ${P.v1.user}`);
    expect(questions(prompter)).toContain(`secret ${P.v1.password}`);
    const printed = w.out.map(line => line.trim());
    expect(printed).toContain("GRANT SELECT ON `web\\_shop`.* TO 'web_ro'@'localhost';");
    expect(printed).toContain("GRANT SELECT ON `web\\_museum`.* TO 'web_v1'@'127.0.0.1';");
    expect(printed).not.toContain("GRANT SELECT ON `web\\_shop`.* TO 'web_v1'@'127.0.0.1';");
    expect(v1Config(w)).toContain("define('MYSQL_DEDALO_PASSWORD_CONN', 'another-password-9');");
    expect(v2Env(w)).toContain(`DB_PASSWORD='${PASSWORD}'`);
  });

  test('v1 over TCP beside v2 on the socket: the account is created at BOTH host parts', async () => {
    const w = localMariadb();
    w.prompter = scriptedPrompter({ ...operator(w), visible: { [P.v2.user]: 'web_ro' }, secrets: { [P.v2.password]: PASSWORD, [P.v1.webUserCode]: WEB_CODE } });
    expect(await init(w, firstRun(w, { ...DRAFT, databases: DATABASES }, ['--decide', 'api_config.v1_db_transport=tcp']))).toBe(EXIT.OK);
    const printed = w.out.map(line => line.trim());
    expect(printed).toContain("CREATE USER IF NOT EXISTS 'web_ro'@'localhost' IDENTIFIED BY '<the password you will type next>';");
    expect(printed).toContain("CREATE USER IF NOT EXISTS 'web_ro'@'127.0.0.1' IDENTIFIED BY '<the password you will type next>';");
    expect(printed).toContain("GRANT SELECT ON `web\\_museum`.* TO 'web_ro'@'127.0.0.1';");
  });

  test('an account name outside its grammar: refused by name, never shown; nothing written, both files stay open', async () => {
    const w = makeWorld();
    typed(w, { [P.v2.user]: "web'ro" });
    expect(await init(w, firstRun(w, { ...DRAFT, databases: DATABASES }))).toBe(EXIT.REFUSED);
    expect(w.err.join('\n')).toContain('api config: the account:');
    expect([...w.out, ...w.err].join('\n')).not.toContain("web'ro");
    expect(w.host.lstat(join(w.layout.state.apis.v2.shared, 'v2.env'))).toBeNull();
  });
});

/* ── what init remembers of a draft: the work system and the database names ───────── */

/* ── init creates the databases and the APIs' account itself (owner 2026-11-30) ────── */

describe('init creates the databases and the read-only account itself, where it is MariaDB\'s administrator (owner decision 2026-11-30)', () => {
  const DATABASES = { v2: ['web_museum', 'web_shop'], v1: 'web_museum' };
  const P = SECRET_PROMPTS;
  /** A random source a gate can replay: the same bytes for the same seed, every byte value in turn. */
  const randomOf = (seed: number) => {
    let at = 0;
    return (count: number): Uint8Array => Uint8Array.from({ length: count }, () => (seed + 37 * at++) % 256);
  };
  /** What init generates from the seed adminHost() gives a world (its first password). */
  const GENERATED = generatedPassword(randomOf(6));
  const questions = (prompter: { readonly asked: string[] }) => prompter.asked.filter(line => /^(visible|secret) /.test(line));
  const everywhere = (w: World, prompter?: { readonly shown: string[] }) => [...w.out, ...w.err, ...w.host.calls, journalText(w), ...(prompter?.shown ?? [])].join('\n');
  const v2Env = (w: World) => w.host.body(join(w.layout.state.apis.v2.shared, 'v2.env')) ?? '';
  const v1Path = (w: World) => join(w.layout.v1!.dirs.shared, 'server_config_api.php');
  const v1Config = (w: World) => w.host.body(v1Path(w)) ?? '';
  const accountRecords = (w: World) =>
    journalText(w).split('\n').filter(line => line.includes('"api_config.database_account"')).map(line => JSON.parse(line) as { phase: string; detail: Record<string, unknown> });

  /** A server whose MariaDB lets root in through its socket file as the administrator; the random source is fixed. */
  function adminHost(accounts: Record<string, string> = {}, databases: readonly string[] = [], fill = 6): World {
    const w = makeWorld();
    w.host.seedDir('/run/mysqld');
    w.host.entries.set('/run/mysqld/mysqld.sock', { type: 'other' as never, uid: 0, gid: 0, mode: 0o777, body: '' });
    w.host.mariadbModel = { databases: new Set(databases), accounts: new Map(Object.entries(accounts).map(([user, password]) => [user, { password, grants: new Set<string>() }])) };
    (w.world as { -readonly [K in keyof InitWorld]: InitWorld[K] }).random = randomOf(fill);
    return w;
  }
  /** The operator of these runs: never an account name, never a database password unless a test gives one. */
  function operate(w: World, choices: Record<string, string> = {}, secrets: Record<string, string> = {}) {
    const prompter = scriptedPrompter({ ...operator(w, choices), visible: {}, secrets: { [P.v1.webUserCode]: WEB_CODE, ...secrets } });
    w.prompter = prompter;
    return prompter;
  }
  const DRAFTED = { ...DRAFT, databases: DATABASES };

  test('the account does not exist: NOTHING about it is asked; the exact statements; the generated password in both files — never on the screen, in a command line or in the journal', async () => {
    const w = adminHost({}, ['web_shop']);
    const prompter = operate(w);
    expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
    // No account name, no password: only v1's access code is typed.
    expect(questions(prompter)).toEqual([`secret ${P.v1.webUserCode}`]);
    expect(prompter.asked).not.toContain('choose api_config.database_account');
    // What init sent MariaDB, whole: the databases, the account, SELECT on each — nothing wider.
    expect(w.host.adminStatements).toEqual([
      'CREATE DATABASE IF NOT EXISTS `web_museum` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
      'CREATE DATABASE IF NOT EXISTS `web_shop` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
      `CREATE USER IF NOT EXISTS 'test_ro'@'localhost' IDENTIFIED BY '${GENERATED}';`,
      "GRANT SELECT ON `web\\_museum`.* TO 'test_ro'@'localhost';",
      "GRANT SELECT ON `web\\_shop`.* TO 'test_ro'@'localhost';",
    ]);
    expect(w.host.adminProvisionCalls).toEqual([{ socket: '/run/mysqld/mysqld.sock', databases: ['web_museum', 'web_shop'], user: 'test_ro', hosts: ['localhost'], account: 'create', password: GENERATED }]);
    // MariaDB now holds them, and the account reads exactly the named databases.
    expect([...(w.host.mariadbModel?.databases ?? [])].sort()).toEqual(['web_museum', 'web_shop']);
    expect(w.host.mariadbModel?.accounts.get('test_ro')).toEqual({ password: GENERATED, grants: new Set(['web_museum', 'web_shop']), host: 'localhost' });
    // The ONE password, in both files, under the modes they always had.
    expect(v2Env(w)).toContain("DB_USER='test_ro'");
    expect(v2Env(w)).toContain(`DB_PASSWORD='${GENERATED}'`);
    expect(v2Env(w)).toContain("DB_SOCKET='/run/mysqld/mysqld.sock'");
    expect(v1Config(w)).toContain("define('MYSQL_DEDALO_USERNAME_CONN', 'test_ro');");
    expect(v1Config(w)).toContain(`define('MYSQL_DEDALO_PASSWORD_CONN', '${GENERATED}');`);
    expect(w.host.lstat(join(w.layout.state.apis.v2.shared, 'v2.env'))).toMatchObject({ uid: 0, mode: 0o600 });
    expect(w.host.lstat(v1Path(w))).toMatchObject({ gid: 0, mode: 0o400 });
    // NEVER shown, logged or journaled: not on the screen, not in a command line, not in the journal, not in the "shown once" lines.
    expect(everywhere(w, prompter)).not.toContain(GENERATED);
    expect(everywhere(w, prompter)).not.toMatch(/IDENTIFIED BY/);
    // The plan said what it would do, the journal what it did — by NAME.
    expect(listOf(w, 'api_config.database_account')).toBe(2);
    expect(reportOf(w, 'api_config.database_account').join('\n')).toContain('create the MariaDB account test_ro, read-only, and the database web_museum');
    expect(accountRecords(w)).toEqual([
      { phase: 'begin', detail: { user: 'test_ro', databases: ['web_museum', 'web_shop'], outcome: 'create' } },
      { phase: 'done', detail: { user: 'test_ro', databases: ['web_museum', 'web_shop'], outcome: 'created' } },
    ].map(row => expect.objectContaining(row)));
    // MariaDB first, the files after: a file never names an account that does not exist.
    const sent = w.host.calls.findIndex(call => call.startsWith('admin provision create test_ro'));
    const wrote = w.host.calls.findIndex(call => call.includes('v2.env'));
    expect(sent).toBeGreaterThan(-1);
    expect(wrote).toBeGreaterThan(sent);
    // C8 S2 F4: the first apply writes the web include; the vhost reference comes after it — never "removed".
    expect([...w.out, ...w.err].join('\n')).not.toContain('the vhost reference was removed');
    expect([...w.out, ...w.err].some(line => line.includes('does not include') && line.includes('yet: this apply writes it'))).toBe(true);
    // C8 S1 F3 / S2 F6 / S3 F5: what the step did is said by NAME, not `done`.
    expect(w.out).toContain('[done] api_config.database_account: created the empty database web_museum; database web_shop already there, left as it is; created the MariaDB account test_ro@localhost — it can only read: SELECT on web_museum, web_shop');
    // The last screen's own check, as the account: it can only read, and every database is there.
    expect(w.out).toContain('the MariaDB account test_ro can only read (SELECT): as it should be');
    expect(w.out.join('\n')).not.toMatch(/WARNING: (the MariaDB|.*does not exist yet)/);
    // What was said instead of asked.
    expect(w.out).toContain(createdAccountFact('test_ro', 'create'));
    expect(w.out.join('\n')).not.toContain('create it now: in another terminal');
  });

  test('…and the SAME command again on that converged host asks nothing and sends MariaDB nothing', async () => {
    const w = adminHost();
    operate(w);
    expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
    const before = hostMutations(w).length;
    w.out.length = 0;
    rerunMode(w);
    const second = scriptedPrompter({ interactive: false });
    w.prompter = second;
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
    expect(questions(second)).toEqual([]);
    expect(w.out.find(line => line.startsWith('2. will change'))).toBe('2. will change (0)');
    expect(w.host.adminProvisionCalls).toHaveLength(1);
    expect(hostMutations(w).slice(before)).toEqual([]);
    expect(listOf(w, 'api_config.database_account')).toBeNull();
    // C8 S1 F4 / S2 F5 / S3 F3: the re-run's last screen checks the account too — read from the
    // configuration files on this server, since this run typed and wrote none.
    expect(w.out).toContain('the MariaDB account test_ro can only read (SELECT): as it should be');
    expect(w.out.join('\n')).not.toContain(GENERATED);
  });

  // C11 S3#1 (Ubuntu 26): a converged host whose MariaDB was STOPPED exited 0 "everything is already
  // right" while API v2's health answered 503, and blamed the account ("the password typed here",
  // "the statements init printed") — init had created it, nobody typed a password. The APIs'
  // configuration on this server reads from this machine's MariaDB: measured, it is the same
  // prerequisite as a first run's — said with its cause and its command, never "already right".
  test('C11 S3#1: the converged host with MariaDB stopped — not "already right": MariaDB is not running, the start command, the Why of a stopped server', async () => {
    const w = adminHost();
    operate(w);
    expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
    for (const path of [...w.host.entries.keys()]) if (path.endsWith('.sock') && path.includes('mysql')) w.host.entries.delete(path);
    w.host.mariadbModel = null;
    w.host.unitProps.set('mariadb', { LoadState: 'loaded', ActiveState: 'inactive' });
    w.out.length = 0;
    w.err.length = 0;
    rerunMode(w);
    const second = scriptedPrompter({});
    w.prompter = second;
    expect(await init(w, ['test'])).toBe(EXIT.REFUSED);
    expect(questions(second)).toEqual([]);
    const all = [...w.out, ...w.err].join('\n');
    expect(all).not.toContain('everything is already right');
    expect(all).not.toContain('the password typed here');
    expect(all).not.toContain('Nothing is wrong with the install');
    expect(all).toContain('MariaDB is not running on this server');
    expect(all).toContain("the public APIs' configuration on this server reads from this machine's MariaDB");
    expect(all).toContain('$ systemctl enable --now mariadb');
    // C11 S3#2 (C10 F8): the Why of a stopped server is never the one of a server to install.
    expect(all).not.toContain('Installing a database server is yours to do');
    expect(all).toContain('which is installed and not running: until it runs again, they cannot answer');
    expect(w.err.filter(line => line.startsWith('then re-run: '))).toHaveLength(1);
  });

  /** The host as v7.0.0-beta.10 left it: v2.env root 0600 in the old tree, nothing in the new one. */
  function beta10Env(w: World): string {
    const from = join(w.layout.state.apis.v2.shared, 'v2.env');
    const old = v2MovePaths(w.layout)?.oldRoot ?? '';
    const body = w.host.body(from) ?? '';
    for (const path of [...w.host.entries.keys()]) if (path === w.layout.state.apis.v2.shared || path.startsWith(`${w.layout.state.apis.v2.shared}/`)) w.host.entries.delete(path);
    w.host.seedFile(join(old, 'shared', 'v2.env'), body, 0o600);
    const gid = w.host.groups.get('test_v2');
    Object.assign(w.host.entries.get(join(old, 'shared')) as object, { uid: 0, gid, mode: 0o750 });
    // …and `v2/` itself the agent's, as that release provisioned it: the door needs the pin of `shared/`.
    Object.assign(w.host.entries.get(old) as object, { uid: w.host.users.get('test_agent'), gid: 0, mode: 0o755 });
    return join(old, 'shared', 'v2.env');
  }

  test('C11 S3#1 on a host v7.0.0-beta.10 converged (RDA-839): v2.env at its old place says this machine\'s MariaDB too', async () => {
    const w = await convergedThen('stopped', null, '127.0.0.1');
    beta10Env(w);
    // v1's own configuration says nothing here: v2's alone must be enough.
    w.host.entries.delete(join(w.layout.v1?.dirs.shared ?? '', 'server_config_api.php'));
    expect(await init(w, ['test'])).toBe(EXIT.REFUSED);
    expect(said(w)).toContain('MariaDB is not running on this server');
    expect(said(w)).toContain(MARIADB_CONFIGURED_FACT);
  });

  test('C11 S3#1 control: the same converged host with MariaDB RUNNING is already right', async () => {
    const w = adminHost();
    operate(w);
    expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
    w.out.length = 0;
    rerunMode(w);
    w.prompter = scriptedPrompter({ interactive: false });
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
    expect(w.out.join('\n')).not.toContain('MariaDB is not running');
  });

  // C11 review #3/#7/#10: WHERE the APIs' configuration reads MariaDB decides — measured from the
  // files, both ways. A converged host, then the configuration repointed and MariaDB taken away.
  async function convergedThen(mariadb: 'stopped' | 'absent', socket: string | null, host: string): Promise<World> {
    const w = adminHost();
    operate(w);
    expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
    const v2 = join(w.layout.state.apis.v2.shared, 'v2.env');
    const v2Text = (w.host.body(v2) ?? '').replace(/^DB_SOCKET=.*$/m, `DB_SOCKET=${socket === null ? "''" : `'${socket}'`}`).replace(/^DB_HOST=.*$/m, `DB_HOST='${host}'`);
    (w.host.entries.get(v2) as { body: string }).body = v2Text;
    if (w.layout.v1 !== null) {
      const v1 = join(w.layout.v1.dirs.shared, 'server_config_api.php');
      const v1Text = (w.host.body(v1) ?? '')
        .replace(/^.*'MYSQL_DEDALO_SOCKET_CONN'.*$/m, socket === null ? '' : `define('MYSQL_DEDALO_SOCKET_CONN', '${socket}');`)
        .replace(/^(\s*define\(\s*'MYSQL_DEDALO_HOSTNAME_CONN'\s*,\s*)'[^']*'/m, `$1'${host}'`);
      (w.host.entries.get(v1) as { body: string }).body = v1Text;
    }
    for (const path of [...w.host.entries.keys()]) if (path.endsWith('.sock') && path.includes('mysql')) w.host.entries.delete(path);
    w.host.mariadbModel = null;
    if (mariadb === 'absent') w.host.unitProps.delete('mariadb');
    else w.host.unitProps.set('mariadb', { LoadState: 'loaded', ActiveState: 'inactive' });
    w.out.length = 0;
    w.err.length = 0;
    rerunMode(w);
    w.prompter = scriptedPrompter({});
    return w;
  }
  const said = (w: World) => [...w.out, ...w.err].join('\n');

  test('C11 review #3: the configuration reads a MariaDB on another machine — a stopped local unit is not its MariaDB: no host.mariadb stop', async () => {
    const w = await convergedThen('stopped', null, 'db.example.org');
    // C11 review2 #1: the run went on to its normal end — never another refusal or a crash.
    expect(await init(w, ['test'])).toBe(EXIT.OK);
    expect(w.out).toContain("provision init: instance 'test' is right; nothing was changed");
    expect(said(w)).not.toContain('MariaDB is not running on this server');
    expect(said(w)).not.toContain(MARIADB_CONFIGURED_FACT);
  });

  test('C11 review #3 control: the configuration reads 127.0.0.1 and the local unit is stopped — the stop', async () => {
    const w = await convergedThen('stopped', null, '127.0.0.1');
    expect(await init(w, ['test'])).toBe(EXIT.REFUSED);
    expect(said(w)).toContain('MariaDB is not running on this server');
    expect(said(w)).toContain(MARIADB_CONFIGURED_FACT);
  });

  test('C11 review #7: a socket file of its own (a container\'s, bind-mounted) and no MariaDB installed — not judged: no "install MariaDB" stop', async () => {
    const w = await convergedThen('absent', '/srv/db/mysqld.sock', 'localhost');
    // C11 review2 #1: the run went on to its normal end — never another refusal or a crash.
    expect(await init(w, ['test'])).toBe(EXIT.OK);
    expect(w.out).toContain("provision init: instance 'test' is right; nothing was changed");
    expect(said(w)).not.toContain('MariaDB is not installed on this server');
    expect(said(w)).not.toContain(MARIADB_CONFIGURED_FACT);
  });

  test('C11 review #7: an address of this machine over TCP and no MariaDB installed (a container\'s published port) — not judged: no "install MariaDB" stop', async () => {
    const w = await convergedThen('absent', null, '127.0.0.1');
    // C11 review2 #1: the run went on to its normal end — never another refusal or a crash.
    expect(await init(w, ['test'])).toBe(EXIT.OK);
    expect(w.out).toContain("provision init: instance 'test' is right; nothing was changed");
    expect(said(w)).not.toContain('MariaDB is not installed on this server');
    expect(said(w)).not.toContain(MARIADB_CONFIGURED_FACT);
  });

  // C11 review2 #3: the other half of #7 — a foreign socket with this server's own unit STOPPED is
  // still not this server's MariaDB (not judged as an address of this machine).
  test('C11 review2 #3: a socket file of its own and a stopped local unit — not judged: no "not running" stop', async () => {
    const w = await convergedThen('stopped', '/srv/db/mysqld.sock', 'localhost');
    expect(await init(w, ['test'])).toBe(EXIT.OK);
    expect(w.out).toContain("provision init: instance 'test' is right; nothing was changed");
    expect(said(w)).not.toContain('MariaDB is not running on this server');
    expect(said(w)).not.toContain(MARIADB_CONFIGURED_FACT);
  });

  // C11 review2 #2: v1 is PHP — mysqli/PDO read host `localhost` as the DEFAULT SOCKET, never TCP:
  // the distribution's own MariaDB. Uninstalled since, it is the stop (it read "already right").
  test('C11 review2 #2: v1 reading `localhost` (no socket) and MariaDB uninstalled — the stop, with the configured Why', async () => {
    const w = await convergedThen('absent', null, 'db.example.org');
    expect(w.layout.v1).not.toBeNull(); // the subject: a v1 configuration on this server
    const v1 = join((w.layout.v1 as NonNullable<AgentLayout['v1']>).dirs.shared, 'server_config_api.php');
    const text = (w.host.body(v1) ?? '').replace(/^(\s*define\(\s*'MYSQL_DEDALO_HOSTNAME_CONN'\s*,\s*)'[^']*'/m, "$1'localhost'");
    expect(text).toContain("'MYSQL_DEDALO_HOSTNAME_CONN', 'localhost'");
    (w.host.entries.get(v1) as { body: string }).body = text;
    expect(await init(w, ['test'])).toBe(EXIT.REFUSED);
    expect(said(w)).toContain('MariaDB is not installed on this server');
    expect(said(w)).toContain(MARIADB_CONFIGURED_FACT);
    expect(said(w)).not.toContain('is right; nothing was changed');
  });

  test('C11 review2 #2: the socket spelled through Debian\'s /var/run (a symlink to /run) and MariaDB uninstalled — the stop', async () => {
    const w = await convergedThen('absent', '/var/run/mysqld/mysqld.sock', 'localhost');
    expect(await init(w, ['test'])).toBe(EXIT.REFUSED);
    expect(said(w)).toContain('MariaDB is not installed on this server');
    expect(said(w)).toContain(MARIADB_CONFIGURED_FACT);
  });

  // C11 review #4/#9: the stop's forecast is the census, run on the stop path — a census that
  // throws must cost one line, never the stop screen; a next run that asks nothing says so.
  test('C11 review #4/#9: a census that throws while forecasting — the stop still printed, ONE "could not be listed" line, then re-run', async () => {
    const w = await convergedThen('stopped', null, '127.0.0.1');
    const lstat = w.world.fs.lstat.bind(w.world.fs);
    // Only the forecast's census (nextRunQuestions on the stack) meets the failing read.
    (w.world.fs as { lstat: typeof lstat }).lstat = (path: string) => {
      if ((new Error().stack ?? '').includes('nextRunQuestions')) throw new Error('EIO: the census read failed\nsecond line');
      return lstat(path);
    };
    expect(await init(w, ['test'])).toBe(EXIT.REFUSED);
    expect(said(w)).toContain('MariaDB is not running on this server');
    const unknown = [...w.out, ...w.err].filter(line => line.includes('could not be listed'));
    expect(unknown).toEqual(['provision init: what the next run asks could not be listed (EIO: the census read failed): --questions lists it once these are done']);
    expect(said(w)).not.toContain('init asks nothing more');
    expect(w.err.filter(line => line.startsWith('then re-run: '))).toHaveLength(1);
  });

  test('C11 review #4/#9: a stop whose next run asks nothing — "init asks nothing more", never an empty "asks about:"', async () => {
    const w = await convergedThen('stopped', null, '127.0.0.1');
    expect(await init(w, ['test'])).toBe(EXIT.REFUSED);
    expect([...w.out, ...w.err].filter(line => line.startsWith('provision init: once these are done, init asks'))).toEqual(['provision init: once these are done, init asks nothing more']);
  });

  test('C11 review #10: the distribution\'s socket configured and MariaDB uninstalled since — the stop, with the absent-and-configured Why', async () => {
    const w = await convergedThen('absent', '/run/mysqld/mysqld.sock', 'localhost');
    expect(await init(w, ['test'])).toBe(EXIT.REFUSED);
    expect(said(w)).not.toContain('everything is already right');
    expect(said(w)).toContain('MariaDB is not installed on this server');
    expect(said(w)).toContain(MARIADB_CONFIGURED_FACT);
    expect(said(w)).toContain('$ apt install mariadb-server');
    expect(said(w)).toContain('are configured to read the published data from a MariaDB of this server, and none is installed now');
  });

  // C10 S2/S3 F1 (Debian 13, Ubuntu 26), END TO END on the modelled working directory: each run
  // starts IN install.sh's stage, and a converging run REMOVES it (cleanupAfterSuccess) before its
  // last screen. The re-run's read of v2.env (pinned: its grandparent is the agent's) failed there
  // — process.cwd() threw — and the read-only line was lost, silently, on every real re-run.
  test('C10 F1: the re-run whose stage is removed under it still checks the account — no child starts in a removed directory', async () => {
    const w = adminHost();
    operate(w);
    expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
    expect(w.host.lstat(STAGE)).toBeNull(); // the converging run removed its own working directory
    w.out.length = 0;
    rerunMode(w);
    w.prompter = scriptedPrompter({ interactive: false });
    expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
    expect(w.host.lstat(STAGE)).toBeNull(); // removed again, under the re-run (not vacuous)
    expect(w.host.calls).toContain(`removeTree ${STAGE}`);
    expect(w.out).toContain('the MariaDB account test_ro can only read (SELECT): as it should be');
    expect(w.out.join('\n')).not.toContain('was not checked');
    expect(w.host.spawnedInGoneCwd).toEqual([]);
  });

  // C10 follow-up: an account the last screen cannot check is NAMED — the file, and why — never silent.
  test('an API configuration file the re-run cannot read, or that does not read as init writes it, is named in one line', async () => {
    for (const [break_, why] of [
      [(w: World, path: string) => w.host.readFails.add(path), `init could not read it (init io: refusing '${'PATH'}': cannot read it (EIO))`],
      [(w: World, path: string) => { (w.host.entries.get(path) as { body: string }).body = 'NOT AN ENV FILE\n'; }, 'its database settings do not read as init writes them'],
    ] as const) {
      const w = adminHost();
      operate(w);
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
      const path = join(w.layout.state.apis.v2.shared, 'v2.env');
      break_(w, path);
      w.out.length = 0;
      rerunMode(w);
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, ['test', '--yes'])).toBe(EXIT.OK);
      expect(w.out).toContain(`the MariaDB account in ${path} was not checked (whether it can only read is not known): ${why.replace('PATH', path)}`);
      expect(w.out.join('\n')).not.toContain('can only read (SELECT): as it should be');
    }
  });

  test('MUTATION: without the door\'s answer (root is not let in) the same host is asked the account and its password, by hand — and told why', async () => {
    const w = adminHost();
    w.host.mariadbModel = null; // root has a password there: ERROR 1698
    const prompter = scriptedPrompter({ ...operator(w), visible: { [P.v2.user]: 'web_ro' }, secrets: { [P.v2.password]: PASSWORD, [P.v1.webUserCode]: WEB_CODE } });
    w.prompter = prompter;
    expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
    expect(questions(prompter)).toEqual([`visible ${P.v2.user}`, `secret ${P.v2.password}`, `secret ${P.v1.webUserCode}`]);
    expect(w.host.adminProvisionCalls).toEqual([]);
    expect(listOf(w, 'api_config.database_account')).toBeNull();
    expect(w.out).toContain(
      'init does not create the databases and the account itself here: MariaDB did not let root in through its socket file without a password. So it asks for the account, and shows the statements that create it.',
    );
    expect(w.out.map(line => line.trim())).toContain("CREATE USER IF NOT EXISTS 'web_ro'@'localhost' IDENTIFIED BY '<the password you will type next>';");
    expect(v2Env(w)).toContain(`DB_PASSWORD='${PASSWORD}'`);
  });

  describe('the account already exists: its password is somebody\'s', () => {
    const THEIRS = 'the-operators-own-password';

    test('never reset silently: unanswered (no terminal, --yes), nothing is sent to MariaDB and no file is written', async () => {
      const w = adminHost({ test_ro: THEIRS });
      w.prompter = scriptedPrompter({ interactive: false });
      const code = await init(w, firstRun(w, DRAFTED, ['--yes']));
      expect(code).not.toBe(EXIT.OK);
      expect(w.host.adminProvisionCalls).toEqual([]);
      expect(w.host.mariadbModel?.accounts.get('test_ro')?.password).toBe(THEIRS);
      expect(w.host.lstat(join(w.layout.state.apis.v2.shared, 'v2.env'))).toBeNull();
      // It is a decision, with both answers and which one is recommended.
      expect(listOf(w, 'api_config.database_account')).toBe(3);
      const block = reportOf(w, 'api_config.database_account').join('\n');
      expect(block).toContain('I know its password: I will type it (recommended)');
      expect(block).toContain('Give it a new password');
      expect(block).toContain('--decide api_config.database_account=<keep | reset>');
    });

    // Review C9 #1/#3: MariaDB stopped when the KEPT password is proved (SHOW GRANTS as the account
    // answers ERROR 2002): not "does not let … in with the password you typed" (a refusal, asking a
    // correct password again) — MariaDB is not running, the unit named, the next run tries again.
    test('keep, MariaDB stopped at the password proof (ERROR 2002): "MariaDB is not running", a failure not a refusal, nothing sent; the next run asks no by-hand question', async () => {
      const w = adminHost({ test_ro: THEIRS });
      operate(w, { 'api_config.database_account': 'keep' }, { [P.v2.existingPassword]: THEIRS });
      w.host.grantsOverride = { code: 1, stdout: '', stderr: 'ERROR 2002 (HY000): Can\'t connect to local server through socket' };
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.FAILED);
      const said = w.err.join('\n');
      expect(said).toContain('[failed] api_config.database_account: MariaDB is not running: it did not answer through its socket file /run/mysqld/mysqld.sock (ERROR 2002), so nothing was sent to it and the API configuration was not written. Start it — systemctl start mariadb — then run init again');
      expect(said).not.toContain('does not let test_ro in with the password you typed');
      expect(said).not.toMatch(/by hand/);
      expect(w.host.adminProvisionCalls).toEqual([]);
      w.host.grantsOverride = null;
      w.out.length = 0;
      w.prompter = scriptedPrompter({ interactive: false });
      // Review C9-2 #6: the re-run REACHED the item — its exit says there is still work (DRIFT), and
      // the account item is the existing-account decision (keep recommended), not the refusal's.
      expect(await init(w, [...firstRun(w, DRAFTED), '--dry-run'])).toBe(EXIT.DRIFT);
      const item = reportOf(w, 'api_config.database_account');
      expect(item[0]).toBe('  the MariaDB account test_ro already exists');
      expect(item).toContain('      1) I know its password: I will type it (recommended)');
      expect(w.out.join('\n')).not.toContain('MariaDB refused it in an earlier run');
    });

    test("the unit named is the one systemd has loaded: a host whose MariaDB unit is 'mysql' ('mariadb' not-found) is told 'systemctl start mysql'", async () => {
      const w = adminHost({ test_ro: THEIRS });
      w.host.unitProps.delete('mariadb');
      w.host.unitProps.set('mysql', { LoadState: 'loaded', ActiveState: 'inactive' });
      operate(w, { 'api_config.database_account': 'keep' }, { [P.v2.existingPassword]: THEIRS });
      w.host.grantsOverride = { code: 1, stdout: '', stderr: 'ERROR 2002' };
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.FAILED);
      const said = w.err.join('\n');
      expect(said).toContain('Start it — systemctl start mysql — then run init again');
      expect(said).not.toContain('systemctl start mariadb');
    });

    test('keep (the recommended answer): only its password is asked, checked against MariaDB FIRST; no statement names a password', async () => {
      const w = adminHost({ test_ro: THEIRS });
      const prompter = operate(w, { 'api_config.database_account': 'keep' }, { [P.v2.existingPassword]: THEIRS });
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
      expect(questions(prompter)).toEqual([`secret ${P.v2.existingPassword}`, `secret ${P.v1.webUserCode}`]);
      expect(w.host.adminStatements.map(line => line.split(' ').slice(0, 2).join(' '))).toEqual(['CREATE DATABASE', 'CREATE DATABASE', 'GRANT SELECT', 'GRANT SELECT']);
      expect(w.host.adminStatements.join('\n')).not.toMatch(/IDENTIFIED|ALTER USER|CREATE USER/);
      expect(w.host.mariadbModel?.accounts.get('test_ro')?.password).toBe(THEIRS);
      expect(v2Env(w)).toContain(`DB_PASSWORD='${THEIRS}'`);
      expect(v1Config(w)).toContain(`define('MYSQL_DEDALO_PASSWORD_CONN', '${THEIRS}');`);
      expect(everywhere(w, prompter)).not.toContain(THEIRS);
      expect(accountRecords(w).at(-1)).toMatchObject({ phase: 'done', detail: { user: 'test_ro', outcome: 'kept' } });
      expect(w.out).toContain(keptAccountFact('test_ro'));
    });

    test('keep with a password that is not the account\'s: refused before anything changes — no grant, no database, no file', async () => {
      const w = adminHost({ test_ro: THEIRS });
      const prompter = operate(w, { 'api_config.database_account': 'keep' }, { [P.v2.existingPassword]: 'not-the-right-one' });
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.REFUSED);
      expect(w.host.adminProvisionCalls).toEqual([]);
      expect([...(w.host.mariadbModel?.databases ?? [])]).toEqual([]);
      expect(w.host.lstat(join(w.layout.state.apis.v2.shared, 'v2.env'))).toBeNull();
      expect(w.host.lstat(v1Path(w))).toBeNull();
      expect(w.err.join('\n')).toContain('MariaDB does not let test_ro in with the password you typed; nothing was changed');
      expect(everywhere(w, prompter)).not.toContain('not-the-right-one');
    });

    test('a new password ONLY on the answer that says so: ALTER USER, the generated password in MariaDB and in both files', async () => {
      const w = adminHost({ test_ro: THEIRS }, [], 33);
      const NEW = generatedPassword(randomOf(33));
      const prompter = operate(w, { 'api_config.database_account': 'reset' });
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
      // Nothing typed about the account: the new password is init's.
      expect(questions(prompter)).toEqual([`secret ${P.v1.webUserCode}`]);
      expect(w.host.adminStatements).toContain(`ALTER USER 'test_ro'@'localhost' IDENTIFIED BY '${NEW}';`);
      expect(w.host.mariadbModel?.accounts.get('test_ro')?.password).toBe(NEW);
      expect(v2Env(w)).toContain(`DB_PASSWORD='${NEW}'`);
      expect(v1Config(w)).toContain(`define('MYSQL_DEDALO_PASSWORD_CONN', '${NEW}');`);
      expect(everywhere(w, prompter)).not.toContain(NEW);
      expect(accountRecords(w).at(-1)).toMatchObject({ phase: 'done', detail: { outcome: 'password_set' } });
      expect(w.out).toContain(createdAccountFact('test_ro', 'reset'));
    });
  });

  test('MariaDB refuses a statement: the step fails by its error number alone, no file is written, and the password is still nowhere', async () => {
    const w = adminHost();
    w.host.adminProvisionRefusal = { code: 1, stdout: '', stderr: 'ERROR 1396 at line 3' };
    const prompter = operate(w);
    expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.FAILED);
    expect(w.err.join('\n')).toContain('init could not create the databases and the account test_ro in MariaDB: MariaDB answered ERROR 1396 at line 3. The API configuration was not written');
    expect(w.host.lstat(join(w.layout.state.apis.v2.shared, 'v2.env'))).toBeNull();
    expect(w.host.lstat(v1Path(w))).toBeNull();
    expect(everywhere(w, prompter)).not.toContain(GENERATED);
    expect(accountRecords(w).at(-1)).toMatchObject({ phase: 'failed' });
  });

  test('the account was created by somebody else meanwhile (CREATE USER IF NOT EXISTS kept ITS password): init proves the account before writing, and stops', async () => {
    const w = adminHost();
    const prompter = operate(w);
    // Observed absent, present by the time the statements run: the model keeps the other password.
    const provision = w.world.exec.mariadbAdminProvision;
    (w.world.exec as { mariadbAdminProvision: typeof provision }).mariadbAdminProvision = request => {
      w.host.mariadbModel?.accounts.set('test_ro', { password: 'somebody-elses-password', grants: new Set() });
      return provision(request);
    };
    expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.FAILED);
    expect(w.err.join('\n')).toContain('MariaDB took the statements but does not let test_ro in with the password init gave it; the API configuration was not written');
    expect(w.host.lstat(join(w.layout.state.apis.v2.shared, 'v2.env'))).toBeNull();
    expect(everywhere(w, prompter)).not.toContain(GENERATED);
  });

  test('no names in the draft: they are asked, then created — the account still is not', async () => {
    const w = adminHost();
    const prompter = scriptedPrompter({ ...operator(w), visible: { [P.v2.names]: 'web_one, web_two' }, secrets: { [P.v1.webUserCode]: WEB_CODE } });
    w.prompter = prompter;
    expect(await init(w, firstRun(w))).toBe(EXIT.OK);
    expect(questions(prompter)).toEqual([`visible ${P.v2.names}`, `visible ${P.v1.db}`, `secret ${P.v1.webUserCode}`]);
    expect(w.host.adminProvisionCalls[0]).toMatchObject({ databases: ['web_one', 'web_two'], user: 'test_ro', account: 'create' });
    expect(reportOf(w, 'api_config.database_account').join('\n')).toContain('the draft names no database: init asks for the names after you confirm the changes, and creates each one that is missing');
  });

  test('v1 decided over the network: init creates nothing; by hand, and the plan says why', async () => {
    const w = adminHost();
    const prompter = scriptedPrompter({ ...operator(w), visible: { [P.v2.user]: 'web_ro' }, secrets: { [P.v2.password]: PASSWORD, [P.v1.webUserCode]: WEB_CODE } });
    w.prompter = prompter;
    expect(await init(w, firstRun(w, DRAFTED, ['--decide', 'api_config.v1_db_transport=tcp']))).toBe(EXIT.OK);
    expect(w.host.adminProvisionCalls).toEqual([]);
    expect(questions(prompter)).toContain(`visible ${P.v2.user}`);
    expect(reportOf(w, 'api_config.v1_config').join('\n')).toContain('init does not create it itself here: API v1 reaches MariaDB over the network, as decided');
  });

  describe('one API is already configured on this server: its account serves the other', () => {
    /** A converged v1+v2 host whose v1 configuration then went missing (v1 added later, or a run that died between the two files). */
    async function withoutV1(): Promise<World> {
      const w = adminHost();
      operate(w);
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
      w.host.entries.delete(v1Path(w));
      seedSource(w.host);
      w.out.length = 0;
      w.err.length = 0;
      return w;
    }
    const V2_ENV = (w: World) => join(w.layout.state.apis.v2.shared, 'v2.env');

    test('v2.env still at the place of v7.0.0-beta.10 (RDA-839): its account is the one v1 is given, as well', async () => {
      const w = await withoutV1();
      const old = beta10Env(w);
      const prompter = operate(w);
      await init(w, firstRun(w, DRAFTED));
      expect(questions(prompter)).toEqual([`secret ${P.v1.webUserCode}`]);
      expect(w.out).toContain(reusedAccountFact('test_ro', 'v2', true));
      expect(v1Config(w)).toContain(`define('MYSQL_DEDALO_PASSWORD_CONN', '${GENERATED}');`);
      expect(old).toContain('/publication_api/v2/shared/');
    });

    test('MariaDB still accepts what v2.env holds: nothing is asked but v1\'s code, the same password is written, and init gives THAT account what v1 reads — a new database, its SELECT (review d85c7665e6 F3)', async () => {
      const w = await withoutV1();
      const prompter = operate(w);
      // v1 is now to read a database the account has never been given.
      expect(await init(w, firstRun(w, { ...DRAFT, databases: { ...DATABASES, v1: 'web_extra' } }))).toBe(EXIT.OK);
      expect(questions(prompter)).toEqual([`secret ${P.v1.webUserCode}`]);
      expect(v1Config(w)).toContain("define('MYSQL_DEDALO_USERNAME_CONN', 'test_ro');");
      expect(v1Config(w)).toContain(`define('MYSQL_DEDALO_PASSWORD_CONN', '${GENERATED}');`);
      expect(v1Config(w)).toContain("$DEFAULT_DDBB = 'web_extra';");
      expect(w.out).toContain(reusedAccountFact('test_ro', 'v2', true));
      // What init sent MariaDB for it: the database and its grant — no statement names a password.
      expect(w.host.adminProvisionCalls.at(-1)).toEqual({ socket: '/run/mysqld/mysqld.sock', databases: ['web_extra'], user: 'test_ro', hosts: ['localhost'], account: 'keep', password: null });
      expect(w.host.adminStatements.slice(-2)).toEqual([
        'CREATE DATABASE IF NOT EXISTS `web_extra` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
        "GRANT SELECT ON `web\\_extra`.* TO 'test_ro'@'localhost';",
      ]);
      expect(w.host.mariadbModel?.accounts.get('test_ro')).toMatchObject({ password: GENERATED, grants: new Set(['web_museum', 'web_shop', 'web_extra']) });
      expect(listOf(w, 'api_config.database_account')).toBe(2);
      expect(everywhere(w, prompter)).not.toContain(GENERATED);
      expect(w.out.join('\n')).not.toMatch(/WARNING: .*(web_extra|does not exist yet)/);
    });

    test('init is NOT the administrator (root has a password): the file\'s account is still used as it is, and MariaDB is sent nothing', async () => {
      const w = await withoutV1();
      w.host.rootLetIn = false;
      const prompter = operate(w);
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
      expect(questions(prompter)).toEqual([`secret ${P.v1.webUserCode}`]);
      expect(w.host.adminProvisionCalls).toHaveLength(1); // the first run's
      expect(v1Config(w)).toContain(`define('MYSQL_DEDALO_PASSWORD_CONN', '${GENERATED}');`);
      expect(w.out).toContain(reusedAccountFact('test_ro', 'v2'));
      expect(listOf(w, 'api_config.database_account')).toBeNull();
    });

    test('…and when MariaDB no longer accepts it there: the account is asked, by hand, and said why — v2.env is never rewritten, the account never reset', async () => {
      const w = await withoutV1();
      w.host.rootLetIn = false;
      (w.host.mariadbModel?.accounts.get('test_ro') as { password: string }).password = 'changed-behind-our-back';
      const before = v2Env(w);
      const prompter = scriptedPrompter({ ...operator(w), visible: { [P.v2.user]: 'test_ro' }, secrets: { [P.v2.password]: 'changed-behind-our-back', [P.v1.webUserCode]: WEB_CODE } });
      w.prompter = prompter;
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
      expect(questions(prompter)).toEqual([`visible ${P.v2.user}`, `secret ${P.v2.password}`, `secret ${P.v1.webUserCode}`]);
      expect(w.out.join('\n')).toContain("API v2's configuration file on this server holds no account that MariaDB accepts through the socket file found here, and init never changes a configuration file that exists");
      expect(w.host.adminProvisionCalls).toHaveLength(1);
      expect(v2Env(w)).toBe(before);
      expect(w.host.mariadbModel?.accounts.get('test_ro')?.password).toBe('changed-behind-our-back');
    });

    test('init IS the administrator and MariaDB refuses the file\'s password: the keep-or-reset decision, never the whole by-hand path; a new password only on that answer (review d85c7665e6 F3)', async () => {
      const w = await withoutV1();
      (w.host.mariadbModel?.accounts.get('test_ro') as { password: string }).password = 'changed-behind-our-back';
      const before = v2Env(w);
      // Unanswered: a decision, nothing sent.
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, firstRun(w, DRAFTED, ['--yes']))).not.toBe(EXIT.OK);
      expect(listOf(w, 'api_config.database_account')).toBe(3);
      expect(reportOf(w, 'api_config.database_account').join('\n')).toContain("MariaDB does not accept the password API v2's configuration file on this server holds for it");
      expect(reportOf(w, 'api_config.database_account').join('\n')).toContain("API v2's configuration file keeps the password MariaDB no longer accepts: init never rewrites a file that exists");
      expect(w.host.adminProvisionCalls).toHaveLength(1);
      // Keep: its password is typed and checked; v2.env is left as it is.
      seedSource(w.host);
      const prompter = operate(w, { 'api_config.database_account': 'keep' }, { [P.v2.existingPassword]: 'changed-behind-our-back' });
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
      expect(questions(prompter)).toEqual([`secret ${P.v2.existingPassword}`, `secret ${P.v1.webUserCode}`]);
      expect(v1Config(w)).toContain("define('MYSQL_DEDALO_PASSWORD_CONN', 'changed-behind-our-back');");
      expect(w.host.adminStatements.join('\n')).not.toMatch(/ALTER USER/);
      expect(v2Env(w)).toBe(before);
    });

    test('MUTATION (review d85c7665e6 F8): a file that reaches MariaDB through ANOTHER socket file does not vouch for an account here — its password is not taken as accepted', async () => {
      const w = await withoutV1();
      w.host.seedFile(V2_ENV(w), v2Env(w).replace("DB_SOCKET='/run/mysqld/mysqld.sock'", "DB_SOCKET='/var/lib/mysql/mysql.sock'"), 0o600, 0, 0);
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, firstRun(w, DRAFTED, ['--yes']))).not.toBe(EXIT.OK);
      // Not "accepted" (which would be a plain grant in list 2): the decision.
      expect(listOf(w, 'api_config.database_account')).toBe(3);
      expect(w.host.adminProvisionCalls).toHaveLength(1);
      // …and where init is not the administrator, the same file means "asked", never "used".
      const other = await withoutV1();
      other.host.rootLetIn = false;
      other.host.seedFile(V2_ENV(other), v2Env(other).replace("DB_SOCKET='/run/mysqld/mysqld.sock'", "DB_SOCKET='/var/lib/mysql/mysql.sock'"), 0o600, 0, 0);
      const prompter = scriptedPrompter({ ...operator(other), visible: { [P.v2.user]: 'test_ro' }, secrets: { [P.v2.password]: GENERATED, [P.v1.webUserCode]: WEB_CODE } });
      other.prompter = prompter;
      expect(await init(other, firstRun(other, DRAFTED))).toBe(EXIT.OK);
      expect(questions(prompter)).toContain(`visible ${P.v2.user}`);
    });
  });

  describe("an account of that name at ANOTHER host part exists (review d85c7665e6 F1): never a second row at 'localhost' beside it", () => {
    const THEIRS = 'the-operators-own-password';
    function elsewhere(): World {
      const w = adminHost();
      w.host.mariadbModel?.accounts.set('test_ro', { password: THEIRS, grants: new Set(), host: '%' });
      return w;
    }

    test('it is the keep-or-reset decision, not a silent CREATE USER: unanswered, nothing is sent and the old password still opens the socket', async () => {
      const w = elsewhere();
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, firstRun(w, DRAFTED, ['--yes']))).not.toBe(EXIT.OK);
      expect(listOf(w, 'api_config.database_account')).toBe(3);
      expect(reportOf(w, 'api_config.database_account').join('\n')).toContain("('test_ro'@'%')");
      expect(w.host.adminProvisionCalls).toEqual([]);
      expect(w.host.mariadbModel?.accounts.get('test_ro')).toEqual({ password: THEIRS, grants: new Set(), host: '%' });
    });

    test("keep: the grant goes to the row that exists ('%'), the password is theirs, and no statement names 'localhost'", async () => {
      const w = elsewhere();
      const prompter = operate(w, { 'api_config.database_account': 'keep' }, { [P.v2.existingPassword]: THEIRS });
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
      expect(w.host.adminProvisionCalls).toEqual([{ socket: '/run/mysqld/mysqld.sock', databases: ['web_museum', 'web_shop'], user: 'test_ro', hosts: ['%'], account: 'keep', password: null }]);
      expect(w.host.adminStatements.filter(line => line.startsWith('GRANT'))).toEqual(["GRANT SELECT ON `web\\_museum`.* TO 'test_ro'@'%';", "GRANT SELECT ON `web\\_shop`.* TO 'test_ro'@'%';"]);
      expect(w.host.adminStatements.join('\n')).not.toContain("'localhost'");
      expect(w.host.mariadbModel?.accounts.get('test_ro')).toEqual({ password: THEIRS, grants: new Set(['web_museum', 'web_shop']), host: '%' });
      expect(v2Env(w)).toContain(`DB_PASSWORD='${THEIRS}'`);
      expect(everywhere(w, prompter)).not.toContain(THEIRS);
    });

    test("a new password, on the typed answer: THAT row is altered ('%'), none is created", async () => {
      const w = elsewhere();
      operate(w, { 'api_config.database_account': 'reset' });
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
      expect(w.host.adminStatements).toContain(`ALTER USER 'test_ro'@'%' IDENTIFIED BY '${GENERATED}';`);
      expect(w.host.mariadbModel?.accounts.get('test_ro')).toMatchObject({ password: GENERATED, host: '%' });
      expect(w.host.mariadbModel?.accounts.size).toBe(1);
    });

    /*
     * review3 S2 #2: a 'reset' kept by a run that did not converge is the reset of THOSE host parts.
     * The hosts are in the decision's facts (left out of the fingerprint by design) and in what
     * keep/reset do (optionActions): once the account's host parts change, the kept answer is
     * asked again — never replayed over grant hosts the operator never confirmed.
     */
    describe('a kept reset is the reset of the host parts it was given for', () => {
      const PENDING_FILE = `${INIT}/test/answers_pending.json`;
      const chosen = (prompter: { readonly asked: string[] }) => prompter.asked.filter(line => line === 'choose api_config.database_account');
      /** The first run answers 'reset', then FAILS at its first change (before MariaDB is sent anything): the answer is kept. */
      async function resetKept(): Promise<World> {
        const w = elsewhere();
        w.host.failOn = 'groupadd dedalo_pubhost';
        const first = operate(w, { 'api_config.database_account': 'reset' });
        expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.FAILED);
        expect(chosen(first)).toHaveLength(1);
        expect(w.host.adminProvisionCalls).toEqual([]);
        expect(w.host.body(PENDING_FILE) ?? '').toContain('"api_config.database_account"');
        w.host.failOn = null;
        w.out.length = 0;
        return w;
      }

      test('the same host parts: the kept reset is used, not asked, and said', async () => {
        const w = await resetKept();
        const again = operate(w, {});
        expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
        expect(chosen(again)).toEqual([]);
        expect(w.out.some(line => line.startsWith('kept from the run of ') && line.includes('Give it a new password'))).toBe(true);
        // C9 S4 F7: a kept answer was not given now — the report is not printed a second time.
        expect(w.out.filter(line => line === 'provision init: the report with your answers:')).toEqual([]);
        expect(w.host.adminStatements.filter(line => line.startsWith("ALTER USER 'test_ro'@'%' IDENTIFIED BY "))).toHaveLength(1);
      });

      test("MUTATION: the account's host part changed between the runs ('%' → '10.0.0.%'): the reset is asked again", async () => {
        const w = await resetKept();
        w.host.mariadbModel?.accounts.set('test_ro', { password: THEIRS, grants: new Set(), host: '10.0.0.%' });
        const again = operate(w, { 'api_config.database_account': 'keep' }, { [P.v2.existingPassword]: THEIRS });
        expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
        expect(chosen(again)).toEqual(['choose api_config.database_account']);
        expect(w.out.filter(line => line.startsWith('kept from the run of ') && line.includes('Give it a new password'))).toEqual([]);
        // Kept, the old answer would have reset the password at the new host part: it was asked, and kept.
        expect(w.host.adminStatements.join('\n')).not.toContain('ALTER USER');
        expect(w.host.mariadbModel?.accounts.get('test_ro')).toMatchObject({ password: THEIRS, host: '10.0.0.%' });
      });
    });
  });

  describe('MariaDB refuses what init sends (review d85c7665e6 F2): the next run offers the by-hand way first — the same act is never simply repeated', () => {
    /** A password rule no generated password meets (stands for any refusal that does not go away by itself). */
    async function refusedOnce(): Promise<World> {
      const w = adminHost();
      w.host.passwordRule = /!/;
      operate(w);
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.FAILED);
      expect(w.err.join('\n')).toContain('init could not create the databases and the account test_ro in MariaDB: MariaDB answered ERROR 1819 at line 3. The API configuration was not written. Run init again: it offers to go on by hand');
      expect(w.host.mariadbModel?.accounts.has('test_ro')).toBe(false);
      seedSource(w.host);
      w.out.length = 0;
      w.err.length = 0;
      return w;
    }

    test('a password rule as simple_password_check ships it (upper, lower, digit, another sign) takes what init generates: nothing to fall back from', async () => {
      const w = adminHost();
      w.host.passwordRule = /^(?=.*[A-Z])(?=.*[a-z])(?=.*[0-9])(?=.*[^A-Za-z0-9]).{8,}$/;
      operate(w);
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
      expect(w.host.mariadbModel?.accounts.get('test_ro')?.password).toBe(GENERATED);
    });

    test('the run after a refusal: a decision that says what MariaDB answered, recommends by hand, and — unanswered — sends MariaDB nothing', async () => {
      const w = await refusedOnce();
      const sent = w.host.adminProvisionCalls.length;
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, firstRun(w, DRAFTED, ['--yes']))).not.toBe(EXIT.OK);
      expect(listOf(w, 'api_config.database_account')).toBe(3);
      const block = reportOf(w, 'api_config.database_account').join('\n');
      expect(block).toContain('in an earlier run MariaDB answered ERROR 1819 at line 3: nothing of the API configuration was written then');
      expect(block).toContain('I will create them by hand (recommended)');
      expect(block).toContain('Let init try again');
      expect(block).toContain('--decide api_config.database_account=<by_hand | retry>');
      expect(w.host.adminProvisionCalls).toHaveLength(sent);
    });

    test('by hand (Enter): init sends nothing, shows the statements, asks the account and a password of the operator\'s own, and converges', async () => {
      const w = await refusedOnce();
      const sent = w.host.adminProvisionCalls.length;
      // The operator creates it in another terminal, with a password the rule takes.
      w.host.mariadbModel?.accounts.set('web_ro', { password: 'Their-own-password!1', grants: new Set(['web_museum', 'web_shop']) });
      const prompter = scriptedPrompter({ ...operator(w, { 'api_config.database_account': SCRIPTED_ENTER }), visible: { [P.v2.user]: 'web_ro' }, secrets: { [P.v2.password]: 'Their-own-password!1', [P.v1.webUserCode]: WEB_CODE } });
      w.prompter = prompter;
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
      expect(prompter.asked).toContain('enter api_config.database_account=by_hand');
      expect(questions(prompter)).toEqual([`visible ${P.v2.user}`, `secret ${P.v2.password}`, `secret ${P.v1.webUserCode}`]);
      expect(w.host.adminProvisionCalls).toHaveLength(sent);
      expect(w.out).toContain(
        'init does not create the databases and the account itself here: in an earlier run MariaDB answered ERROR 1819 at line 3, and you chose to create the databases and the account by hand. So it asks for the account, and shows the statements that create it.',
      );
      expect(w.out.map(line => line.trim())).toContain("CREATE USER IF NOT EXISTS 'web_ro'@'localhost' IDENTIFIED BY '<the password you will type next>';");
      expect(v2Env(w)).toContain("DB_PASSWORD='Their-own-password!1'");
    });

    test('try again: only on that answer are the statements sent again — and with the cause gone, it converges and the refusal is forgotten', async () => {
      const w = await refusedOnce();
      const sent = w.host.adminProvisionCalls.length;
      w.host.passwordRule = null;
      operate(w, { 'api_config.database_account': 'retry' });
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.OK);
      expect(w.host.adminProvisionCalls).toHaveLength(sent + 1);
      expect(w.host.mariadbModel?.accounts.has('test_ro')).toBe(true);
    });

    test('a refusal that is the operator\'s own slip (a kept password mistyped) is NOT one: the next run asks the same decision again, with no "by hand"', async () => {
      const w = adminHost({ test_ro: 'the-operators-own-password' });
      operate(w, { 'api_config.database_account': 'keep' }, { [P.v2.existingPassword]: 'not-the-right-one' });
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.REFUSED);
      seedSource(w.host);
      w.out.length = 0;
      w.prompter = scriptedPrompter({ interactive: false });
      await init(w, firstRun(w, DRAFTED, ['--yes']));
      expect(reportOf(w, 'api_config.database_account').join('\n')).toContain('--decide api_config.database_account=<keep | reset>');
    });
  });

  describe('what is typed is judged before anything is sent (review d85c7665e6 F5, F6)', () => {
    const untouched = (w: World) => {
      expect(w.host.adminProvisionCalls).toEqual([]);
      expect(w.host.mariadbModel?.accounts.size).toBe(0);
      expect(w.host.lstat(join(w.layout.state.apis.v2.shared, 'v2.env'))).toBeNull();
      expect(w.host.lstat(v1Path(w))).toBeNull();
    };

    test('a database named twice (`web_one, web_one`): refused where it is typed, by name — never a failed step in the journal', async () => {
      const w = adminHost();
      const prompter = scriptedPrompter({ ...operator(w), visible: { [P.v2.names]: 'web_one, web_one' }, secrets: { [P.v1.webUserCode]: WEB_CODE } });
      w.prompter = prompter;
      expect(await init(w, firstRun(w))).toBe(EXIT.REFUSED);
      expect(w.err).toContain('provision init: api config: DB_NAMES: names a database twice');
      // Refused AT the question: nothing more is asked of an answer that cannot stand, and no password is generated for it.
      expect(questions(prompter)).toEqual([`visible ${P.v2.names}`]);
      untouched(w);
      expect(accountRecords(w)).toEqual([]);
    });

    test('a configuration file whose typed value is refused (v1\'s access code too short) holds the account step back too: no account is made with a password nothing stores', async () => {
      const w = adminHost();
      const prompter = operate(w, {}, { [P.v1.webUserCode]: 'short' });
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.REFUSED);
      untouched(w);
      expect(accountRecords(w)).toEqual([]);
      expect(w.err.join('\n')).toContain('create the MariaDB account test_ro, read-only, and the databases web_museum, web_shop: it waits for the API configuration, whose typed value was refused');
      expect(everywhere(w, prompter)).not.toContain(GENERATED);
    });

    test('a kept password the configuration files cannot carry (a `$` in it): said ONCE, with the way out — not once per file', async () => {
      const w = adminHost({ test_ro: 'pa$$word-of-theirs' });
      const prompter = operate(w, { 'api_config.database_account': 'keep' }, { [P.v2.existingPassword]: 'pa$$word-of-theirs' });
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.REFUSED);
      const said = w.err.filter(line => line.includes('api config:'));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain("provision init: api config: the password of test_ro: the API configuration files cannot carry it (it contains '$' — a secret may not hold ', \\ or a dollar sign). Run init again and give the account a new password instead: init generates one the files can carry");
      expect(w.host.adminProvisionCalls).toEqual([]);
      expect(w.host.mariadbModel?.accounts.get('test_ro')?.password).toBe('pa$$word-of-theirs');
      expect(everywhere(w, prompter)).not.toContain('pa$$word');
    });
  });

  describe('gate honesty (review d85c7665e6 F8)', () => {
    test('the conversation was abandoned (a prompt got no answer): the account step waits with the files — nothing is sent to MariaDB', async () => {
      const w = adminHost();
      // v1's access code is never given: the conversation ends there.
      w.prompter = scriptedPrompter({ ...operator(w), visible: {}, secrets: {} });
      expect(await init(w, firstRun(w, DRAFTED))).toBe(EXIT.REFUSED);
      expect(w.host.adminProvisionCalls).toEqual([]);
      expect(w.host.mariadbModel?.accounts.size).toBe(0);
      expect(accountRecords(w)).toEqual([]);
      expect(w.err.join('\n')).toContain('create the MariaDB account test_ro, read-only, and the databases web_museum, web_shop: create it on a terminal, or by hand as the install guide describes');
    });

    test('without a terminal a conversation that cannot reach its end says NOTHING: no "init creates the account" for an account it then does not create', async () => {
      const w = adminHost();
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, firstRun(w, DRAFTED, ['--yes', '--decide', `${vhostId(w)}=act`, '--decide', 'home.root=act']))).not.toBe(EXIT.OK);
      expect(w.host.adminProvisionCalls).toEqual([]);
      expect(w.out).not.toContain(createdAccountFact('test_ro', 'create'));
      expect(w.out.join('\n')).not.toContain('The public APIs read the published data from MariaDB. The questions that follow');
      expect(w.out.join('\n')).not.toContain('The public APIs connect to MariaDB as an account of their own');
    });
  });

  test('without a terminal, a v2-only site whose every decision is answered converges: there is nothing left to type', async () => {
    const w = makeWorld({ declaration: expectedV2Only(PROFILES.debian) });
    w.host.seedDir('/run/mysqld');
    w.host.entries.set('/run/mysqld/mysqld.sock', { type: 'other' as never, uid: 0, gid: 0, mode: 0o777, body: '' });
    w.host.mariadbModel = { databases: new Set(), accounts: new Map() };
    (w.world as { -readonly [K in keyof InitWorld]: InitWorld[K] }).random = randomOf(6);
    w.prompter = scriptedPrompter({ interactive: false });
    const { apis: _apis, ...v2Only } = DRAFT;
    const code = await init(w, firstRun(w, { ...v2Only, databases: { v2: ['web_museum'] } }, ['--yes', '--decide', `${vhostId(w)}=act`, '--decide', 'home.root=act']));
    expect(w.host.adminProvisionCalls).toEqual([{ socket: '/run/mysqld/mysqld.sock', databases: ['web_museum'], user: 'test_ro', hosts: ['localhost'], account: 'create', password: GENERATED }]);
    expect(v2Env(w)).toContain(`DB_PASSWORD='${GENERATED}'`);
    expect(w.out).toContain(createdAccountFact('test_ro', 'create'));
    expect([...w.out, ...w.err, journalText(w)].join('\n')).not.toContain(GENERATED);
    expect(code).toBe(EXIT.OK);
  });
});

describe('a re-run WITHOUT --draft still knows the work system and the databases (the journal remembers them)', () => {
  // Measured (C5 Ubuntu 24.04 F7, Debian 13 F8): the documented re-run printed the pairing with
  // <work checkout>, <engine user> and <the work system's pinned bun> although the first run's
  // draft named all three, and planned the pairing again on a host paired by hand.
  const WORK = { checkout: '/home/dedalo/v7/master_dedalo', user: 'dedalo', bun: '/home/dedalo/.bun/bin/bun', private_dir: '/home/dedalo/v7/private' };
  const PLACEHOLDERS = ['<work checkout>', '<engine user>', "<the work system's pinned bun>"];
  function world(): World {
    const w = makeWorld();
    w.host.users.set('dedalo', 1500);
    w.host.accountGroups.set('dedalo', { primary: 1000, all: [1000] });
    w.host.seedDir('/home/dedalo/v7/private');
    Object.assign(w.host.entries.get('/home/dedalo/v7/private') as object, { uid: 1500, gid: 1000, mode: 0o700 });
    useOperator(w);
    return w;
  }
  const rerun = async (w: World, extra: readonly string[] = []): Promise<number> => {
    rerunMode(w);
    w.out.length = 0;
    w.err.length = 0;
    useOperator(w);
    return init(w, ['test', ...extra]);
  };

  test('first run --no-pair (the command printed FILLED), then a re-run without --draft: it pairs by itself, no placeholder anywhere', async () => {
    const w = world();
    expect(await init(w, firstRun(w, { ...DRAFT, work: WORK }, ['--no-pair']))).toBe(EXIT.OK);
    expect(w.host.pairCalls).toEqual([]);
    for (const placeholder of PLACEHOLDERS) expect(w.out.join('\n')).not.toContain(placeholder);
    expect(await rerun(w)).toBe(EXIT.OK);
    expect(w.host.pairCalls.map(call => [call.verb, call.name, call.dryRun, call.user, call.bun, call.checkout])).toEqual([
      ['add', 'test', true, 'dedalo', WORK.bun, WORK.checkout],
      ['add', 'test', false, 'dedalo', WORK.bun, WORK.checkout],
    ]);
    expect(w.host.pairCalls.every(call => call.env.DEDALO_PRIVATE_DIR === WORK.private_dir)).toBe(true);
    for (const placeholder of PLACEHOLDERS) expect([...w.out, ...w.err].join('\n')).not.toContain(placeholder);
  });

  test('the re-run with --no-pair again prints the command with the remembered account, checkout and Bun', async () => {
    const w = world();
    expect(await init(w, firstRun(w, { ...DRAFT, work: WORK }, ['--no-pair']))).toBe(EXIT.OK);
    await rerun(w, ['--no-pair']);
    const out = w.out.join('\n');
    expect(out).toContain(`cd ${WORK.checkout} && sudo -u dedalo env DEDALO_PRIVATE_DIR=${WORK.private_dir} ${WORK.bun} run dedalo:pair-publication-host add test`);
    for (const placeholder of PLACEHOLDERS) expect(out).not.toContain(placeholder);
  });

  test('paired BY HAND in between: the re-run sees it — nothing changed, no refusal, and every later run reports it paired', async () => {
    const w = world();
    expect(await init(w, firstRun(w, { ...DRAFT, work: WORK }, ['--no-pair']))).toBe(EXIT.OK);
    // The work system's own answer to `add` of a name that already holds this very agent.
    w.host.pairResult = { code: 3, stdout: '', stderr: "pair: the publication host 'test' is already registered with this same agent (same address, same service token): it is paired, nothing to do. Use `replace` to pair it again." };
    expect(await rerun(w)).toBe(EXIT.OK);
    expect(w.err).toEqual([]);
    expect(w.host.pairCalls.map(call => call.dryRun)).toEqual([true]); // the proof only: nothing was written
    expect(w.out).toContain("pair: the work system already holds this agent as 'test': it is paired, nothing was changed");
    const calls = w.host.pairCalls.length;
    expect(await rerun(w)).toBe(EXIT.OK);
    expect(listOf(w, 'pair.engine')).toBe(1);
    expect(w.host.pairCalls).toHaveLength(calls);
  });

  test('CONTROL — the same name held by ANOTHER agent is still a refusal naming the way out', async () => {
    const w = world();
    expect(await init(w, firstRun(w, { ...DRAFT, work: WORK }, ['--no-pair']))).toBe(EXIT.OK);
    w.host.pairResult = { code: 3, stdout: '', stderr: "pair: a publication host named 'test' is already registered. Use `replace` to re-pair it." };
    expect(await rerun(w)).toBe(EXIT.REFUSED);
    expect(w.err.join('\n')).toContain('--decide pair.engine=replace');
  });

  test('the database names are remembered too: a re-run that has to write v2.env again does not ask for them', async () => {
    const w = world();
    expect(await init(w, firstRun(w, { ...DRAFT, databases: { v2: ['web_museum', 'web_shop'], v1: 'web_museum' } }, ['--no-pair']))).toBe(EXIT.OK);
    // The operator removed v2.env (another account, another password): the re-run writes it again.
    const v2Path = join(w.layout.state.apis.v2.shared, 'v2.env');
    w.host.entries.delete(v2Path);
    rerunMode(w);
    w.out.length = 0;
    w.err.length = 0;
    const prompter = scriptedPrompter(operator(w));
    w.prompter = prompter;
    const code = await init(w, ['test', '--no-pair']);
    expect([code, w.err]).toEqual([EXIT.OK, []]);
    expect(prompter.asked).toContain(`visible ${SECRET_PROMPTS.v2.user}`);
    expect(prompter.asked).not.toContain(`visible ${SECRET_PROMPTS.v2.names}`);
    expect(w.host.body(v2Path)).toContain("DB_NAMES='web_museum,web_shop'");
    // CONTROL: forget the record, and the same re-run asks for the names.
    w.host.entries.delete(v2Path);
    const journal = w.host.entries.get(JOURNAL) as { body: string };
    journal.body = journal.body.split('\n').filter(line => !line.includes('"draft.kept"')).join('\n');
    rerunMode(w);
    const asking = scriptedPrompter(operator(w));
    w.prompter = asking;
    await init(w, ['test', '--no-pair']);
    expect(asking.asked).toContain(`visible ${SECRET_PROMPTS.v2.names}`);
  });

  test('a DECLINED run with another --draft remembers nothing: the next run plans with the blocks of the run that acted (review 2026-11-29)', async () => {
    const w = world();
    expect(await init(w, firstRun(w, { ...DRAFT, work: WORK }, ['--no-pair']))).toBe(EXIT.OK);
    const before = journalText(w);
    const OTHER = { ...WORK, checkout: '/srv/elsewhere/master_dedalo' };
    // A draft B whose plan has something to do (v2.env removed), shown and declined.
    w.host.entries.delete(join(w.layout.state.apis.v2.shared, 'v2.env'));
    sourceMode(w);
    w.out.length = 0;
    w.err.length = 0;
    w.prompter = scriptedPrompter({ ...operator(w), confirm: false });
    expect(await init(w, firstRun(w, { ...DRAFT, work: OTHER }, ['--no-pair']))).toBe(EXIT.REFUSED);
    expect(w.err.join('\n')).toContain('declined by the operator');
    expect(journalText(w)).toBe(before);
    expect(lastKept(decodeJournal(journalText(w)).records)).toEqual({ work: WORK });
    // …and the next re-run without --draft plans with the remembered blocks (the pairing command names WORK).
    rerunMode(w);
    useOperator(w);
    w.out.length = 0;
    await init(w, ['test', '--no-pair']);
    expect(w.out.join('\n')).toContain(`cd ${WORK.checkout} && `);
    expect(w.out.join('\n')).not.toContain(OTHER.checkout);
  });

  test('a later --draft WITHOUT the block forgets it; a dry run remembers nothing', async () => {
    const w = world();
    expect(await init(w, [...firstRun(w, { ...DRAFT, work: WORK }), '--dry-run'])).toBe(EXIT.DRIFT);
    expect(journalText(w)).toBe('');
    expect(await init(w, firstRun(w, { ...DRAFT, work: WORK }, ['--no-pair']))).toBe(EXIT.OK);
    expect(lastKept(decodeJournal(journalText(w)).records)).toEqual({ work: WORK });
    sourceMode(w);
    useOperator(w);
    await init(w, firstRun(w, DRAFT, ['--no-pair']));
    expect(lastKept(decodeJournal(journalText(w)).records)).toEqual({});
    expect(journalText(w).split('\n').filter(line => line.includes('"draft.kept"'))).toHaveLength(2);
  });
});

describe('P4: the last screen — the end is proved from outside', () => {
  // Measured 2026-11-28: a run ended "converged"; the operator guessed the addresses and found in a
  // browser that the v2 documentation page opened blank (the page 200, its script 404).
  const P = SECRET_PROMPTS;
  const TYPES: Record<string, string> = { json: 'application/json', html: 'text/html; charset=utf-8', css: 'text/css', script: 'application/javascript', yaml: 'application/yaml' };
  const GRANT_SELECT = "GRANT USAGE ON *.* TO `web_user`@`localhost` IDENTIFIED BY PASSWORD '*2470C0C06DEE42FD1618BB99005ADCA2EC9D1E19'\nGRANT SELECT ON `web\\\\_db`.* TO `web_user`@`localhost`\n"; // as the batch client writes it: the backslash doubled
  const urlsOf = (w: World) =>
    publicApiUrls('https://example.org', { v2: (w.layout.site as NonNullable<AgentLayout['site']>).v2ApiPath, v1: w.layout.site?.v1?.apiPath ?? null });
  /** The screen: everything after the run's own last line. */
  const screen = (w: World) => w.out.slice(w.out.findIndex(line => line.startsWith("provision init: instance 'test' ")) + 1);
  /** The work system pushed its releases: each API's `current` link exists. */
  function pushApis(w: World, apis: readonly ('v2' | 'v1')[] = ['v2', 'v1']): void {
    if (apis.includes('v2')) w.host.seedLink(w.layout.state.apis.v2.current, 'releases/7.0.0_aaaaaaa');
    if (apis.includes('v1') && w.layout.v1 !== null) w.host.seedLink(w.layout.v1.dirs.current, 'releases/7.0.0_aaaaaaa');
  }
  /** The web server answers every address as it should, but for `over` (URL tail → curl's line). */
  function webAnswers(w: World, over: Record<string, string> = {}): void {
    for (const entry of urlsOf(w)) {
      const tail = Object.keys(over).find(key => entry.path.endsWith(key));
      w.host.probeAnswers.set(entry.path, tail === undefined ? `200\t${TYPES[entry.kind]}\t` : (over[tail] as string));
    }
  }
  async function converged(w: World, draft: DraftDeclaration = DRAFT): Promise<World> {
    useOperator(w);
    expect(await init(w, firstRun(w, draft))).toBe(EXIT.OK);
    return w;
  }
  async function again(w: World): Promise<number> {
    rerunMode(w);
    w.out.length = 0;
    w.prompter = scriptedPrompter({ interactive: false });
    return init(w, ['test', '--yes']);
  }
  const { v1: _v1, php_bin: _php, ...WITHOUT_V1 } = expectedDeclaration(PROFILES.debian);
  const V2_ONLY: HostDeclaration = { ...WITHOUT_V1, site: { domain: 'example.org', os_family: 'debian' } };
  const V2_ONLY_DRAFT: DraftDeclaration = { ...DRAFT, apis: 'v2_only' };

  test('a FIRST install: the APIs are not installed yet — said exactly so, First use pushes them; nothing fetched, nothing "not ok"', async () => {
    const w = await converged(makeWorld());
    const lines = screen(w);
    expect(lines[0]).toStartWith("The public addresses of example.org, fetched through the web server of this host as a visitor's browser would");
    expect(lines).toContain('  API v2 is not installed on this host yet: the work system has pushed no release of it. That is how a first install ends, and nothing is wrong.');
    expect(lines).toContain("  First use, in the work system's panel, pushes it. These addresses answer after that (run init again then to see them fetched):");
    for (const entry of urlsOf(w)) expect(lines.some(line => line.startsWith(`      ${entry.url}  (`)), entry.id).toBe(true);
    expect(lines.some(line => line.includes('API v1 is not installed on this host yet'))).toBe(true);
    expect(w.host.probeCalls).toEqual([]);
    expect(lines.join('\n')).not.toMatch(/NOT OK|\[ok\]/);
    // …then the pairing state and the next step: the LAST lines of the run.
    expect(w.out.slice(-2)).toEqual([
      'Pairing: this host is not paired with a work system yet: the pairing command is above.',
      // (this fake's MariaDB answers no account question)
      "Next step: pair it, then in the work system open Maintenance, Publication hosts, find 'test' and press First use. Before that, settle what this screen says above about the MariaDB account web_user, which was not checked.",
    ]);
  });

  test('the releases are pushed and everything answers: every address fetched THROUGH THE WEB SERVER of this host, each ok', async () => {
    const w = await converged(makeWorld());
    pushApis(w);
    webAnswers(w);
    const before = hostMutations(w).length;
    expect(await again(w)).toBe(EXIT.OK);
    const lines = screen(w);
    const urls = urlsOf(w);
    expect(urls).toHaveLength(12);
    for (const entry of urls) expect(lines, entry.id).toContain(`  [ok]      ${entry.url}  (${entry.what}: HTTP 200)`);
    expect(lines).toContain('  All 12 fetched addresses answer as they should.');
    // The request: the site's own name, answered by this host, never anywhere else.
    expect(w.host.probeCalls.map(call => call.path)).toEqual(urls.map(entry => entry.path));
    expect(w.host.probeCalls.every(call => call.domain === 'example.org' && call.address === '127.0.0.1' && call.port === 443 && call.scheme === 'https' && !call.insecure)).toBe(true);
    // Reading is all it does.
    expect(hostMutations(w).slice(before)).toEqual([]);
    expect(lines.join('\n')).not.toContain('NOT OK');
  });

  test("the documentation page answers but its files are 404: each is NAMED with what is wrong and the fix — and the run's exit is unchanged", async () => {
    const w = await converged(makeWorld());
    pushApis(w);
    webAnswers(w, { 'swagger-ui.css': '404\tapplication/json\t', 'swagger-ui-bundle.js': '404\tapplication/json\t', 'standalone.js': '200\ttext/html\t' });
    expect(await again(w)).toBe(EXIT.OK);
    const lines = screen(w);
    const bundle = urlsOf(w).find(entry => entry.id === 'v2.swagger.bundle') as PublicUrl;
    const at = lines.indexOf(`  [NOT OK]  ${bundle.url}  (Swagger UI, its script: HTTP 404)`);
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toBe('            what is wrong: the page answers but this file it loads does not, so the page opens blank');
    expect(lines[at + 2]).toBe('            what to do: the API v2 release on this server lacks its documentation files: push API v2 again from the work system (Maintenance, Publication hosts, Push API releases)');
    // A 200 that is the website's own page is not "ok" either.
    const scalar = urlsOf(w).find(entry => entry.id === 'v2.scalar.standalone') as PublicUrl;
    expect(lines[lines.indexOf(`  [NOT OK]  ${scalar.url}  (Scalar, its script: HTTP 200)`) + 1]).toContain('the website, not API v2, answers this address');
    expect(lines).toContain('  3 of 12 fetched addresses do not answer as they should: each says above what to do.');
    expect(lines).toContain(`  [ok]      ${urlsOf(w)[0]?.url}  (API v2, its health answer: HTTP 200)`);
  });

  test('a host that serves no API v1: none of its addresses is listed or fetched', async () => {
    const w = await converged(makeWorld({ declaration: V2_ONLY }), V2_ONLY_DRAFT);
    expect(screen(w).join('\n')).not.toContain('API v1');
    pushApis(w);
    webAnswers(w);
    expect(await again(w)).toBe(EXIT.OK);
    expect(w.host.probeCalls).toHaveLength(10);
    expect(w.host.probeCalls.every(call => call.path.startsWith(`${w.layout.site?.v2ApiPath}/`))).toBe(true);
    expect(screen(w)).toContain('  All 10 fetched addresses answer as they should.');
    expect(screen(w).join('\n')).not.toContain('API v1');
  });

  test('v2 pushed, v1 not yet: v2 is fetched, v1 is "not installed yet"', async () => {
    const w = await converged(makeWorld());
    pushApis(w, ['v2']);
    webAnswers(w);
    expect(await again(w)).toBe(EXIT.OK);
    expect(w.host.probeCalls).toHaveLength(10);
    expect(screen(w).some(line => line.includes('API v1 is not installed on this host yet'))).toBe(true);
  });

  test('nothing answers on the port: said once per address with the unit to start — asked of the web server ONCE', async () => {
    const w = await converged(makeWorld());
    pushApis(w);
    expect(await again(w)).toBe(EXIT.OK); // the fake's default: connection refused
    expect(w.host.probeCalls).toHaveLength(1);
    expect(screen(w).filter(line => line.includes("what is wrong: nothing answers at 127.0.0.1:443, where the site's vhost listens"))).toHaveLength(12);
    expect(screen(w)).toContain('            what to do: start the web server: systemctl start apache2');
  });

  test('paired in this run: the screen says so, by the name the panel shows, and names First use', async () => {
    const w = makeWorld();
    w.host.users.set('dedalo', 1500);
    w.host.accountGroups.set('dedalo', { primary: 1000, all: [1000] });
    w.host.seedDir('/home/dedalo/v7/private');
    Object.assign(w.host.entries.get('/home/dedalo/v7/private') as object, { uid: 1500, gid: 1000, mode: 0o700 });
    const work = { checkout: '/home/dedalo/v7/master_dedalo', user: 'dedalo', bun: '/home/dedalo/.bun/bin/bun', private_dir: '/home/dedalo/v7/private' };
    await converged(w, { ...DRAFT, work });
    expect(w.out.slice(-2)).toEqual([
      "Pairing: this host is paired with the work system as 'test'.",
      "Next step: in the work system, open Maintenance, Publication hosts, find 'test' and press First use. It pushes the API releases and the media rules to this host and checks it. Before that, settle what this screen says above about the MariaDB account web_user, which was not checked.",
    ]);
    // A later run reads the pairing from the journal: a RECORD, and the screen says so — the work
    // system can remove a host without telling it (measured 2026-12-03: the registry emptied and a
    // re-run still claimed a pairing that no longer existed).
    expect(await again(w)).toBe(EXIT.OK);
    expect(w.out.at(-2)).toBe(
      "Pairing: a run of 2026-10-08T12:00:00.000Z paired this host with the work system as 'test'; this run did not verify it, and the work system can remove a host without telling this one.",
    );
    expect(w.out.at(-1)).toContain('--decide pair.engine=replace');
  });

  describe('is the APIs\' MariaDB account really read-only? (asked of MariaDB, as that account)', () => {
    function localMariadb(): World {
      const w = makeWorld();
      w.host.seedDir('/run/mysqld');
      w.host.entries.set('/run/mysqld/mysqld.sock', { type: 'other' as never, uid: 0, gid: 0, mode: 0o777, body: '' });
      return w;
    }
    const everywhere = (w: World) => [...w.out, ...w.err, ...w.host.calls, w.host.body(JOURNAL) ?? ''].join('\n');

    test('SELECT only: said in one line; ONE check for the one account both APIs use; the password nowhere but the door', async () => {
      const w = localMariadb();
      w.host.grantsResult = { code: 0, stdout: GRANT_SELECT, stderr: '' };
      await converged(w);
      expect(w.out).toContain('the MariaDB account web_user can only read (SELECT): as it should be');
      expect(w.host.grantsCalls).toEqual([{ socket: '/run/mysqld/mysqld.sock', host: 'localhost', port: '3306', user: 'web_user', password: PASSWORD }]);
      expect(everywhere(w)).not.toContain(PASSWORD);
      expect(everywhere(w)).not.toContain('2470C0C06DEE42FD'); // nor the hash MariaDB printed
    });

    // C6 (Ubuntu 24.04 F1+F3, Debian 13 F1): the database typed at init did not exist. init printed
    // only CREATE USER + GRANT, then warned about that very GRANT and printed a REVOKE of it.
    test('a named database that does not exist: its CREATE DATABASE is printed with the account, and the last screen says it is missing — no REVOKE', async () => {
      const w = localMariadb();
      w.host.adminDatabasesResult = { code: 0, stdout: 'information_schema\nmysql\n', stderr: '' };
      w.host.grantsResult = { code: 0, stdout: GRANT_SELECT, stderr: '' };
      w.host.databasesResult = { code: 0, stdout: 'information_schema\n', stderr: '' };
      await converged(w);
      // Asked of MariaDB through its socket file and nowhere else (when init looks at the server, and before the statements).
      expect([...new Set(w.host.adminDatabasesCalls)]).toEqual(['/run/mysqld/mysqld.sock']);
      const create = w.out.indexOf('    CREATE DATABASE IF NOT EXISTS `web_db` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;');
      expect(create).toBeGreaterThan(0);
      expect(create).toBeLessThan(w.out.findIndex(line => line.includes("GRANT SELECT ON `web\\_db`.* TO 'web_user'@'localhost';")));
      expect(w.out).toContain('the MariaDB account web_user can only read (SELECT): as it should be');
      expect(w.out.some(line => line.startsWith('WARNING: the MariaDB database web_db does not exist yet.'))).toBe(true);
      expect(w.out.join('\n')).not.toContain('REVOKE');
      expect(everywhere(w)).not.toContain(PASSWORD);
    });

    test('the named database exists: no CREATE DATABASE anywhere, no warning', async () => {
      const w = localMariadb();
      w.host.adminDatabasesResult = { code: 0, stdout: 'information_schema\nweb_db\n', stderr: '' };
      w.host.grantsResult = { code: 0, stdout: GRANT_SELECT, stderr: '' };
      await converged(w);
      expect(w.out.join('\n')).not.toContain('CREATE DATABASE');
      expect(w.out.some(line => line.startsWith('WARNING'))).toBe(false);
    });

    test('MUTATION: a sign-in redirect with ?token=, a probe door that throws: the run still prints the grants WARNING and the next step (review 2026-11-29)', async () => {
      const everywhereOut = (w: World) => [...w.out, ...w.err].join('\n');
      const EXCESS = { code: 0, stdout: 'GRANT SELECT, INSERT ON `web\\_db`.* TO `web_user`@`localhost`\n', stderr: '' };
      /** A converged host whose releases are pushed, then a run that writes v2's configuration again (so it checks the grants). */
      const rewritten = async (setup: (w: World) => void): Promise<World> => {
        const w = await converged(localMariadb());
        pushApis(w);
        setup(w);
        w.host.grantsResult = EXCESS;
        w.host.entries.delete(join(w.layout.state.apis.v2.shared, 'v2.env'));
        sourceMode(w);
        w.out.length = 0;
        useOperator(w);
        expect(await init(w, firstRun(w, DRAFT))).toBe(EXIT.OK);
        return w;
      };
      const w = await rewritten(world => webAnswers(world, { '/docs': '302\ttext/html\thttps://sso.example.org/login?token=abcdefghijklmnopqrstuvwx' }));
      const lines = screen(w).join('\n');
      expect(lines).toContain('redirects this address to https://sso.example.org/login (its query left out)');
      expect(lines).not.toContain('abcdefghijklmnop');
      expect(lines).toContain('WARNING: the MariaDB account web_user can do more than read.');
      expect(w.out.at(-1)).toStartWith('Next step:');
      // A probe door that throws loses the addresses only.
      const thrown = await rewritten(world => {
        world.host.probeAnswers.get = () => {
          throw new Error('exec: a path outside the grammar');
        };
      });
      expect(screen(thrown)).toContain('the public addresses were not fetched: exec: a path outside the grammar');
      expect(screen(thrown).join('\n')).toContain('WARNING: the MariaDB account web_user can do more than read.');
      expect(thrown.out.at(-1)).toStartWith('Next step:');
      // A line the output guard refuses (here a door's error quoting a token) loses its own part only.
      const guardedPart = await rewritten(world => {
        world.host.probeAnswers.get = () => {
          throw new Error('exec: a path outside the grammar: /docs?token=abcdefghijklmnopqrstuvwx');
        };
      });
      expect(screen(guardedPart)).toContain('  (the rest of this part was not printed: a line of it looked like it assigned a secret)');
      expect(everywhereOut(guardedPart)).not.toContain('abcdefghijklmnop');
      expect(screen(guardedPart).join('\n')).toContain('WARNING: the MariaDB account web_user can do more than read.');
      expect(guardedPart.out.at(-1)).toStartWith('Next step:');
    });

    test('MUTATION: every real run first removes the option directories a killed run left (each held a password), and says so; a dry run touches nothing', async () => {
      const LEFT = '/run/dedalo_mariadb_grants.aB3dE9';
      const dry = makeWorld();
      dry.host.staleOptionDirs = [LEFT];
      await init(dry, [...firstRun(dry), '--dry-run']);
      expect(dry.host.optionSweeps).toBe(0);
      const w = makeWorld();
      w.host.staleOptionDirs = [LEFT];
      await converged(w);
      expect(w.host.optionSweeps).toBe(1);
      expect(w.out).toContain(`provision init: removed ${LEFT}: an earlier run that was stopped left it (it held the password of a MariaDB account)`);
      expect(w.host.staleOptionDirs).toEqual([]);
    });

    test('SELECT on every database, or on one the draft never named: a WARNING naming it with its REVOKE, never "as it should be"', async () => {
      for (const grant of ['GRANT SELECT ON *.* TO `web_user`@`localhost`', 'GRANT SELECT ON `web\\_db`.* TO `web_user`@`localhost`\nGRANT SELECT ON `work\\_db`.* TO `web_user`@`localhost`']) {
        const w = localMariadb();
        w.host.grantsResult = { code: 0, stdout: `${grant}\n`, stderr: '' };
        await converged(w);
        expect(w.out.some(line => line.startsWith('WARNING: the MariaDB account web_user can read more than the databases the public APIs publish.')), grant).toBe(true);
        expect(w.out.join('\n')).not.toContain('can only read (SELECT): as it should be');
        expect(w.out.some(line => /^ {4}REVOKE SELECT ON (\*\.\*|`work\\_db`\.\*) FROM 'web_user'@'localhost';$/.test(line)), grant).toBe(true);
      }
    });

    test('an extra privilege: a plain WARNING naming it, with the REVOKE statement — the install still converged', async () => {
      const w = localMariadb();
      w.host.grantsResult = { code: 0, stdout: "GRANT ALL PRIVILEGES ON `web\\_db`.* TO `web_user`@`localhost` WITH GRANT OPTION\n", stderr: '' };
      await converged(w);
      const at = w.out.findIndex(line => line.startsWith('WARNING: the MariaDB account web_user can do more than read.'));
      expect(at).toBeGreaterThan(0);
      expect(w.out).toContain('    ALL PRIVILEGES on `web\\_db`.*');
      // web_db is a database the APIs read: the REVOKE's own line gives the SELECT back (review 2c8d3d9bb9 F4).
      expect(w.out).toContain("    REVOKE ALL PRIVILEGES ON `web\\_db`.* FROM 'web_user'@'localhost'; GRANT SELECT ON `web\\_db`.* TO 'web_user'@'localhost';");
      expect(w.out).toContain("    REVOKE GRANT OPTION ON `web\\_db`.* FROM 'web_user'@'localhost';");
      expect(w.err).toEqual([]);
      expect(everywhere(w)).not.toContain(PASSWORD);
    });

    test('the account does not exist yet / MariaDB does not answer / no client: a NOTE, never a block', async () => {
      for (const [result, reason] of [
        [{ code: 1, stdout: '', stderr: "ERROR 1045 (28000): Access denied for user 'web_user'@'localhost' (using password: YES)" }, 'MariaDB refused the account: it does not exist yet, or its password is not the one typed here'],
        [{ code: 127, stdout: '', stderr: 'no MariaDB client' }, 'this server has no MariaDB command-line client (mariadb), so the check did not run'],
      ] as const) {
        const w = localMariadb();
        w.host.grantsResult = result;
        await converged(w);
        expect(w.out.some(line => line.startsWith(`the MariaDB account web_user was not checked: ${reason}. Nothing is wrong with the install`)), reason).toBe(true);
        expect(w.out.join('\n')).not.toContain('WARNING');
        expect(w.out.join('\n')).not.toContain('Access denied');
        expect(everywhere(w)).not.toContain(PASSWORD);
      }
    });

    // C11 S3#1: MariaDB NOT REACHED (it stopped after the run looked) — nothing was asked of the
    // account, so nothing is said of it ("once the account exists" of an account that exists); the
    // account connects here, so the start command is this server's.
    test('MariaDB not reached at the last screen: no "nothing is wrong" / "once the account exists" — MariaDB is not running there, the start command', async () => {
      const w = localMariadb();
      w.host.grantsResult = { code: 1, stdout: '', stderr: "ERROR 2002 (HY000): Can't connect to local server through socket" };
      await converged(w);
      expect(w.out).toContain('the MariaDB account web_user was not checked: MariaDB does not answer where the API configuration says it is, so nothing was asked of the account — MariaDB is not running there, or cannot be reached. Start it — systemctl start mariadb — then run init again: it checks the account then.');
      expect(w.out.join('\n')).not.toContain('Nothing is wrong with the install');
      expect(w.out.join('\n')).not.toContain('once the account exists');
    });

    // C11 review #6: the last screen's start command is the unit THIS server has ('mysql' here), as the run's own failure line says it.
    test("MariaDB not reached at the last screen on a host whose MariaDB unit is 'mysql': 'systemctl start mysql', never mariadb", async () => {
      const w = localMariadb();
      const active = w.host.unitProps.get('mariadb') ?? { LoadState: 'loaded', ActiveState: 'active' };
      w.host.unitProps.delete('mariadb');
      w.host.unitProps.set('mysql', active);
      w.host.grantsResult = { code: 1, stdout: '', stderr: "ERROR 2002 (HY000): Can't connect to local server through socket" };
      await converged(w);
      expect(w.out).toContain('the MariaDB account web_user was not checked: MariaDB does not answer where the API configuration says it is, so nothing was asked of the account — MariaDB is not running there, or cannot be reached. Start it — systemctl start mysql — then run init again: it checks the account then.');
      expect(w.out.join('\n')).not.toContain('systemctl start mariadb');
    });

    test('a different account for v1 is checked too — and again by a run that writes no API configuration (C8 S1 F4: read from the files on this server)', async () => {
      const w = localMariadb();
      w.host.grantsResult = { code: 0, stdout: GRANT_SELECT, stderr: '' };
      w.prompter = scriptedPrompter({ ...operator(w), visible: { ...VISIBLE, [P.v1.user]: 'web_v1' }, secrets: { ...SECRETS, [P.v1.password]: 'another-horse-battery' } });
      // v1 on another connection than v2 (decided over the network): only then has it an account of its own.
      expect(await init(w, firstRun(w, DRAFT, ['--decide', 'api_config.v1_db_transport=tcp']))).toBe(EXIT.OK);
      expect(w.host.grantsCalls.map(call => [call.user, call.password])).toEqual([
        ['web_user', PASSWORD],
        ['web_v1', 'another-horse-battery'],
      ]);
      expect(everywhere(w)).not.toContain('another-horse-battery');
      const asked = w.host.grantsCalls.length;
      expect(await again(w)).toBe(EXIT.OK);
      expect(w.host.grantsCalls.slice(asked).map(call => [call.user, call.password])).toEqual([
        ['web_user', PASSWORD],
        ['web_v1', 'another-horse-battery'],
      ]);
      expect(w.out).toContain('the MariaDB account web_user can only read (SELECT): as it should be');
      expect(w.out).toContain('the MariaDB account web_v1 can only read (SELECT): as it should be');
      expect(everywhere(w)).not.toContain('another-horse-battery');
    });
  });
});

describe("API v1's entity name: the work system knows it, the draft carries it, init never asks", () => {
  const v1Config = (w: World) => w.host.body(join(w.layout.v1!.dirs.shared, 'server_config_api.php')) ?? '';

  test("the draft's entity is written as API_ENTITY; without one, the instance name as before; never a question", async () => {
    const w = makeWorld();
    const prompter = scriptedPrompter(operator(w));
    w.prompter = prompter;
    expect(await init(w, firstRun(w, { ...DRAFT, entity: 'museo_arqueologico' }))).toBe(EXIT.OK);
    expect(v1Config(w)).toContain("define('API_ENTITY', 'museo_arqueologico');");
    expect(prompter.asked.join('\n')).not.toMatch(/entity/i);
    const plain = makeWorld();
    useOperator(plain);
    expect(await init(plain, firstRun(plain))).toBe(EXIT.OK);
    expect(v1Config(plain)).toContain("define('API_ENTITY', 'test');");
  });

  test('a name outside its grammar is refused with the draft, by key — never written', async () => {
    for (const entity of ["mu'seo", 'mu seo', '', 'a'.repeat(81)]) {
      const w = makeWorld();
      useOperator(w);
      expect(await init(w, firstRun(w, { ...DRAFT, entity })), entity).toBe(EXIT.REFUSED);
      expect(w.err.join('\n')).toContain('entity: must be an entity name');
      expect(hostMutations(w)).toEqual([]);
    }
  });

  test('a re-run without --draft still knows it (the journal remembers it with the other draft-only keys)', async () => {
    const w = makeWorld();
    useOperator(w);
    expect(await init(w, firstRun(w, { ...DRAFT, entity: 'museo' }))).toBe(EXIT.OK);
    expect(lastKept(decodeJournal(w.host.body(JOURNAL) ?? '').records)).toEqual({ entity: 'museo' });
    // v1's configuration is lost; the re-run writes it again, with the remembered entity.
    w.host.entries.delete(join(w.layout.v1!.dirs.shared, 'server_config_api.php'));
    rerunMode(w);
    useOperator(w);
    expect(await init(w, ['test'])).toBe(EXIT.OK);
    expect(v1Config(w)).toContain("define('API_ENTITY', 'museo');");
  });
});

describe('`provision init --questions`: every question this host would be asked, with its why and what each answer does', () => {
  const PRIVATE = PANEL_ONE_MACHINE_DRAFT.work.private_dir;
  /**
   * THE REFERENCE HOST of the ratchet: Debian, Apache, a MariaDB on this server, Dédalo run by
   * `ded_museo` under no service (the panel's `work` block names it) — a one-machine install as
   * the panel's own block starts it.
   */
  function referenceHost(): World {
    const { v1: _v1, php_bin: _php, ...rest } = expectedDeclaration(PROFILES.debian, { engine_group: PANEL_ONE_MACHINE_DRAFT.engine_group, media: PANEL_ONE_MACHINE_DRAFT.media });
    const w = makeWorld({ declaration: { ...rest, site: { domain: 'example.org', os_family: 'debian' } } });
    w.host.users.set('ded_museo', 1500);
    w.host.groups.set('ded_museo', 1500);
    w.host.accountGroups.set('ded_museo', { primary: 1500, all: [1500] });
    w.host.seedDir(PRIVATE);
    Object.assign(w.host.entries.get(PRIVATE) as object, { uid: 1500, gid: 1500, mode: 0o700 });
    w.host.seedDir('/run/mysqld');
    w.host.entries.set('/run/mysqld/mysqld.sock', { type: 'other' as never, uid: 0, gid: 0, mode: 0o777, body: '' });
    // MariaDB as the distributions install it: root gets in through the socket file, no password (owner decision 2026-11-30: init then creates the databases and the account itself).
    w.host.mariadbModel = { databases: new Set(), accounts: new Map() };
    return w;
  }
  /** The same reference host, its site also serving API v1 (PHP-FPM as Debian ships it). */
  function referenceHostV1(): World {
    const w = makeWorld({ declaration: expectedDeclaration(PROFILES.debian, { engine_group: PANEL_ONE_MACHINE_DRAFT.engine_group, media: PANEL_ONE_MACHINE_DRAFT.media }) });
    w.host.users.set('ded_museo', 1500);
    w.host.groups.set('ded_museo', 1500);
    w.host.accountGroups.set('ded_museo', { primary: 1500, all: [1500] });
    w.host.seedDir(PRIVATE);
    Object.assign(w.host.entries.get(PRIVATE) as object, { uid: 1500, gid: 1500, mode: 0o700 });
    w.host.seedDir('/run/mysqld');
    w.host.entries.set('/run/mysqld/mysqld.sock', { type: 'other' as never, uid: 0, gid: 0, mode: 0o777, body: '' });
    // MariaDB as the distributions install it: root gets in through the socket file, no password (owner decision 2026-11-30: init then creates the databases and the account itself).
    w.host.mariadbModel = { databases: new Set(), accounts: new Map() };
    return w;
  }
  const KIND_OF_WORDS: Record<string, string> = {
    'a numbered choice': 'choice',
    'a numbered choice, confirmed by typing yes': 'typed_choice',
    'a value you type': 'value',
    'a secret: typed twice, never shown': 'secret',
    'yes or no': 'confirm',
  };
  /** The census as printed: `  N. <title>  (<how it is answered>)`. */
  function census(w: World): { title: string; kind: string }[] {
    return w.out.flatMap(line => {
      const match = /^ {2}\d+\. (.*) {2}\(([^()]+)\)$/.exec(line);
      return match === null ? [] : [{ title: match[1] as string, kind: KIND_OF_WORDS[match[2] as string] ?? `? ${match[2]}` }];
    });
  }
  /** What a real run put to the scripted operator, in the census's words. */
  function askedOf(prompter: { readonly asked: string[] }): { title: string | null; kind: string }[] {
    return prompter.asked.flatMap((entry): { title: string | null; kind: string }[] => {
      const [verb, ...rest] = entry.split(' ');
      if (verb === 'choose') return [{ title: null, kind: 'choice' }];
      if (verb === 'confirm') return [{ title: rest.join(' '), kind: 'confirm' }];
      if (verb === 'visible') return [{ title: rest.join(' '), kind: 'value' }];
      if (verb === 'secret') return [{ title: rest.join(' '), kind: 'secret' }];
      return [];
    });
  }

  test('a dry run: the questions listed, nothing changed, nothing typed, no report, no lock', async () => {
    const w = makeWorld();
    expect(await init(w, [...firstRun(w), '--questions'])).toBe(EXIT.OK);
    expect(hostMutations(w)).toEqual([]);
    expect(w.host.body(JOURNAL)).toBeUndefined();
    expect(w.out.some(line => /^1\. already right/.test(line))).toBe(false);
    expect(w.out[0]).toMatch(/^provision init: the \d+ questions this host would be asked, in order \(nothing was changed, nothing was typed\):$/);
    expect(w.out.at(-1)).toMatch(/^provision init: \d+ in all: numbered choices \d+ \(of them confirmed by typing yes: \d+\), typed values \d+, secrets \d+, yes-or-no \d+$/);
  });

  test('every listed question carries its why; every choice its options, each with what it does', async () => {
    const w = makeWorld();
    await init(w, [...firstRun(w), '--questions']);
    const listed = census(w);
    expect(listed.length).toBeGreaterThanOrEqual(8);
    const starts = w.out.flatMap((line, index) => (/^ {2}\d+\. /.test(line) ? [index] : []));
    for (const [n, at] of starts.entries()) {
      const block = w.out.slice(at, starts[n + 1] ?? w.out.length - 1);
      expect(block[1], block[0]).toMatch(/^ {7}Why: \S/);
      if (/numbered choice/.test(block[0] as string)) {
        const options = block.flatMap((line, index) => (/^ {7}\d+\) /.test(line) ? [index] : []));
        expect(options.length, block[0]).toBeGreaterThan(0);
        for (const option of options) expect(block[option + 1], block[0]).toMatch(/^ {12}\S/);
        expect(block.at(-2), block[0]).toContain('to answer it without being asked: --decide ');
        expect(block.at(-1), block[0]).toMatch(/^ {7}what this means and how to fix it: https:\/\/dedalo\.dev\/docs\/v7\/install\/publication_host_troubleshooting\/#init-[a-z0-9-]+$/);
      }
    }
    // The vhost edit is confirmed by typing; a secret is never given a default.
    // The vhost edit and the owner of the site's home are confirmed by typing; a secret is never given a default.
    expect(listed.filter(row => row.kind === 'typed_choice')).toHaveLength(2);
    expect(w.out.join('\n')).not.toContain('stand-in');
    expect(w.out.join('\n')).not.toContain('stand_in');
  });

  test('THE CENSUS IS THE RUN: it lists exactly what a real run then asks the operator, in order', async () => {
    for (const draft of [DRAFT, { ...DRAFT, databases: { v2: ['web_a'], v1: 'web_a' } }] as DraftDeclaration[]) {
      const listed = makeWorld();
      await init(listed, [...firstRun(listed, draft), '--questions']);
      const real = makeWorld();
      // The operator presses Enter wherever Enter answers (the census lists THAT conversation: another answer may bring another question).
      const prompter = scriptedPrompter(operator(real, { 'api_config.v1_db_transport': SCRIPTED_ENTER }));
      real.prompter = prompter;
      expect(await init(real, firstRun(real, draft))).toBe(EXIT.OK);
      const asked = askedOf(prompter);
      expect(asked.length).toBeGreaterThanOrEqual(8);
      expect(census(listed).map(row => row.kind.replace('typed_choice', 'choice'))).toEqual(asked.map(row => row.kind));
      for (const [index, row] of asked.entries()) if (row.title !== null) expect(census(listed)[index]?.title).toBe(row.title);
    }
  });

  test('the kit, when install.sh was given one, is one more yes-or-no at the end', async () => {
    const w = makeWorld();
    w.host.seedFile('/root/kit.tar', 'KIT', 0o600);
    await init(w, [...firstRun(w), '--kit-file', '/root/kit.tar', '--kit-digest-confirmed', sha('KIT'), '--questions']);
    expect(census(w).at(-1)).toEqual({ title: 'The install converged. Remove the kit /root/kit.tar you gave install.sh (a re-run needs no kit)?', kind: 'confirm' });
  });

  test('C6: a missing package is named BEFORE the questions, with its command, and the census goes on to what the run asks once it is installed', async () => {
    const w = makeWorld();
    w.host.polkit = null; // Debian 13 as installed: no polkitd
    expect(await init(w, [...firstRun(w), '--questions'])).toBe(EXIT.OK);
    const at = w.out.indexOf('provision init: before its first question the run stops until you have done this by hand (init cannot do it):');
    expect(at).toBe(0);
    expect(w.out.slice(at + 1, at + 3)).toEqual(['  - polkit', '      $ apt install polkitd']);
    // …and what comes after it is listed: the same questions a host with polkit is asked.
    const with_ = makeWorld();
    await init(with_, [...firstRun(with_), '--questions']);
    expect(census(w)).toEqual(census(with_));
    expect(census(w).some(row => row.kind === 'secret')).toBe(true);
  });

  test('C6: …and the REAL run on that host asks nothing before it stops (no answer is asked again by the next run)', async () => {
    const w = makeWorld();
    w.host.polkit = null;
    const prompter = scriptedPrompter(operator(w));
    w.prompter = prompter;
    expect(await init(w, firstRun(w))).toBe(EXIT.REFUSED);
    expect(prompter.asked).toEqual([]);
    expect(hostMutations(w)).toEqual([]);
    expect(w.err.some(line => line.includes('need your action before anything is done: polkit'))).toBe(true);
    expect(w.out).toContain('      $ apt install polkitd');
  });

  test('a prerequisite a decision brings (no vhost for the site) is named first too', async () => {
    const w = makeWorld();
    w.host.entries.delete(w.profile.vhost); // no vhost for the site: the operator creates it
    w.vhostText = null;
    expect(await init(w, [...firstRun(w), '--questions'])).toBe(EXIT.OK);
    expect(w.out[0]).toBe('provision init: before its first question the run stops until you have done this by hand (init cannot do it):');
    expect(w.out.some(line => line.startsWith('provision init: once that is done, the run asks what is listed below'))).toBe(true);
  });

  test('--questions takes neither --yes nor --resume', async () => {
    const w = makeWorld();
    expect(await init(w, [...firstRun(w), '--questions', '--yes'])).toBe(EXIT.USAGE);
    expect(w.err[0]).toBe('provision init: --questions only lists the questions; it takes neither --yes nor --resume');
  });

  /**
   * THE RATCHET (clarity plan §3.1: "never ask what a machine knows"). SHRINK-ONLY: a question
   * leaves this list when init learns its answer; none may be added without the owner's word.
   * The plan's target is the last three alone (the account, its password, the vhost edit).
   */
  const REFERENCE_QUESTIONS: readonly { readonly kind: string; readonly title: string }[] = [
    { kind: 'choice', title: 'the group that may reach the publication agent (ded_museo_pubagent)' },
    // ADDED 2026-11-30 on the owner's word (C6: init took the museum's site home for root inside
    // "Apply these N changes?"): the owner of a directory that exists and is somebody's is never
    // changed without a typed yes. Asked only when the site's home exists and is not root's.
    { kind: 'typed_choice', title: 'give /home/example.org to root' },
    { kind: 'confirm', title: 'Apply these <n> changes?' },
    { kind: 'typed_choice', title: "add the instance's include to /etc/apache2/sites-enabled/example.org.conf" },
    // 2026-11-30 (owner: "init creates them"): the account's name and its password left the list —
    // init creates the databases and the read-only account itself, with a password it generates.
  ];

  test("RATCHET: a one-machine draft as the work system's panel builds it, on the reference host — what is still asked", async () => {
    const w = referenceHost();
    expect(await init(w, [...firstRun(w, PANEL_ONE_MACHINE_DRAFT as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
    const listed = census(w).map(row => ({ kind: row.kind, title: row.title.replace(/^Apply these \d+ changes\?$/, 'Apply these <n> changes?') }));
    const byTitle = (rows: readonly { kind: string; title: string }[]) => [...rows].sort((a, b) => (a.title < b.title ? -1 : 1));
    expect(byTitle(listed)).toEqual(byTitle(REFERENCE_QUESTIONS));
    expect(listed.length).toBeLessThanOrEqual(4);
    // What the panel knows is never asked: no database name, no entity, no work system, no account of the host —
    // and nothing about MariaDB at all: no value is typed, no secret.
    expect(listed.map(row => row.title).join('\n')).not.toMatch(/Databases API v2 reads|entity|checkout|host for API|port for API|socket file for API|MariaDB|password/i);
    expect(listed.filter(row => row.kind === 'value' || row.kind === 'secret')).toEqual([]);
  });

  test('…and the real run on that host asks exactly those, converges, pairs by itself and writes the entity nowhere but where v1 would read it', async () => {
    const w = referenceHost();
    const prompter = scriptedPrompter({
      confirm: true,
      choices: { 'account.engine_group': SCRIPTED_ENTER, [vhostId(w)]: 'act', 'home.root': 'act' },
    });
    w.prompter = prompter;
    expect(await init(w, firstRun(w, PANEL_ONE_MACHINE_DRAFT as DraftDeclaration))).toBe(EXIT.OK);
    expect(askedOf(prompter).filter(row => row.kind !== 'confirm' || !/^The install converged/.test(row.title ?? ''))).toHaveLength(REFERENCE_QUESTIONS.length);
    // The account was created, read-only, under the name the work system's entity gives it; its password is in v2.env only.
    expect(w.host.adminProvisionCalls.map(({ password: _password, ...rest }) => rest)).toEqual([{ socket: '/run/mysqld/mysqld.sock', databases: [...PANEL_ONE_MACHINE_DRAFT.databases.v2], user: 'museo_ro', hosts: ['localhost'], account: 'create' }]);
    expect(w.out).toContain('the MariaDB account museo_ro can only read (SELECT): as it should be');
    expect(w.host.pairCalls.map(call => call.dryRun)).toEqual([true, false]);
    // The pairing records the origin the last screen fetched (the panel then opens those addresses).
    expect(w.host.pairCalls.map(call => call.publicUrl)).toEqual(['https://example.org', 'https://example.org']);
    // …and the plan shown before the confirmation names it in the pairing command it will run.
    expect(w.out.some(line => line.includes(' add test --fragment ') && line.endsWith('--token-stdin --public-url https://example.org'))).toBe(true);
    expect(w.out.some(line => line.startsWith('The public addresses of example.org,'))).toBe(true);
    expect(w.out.at(-2)).toBe("Pairing: this host is paired with the work system as 'test'.");
    // C6 P-A7: the SAME command again on that converged, paired host — every item already right, nothing asked.
    seedSource(w.host);
    w.out.length = 0;
    const second = scriptedPrompter({});
    w.prompter = second;
    const before = hostMutations(w).length;
    expect(await init(w, firstRun(w, PANEL_ONE_MACHINE_DRAFT as DraftDeclaration))).toBe(EXIT.OK);
    expect(second.asked).toEqual([]);
    expect(w.out).toContain('provision init: everything is already right: nothing is left to do');
    expect(w.out).toContain("provision init: instance 'test' is right; nothing was changed");
    expect(w.out.filter(line => /^\d\. /.test(line)).slice(1)).toEqual(['2. will change (0)', '3. needs your decision (0)']);
    expect(hostMutations(w)).toHaveLength(before);
  });

  // C10 S2 F3 → C11 S1#2/S2#1: no service runs Dédalo. One run adds ded_museo to the group and says
  // to start Dédalo again from a new login. Every later run said "it has no process of Dédalo it
  // can name; until it is, the panel shows this host as unreachable" — beside a Dédalo restarted
  // WITH the group (Groups: 984 989) and a panel saying Reachable OK. Now it reads the processes.
  const CHECKOUT = PANEL_ONE_MACHINE_DRAFT.work.checkout;
  async function joinedThenRerun(between: (w: World) => void, before: (w: World) => void = () => {}): Promise<World> {
    const w = referenceHost();
    before(w);
    w.prompter = scriptedPrompter({ confirm: true, choices: { 'account.engine_group': SCRIPTED_ENTER, [vhostId(w)]: 'act', 'home.root': 'act' } });
    expect(await init(w, firstRun(w, PANEL_ONE_MACHINE_DRAFT as DraftDeclaration))).toBe(EXIT.OK);
    // The joining run: its outcome line says it; its last screen adds nothing about an earlier run.
    expect(w.out.some(line => line.includes(restartByHandLine('ded_museo', 'ded_museo_pubagent')))).toBe(true);
    expect(w.out.join('\n')).not.toContain('Dédalo and the group');
    between(w);
    seedSource(w.host);
    w.out.length = 0;
    w.prompter = scriptedPrompter({});
    expect(await init(w, firstRun(w, PANEL_ONE_MACHINE_DRAFT as DraftDeclaration))).toBe(EXIT.OK);
    expect(w.out).toContain("provision init: instance 'test' is right; nothing was changed");
    // Never a claim about the panel: init does not read it.
    expect(w.out.join('\n')).not.toMatch(/panel shows this host as unreachable|no process of Dédalo it can name/);
    return w;
  }
  const restartLine = `  ${restartByHandLine('ded_museo', 'ded_museo_pubagent')}`;
  /** The last screen's lines about Dédalo and the group, from the converged line on. */
  const restartPart = (w: World) => {
    const end = w.out.slice(w.out.indexOf("provision init: instance 'test' is right; nothing was changed"));
    const at = end.findIndex(line => /^Dédalo (and the group|runs without the group)/.test(line));
    if (at >= 0) expect(end.findIndex(line => line.startsWith('Pairing: '))).toBeGreaterThan(at);
    return at < 0 ? [] : end.slice(at, at + 2);
  };

  test('C11 S2#1: Dédalo restarted from a new login (its process holds the group) — nothing is said', async () => {
    let old = 0;
    const w = await joinedThenRerun(
      w => {
        // The operator stops it and starts it again from a new login: the new process has the group.
        w.host.stopProcess(old);
        w.host.startDraftProcess('ded_museo', 1500, CHECKOUT);
      },
      w => {
        old = w.host.startDraftProcess('ded_museo', 1500, CHECKOUT);
      },
    );
    expect(restartPart(w)).toEqual([]);
  });

  test('C11 S2#1: Dédalo still runs as started before the join — the pid, and the restart text', async () => {
    let old = 0;
    const w = await joinedThenRerun(() => {}, w => {
      old = w.host.startDraftProcess('ded_museo', 1500, CHECKOUT);
      // A shell of the account in the checkout is not Dédalo (Name bash): never judged.
      w.host.startDraftProcess('ded_museo', 1500, CHECKOUT, 'bash');
    });
    expect(restartPart(w)).toEqual([
      `Dédalo runs without the group ded_museo_pubagent: its process ${old} (ded_museo, in ${CHECKOUT}) was started before ded_museo joined it, and cannot reach the publication agent.`,
      restartLine,
    ]);
  });

  test('C11 S2#1: no running Dédalo found — says exactly what was looked for; /proc unreadable — says so', async () => {
    const none = await joinedThenRerun(w => {
      w.host.seedDir('/proc');
      w.host.startDraftProcess('other', 1600, CHECKOUT); // another account's bun there: not ded_museo's
      w.host.startDraftProcess('ded_museo', 1500, '/tmp'); // ded_museo's bun elsewhere: not this checkout
    });
    const [said, line] = restartPart(none);
    expect(said).toMatch(/^Dédalo and the group ded_museo_pubagent: an earlier run of init \(\S+\) added ded_museo to ded_museo_pubagent\. init found no running Dédalo of ded_museo \(a bun process of ded_museo working in \/home\/dedalo\/v7\/master_dedalo\)/);
    expect(line).toBe(restartLine);
    const unread = await joinedThenRerun(w => {
      w.host.entries.delete('/proc'); // the listing fails
    });
    expect(restartPart(unread)[0]).toContain("init could not read this server's processes (/proc), so it cannot tell whether Dédalo was started again since");
  });

  // Review C10-3 §2: the owed restart is said only while the group item is RIGHT. A later run that
  // finds the account out of the group re-joins it itself: ITS outcome line says the restart, and
  // the last screen never adds "an earlier run" over it.
  test('C10 S2 F3 negative: a later run whose group item is not right (the account dropped, joined again) — no "an earlier run" line', async () => {
    const w = referenceHost();
    w.prompter = scriptedPrompter({ confirm: true, choices: { 'account.engine_group': SCRIPTED_ENTER, [vhostId(w)]: 'act', 'home.root': 'act' } });
    expect(await init(w, firstRun(w, PANEL_ONE_MACHINE_DRAFT as DraftDeclaration))).toBe(EXIT.OK);
    // Somebody took ded_museo out of the group after the joining run.
    w.host.groupMembers.set('ded_museo_pubagent', []);
    seedSource(w.host);
    w.out.length = 0;
    const later = scriptedPrompter({ confirm: true, choices: { 'account.engine_group': SCRIPTED_ENTER } });
    w.prompter = later;
    expect(await init(w, firstRun(w, PANEL_ONE_MACHINE_DRAFT as DraftDeclaration))).toBe(EXIT.OK);
    // The group item was NOT right: it was asked and acted on again, and the run reached its last screen.
    expect(w.out).toContain("      - the group 'ded_museo_pubagent' exists and ded_museo, the account that runs Dédalo, is not in it yet");
    expect(askedOf(later).map(row => row.kind)).toEqual(['choice', 'confirm']);
    expect(w.host.groupMembers.get('ded_museo_pubagent')).toEqual(['ded_museo']);
    expect(w.out.some(line => line.startsWith('Pairing: '))).toBe(true);
    expect(w.out.some(line => line.includes(restartByHandLine('ded_museo', 'ded_museo_pubagent')))).toBe(true);
    expect(w.out.join('\n')).not.toContain('an earlier run of init');
  });

  /**
   * THE SAME RATCHET for a site that also serves API v1 (review 2026-11-29: the v2-only fixture
   * alone let a v1 question grow unseen). SHRINK-ONLY as above.
   */
  const REFERENCE_QUESTIONS_V1_V2: readonly { readonly kind: string; readonly title: string }[] = [
    ...REFERENCE_QUESTIONS,
    // 2026-11-30 (C6): `how v1 reaches MariaDB` and v1's account left the list — the socket file
    // found on the server and "the same MariaDB, so the same account" are facts init says.
    { kind: 'secret', title: SECRET_PROMPTS.v1.webUserCode },
  ];

  test("RATCHET (v1+v2): the panel's one-machine draft for a site that also serves API v1 — what is still asked", async () => {
    const w = referenceHostV1();
    expect(await init(w, [...firstRun(w, PANEL_ONE_MACHINE_DRAFT_V1_V2 as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
    const listed = census(w).map(row => ({ kind: row.kind, title: row.title.replace(/^Apply these \d+ changes\?$/, 'Apply these <n> changes?') }));
    const byTitle = (rows: readonly { kind: string; title: string }[]) => [...rows].sort((a, b) => (a.title < b.title ? -1 : 1));
    expect(byTitle(listed)).toEqual(byTitle(REFERENCE_QUESTIONS_V1_V2));
    expect(listed.length).toBeLessThanOrEqual(5);
    expect(listed.map(row => row.title).join('\n')).not.toMatch(/Database API v1 reads|Databases API v2 reads|entity|checkout|socket file for API|how v1 reaches MariaDB|account for API v1|MariaDB account|Password of/i);
  });

  test('…and the real run on that host asks exactly those and converges', async () => {
    const w = referenceHostV1();
    const prompter = scriptedPrompter({
      confirm: true,
      choices: { 'account.engine_group': SCRIPTED_ENTER, [vhostId(w)]: 'act', 'home.root': 'act' },
      secrets: { [SECRET_PROMPTS.v1.webUserCode]: WEB_CODE },
    });
    w.prompter = prompter;
    expect(await init(w, firstRun(w, PANEL_ONE_MACHINE_DRAFT_V1_V2 as DraftDeclaration))).toBe(EXIT.OK);
    expect(askedOf(prompter).filter(row => row.kind !== 'confirm' || !/^The install converged/.test(row.title ?? ''))).toHaveLength(REFERENCE_QUESTIONS_V1_V2.length);
  });
});

describe('C6 campaign shape (Ubuntu 24.04 S1): a work system with NO publication target yet, a stock vhost — what is still asked', () => {
  /**
   * The host the campaign installed: v1 + v2, a MariaDB on the server, the vhost logging into the
   * distribution's log directory, and a draft that names NO database (the work system publishes to
   * none yet). It was asked 11 questions; 6 "could have been known". SHRINK-ONLY, as the ratchets above.
   */
  const { databases: _databases, ...NO_DATABASES } = PANEL_ONE_MACHINE_DRAFT_V1_V2;
  /** /etc/apache2/envvars as the apache2 package ships it (Debian 13, Ubuntu 24.04). */
  const STOCK_ENVVARS =
    '# envvars - default environment variables for apache2ctl\nunset HOME\nif [ "${APACHE_CONFDIR##/etc/apache2-}" != "${APACHE_CONFDIR}" ] ; then\n\tSUFFIX="-${APACHE_CONFDIR##/etc/apache2-}"\nelse\n\tSUFFIX=\nfi\n' +
    'export APACHE_RUN_USER=www-data\nexport APACHE_RUN_GROUP=www-data\nexport APACHE_PID_FILE=/var/run/apache2$SUFFIX/apache2.pid\nexport APACHE_RUN_DIR=/var/run/apache2$SUFFIX\n' +
    'export APACHE_LOCK_DIR=/var/lock/apache2$SUFFIX\nexport APACHE_LOG_DIR=/var/log/apache2$SUFFIX\nexport LANG=C\nexport LANG\n';
  const CAMPAIGN_QUESTIONS: readonly string[] = [
    'choice: the group that may reach the publication agent (ded_museo_pubagent)',
    // The site's home exists and is the site account's: its owner is changed only on a typed yes.
    'typed_choice: give /home/example.org to root',
    "typed_choice: add the instance's include to /etc/apache2/sites-enabled/example.org.conf",
    'confirm: Apply these <n> changes?',
    // The work system publishes to no database yet: only the operator knows the name it will use.
    `value: ${SECRET_PROMPTS.v2.names}`,
    // 2026-11-30 (owner: "init creates them"): the account's name and password are no longer asked.
    `secret: ${SECRET_PROMPTS.v1.webUserCode}`,
  ];
  function campaignHost(): World {
    const w = makeWorld({ declaration: expectedDeclaration(PROFILES.debian, { engine_group: PANEL_ONE_MACHINE_DRAFT.engine_group, media: PANEL_ONE_MACHINE_DRAFT.media }) });
    w.host.users.set('ded_museo', 1500);
    w.host.groups.set('ded_museo', 1500);
    w.host.accountGroups.set('ded_museo', { primary: 1500, all: [1500] });
    const privateDir = PANEL_ONE_MACHINE_DRAFT.work.private_dir;
    w.host.seedDir(privateDir);
    Object.assign(w.host.entries.get(privateDir) as object, { uid: 1500, gid: 1500, mode: 0o700 });
    w.host.seedDir('/run/mysqld');
    w.host.entries.set('/run/mysqld/mysqld.sock', { type: 'other' as never, uid: 0, gid: 0, mode: 0o777, body: '' });
    w.host.seedFile(
      w.profile.vhost,
      '<VirtualHost *:443>\n  ServerName example.org\n  DocumentRoot /home/example.org/public_html\n  SSLEngine on\n' +
        // AS THE HOST HAS IT (C7 S1/S2, 2026-11-30): the stock vhost spells the directory `${APACHE_LOG_DIR}`.
        // This fixture used to replace it by /var/log/apache2, so the gate was green while every Debian and
        // Ubuntu host was still asked web.logs.
        '  ErrorLog ${APACHE_LOG_DIR}/example.org_error.log\n  CustomLog ${APACHE_LOG_DIR}/example.org_access.log combined\n</VirtualHost>\n',
    );
    w.host.seedFile(APACHE_ENVVARS, STOCK_ENVVARS);
    w.host.seedFile('/etc/logrotate.d/apache2', '/var/log/apache2/*.log {\n\tdaily\n\trotate 14\n}\n');
    // MariaDB as the distributions install it: root gets in through the socket file, no password (owner decision 2026-11-30: init then creates the databases and the account itself).
    w.host.mariadbModel = { databases: new Set(), accounts: new Map() };
    return w;
  }
  const listedOf = (w: World) =>
    w.out.flatMap(line => {
      const match = /^ {2}\d+\. (.*) {2}\(([^()]+)\)$/.exec(line);
      if (match === null) return [];
      const kind = { 'a numbered choice': 'choice', 'a numbered choice, confirmed by typing yes': 'typed_choice', 'a value you type': 'value', 'a secret: typed twice, never shown': 'secret', 'yes or no': 'confirm' }[match[2] as string];
      return [`${kind}: ${(match[1] as string).replace(/^Apply these \d+ changes\?$/, 'Apply these <n> changes?')}`];
    });

  // C10 S2 F5: the vhost question's answers say "the two lines shown above" — and the census showed
  // none; a host asked one question read "the 1 questions".
  test('C10 S2 F5: `--questions` shows what a question\'s answers call "shown above", before them', async () => {
    const w = campaignHost();
    expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
    const head = w.out.findIndex(line => /^ {2}\d+\. add the instance's include to /.test(line));
    expect(head).toBeGreaterThan(-1);
    const block = w.out.slice(head + 1, w.out.findIndex((line, index) => index > head && /^ {2}\d+\. /.test(line)));
    const firstOption = block.findIndex(line => /^ {7}1\) /.test(line));
    const before = block.slice(0, firstOption).join('\n');
    expect(block[firstOption + 1]).toContain('the two lines shown above');
    expect(before).toContain('$ # dedalo-provision: test vhost_reference');
    expect(before).toMatch(/\$ IncludeOptional \S+\/web\.apache\.conf/);
    expect(before).toMatch(/diff \/etc\/apache2\/sites-enabled\/example\.org\.conf:/);
  });

  test('C10 S2 F5: one question is "the one question", never "the 1 questions"', () => {
    const lines = questionLines([{ kind: 'confirm', title: 'Apply these 3 changes?', why: 'w', options: [] }]);
    expect(lines[0]).toBe('provision init: the one question this host would be asked (nothing was changed, nothing was typed):');
    expect(lines.join('\n')).not.toMatch(/\b1 questions\b/);
  });

  test('RATCHET: 11 → 8 → 6 (5 where the site home is already root\'s or does not exist yet) — the logs, how v1 reaches MariaDB, v1\'s default database, v1\'s account, and now the APIs\' account and its password are no longer asked', async () => {
    const w = campaignHost();
    expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
    expect(listedOf(w)).toEqual([...CAMPAIGN_QUESTIONS]);
    expect(w.out.at(-1)).toBe('provision init: 6 in all: numbered choices 3 (of them confirmed by typing yes: 2), typed values 1, secrets 1, yes-or-no 1');
    expect(w.out.join('\n')).not.toContain(SECRET_PROMPTS.v2.user);
  });

  test('C7 S1/S2: the stock Debian vhost logs to ${APACHE_LOG_DIR}: read through /etc/apache2/envvars, it is rotated by the distribution — said as a fact, not asked', async () => {
    const w = campaignHost();
    expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
    expect(listedOf(w).join('\n')).not.toContain('move the vhost logs');
    const said = w.out.join('\n');
    expect(said).not.toContain('${APACHE_LOG_DIR}');
  });

  test('MUTATION: without the envvars file ${APACHE_LOG_DIR} leads nowhere init can tell — the question comes back, and says it is not known (never "nothing rotates it")', async () => {
    const w = campaignHost();
    w.host.entries.delete(APACHE_ENVVARS);
    expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
    expect(listedOf(w)).toEqual([...CAMPAIGN_QUESTIONS.slice(0, 3), 'choice: move the vhost logs to /var/log/apache2/example.org', ...CAMPAIGN_QUESTIONS.slice(3)]);
  });

  test('MUTATION: the same host with a MariaDB that does not let root in is asked the account and its password again (the census follows the server, not a wish)', async () => {
    const w = campaignHost();
    w.host.mariadbModel = null;
    expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
    expect(listedOf(w)).toEqual([...CAMPAIGN_QUESTIONS.slice(0, -1), `value: ${SECRET_PROMPTS.v2.user}`, `secret: ${SECRET_PROMPTS.v2.password}`, CAMPAIGN_QUESTIONS.at(-1) as string]);
    // The account's question proposes a name: Enter takes it.
    const at = w.out.findIndex(line => line.includes(SECRET_PROMPTS.v2.user));
    expect(w.out.slice(at, at + 3)).toContain('       Enter takes: museo_ro');
  });

  test('…and the real run asks exactly those, in that order, and converges', async () => {
    const w = campaignHost();
    const prompter = scriptedPrompter({
      confirm: true,
      choices: { 'account.engine_group': SCRIPTED_ENTER, [vhostId(w)]: 'act', 'home.root': 'act' },
      visible: { [SECRET_PROMPTS.v2.names]: 'museo_web' },
      secrets: { [SECRET_PROMPTS.v1.webUserCode]: WEB_CODE },
    });
    w.prompter = prompter;
    expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.OK);
    const asked = prompter.asked.filter(line => /^(choose|confirm|visible|secret) /.test(line) && !line.startsWith('confirm The install converged'));
    expect(asked).toHaveLength(CAMPAIGN_QUESTIONS.length);
    expect(asked.map(line => line.split(' ')[0])).toEqual(['choose', 'choose', 'choose', 'confirm', 'visible', 'secret']);
    // The database typed a moment ago is created, and the account with it.
    expect([...(w.host.mariadbModel?.databases ?? [])]).toEqual(['museo_web']);
    expect(w.host.mariadbModel?.accounts.get('museo_ro')?.grants).toEqual(new Set(['museo_web']));
    // One name typed: v1 reads it; the account init created, in both files.
    const v1 = w.host.body(join(w.layout.v1!.dirs.shared, 'server_config_api.php')) ?? '';
    expect(v1).toContain("$DEFAULT_DDBB = 'museo_web';");
    expect(v1).toContain("define('MYSQL_DEDALO_USERNAME_CONN', 'museo_ro');");
    expect(w.host.body(join(w.layout.state.apis.v2.shared, 'v2.env')) ?? '').toContain("DB_USER='museo_ro'");
    // C7 P-A8: the vhost's logs are rotated by the distribution, so NO log directory of the site's own and
    // NO rotation for it are provisioned (they were: an empty directory, a stanza that matched nothing).
    expect(JSON.parse(w.host.body(w.layout.declarationPath) ?? '{}').site.web_logs).toBe('elsewhere');
    expect(w.host.lstat('/var/log/apache2/example.org')).toBeNull();
    expect(w.host.lstat('/etc/logrotate.d/dedalo_test_web')).toBeNull();
    expect(w.host.lstat('/etc/logrotate.d/dedalo_test_v1')).not.toBeNull();
  });
  /* C7 S3 (Ubuntu 26.04, 2026-11-30): the same host BEFORE `apt install mariadb-server`. It was asked
     six MariaDB questions and never told that MariaDB was missing. */
  function withoutMariadb(state: 'absent' | 'stopped' = 'absent'): World {
    const w = campaignHost();
    w.host.entries.delete('/run/mysqld/mysqld.sock');
    w.host.mariadbModel = null;
    if (state === 'absent') w.host.unitProps.delete('mariadb');
    else w.host.unitProps.set('mariadb', { LoadState: 'loaded', ActiveState: 'inactive' });
    return w;
  }
  const FIRST = 'provision init: before its first question the run stops until you have done this by hand (init cannot do it):';
  const MARIADB_PROMPTS = [SECRET_PROMPTS.v2.socket, SECRET_PROMPTS.v2.host, SECRET_PROMPTS.v2.port, SECRET_PROMPTS.v2.user, SECRET_PROMPTS.v2.password, SECRET_PROMPTS.v1.socket, SECRET_PROMPTS.v1.host];

  test('C7: no MariaDB on the server — `--questions` names it FIRST with the package to install, then lists what the run asks once it is there: the same questions as the host that has it', async () => {
    const w = withoutMariadb();
    expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
    expect(w.out.slice(0, 4)).toEqual([
      FIRST,
      '  - MariaDB is not installed on this server',
      '      $ apt install mariadb-server',
      'provision init: once that is done, the run asks what is listed below (what you do by hand may add or remove a question: list them again then)',
    ]);
    // Census == the run that follows the install: exactly the campaign's questions, none about where MariaDB is or its account.
    expect(listedOf(w)).toEqual([...CAMPAIGN_QUESTIONS]);
    const said = w.out.join('\n');
    for (const prompt of MARIADB_PROMPTS) expect(said).not.toContain(prompt);
    expect(w.out.at(-1)).toBe('provision init: 6 in all: numbered choices 3 (of them confirmed by typing yes: 2), typed values 1, secrets 1, yes-or-no 1');
  });

  test('C7: …and the REAL run asks NOTHING: it stops before its first question with the command, why, and the way out for a MariaDB on another machine', async () => {
    const w = withoutMariadb();
    const prompter = scriptedPrompter(operator(w));
    w.prompter = prompter;
    expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.REFUSED);
    expect(prompter.asked).toEqual([]);
    expect(hostMutations(w)).toEqual([]);
    expect(w.err.some(line => line.includes('need your action before anything is done: MariaDB is not installed on this server'))).toBe(true);
    const at = w.out.findIndex(line => line.startsWith('4. needs your action ('));
    const block = w.out.slice(at, w.out.findIndex((line, index) => index > at && !/^ {2}/.test(line)));
    expect(block).toContain('  MariaDB is not installed on this server (nothing is changed until this is settled)');
    expect(block).toContain('      $ apt install mariadb-server');
    expect(block.some(line => line.startsWith('      Why: the public APIs read the published data from MariaDB'))).toBe(true);
    expect(block.join('\n')).toContain('--decide host.mariadb=elsewhere');
    expect(block.join('\n')).toContain('#init-host-mariadb');
    // C8 S2 F2: a stop before any question asked nothing — no "need your decision", the report once,
    // and only the prerequisite under "needs your action" (no optional item naming an uncreated account).
    const all = [...w.out, ...w.err].join('\n');
    expect(all).not.toContain('need your decision');
    expect(all).not.toContain('the report with your answers');
    expect(w.err.some(line => line.startsWith('provision init: once these are done, init asks about: '))).toBe(true);
    // Said once (C11 S2#5): no second "needs your action" block; the stop names only the prerequisite.
    expect(w.out.some(line => line.startsWith('needs your action ('))).toBe(false);
    expect(w.err.find(line => line.includes('these need your action before anything is done: '))).toContain('these need your action before anything is done: MariaDB is not installed on this server — ');
    expect(w.err.filter(line => line.startsWith('then re-run: '))).toHaveLength(1);
    // C9 S4 F7: the line names EVERY question the next run asks — the vhost's (not blocking) included —
    // and the help is the action's, never the decision's.
    const next = w.err.find(line => line.startsWith('provision init: once these are done, init asks about: ')) as string;
    expect(next).toContain("add the instance's include to /etc/apache2/sites-enabled/example.org.conf");
    expect(next).toContain('the group that may reach the publication agent');
    expect(w.err.at(-1)).toEndWith('#init-refused-action');
    expect(all).not.toContain('#init-refused-decision');
  });

  // C10 S4 F2 (RHEL 10): MariaDB installed but stopped — the report and the stop's forecast said
  // "how v1 reaches MariaDB … Over TCP (recommended)" and "let v1 reach MariaDB over TCP", derived
  // from the socket a stopped MariaDB has not made yet; once it ran, neither was asked.
  test('C10 S4 F2: a stopped MariaDB — the plan said is the host once it runs: no v1-over-TCP question derived from its missing socket', async () => {
    const w = makeWorld({ os: 'el' });
    for (const path of [...w.host.entries.keys()]) if (path.endsWith('.sock') && path.includes('mysql')) w.host.entries.delete(path);
    w.host.mariadbModel = null;
    w.host.unitProps.set('mariadb', { LoadState: 'loaded', ActiveState: 'inactive' });
    expect(w.layout.v1).not.toBeNull(); // the subject: v1 is installed
    w.prompter = scriptedPrompter(operator(w));
    expect(await init(w, firstRun(w))).toBe(EXIT.REFUSED);
    const all = [...w.out, ...w.err].join('\n');
    expect(all).toContain('MariaDB is not running on this server');
    // C11 S3#2 (C10 F8 STILL): installed and stopped is never explained as a server to install.
    expect(all).not.toContain('Installing a database server is yours to do');
    expect(all).toContain('the one of this server is installed and not running. Starting it is yours to do');
    expect(all).not.toContain('Over TCP (host and port) (recommended)');
    expect(all).not.toContain('let v1 reach MariaDB over TCP');
    expect(all).not.toMatch(/init asks about: [^\n]*how v1 reaches MariaDB/);
  });

  // C10 S2 F4: with MariaDB stopped and no socket file on disk, init said the socket was "found on
  // this server". What is said is what was measured: where MariaDB puts it once it runs.
  const SOCKET_ONCE_RUNNING = "where this distribution's MariaDB puts it once it runs (no socket file is there now)";
  test('C10 S2 F4: a stopped MariaDB — the report never says its socket was found on this server; it says where it will be', async () => {
    const w = makeWorld({ os: 'el' });
    for (const path of [...w.host.entries.keys()]) if (path.endsWith('.sock') && path.includes('mysql')) w.host.entries.delete(path);
    w.host.mariadbModel = null;
    w.host.unitProps.set('mariadb', { LoadState: 'loaded', ActiveState: 'inactive' });
    w.prompter = scriptedPrompter(operator(w));
    expect(await init(w, firstRun(w))).toBe(EXIT.REFUSED);
    const all = [...w.out, ...w.err].join('\n');
    expect(all).not.toMatch(/socket[^\n]*found on this server/);
    expect(all).not.toContain('one answers on this server (its socket file');
    expect(all).toContain(SOCKET_ONCE_RUNNING);
    // C11 S1#3: the database account item said init IS the administrator of a MariaDB that was down.
    expect(all).not.toContain("init is the administrator of this server's MariaDB");
    expect(all).toContain('once MariaDB runs, init is its administrator (root, through the socket file');
  });

  test('C10 S2 F4 control: the same host with MariaDB RUNNING — its socket is said as found on this server', async () => {
    const w = makeWorld({ os: 'el' });
    w.prompter = scriptedPrompter(operator(w));
    await init(w, firstRun(w));
    const all = [...w.out, ...w.err].join('\n');
    expect(all).toMatch(/socket[^\n]*found on this server/);
    expect(all).not.toContain(SOCKET_ONCE_RUNNING);
  });

  test('C8 S2 F2: the stop quotes the operator\'s own install.sh line (stage/invocation) as the command to run again', async () => {
    const w = withoutMariadb();
    const line = `cd /root && sh install.sh test --kit 'my kit.tar.gz' --kit-sha256 ${'b'.repeat(64)}`;
    w.host.seedFile(`${INIT}/test/stage/invocation`, `${line}\n`, 0o600);
    w.prompter = scriptedPrompter(operator(w));
    expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.REFUSED);
    expect(w.err).toContain(`then re-run: ${line}`);
    // C11 S2#5: the command once on the whole screen.
    expect([...w.out, ...w.err].filter(said => said.includes(line))).toHaveLength(1);
    expect([...w.out, ...w.err].join('\n')).not.toContain('--source <dir> (or --kit <file>), once');
  });

  // Q9 (owner ruling 2026-12-17): a host whose rerun.env predates root's kept install.sh, re-run
  // from the copy in agent_dir: the stop never quotes that line back (no fallback), it says to run
  // once with --source or --kit — which keeps the copy.
  test('Q9: no kept install.sh: the stop never names the agent_dir copy, it asks for one run with --source or --kit', async () => {
    const w = withoutMariadb();
    const old = `cd /root && sh ${w.layout.agentDir}/deploy/install.sh test`;
    w.host.seedFile(`${INIT}/test/stage/invocation`, `${old}\n`, 0o600);
    w.prompter = scriptedPrompter(operator(w));
    expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.REFUSED);
    const said = [...w.out, ...w.err].join('\n');
    expect(said).not.toContain(`${w.layout.agentDir}/deploy/install.sh`);
    expect(w.err).toContain('then re-run: sh install.sh test --source <dir> (or --kit <file>), once: root keeps no whole copy of install.sh for this instance (none yet, or one cut short), and that run keeps it');
  });

  // C11 S3#3 (Ubuntu 26): the MariaDB stop forecast only the vhost question; the next run also asked
  // "Apply these 6 changes?" and the database names. The forecast is the census: EXACTLY what the
  // next run asks, in order — the decisions, the confirmation, the values not kept.
  test('C11 S3#3: the MariaDB stop forecasts exactly the next run\'s questions — decisions, Apply, values — in order', async () => {
    const w = withoutMariadb('stopped');
    w.prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
    expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.REFUSED);
    const next = w.err.find(line => line.startsWith('provision init: once these are done, init asks about: ')) as string;
    expect(next).toBeDefined();
    // MariaDB started: the run that follows.
    w.host.seedDir('/run/mysqld');
    w.host.entries.set('/run/mysqld/mysqld.sock', { type: 'other' as never, uid: 0, gid: 0, mode: 0o777, body: '' });
    w.host.unitProps.set('mariadb', { LoadState: 'loaded', ActiveState: 'active' });
    w.host.mariadbModel = { databases: new Set(), accounts: new Map() };
    const after = scriptedPrompter(CAMPAIGN_OPERATOR(w));
    w.prompter = after;
    w.out.length = 0;
    const code = await init(w, firstRun(w, NO_DATABASES as DraftDeclaration));
    expect(code).toBe(EXIT.OK);
    // A decision is logged by id: its title, as this host's plan names it.
    const decisionTitles: Record<string, string> = {
      'account.engine_group': 'the group that may reach the publication agent (ded_museo_pubagent)',
      'home.root': 'give /home/example.org to root',
      [vhostId(w)]: "add the instance's include to /etc/apache2/sites-enabled/example.org.conf",
    };
    const titleOf = (line: string): string => {
      const choose = /^choose (\S+)$/.exec(line);
      return choose === null ? line.replace(/^(confirm|visible|secret) /, '') : (decisionTitles[choose[1] as string] ?? line);
    };
    const asked = after.asked.filter(line => /^(choose|confirm|visible|secret) /.test(line) && !line.startsWith('confirm The install converged')).map(titleOf);
    expect(asked.some(title => /^Apply these \d+ changes\?$/.test(title))).toBe(true);
    expect(asked).toContain(SECRET_PROMPTS.v2.names);
    expect(next).toBe(`provision init: once these are done, init asks about: ${asked.join('; ')}`);
  });

  test('C7: a MariaDB that is installed but stopped is told apart: the command starts it', async () => {
    const w = withoutMariadb('stopped');
    expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
    expect(w.out.slice(0, 3)).toEqual([FIRST, '  - MariaDB is not running on this server', '      $ systemctl enable --now mariadb']);
    expect(listedOf(w)).toEqual([...CAMPAIGN_QUESTIONS]);
  });

  test('C7: `--decide host.mariadb=elsewhere` — MariaDB runs on another machine: no stop, and init asks where it is and for the account, as before', async () => {
    const w = withoutMariadb();
    expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--decide', 'host.mariadb=elsewhere', '--questions'])).toBe(EXIT.OK);
    expect(w.out).not.toContain(FIRST);
    const listed = listedOf(w);
    for (const prompt of [SECRET_PROMPTS.v2.socket, SECRET_PROMPTS.v2.host, SECRET_PROMPTS.v2.port, SECRET_PROMPTS.v2.names, SECRET_PROMPTS.v2.user]) expect(listed).toContain(`value: ${prompt}`);
    expect(listed).toContain(`secret: ${SECRET_PROMPTS.v2.password}`);
  });

  // Review febefad040 F8: the answer lived on ONE command line. A first run that stopped later (a
  // refusal, a failed step) was followed by a re-run without the flag — which stopped at "MariaDB is
  // not installed on this server" again, on a host whose MariaDB is in a container.
  describe('`--decide host.mariadb=elsewhere` is a statement about the host: remembered from the run it is given to', () => {
    const ELSEWHERE = ['--decide', 'host.mariadb=elsewhere'];
    const stated = (w: World) => decodeJournal(w.host.body(JOURNAL) ?? '').records.filter(record => record.item === 'answer.stated').map(record => record.detail);
    /** A real first run given the statement, which then stops for another reason (no terminal: its decisions stay open). */
    async function firstRunStopped(): Promise<World> {
      const w = withoutMariadb();
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--yes', ...ELSEWHERE])).toBe(EXIT.REFUSED);
      expect(w.err.join('\n')).not.toContain('MariaDB is not installed');
      w.out.length = 0;
      w.err.length = 0;
      return w;
    }

    test('the run that is given it records it AT ONCE — it outlives the refusal that ends that run; the next run, without the flag, is not stopped and says whose answer it is', async () => {
      const w = await firstRunStopped();
      expect(stated(w)).toEqual([{ name: 'host.mariadb', outcome: 'elsewhere' }]);
      expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
      expect(w.out).not.toContain(FIRST);
      expect(listedOf(w)).toContain(`value: ${SECRET_PROMPTS.v2.socket}`);
      w.out.length = 0;
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--yes'])).toBe(EXIT.REFUSED);
      expect(w.err.join('\n')).not.toContain('MariaDB is not installed');
      expect(reportOf(w, 'host.mariadb').join('\n')).toContain('MariaDB is reachable elsewhere, as you said (another machine, a container, or a socket file or port of its own)');
      // Said again by the same flag: nothing more is recorded.
      expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--yes', ...ELSEWHERE])).toBe(EXIT.REFUSED);
      expect(stated(w)).toHaveLength(1);
    });

    test('taken back with --decide host.mariadb=manual: recorded too, and the runs after it stop at the prerequisite again', async () => {
      const w = await firstRunStopped();
      expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--yes', '--decide', 'host.mariadb=manual'])).toBe(EXIT.REFUSED);
      expect(stated(w)).toEqual([
        { name: 'host.mariadb', outcome: 'elsewhere' },
        { name: 'host.mariadb', outcome: 'manual' },
      ]);
      expect([...w.out, ...w.err].join('\n')).toContain('MariaDB is not installed on this server');
      // …and it stays taken back: the runs after it, with no flag, stop at the prerequisite.
      w.out.length = 0;
      expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
      expect(w.out[0]).toBe(FIRST);
    });

    test('a census (--questions) and a dry run change nothing on the host: the statement is used for that run and not remembered', async () => {
      const w = withoutMariadb();
      expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), ...ELSEWHERE, '--questions'])).toBe(EXIT.OK);
      expect(w.out).not.toContain(FIRST);
      expect(w.host.body(JOURNAL)).toBeUndefined();
      w.out.length = 0;
      expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
      expect(w.out[0]).toBe(FIRST);
    });

    test('the option says what it covers: another machine, a container, a non-default socket or port', async () => {
      const w = withoutMariadb();
      w.prompter = scriptedPrompter(operator(w));
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.REFUSED);
      const said = w.out.join('\n');
      expect(said).toContain('a MariaDB that is reachable elsewhere instead (another machine, a container, a socket file or a port of its own): run init again with --decide host.mariadb=elsewhere');
      expect(said).toContain('systemd knows no unit of a MariaDB or MySQL server (mariadb.service, mysql.service, mysqld.service, or an instance of one)');
    });
  });

  /*
   * OWNER DECISION 2026-11-30 ("Yes, keep them"): a run that did not converge keeps its acting,
   * non-secret answers for the next run (answers_pending.ts). The campaign host: six questions —
   * three decisions (two typed), the confirmation, the database names, v1's access code.
   */
  const PENDING = `${INIT}/test/answers_pending.json`;
  const CAMPAIGN_OPERATOR = (w: World): ScriptedAnswers => ({
    confirm: true,
    choices: { 'account.engine_group': SCRIPTED_ENTER, [vhostId(w)]: 'act', 'home.root': 'act' },
    visible: { [SECRET_PROMPTS.v2.names]: 'museo_web' },
    secrets: { [SECRET_PROMPTS.v1.webUserCode]: WEB_CODE },
  });
  const questionsOf = (prompter: { readonly asked: string[] }) => prompter.asked.filter(line => /^(choose|confirm|visible|secret) /.test(line) && !line.startsWith('confirm The install converged'));
  /** The campaign host after a first run that FAILED half-way: MariaDB refused what init sent it (the API files were not written). */
  async function failedOnce(): Promise<World> {
    const w = campaignHost();
    w.host.adminProvisionRefusal = { code: 1, stdout: '', stderr: 'ERROR 1396 at line 3' };
    const prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
    w.prompter = prompter;
    expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.FAILED);
    expect(questionsOf(prompter)).toHaveLength(CAMPAIGN_QUESTIONS.length);
    w.host.adminProvisionRefusal = null;
    w.out.length = 0;
    w.err.length = 0;
    return w;
  }

  /** The campaign host after a first run that FAILED at its LAST change: the web server died at the vhost's reload (restored, nothing else undone). */
  async function vhostFailedOnce(): Promise<World> {
    const w = campaignHost();
    w.reloadKills = (unit, host) => unit === 'apache2' && (host.body(w.profile.vhost) ?? '').includes(MARKER);
    const prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
    w.prompter = prompter;
    expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.FAILED);
    expect(questionsOf(prompter)).toHaveLength(CAMPAIGN_QUESTIONS.length);
    w.reloadKills = () => false;
    w.out.length = 0;
    w.err.length = 0;
    return w;
  }
  const keptLines = (w: World) => w.out.filter(line => line.startsWith('kept from the run of '));
  const pendingOfHost = (w: World) => JSON.parse(w.host.body(PENDING) ?? 'null') as { identity: string; decisions: { id: string; sha: string }[]; values: { label: string; value: string }[]; confirmed: unknown[] } | null;

  // beta9 review of 8baab869cf #3/#8: every branch of the kept "Apply …?" line, exactly — the
  // question AS IT WAS ASKED (one run, as many left / fewer left, the singular), and confirmations
  // from earlier runs that asked different counts (confirmedAskedCounts: distinct, ascending).
  describe('keptConfirmation: the kept "Apply …?" line, each branch', () => {
    const unchanged = 'and none of them changed since';
    test.each([
      [[3], 3, `Apply these 3 changes? yes — you confirmed each of these changes then, ${unchanged}`],
      [[1], 1, `Apply this 1 change? yes — you confirmed each of these changes then, ${unchanged}`],
      [[20], 3, `Apply these 20 changes? yes — the 3 changes still to do were among them, ${unchanged}`],
      [[20], 1, `Apply these 20 changes? yes — the 1 change still to do was among them, ${unchanged}`],
      [[7, 20], 9, `each of the 9 changes still to do was confirmed when earlier runs asked "Apply these 7 changes?" and "Apply these 20 changes?" (yes), ${unchanged}`],
      [[1, 7, 20], 2, `each of the 2 changes still to do was confirmed when earlier runs asked "Apply this 1 change?" and "Apply these 7 changes?" and "Apply these 20 changes?" (yes), ${unchanged}`],
    ] as const)('asked %p, %p left', (asked, left, line) => {
      expect(keptConfirmation(asked, left)).toBe(line);
    });
  });

  describe('a run that did not converge keeps its acting, non-secret answers for the next run (owner 2026-11-30)', () => {
    test('a failed run: the re-run asks none of the questions already answered, says each answer it took, converges — and forgets them', async () => {
      const w = await vhostFailedOnce();
      expect(pendingOfHost(w)?.decisions.map(row => row.id)).toEqual(['account.engine_group', 'home.root', vhostId(w)]);
      const again = scriptedPrompter({});
      w.prompter = again;
      const code = await init(w, firstRun(w, NO_DATABASES as DraftDeclaration));
      expect(code).toBe(EXIT.OK);
      expect(questionsOf(again)).toEqual([]);
      expect(w.out).toContain('provision init: an earlier run did not finish: the answers you gave it are used again where the question is exactly the same (each is said below). To be asked everything again: run init once with --abort');
      // Nothing is silent: the typed vhost edit and the confirmation, each said with the run that gave it.
      expect(keptLines(w)).toEqual([
        "kept from the run of 2026-10-08T12:00:00.000Z: add the instance's include to /etc/apache2/sites-enabled/example.org.conf: Add the two lines",
        // C11 S4 F3: the question AS IT WAS ASKED (the failed run asked about 20), never rebuilt from today's 3
        'kept from the run of 2026-10-08T12:00:00.000Z: Apply these 20 changes? yes — the 3 changes still to do were among them, and none of them changed since',
      ]);
      expect(w.host.body(w.profile.vhost)).toContain(MARKER);
      // Converged: forgotten. The next run on this host keeps nothing from it.
      expect(w.host.lstat(PENDING)).toBeNull();
    });

    // C10 S3 #5 / S1 F4: one report, each fact once — a decision a kept answer settles is settled
    // BEFORE the report (never "needs your decision" + "you decide" the line before "kept from"),
    // a kept value's question says no "Why this is asked", and answering never reprints the report.
    test('C10 S3 #5: kept answers settle before the ONE report; no "you decide" for them; no why above a kept value', async () => {
      const w = await vhostFailedOnce();
      const keptValues = pendingOfHost(w)?.values.map(row => row.label) ?? [];
      // the failed run's apply never reached MariaDB in the shape of S3 run 4: the values are asked again
      for (const file of [join(w.layout.state.apis.v2.shared, 'v2.env'), ...(w.layout.v1 === null ? [] : [join(w.layout.v1.dirs.shared, 'server_config_api.php')])]) w.host.entries.delete(file);
      w.host.mariadbModel?.accounts.delete('museo_ro');
      w.prompter = scriptedPrompter({ secrets: { [SECRET_PROMPTS.v1.webUserCode]: WEB_CODE } });
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.OK);
      const out = w.out;
      expect(out.filter(line => line.startsWith('1. already right'))).toHaveLength(1);
      const reportAt = out.findIndex(line => line.startsWith('1. already right'));
      const keptVhost = out.findIndex(line => line.startsWith('kept from the run of ') && line.includes("add the instance's include"));
      expect(keptVhost).toBeGreaterThan(-1);
      expect(keptVhost).toBeLessThan(reportAt); // settled before the report
      // the report shows the kept answer AS the answer, never as a choice still to make (C11 S3#4:
      // it was listed under "needs your decision (1)", marked "your answer", though not asked)
      expect(out).toContain('3. needs your decision (0)');
      const answeredAt = out.indexOf('   answered already (1) — not asked:');
      expect(answeredAt).toBeGreaterThan(reportAt);
      expect(out[answeredAt + 1]).toStartWith("  add the instance's include to ");
      expect(out.slice(answeredAt).some(line => line.startsWith('      your answer: Add the two lines — '))).toBe(true);
      expect(out.some(line => line.startsWith('      1) Add the two lines'))).toBe(false);
      expect(out.filter(line => line.startsWith('provision init: init will do') && line.includes('you decide'))).toEqual([]);
      expect(out.join('\n')).not.toContain('the report with your answers');
      // a kept value: said, and no "Why this is asked" for it
      expect(keptValues.length).toBeGreaterThan(0);
      for (const label of keptValues) {
        const at = out.findIndex(line => line.startsWith('kept from the run of ') && line.includes(`${label}: `));
        expect(at).toBeGreaterThan(-1);
        expect(out[at - 1] ?? '').not.toStartWith('Why this is asked');
      }
    });

    test('C10 S3 #5: decisions answered live — the report is printed ONCE; the answers are summed up in one line', async () => {
      const w = campaignHost();
      const prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
      w.prompter = prompter;
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.OK);
      expect(questionsOf(prompter).filter(line => line.startsWith('choose')).length).toBeGreaterThan(0); // answered live
      expect(w.out.filter(line => line.startsWith('1. already right'))).toHaveLength(1);
      const summary = w.out.filter(line => line.startsWith('provision init: with your answers: '));
      expect(summary).toHaveLength(1);
      expect(summary[0]).not.toContain('you decide');
    });

    // C10 S1 F2: MariaDB stopped before the re-run — the exit-3 stop said the next run "asks about"
    // the vhost (kept: never asked) and how v1 reaches MariaDB (a socket found answers it).
    test('C10 S1 F2: a stop for MariaDB forecasts only what the next run really asks — no kept answer, no socket-only question', async () => {
      const w = await vhostFailedOnce();
      // As S1's run A: the API configuration not written yet (its run failed before), so the next
      // run needs MariaDB — and MariaDB is stopped now.
      for (const file of [join(w.layout.state.apis.v2.shared, 'v2.env'), ...(w.layout.v1 === null ? [] : [join(w.layout.v1.dirs.shared, 'server_config_api.php')])]) w.host.entries.delete(file);
      w.host.entries.delete('/run/mysqld/mysqld.sock');
      w.host.mariadbModel = null;
      w.host.unitProps.set('mariadb', { LoadState: 'loaded', ActiveState: 'inactive' });
      w.prompter = scriptedPrompter({});
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.REFUSED);
      const all = [...w.out, ...w.err].join('\n');
      expect(all).toContain('MariaDB is not running on this server');
      const next = w.err.find(line => line.startsWith('provision init: once these are done, init asks about: ')) ?? '';
      expect(next).not.toContain("add the instance's include");
      expect(next).not.toContain('how v1 reaches MariaDB');
      // …and that is the truth: MariaDB started, the next run asks neither.
      w.host.seedDir('/run/mysqld');
      w.host.entries.set('/run/mysqld/mysqld.sock', { type: 'other' as never, uid: 0, gid: 0, mode: 0o777, body: '' });
      w.host.unitProps.set('mariadb', { LoadState: 'loaded', ActiveState: 'active' });
      w.host.mariadbModel = { databases: new Set(), accounts: new Map() };
      const after = scriptedPrompter({ secrets: { [SECRET_PROMPTS.v1.webUserCode]: WEB_CODE } });
      w.prompter = after;
      w.out.length = 0;
      w.err.length = 0;
      // Review C10-2 #6: the run REACHED its decisions — past them it converged and asked the one
      // question after the decision point (v1's access code) — so "no choose" is not an early stop.
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.OK);
      expect(w.out).toContain("provision init: instance 'test' converged");
      expect(questionsOf(after)).toContain(`secret ${SECRET_PROMPTS.v1.webUserCode}`);
      expect(questionsOf(after).filter(line => line.startsWith('choose'))).toEqual([]);
    });

    test('MUTATION: a plan item that changed since is asked again (and the confirmation with it); the stale answer is dropped', async () => {
      const w = await vhostFailedOnce();
      const stale = pendingOfHost(w)?.decisions.find(row => row.id === vhostId(w))?.sha;
      // The operator edited the vhost between the runs: the edit init would make is another one.
      w.host.seedFile(w.profile.vhost, `${w.host.body(w.profile.vhost)}# edited between the runs\n`);
      const again = scriptedPrompter({ confirm: true, choices: { [vhostId(w)]: 'act' } });
      w.prompter = again;
      const declined = scriptedPrompter({ confirm: false, choices: { [vhostId(w)]: 'act' } });
      w.prompter = declined;
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.REFUSED);
      expect(questionsOf(declined)).toEqual([`choose ${vhostId(w)}`, 'confirm Apply these 3 changes?']);
      // Declined: nothing new kept, the stale answer still not used by the next run.
      expect(pendingOfHost(w)?.decisions.find(row => row.id === vhostId(w))?.sha).toBe(stale as string);
      w.prompter = again;
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.OK);
      expect(questionsOf(again)).toEqual([`choose ${vhostId(w)}`, 'confirm Apply these 3 changes?']);
      expect(w.host.body(w.profile.vhost)).toContain('# edited between the runs');
    });

    test('a secret is never kept: asked again; the database names typed once are not — and the file never holds a secret', async () => {
      const w = await failedOnce();
      const generated = w.host.adminProvisionCalls[0]?.password as string;
      expect(generated.length).toBeGreaterThan(0);
      const kept = w.host.body(PENDING) as string;
      for (const secret of [WEB_CODE, generated]) expect(kept).not.toContain(secret);
      expect(pendingOfHost(w)?.values).toEqual([{ label: SECRET_PROMPTS.v2.names, enter: 'web_museo', value: 'museo_web', at: '2026-10-08T12:00:00.000Z' } as never]);
      // Root's alone, as the journal.
      expect(w.host.entries.get(PENDING)).toMatchObject({ uid: 0, gid: 0, mode: 0o600 });
      // The re-run: MariaDB's refusal brings a NEW decision (asked), the plan of the account changed (the confirmation is asked), the secret is asked again.
      const again = scriptedPrompter({ confirm: true, choices: { 'api_config.database_account': 'retry' }, secrets: { [SECRET_PROMPTS.v1.webUserCode]: WEB_CODE } });
      w.prompter = again;
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.OK);
      expect(questionsOf(again).map(line => line.replace(/\d+ changes/, '<n> changes'))).toEqual(['choose api_config.database_account', 'confirm Apply these <n> changes?', `secret ${SECRET_PROMPTS.v1.webUserCode}`]);
      expect(keptLines(w)).toContain(`kept from the run of 2026-10-08T12:00:00.000Z: ${SECRET_PROMPTS.v2.names}: museo_web`);
      expect([...(w.host.mariadbModel?.databases ?? [])]).toEqual(['museo_web']);
      expect(w.host.lstat(PENDING)).toBeNull();
    });

    test('THE CENSUS IS THE RUN after a failed run: --questions reads the kept answers the same way, says them, and lists exactly what the re-run asks', async () => {
      const w = await failedOnce();
      expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
      const listed = listedOf(w);
      expect(listed.slice(0, 2)).toEqual(['choice: the MariaDB account museo_ro: MariaDB refused it in an earlier run', 'confirm: Apply these <n> changes?']);
      expect(listed).not.toContain(`value: ${SECRET_PROMPTS.v2.names}`);
      expect(keptLines(w)).toEqual(expect.arrayContaining([`kept from the run of 2026-10-08T12:00:00.000Z: ${SECRET_PROMPTS.v2.names}: museo_web`]));
      // The census writes nothing: the kept answers are the failed run's still.
      expect(pendingOfHost(w)?.values.map(row => row.value)).toEqual(['museo_web']);
      // …and the real re-run (Enter where Enter answers, as the census answers) asks exactly those, in order.
      const real = scriptedPrompter({ confirm: true, choices: { 'api_config.database_account': SCRIPTED_ENTER }, visible: {}, secrets: { [SECRET_PROMPTS.v2.password]: PASSWORD, [SECRET_PROMPTS.v1.webUserCode]: WEB_CODE } });
      w.prompter = real;
      await init(w, firstRun(w, NO_DATABASES as DraftDeclaration));
      const asked = questionsOf(real).map(line => line.replace(/^choose .*/, 'choose').replace(/\d+ changes/, '<n> changes'));
      const census = listed.map(row => row.replace(/^choice: .*/, 'choose').replace(/^confirm: /, 'confirm ').replace(/^value: /, 'visible ').replace(/^secret: /, 'secret '));
      expect(asked).toEqual(census);
    });

    /*
     * C9 campaign 2026-11-30, S2 F2 on every VM: MariaDB STOPPED at the Apply prompt (ERROR 2002).
     * It was reported as "MariaDB refused it", and the next run asked "MariaDB refused it in an
     * earlier run" with "by hand" recommended (typed SQL and a password). Not reached is not refused.
     */
    test('C9 S4 F7: ONE change is asked as "Apply this 1 change?", never "Apply these 1 changes?"', async () => {
      const w = campaignHost();
      const stock = w.host.body(w.profile.vhost) as string;
      w.prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.OK);
      // The operator's own edit took init's lines out again: the one change is putting them back.
      w.host.seedFile(w.profile.vhost, stock);
      seedSource(w.host);
      const again = scriptedPrompter({ confirm: true, choices: { [vhostId(w)]: 'act' } });
      w.prompter = again;
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.OK);
      expect(questionsOf(again)).toEqual([`choose ${vhostId(w)}`, 'confirm Apply this 1 change?']);
    });

    test("C9 S4 F6: a vhost edit the configtest refuses is rolled back, and the screen shows what the web server's configtest said", async () => {
      const w = campaignHost();
      w.host.configtestBreakers.push(MARKER);
      w.prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.FAILED);
      const at = w.err.findIndex(line => line.startsWith(`[rolled_back] ${vhostId(w)}: the configtest failed with the new file`));
      expect(at).toBeGreaterThan(-1);
      expect(w.err.slice(at + 1, at + 3)).toEqual(["    the web server's configuration test said:", '      configtest apache: syntax error (a breaker is in the tree)']);
      // Never journaled: the web server's words may quote a configuration line.
      expect(w.host.body(JOURNAL)).not.toContain('a breaker is in the tree');
      // C10 S4 F5b: this stop too ends with the command that runs init again.
      expect(w.out.filter(line => line.startsWith('then re-run: '))).toHaveLength(1);
      expect(w.out.at(-1)).toStartWith('then re-run: ');
    });

    // C11 S1#1 (Ubuntu 24.04): a conf-enabled file broken AFTER the report (planted before Apply).
    // The run created the database, the account and the API configuration, then web.modules was
    // rolled back ("configtest failed (exit 1); restored, configtest again exit 1": no cause), and
    // the screen ended "FAILED: init observe: apache2ctl -S exited 1" — no undo list, no
    // needs-your-action: re-reading the host threw over the stop screen.
    test('C11 S1#1: a configuration broken mid-run — the cause on the rollback line, the undo of what was created, no FAILED blaming the reading', async () => {
      const w = campaignHost();
      // Run A: MariaDB down at the account: everything before it done, the API configuration not.
      w.host.adminProvisionRefusal = { code: 1, stdout: '', stderr: 'ERROR 2002' };
      w.prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.FAILED);
      w.host.adminProvisionRefusal = null;
      seedSource(w.host);
      w.out.length = 0;
      w.err.length = 0;
      // Run C.
      const BROKEN = '/etc/apache2/conf-enabled/zz_c11_bad.conf';
      const prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
      const secret = prompter.secret.bind(prompter);
      let planted = false;
      // After Apply (the API values are asked after it), before anything is done.
      prompter.secret = async (...args: Parameters<typeof secret>) => {
        if (!planted) {
          w.host.seedFile(BROKEN, 'C11BogusDirective on\n');
          w.host.configtestBreakers.push('C11BogusDirective');
          planted = true;
        }
        return secret(...args);
      };
      w.prompter = prompter;
      const exec = w.world.exec;
      (w.world as { -readonly [K in keyof InitWorld]: InitWorld[K] }).exec = new Proxy(exec, {
        get(target, name: string) {
          if (name === 'apacheVhosts' && planted) return () => ({ code: 1, stdout: '', stderr: `AH00526: Syntax error on line 1 of ${BROKEN}:\nInvalid command 'C11BogusDirective'\n` });
          const value = Reflect.get(target, name);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.FAILED);
      expect(planted).toBe(true);
      // The rollback line names the cause, the configtest's own words under it.
      const at = w.err.findIndex(line => line.startsWith('[rolled_back] web.modules: '));
      expect(w.err[at]).toContain('the configuration was already broken before this change: it fails without it too, so the error below is not in what init changed — fix it, then run init again');
      expect(w.err.slice(at + 1, at + 3)).toEqual(["    the web server's configuration test said:", '      configtest apache: syntax error (a breaker is in the tree)']);
      // The undo of what THIS run created, newest first: the two files, then the account, then the database.
      const undoAt = w.out.indexOf('to undo what this run changed — ONLY if you abandon the install (a re-run keeps these changes and goes on; do not run them to finish):');
      expect(undoAt).toBeGreaterThan(-1);
      expect(w.out.slice(undoAt + 1, undoAt + 7)).toEqual([
        // The declaration is on the host: the verb that takes the provisioned files and services away comes first.
        '  $ sh /home/example.org/host_agent/deploy/install.sh test --keep',
        '  $ sh /var/lib/dedalo_publication_host_init/test/kept/install.sh test uninstall',
        `  $ rm -f -- ${w.layout.v1?.dirs.shared}/server_config_api.php`,
        `  $ rm -f -- ${w.layout.state.apis.v2.shared}/v2.env`,
        `  $ mariadb --socket=/run/mysqld/mysqld.sock -e "DROP USER 'museo_ro'@'localhost'"`,
        "  $ mariadb --socket=/run/mysqld/mysqld.sock -e 'DROP DATABASE `museo_web`'",
      ]);
      // Never a FAILED blaming the reading of the host.
      expect([...w.out, ...w.err].join('\n')).not.toMatch(/FAILED: init observe/);
      expect(w.out.at(-1)).toStartWith('then re-run: ');
    });

    // C10 S4 F5a (RHEL 10): a web server configuration broken BEFORE init (a conf.d file) — its own
    // `-S` refused while init read the host. The screen cut the cause at "…zz-c10-break.conf:" and
    // gave no re-run command. The cause whole, then the command.
    test('C10 S4 F5a: a reading command that fails — its own words whole, then the exact re-run command', async () => {
      const w = campaignHost();
      const exec = w.world.exec;
      (w.world as { -readonly [K in keyof InitWorld]: InitWorld[K] }).exec = new Proxy(exec, {
        get(target, name: string) {
          if (name === 'apacheVhosts') return () => ({ code: 1, stdout: '', stderr: 'AH00526: Syntax error on line 1 of /etc/apache2/conf-enabled/zz-break.conf:\nInvalid command \'InvalidDirective\', perhaps misspelled or defined by a module not included in the server configuration\n' });
          const value = Reflect.get(target, name);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      w.prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.FAILED);
      const said = w.err.join('\n');
      expect(said).toContain('AH00526: Syntax error on line 1 of /etc/apache2/conf-enabled/zz-break.conf:');
      expect(said).toContain("Invalid command 'InvalidDirective', perhaps misspelled");
      expect(w.err.at(-1)).toStartWith('then re-run: ');
      expect(w.err.at(-1)).toContain('install.sh test');
    });

    describe('C9 S2 F2: MariaDB not running when the account is created (ERROR 2002) is not a refusal', () => {
      const NOT_REACHED = { code: 1, stdout: '', stderr: 'ERROR 2002' };
      async function stoppedOnce(): Promise<World> {
        const w = campaignHost();
        w.host.adminProvisionRefusal = NOT_REACHED;
        const prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
        w.prompter = prompter;
        expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.FAILED);
        w.host.adminProvisionRefusal = null;
        return w;
      }

      // C11 S1#5: "start MariaDB" was only in the [failed] line; the closing list named setfacl alone.
      test('C11 S1#5: MariaDB not running — its start command is under "needs your action", with the re-run once', async () => {
        const w = await stoppedOnce();
        const at = w.out.findIndex(line => line.startsWith('needs your action ('));
        expect(at).toBeGreaterThan(-1);
        const block = w.out.slice(at);
        expect(block).toContain('  start MariaDB: it is installed and not running');
        expect(block).toContain('      $ systemctl start mariadb');
        expect(w.out.filter(line => line.startsWith('then re-run: '))).toHaveLength(1);
        expect(w.out.at(-1)).toStartWith('then re-run: ');
      });

      // C11 S1#3/S2#2 (C10 F4 path 779f138ce2 missed): MariaDB stopped AT the Apply confirmation —
      // the API conversation after it said the socket was "found on this server" over an empty
      // /run/mysqld. The socket is looked at again when it is said.
      test('C11 S2#2: MariaDB stopped at Apply — the socket is said as not there now, never "found on this server"', async () => {
        const w = campaignHost();
        w.host.adminProvisionRefusal = NOT_REACHED;
        const prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
        const confirm = prompter.confirm.bind(prompter);
        let stopped = false;
        prompter.confirm = async (question: string) => {
          if (/^Apply these \d+ changes\?/.test(question)) {
            w.host.entries.delete('/run/mysqld/mysqld.sock'); // systemctl stop mariadb
            stopped = true;
          }
          return confirm(question);
        };
        w.prompter = prompter;
        expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.FAILED);
        expect(stopped).toBe(true);
        const all = [...w.out, ...w.err].join('\n');
        expect(all).toContain(foundSocketFact('v2', '/run/mysqld/mysqld.sock', 'gone'));
        expect(all).toContain('which this run found when it started and which is not there now: MariaDB is not running');
        const afterApply = w.out.slice(w.out.findIndex(line => /API v2 reaches MariaDB/.test(line))).join('\n');
        expect(afterApply).not.toMatch(/socket file[^\n]*found on this server/);
      });

      test('the failed run says MariaDB is not running, names the unit to start, and that the next run tries again by itself — never "by hand"', async () => {
        const w = await stoppedOnce();
        const said = w.err.join('\n');
        expect(said).toContain(`[failed] api_config.database_account: MariaDB is not running: it did not answer through its socket file ${w.host.adminProvisionCalls[0]?.socket} (ERROR 2002), so nothing was sent to it and the API configuration was not written. Start it — systemctl start mariadb — then run init again: it tries again by itself, asking nothing`);
        expect(said).not.toMatch(/by hand|refused/);
        // Journaled whole (the sentence is what the next run reads): never "not journalable".
        expect(w.host.body(JOURNAL)).toContain('MariaDB is not running: it did not answer through its socket file');
      });

      // C10 S3 F3: MariaDB stopped AGAIN on the next run — a failed stop with nothing by hand to do
      // and nothing changed printed no re-run command at all. Every stop gives it, once.
      test('C10 S3 F3: a failed stop with no needs-action still ends with the exact re-run command, once', async () => {
        const w = await stoppedOnce();
        w.out.length = 0;
        w.err.length = 0;
        w.host.adminProvisionRefusal = NOT_REACHED;
        w.prompter = scriptedPrompter({ confirm: true, choices: {}, secrets: { [SECRET_PROMPTS.v1.webUserCode]: WEB_CODE } });
        expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.FAILED);
        expect(w.err.join('\n')).toContain('[failed] api_config.database_account: MariaDB is not running');
        // C11 S1#5: the remedy is the operator's: listed under "needs your action" (once), never only in the [failed] line.
        expect(w.out.filter(line => line.startsWith('needs your action ('))).toEqual(['needs your action (1) — init cannot do these; do them, then run init again:']);
        const rerunLines = [...w.out, ...w.err].filter(line => line.startsWith('then re-run: '));
        expect(rerunLines).toEqual([expect.stringMatching(/^then re-run: .*install\.sh test\b/)]);
        expect(w.out.at(-1)).toBe(rerunLines[0]);
      });

      test('the next run (MariaDB back) asks NO MariaDB question, creates the account and converges; the census lists the same', async () => {
        const w = await stoppedOnce();
        w.out.length = 0;
        w.err.length = 0;
        expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
        const listed = listedOf(w);
        expect(listed.filter(row => row.includes('MariaDB'))).toEqual([]);
        const again = scriptedPrompter({ confirm: true, choices: {}, secrets: { [SECRET_PROMPTS.v1.webUserCode]: WEB_CODE } });
        w.prompter = again;
        w.out.length = 0;
        expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.OK);
        const asked = questionsOf(again);
        expect(asked.filter(line => line.startsWith('choose'))).toEqual([]);
        expect(w.out.join('\n')).not.toContain('MariaDB refused it');
        expect(w.host.mariadbModel?.accounts.has('museo_ro')).toBe(true);
        expect(w.host.lstat(PENDING)).toBeNull();
      });

      test('MUTATION GUARD: a REAL refusal (ERROR 1396) before a not-reached run still offers the by-hand way — not reached hides no refusal', async () => {
        const w = campaignHost();
        w.host.adminProvisionRefusal = { code: 1, stdout: '', stderr: 'ERROR 1396 at line 3' };
        w.prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
        expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.FAILED);
        w.host.adminProvisionRefusal = NOT_REACHED;
        w.prompter = scriptedPrompter({ ...CAMPAIGN_OPERATOR(w), choices: { ...CAMPAIGN_OPERATOR(w).choices, 'api_config.database_account': 'retry' } });
        expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.FAILED);
        w.host.adminProvisionRefusal = null;
        w.out.length = 0;
        w.prompter = scriptedPrompter({ interactive: false });
        await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--dry-run']);
        // Still the refusal's decision (answered 'retry' by the second run): the not-reached run did not erase it.
        expect(w.out.join('\n')).toContain('the MariaDB account museo_ro: MariaDB refused it in an earlier run');
      });
    });

    test('--abort forgets them, changes nothing else, and the next run asks everything again; it takes none of the acting flags', async () => {
      const w = await vhostFailedOnce();
      const others = () => hostMutations(w).filter(call => !call.includes('answers_pending') && !call.includes('/locks/') && !call.includes('.lock'));
      const before = others().length;
      w.prompter = scriptedPrompter({ interactive: false });
      // Under the instance lock, terminal or not: a run that holds it is left alone (its answers are not taken from under it).
      const holder = acquireInstanceLockSync('test', 'ex', { base: w.world.initBase, io: w.world.lock, verb: 'init', uid: w.world.root.uid, gid: w.world.root.gid });
      try {
        expect(await init(w, ['test', '--abort'])).toBe(EXIT.REFUSED);
      } finally {
        holder.release();
      }
      expect(w.host.lstat(PENDING)).not.toBeNull();
      expect(await init(w, ['test', '--abort'])).toBe(EXIT.OK);
      // review3 #6: it says exactly what it did — which run's answers, which file — and nothing more.
      expect(w.out).toContain(`provision init: --abort forgot the answers kept from the run of 2026-10-08T12:00:00.000Z (removed ${PENDING}): the next run asks every question again. --abort removed nothing else`);
      expect(w.out.join('\n')).not.toContain('Nothing on this server was changed');
      expect(w.host.lstat(PENDING)).toBeNull();
      expect(others()).toHaveLength(before);
      expect(await init(w, ['test', '--abort'])).toBe(EXIT.OK);
      expect(w.out.at(-1)).toBe('provision init: --abort: no answers were kept from an earlier run — nothing to forget, nothing removed');
      const again = scriptedPrompter(CAMPAIGN_OPERATOR(w));
      w.prompter = again;
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.OK);
      expect(questionsOf(again)).toEqual([`choose ${vhostId(w)}`, 'confirm Apply these 3 changes?']);
      expect(await init(w, ['test', '--abort', '--yes'])).toBe(EXIT.USAGE);
    });

    // C10 S1 F3 / S3 #5: each kept answer carried the moment it was ANSWERED, so one failed run read
    // as five ("the runs of 08:21:08, 08:21:15, …"). One run is one instant: every row, every line.
    test('C10 S1 F3: one failed run keeps its answers under ONE instant — --abort and the kept lines name one run', async () => {
      const w = campaignHost();
      let tick = Date.parse('2026-10-08T12:00:00.000Z');
      (w.world as { -readonly [K in keyof InitWorld]: InitWorld[K] }).now = () => {
        tick += 7000;
        return new Date(tick);
      };
      w.reloadKills = (unit, host) => unit === 'apache2' && (host.body(w.profile.vhost) ?? '').includes(MARKER);
      w.prompter = scriptedPrompter(CAMPAIGN_OPERATOR(w));
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.FAILED);
      w.reloadKills = () => false;
      const held = pendingOfHost(w) as unknown as { decisions: { at: string }[]; values: { at: string }[]; confirmed: { at: string }[] };
      const stamps = new Set([...held.decisions, ...held.values, ...held.confirmed].map(row => row.at));
      expect(held.decisions.length).toBeGreaterThan(1); // several answers (not vacuous)
      expect(stamps.size).toBe(1);
      w.out.length = 0;
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, ['test', '--abort'])).toBe(EXIT.OK);
      expect(w.out.at(-1)).toStartWith(`provision init: --abort forgot the answers kept from the run of ${[...stamps][0]} (removed `);
    });

    test('review3 #6: --abort for an instance init never ran here creates nothing (no directory, no lock file); a journal init cannot read does not stop it', async () => {
      const w = campaignHost();
      const before = hostMutations(w).length;
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, ['tset', '--abort'])).toBe(EXIT.OK);
      expect(w.out.at(-1)).toBe('provision init: --abort: no answers were kept from an earlier run — nothing to forget, nothing removed');
      expect(w.host.lstat(`${INIT}/tset`)).toBeNull();
      expect([...w.host.lockIo.files.keys()].filter(path => path.startsWith(`${INIT}/tset`))).toEqual([]);
      expect(hostMutations(w)).toHaveLength(before);
      const failed = await vhostFailedOnce();
      failed.host.seedFile(`${INIT}/test/journal.jsonl`, 'not a journal\n', 0o600);
      failed.prompter = scriptedPrompter({ interactive: false });
      expect(failed.host.lstat(PENDING)).not.toBeNull(); // review4 #6: there WAS a file to forget
      expect(await init(failed, ['test', '--abort'])).toBe(EXIT.OK);
      expect(failed.out.at(-1)).toBe(`provision init: --abort forgot the answers kept from the run of 2026-10-08T12:00:00.000Z (removed ${PENDING}): the next run asks every question again. --abort removed nothing else`);
      expect(failed.host.lstat(PENDING)).toBeNull();
    });

    // Review4 #6/#8 + review7 #4/#5: what --abort says it forgot is what the file held, in the ONE
    // wording install.sh's forget_kept_answers is held to as well (support/kept_answers_words.ts):
    // each state's line EQUALS abortForgotLine / abortNothingLine for init — no literal of its own.
    test('review4 #6: --abort says, in the shared words, none / an empty file / one run / several runs (each once, oldest first) / a file it could not read — and removes each', async () => {
      const said = async (body: ((identity: string) => string) | null): Promise<{ line: string | undefined; text: string | null }> => {
        const w = await vhostFailedOnce();
        const identity = (pendingOfHost(w) as { identity: string }).identity;
        const text = body === null ? null : body(identity);
        if (text === null) w.host.entries.delete(PENDING);
        else w.host.seedFile(PENDING, text, 0o600);
        w.prompter = scriptedPrompter({ interactive: false });
        expect(await init(w, ['test', '--abort'])).toBe(EXIT.OK);
        expect(w.host.lstat(PENDING)).toBeNull();
        return { line: w.out.at(-1), text };
      };
      const T1 = '2026-10-07T09:00:00.000Z';
      const T2 = '2026-10-08T12:00:00.000Z';
      const row = (id: string, at: string) => ({ id, sha: 'b'.repeat(64), at, asked: 2 });
      const file = (identity: string, ...ats: string[]) => JSON.stringify({ v: 1, identity, decisions: [], values: [], confirmed: ats.map((at, n) => row(`a.b${n}`, at)) });
      const none = await said(null);
      expect(none.line).toBe(abortNothingLine(INIT_SPEAKER));
      const states: Array<[string, (identity: string) => string, readonly string[] | null]> = [
        ['empty', identity => file(identity), []],
        ['one run', identity => file(identity, T1, T1), [T1]],
        ['plural', identity => file(identity, T2, T1, T2), [T1, T2]],
        ['unreadable', () => 'not as init writes it\n', null],
      ];
      for (const [name, body, times] of states) {
        const { line, text } = await said(body);
        expect(pendingRunTimes(text as string)).toEqual(times);
        expect({ name, line }).toEqual({ name, line: abortForgotLine(INIT_SPEAKER, pendingRunTimes(text as string), PENDING) });
      }
    });

    test('answers kept for another site are not used, and that is said', async () => {
      const w = await vhostFailedOnce();
      const kept = pendingOfHost(w) as NonNullable<ReturnType<typeof pendingOfHost>>;
      w.host.seedFile(PENDING, JSON.stringify({ ...kept, identity: pendingIdentity('test', 'another.example') }), 0o600);
      const again = scriptedPrompter(CAMPAIGN_OPERATOR(w));
      w.prompter = again;
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.OK);
      expect(w.out).toContain('provision init: the answers an earlier run kept were given for another site (another instance or domain): they are not used, every question is asked');
      expect(questionsOf(again)).toEqual([`choose ${vhostId(w)}`, 'confirm Apply these 3 changes?']);
      expect(keptLines(w)).toEqual([]);
    });

    test('MUTATION: a value its grammar refused is not kept (the next run would refuse it again): asked again', async () => {
      const w = campaignHost();
      const first = scriptedPrompter({ ...CAMPAIGN_OPERATOR(w), visible: { [SECRET_PROMPTS.v2.names]: 'museo web!' } });
      w.prompter = first;
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).not.toBe(EXIT.OK);
      expect(w.err.join('\n')).toContain('the typed value was refused');
      expect(w.host.body(PENDING) ?? '').not.toContain('museo web!');
      expect(pendingOfHost(w)?.values).toEqual([]);
      const again = scriptedPrompter({ ...CAMPAIGN_OPERATOR(w), choices: {} });
      w.prompter = again;
      expect(await init(w, firstRun(w, NO_DATABASES as DraftDeclaration))).toBe(EXIT.OK);
      expect(questionsOf(again)).toContain(`visible ${SECRET_PROMPTS.v2.names}`);
    });

    test('--yes without a terminal never takes a kept answer: the vhost edit stays a decision', async () => {
      const w = await vhostFailedOnce();
      w.prompter = scriptedPrompter({ interactive: false });
      expect(await init(w, ['test', ...firstRun(w, NO_DATABASES as DraftDeclaration).slice(1), '--yes'])).toBe(EXIT.REFUSED);
      expect(w.host.body(w.profile.vhost)).not.toContain(MARKER);
      expect(keptLines(w)).toEqual([]);
      expect(pendingOfHost(w)?.decisions.map(row => row.id)).toEqual(['account.engine_group', 'home.root', vhostId(w)]);
    });
  });

  test('MUTATION: an option the item does not offer is a usage error; a host whose systemd runs a MariaDB on a socket file init does not look at is asked, never stopped', async () => {
    const w = withoutMariadb();
    expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--decide', 'host.mariadb=act', '--questions'])).toBe(EXIT.USAGE);
    expect(w.err.join('\n')).toContain('--decide host.mariadb=act: the options are manual, elsewhere');
    const running = withoutMariadb();
    running.host.unitProps.set('mariadb', { LoadState: 'loaded', ActiveState: 'active' });
    expect(await init(running, [...firstRun(running, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
    expect(running.out).not.toContain(FIRST);
    expect(listedOf(running)).toContain(`value: ${SECRET_PROMPTS.v2.socket}`);
  });
});

describe('C6: the shared media root under a home the agent cannot enter (0750) — init says so, with the exact lines', () => {
  const MEDIA = '/home/ded_museo/dedalo/media';
  function mediaHost(): World {
    const w = makeWorld({ declaration: expectedDeclaration(PROFILES.debian, { media: { mode: 'shared', root: MEDIA } }) });
    for (const [path, mode] of [['/home/ded_museo', 0o750], ['/home/ded_museo/dedalo', 0o755], [MEDIA, 0o755]] as const) {
      w.host.seedDir(path);
      Object.assign(w.host.entries.get(path) as object, { uid: 1500, gid: 1500, mode });
    }
    return w;
  }
  const mediaDraft = { ...DRAFT, media: { mode: 'shared', root: MEDIA } } as DraftDeclaration;
  /** The account the fake Apache runs as (its `-S` output). */
  const WEB_ACCOUNT = 'www-data';

  // C11 S1#1: the host could not be read again after a failed run (the web server's own `-S`
  // refusing a configuration broken outside init): the needs-your-action list was lost under a
  // "FAILED: init observe" line. It is kept, as judged before the run, and the reading said once.
  test('C11 S1#1: a failed run whose host cannot be read again still lists what needs your action', async () => {
    const w = mediaHost();
    w.prompter = scriptedPrompter(operator(w));
    w.configtestFails = host => host.apacheMods.has('rewrite');
    const exec = w.world.exec;
    (w.world as { -readonly [K in keyof InitWorld]: InitWorld[K] }).exec = new Proxy(exec, {
      get(target, name: string) {
        if (name === 'apacheVhosts' && w.host.calls.some(call => call.startsWith('a2dismod'))) return () => ({ code: 1, stdout: '', stderr: 'AH00526: Syntax error on line 1 of /etc/apache2/conf-enabled/zz.conf:\n' });
        const value = Reflect.get(target, name);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    expect(await init(w, firstRun(w, mediaDraft))).toBe(EXIT.FAILED);
    const all = [...w.out, ...w.err].join('\n');
    expect(all).not.toMatch(/FAILED: init observe/);
    expect(w.out.some(line => line.startsWith('provision init: this server could not be read again after the changes (init observe: '))).toBe(true);
    const at = w.out.findIndex(line => line.startsWith('needs your action ('));
    expect(at).toBeGreaterThan(-1);
    expect(w.out.slice(at)).toContain('      $ setfacl -m u:www-data:x /home/ded_museo');
    expect(w.out.at(-1)).toStartWith('then re-run: ');
  });

  // C11 S1#5: `--questions` named none of what the run then lists as yours. One source: the census
  // lists exactly the run's needs-your-action titles.
  test('C11 S1#5: `--questions` lists the same needs-your-action items the run lists at its end', async () => {
    const titlesAfter = (lines: readonly string[], head: (line: string) => boolean, item: RegExp) => {
      const at = lines.findIndex(head);
      expect(at).toBeGreaterThan(-1);
      const rest = lines.slice(at + 1);
      const end = rest.findIndex(line => !/^ {2}/.test(line));
      return (end < 0 ? rest : rest.slice(0, end)).flatMap(line => item.exec(line)?.[1] ?? []);
    };
    const census = mediaHost();
    expect(await init(census, [...firstRun(census, mediaDraft), '--questions'])).toBe(EXIT.OK);
    const listed = titlesAfter(census.out, line => line.startsWith('provision init: and what init cannot do, which is not asked'), /^ {2}- (.*)$/);
    const run = mediaHost();
    run.prompter = scriptedPrompter(operator(run));
    expect(await init(run, firstRun(run, mediaDraft))).toBe(EXIT.OK);
    const closing = titlesAfter(run.out, line => line.startsWith('needs your action ('), /^ {2}(\S.*)$/);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed).toEqual(closing);
    expect(census.out.join('\n')).toContain('      $ setfacl -m u:www-data:x /home/ded_museo');
    expect(census.out.at(-1)).toMatch(/^provision init: \d+ in all: /);
  });

  test('named under "needs your action" with the setfacl line; nothing is asked for it; the install still converges', async () => {
    const w = mediaHost();
    const prompter = scriptedPrompter(operator(w));
    w.prompter = prompter;
    expect(await init(w, firstRun(w, mediaDraft))).toBe(EXIT.OK);
    expect(prompter.asked).not.toContain('choose account.media_access');
    const at = w.out.findIndex(line => line.startsWith('needs your action ('));
    const block = w.out.slice(at);
    expect(block).toContain(`  let the agent read the media directory ${MEDIA}`);
    expect(block).toContain('      $ setfacl -m u:test_agent:x /home/ded_museo');
    expect(block.join('\n')).toContain('the agent cannot check that directory for the work system');
    expect(block).toContain('      what this means and how to fix it: https://dedalo.dev/docs/v7/install/publication_host_troubleshooting/#init-account-media-access');
    // C8 S2 F1: the account did not exist when the host was read — the report before Apply prints NO
    // setfacl line naming it (setfacl answered "Invalid argument"), and says when the lines come.
    // The end of the run is judged on the host this run left: the account exists, the kernel is
    // asked as it (here it still says no), and the lines are printed.
    const before = w.out.slice(0, at).join('\n');
    expect(before).not.toContain('setfacl -m u:test_agent');
    expect(before).toContain('the account test_agent does not exist yet: this install creates it');
    expect(w.host.accessCalls.filter(call => call.user === 'test_agent').length).toBeGreaterThan(0);
    // C7 S1 F4: the WEB SERVER's account is judged too — it serves the media files and stats the markers.
    expect(block).toContain(`  let the web server reach the media directory ${MEDIA}`);
    expect(block).toContain(`      $ setfacl -m u:${WEB_ACCOUNT}:x /home/ded_museo`);
    expect(block.join('\n')).toContain('every media file answers 404, published or not');
    expect(block).toContain('      what this means and how to fix it: https://dedalo.dev/docs/v7/install/publication_host_troubleshooting/#init-account-media-web-access');
    expect(prompter.asked).not.toContain('choose account.media_web_access');
    // setfacl is installed on this host: no line installs it, nothing is said about the package.
    expect(block.join('\n')).not.toMatch(/install acl|package acl/);
    // Nothing of the operator's was changed.
    expect(w.host.lstat('/home/ded_museo')).toMatchObject({ uid: 1500, gid: 1500, mode: 0o750 });
    expect(w.out.join('\n')).toContain("instance 'test' converged");
  });

  // C9 S3 F5 / S1 F5 / S4 F5: a run that CREATED the agent's account, then failed at a later change,
  // still said "the account … does not exist yet" and printed no setfacl line — they came a run later.
  test('a run that created the account and then FAILED judges the item on the host it left: the lines are printed, never "does not exist yet"', async () => {
    const w = mediaHost();
    w.reloadKills = (unit) => unit === 'apache2';
    useOperator(w);
    expect(await init(w, firstRun(w, mediaDraft))).toBe(EXIT.FAILED);
    expect(w.host.users.has('test_agent')).toBe(true);
    const at = w.out.findIndex(line => line.startsWith('needs your action ('));
    expect(at).toBeGreaterThan(-1);
    const block = w.out.slice(at).join('\n');
    expect(block).toContain('$ setfacl -m u:test_agent:x /home/ded_museo');
    expect(block).not.toContain('does not exist yet');
    // C9 S3 F5: the exit-4 screen says how to take back what this run created, newest first.
    const undoAt = w.out.indexOf('to undo what this run changed — ONLY if you abandon the install (a re-run keeps these changes and goes on; do not run them to finish):');
    expect(undoAt).toBeGreaterThan(-1);
    const undo = w.out.slice(undoAt + 1).filter(line => line.startsWith('  $ ')).map(line => line.slice(4));
    // Every account and group this run created (groupadd dedalo_pubhost, test_v2; useradd test_agent, test_v2, test_v1), newest first.
    expect(undo.filter(line => /^(userdel|groupdel|gpasswd) /.test(line))).toEqual(['userdel test_v1', 'userdel test_v2', 'userdel test_agent', 'groupdel test_v2', 'groupdel dedalo_pubhost']);
  });

  test('once the ACL is granted the next run SEES it (asked of the system as the agent): right, never asked for again', async () => {
    const w = mediaHost();
    useOperator(w);
    expect(await init(w, firstRun(w, mediaDraft))).toBe(EXIT.OK);
    w.host.aclGrants.add('test_agent:/home/ded_museo');
    seedSource(w.host);
    w.out.length = 0;
    w.prompter = scriptedPrompter({});
    expect(await init(w, ['test', ...sourceArgs(w)])).toBe(EXIT.OK);
    expect(listOf(w, 'account.media_access')).toBe(1);
    // C9: the kernel is asked at EVERY level, as the agent's whole identity (the host is read more than once in a run).
    expect([...new Set(w.host.accessCalls.filter(call => call.user === 'test_agent').map(call => `${call.user} ${call.group} ${call.need} ${call.path}`))]).toEqual([
      'test_agent dedalo search /home',
      'test_agent dedalo search /home/ded_museo',
      'test_agent dedalo search /home/ded_museo/dedalo',
      `test_agent dedalo list ${MEDIA}`,
    ]);
    // The web server was asked as ITSELF, and only passage (search): it never lists a directory.
    expect([...new Set(w.host.accessCalls.filter(call => call.user === WEB_ACCOUNT).map(call => call.need))]).toEqual(['search']);
    expect(w.host.accessCalls.some(call => call.user === WEB_ACCOUNT && call.path === '/home/ded_museo')).toBe(true);
    expect(w.out).toContain(`  let the web server reach the media directory ${MEDIA}`);
    expect(w.out).not.toContain(`  let the agent read the media directory ${MEDIA}`);
    // MUTATION GUARD: without the grant the same run still names it.
    const still = mediaHost();
    useOperator(still);
    await init(still, firstRun(still, mediaDraft));
    seedSource(still.host);
    still.out.length = 0;
    still.prompter = scriptedPrompter({});
    await init(still, ['test', ...sourceArgs(still)]);
    expect(still.out).toContain(`  let the agent read the media directory ${MEDIA}`);
  });

  test("C7: the web server's access once granted (an access list, or its account in the directory's group) is right — and the agent's own grant does not count for it", async () => {
    const w = mediaHost();
    useOperator(w);
    expect(await init(w, firstRun(w, mediaDraft))).toBe(EXIT.OK);
    const rerun = async (): Promise<string[]> => {
      seedSource(w.host);
      w.out.length = 0;
      w.prompter = scriptedPrompter({});
      expect(await init(w, ['test', ...sourceArgs(w)])).toBe(EXIT.OK);
      return [...w.out];
    };
    w.host.aclGrants.add('test_agent:/home/ded_museo');
    expect(await rerun()).toContain(`  let the web server reach the media directory ${MEDIA}`);
    w.host.aclGrants.add(`${WEB_ACCOUNT}:/home/ded_museo`);
    const granted = await rerun();
    expect(granted).not.toContain(`  let the web server reach the media directory ${MEDIA}`);
    expect(listOf(w, 'account.media_web_access')).toBe(1);
    expect(granted.join('\n')).toContain(`the web server's account ${WEB_ACCOUNT} passes every directory down to ${MEDIA} and its publication markers (asked of the system as that account: an access list counts)`);
  });

  test('C7 S1 F6 / S2 F4: setfacl is not installed (Debian 13, a minimal Ubuntu) — the FIRST line of each item installs the package acl, said before the lines', async () => {
    const w = mediaHost();
    w.host.entries.delete('/usr/bin/setfacl');
    useOperator(w);
    expect(await init(w, firstRun(w, mediaDraft))).toBe(EXIT.OK);
    const block = w.out.slice(w.out.findIndex(line => line.startsWith('needs your action (')));
    for (const title of [`  let the agent read the media directory ${MEDIA}`, `  let the web server reach the media directory ${MEDIA}`]) {
      const commands = block.slice(block.indexOf(title)).filter(line => line.startsWith('      $ ')).slice(0, 2);
      expect([title, commands[0], commands[1]?.startsWith('      $ setfacl -m u:')]).toEqual([title, '      $ apt install acl', true]);
    }
    expect(block.join('\n')).toContain('setfacl is not installed on this server (the package acl): the first line below installs it, and the others need it');
    expect(block.join('\n')).not.toContain('(setfacl is in the package acl)');
  });
});

// Review 2c8d3d9bb9 F3: the declared media root is a link to a directory whose name the access
// door does not take (a space, an accent). The kernel is asked along the REAL path, the door
// threw, and every init run on that host died — for an item documented as never blocking.
describe('a shared media root that resolves to a path with a space and an accent: init runs, and says what it could not judge', () => {
  const LINK = '/srv/dedalo_media';
  const REAL = '/home/ded museo/Médiathèque';
  function linkedHost(): World {
    const w = makeWorld({ declaration: expectedDeclaration(PROFILES.debian, { media: { mode: 'shared', root: LINK } }) });
    for (const [path, mode] of [['/home/ded museo', 0o750], [REAL, 0o750]] as const) {
      w.host.seedDir(path);
      Object.assign(w.host.entries.get(path) as object, { uid: 1500, gid: 1500, mode });
    }
    w.host.entries.set(LINK, { type: 'symlink', uid: 0, gid: 0, mode: 0o777, body: '', target: REAL });
    return w;
  }
  const linkedDraft = { ...DRAFT, media: { mode: 'shared', root: LINK } } as DraftDeclaration;

  test('the first run and the re-run (the account exists: the kernel is asked) both end OK; the item names the level and quotes its lines', async () => {
    const w = linkedHost();
    useOperator(w);
    expect(await init(w, firstRun(w, linkedDraft))).toBe(EXIT.OK);
    seedSource(w.host);
    w.out.length = 0;
    w.prompter = scriptedPrompter({});
    expect(await init(w, ['test', ...sourceArgs(w)])).toBe(EXIT.OK);
    const text = w.out.join('\n');
    expect(text).toContain(`check that the agent can read the media directory ${REAL}`);
    expect(text).toContain('init cannot tell whether the agent\'s account test_agent can pass through "/home/ded museo"');
    expect(text).toContain("$ setfacl -m u:test_agent:x '/home/ded museo'");
    expect(text).toContain(`$ setfacl -m u:test_agent:rx '${REAL}'`);
    expect(text).toContain("instance 'test' is right; nothing was changed");
    // Review C9 #5 (the old 'never handed' line was empty by the fake's construction): the door IS
    // handed the path, refuses it before it spawns (it throws), and the run reports that level as
    // not judged (the line above) instead of dying. Attempts are recorded before the door's check.
    const refused = w.host.accessAttempts.filter(call => /[^\x21-\x7e]/.test(call.path));
    expect(refused.map(call => call.path)).toContain('/home/ded museo');
    expect(w.host.accessCalls.filter(call => /[^\x21-\x7e]/.test(call.path))).toEqual([]);
  });
});

describe('C6 campaign shape on RHEL 10 (S4): SELinux enforcing, fapolicyd, httpd, v1 + v2, no publication target yet', () => {
  /** It was asked 14 questions. SHRINK-ONLY, as the ratchets above. */
  const { databases: _databases, ...NO_DATABASES } = PANEL_ONE_MACHINE_DRAFT_V1_V2;
  const RHEL_QUESTIONS: string[] = [
    // fapolicyd is the operator's own host hardening: its one question is RHEL's alone. (C7 S4:
    // 'fapolicyd integrity' left — Dédalo adds nothing to the trust database, so the mode decides nothing for it.)
    'fapolicyd and the work system',
    'the group that may reach the publication agent (ded_museo_pubagent)',
    // The site's home exists and is the site account's: its owner changes only on a typed yes.
    'give /home/example.org to root',
    // This fixture's media directory is not labelled for the web server yet (the campaign's was).
    'httpd can read the media root /srv/dedalo_media',
    "add the instance's include to /etc/httpd/conf.d/example.org.conf",
    'Apply these <n> changes?',
    'Databases API v2 reads (names, separated by commas)',
    // 2026-11-30 (owner: "init creates them"): the account's name and its password left the list.
    'Access code of API v1 (API_WEB_USER_CODE)',
  ];
  function rhelHost(): World {
    const w = makeWorld({ os: 'el', el10: true, declaration: expectedDeclaration(PROFILES.el, { engine_group: PANEL_ONE_MACHINE_DRAFT.engine_group, media: PANEL_ONE_MACHINE_DRAFT.media }) });
    // fapolicyd running, as RHEL ships its configuration (integrity = none, allow_filesystem_mark = 0).
    w.host.fapolicydActive = true;
    w.host.fapolicydDaemon.active = true;
    w.host.seedFile('/usr/sbin/fapolicyd-cli', '', 0o755);
    w.host.seedFile('/etc/fapolicyd/fapolicyd.conf', 'permissive = 0\ntrust = rpmdb,file\nintegrity = none\nallow_filesystem_mark = 0\n');
    w.host.seedDir('/etc/fapolicyd/rules.d');
    w.host.users.set('ded_museo', 1500);
    w.host.groups.set('ded_museo', 1500);
    w.host.accountGroups.set('ded_museo', { primary: 1500, all: [1500] });
    const privateDir = PANEL_ONE_MACHINE_DRAFT.work.private_dir;
    w.host.seedDir(privateDir);
    Object.assign(w.host.entries.get(privateDir) as object, { uid: 1500, gid: 1500, mode: 0o700 });
    w.host.seedDir('/var/lib/mysql');
    w.host.entries.set('/var/lib/mysql/mysql.sock', { type: 'other' as never, uid: 0, gid: 0, mode: 0o777, body: '' });
    w.host.seedFile(
      w.profile.vhost,
      '<VirtualHost *:443>\n  ServerName example.org\n  DocumentRoot /home/example.org/public_html\n  SSLEngine on\n' +
        '  ErrorLog /var/log/httpd/example.org_error_log\n  CustomLog /var/log/httpd/example.org_access_log combined\n</VirtualHost>\n',
    );
    w.host.seedFile('/etc/logrotate.d/httpd', '/var/log/httpd/*log {\n    missingok\n}\n');
    // MariaDB as the distributions install it: root gets in through the socket file, no password (owner decision 2026-11-30: init then creates the databases and the account itself).
    w.host.mariadbModel = { databases: new Set(), accounts: new Map() };
    return w;
  }

  test('RATCHET: what RHEL is still asked — never the logs, how v1 reaches MariaDB, v1\'s database or v1\'s account', async () => {
    const w = rhelHost();
    expect(await init(w, [...firstRun(w, NO_DATABASES as DraftDeclaration), '--questions'])).toBe(EXIT.OK);
    const titles = w.out.flatMap(line => {
      const match = /^ {2}\d+\. (.*) {2}\(([^()]+)\)$/.exec(line);
      return match === null ? [] : [(match[1] as string).replace(/^Apply these \d+ changes\?$/, 'Apply these <n> changes?')];
    });
    expect(titles).toEqual(RHEL_QUESTIONS);
    expect(titles.join('\n')).not.toMatch(/move the vhost logs|how v1 reaches MariaDB|Database API v1 reads|account for API v1|MariaDB account|Password of|fapolicyd integrity/);
    expect(titles).toHaveLength(8);
  });
});

describe('clarity plan §3.5: every stop links its fix', () => {
  const URL = 'https://dedalo.dev/docs/v7/install/publication_host_troubleshooting/';

  test('a decision carries the address of its entry right under its --decide line (a per-file id: its family\'s entry)', async () => {
    const w = makeWorld();
    await init(w, [...firstRun(w), '--dry-run']);
    const block = reportOf(w, vhostId(w));
    expect(block.at(-2)).toContain(`--decide ${vhostId(w)}=`);
    expect(block.at(-1)).toBe(`      what this means and how to fix it: ${URL}#init-web-vhost`);
    expect(reportOf(w, 'api_config.v1_db_transport').at(-1)).toBe(`      what this means and how to fix it: ${URL}#init-api-config-v1-db-transport`);
  });

  test('EVERY refusal ends with the address of its own entry', async () => {
    const cases: [string, (w: World) => Promise<number>][] = [
      [
        'init-refused-declined',
        async w => {
          w.prompter = scriptedPrompter({ ...operator(w), confirm: false });
          return init(w, firstRun(w));
        },
      ],
      [
        'init-refused-start',
        async w => {
          (w.world as { euid: () => number }).euid = () => 1000;
          return init(w, firstRun(w));
        },
      ],
      ['init-refused-draft', async w => init(w, ['test', '--draft', writeDraft(w, { ...DRAFT, instance: 'other' }), ...sourceArgs(w)])],
      ['init-refused-source', async w => init(w, ['test', '--draft', writeDraft(w, DRAFT), '--source', SOURCE, '--source-digest-confirmed', 'f'.repeat(64), '--bun-archive', ARCHIVE])],
      [
        'init-refused-open',
        async w => {
          w.prompter = scriptedPrompter({ interactive: false });
          return init(w, firstRun(w, DRAFT, ['--yes', '--decide', 'home.root=act']));
        },
      ],
      ['init-refused-answer', async w => init(w, firstRun(w, DRAFT, ['--decide', `${vhostId(w)}=nonsense`]))],
    ];
    for (const [anchor, run] of cases) {
      const w = makeWorld();
      useOperator(w);
      expect(await run(w), anchor).not.toBe(EXIT.OK);
      expect(w.err.at(-1), anchor).toBe(`provision init: what this means and how to fix it: ${URL}#${anchor}`);
      expect(w.err.length, anchor).toBeGreaterThan(1);
    }
  });

  test('a decision left open at the end names its own entry beside its --decide line', async () => {
    const w = makeWorld();
    w.prompter = scriptedPrompter({ interactive: false });
    expect(await init(w, firstRun(w, DRAFT, ['--yes', '--decide', 'home.root=act']))).toBe(EXIT.REFUSED);
    const at = w.err.findIndex(line => line.includes(`--decide ${vhostId(w)}=`));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(w.err[at + 1]).toBe(`    what this means and how to fix it: ${URL}#init-web-vhost`);
    expect(w.err.some(line => line.endsWith('#init-refused-open'))).toBe(true);
  });
});

// C11 S4b F5 (beta9 ruling, option A): after a command init refused (USAGE), INIT prints the
// command to run again — install.sh's own words from the stage's rerun_args, minus every --decide
// after `--` — on install.sh's exec and child path alike (install.sh's status-2 line is gone).
// beta9's conditions: (a) only THIS run's file (the stage's own 0700 dir, a 0600 root file, no
// link; its instance and its words after `--` those of this init's argv), else no line and why;
// (b) data — one line, bounded, sh_quote's grammar only; (c) the terminal only, never the journal.
describe('the re-run line after a refused command (rerun_args.ts)', () => {
  const REFUSED = 'provision init: this command was refused (what it named is above): correct it after --, then run it again';
  const WITHOUT = `${REFUSED} — the command below is this one without --decide: the run asks those questions instead`;
  const ARGS = `${STAGE}/${RERUN_ARGS_NAME}`;
  const URL = 'https://dedalo.dev/docs/v7/install/publication_host_troubleshooting/';
  const HEAD = "cd '/root/my kit' && sh install.sh test --source /root/src";
  /** The stage as install.sh leaves it: root's 0700, its rerun_args 0600 holding <line>. */
  const stageWith = (w: World, line: string | null, mode = 0o600, uid = 0) => {
    w.host.entries.set(STAGE, { type: 'dir', uid: 0, gid: 0, mode: 0o700, body: '' });
    if (line !== null) w.host.seedFile(ARGS, line, mode, uid);
  };
  const afterRefusal = (w: World) => w.err.slice(w.err.findIndex(line => line.startsWith('provision init: this command was refused') || line.startsWith('provision init: no command to run again')));

  for (const [what, words, kept] of [
    ['a malformed pair', ['--dry-run', '--decide', 'bogus', '--yes'], '--dry-run --yes'],
    ['an unknown item', ['--dry-run', '--decide', 'nosuch.item=yes'], '--dry-run'],
    ['the = spelling', ['--decide=nosuch.item=yes', '--dry-run'], '--dry-run'],
  ] as const) {
    test(`${what}: USAGE, then the command without --decide, said so`, async () => {
      const w = makeWorld();
      stageWith(w, `${HEAD} -- ${words.join(' ')}\n`);
      expect(await init(w, ['test', ...words])).toBe(EXIT.USAGE);
      expect(w.err.slice(-2)).toEqual([WITHOUT, `then re-run: ${HEAD} -- ${kept}`]);
    });
  }
  test('an option the item does not offer (refused past the guards): the command without --decide BEFORE the address of the fix; the journal holds none of it', async () => {
    const w = makeWorld();
    useOperator(w);
    const decide = ['--decide', `${vhostId(w)}=nonsense`];
    stageWith(w, `${HEAD} -- ${decide.join(' ')}\n`);
    expect(await init(w, firstRun(w, DRAFT, decide))).toBe(EXIT.USAGE);
    expect(w.err.slice(-3)).toEqual([WITHOUT, `then re-run: ${HEAD} --`, `provision init: what this means and how to fix it: ${URL}#init-refused-answer`]);
    expect(w.host.body(JOURNAL) ?? '').not.toContain('then re-run');
    expect(w.host.body(JOURNAL) ?? '').not.toContain('/root/my kit');
  });
  test('no --decide (a flag init does not know): the line, and the whole command', async () => {
    const w = makeWorld();
    stageWith(w, `${HEAD} -- --dry-run --bogus\n`);
    expect(await init(w, ['test', '--dry-run', '--bogus'])).toBe(EXIT.USAGE);
    expect(w.err.slice(-2)).toEqual([REFUSED, `then re-run: ${HEAD} -- --dry-run --bogus`]);
  });
  test('install.sh PREPENDS to init\'s words (--source, --draft, …): only the words after its -- must end init\'s argv', async () => {
    const w = makeWorld();
    stageWith(w, `${HEAD} -- --decide bogus\n`);
    expect(await init(w, ['test', '--draft', '/stage/draft.json', '--source', '/stage/source', '--decide', 'bogus'])).toBe(EXIT.USAGE);
    expect(w.err.slice(-1)).toEqual([`then re-run: ${HEAD} --`]);
  });

  // (a) + (b): never a wrong command — no line, and why
  const NONE = `provision init: no command to run again is shown: ${ARGS}`;
  for (const [what, arrange, argv, why] of [
    ['missing', (w: World) => stageWith(w, null), ['test', '--decide', 'bogus'], 'is not there (install.sh writes it for the run it starts)'],
    ["another run's words", (w: World) => stageWith(w, `${HEAD} -- --resume\n`), ['test', '--decide', 'bogus'], "the words after its -- are not the ones this init was given: another run's"],
    ['another instance', (w: World) => stageWith(w, "cd /x && sh install.sh other -- --decide bogus\n"), ['test', '--decide', 'bogus'], "it names the instance 'other', not 'test'"],
    ['not 0600', (w: World) => stageWith(w, `${HEAD} -- --decide bogus\n`, 0o644), ['test', '--decide', 'bogus'], "is not root's own 0600 file"],
    ['not root\'s', (w: World) => stageWith(w, `${HEAD} -- --decide bogus\n`, 0o600, 1000), ['test', '--decide', 'bogus'], "is not root's own 0600 file"],
    ['a symbolic link', (w: World) => {
      stageWith(w, null);
      w.host.entries.set(ARGS, { type: 'symlink', uid: 0, gid: 0, mode: 0o777, body: '/etc/passwd' });
    }, ['test', '--decide', 'bogus'], 'it is a symbolic link'],
    ['a stage that is not 0700', (w: World) => {
      stageWith(w, `${HEAD} -- --decide bogus\n`);
      w.host.entries.set(STAGE, { type: 'dir', uid: 0, gid: 0, mode: 0o755, body: '' });
    }, ['test', '--decide', 'bogus'], "is not root's own 0700 stage"],
    ['two lines', (w: World) => stageWith(w, `${HEAD} -- --decide bogus\nrm -rf /\n`), ['test', '--decide', 'bogus'], 'is not one line without control characters'],
    ['a control character', (w: World) => stageWith(w, `${HEAD} -- --decide bogus\u001b[2J\n`), ['test', '--decide', 'bogus'], 'is not one line without control characters'],
    ['no final newline', (w: World) => stageWith(w, `${HEAD} -- --decide bogus`), ['test', '--decide', 'bogus'], 'is not one line without control characters'],
    ['over the bound', (w: World) => stageWith(w, `${HEAD} -- --decide bogus ${'a'.repeat(RERUN_ARGS_MAX)}\n`), ['test', '--decide', 'bogus', 'a'.repeat(RERUN_ARGS_MAX)], `is over the ${RERUN_ARGS_MAX}-byte cap`],
    ['not sh_quote\'s grammar', (w: World) => stageWith(w, 'cd /x; reboot && sh install.sh test -- --decide bogus\n'), ['test', '--decide', 'bogus'], 'is not a command as install.sh writes it'],
    ['an unquoted metacharacter', (w: World) => stageWith(w, `${HEAD} -- --decide bogus $(id)\n`), ['test', '--decide', 'bogus', '$(id)'], 'is not a command as install.sh writes it'],
  ] as const) {
    test(`a rerun_args that is not this run's or not data (${what}): USAGE, no re-run line, said why`, async () => {
      const w = makeWorld();
      arrange(w);
      expect(await init(w, [...argv])).toBe(EXIT.USAGE);
      expect(w.err.filter(line => line.startsWith('then re-run:'))).toEqual([]);
      const said = afterRefusal(w);
      expect(said[0]).toStartWith(NONE);
      expect(said[0]).toContain(why);
    });
  }
  test('the stage and the file of the uid init runs as (not root): read — the owner set is root or that uid', async () => {
    const w = makeWorld();
    w.host.selfUid = 1000;
    w.host.entries.set(STAGE, { type: 'dir', uid: 1000, gid: 0, mode: 0o700, body: '' });
    w.host.seedFile(ARGS, `${HEAD} -- --decide bogus\n`, 0o600, 1000);
    expect(await init(w, ['test', '--decide', 'bogus'])).toBe(EXIT.USAGE);
    expect(w.err.slice(-1)).toEqual([`then re-run: ${HEAD} --`]);
  });
  test('outside an install stage (init run by hand): nothing about a re-run is said', async () => {
    const w = makeWorld();
    (w.world as { cwd: string }).cwd = '/root';
    expect(await init(w, ['test', '--decide', 'bogus'])).toBe(EXIT.USAGE);
    expect(w.err.join('\n')).not.toMatch(/then re-run:|no command to run again|this command was refused/);
  });
  test('a --questions run\'s own stage (questions.<pid>) is an install stage too', async () => {
    const w = makeWorld();
    const qstage = `${INIT}/test/${QUESTIONS_STAGE_PREFIX}4242`;
    (w.world as { cwd: string }).cwd = qstage;
    w.host.entries.set(qstage, { type: 'dir', uid: 0, gid: 0, mode: 0o700, body: '' });
    w.host.seedFile(`${qstage}/${RERUN_ARGS_NAME}`, `${HEAD} -- --questions --decide bogus\n`, 0o600);
    expect(await init(w, ['test', '--questions', '--decide', 'bogus'])).toBe(EXIT.USAGE);
    expect(w.err.slice(-1)).toEqual([`then re-run: ${HEAD} -- --questions`]);
  });
});

describe('clarity plan §3.4: what a whole run prints', () => {
  /**
   * The id an item is TAGGED with is not prose: lists 1 and 2 head a block with `[id]`, an outcome
   * line is `[status] id: detail`, a resume line `resume: [phase] id: detail`, and a shell command
   * (`$ …`) is pasted as it is. The tag is removed and the rest of the line judged.
   */
  const prose = (line: string): string | null => {
    if (/^\s*\$ /.test(line)) return null;
    // What ANOTHER program said, relayed line by line: `provision apply` (its own module and its
    // own wording) and the work system's pairing command. Not init's sentences.
    if (/^\s*(?:apply|pair): /.test(line)) return null;
    return line
      .replace(/^\[[a-z_]+\] [a-z0-9_.-]+: /, '')
      .replace(/^(\s*)\[[a-z0-9_.-]+\] /, '$1')
      .replace(/^resume: (?:\[[a-z_]+\] )?[a-z0-9_.-]+(?::| is)/, 'resume:');
  };

  test('no summary, refusal, question or fact of any case holds a word of the closed list', () => {
    expect(PRINTED.size).toBeGreaterThan(500); // every case above ran through init()
    const refusals = [...PRINTED].filter((line) => line.startsWith('provision init: '));
    expect(refusals.some((line) => line.includes('REFUSED — still open: '))).toBe(true);
    expect(refusals.some((line) => line.includes('need your action before anything is done'))).toBe(
      true,
    );
    expect(refusals.some((line) => line.includes('you decide: '))).toBe(true);
    const found = [...PRINTED].flatMap((line) => {
      const text = prose(line);
      return text === null ? [] : jargonIn(text);
    });
    expect([...new Set(found)]).toEqual([]);
  });

  test('planted: the refusals init printed before P2 are caught by the same reading', () => {
    for (const line of [
      'provision init: skipping leaves required items undone: web.logs, init.keep_ref',
      'provision init: REFUSED — still open: web.vhost.5e816c0f, api_config.v2_env',
      'provision init: 1 item(s) need your action before anything is done: provision.apply — do them',
      '      act: do it (default)',
    ]) {
      expect(jargonIn(prose(line) ?? '').length, line).toBeGreaterThan(0);
    }
    // …and the tag of a list-2 block or of an outcome line is not what is judged.
    expect(jargonIn(prose('  [account.v2_group] create the group test_api') ?? '')).toEqual([]);
    expect(jargonIn(prose('[done] account.v2_group: groupadd --system test_api') ?? '')).toEqual(
      [],
    );
  });
});

describe('the runtime-opens census: everything init opens under the INSTALLED Bun is admitted on a fapolicyd host (review febefad040 F2)', () => {
  test('no case of this file opened a file that neither the instance rule names nor the host owns', () => {
    // Not vacuous: the re-run cases above ran through init(), and each kind was met.
    expect(ADMITTED.size).toBeGreaterThan(30);
    expect(new Set(ADMITTED.values())).toEqual(new Set(['rule', 'host']));
    expect([...UNADMITTED].sort()).toEqual([]);
  });

  test('THE REGRESSION: the kept templates (one is PHP) and the rest of what a re-run reads of its own are named by the rule, not left to the host', () => {
    for (const path of [
      `${INIT}/test/kept/sample.server_config_api.php`,
      `${INIT}/test/kept/.env.example`,
      JOURNAL,
      '/etc/dedalo_publication_host/test.json',
      '/etc/dedalo_publication_host/test/engine.env.fragment',
      '/etc/dedalo_publication_host/test/credentials/SERVICE_TOKEN',
      `${HOME}/dedalo/.dedalo_host_agent_instance`,
      `${HOME}/host_agent/package.json`,
    ]) {
      expect([path, ADMITTED.get(path)]).toEqual([path, 'rule']);
    }
    expect(ADMITTED.get('/etc/os-release')).toBe('host');
  });

  test('the judge: a file of Dédalo\'s that no line names is admitted by NOTHING; another instance\'s declaration is, its directory is not', () => {
    const layout = derive(expectedDeclaration(PROFILES.el), { fapolicyd: true });
    const derived = instanceFapolicydRules(layout, () => ({ type: 'dir', uid: 0, mode: 0o755 }), ALONE);
    const rules = derived.ok ? renderFapolicydRules(derived.rules) : '';
    expect(runtimeOpenClass(layout, rules, `${INIT}/test/kept/sample.server_config_api.php`)).toBe('rule');
    // The rule file as it was before this fix: the agent's code and the v2 releases only.
    const before = rules
      .split('\n')
      .filter(line => !line.startsWith('allow perm=open dir=') || line.endsWith(` : dir=${layout.agentDir}/`))
      .join('\n');
    expect(runtimeOpenClass(layout, before, `${INIT}/test/kept/sample.server_config_api.php`)).toBeNull();
    expect(runtimeOpenClass(layout, before, `${HOME}/dedalo/.dedalo_host_agent_instance`)).toBeNull();
    expect(runtimeOpenClass(layout, before, layout.declarationPath)).toBe('declaration');
    expect(runtimeOpenClass(layout, rules, '/etc/dedalo_publication_host/other.json')).toBe('declaration');
    expect(runtimeOpenClass(layout, rules, '/etc/dedalo_publication_host/other/agent.env')).toBeNull();
    expect(runtimeOpenClass(layout, rules, '/etc/httpd/conf.d/example.org.conf')).toBe('host');
    expect(runtimeOpenClass(layout, rules, '/srv/elsewhere/x.php')).toBeNull();
    expect(runtimeOpenClass(layout, rules, '/var/lib/dedalo_publication_host_init/other/journal.jsonl')).toBeNull();
  });
});


/* C8 campaign S4 F3: after a failed run, "still to do" listed the commands that UNDO what the run
   had changed (the site home given back to its account, the SELinux boolean off) — read as steps,
   run, and two decisions just taken were undone. They are for an operator who abandons. */
describe('a failed run: what to finish and what would undo it are said apart', () => {
  // RDA-1738: the run acts in two calls (before and after the agent answers); the first one's undo was lost.
  for (const [how, exit, stop] of [
    ['the agent does not answer', EXIT.FAILED, (w: World) => { w.health = 'down'; }],
  ] as const) {
    test(`${how}: everything the run created before is listed, newest first`, async () => {
      const w = makeWorld();
      useOperator(w);
      stop(w);
      expect(await init(w, firstRun(w, DRAFT))).toBe(exit);
      const undo = undoListed(w);
      const users = [...w.host.calls].filter(call => /^(useradd|groupadd) /.test(call)).length;
      expect(users).toBeGreaterThan(3);
      expect(undo.filter(line => /^(userdel|groupdel) /.test(line))).toHaveLength(users);
      expect(undo).toContain('a2dismod rewrite proxy_fcgi && systemctl reload apache2');
      expect(undo.some(line => line.startsWith('rm -f -- ') && line.endsWith('v2.env'))).toBe(true);
      // Newest first: the configuration files before the accounts, the shared group last of these.
      expect(undo.findIndex(line => line.startsWith('rm -f -- '))).toBeLessThan(undo.findIndex(line => line.startsWith('userdel ')));
    });
  }

  test('the undo commands are under their own heading (only if you abandon), never under "still to do"', async () => {
    const w = makeWorld();
    useOperator(w);
    // bun.install fails after home.root was done: the unpacked Bun does not answer.
    const exec = w.world.exec;
    (w.world as { exec: InitWorld['exec'] }).exec = new Proxy(exec, {
      get(target, name: string) {
        if (name === 'unzipBun') return () => ({ code: 9, stdout: '', stderr: 'unzip failed' });
        const value = Reflect.get(target, name);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    w.host.bunVersions.delete(w.layout.bunBin);
    expect(await init(w, firstRun(w, DRAFT))).toBe(EXIT.FAILED);
    const said = w.out;
    const undoAt = said.findIndex(line => line.startsWith('to undo what this run changed — ONLY if you abandon the install'));
    expect(undoAt).toBeGreaterThan(-1);
    expect(said[undoAt + 1]).toMatch(/^ {2}\$ chown \d+:\d+ '.*' && chmod 0\d+ '.*'$/);
    const stillAt = said.indexOf('still to do:');
    const stillBlock = stillAt === -1 ? [] : said.slice(stillAt + 1).filter(line => line.startsWith('  ')).slice(0, said.slice(stillAt + 1).findIndex(line => !line.startsWith('  ')));
    expect(stillBlock.some(line => /chown|setsebool/.test(line))).toBe(false);
  });
});

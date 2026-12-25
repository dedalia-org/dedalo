/**
 * initExec() — `provision init`'s closed set (spec §2.4): exactly 31 commands, disjoint from
 * provisionExec()'s 24, every argument validated before anything spawns, exact argv through
 * the injected spawner (seam: SyncSpawner + ExecProbe, no real fs, no root). The pairing child
 * gets the token on stdin only, starts with `setsid --wait`, and sees an allowlisted env.
 * Real read-only runs: Linux only (RED there when the tool is missing), skipped on Darwin.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { ExecProbe, ExecResult, SyncSpawner, SyncSpawnOptions } from '../src/exec';
import { COMMAND_TIMEOUT_MS, initExec, PAIR_SCRIPT, PROVISION_PATH, provisionExec, provisionSpawner, UNIT_JOB_TIMEOUT_MS } from '../src/exec';
import type { PairInvocation } from '../src/provision/exec_contract';
import { CANDIDATE_UNIT_PATTERNS, FAPOLICYD_PROBE_TIMEOUT_MS, PAIR_TIMEOUT_MS, UNIT_SHOW_PROPERTIES } from '../src/provision/exec_contract';
import { PAIR_CHILD_PATH } from '../src/provision/init/pair';
import { AGENT_UNIT_PREFIX, INSTANCE_PATTERN } from '../src/provision/layout';

function recording(answer: (argv: readonly string[]) => ExecResult = () => ({ code: 0, stdout: '', stderr: '' })) {
  const calls: { argv: readonly string[]; options: SyncSpawnOptions }[] = [];
  const spawner: SyncSpawner = {
    run(argv, options) {
      calls.push({ argv, options });
      return answer(argv);
    },
  };
  return { spawner, calls };
}

type Facts = { type: 'file' | 'dir' | 'symlink' | 'other'; uid: number; mode: number };
const FILE: Facts = { type: 'file', uid: 0, mode: 0o755 };
function probeOf(table: Record<string, Facts>, real: Record<string, string> = {}): ExecProbe {
  return { lstat: path => table[path] ?? null, realpath: path => real[path] ?? null };
}

const DIR: Facts = { type: 'dir', uid: 0, mode: 0o755 };
/** A Bun that is root's alone: the file and every directory above it (the door runs nothing else, RCX-112). */
const ROOT_BUN = { '/': DIR, '/home': DIR, '/home/example.org': DIR, '/home/example.org/.bun': DIR, '/home/example.org/.bun/bin': DIR, '/home/example.org/.bun/bin/bun': FILE };
const DEBIAN = probeOf(
  { ...ROOT_BUN, '/etc/debian_version': FILE, '/usr/sbin/php-fpm8.4': FILE, '/opt/remi/php82/root/usr/sbin/php-fpm': FILE },
  { '/usr/bin/php': '/usr/bin/php8.4', '/opt/remi/php82/root/usr/bin/php': '/opt/remi/php82/root/usr/bin/php' },
);
const EL = probeOf({ '/usr/sbin/php-fpm': FILE });

const TOKEN = 'A'.repeat(43);
function invocation(overrides: Partial<PairInvocation> = {}): PairInvocation {
  return {
    user: 'dedalo',
    bun: '/home/dedalo/.bun/bin/bun',
    checkout: '/home/dedalo/master_dedalo',
    verb: 'add',
    name: 'test',
    fragment: '/etc/dedalo_publication_host/test/engine.env.fragment',
    dryRun: false,
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/dedalo', LC_ALL: 'C', DEDALO_PRIVATE_DIR: '/home/dedalo/private' },
    token: TOKEN,
    publicUrl: null,
    ...overrides,
  };
}

/**
 * RCX-112: THE DOOR RUNS A DECLARED PROGRAM ONLY WHEN IT IS ROOT'S ALONE. `bunVersion` is the one
 * command of the provisioner's sets whose argv[0] is a declared path; whatever the caller checked,
 * the door spawns it only as a regular root-owned file, closed to group/other writes, under
 * directories that are the same up to `/` — an account's `<home>/.dedalo_bun/bin/bun` was run by
 * root to ask its version.
 */
describe('bunVersion spawns only a program that is root\'s alone (RCX-112)', () => {
  const BUN = '/home/example.org/.dedalo_bun/bin/bun';
  const chain = (over: Record<string, Facts | null>): ExecProbe => {
    const table: Record<string, Facts> = { '/': DIR, '/home': DIR, '/home/example.org': DIR, '/home/example.org/.dedalo_bun': DIR, '/home/example.org/.dedalo_bun/bin': DIR, [BUN]: FILE };
    for (const [path, facts] of Object.entries(over)) {
      if (facts === null) delete table[path];
      else table[path] = facts;
    }
    return probeOf(table);
  };
  const REFUSED: readonly (readonly [string, Record<string, Facts | null>, RegExp])[] = [
    ['the file is an account\'s', { [BUN]: { type: 'file', uid: 1001, mode: 0o755 } }, /bun is not root's \(uid 1001\)/],
    ['the file is group-writable', { [BUN]: { type: 'file', uid: 0, mode: 0o775 } }, /writable by group or others \(0775\)/],
    ['the file is a symbolic link', { [BUN]: { type: 'symlink', uid: 0, mode: 0o777 } }, /is a symlink, not a regular file/],
    ['the file is missing', { [BUN]: null }, /does not exist/],
    ['its directory is an account\'s', { '/home/example.org/.dedalo_bun/bin': { type: 'dir', uid: 1001, mode: 0o755 } }, /\.dedalo_bun\/bin is not root's \(uid 1001\)/],
    ['the relocated directory is an account\'s', { '/home/example.org/.dedalo_bun': { type: 'dir', uid: 1001, mode: 0o755 } }, /\.dedalo_bun is not root's/],
    ['the home is an account\'s', { '/home/example.org': { type: 'dir', uid: 1001, mode: 0o755 } }, /\/home\/example\.org is not root's/],
    ['a directory above is world-writable', { '/home': { type: 'dir', uid: 0, mode: 0o1777 } }, /\/home is writable by group or others/],
    ['a directory above is a symbolic link', { '/home': { type: 'symlink', uid: 0, mode: 0o777 } }, /\/home is a symbolic link/],
    ['a directory above cannot be read', { '/home/example.org/.dedalo_bun': null }, /could not be read/],
  ];
  for (const [name, over, why] of REFUSED) {
    test(name, () => {
      const { spawner, calls } = recording();
      expect(() => initExec(spawner, chain(over)).bunVersion(BUN)).toThrow(why);
      expect(() => initExec(spawner, chain(over)).bunVersion(BUN)).toThrow(/is not run as root/);
      expect(() => initExec(spawner, chain(over)).bunVersionProbe(BUN)).toThrow(why);
      expect(calls).toEqual([]);
    });
  }

  test('root\'s own chain is spawned, exactly', () => {
    const { spawner, calls } = recording();
    initExec(spawner, chain({})).bunVersion(BUN);
    expect(calls.map(c => c.argv)).toEqual([[BUN, '--version']]);
  });

  // beta9 review of 8baab869cf #1: the reload's outcome probe is the same argv, bounded by
  // FAPOLICYD_PROBE_TIMEOUT_MS (install.sh's PROBE_S) — never the generic 60 s.
  test('bunVersionProbe: the same argv, bounded like a fapolicyd probe', () => {
    const { spawner, calls } = recording();
    initExec(spawner, chain({})).bunVersionProbe(BUN);
    expect(calls.map(c => c.argv)).toEqual([[BUN, '--version']]);
    expect(calls[0]?.options).toEqual({ env: { PATH: PROVISION_PATH, LC_ALL: 'C' }, timeoutMs: FAPOLICYD_PROBE_TIMEOUT_MS });
    expect(FAPOLICYD_PROBE_TIMEOUT_MS).toBe(5_000);
  });

  /**
   * THE CLASS, MEASURED: every command of both sets is driven with a caller-chosen path in every
   * string argument position while the probe knows NO path (nothing is root's alone, nothing
   * exists). Whatever then reaches the spawner must start with a bare name resolved on
   * PROVISION_PATH or a path under the distribution's own directories — never the caller's path.
   */
  test('no command of either set spawns a caller-named program the probe has not proved', () => {
    const PLANT = '/home/example.org/.dedalo_bun/bin/bun';
    const { spawner, calls } = recording();
    const empty = probeOf({});
    // Their scratch bases name nothing that exists: no command here touches the test host's files.
    const sets: Record<string, unknown>[] = [
      initExec(spawner, empty, '/nonexistent/dd_option_base') as never,
      provisionExec(spawner, empty, '/nonexistent/dd_extract_base') as never,
    ];
    let driven = 0;
    for (const set of sets) {
      for (const command of Object.values(set)) {
        if (typeof command !== 'function') continue;
        for (let arity = 1; arity <= 3; arity++) {
          try {
            (command as (...args: unknown[]) => unknown)(...Array.from({ length: arity }, () => PLANT));
          } catch {
            // refused before any spawn: what the door is for
          }
          driven++;
        }
      }
    }
    expect(driven).toBeGreaterThan(150);
    const first = calls.map(c => c.argv[0] as string);
    expect(first.filter(program => program === PLANT || program.startsWith('/home/'))).toEqual([]);
    expect(first.filter(program => program.includes('/') && !/^\/(usr|opt\/remi)\//.test(program))).toEqual([]);
  });
});

test('a stated command count is the set\'s own: exec_contract.ts says each, exec.ts restates none (review 2c8d3d9bb9 F10)', () => {
  const contract = readFileSync(new URL('../src/provision/exec_contract.ts', import.meta.url), 'utf8');
  const said = (pattern: RegExp): number => Number(pattern.exec(contract)?.[1] ?? Number.NaN);
  expect(said(/`provision init`'s closed set \((\d+) commands/)).toBe(Object.keys(initExec()).length);
  expect(said(/The provisioner's closed set \((\d+) commands/)).toBe(Object.keys(provisionExec()).length);
  // exec.ts's header said 30 beside a set of 31: a number written twice is a number that drifts.
  expect(readFileSync(new URL('../src/exec.ts', import.meta.url), 'utf8')).not.toMatch(/\(\d+ commands\)/);
});

test('the closed set: exactly these named commands (spec §2.4)', () => {
  expect(Object.keys(initExec()).sort()).toEqual([
    'accessAs',
    'apacheModules',
    'apacheVhosts',
    'bunVersion',
    'bunVersionProbe',
    'disableApacheModules',
    'enableApacheModules',
    'engineGroupCreate',
    'engineGroupJoin',
    'fpmDump',
    'groupAdd',
    'groupDb',
    'groupLookup',
    'listCandidateUnits',
    'mariadbAdminAccounts',
    'mariadbAdminDatabases',
    'mariadbAdminGrants',
    'mariadbAdminProvision',
    'mariadbShowDatabases',
    'mariadbShowGrants',
    'pairAsEngine',
    'passwdDb',
    'passwdLookup',
    'phpVersion',
    'polkitVersion',
    'publicProbe',
    'restartWorkUnit',
    'setsebool',
    'sweepMariadbOptionDirs',
    'unameMachine',
    'unitShow',
    'unzipBun',
    'userAddInGroup',
    'userAddOwnGroup',
    'webVersion',
  ]);
});

test('a command lives in exactly one set: initExec and provisionExec are disjoint', () => {
  const provision = new Set(Object.keys(provisionExec()));
  expect(Object.keys(initExec()).filter(name => provision.has(name))).toEqual([]);
  // The three moved in revision 4 are provisionExec's only.
  for (const moved of ['systemdVersion', 'semanagePortList', 'selinuxLabel']) {
    expect(provision.has(moved)).toBe(true);
    expect(Object.keys(initExec())).not.toContain(moved);
  }
  // The account creators and setsebool never in the apply/check set.
  for (const creator of ['groupAdd', 'userAddOwnGroup', 'userAddInGroup', 'setsebool', 'pairAsEngine', 'engineGroupCreate', 'engineGroupJoin', 'restartWorkUnit']) {
    expect(provision.has(creator)).toBe(false);
  }
});

describe('exact argv through the injected spawner', () => {
  test('discovery, accounts, modules, Bun and booleans: fixed PATH, LC_ALL=C, timeout, no stdin', () => {
    const { spawner, calls } = recording();
    const x = initExec(spawner, DEBIAN);
    x.unameMachine();
    x.passwdDb();
    x.groupDb();
    x.passwdLookup('dedalo_pubhost');
    x.groupLookup('dedalo_pubhost');
    x.unitShow('fapolicyd');
    x.listCandidateUnits();
    x.polkitVersion();
    x.apacheVhosts('/usr/sbin/apache2ctl');
    x.apacheModules('/usr/sbin/httpd');
    x.fpmDump('/usr/sbin/php-fpm8.4');
    x.phpVersion('/usr/bin/php');
    x.phpVersion('/opt/remi/php82/root/usr/bin/php');
    x.groupAdd('dedalo_pubhost');
    x.userAddOwnGroup('test_v1', '/usr/sbin/nologin');
    x.userAddInGroup('dedalo-api-v2', 'dedalo-api-v2', '/sbin/nologin');
    x.enableApacheModules(['proxy_fcgi', 'headers']);
    x.disableApacheModules(['headers']);
    x.unzipBun('/var/lib/dedalo_publication_host_init/test/stage/bun/bun-linux-x64.zip', 'bun-linux-x64', '/var/lib/x/bun_extract');
    x.bunVersion('/home/example.org/.bun/bin/bun');
    x.setsebool('httpd_can_network_relay', true);
    x.setsebool('httpd_enable_homedirs', false);
    x.webVersion('/usr/sbin/nginx');
    x.webVersion('/usr/sbin/httpd');
    expect(calls.map(c => c.argv)).toEqual([
      ['uname', '-m'],
      ['getent', 'passwd'],
      ['getent', 'group'],
      ['getent', 'passwd', 'dedalo_pubhost'],
      ['getent', 'group', 'dedalo_pubhost'],
      ['systemctl', 'show', 'fapolicyd.service', ...UNIT_SHOW_PROPERTIES.flatMap(p => ['-p', p])],
      ['systemctl', 'list-units', '--all', '--plain', '--no-legend', '--no-pager', ...CANDIDATE_UNIT_PATTERNS],
      ['pkaction', '--version'],
      ['/usr/sbin/apache2ctl', '-S'],
      ['/usr/sbin/httpd', '-M'],
      ['/usr/sbin/php-fpm8.4', '-tt'],
      ['/usr/bin/php8.4', '-n', '-r', 'echo PHP_VERSION;'],
      ['/opt/remi/php82/root/usr/bin/php', '-n', '-r', 'echo PHP_VERSION;'],
      ['groupadd', '--system', 'dedalo_pubhost'],
      ['useradd', '--system', '--no-create-home', '--shell', '/usr/sbin/nologin', '--user-group', 'test_v1'],
      ['useradd', '--system', '--no-create-home', '--shell', '/sbin/nologin', '-g', 'dedalo-api-v2', 'dedalo-api-v2'],
      ['a2enmod', '-q', 'proxy_fcgi', 'headers'],
      ['a2dismod', '-q', 'headers'],
      [
        'unzip',
        '-q',
        '-o',
        '-j',
        '/var/lib/dedalo_publication_host_init/test/stage/bun/bun-linux-x64.zip',
        'bun-linux-x64/bun',
        '-d',
        '/var/lib/x/bun_extract',
      ],
      ['/home/example.org/.bun/bin/bun', '--version'],
      ['setsebool', '-P', 'httpd_can_network_relay', 'on'],
      ['setsebool', '-P', 'httpd_enable_homedirs', 'off'],
      ['/usr/sbin/nginx', '-v'],
      ['/usr/sbin/httpd', '-v'],
    ]);
    for (const c of calls) {
      expect(c.options).toEqual({ env: { PATH: PROVISION_PATH, LC_ALL: 'C' }, timeoutMs: COMMAND_TIMEOUT_MS });
    }
  });

  test('the unitShow properties include the sandbox values (spec §3.2 hardened hosts)', () => {
    for (const property of ['ProtectHome', 'ProtectSystem', 'InaccessiblePaths', 'ReadOnlyPaths', 'TemporaryFileSystem']) {
      expect(UNIT_SHOW_PROPERTIES).toContain(property as (typeof UNIT_SHOW_PROPERTIES)[number]);
    }
  });

  // EL drill 2026-12-07: the audit rotation's timer (becc9cc4c6) was suffixed `.service` too, and
  // systemd refused `enable <…>.timer.service` on every real host — the plan/apply gates fake this door.
  test('a planned unit: a bare name is its .service, a .timer name is that timer (never .timer.service)', () => {
    const { spawner, calls } = recording();
    const x = provisionExec(spawner, probeOf({}), '/nonexistent/dd_extract_base');
    const TIMER = 'dedalo-publication-host-drill-audit-rotate.timer';
    x.enableUnit(TIMER);
    x.startUnit(TIMER);
    x.unitState(TIMER);
    x.enableUnit('dedalo-publication-host-drill');
    expect(calls.map(c => c.argv)).toEqual([
      ['systemctl', 'enable', TIMER],
      ['systemctl', 'reset-failed', TIMER],
      ['systemctl', 'start', TIMER],
      ['systemctl', 'is-enabled', '--quiet', TIMER],
      ['systemctl', 'is-active', '--quiet', TIMER],
      ['systemctl', 'show', '--property=NeedDaemonReload', '--value', TIMER],
      ['systemctl', 'enable', 'dedalo-publication-host-drill.service'],
    ]);
    expect(() => x.enableUnit('dedalo-publication-host-drill.service')).toThrow(/not a bare unit name/);
  });

  test('every unit named after the longest instance name passes the systemd door', () => {
    const { spawner, calls } = recording();
    const x = provisionExec(spawner, probeOf({}), '/nonexistent/dd_extract_base');
    const instance = 'a'.repeat(32);
    expect(INSTANCE_PATTERN.test(instance)).toBe(true);
    const rotate = `${AGENT_UNIT_PREFIX}${instance}-audit-rotate`;
    x.enableUnit(rotate);
    x.enableUnit(`${rotate}.timer`);
    expect(calls.map(c => c.argv.at(-1))).toEqual([`${rotate}.service`, `${rotate}.timer`]);
  });

  // Review v2 #1: the one answer a resumed reload rests on — systemd's `yes` (its file changed since it
  // was loaded) is true; `no`, empty, or a failed show is false.
  test('unitState.needsReload: NeedDaemonReload=yes is true; no, nothing, a failed show is false', () => {
    const answering = (stdout: string, code = 0) => {
      const { spawner } = recording(argv => (argv.includes('show') ? { code, stdout, stderr: '' } : { code: 0, stdout: '', stderr: '' }));
      return provisionExec(spawner, probeOf({}), '/nonexistent/dd_extract_base').unitState('dedalo-publication-host-drill');
    };
    expect(answering('yes\n')).toEqual({ enabled: true, active: true, needsReload: true });
    expect(answering('no\n').needsReload).toBe(false);
    expect(answering('').needsReload).toBe(false);
    expect(answering('', 1).needsReload).toBe(false);
  });

  test('an EL FPM install is a real file too; EL has no a2enmod', () => {
    const { spawner, calls } = recording();
    const x = initExec(spawner, EL);
    x.fpmDump('/usr/sbin/php-fpm');
    expect(calls.map(c => c.argv)).toEqual([['/usr/sbin/php-fpm', '-tt']]);
    expect(() => x.enableApacheModules(['proxy_fcgi'])).toThrow(/Debian family only/);
    expect(() => x.disableApacheModules(['proxy_fcgi'])).toThrow(/Debian family only/);
    expect(calls).toHaveLength(1);
  });
});

describe("the agent's socket group on one machine (owner decision 2026-11-29)", () => {
  /** This install's own accounts: never added to a socket group (review 2026-11-29). */
  const OURS = ['test_agent', 'test_v1', 'test_v2'];
  test('groupadd and usermod by absolute path; the unit restart resets a failed unit first, on the job timeout', () => {
    const { spawner, calls } = recording();
    const x = initExec(spawner, DEBIAN);
    x.engineGroupCreate('ded_museo_pubagent');
    x.engineGroupJoin('ded_museo_pubagent', 'ded_museo', ['test_agent', 'test_v2']);
    x.restartWorkUnit('dedalo-ts');
    x.restartWorkUnit('dedalo-ts@museo');
    expect(calls.map(c => c.argv)).toEqual([
      ['/usr/sbin/groupadd', '--system', 'ded_museo_pubagent'],
      ['/usr/sbin/usermod', '-aG', 'ded_museo_pubagent', 'ded_museo'],
      ['systemctl', 'reset-failed', 'dedalo-ts.service'],
      ['systemctl', 'restart', 'dedalo-ts.service'],
      ['systemctl', 'reset-failed', 'dedalo-ts@museo.service'],
      ['systemctl', 'restart', 'dedalo-ts@museo.service'],
    ]);
    expect(calls.map(c => c.options.timeoutMs)).toEqual([COMMAND_TIMEOUT_MS, COMMAND_TIMEOUT_MS, COMMAND_TIMEOUT_MS, UNIT_JOB_TIMEOUT_MS, COMMAND_TIMEOUT_MS, UNIT_JOB_TIMEOUT_MS]);
    for (const c of calls) expect(c.options.env).toEqual({ PATH: PROVISION_PATH, LC_ALL: 'C' });
  });

  test('only a dedicated group is created; only an account into ITS OWN dedicated group; never root, never another group', () => {
    const { spawner, calls } = recording();
    const x = initExec(spawner, DEBIAN);
    for (const group of ['ded_museo', 'www-data', 'sudo', '_pubagent', 'Bad_pubagent', 'a b_pubagent', '-x_pubagent']) {
      expect(() => x.engineGroupCreate(group), group).toThrow(/exec:/);
    }
    // The measured host: www-data must never be touched, and the account's own group never grown.
    expect(() => x.engineGroupJoin('ded_museo_pubagent', 'www-data', OURS)).toThrow(/joins only its own dedicated group/);
    expect(() => x.engineGroupJoin('ded_museo', 'ded_museo', OURS)).toThrow(/not a dedicated socket group/);
    expect(() => x.engineGroupJoin('sudo', 'ded_museo', OURS)).toThrow(/not a dedicated socket group/);
    expect(() => x.engineGroupJoin('other_pubagent', 'ded_museo', OURS)).toThrow(/joins only its own dedicated group/);
    expect(() => x.engineGroupJoin('root_pubagent', 'root', OURS)).toThrow(/root is never added/);
    expect(() => x.engineGroupJoin('ded_museo_pubagent', 'ded_museo -G sudo', OURS)).toThrow(/not a unix account name/);
    expect(calls).toEqual([]);
  });

  test("never one of this install's own accounts (agent, v1, v2), even into its own dedicated group; the list must be given (review 2026-11-29)", () => {
    const { spawner, calls } = recording();
    const x = initExec(spawner, DEBIAN);
    for (const account of OURS) {
      expect(() => x.engineGroupJoin(`${account}_pubagent`, account, OURS), account).toThrow(/one of this install's own accounts/);
    }
    expect(() => x.engineGroupJoin('ded_museo_pubagent', 'ded_museo', [])).toThrow(/install's own accounts are not named/);
    expect(() => x.engineGroupJoin('ded_museo_pubagent', 'ded_museo', ['bad name'])).toThrow(/exec:/);
    expect(calls).toEqual([]);
  });

  test('a long account name: the group is the shortened one (its start + a hash of the whole name), and only that one is admitted', () => {
    const { spawner, calls } = recording();
    const x = initExec(spawner, DEBIAN);
    const user = 'a_very_long_dedalo_account_name'; // 31 characters
    x.engineGroupJoin('a_very_long_deda_812d0f_pubagent', user, OURS);
    expect(() => x.engineGroupJoin(`${user}_pubagent`, user, OURS)).toThrow(/exec:/);
    // the plain cut, and the group of ANOTHER account with the same start: never this account's
    expect(() => x.engineGroupJoin('a_very_long_dedalo_acco_pubagent', user, OURS)).toThrow(/joins only its own dedicated group/);
    expect(() => x.engineGroupJoin('a_very_long_deda_dbb96b_pubagent', user, OURS)).toThrow(/joins only its own dedicated group/);
    expect(calls.map(c => c.argv)).toEqual([['/usr/sbin/usermod', '-aG', 'a_very_long_deda_812d0f_pubagent', user]]);
  });

  test('only a Dédalo work-system unit is restarted', () => {
    const { spawner, calls } = recording();
    const x = initExec(spawner, DEBIAN);
    for (const unit of ['apache2', 'nginx', 'ssh', 'dedalo-ts.service', 'dedalo-ts@', 'dedalo-ts@a b', 'dedalo-tsx', 'dedalo-publication-host-test', '../dedalo-ts']) {
      expect(() => x.restartWorkUnit(unit), unit).toThrow(/exec:/);
    }
    expect(calls).toEqual([]);
  });
});

describe('pairAsEngine (spec §6 B5)', () => {
  test("setsid and runuser are absolute: the child's PATH has no sbin, so runuser by name is exit 127", () => {
    const { spawner, calls } = recording();
    initExec(spawner, DEBIAN).pairAsEngine(invocation({ dryRun: true }));
    const [setsid, , runuser] = calls[0]?.argv ?? [];
    for (const program of [setsid, runuser]) expect(program).toMatch(/^\//);
    // The outcome the absolute path guards: by name, runuser is not on the child's PATH.
    expect(PAIR_CHILD_PATH.split(':').some(dir => dir.endsWith('sbin'))).toBe(false);
    expect(runuser).toBe('/usr/sbin/runuser');
  });
  test('setsid first, the token on stdin and never in argv or env, the allowlisted env, cwd = checkout, 120 s', () => {
    const { spawner, calls } = recording();
    initExec(spawner, DEBIAN).pairAsEngine(invocation({ dryRun: true }));
    const call = calls[0];
    expect(call?.argv).toEqual([
      '/usr/bin/setsid',
      '--wait',
      '/usr/sbin/runuser',
      '-u',
      'dedalo',
      '--',
      '/home/dedalo/.bun/bin/bun',
      '--no-install',
      `/home/dedalo/master_dedalo/${PAIR_SCRIPT}`,
      'add',
      'test',
      '--fragment',
      '/etc/dedalo_publication_host/test/engine.env.fragment',
      '--token-stdin',
      '--dry-run',
    ]);
    expect(call?.options.cwd).toBe('/home/dedalo/master_dedalo');
    expect(call?.options.timeoutMs).toBe(PAIR_TIMEOUT_MS);
    expect(new TextDecoder().decode(call?.options.input)).toBe(TOKEN);
    expect(call?.options.env).toEqual(invocation().env);
    expect(JSON.stringify(call?.argv)).not.toContain(TOKEN);
    expect(JSON.stringify(call?.options.env)).not.toContain(TOKEN);
    expect(Object.keys(call?.options.env ?? {})).not.toContain('NODE_ENV');
    calls.length = 0;
    initExec(spawner, DEBIAN).pairAsEngine(invocation({ verb: 'replace' }));
    expect(calls[0]?.argv.slice(9)).toEqual([
      'replace',
      'test',
      '--fragment',
      '/etc/dedalo_publication_host/test/engine.env.fragment',
      '--token-stdin',
    ]);
  });

  test('its stdin is delivered to a real child (a stub echoes the byte count)', () => {
    const counted = provisionSpawner.run(['/bin/sh', '-c', 'wc -c'], {
      env: { PATH: '/usr/bin:/bin' },
      input: new TextEncoder().encode(TOKEN),
      timeoutMs: 10_000,
    });
    expect(counted.code).toBe(0);
    expect(counted.stdout.trim()).toBe(String(TOKEN.length));
  });

  test('every field is validated before anything spawns; a refusal never echoes the token', () => {
    const { spawner, calls } = recording();
    const x = initExec(spawner, DEBIAN);
    const refusals: [Partial<PairInvocation>, RegExp][] = [
      [{ user: 'root' }, /never runs as root/],
      [{ user: 'Bad User' }, /unix account name/],
      [{ bun: 'bun' }, /clean absolute path/],
      [{ checkout: '/home/../etc' }, /clean absolute path/],
      [{ fragment: 'x' }, /clean absolute path/],
      [{ verb: 'remove' as 'add' }, /not add or replace/],
      [{ name: 'pairing_x' }, /pair name/],
      [{ name: 'X' }, /pair name/],
      [{ env: { NODE_ENV: 'production' } }, /may not reach the pairing child/],
      [{ env: { LD_PRELOAD: '/tmp/x.so' } }, /may not reach the pairing child/],
      [{ env: { DEDALO_X: 'a\nb' } }, /NUL or a newline/],
      [{ env: { HOME: 'a\0b' } }, /NUL or a newline/],
      [{ token: 'short' }, /not a service token/],
      [{ token: `${TOKEN}\n` }, /not a service token/],
    ];
    for (const [overrides, pattern] of refusals) {
      let message = '';
      try {
        x.pairAsEngine(invocation(overrides));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(pattern);
      expect(message).not.toContain(TOKEN);
    }
    expect(calls).toEqual([]);
  });
});

test('every other validator refuses its bad inputs before anything spawns', () => {
  const { spawner, calls } = recording();
  const x = initExec(
    spawner,
    probeOf(
      { '/etc/debian_version': FILE, '/usr/sbin/php-fpm8.2': { type: 'symlink', uid: 0, mode: 0o777 } },
      { '/usr/bin/php': '/usr/local/bin/php', '/usr/bin/php9': '/opt/remi/php841/root/usr/bin/php' },
    ),
  );
  expect(() => x.passwdLookup('a;b')).toThrow(/unix account name/);
  expect(() => x.groupLookup('-x')).toThrow(/unix account name/);
  expect(() => x.unitShow('x.service')).toThrow(/bare unit name/);
  expect(() => x.unitShow('-p')).toThrow(/bare unit name/);
  expect(() => x.apacheVhosts('/usr/sbin/apachectl')).toThrow(/not an apache dump binary/);
  expect(() => x.apacheModules('/usr/sbin/nginx')).toThrow(/not an apache dump binary/);
  expect(() => x.fpmDump('/opt/remi/php841/root/usr/sbin/php-fpm')).toThrow(/not a PHP-FPM binary/); // a Remi path with three digits
  expect(() => x.fpmDump('/usr/sbin/php-fpm8.2')).toThrow(/not a real file/);
  expect(() => x.phpVersion('/usr/bin/php')).toThrow(/does not resolve to a PHP CLI/);
  expect(() => x.phpVersion('/usr/bin/php9')).toThrow(/does not resolve to a PHP CLI/);
  expect(() => x.phpVersion('/usr/bin/php8.2')).toThrow(/does not resolve to a PHP CLI/); // unresolvable
  expect(() => x.groupAdd('Root')).toThrow(/unix account name/);
  expect(() => x.userAddOwnGroup('x', '/bin/sh')).toThrow(/not a nologin shell/);
  expect(() => x.userAddInGroup('x', 'g;h', '/usr/sbin/nologin')).toThrow(/unix account name/);
  expect(() => x.enableApacheModules([])).toThrow(/no Apache module/);
  expect(() => x.enableApacheModules(['php8.2'])).toThrow(/not one of the modules/);
  expect(() => x.enableApacheModules(['ssl', 'ssl'])).toThrow(/named twice/);
  expect(() => x.unzipBun('rel.zip', 'bun-linux-x64', '/x')).toThrow(/clean absolute path/);
  expect(() => x.unzipBun('/a.zip', 'bun-darwin-aarch64', '/x')).toThrow(/not a Bun asset/);
  expect(() => x.unzipBun('/a.zip', 'bun-linux-x64', '/x/../y')).toThrow(/clean absolute path/);
  expect(() => x.bunVersion('bun')).toThrow(/clean absolute path/);
  expect(() => x.setsebool('httpd_graceful_shutdown', true)).toThrow(/read, never written/);
  expect(() => x.setsebool('allow_execmem', true)).toThrow(/not one of the SELinux booleans/);
  expect(() => x.setsebool('httpd_use_nfs', 'on' as unknown as boolean)).toThrow(/on or off/);
  expect(() => x.webVersion('/usr/sbin/apachectl')).toThrow(/not a web server binary/);
  expect(calls).toEqual([]);
});

/**
 * The CI image (ci/Dockerfile, "exec seam") replaces /usr/bin/systemctl with a DISPATCHER that
 * runs <seam dir>/systemctl when armed and otherwise fails, and diverts the real binary to
 * /usr/bin/systemctl.distrib. There, the real read-only run arms the seam with an exec of the
 * real binary for the one call (the argv still travels the agent's own PATH lookup to
 * /usr/bin/systemctl), and disarms it after. A seam someone else armed is refused, not reused.
 * On any other Linux, `systemctl` is the real program and nothing is armed.
 */
const SEAM_MARKER = 'DEDALO CI EXEC SEAM DISPATCHER';
const SEAM_SYSTEMCTL = '/opt/dedalo-ci/exec-seam/systemctl';
function withRealSystemctl<T>(run: () => T): T {
  const dispatcher = existsSync('/usr/bin/systemctl') ? readFileSync('/usr/bin/systemctl', 'utf8') : '';
  if (!dispatcher.includes(SEAM_MARKER)) return run();
  if (existsSync(SEAM_SYSTEMCTL)) throw new Error(`${SEAM_SYSTEMCTL} is already armed by someone else`);
  writeFileSync(SEAM_SYSTEMCTL, '#!/bin/sh\nexec /usr/bin/systemctl.distrib "$@"\n', { mode: 0o755 });
  try {
    return run();
  } finally {
    rmSync(SEAM_SYSTEMCTL, { force: true });
  }
}

describe('real read-only runs (Linux; RED there when a tool is missing)', () => {
  const linux = process.platform === 'linux';
  test.skipIf(!linux)('uname, getent and systemctl --version answer', () => {
    const x = initExec();
    expect(x.unameMachine().stdout.trim()).toMatch(/^(x86_64|aarch64)$/);
    expect(x.passwdLookup('root').stdout).toStartWith('root:');
    expect(x.passwdLookup('dedalo-no-such-user').code).toBe(2);
    expect(withRealSystemctl(() => provisionExec().systemdVersion()).stdout).toMatch(/^systemd \d+/);
  });

  test.skipIf(!linux)('a setsid --wait child has no controlling terminal (tty_nr 0)', () => {
    const stat = provisionSpawner.run(['setsid', '--wait', 'sh', '-c', 'cat /proc/self/stat'], {
      env: { PATH: PROVISION_PATH },
      timeoutMs: 10_000,
    });
    expect(stat.code).toBe(0);
    // Field 7 (tty_nr), after the parenthesised comm.
    const afterComm = stat.stdout.slice(stat.stdout.lastIndexOf(')') + 2).split(' ');
    expect(afterComm[4]).toBe('0');
  });

  test('a timed-out child is killed and answers 124', () => {
    const slow = provisionSpawner.run(['/bin/sh', '-c', 'sleep 5'], { env: { PATH: '/usr/bin:/bin' }, timeoutMs: 200 });
    expect(slow.code).toBe(124);
    expect(slow.stderr).toContain('timed out');
  });

  test('a missing binary is 127', () => {
    expect(provisionSpawner.run(['/nonexistent/dedalo-no-such-binary'], { env: {} }).code).toBe(127);
  });
});

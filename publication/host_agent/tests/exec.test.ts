import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { config } from '../src/config';
import { ConflictError, HostActionFailedError, ValidationError } from '../src/errors';
import { parseAccessLists } from '../src/media/web_access';
import {
  CHILD_PATH,
  GETFACL,
  type Exec,
  type ExecResult,
  type SpawnOptions,
  type Spawner,
  SCRATCH_LINK,
  SUDO,
  SYSTEMCTL,
  RENDERER_NGINX_BIN,
  WEB_CONFIGTEST_CANDIDATES,
  createExec,
  rendererExec,
  fapolicydExec,
  FAGENRULES,
  FAPOLICYD_CLI,
  PROVISION_PATH,
  FAPOLICYD_COMMAND_TIMEOUT_MS,
  exec,
  execOverrideAllowed,
  setExecForTests,
  ID_BIN,
  scratchBandOfPort,
  v2ScratchUnit,
} from '../src/exec';
import { FAPOLICYD_PROBE_TIMEOUT_MS } from '../src/provision/exec_contract';
import { V2_SCRATCH_TEMPLATE_SUFFIX } from '../src/provision/layout';
import { v2ScratchBand } from '../src/provision/render/unit_v2';
import { freshScratch } from './fixtures/instance';

const PACKAGE_DIR = join(import.meta.dir, '..');
const SRC = join(PACKAGE_DIR, 'src');

/** Files under src/ allowed to start a process, each with its reason. */
const SPAWNERS: Record<string, string> = {
  'exec.ts': 'the one spawner: named commands, fixed argv, fixed env',
};

const SPAWN_PATTERNS: readonly RegExp[] = [
  /\bBun\s*(\?\.|\.)\s*(spawn(Sync)?\b|\$)/,
  /\bspawnSync\b/,
  /\bspawn_sync\b/,
  /child_process/,
  // Every way to reach the 'bun' module's spawning exports without spelling `Bun.spawn`.
  /import\s+(type\s+)?\{[^}]*\b(spawn|spawnSync)\b[^}]*\}\s*from\s*['"`]bun['"`]/,
  /import\s*\{[^}]*\$[^}]*\}\s*from\s*['"`]bun['"`]/,
  /import\s*\*\s*as\s*[\w$]+\s*from\s*['"`]bun['"`]/,
  /import\s+[\w$]+\s*(,\s*\{[^}]*\})?\s*from\s*['"`]bun['"`]/,
  /\bimport\s*\(\s*['"`]bun['"`]\s*\)/,
  /\brequire\s*\(\s*['"`]bun['"`]\s*\)/,
  // Aliasing the global: computed access, `= Bun`, passing it, destructuring it off the global.
  /\bBun\s*(\?\.)?\s*\[/,
  /[=(,]\s*(globalThis\s*(\?\.|\.)\s*)?Bun\s*[;,)\]}\n]/,
  /[=(,]\s*(globalThis\s*(\?\.|\.)\s*)?Bun\s*$/m,
  /\[\s*['"`]Bun['"`]\s*\]/,
  /\{[^}]*\bBun\b[^}]*\}\s*=/,
];

/** Ways to start a process outside exec.ts — every one must trip the gate. */
const SPAWN_BYPASSES = [
  "Bun.spawn(['/bin/sh', '-c', 'id']);",
  "Bun.spawnSync(['id']);",
  "Bun?.spawn(['id']);",
  'await Bun.$`id`;',
  "import { spawn } from 'bun';\nspawn(['/bin/sh', '-c', 'id']);",
  "import { spawn as s } from 'bun';",
  "import { spawnSync } from 'bun';",
  "import { $ } from 'bun';",
  "import { file, spawn } from \"bun\";",
  "import * as B from 'bun';\nB.spawn(['id']);",
  "import B from 'bun';",
  "const B = await import('bun');",
  "const B = require('bun');",
  "import { spawn } from 'node:child_process';",
  "const cp = require('child_process');",
  "const s = Bun['spawn'];",
  "const s = Bun?.['spawn'];",
  'const b = Bun;',
  'const b = Bun\nb.spawn([])',
  'const { spawn } = Bun;',
  'const b = globalThis.Bun;',
  "const b = globalThis['Bun'];",
  'const { Bun: b } = globalThis;',
  'const { Bun } = globalThis;',
  'run(Bun);',
  "const e = Reflect.get(Bun, 'spawn');",
  'const e = Object.entries(Bun);',
];

/** What other modules legitimately do — none may match. */
const SPAWN_INNOCENT = [
  'const f = Bun.file(path);',
  "const h = new Bun.CryptoHasher('sha256');",
  'const server = Bun.serve(options);',
  "import type { ServeOptions } from 'bun';",
  "import { describe } from 'bun:test';",
  '// (Bun types unix and host:port shapes apart)',
  '// a spawn that throws is a failed step',
  "const m = await import('./exec');",
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

describe('the spawner tripwire', () => {
  test('no src/ file but the named spawners starts a process', () => {
    const offenders = sourceFiles(SRC)
      .map(file => relative(SRC, file))
      .filter(file => !(file in SPAWNERS))
      .filter(file => SPAWN_PATTERNS.some(p => p.test(readFileSync(join(SRC, file), 'utf8'))));
    expect(offenders).toEqual([]);
  });

  test.each(SPAWN_BYPASSES)('the gate catches %p', snippet => {
    expect(SPAWN_PATTERNS.some(p => p.test(snippet))).toBe(true);
  });

  test.each(SPAWN_INNOCENT)('the gate lets %p through', snippet => {
    expect(SPAWN_PATTERNS.some(p => p.test(snippet))).toBe(false);
  });

  test('the gate is not vacuous: it sees the spawn in exec.ts', () => {
    const body = readFileSync(join(SRC, 'exec.ts'), 'utf8');
    expect(SPAWN_PATTERNS.some(p => p.test(body))).toBe(true);
  });

  test('importing exec.ts does not resolve the agent configuration', async () => {
    // No NODE_ENV, no env file: resolving src/config.ts here would exit 1.
    const child = Bun.spawn([process.execPath, '-e', `await import(${JSON.stringify(join(SRC, 'exec.ts'))});`], {
      cwd: '/',
      env: { PATH: CHILD_PATH },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(await child.exited).toBe(0);
  });
});

interface Recorded {
  argv: readonly string[];
  options: SpawnOptions;
}

/** Records every argv; `fail` names argv[1] verbs that exit 1 (a polkit/systemd refusal). */
function recordingSpawner(fail: readonly string[] = []): { spawner: Spawner; calls: Recorded[] } {
  const calls: Recorded[] = [];
  return {
    calls,
    spawner: {
      async run(argv, options) {
        calls.push({ argv, options });
        const refused = fail.includes(argv[1] as string);
        const result: ExecResult = { code: refused ? 1 : 0, stdout: '', stderr: refused ? 'Access denied\nmore' : '' };
        return result;
      },
    },
  };
}

const STAGED = 'stage-a1b2c3';
const COMMITTED = '7.0.3_a1b2c3d';
/** v2.port 3199: its scratch band is 3200-3203 (render/unit_v2.ts v2ScratchBand). */
const BAND_HEALTH_URL = 'http://127.0.0.1:3199/health';

/** A state root with a staged v2 extraction and a committed release, under a fresh scratch corner. */
async function stateTree(name: string): Promise<string> {
  const root = await freshScratch(name);
  for (const dir of [
    `publication_api/v2/staging/${STAGED}`,
    `publication_api/v2/releases/${COMMITTED}`,
    'publication_api/v2/shared',
    'publication_api/v1',
    'rules',
    'audit',
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  return root;
}

test('RCY-104: the scratch band exec.ts enforces is the band polkit and the template unit render, on EVERY port', () => {
  // exec.ts restates render/unit_v2.ts v2ScratchBand (it may not value-import it: root closures).
  const drift: number[] = [];
  for (let port = 1; port <= 65535; port += 1) {
    const a = scratchBandOfPort(port);
    const b = v2ScratchBand(port);
    if (a.first !== b.first || a.last !== b.last) drift.push(port);
  }
  expect(drift).toEqual([]);
});

describe('the named commands', () => {
  test('a media backend (MEDIA_WEB_CONFIG): the configtest is the backend httpd on ITS configuration, the reload its unit', async () => {
    const { spawner, calls } = recordingSpawner();
    const cfg = {
      ...config,
      WEB_SERVER: 'apache' as const,
      WEB_UNIT: 'dedalo-web@museo',
      WEB_CONFIGTEST_BIN: '/usr/sbin/apache2',
      MEDIA_WEB_CONFIG: '/etc/apache2/dedalo/museo/backend.conf',
    };
    const x = createExec(cfg, spawner);
    await x.webConfigtest();
    await x.webReload();
    expect(calls.map(c => c.argv)).toEqual([
      [SUDO, '-n', '/usr/sbin/apache2', '-t', '-f', '/etc/apache2/dedalo/museo/backend.conf'],
      [SYSTEMCTL, 'reload', 'dedalo-web@museo'],
    ]);
    // a site configtest binary is not a backend httpd: refused before anything runs
    expect(() => createExec({ ...cfg, WEB_CONFIGTEST_BIN: '/usr/sbin/apache2ctl' }, spawner).webConfigtest()).toThrow('is not a backend httpd');
  });

  test('argv is fixed per command, argv[0] is always absolute, and the env is the fixed child env', async () => {
    const { spawner, calls } = recordingSpawner();
    const root = await stateTree('ex_argv');
    const php = join(root, 'publication_api', 'v1', 'index.php');
    writeFileSync(php, '<?php\n');
    const cfg = { ...config, STATE_ROOT: root, WEB_SERVER: 'nginx' as const, WEB_UNIT: 'nginx', WEB_CONFIGTEST_BIN: '/usr/sbin/nginx', V2_UNIT: 'dedalo-v2-test', PHP_BIN: '/usr/bin/php' };
    const x = createExec(cfg, spawner);
    await x.webConfigtest();
    await x.webReload();
    await x.v2Restart();
    await x.phpLint(php);
    expect(calls.map(c => c.argv)).toEqual([
      [SUDO, '-n', '/usr/sbin/nginx', '-t'],
      [SYSTEMCTL, 'reload', 'nginx'],
      [SYSTEMCTL, 'restart', 'dedalo-v2-test'],
      ['/usr/bin/php', '-l', realpathSync(php)],
    ]);
    // No PATH lookup ever: every program is named by an absolute path (the sudoers rule and
    // Task 11's container stand-ins depend on exactly these paths).
    for (const c of calls) expect(isAbsolute(c.argv[0] as string)).toBe(true);
    for (const c of calls) expect(c.options.env).toEqual({ PATH: CHILD_PATH, LANG: 'C' });
    expect([SUDO, SYSTEMCTL, WEB_CONFIGTEST_CANDIDATES]).toEqual([
      '/usr/bin/sudo',
      '/usr/bin/systemctl',
      { apache: ['/usr/sbin/apache2ctl', '/usr/sbin/apachectl'], nginx: ['/usr/sbin/nginx'] },
    ]);
  });

  // C10: the media probe's access-list reader — the media root's chain only, no route path.
  test('mediaAccessLists: getfacl --absolute-names --numeric on the media root chain only; any other path refused, nothing run', async () => {
    const { spawner, calls } = recordingSpawner();
    const root = await stateTree('ex_getfacl');
    const media = join(root, 'media');
    mkdirSync(media);
    const real = realpathSync(media);
    const x = createExec({ ...config, MEDIA_MODE: 'shared' as const, MEDIA_ROOT: media }, spawner);
    for (const outside of ['/etc', `${real}/image`, `${real}/../etc`, 'relative']) {
      await expect(x.mediaAccessLists(['/', outside])).rejects.toThrow("it is not a directory of the media root's chain");
    }
    await expect(x.mediaAccessLists([])).rejects.toThrow('no path');
    await expect(createExec({ ...config, MEDIA_MODE: 'none' as const }, spawner).mediaAccessLists(['/'])).rejects.toThrow('no media root');
    expect(calls).toEqual([]);
    expect(GETFACL).toBe('/usr/bin/getfacl');
  });

  // review2 #2: both branches hermetic (the existence of getfacl injected), every tier runs them.
  test('mediaAccessLists with getfacl installed: exactly its argv and env, the chain passed whole (hermetic)', async () => {
    const { spawner, calls } = recordingSpawner();
    const media = join(await stateTree('ex_getfacl_on'), 'media');
    mkdirSync(media);
    const real = realpathSync(media);
    const x = createExec({ ...config, MEDIA_MODE: 'shared' as const, MEDIA_ROOT: media }, spawner, path => path === GETFACL);
    const chain = ['/', real, `${real}/.publication/pub`];
    expect(await x.mediaAccessLists(chain)).not.toBeNull();
    expect(calls.map(c => c.argv)).toEqual([[GETFACL, '--absolute-names', '--numeric', '--', ...chain]]);
    expect(calls[0]?.options.env).toEqual({ PATH: CHILD_PATH, LANG: 'C' });
  });

  test('mediaAccessLists without getfacl (no acl package): null, nothing run (hermetic)', async () => {
    const { spawner, calls } = recordingSpawner();
    const media = join(await stateTree('ex_getfacl_off'), 'media');
    mkdirSync(media);
    const x = createExec({ ...config, MEDIA_MODE: 'shared' as const, MEDIA_ROOT: media }, spawner, () => false);
    expect([await x.mediaAccessLists(['/']), calls]).toEqual([null, []]);
  });

  // The REAL getfacl: REQUIRED on Linux (owner ruling 2026-12-06 #3: ci/Dockerfile installs acl),
  // a missing binary is red, never a skip. Skipped only off Linux (the macOS desk has no getfacl).
  test.if(process.platform === 'linux')('mediaAccessLists runs the REAL getfacl and its output parses for every level (Linux: the acl package is required)', async () => {
    expect(existsSync(GETFACL), `${GETFACL} missing: the acl package is required on Linux (ci/Dockerfile)`).toBe(true);
    const media = join(await stateTree('ex_getfacl_real'), 'media');
    mkdirSync(media);
    const real = realpathSync(media);
    const x = createExec({ ...config, MEDIA_MODE: 'shared' as const, MEDIA_ROOT: media });
    const answered = await x.mediaAccessLists(['/', real]);
    expect(answered?.code).toBe(0);
    expect([...parseAccessLists(answered?.stdout ?? '').keys()]).toEqual(['/', real]);
  });

  test('apache configtest runs the configured candidate: apache2ctl (Debian/Ubuntu) or apachectl (RHEL)', async () => {
    for (const bin of ['/usr/sbin/apache2ctl', '/usr/sbin/apachectl']) {
      const { spawner, calls } = recordingSpawner();
      await createExec({ ...config, WEB_SERVER: 'apache', WEB_CONFIGTEST_BIN: bin }, spawner).webConfigtest();
      expect(calls[0]!.argv).toEqual([SUDO, '-n', bin, '-t']);
    }
  });

  test('a configtest binary outside the closed list is refused before spawning', () => {
    for (const [server, bin] of [['apache', '/usr/sbin/nginx'], ['nginx', '/usr/sbin/apache2ctl'], ['apache', '/opt/evil/apachectl']] as const) {
      const { spawner, calls } = recordingSpawner();
      expect(() => createExec({ ...config, WEB_SERVER: server, WEB_CONFIGTEST_BIN: bin }, spawner).webConfigtest()).toThrow(
        /is not a (apache|nginx) configtest binary/,
      );
      expect(calls).toEqual([]);
    }
  });

  test('phpLint refuses a file outside STATE_ROOT, or a missing one, before spawning', async () => {
    const { spawner, calls } = recordingSpawner();
    const root = await stateTree('ex_php');
    const x = createExec({ ...config, STATE_ROOT: root }, spawner);
    await expect(x.phpLint('/etc/hosts')).rejects.toBeInstanceOf(ValidationError);
    await expect(x.phpLint(join(root, 'missing.php'))).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });

  test('v2ScratchBoot: only a directory directly under v2/releases, a port of the scratch band, v2.env present — refused before anything runs', async () => {
    const { spawner, calls } = recordingSpawner();
    const root = await stateTree('ex_v2');
    const v2 = join(root, 'publication_api', 'v2');
    const committed = join(v2, 'releases', COMMITTED);
    const x = createExec({ ...config, STATE_ROOT: root, V2_HEALTH_URL: BAND_HEALTH_URL }, spawner);

    await expect(x.v2ScratchBoot(committed, 3200)).rejects.toBeInstanceOf(ConflictError); // no v2.env yet
    writeFileSync(join(v2, 'shared', 'v2.env'), 'DB_NAME="web_test"\nPORT="9"\n');
    await expect(x.v2ScratchBoot(committed, 80)).rejects.toBeInstanceOf(ValidationError);
    await expect(x.v2ScratchBoot(committed, 70000)).rejects.toBeInstanceOf(ValidationError);
    // RCY-104: only this instance's band (v2.port 3199 → 3200-3203): never v2's own port, never
    // a port past the band (a sibling's v2.port could be anywhere else on loopback).
    for (const port of [3199, 3204, 1024, 41234]) await expect(x.v2ScratchBoot(committed, port)).rejects.toThrow(/scratch band 3200-3203/);
    // staging/ is agent-only (Task 8 MODES): a STAGED tree is never scratch-booted, only a
    // committed releases/<id> (Task 7 boots it before the sha record and the promote)
    await expect(x.v2ScratchBoot(join(v2, 'staging', STAGED), 3200)).rejects.toBeInstanceOf(ValidationError);
    await expect(x.v2ScratchBoot(join(v2, 'releases'), 3200)).rejects.toBeInstanceOf(ValidationError);
    await expect(x.v2ScratchBoot(join(root, 'rules'), 3200)).rejects.toBeInstanceOf(ValidationError);
    await expect(x.v2ScratchBoot('/tmp', 3200)).rejects.toBeInstanceOf(ValidationError);
    writeFileSync(join(v2, 'releases', 'loose_file'), '');
    await expect(x.v2ScratchBoot(join(v2, 'releases', 'loose_file'), 3200)).rejects.toBeInstanceOf(ValidationError);
    // a link under releases/ resolves elsewhere: refused by realpath
    symlinkSync(join(v2, 'staging', STAGED), join(v2, 'releases', '7.0.4_bbbbbbb'));
    await expect(x.v2ScratchBoot(join(v2, 'releases', '7.0.4_bbbbbbb'), 3200)).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });

  test('RCX-267 v2ScratchStopOrphans: lists this instance\'s scratch units (unprivileged), stops exactly its BAND\'s, reports the rest untouched', async () => {
    // config's V2_HEALTH_URL is port 3100: its band is 3101-3104 (the only ports polkit grants;
    // the sweep held to the RENDERED rule: tests/scratch_sweep_grant.test.ts).
    const calls: string[][] = [];
    const listing = [
      'dedalo-v2-test-scratch@3101.service loaded active running Dédalo v2 scratch',
      'dedalo-v2-test-scratch@3104.service loaded failed failed Dédalo v2 scratch',
      'dedalo-v2-test-scratch@3200.service loaded active running past the band',
      'dedalo-v2-test-scratch@41234.service loaded failed failed a pre-band ephemeral port',
      'dedalo-v2-other-scratch@3102.service loaded active running another instance',
      'dedalo-v2-test-scratch@x.service loaded active running not a port',
      'dedalo-v2-test-scratch@03102.service loaded active running a leading zero',
      '',
    ].join('\n');
    const spawner = {
      async run(argv: readonly string[]) {
        calls.push([...argv]);
        return { code: 0, stdout: argv[1] === 'list-units' ? listing : '', stderr: '' };
      },
    };
    const x = createExec({ ...config, V2_UNIT: 'dedalo-v2-test' }, spawner);
    expect(await x.v2ScratchStopOrphans()).toEqual({
      stopped: ['dedalo-v2-test-scratch@3101.service', 'dedalo-v2-test-scratch@3104.service'],
      outOfBand: ['dedalo-v2-test-scratch@3200.service', 'dedalo-v2-test-scratch@41234.service'],
    });
    expect(calls).toEqual([
      [SYSTEMCTL, 'list-units', '--all', '--plain', '--no-legend', 'dedalo-v2-test-scratch@*.service'],
      [SYSTEMCTL, 'stop', 'dedalo-v2-test-scratch@3101.service'],
      [SYSTEMCTL, 'stop', 'dedalo-v2-test-scratch@3104.service'],
    ]);
    const failing = createExec({ ...config, V2_UNIT: 'dedalo-v2-test' }, {
      async run(argv: readonly string[]) {
        return argv[1] === 'list-units' ? { code: 0, stdout: listing, stderr: '' } : { code: 1, stdout: '', stderr: 'denied' };
      },
    });
    await expect(failing.v2ScratchStopOrphans()).rejects.toThrow(/scratch/);
    // a listing that names only units outside the band stops nothing and refuses nothing
    const strays = createExec({ ...config, V2_UNIT: 'dedalo-v2-test' }, {
      async run(argv: readonly string[]) {
        if (argv[1] !== 'list-units') throw new Error('a stop outside the band was asked');
        return { code: 0, stdout: 'dedalo-v2-test-scratch@41234.service loaded failed failed x\n', stderr: '' };
      },
    });
    expect(await strays.v2ScratchStopOrphans()).toEqual({ stopped: [], outOfBand: ['dedalo-v2-test-scratch@41234.service'] });
  });

  test('v2ScratchBoot STARTS THE TEMPLATE UNIT (v2 user, polkit), never release code as the agent', async () => {
    const { spawner, calls } = recordingSpawner();
    const root = await stateTree('ex_v2_unit');
    const v2 = join(root, 'publication_api', 'v2');
    const committed = join(v2, 'releases', COMMITTED);
    writeFileSync(join(v2, 'shared', 'v2.env'), 'DB_NAME="web_test"\n');
    const cfg = { ...config, STATE_ROOT: root, V2_UNIT: 'dedalo-v2-test', V2_HEALTH_URL: BAND_HEALTH_URL };
    const x = createExec(cfg, spawner);

    const scratch = await x.v2ScratchBoot(committed, 3200);
    const unit = 'dedalo-v2-test-scratch@3200.service';
    expect(scratch.unit).toBe(unit);
    // the unit's WorkingDirectory is <v2>/scratch: repointed at the release under test
    expect(readlinkSync(join(v2, SCRATCH_LINK))).toBe(realpathSync(committed));
    await scratch.stop();
    await scratch.stop(); // idempotent: one systemctl stop
    expect(calls).toEqual([
      { argv: [SYSTEMCTL, 'start', unit], options: { env: { PATH: CHILD_PATH, LANG: 'C' } } },
      { argv: [SYSTEMCTL, 'stop', unit], options: { env: { PATH: CHILD_PATH, LANG: 'C' } } },
    ]);
    // a second boot repoints the same link (atomic rename over it, no leftover .next)
    mkdirSync(join(v2, 'releases', '7.0.4_ccccccc'));
    await x.v2ScratchBoot(join(v2, 'releases', '7.0.4_ccccccc'), 3201);
    expect(readlinkSync(join(v2, SCRATCH_LINK))).toBe(realpathSync(join(v2, 'releases', '7.0.4_ccccccc')));
    expect(readdirSync(v2).sort()).toEqual(['releases', 'scratch', 'shared', 'staging']);
    // THE INVARIANT (spec §2.5): no named command ever runs Bun — pushed code runs only
    // under the v2 user's unit, never as a child holding the agent's grants, key and bearer.
    // The agent config has no Bun path to run (no BUN_BIN key), and no argv names one.
    expect(Object.keys(config)).not.toContain('BUN_BIN');
    for (const c of calls) {
      expect(c.argv.some(arg => /(^|\/)bun$/.test(arg) || arg === process.execPath)).toBe(false);
      expect(c.options.cwd).toBeUndefined();
    }
    // the name is the one the polkit rule's regex grants (render/polkit.ts)
    expect(v2ScratchUnit('dedalo-v2-test', 3200)).toBe(`dedalo-v2-test${V2_SCRATCH_TEMPLATE_SUFFIX}3200.service`);
  });

  test("RCY-104 v2PortOwnership: the unit's User= resolved to a uid (unprivileged), every LISTEN socket's uid on the port; only our v2 units", async () => {
    const calls: string[][] = [];
    const answers: Record<string, ExecResult> = {
      show: { code: 0, stdout: 'dedalo-api-v2\n', stderr: '' },
      id: { code: 0, stdout: '1001\n', stderr: '' },
    };
    const spawner = {
      async run(argv: readonly string[]) {
        calls.push([...argv]);
        return argv[0] === ID_BIN ? answers.id! : argv[1] === 'show' ? answers.show! : { code: 1, stdout: '', stderr: 'no' };
      },
    };
    const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
    const tcp = [
      header,
      '   0: 0100007F:0C7F 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 11 1 0 100 0 0 10 0',
      '   1: 0100007F:0C7F 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1002        0 12 1 0 20 4 30 10 -1',
      '   2: 0100007F:0C80 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1003        0 13 1 0 100 0 0 10 0',
      '',
    ].join('\n');
    const tcp6 = [header, '   0: 00000000000000000000000000000000:0C7F 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1777        0 14 1 0 100 0 0 10 0'].join('\n');
    const proc: Record<string, string> = { '/proc/net/tcp': tcp, '/proc/net/tcp6': tcp6 };
    const cfg = { ...config, V2_UNIT: 'dedalo-v2-test', V2_HEALTH_URL: BAND_HEALTH_URL };
    const x = createExec(cfg, spawner, existsSync, path => proc[path] ?? null);

    // The established connection is not a listener; the dual-stack [::]:3199 squatter is.
    expect(await x.v2PortOwnership('dedalo-v2-test', 3199)).toEqual({ unitUid: 1001, listenerUids: [1001, 1777] });
    expect(calls).toEqual([
      [SYSTEMCTL, 'show', '--property=User', '--value', 'dedalo-v2-test'],
      [ID_BIN, '-u', 'dedalo-api-v2'],
    ]);
    expect(await x.v2PortOwnership('dedalo-v2-test-scratch@3200.service', 3200)).toEqual({ unitUid: 1001, listenerUids: [1003] });
    // Not ours (another unit, a scratch instance off the band, a bad port): refused before anything runs.
    calls.length = 0;
    for (const [unit, port] of [['sshd.service', 22], ['dedalo-v2-test-scratch@3300.service', 3300], ['dedalo-v2-other', 3199], ['dedalo-v2-test', 0]] as const) {
      await expect(x.v2PortOwnership(unit, port)).rejects.toBeInstanceOf(ValidationError);
    }
    expect(calls).toEqual([]);
    // No resolvable User= (an unknown unit answers an empty value) or a failed id: the uid is unknown, never guessed.
    answers.show = { code: 0, stdout: '\n', stderr: '' };
    expect((await x.v2PortOwnership('dedalo-v2-test', 3199)).unitUid).toBeNull();
    answers.show = { code: 0, stdout: 'dedalo-api-v2\n', stderr: '' };
    answers.id = { code: 1, stdout: '', stderr: 'no such user' };
    expect((await x.v2PortOwnership('dedalo-v2-test', 3199)).unitUid).toBeNull();
    // No /proc table readable: no listener is claimed.
    const blind = createExec(cfg, spawner, existsSync, () => null);
    expect((await blind.v2PortOwnership('dedalo-v2-test', 3199)).listenerUids).toEqual([]);
  });

  test('v2ScratchBoot: a refused start is a 503 scratch_start_failed (stop attempted); a refused stop is loud', async () => {
    const root = await stateTree('ex_v2_fail');
    const v2 = join(root, 'publication_api', 'v2');
    const committed = join(v2, 'releases', COMMITTED);
    writeFileSync(join(v2, 'shared', 'v2.env'), 'DB_NAME="web_test"\n');
    const cfg = { ...config, STATE_ROOT: root, V2_UNIT: 'dedalo-v2-test', V2_HEALTH_URL: BAND_HEALTH_URL };

    const startRefused = recordingSpawner(['start']);
    const error = await createExec(cfg, startRefused.spawner).v2ScratchBoot(committed, 3200).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HostActionFailedError);
    expect((error as HostActionFailedError).extensions).toEqual({ reason: 'scratch_start_failed' });
    expect((error as Error).message).toContain('Access denied');
    expect((error as Error).message).not.toContain('more');
    expect(startRefused.calls.map(c => c.argv[1])).toEqual(['start', 'stop']);

    const stopRefused = recordingSpawner(['stop']);
    const scratch = await createExec(cfg, stopRefused.spawner).v2ScratchBoot(committed, 3200);
    await expect(scratch.stop()).rejects.toBeInstanceOf(HostActionFailedError);
  });
});

describe('the host-map commands (spec §13.5)', () => {
  test('the agent set is closed: exactly these nine commands', () => {
    expect(Object.keys(createExec(config, recordingSpawner().spawner)).sort()).toEqual([
      'mediaAccessLists',
      'phpLint',
      'startHostMap',
      'v2PortOwnership',
      'v2Restart',
      'v2ScratchBoot',
      'v2ScratchStopOrphans',
      'webConfigtest',
      'webReload',
    ]);
  });

  test('startHostMap takes no argument and starts exactly the oneshot', async () => {
    const { spawner, calls } = recordingSpawner();
    const x = createExec(config, spawner);
    expect(x.startHostMap.length).toBe(0);
    await x.startHostMap();
    expect(calls.map(c => c.argv)).toEqual([[SYSTEMCTL, 'start', 'dedalo-pubhost-map.service']]);
    expect(calls[0]?.options.env).toEqual({ PATH: CHILD_PATH, LANG: 'C' });
  });

  test("the root renderer's set: nginx's configtest, its reload, the active poll and the roll back's restart — no sudo", async () => {
    const { spawner, calls } = recordingSpawner();
    const r = rendererExec(spawner);
    expect(Object.keys(r).sort()).toEqual(['sleep', 'webActive', 'webConfigtest', 'webReload', 'webRestart']);
    await r.webConfigtest();
    await r.webReload();
    expect(await r.webActive()).toBe(true);
    await r.webRestart();
    await r.sleep(1);
    expect(RENDERER_NGINX_BIN).toBe(WEB_CONFIGTEST_CANDIDATES.nginx[0] as string);
    expect(calls.map(c => c.argv)).toEqual([
      ['/usr/sbin/nginx', '-t'],
      [SYSTEMCTL, 'reload', 'nginx.service'],
      [SYSTEMCTL, 'is-active', '--quiet', 'nginx.service'],
      [SYSTEMCTL, 'restart', 'nginx.service'],
    ]);
    // Every argv is fixed: no method takes an argument that reaches a spawn.
    expect([r.webConfigtest, r.webReload, r.webActive, r.webRestart].map(fn => fn.length)).toEqual([0, 0, 0, 0]);
    for (const c of calls) expect(c.argv[0]).not.toBe(SUDO);
  });
});

describe("fapolicyd's commands (provision apply, root only — C7 campaign 2026-11-30)", () => {
  test('the agent starts NO fapolicyd unit: the trust oneshot it once started is retired, and its door with it', () => {
    expect(Object.keys(createExec(config, recordingSpawner().spawner))).not.toContain('startTrust');
  });

  test("root's set: is-active, fagenrules --load, --update, try-restart — fixed argv, fixed root PATH, bounded, no argument from anyone", () => {
    const calls: { argv: readonly string[]; env: Readonly<Record<string, string>>; timeoutMs?: number }[] = [];
    const t = fapolicydExec({
      run(argv, options) {
        calls.push({ argv, env: options.env, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    expect(Object.keys(t).sort()).toEqual(['fapolicydActive', 'fapolicydRestart', 'fapolicydRulesLoad', 'fapolicydRulesLoadBounded', 'fapolicydUpdate']);
    expect(t.fapolicydActive()).toBe(true);
    t.fapolicydRulesLoad();
    t.fapolicydUpdate();
    t.fapolicydRestart();
    const bounded = calls.length;
    t.fapolicydRulesLoadBounded();
    expect(FAPOLICYD_CLI).toBe('/usr/sbin/fapolicyd-cli');
    expect(FAGENRULES).toBe('/usr/sbin/fagenrules');
    expect(calls.map(c => c.argv)).toEqual([
      [SYSTEMCTL, 'is-active', '--quiet', 'fapolicyd.service'],
      [FAGENRULES, '--load'],
      [FAPOLICYD_CLI, '--update'],
      [SYSTEMCTL, 'try-restart', 'fapolicyd.service'],
      [FAGENRULES, '--load'],
    ]);
    for (const c of calls) {
      expect(c.env).toEqual({ PATH: PROVISION_PATH, LC_ALL: 'C' });
      // init's reload before bun.install is bounded like a probe (install.sh's PROBE_S; beta9 review of 8baab869cf #1)
      expect(c.timeoutMs).toBe(calls.indexOf(c) === bounded ? FAPOLICYD_PROBE_TIMEOUT_MS : FAPOLICYD_COMMAND_TIMEOUT_MS);
    }
    expect(FAPOLICYD_PROBE_TIMEOUT_MS).toBeLessThan(FAPOLICYD_COMMAND_TIMEOUT_MS);
    expect([t.fapolicydActive, t.fapolicydRulesLoad, t.fapolicydUpdate, t.fapolicydRestart, t.fapolicydRulesLoadBounded].map(fn => fn.length)).toEqual([0, 0, 0, 0, 0]);
  });

  test('a daemon that is not active answers false (the exit is the answer)', () => {
    expect(fapolicydExec({ run: () => ({ code: 3, stdout: '', stderr: '' }) }).fapolicydActive()).toBe(false);
  });
});

describe('the real spawner', () => {
  test('phpLint runs PHP_BIN and returns its code and output; a missing binary is 127', async () => {
    const root = await stateTree('ex_real');
    const fakePhp = join(root, 'fake_php.sh');
    writeFileSync(fakePhp, '#!/bin/sh\necho "No syntax errors detected in $2"\nexit 0\n');
    chmodSync(fakePhp, 0o755);
    const target = join(root, 'rules', 'x.php');
    writeFileSync(target, '<?php\n');
    const ok = await createExec({ ...config, STATE_ROOT: root, PHP_BIN: fakePhp }).phpLint(target);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain('No syntax errors detected');
    const missing = await createExec({ ...config, STATE_ROOT: root, PHP_BIN: join(root, 'no_such_php') }).phpLint(target);
    expect(missing.code).toBe(127);
  });
});

describe('the test override', () => {
  test('is allowed only under NODE_ENV=test', () => {
    expect(execOverrideAllowed('test')).toBe(true);
    expect(execOverrideAllowed('production')).toBe(false);
  });

  test('setExecForTests swaps exec() and the restore puts it back', async () => {
    const before = exec();
    const standIn: Exec = {
      webConfigtest: async () => ({ code: 1, stdout: '', stderr: 'stand-in' }),
      webReload: async () => ({ code: 0, stdout: '', stderr: '' }),
      v2Restart: async () => ({ code: 0, stdout: '', stderr: '' }),
      phpLint: async () => ({ code: 0, stdout: '', stderr: '' }),
      v2ScratchBoot: async () => ({ unit: 'stand-in', stop: async () => {} }),
      v2ScratchStopOrphans: async () => ({ stopped: [], outOfBand: [] }),
      v2PortOwnership: async () => ({ unitUid: null, listenerUids: [] }),
      startHostMap: async () => ({ code: 0, stdout: '', stderr: '' }),
      mediaAccessLists: async () => null,
    };
    const restore = setExecForTests(standIn);
    expect(exec()).toBe(standIn);
    expect((await exec().webConfigtest()).stderr).toBe('stand-in');
    restore();
    expect(exec()).toBe(before);
  });
});

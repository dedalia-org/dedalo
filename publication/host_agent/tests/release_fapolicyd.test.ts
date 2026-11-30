/**
 * THE AGENT'S SIDE OF FAPOLICYD (src/releases/fapolicyd.ts, install.ts — C7 campaign 2026-11-30, S4).
 * The releases run by ONE rule file root wrote at provision time, by directory: the agent starts
 * no root unit and names no file to trust. Measured before: the trust file that listed every file
 * of a release (40 713 lines for one v2 release) overflowed fapolicyd's database, the first push
 * was refused `trust_failed`, and its record blamed a 20 s timeout. Held here:
 *
 *   - a push on a fapolicyd host asks root for NOTHING: no exec door is called for fapolicyd, on
 *     an install, a reused release or a rollback;
 *   - what can still fail is named for what it is: fapolicyd denying this Bun a file of the
 *     committed release (EPERM) refuses `fapolicyd_denied` BEFORE the lint or the scratch boot,
 *     naming fapolicyd, the file and the rule file — and the release leaves the store;
 *   - an errno that is not fapolicyd's is not blamed on it;
 *   - a host without fapolicyd probes nothing.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readAudit } from '../src/audit';
import type { ApiError } from '../src/errors';
import { REASON_CODES } from '../src/errors';
import { setExecForTests } from '../src/exec';
import type { OpenForRead } from '../src/releases/fapolicyd';
import { fapolicydRulesFile, probeFile, requireFapolicydAdmits, setFapolicydSeamForTests } from '../src/releases/fapolicyd';
import { installRelease, rollbackRelease, setInstallSeamsForTests } from '../src/releases/install';
import { apiLayout, currentRelease, listReleases } from '../src/releases/store';
import { buildStatus } from '../src/routes/status';
import type { ApiName } from '../src/releases/ustar';
import { resetInstance, scratchPath } from './fixtures/instance';
import { FAST_TIMING, V1_TREE, V2_TREE, fakeReleaseHost, makeBundle, prepareReleaseRoots, sha256Hex } from './fixtures/release_host';
import { streamOf } from './fixtures/ustar_writer';

const A = '7.0.3_aaaaaaa';
const B = '7.0.4_bbbbbbb';
const RULES = '/etc/fapolicyd/rules.d/40-dedalo-pubhost-test.rules';
const DIR = scratchPath('release_fapolicyd');

const host = fakeReleaseHost();
let restore: (() => void)[] = [];
/** Every file the probe opened, in order — with how far the install had got when it did. */
let opened: { file: string; scratchBoots: number; restarts: number; current: string | null }[] = [];
/** What the open answers: nothing (allowed), or the errno it throws for a matching file. */
let deny: { match: RegExp; code: string } | null = null;

const open: OpenForRead = file => {
  opened.push({ file, scratchBoots: host.state.scratchBoots.length, restarts: host.state.restarts, current: currentRelease('v2') });
  if (deny !== null && deny.match.test(file)) throw Object.assign(new Error(`${deny.code}: operation not permitted, open '${file}'`), { code: deny.code });
};

beforeAll(() => {
  restore = [setExecForTests(host.exec), setInstallSeamsForTests({ timing: FAST_TIMING, v2HealthUrl: host.healthUrl }), setFapolicydSeamForTests({ rulesFile: RULES, open })];
});
afterAll(() => {
  for (const undo of restore.reverse()) undo();
  host.close();
  rmSync(DIR, { recursive: true, force: true });
});
beforeEach(async () => {
  await resetInstance();
  await prepareReleaseRoots();
  host.reset();
  opened = [];
  deny = null;
  for (const id of [A, B]) {
    host.state.scratchHealthy.add(id);
    host.state.liveHealthy.add(id);
  }
});

function install(api: ApiName, id: string) {
  const bytes = makeBundle(api === 'v2' ? { ...V2_TREE, 'src/marker.ts': `// ${id}` } : V1_TREE);
  return installRelease({ api, releaseId: id, sha256: sha256Hex(bytes), actor: 'tester', body: streamOf(bytes) });
}
async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    return error as ApiError;
  }
  throw new Error('expected a refusal');
}

describe('a push on a fapolicyd host asks root for nothing', () => {
  test('install: ONE open of a file of the COMMITTED release, before its scratch boot — and no exec door for fapolicyd exists to call', async () => {
    await install('v2', A);
    expect(opened).toEqual([{ file: join(apiLayout('v2').releases, A, 'src', 'index.ts'), scratchBoots: 0, restarts: 0, current: null }]);
    expect(Object.keys(host.exec).filter(key => /trust|fapolicyd/i.test(key))).toEqual([]);
    expect(currentRelease('v2')).toBe(A);
    const last = (await readAudit()).at(-1);
    expect(last?.outcome).toBe('ok');
    expect(JSON.stringify(last?.detail)).not.toContain('trust');
  });

  test('the 40 713-file case: the probe opens ONE file however large the release is, and never walks node_modules', async () => {
    const tree = { ...V2_TREE } as Record<string, string | null>;
    for (let n = 0; n < 400; n += 1) tree[`node_modules/pkg${n}/index.js`] = `module.exports = ${n};`;
    const bytes = makeBundle(tree);
    await installRelease({ api: 'v2', releaseId: A, sha256: sha256Hex(bytes), actor: 'tester', body: streamOf(bytes) });
    expect(opened).toHaveLength(1);
    expect(opened[0]?.file).not.toContain('node_modules');
  });

  test('a reused release and a rollback: proved again BEFORE the swap, with one open each', async () => {
    await install('v2', A);
    await install('v2', B);
    opened = [];
    await install('v2', A);
    expect(opened).toEqual([{ file: join(apiLayout('v2').releases, A, 'src', 'index.ts'), scratchBoots: 2, restarts: 2, current: B }]);
    opened = [];
    await rollbackRelease('v2', 'tester');
    expect(opened.map(row => [row.file, row.current])).toEqual([[join(apiLayout('v2').releases, B, 'src', 'index.ts'), A]]);
    expect(currentRelease('v2')).toBe(B);
  });

  test('v1: the file opened is a .php of the committed release, before the lint', async () => {
    await install('v1', A);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.file.startsWith(`${join(apiLayout('v1').releases, A)}/`)).toBe(true);
    expect(opened[0]?.file.endsWith('.php')).toBe(true);
  });

  test('status names the rule file — no trust unit, no trust record', async () => {
    const status = await buildStatus();
    expect(status.fapolicyd).toEqual({ rules_file: RULES });
    expect(Object.keys(status)).not.toContain('trust');
  });
});

describe('fapolicyd denying the release is named for what it is', () => {
  test('install: EPERM refuses `fapolicyd_denied` before the scratch boot; the message names fapolicyd, the file, the rule file and what to run; the release leaves the store', async () => {
    deny = { match: /src\/index\.ts$/, code: 'EPERM' };
    const error = await refusal(install('v2', A));
    expect(error.status).toBe(422);
    expect(error.extensions?.reason).toBe('fapolicyd_denied');
    const file = join(apiLayout('v2').releases, A, 'src', 'index.ts');
    expect(error.extensions?.fapolicyd).toEqual({ rules_file: RULES, denied: file });
    expect(error.detail).toContain(`fapolicyd denied this agent's Bun (${process.execPath}) the file ${file} of v2 release ${A} (EPERM, 'Operation not permitted')`);
    expect(error.detail).toContain(`so v2 release ${A} was refused before it ran; the previous release still serves`);
    expect(error.detail).toContain(`The rule file ${RULES} is what lets that Bun open the releases, by directory`);
    for (const command of ['fapolicyd-cli --list', 'ausearch -m fanotify', 'journalctl -u fapolicyd', "'provision apply'"]) expect(error.detail).toContain(command);
    // The causes that were blamed before are not said: no timeout, no trust database, no "did not admit".
    expect(error.detail).not.toMatch(/\d+ ms|trust database|did not admit|trust record/);
    expect(host.state.scratchBoots).toEqual([]);
    expect(listReleases('v2')).toEqual([]);
    expect(currentRelease('v2')).toBeNull();
    expect(REASON_CODES as readonly string[]).toContain('fapolicyd_denied');
    expect(REASON_CODES as readonly string[]).not.toContain('trust_failed');
  });

  test('an upgrade denied: the previous release keeps serving, untouched', async () => {
    await install('v2', A);
    deny = { match: new RegExp(`${B}/`), code: 'EPERM' };
    const error = await refusal(install('v2', B));
    expect(error.extensions?.reason).toBe('fapolicyd_denied');
    expect(currentRelease('v2')).toBe(A);
    expect(listReleases('v2')).toEqual([A]);
    expect(host.state.restarts).toBe(1);
  });

  test('a rollback denied: refused before the swap', async () => {
    await install('v2', A);
    await install('v2', B);
    deny = { match: new RegExp(`${A}/`), code: 'EPERM' };
    const error = await refusal(rollbackRelease('v2', 'tester'));
    expect(error.extensions?.reason).toBe('fapolicyd_denied');
    expect(error.detail).toContain(`so the rollback of v2 to ${A} was refused before it ran`);
    expect(currentRelease('v2')).toBe(B);
  });

  test('an errno that is NOT fapolicyd\'s (a mode bit, SELinux, a vanished file) is not blamed on it: the install goes on to its own checks', async () => {
    for (const code of ['EACCES', 'ENOENT', 'EIO']) {
      await resetInstance();
      await prepareReleaseRoots();
      host.reset();
      host.state.scratchHealthy.add(A);
      host.state.liveHealthy.add(A);
      deny = { match: /src\/index\.ts$/, code };
      await install('v2', A);
      expect(currentRelease('v2'), code).toBe(A);
    }
  });
});

describe('the probe itself', () => {
  function tree(files: Record<string, string>): string {
    const root = join(DIR, `tree_${Math.random().toString(36).slice(2)}`);
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), body);
    }
    return root;
  }

  test('probeFile: the first language file by name, the shallowest first, never under node_modules; null when the release has none', () => {
    const v2 = tree({ 'node_modules/a/index.js': 'x', 'src/z.ts': 'x', 'src/a.ts': 'x', 'package.json': '{}', 'README.md': '#' });
    expect(probeFile('v2', v2)).toBe(join(v2, 'src', 'a.ts'));
    const top = tree({ 'src/a.ts': 'x', 'server.mjs': 'x' });
    expect(probeFile('v2', top)).toBe(join(top, 'server.mjs'));
    const v1 = tree({ 'json/index.php': '<?php', 'common/a.js': 'x', 'index.PHP': '<?php' });
    expect(probeFile('v1', v1)).toBe(join(v1, 'index.PHP'));
    expect(probeFile('v2', tree({ 'node_modules/a/index.js': 'x', 'package.json': '{}' }))).toBeNull();
    expect(probeFile('v1', tree({ 'a.js': 'x' }))).toBeNull();
  });

  test('a release with no language file: nothing to deny, nothing opened', () => {
    const empty = tree({ 'package.json': '{}' });
    opened = [];
    expect(requireFapolicydAdmits('v2', A, empty, 'x')).toEqual({ probed: null });
    expect(opened).toEqual([]);
  });

  test('the real open: a readable file passes; no seam = the config key decides', () => {
    const real = tree({ 'src/index.ts': 'export {};' });
    const undo = setFapolicydSeamForTests({ rulesFile: RULES });
    try {
      expect(requireFapolicydAdmits('v2', A, real, 'x')).toEqual({ probed: join(real, 'src', 'index.ts') });
    } finally {
      undo();
    }
  });

  test('a host without fapolicyd: no rule file, nothing probed, status says null', async () => {
    const undo = setFapolicydSeamForTests({ rulesFile: null, open });
    try {
      opened = [];
      expect(fapolicydRulesFile()).toBeNull();
      expect(requireFapolicydAdmits('v2', A, tree({ 'src/index.ts': 'x' }), 'x')).toBeNull();
      await install('v2', A);
      expect(opened).toEqual([]);
      expect((await buildStatus()).fapolicyd).toBeNull();
    } finally {
      undo();
    }
  });
});

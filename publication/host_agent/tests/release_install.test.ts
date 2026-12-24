/**
 * release.install / release.rollback (Task 7) — the §3 install, driven with an injected exec
 * (whose scratch boot still runs Task 3's REAL confinement) and real loopback health servers.
 * Review focus 3 is pinned here: a v2 release that fails its scratch health never reaches
 * `current`; one that fails AFTER the restart ends with `current` back on the previous
 * release and the unit restarted on it.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { chmod, mkdir, open, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readAudit } from '../src/audit';
import { config, hostServedApis, servedApis, setV2OnlyForTests } from '../src/config';
import { type ApiError, ValidationError } from '../src/errors';
import { createExec, SCRATCH_SLOTS, setExecForTests, v2ScratchUnit } from '../src/exec';
import { v2ScratchSocket } from '../src/provision/layout';
import {
  BUNDLE_SHA_FILE,
  installRelease,
  isPrivateV1Config,
  recoverPromotions,
  rollbackRelease,
  setInstallSeamsForTests,
  unreadableDatabases,
} from '../src/releases/install';
import { apiLayout, createStaging, currentRelease, previousRelease, recordedSha } from '../src/releases/store';
import type { ApiName } from '../src/releases/ustar';
import { resetInstance } from './fixtures/instance';
import {
  type BundleTree,
  FAST_TIMING,
  fakeReleaseHost,
  makeBundle,
  OWN_V2_UID,
  prepareReleaseRoots,
  recordingSpawner,
  sha256Hex,
  V1_TREE,
  V2_TREE,
  without,
} from './fixtures/release_host';
import { streamOf } from './fixtures/ustar_writer';

const A = '7.0.3_aaaaaaa';
const B = '7.0.4_bbbbbbb';
const C = '7.0.5_ccccccc';
const D = '7.0.6_ddddddd';
const HEADERS = 'config_api/server_config_headers.php';

const host = fakeReleaseHost();
let restoreExec: () => void;
let restoreSeams: () => void;

beforeAll(() => {
  restoreExec = setExecForTests(host.exec);
  restoreSeams = setInstallSeamsForTests({ timing: FAST_TIMING, v2Socket: host.liveSocket });
});
afterAll(() => {
  restoreSeams();
  restoreExec();
  host.close();
});
beforeEach(async () => {
  await resetInstance();
  await prepareReleaseRoots();
  host.reset();
});

function install(api: ApiName, releaseId: string, tree: BundleTree, sha?: string) {
  const bytes = makeBundle(tree);
  return installRelease({ api, releaseId, sha256: sha ?? sha256Hex(bytes), actor: 'tester', body: streamOf(bytes) });
}

async function refusal(promise: Promise<unknown>): Promise<{ status: number; reason: unknown; detail: string; ext: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    const apiError = error as ApiError;
    return { status: apiError.status, reason: apiError.extensions?.reason, detail: apiError.detail, ext: apiError.extensions ?? {} };
  }
  throw new Error('expected a refusal, the operation succeeded');
}

/** `before` runs ahead of every fsync (the writes that make a release durable all end in one); it may throw. Returns the undo. */
async function atEverySync(before: () => void): Promise<() => void> {
  const probe = await open(config.STATE_ROOT, 'r');
  const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
  await probe.close();
  const real = proto.sync;
  proto.sync = async function sync(this: Awaited<ReturnType<typeof open>>) {
    before();
    return real.call(this);
  };
  return () => {
    proto.sync = real;
  };
}

async function releaseIds(api: ApiName): Promise<string[]> {
  return (await readdir(apiLayout(api).releases)).sort();
}

async function stagingEntries(api: ApiName): Promise<string[]> {
  return existsSync(apiLayout(api).staging) ? await readdir(apiLayout(api).staging) : [];
}

describe('v1 install', () => {
  test('extracts, lints every .php, links the shared config, records the sha, promotes', async () => {
    const bytes = makeBundle(V1_TREE);
    const sha = sha256Hex(bytes);
    const result = await installRelease({ api: 'v1', releaseId: A, sha256: sha, actor: 'tester', body: streamOf(bytes) });

    expect(result).toEqual({ api: 'v1', from: null, to: A, reused: false, health: 'ok' });
    expect(currentRelease('v1')).toBe(A);
    const dir = join(apiLayout('v1').releases, A);
    expect(await readFile(join(dir, BUNDLE_SHA_FILE), 'utf8')).toBe(`${sha}\n`);
    expect(await readlink(join(dir, 'config_api/server_config_api.php'))).toBe(
      join(apiLayout('v1').shared, 'server_config_api.php'),
    );
    // No shared headers file → the release's own tracked default stays a plain file.
    expect(lstatSync(join(dir, HEADERS)).isSymbolicLink()).toBe(false);
    expect(host.state.lints.length).toBe(3);
    expect(await stagingEntries('v1')).toEqual([]);
  });

  test('refuses before reading the body when shared/server_config_api.php is missing', async () => {
    await rm(join(apiLayout('v1').shared, 'server_config_api.php'));
    const r = await refusal(install('v1', A, V1_TREE));
    expect(r.status).toBe(422);
    expect(r.reason).toBe('shared_config_missing');
    expect(await releaseIds('v1')).toEqual([]);
    expect(currentRelease('v1')).toBeNull();
  });

  test('a v1 config readable by group or others, or not a regular file, is refused before the body is read', async () => {
    const configFile = join(apiLayout('v1').shared, 'server_config_api.php');
    // Every site's pool shares the web server's group: a group bit alone already leaks the credentials.
    for (const mode of [0o640, 0o604, 0o644]) {
      await chmod(configFile, mode);
      const r = await refusal(install('v1', A, V1_TREE));
      expect(r.status).toBe(422);
      expect(r.reason).toBe('shared_config_exposed');
      expect(await releaseIds('v1')).toEqual([]);
    }
    await rm(configFile);
    await mkdir(configFile);
    expect((await refusal(install('v1', A, V1_TREE))).reason).toBe('shared_config_exposed');
    await rm(configFile, { recursive: true });
    await writeFile(configFile, '<?php // shared test config', { mode: 0o400 });
    expect((await install('v1', A, V1_TREE)).to).toBe(A);
  });

  test('the v1 config law: regular file, owner-only, owner not root (root-owned 0400 = a site that cannot read it)', () => {
    const file = (mode: number, uid: number) => ({ isFile: () => true, mode, uid });
    expect(isPrivateV1Config(file(0o400, 1001))).toBe(true);
    expect(isPrivateV1Config(file(0o600, 1001))).toBe(true);
    expect(isPrivateV1Config(file(0o400, 0))).toBe(false);
    expect(isPrivateV1Config(file(0o440, 1001))).toBe(false);
    expect(isPrivateV1Config(file(0o404, 1001))).toBe(false);
    expect(isPrivateV1Config({ isFile: () => false, mode: 0o400, uid: 1001 })).toBe(false);
  });

  test('a php -l failure refuses and leaves the previous release serving', async () => {
    await install('v1', A, V1_TREE);
    const r = await refusal(install('v1', B, { ...V1_TREE, 'json/broken.php': '<?php SYNTAX_ERROR' }));
    expect(r.reason).toBe('php_lint_failed');
    expect(currentRelease('v1')).toBe(A);
    expect(await releaseIds('v1')).toEqual([A]);
    expect(await stagingEntries('v1')).toEqual([]);
  });

  test('a bundle carrying config_api/server_config_api.php is refused (D8)', async () => {
    const r = await refusal(install('v1', A, { ...V1_TREE, 'config_api/server_config_api.php': '<?php // planted' }));
    expect(r.reason).toBe('bundle_refused');
    expect(r.ext.bundle_reason).toBe('reserved_path');
    expect(await releaseIds('v1')).toEqual([]);
  });

  test('shared headers are linked, and then the bundle may not carry its own', async () => {
    await writeFile(join(apiLayout('v1').shared, 'server_config_headers.php'), '<?php // shared headers');
    const r = await refusal(install('v1', A, V1_TREE));
    expect(r.ext.bundle_reason).toBe('reserved_path');

    await install('v1', A, without(V1_TREE, HEADERS));
    expect(await readlink(join(apiLayout('v1').releases, A, HEADERS))).toBe(
      join(apiLayout('v1').shared, 'server_config_headers.php'),
    );
  });

  test('no headers file anywhere is refused with an operator sentence', async () => {
    const r = await refusal(install('v1', A, without(V1_TREE, HEADERS)));
    expect(r.reason).toBe('shared_config_missing');
    expect(await releaseIds('v1')).toEqual([]);
  });

  test('bytes that do not hash to X-Bundle-Sha256 are refused, nothing installed', async () => {
    const r = await refusal(install('v1', A, V1_TREE, 'f'.repeat(64)));
    expect(r.reason).toBe('sha_mismatch');
    expect(await releaseIds('v1')).toEqual([]);
    expect(await stagingEntries('v1')).toEqual([]);
  });

  test('re-installing an existing id only re-points current; another sha for it is refused', async () => {
    const bytesA = makeBundle(V1_TREE);
    await install('v1', A, V1_TREE);
    await install('v1', B, { ...V1_TREE, 'json/index.php': '<?php echo "B";' });
    const lintsBefore = host.state.lints.length;
    const untouched = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('a reused release must not read the body');
      },
    });

    const result = await installRelease({ api: 'v1', releaseId: A, sha256: sha256Hex(bytesA), actor: 'tester', body: untouched });
    expect(result).toEqual({ api: 'v1', from: B, to: A, reused: true, health: 'ok' });
    expect(currentRelease('v1')).toBe(A);
    expect(host.state.lints.length).toBe(lintsBefore);

    const r = await refusal(install('v1', B, V1_TREE, 'e'.repeat(64)));
    expect(r.reason).toBe('sha_mismatch');
    expect(currentRelease('v1')).toBe(A);
  });

  test('a release dir an interrupted install left without its record is swept, then re-staged', async () => {
    await install('v1', A, V1_TREE);
    const leftover = join(apiLayout('v1').releases, B);
    await mkdir(join(leftover, 'json'), { recursive: true });
    const bytes = makeBundle(V1_TREE);

    const result = await installRelease({ api: 'v1', releaseId: B, sha256: sha256Hex(bytes), actor: 'tester', body: streamOf(bytes) });
    expect(result).toEqual({ api: 'v1', from: A, to: B, reused: false, health: 'ok' });
    expect(await readFile(join(leftover, BUNDLE_SHA_FILE), 'utf8')).toBe(`${sha256Hex(bytes)}\n`);
  });
});

describe('v2 install', () => {
  test('a bundle without node_modules is refused (the host never runs bun install)', async () => {
    const r = await refusal(install('v2', A, without(V2_TREE, 'node_modules/', 'node_modules/zod/', 'node_modules/zod/package.json')));
    expect(r.reason).toBe('node_modules_missing');
    expect(host.state.scratchBoots).toEqual([]);
    expect(await releaseIds('v2')).toEqual([]);
  });

  test('a failed scratch health never reaches current, never restarts the unit, leaves no release dir', async () => {
    host.state.scratchHealthy.add(A);
    host.state.liveHealthy.add(A);
    await install('v2', A, V2_TREE);
    const restarts = host.state.restarts;

    const r = await refusal(install('v2', B, V2_TREE));
    expect(r.reason).toBe('scratch_health_failed');
    expect(host.state.scratchBoots).toEqual([A, B]);
    expect(currentRelease('v2')).toBe(A);
    expect(host.state.restarts).toBe(restarts);
    expect(await releaseIds('v2')).toEqual([A]);
    expect(await stagingEntries('v2')).toEqual([]);
  });

  test("RCX-267: an agent killed mid scratch-health left its scratch running — the next install stops it BEFORE sweeping its release dir", async () => {
    host.state.scratchHealthy.add(A);
    host.state.liveHealthy.add(A);
    // the interrupted install: B committed, its scratch started, the agent died before stop and record
    const leftover = join(apiLayout('v2').releases, B);
    await mkdir(join(leftover, 'node_modules'), { recursive: true });
    const orphan = await host.exec.v2ScratchBoot(leftover, SCRATCH_SLOTS.at(-1) as number);
    expect([...host.state.scratchRunning.keys()]).toEqual([orphan.unit]);

    await install('v2', A, V2_TREE);
    expect(host.state.orphanStops).toEqual([{ unit: orphan.unit, dirExisted: true }]);
    expect(host.state.scratchRunning.size).toBe(0);
    expect(await releaseIds('v2')).toEqual([A]);
  });

  test('RCY-373: EVERY v2 install and rollback asks for the orphan sweep, an unrecorded release dir or not', async () => {
    host.state.scratchHealthy.add(A).add(B);
    host.state.liveHealthy.add(A).add(B);
    await install('v2', A, V2_TREE);
    expect(host.state.orphanSweeps).toBe(1);
    await install('v2', B, V2_TREE);
    expect(host.state.orphanSweeps).toBe(2);
    await rollbackRelease('v2', 'tester');
    expect(host.state.orphanSweeps).toBe(3);
    expect(host.state.orphanStops).toEqual([]); // nothing was left running: the sweep found nothing
  });

  test('RCY-373: a scratch whose stop FAILED outlives its removed release dir — the next install stops it', async () => {
    host.state.scratchHealthy.add(A).add(B);
    host.state.liveHealthy.add(A).add(B);
    host.state.failNextScratchStop = true;
    const r = await refusal(install('v2', A, V2_TREE));
    expect(r.reason).toBe('scratch_stop_failed');
    // the refused release's dir is gone, its scratch unit is still running: no unrecorded dir to key on
    expect(await releaseIds('v2')).toEqual([]);
    const [orphan] = [...host.state.scratchRunning.keys()];
    expect(orphan).toBeDefined();

    await install('v2', B, V2_TREE);
    expect(host.state.orphanStops).toEqual([{ unit: orphan as string, dirExisted: false }]);
    expect(host.state.scratchRunning.size).toBe(0);
    expect(currentRelease('v2')).toBe(B);
  });

  // Review of f3bf1f3e46 (RCY-104 × RCY-373): the polkit grant names the slots only (RCZ-049), the
  // sweep runs on every install. A listed scratch unit that is no slot (a legacy port instance, a
  // failed instance `list-units --all` keeps) used to be stopped, refused by polkit, and every v2
  // install and rollback after it refused with scratch_stop_failed.
  test('a listed scratch unit that is no slot (its stop: access denied) never refuses an install or a rollback; it is reported', async () => {
    host.state.scratchHealthy.add(A).add(B);
    host.state.liveHealthy.add(A).add(B);
    const stray = v2ScratchUnit(config.V2_UNIT, 3101);
    host.state.strayScratch.add(stray);
    const leftover = join(apiLayout('v2').releases, C);
    await mkdir(join(leftover, 'node_modules'), { recursive: true });
    const orphan = await host.exec.v2ScratchBoot(leftover, 0);

    await install('v2', A, V2_TREE);
    await install('v2', B, V2_TREE);
    await rollbackRelease('v2', 'tester');

    expect(currentRelease('v2')).toBe(A);
    expect(host.state.refusedStops).toEqual([]); // the sweep never asked polkit for what it refuses
    expect(host.state.orphanStops).toEqual([{ unit: orphan.unit, dirExisted: true }]); // a slot: the agent's own, stopped
    const lines = (await readAudit()).filter(entry => entry.action === 'release.install' || entry.action === 'release.rollback');
    expect(lines.slice(0, 3).map(entry => [entry.action, entry.outcome, entry.detail?.scratch_left])).toEqual([
      ['release.rollback', 'ok', [stray]], // newest first
      ['release.install', 'ok', [stray]],
      ['release.install', 'ok', [stray]],
    ]);
  });

  // C6 (Ubuntu 24.04 F1, Debian 13 F1): the database named at init did not exist. The scratch
  // boot answered 503 naming it, then its own rate limit (429): the refusal said "last: HTTP 429".
  test('a scratch boot that names a database it cannot read is refused as that, with the names', async () => {
    host.state.scratchAnswer = () =>
      Response.json({ status: 'error', databases: { web_museo: 'error', web_other: 'connected', 'bad`name': 'error' } }, { status: 503 });

    const r = await refusal(install('v2', A, V2_TREE));
    expect(r.status).toBe(422);
    expect(r.reason).toBe('scratch_database_unreachable');
    expect(r.ext.databases).toEqual(['web_museo']);
    expect(r.detail).toContain('web_museo');
    expect(r.detail).not.toContain('bad`name');
    expect(currentRelease('v2')).toBeNull();
    expect(await releaseIds('v2')).toEqual([]);
  });

  test("the release's own rate limit never replaces the answer that says why it is unhealthy", async () => {
    host.state.scratchAnswer = (request) =>
      request <= 2 ? Response.json({ status: 'error', databases: { web_museo: 'error' } }, { status: 503 }) : new Response(null, { status: 429 });

    const r = await refusal(install('v2', A, V2_TREE));
    expect(r.reason).toBe('scratch_database_unreachable');
    expect(r.detail).toContain('last: HTTP 503; then its own rate limit, HTTP 429');
  });

  test('a 503 that names no database stays scratch_health_failed, and says 503 after a 429 too', async () => {
    host.state.scratchAnswer = (request) => new Response('not json', { status: request === 1 ? 503 : 429 });

    const r = await refusal(install('v2', A, V2_TREE));
    expect(r.reason).toBe('scratch_health_failed');
    expect(r.detail).toContain('last: HTTP 503; then its own rate limit, HTTP 429');
  });

  test('unreadableDatabases reads only names in the plain alphabet, from a JSON object', () => {
    expect(unreadableDatabases('{"databases":{"b":"error","a":"error","c":"connected"}}')).toEqual(['a', 'b']);
    expect(unreadableDatabases('{"databases":{"a b":"error","x\\ny":"error"}}')).toEqual([]);
    expect(unreadableDatabases('{"databases":["a"]}')).toEqual([]);
    expect(unreadableDatabases('null')).toEqual([]);
    expect(unreadableDatabases('<html>')).toEqual([]);
  });

  test('a healthy release is promoted, the unit restarted once, health polled', async () => {
    host.state.scratchHealthy.add(A);
    host.state.liveHealthy.add(A);
    const result = await install('v2', A, V2_TREE);
    expect(result).toEqual({ api: 'v2', from: null, to: A, reused: false, health: 'ok' });
    expect(host.state.restarts).toBe(1);
    expect(host.state.live).toBe(A);
  });

  test('RCY-104 × RCZ-049: the scratch boots in a free slot (its socket), and every 200 is proved to be the unit\'s own', async () => {
    host.state.scratchHealthy.add(A).add(B);
    host.state.liveHealthy.add(A).add(B);
    await install('v2', A, V2_TREE);
    expect(host.state.ownershipAsked).toEqual([v2ScratchUnit(config.V2_UNIT, 0), config.V2_UNIT]);
    // a slot whose runtime directory still exists (its unit may still run) is skipped, never reused
    const busy = dirname(v2ScratchSocket(host.liveSocket, 0));
    mkdirSync(busy);
    try {
      host.state.ownershipAsked.length = 0;
      await install('v2', B, V2_TREE);
      expect(host.state.ownershipAsked).toEqual([v2ScratchUnit(config.V2_UNIT, 1), config.V2_UNIT]);
      // every slot taken: refused before anything boots, naming the slots
      for (const slot of SCRATCH_SLOTS.slice(1)) mkdirSync(dirname(v2ScratchSocket(host.liveSocket, slot)));
      const boots = host.state.scratchBoots.length;
      const full = await refusal(install('v2', C, V2_TREE));
      expect(full.reason).toBe('scratch_start_failed');
      expect(full.detail).toContain('every v2 scratch slot of this instance');
      expect(host.state.scratchBoots.length).toBe(boots);
    } finally {
      for (const slot of SCRATCH_SLOTS) rmSync(dirname(v2ScratchSocket(host.liveSocket, slot)), { recursive: true, force: true });
    }
  });

  test("RCY-104: another process answering 200 on the live socket is NOT a healthy release (first install: current removed)", async () => {
    host.state.scratchHealthy.add(A); // the release is not healthy live; a squatter answers for it
    host.state.impostor.set(host.liveSocket, OWN_V2_UID + 1);
    const r = await refusal(install('v2', A, V2_TREE));
    expect(r.reason).toBe('health_failed');
    expect(r.detail).toContain(`was bound by uid ${OWN_V2_UID + 1}, not by ${config.V2_UNIT} (uid ${OWN_V2_UID})`);
    // RCZ-199 (owner ruling 2026-12-16): the unit is STOPPED while current still names the refused
    // release — stop first, unlink after — and the refusal says so.
    expect(host.state.stops).toBe(1);
    expect(host.state.currentAtStop).toEqual([A]);
    expect(r.detail).toContain(`${config.V2_UNIT} was stopped and current removed`);
    const rollback = (await readAudit()).find(entry => entry.action === 'release.auto_rollback');
    expect(String((rollback?.detail as { note?: unknown } | undefined)?.note)).toContain(`${config.V2_UNIT} stopped, current removed`);
    expect(currentRelease('v2')).toBeNull();
    expect(await releaseIds('v2')).toEqual([]);
    const installs = (await readAudit()).filter(entry => entry.action === 'release.install');
    expect(installs.map(entry => entry.outcome)).toEqual(['failed']); // never audited 'ok'
  });

  test('RCZ-199: a stop that fails is said, never hidden — current still removed, the operator told the unit may run it', async () => {
    host.state.scratchHealthy.add(A); // healthy in scratch, not live: the first install is refused
    host.state.stopCode = 1;
    const r = await refusal(install('v2', A, V2_TREE));
    expect(r.reason).toBe('health_failed');
    expect(host.state.stops).toBe(1);
    expect(r.detail).not.toContain('was stopped');
    expect(r.detail).toContain('stopping');
    expect(r.detail).toContain(`systemctl stop ${config.V2_UNIT}`);
    const rollback = (await readAudit()).find(entry => entry.action === 'release.auto_rollback');
    expect(String((rollback?.detail as { note?: unknown } | undefined)?.note)).toContain('may still be running');
    expect(currentRelease('v2')).toBeNull();
  });

  /** The failing step of a restore must not leave the refused release serving, whichever step it is. */
  test('a restart that throws, and a disk that does not sync while the old release is put back: current is on the old one', async () => {
    host.state.scratchHealthy.add(A).add(B);
    host.state.liveHealthy.add(A);
    await install('v2', A, V2_TREE);
    const { links } = apiLayout('v2');
    const { v2Restart, v2Stop } = host.exec;
    const thrown = () => Promise.reject(new Error('spawn EMFILE'));
    try {
      let calls = 0;
      host.exec.v2Restart = () => (++calls === 1 ? thrown() : v2Restart());
      const once = await refusal(install('v2', B, V2_TREE));
      expect([once.reason, currentRelease('v2'), host.state.live]).toEqual(['health_failed', A, A]);
      expect(once.detail).toContain('could not be judged: spawn EMFILE');

      host.exec.v2Restart = thrown;
      expect((await refusal(install('v2', B, V2_TREE))).reason).toBe('rollback_unhealthy');
      expect(currentRelease('v2')).toBe(A);

      calls = 0;
      host.exec.v2Restart = async () => {
        await chmod(links, ++calls === 1 ? 0o300 : 0o750); // the swap was durable, the way back is not
        return v2Restart();
      };
      expect((await refusal(install('v2', B, V2_TREE))).reason).toBe('health_failed');
      expect([currentRelease('v2'), host.state.live]).toEqual([A, A]);
      const rollback = (await readAudit()).find(entry => entry.action === 'release.auto_rollback');
      expect(JSON.stringify(rollback?.detail)).toContain('EACCES');

      await resetInstance();
      await prepareReleaseRoots();
      host.exec.v2Restart = thrown;
      host.exec.v2Stop = thrown;
      const first = await refusal(install('v2', B, V2_TREE));
      expect([first.reason, currentRelease('v2')]).toEqual(['health_failed', null]);
      expect(first.detail).toContain('may still be running');
    } finally {
      Object.assign(host.exec, { v2Restart, v2Stop });
      if (existsSync(links)) await chmod(links, 0o750);
    }
  });

  test('RCY-104: an impostor on the live socket fails the restart, the restore too: rollback_unhealthy, never ok', async () => {
    host.state.scratchHealthy.add(A).add(B);
    host.state.liveHealthy.add(A).add(B);
    await install('v2', A, V2_TREE);
    host.state.impostor.set(host.liveSocket, OWN_V2_UID + 1);
    const r = await refusal(install('v2', B, V2_TREE));
    expect(r.reason).toBe('rollback_unhealthy');
    expect(currentRelease('v2')).toBe(A);
  });

  test('RCY-104: the already-current reuse is proved too — an impostor makes it health_failed, nothing changed', async () => {
    host.state.scratchHealthy.add(A);
    host.state.liveHealthy.add(A);
    await install('v2', A, V2_TREE);
    host.state.impostor.set(host.liveSocket, OWN_V2_UID + 1);
    const r = await refusal(install('v2', A, V2_TREE));
    expect(r.reason).toBe('health_failed');
    expect(r.detail).toContain('is already current but is not healthy');
    expect(currentRelease('v2')).toBe(A);
  });

  // G3-R3-publication#4-1: the push of the current release is how an operator brings a stopped v2 back.
  test('a current release whose unit is down is restarted by the push; still down, it is health_failed', async () => {
    host.state.scratchHealthy.add(A);
    host.state.liveHealthy.add(A);
    await install('v2', A, V2_TREE);
    const restarts = host.state.restarts;
    host.state.live = null; // the unit stopped (its start limit, an operator, a crash)
    expect(await install('v2', A, V2_TREE)).toMatchObject({ to: A, reused: true, health: 'ok' });
    expect(host.state.restarts).toBe(restarts + 1);
    expect(host.state.live as string | null).toBe(A);
    await install('v2', A, V2_TREE);
    expect(host.state.restarts).toBe(restarts + 1); // healthy: never restarted
    host.state.liveHealthy.delete(A);
    expect((await refusal(install('v2', A, V2_TREE))).detail).toContain('nor after a restart');
  });

  test("RCY-104: a scratch answered by another uid, or whose unit's uid cannot be resolved, is scratch_health_failed", async () => {
    host.state.scratchHealthy.add(A);
    host.state.liveHealthy.add(A);
    for (const slot of SCRATCH_SLOTS) host.state.impostor.set(v2ScratchSocket(host.liveSocket, slot), OWN_V2_UID + 7);
    const squatted = await refusal(install('v2', A, V2_TREE));
    expect(squatted.reason).toBe('scratch_health_failed');
    expect(squatted.detail).toContain(`was bound by uid ${OWN_V2_UID + 7}`);
    expect(host.state.restarts).toBe(0);

    host.state.impostor.clear();
    host.state.v2Uid = null;
    const unknown = await refusal(install('v2', A, V2_TREE));
    expect(unknown.reason).toBe('scratch_health_failed');
    expect(unknown.detail).toContain('could not be resolved');
    expect(currentRelease('v2')).toBeNull();
  });

  test('a release failing health after the restart is rolled back: current = previous, unit restarted on it', async () => {
    host.state.scratchHealthy.add(A);
    host.state.liveHealthy.add(A);
    await install('v2', A, V2_TREE);
    host.state.scratchHealthy.add(B); // boots in scratch, fails live

    const r = await refusal(install('v2', B, V2_TREE));
    expect(r.reason).toBe('health_failed');
    expect(r.ext.rolled_back_to).toBe(A);
    expect(currentRelease('v2')).toBe(A);
    expect(host.state.live).toBe(A);
    expect(host.state.restarts).toBe(3); // install A, install B, restore A
    expect(await releaseIds('v2')).toEqual([A]);
  });

  test('a previous release that is ALSO unhealthy is reported as rollback_unhealthy', async () => {
    host.state.scratchHealthy.add(A);
    host.state.liveHealthy.add(A);
    await install('v2', A, V2_TREE);
    host.state.liveHealthy.delete(A);
    host.state.scratchHealthy.add(B);

    const r = await refusal(install('v2', B, V2_TREE));
    expect(r.reason).toBe('rollback_unhealthy');
    expect(r.ext.rolled_back_to).toBe(A);
    expect(currentRelease('v2')).toBe(A);
  });
});

describe('the real exec confinement', () => {
  test('the scratch boot is handed releases/<id> (never staging), and the real v2ScratchBoot accepts it', async () => {
    host.state.scratchHealthy.add(A);
    host.state.liveHealthy.add(A);
    await install('v2', A, V2_TREE);
    expect(host.state.scratchDirs).toEqual([join(apiLayout('v2').releases, A)]);
    // The sha record is written LAST: a scratch-booted release has not passed every check yet.
    expect(host.state.scratchHadRecord).toEqual([false]);
    expect(existsSync(join(apiLayout('v2').releases, A, BUNDLE_SHA_FILE))).toBe(true);
  });

  test('the real v2ScratchBoot refuses a staging dir: an install that booted from staging would fail', async () => {
    const staged = await createStaging('v2');
    const { spawner, calls } = recordingSpawner();
    await expect(createExec(config, spawner).v2ScratchBoot(staged, 0)).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });
});

describe('an UNRELEASED BUILD (a work system with no verified release built it from its own tree)', () => {
  const U = '7.0.3_aaaaaaa-unreleased';

  test('is installed under its MARKED id, held and reported as that id, and audited as kind unreleased', async () => {
    const result = await install('v1', U, V1_TREE);
    expect(result).toEqual({ api: 'v1', from: null, to: U, reused: false, health: 'ok' });
    expect(currentRelease('v1')).toBe(U);
    expect(await releaseIds('v1')).toEqual([U]);
    const last = (await readAudit()).at(-1);
    expect(last?.action).toBe('release.install');
    expect((last?.detail as { to: string; kind: string }).to).toBe(U);
    expect((last?.detail as { kind: string }).kind).toBe('unreleased');
  });

  test('a verified id is audited as kind verified — the mark alone decides', async () => {
    await install('v1', A, V1_TREE);
    expect(((await readAudit()).at(-1)?.detail as { kind: string }).kind).toBe('verified');
  });

  test('the marked id and the verified id of the same digest are TWO releases: neither stands in for the other', async () => {
    await install('v1', A, V1_TREE);
    const marked = { ...V1_TREE, 'json/index.php': '<?php echo "unreleased";' };
    await install('v1', U, marked);
    expect(await releaseIds('v1')).toEqual([A, U].sort());
    expect(currentRelease('v1')).toBe(U);
    // promoting A again re-points to the VERIFIED bytes; its recorded sha is its own
    const bytesA = makeBundle(V1_TREE);
    const r = await refusal(
      installRelease({ api: 'v1', releaseId: A, sha256: sha256Hex(makeBundle(marked)), actor: 'tester', body: streamOf(bytesA) }),
    );
    expect(r.reason).toBe('sha_mismatch');
    expect(currentRelease('v1')).toBe(U);
  });

  test('a tampered unreleased bundle (bytes that do not hash to the declared sha256) is refused, nothing installed', async () => {
    const r = await refusal(install('v1', U, V1_TREE, 'f'.repeat(64)));
    expect(r.reason).toBe('sha_mismatch');
    expect(await releaseIds('v1')).toEqual([]);
    expect(currentRelease('v1')).toBeNull();
  });

  test('an id that only LOOKS marked is refused before anything is read', async () => {
    for (const bad of ['7.0.3_aaaaaaa-unreleased2', '7.0.3_aaaaaaa-UNRELEASED', '7.0.3_aaaaaaa-', '7.0.3-unreleased', '7.0.3_aaaaaaa-unreleased/..']) {
      const r = await refusal(install('v1', bad, V1_TREE));
      expect(r.status).toBe(400);
      expect(r.reason).toBe('release_id_invalid');
    }
    expect(await releaseIds('v1')).toEqual([]);
  });
});

describe('rollback', () => {
  test('v1 swaps current to the previous release', async () => {
    await install('v1', A, V1_TREE);
    await install('v1', B, V1_TREE);
    expect(await rollbackRelease('v1', 'tester')).toEqual({ from: B, to: A });
    expect(currentRelease('v1')).toBe(A);
  });

  test('RDA-838: a rollback names the release it leaves; repeated after it succeeded it changes nothing', async () => {
    await install('v1', A, V1_TREE);
    await install('v1', B, V1_TREE);
    expect(await rollbackRelease('v1', 'tester', B)).toEqual({ from: B, to: A });
    expect((await refusal(rollbackRelease('v1', 'tester', B))).reason).toBe('current_changed');
    expect(currentRelease('v1')).toBe(A);
  });

  test('v2 restarts on the previous release and checks its health', async () => {
    for (const id of [A, B]) {
      host.state.scratchHealthy.add(id);
      host.state.liveHealthy.add(id);
      await install('v2', id, V2_TREE);
    }
    const restarts = host.state.restarts;
    expect(await rollbackRelease('v2', 'tester')).toEqual({ from: B, to: A });
    expect(host.state.restarts).toBe(restarts + 1);
    expect(host.state.live).toBe(A);
  });

  test('a v2 rollback target failing health is put back', async () => {
    for (const id of [A, B]) {
      host.state.scratchHealthy.add(id);
      host.state.liveHealthy.add(id);
      await install('v2', id, V2_TREE);
    }
    host.state.liveHealthy.delete(A);
    const r = await refusal(rollbackRelease('v2', 'tester'));
    expect(r.reason).toBe('health_failed');
    expect(r.ext.rolled_back_to).toBe(B);
    expect(currentRelease('v2')).toBe(B);
    expect(host.state.live).toBe(B);
  });

  // G3-R3-publication#4-1: a target that dies at boot spends the live unit's start limit, and systemd then refuses the restore.
  test('a held v2 release that no longer boots never reaches the live unit: rollback and re-promotion are refused in scratch', async () => {
    for (const id of [A, B]) {
      host.state.scratchHealthy.add(id);
      host.state.liveHealthy.add(id);
      await install('v2', id, V2_TREE);
    }
    const restarts = host.state.restarts;
    host.state.scratchHealthy.delete(A);
    for (const attempt of [() => rollbackRelease('v2', 'tester'), () => install('v2', A, V2_TREE)]) {
      const r = await refusal(attempt());
      expect(r.reason).toBe('scratch_health_failed');
      expect([currentRelease('v2'), host.state.live, host.state.restarts]).toEqual([B, B, restarts]);
      expect(await releaseIds('v2')).toEqual([A, B]); // a held release is never deleted for it
    }
  });

  // RDA-851: the order a rollback and the prune go by follows what was proved live, not every swap.
  test('a held release that failed live is not the previous one, and the prune does not keep it instead of one that served', async () => {
    for (const id of [A, B, C, D]) {
      host.state.scratchHealthy.add(id);
      host.state.liveHealthy.add(id);
    }
    for (const id of [A, B, C]) await install('v2', id, V2_TREE);
    host.state.liveHealthy.delete(A);
    expect((await refusal(install('v2', A, V2_TREE))).ext.rolled_back_to).toBe(C);
    expect([currentRelease('v2'), previousRelease('v2')]).toEqual([C, B]);
    await install('v2', D, V2_TREE);
    expect(config.RELEASES_RETAINED).toBe(3);
    expect(await releaseIds('v2')).toEqual([B, C, D]);
  });

  // RDA-1784: a full disk or a kill between the staging and the swap.
  test.each([
    ['the promotion record cannot be written', () => join(apiLayout('v1').links, '.promoting.json.tmp')],
    ['the release cannot be recorded', () => join(apiLayout('v1').releases, C, `${BUNDLE_SHA_FILE}.tmp`)],
  ])('a release whose install failed before the swap is never the one a rollback returns to: %s', async (_name, written) => {
    await install('v1', A, V1_TREE);
    await install('v1', B, V1_TREE);
    let failed = false;
    const restore = await atEverySync(() => {
      if (failed || !existsSync(written())) return;
      failed = true;
      throw new Error('ENOSPC: no space left on device');
    });
    try {
      await expect(install('v1', C, V1_TREE)).rejects.toThrow('ENOSPC');
    } finally {
      restore();
    }
    expect([currentRelease('v1'), previousRelease('v1'), await releaseIds('v1')]).toEqual([B, A, [A, B]]);
  });

  test('at no moment of an install is its release recorded and not current without a promotion record that names it', async () => {
    await install('v1', A, V1_TREE);
    const seen = { recorded: 0, unnamed: 0 };
    const restore = await atEverySync(() => {
      if (recordedSha('v1', B) === null || currentRelease('v1') === B) return;
      seen.recorded++;
      if (!existsSync(join(apiLayout('v1').links, '.promoting.json'))) seen.unnamed++;
    });
    try {
      await install('v1', B, V1_TREE);
    } finally {
      restore();
    }
    expect(seen.recorded).toBeGreaterThan(0);
    expect([seen.unnamed, currentRelease('v1')]).toEqual([0, B]);
  });

  test('nothing to roll back to / from is refused', async () => {
    expect((await refusal(rollbackRelease('v1', 'tester'))).reason).toBe('no_current_release');
    await install('v1', A, V1_TREE);
    expect((await refusal(rollbackRelease('v1', 'tester'))).reason).toBe('no_previous_release');
  });
});

describe('audit', () => {
  test('every outcome is audited with the closed actions: ok, auto_rollback, failed, refused', async () => {
    host.state.scratchHealthy.add(A);
    host.state.liveHealthy.add(A);
    await install('v2', A, V2_TREE);
    host.state.scratchHealthy.add(B);
    await refusal(install('v2', B, V2_TREE));
    await refusal(install('v1', C, V1_TREE, 'f'.repeat(64)));

    const entries = (await readAudit()).map((e) => `${e.action}:${e.outcome}:${e.actor}`);
    expect(entries).toEqual([
      'release.install:refused:tester',
      'release.install:failed:tester',
      'release.auto_rollback:ok:tester',
      'release.install:ok:tester',
    ]);
  });
});

describe('single flight', () => {
  test('a second operation on the same api is 409 busy; the other api is not blocked', async () => {
    const bytes = makeBundle(V1_TREE);
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const held = new ReadableStream<Uint8Array>({
      start(controller) {
        push = controller;
      },
    });
    const first = installRelease({ api: 'v1', releaseId: A, sha256: sha256Hex(bytes), actor: 'tester', body: held });

    const second = await refusal(install('v1', B, V1_TREE));
    expect(second.status).toBe(409);
    expect(second.reason).toBe('busy');
    const rollback = await refusal(rollbackRelease('v1', 'tester'));
    expect(rollback.reason).toBe('busy');
    // v2 has its own lock: it answers for itself (nothing installed), not "busy".
    expect((await refusal(rollbackRelease('v2', 'tester'))).reason).toBe('no_current_release');

    push.enqueue(bytes);
    push.close();
    expect((await first).to).toBe(A);
    // The lock is released: the next install proceeds.
    expect((await install('v1', B, V1_TREE)).to).toBe(B);
  });
});

describe('a sender that vanishes (RDA-435)', () => {
  test('a bundle that stops arriving without closing is refused at the bound; the API is free again', async () => {
    const restore = setInstallSeamsForTests({ timing: { bodyMs: 150 } });
    try {
      const bytes = makeBundle(V1_TREE);
      let cancelled = false;
      const silent = new ReadableStream<Uint8Array>({
        start: controller => controller.enqueue(bytes.slice(0, 40)), // and then nothing, never an end
        cancel: () => {
          cancelled = true;
        },
      });
      const r = await refusal(installRelease({ api: 'v1', releaseId: A, sha256: sha256Hex(bytes), actor: 'tester', body: silent }));
      expect([r.status, r.reason, r.ext.bundle_reason, cancelled]).toEqual([422, 'bundle_refused', 'truncated', true]);
      expect(r.detail).toContain('did not arrive whole within 150 ms');
      expect(await stagingEntries('v1')).toEqual([]);
      expect((await readAudit())[0]).toMatchObject({ action: 'release.install', outcome: 'refused' });
      expect((await install('v1', A, V1_TREE)).to).toBe(A);
    } finally {
      restore();
    }
  });
});

describe('a silent sender (owner decision 2026-12-23)', () => {
  test('a bundle that stalls after its first chunk is refused at the idle limit, long before the deadline; the API is free again', async () => {
    const restore = setInstallSeamsForTests({ timing: { bodyMs: 60_000, bodyIdleMs: 150 } });
    try {
      const bytes = makeBundle(V1_TREE);
      const stalled = new ReadableStream<Uint8Array>({ start: controller => controller.enqueue(bytes.slice(0, 40)) });
      const r = await refusal(installRelease({ api: 'v1', releaseId: A, sha256: sha256Hex(bytes), actor: 'tester', body: stalled }));
      expect([r.status, r.reason, r.ext.bundle_reason]).toEqual([422, 'bundle_refused', 'truncated']);
      expect(r.detail).toContain('no byte for 150 ms');
      expect(await stagingEntries('v1')).toEqual([]);
      expect((await install('v1', A, V1_TREE)).to).toBe(A);
    } finally {
      restore();
    }
  });
});

describe('after a power cut (RDA-436)', () => {
  test('every file and directory of a release is forced to disk before its record, and the names after them', async () => {
    const probe = await open(config.STATE_ROOT, 'r');
    const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
    await probe.close();
    const real = proto.sync;
    const synced: number[] = [];
    proto.sync = async function sync(this: Awaited<ReturnType<typeof open>>) {
      synced.push((await this.stat()).ino);
      return real.call(this);
    };
    try {
      await install('v1', A, V1_TREE);
    } finally {
      proto.sync = real;
    }
    const layout = apiLayout('v1');
    const dir = join(layout.releases, A);
    const at = (path: string) => synced.lastIndexOf(lstatSync(path).ino);
    const record = at(join(dir, BUNDLE_SHA_FILE));
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    for (const entry of entries.filter(e => !e.isSymbolicLink() && e.name !== BUNDLE_SHA_FILE)) {
      const path = join(entry.parentPath, entry.name);
      expect([path, at(path) >= 0 && at(path) < record]).toEqual([path, true]);
    }
    expect(at(dir)).toBeGreaterThan(record); // the record's own name
    expect(at(layout.releases)).toBeGreaterThanOrEqual(0);
    expect(at(layout.links)).toBeGreaterThan(record); // `current`
  });

  test('a release whose record is empty is no release: swept, and the same id installs again', async () => {
    await install('v1', A, V1_TREE);
    await install('v1', B, V1_TREE);
    await install('v1', A, V1_TREE);
    const record = join(apiLayout('v1').releases, B, BUNDLE_SHA_FILE);
    await rm(record, { force: true });
    await writeFile(record, '');
    expect(await install('v1', B, V1_TREE)).toMatchObject({ from: A, to: B, reused: false });
  });
});

describe('an agent stopped between the swap and the verdict (RDA-494)', () => {
  const record = () => join(apiLayout('v2').links, '.promoting.json');
  /** B installed over A, and then the record its death would have left. */
  async function cut(over: Record<string, unknown> = {}): Promise<void> {
    host.state.scratchHealthy.add(A).add(B);
    host.state.liveHealthy.add(A).add(B);
    await install('v2', A, V2_TREE);
    let during = '';
    const restart = host.exec.v2Restart;
    host.exec.v2Restart = async () => {
      during = await readFile(record(), 'utf8');
      return restart();
    };
    try {
      await install('v2', B, V2_TREE);
    } finally {
      host.exec.v2Restart = restart;
    }
    expect(JSON.parse(during)).toEqual({ verb: 'install', from: A, to: B, fresh: true, actor: 'tester' });
    expect(existsSync(record())).toBe(false); // settled: nothing left
    await writeFile(record(), JSON.stringify({ ...JSON.parse(during), ...over }));
  }

  test('an unhealthy release is taken back at the next boot, audited, and the API is claimed meanwhile', async () => {
    await cut();
    host.state.liveHealthy.delete(B);
    const recovering = recoverPromotions();
    expect((await refusal(rollbackRelease('v2', 'tester'))).reason).toBe('busy');
    await recovering;
    expect(currentRelease('v2')).toBe(A);
    expect(host.state.live).toBe(A);
    expect(await releaseIds('v2')).toEqual([A]);
    expect(existsSync(record())).toBe(false);
    expect((await readAudit())[0]).toMatchObject({ action: 'release.auto_rollback', outcome: 'ok', actor: 'tester', detail: { from: B, to: A } });
  });

  test('a healthy one stays, with the audit line the dead agent never wrote', async () => {
    await cut();
    await recoverPromotions();
    expect(currentRelease('v2')).toBe(B);
    expect((await readAudit())[0]).toMatchObject({ action: 'release.install', outcome: 'ok', detail: { from: A, to: B, recovered: true } });
  });

  test('a first install that is unhealthy: the unit stopped, current removed', async () => {
    await cut({ from: null });
    host.state.liveHealthy.delete(B);
    await recoverPromotions();
    expect(currentRelease('v2')).toBeNull();
    expect(host.state.stops).toBe(1);
  });

  test('a swap already taken back: the unit is restarted onto what current names', async () => {
    await cut();
    await rollbackRelease('v2', 'tester');
    await writeFile(record(), JSON.stringify({ verb: 'install', from: A, to: B, fresh: true, actor: 'tester' }));
    host.state.live = B;
    await recoverPromotions();
    expect(currentRelease('v2')).toBe(A);
    expect(host.state.live).toBe(A);
    // RDA-851: the refused release the dead agent had not removed yet: no rollback may return to it.
    expect(await releaseIds('v2')).toEqual([A]);
  });

  // RDA-802: the dead agent's unit spent its starts in a crash loop; systemd refuses every start until the interval ends.
  test('restarts refused by the start limit are asked again until systemd accepts one: v2 serves the release put back', async () => {
    await cut();
    host.state.liveHealthy.delete(B);
    host.state.live = null;
    const restart = host.exec.v2Restart;
    const opens = Date.now() + 400;
    host.exec.v2Restart = async () => {
      if (Date.now() >= opens) return restart();
      return { code: 1, stdout: '', stderr: 'Job for dedalo-api-v2.service failed because start of the service was attempted too often.' };
    };
    try {
      await recoverPromotions();
    } finally {
      host.exec.v2Restart = restart;
    }
    expect([currentRelease('v2'), host.state.live]).toEqual([A, A]);
    expect((await readAudit())[0]).toMatchObject({ action: 'release.auto_rollback', outcome: 'ok' });
  });

  test('no record, or a text that is not one, moves nothing', async () => {
    await cut({ to: '../../etc' });
    const restarts = host.state.restarts;
    await recoverPromotions();
    expect([host.state.restarts, currentRelease('v2')]).toEqual([restarts, B]);
  });
});

describe('retention', () => {
  test('keeps RELEASES_RETAINED releases, the current one among them', async () => {
    const ids = [A, B, C, D];
    for (const id of ids.slice(0, config.RELEASES_RETAINED + 1)) await install('v1', id, V1_TREE);
    const kept = await releaseIds('v1');
    expect(kept.length).toBe(config.RELEASES_RETAINED);
    expect(kept).toContain(currentRelease('v1') as string);
  });
});

describe('a v2-only host (no PHP_BIN: the declaration has no v1 block)', () => {
  let restoreServed: (() => void) | null = null;
  beforeEach(() => {
    restoreServed = setV2OnlyForTests(true);
  });
  afterEach(() => restoreServed?.());

  test('servedApis: v2 always, v1 exactly when PHP_BIN is set', () => {
    expect(servedApis({})).toEqual(['v2']);
    expect(servedApis({ PHP_BIN: '/usr/bin/php' })).toEqual(['v1', 'v2']);
    expect(hostServedApis()).toEqual(['v2']);
    const back = setV2OnlyForTests(false);
    expect(hostServedApis()).toEqual(['v1', 'v2']);
    back();
  });

  test('a v1 install is refused api_not_served before the body is read: nothing staged, linted or promoted; audited', async () => {
    const r = await refusal(install('v1', A, V1_TREE));
    expect(r.status).toBe(422);
    expect(r.reason).toBe('api_not_served');
    expect(host.state.lints).toEqual([]);
    expect(await releaseIds('v1')).toEqual([]);
    expect(await stagingEntries('v1')).toEqual([]);
    expect(currentRelease('v1')).toBeNull();
    const last = (await readAudit()).at(-1);
    expect(last).toMatchObject({ action: 'release.install', outcome: 'refused', detail: { api: 'v1', reason: 'api_not_served' } });
  });

  test('a v1 rollback is refused api_not_served, even with releases on disk', async () => {
    const served = setV2OnlyForTests(false);
    await install('v1', A, V1_TREE);
    await install('v1', B, V1_TREE);
    served();
    const r = await refusal(rollbackRelease('v1', 'tester'));
    expect(r.status).toBe(422);
    expect(r.reason).toBe('api_not_served');
    expect(currentRelease('v1')).toBe(B);
  });

  test('v2 is served as before', async () => {
    host.state.scratchHealthy.add(A);
    host.state.liveHealthy.add(A);
    expect((await install('v2', A, V2_TREE)).to).toBe(A);
  });
});

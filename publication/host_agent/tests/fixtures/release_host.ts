/**
 * RELEASE FIXTURES (Task 7) — release trees and a fake publication host.
 *
 * Bundles are built by Task 6's tests/fixtures/ustar_writer.ts (`bundle`): ONE test-only
 * ustar writer in this package, never a second encoder.
 *
 * The fake host stands in for everything exec.ts would run:
 *   - php -l: fails exactly the files containing SYNTAX_ERROR.
 *   - v2 scratch boot: FIRST runs Task 3's REAL `createExec(config, spawner).v2ScratchBoot`
 *     (its confinement — a direct child of v2/releases/ — and its shared/v2.env check), with a
 *     recording spawner instead of systemctl. An install that hands the scratch boot any
 *     other directory is refused here exactly as in production. Then, like systemd's
 *     RuntimeDirectory=, the slot's directory is created and a real Bun.serve on the slot's unix
 *     socket answers 200 only for release ids in `scratchHealthy`; its stop removes the directory.
 *   - the orphan sweep: the REAL exec.ts v2ScratchStopOrphans over a systemd stand-in whose stop
 *     is answered by the RENDERED polkit rule (tests/support/polkit_decide.ts) — a stray listed
 *     that is no slot (`strayScratch`) is refused exactly as on a real host.
 *   - v2 restart: records which release is live (= the `current` link at restart time).
 *     A real health server on the live unix socket answers 200 only while that release is in
 *     `liveHealthy` (owner ruling 2026-12-16, RCZ-049: v2 on a socket, no port).
 *   - the identity proof (exec.ts v2SocketOwnership): the socket's owner is OWN_V2_UID unless
 *     `impostor` names another uid for it — the socket another process bound in its place.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { config } from '../../src/config';
import { HostActionFailedError } from '../../src/errors';
import { createExec, type Exec, type ExecResult, type Spawner } from '../../src/exec';
import { derive, v2ScratchSocket } from '../../src/provision/layout';
import { polkitRenderer } from '../../src/provision/render/polkit';
import type { InstallTiming } from '../../src/releases/install';
import { apiLayout, BUNDLE_SHA_FILE, currentRelease } from '../../src/releases/store';
import { decide, MANAGE_UNITS } from '../support/polkit_decide';
import { unixDeclaration } from './provision_declaration';
import { FIXTURE_FACTS } from './provision_facts';
import { bundle, type TarEntry } from './ustar_writer';

/** path → file content; `null` = a directory entry. */
export type BundleTree = Record<string, string | null>;

export function makeBundle(tree: BundleTree): Uint8Array {
  const entries: TarEntry[] = Object.entries(tree).map(([path, content]) =>
    content === null ? { path, type: '5' } : { path, data: content },
  );
  return bundle(entries);
}

export function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
}

export function without(tree: BundleTree, ...paths: string[]): BundleTree {
  const copy: BundleTree = { ...tree };
  for (const path of paths) delete copy[path];
  return copy;
}

export const V1_TREE: BundleTree = {
  'json/': null,
  'json/index.php': '<?php echo "v1";',
  'config_api/': null,
  'config_api/sample.server_config_api.php': '<?php // sample',
  'config_api/server_config_headers.php': '<?php // default headers',
};

export const V2_TREE: BundleTree = {
  'package.json': '{"name":"dedalo-publication-api-v2"}',
  'src/': null,
  'src/index.ts': 'export {};',
  'node_modules/': null,
  'node_modules/zod/': null,
  'node_modules/zod/package.json': '{"name":"zod"}',
};

/** Health polling fast enough for a unit suite: a failing case gives up in ~1.5 s. */
export const FAST_TIMING: InstallTiming = {
  scratchHealthMs: 1_500,
  restartHealthMs: 1_500,
  pollIntervalMs: 50,
  probeTimeoutMs: 500,
  bodyMs: 10_000,
  bodyIdleMs: 10_000,
};

/** The per-API dirs plus the operator's shared config, as a provisioned host has them. */
export async function prepareReleaseRoots(): Promise<void> {
  for (const api of ['v1', 'v2'] as const) {
    const layout = apiLayout(api);
    await mkdir(layout.releases, { recursive: true });
    await mkdir(layout.shared, { recursive: true });
    await mkdir(layout.staging, { recursive: true });
  }
  // Private to its owner (the v1 pool user): releases/install.ts refuses it readable by group or others.
  await writeFile(join(apiLayout('v1').shared, 'server_config_api.php'), '<?php // shared test config', { mode: 0o600 });
  await writeFile(join(apiLayout('v2').shared, 'v2.env'), 'DB_NAME=test\n');
}

/** A spawner that starts nothing and records every argv it was asked to run. */
export function recordingSpawner(): { spawner: Spawner; calls: string[][] } {
  const calls: string[][] = [];
  const ok: ExecResult = { code: 0, stdout: '', stderr: '' };
  return {
    calls,
    spawner: {
      async run(argv) {
        calls.push([...argv]);
        return ok;
      },
    },
  };
}

/** The provisioned layout the fake host's polkit rule is rendered from (its v2 re-pointed per host). */
const RULE_LAYOUT = derive(unixDeclaration());

/** The fake v2 user's uid: every socket the fake units bind is this uid's. */
export const OWN_V2_UID = 4242;

export interface FakeHostState {
  scratchHealthy: Set<string>;
  liveHealthy: Set<string>;
  lints: string[];
  /** The directory each scratch boot was handed (what Task 3's confinement accepted). */
  scratchDirs: string[];
  /** Whether releases/<id> already held its sha record when it was scratch-booted (must be never). */
  scratchHadRecord: boolean[];
  scratchBoots: string[];
  /** Scratch units started and not stopped yet (RCX-267: what systemd would list). */
  scratchRunning: Map<string, { dir: string; halt: () => void }>;
  /** Each orphan stop: the unit, and whether its release dir still existed when it was stopped. */
  orphanStops: { unit: string; dirExisted: boolean }[];
  /** How many times an install or rollback asked for the orphan sweep (RCY-373: every v2 one). */
  orphanSweeps: number;
  /** Scratch units systemd lists that this agent did not start (a legacy port instance from before RCZ-049). */
  strayScratch: Set<string>;
  /** Every sweep stop the rendered polkit rule refused (must stay empty: the sweep asks only its slots). */
  refusedStops: string[];
  /** RCY-373: the next scratch stop fails like a refused `systemctl stop` — the unit keeps running. */
  failNextScratchStop: boolean;
  /** The uid the v2 units run as (what `systemctl show User=` + `id -u` resolve); null = unresolved. */
  v2Uid: number | null;
  /** RCY-104: sockets another process bound in the unit's place (socket path → its uid); it answers 200 there. */
  impostor: Map<string, number>;
  /** Every v2SocketOwnership question: the unit. */
  ownershipAsked: string[];
  /** What an UNHEALTHY scratch boot answers, by the number of the request (from 1); null = a bare 503. */
  scratchAnswer: ((request: number) => Response) | null;
  restarts: number;
  /** RCZ-199: `systemctl stop <V2_UNIT>` calls, and the exit code the next ones answer. */
  stops: number;
  stopCode: number;
  /** What `current` named at each stop: the stop must come BEFORE the unlink. */
  currentAtStop: (string | null)[];
  live: string | null;
}

export interface FakeReleaseHost {
  exec: Exec;
  state: FakeHostState;
  /** The live unit's socket (the install seam's V2_SOCKET): short, under the OS temp dir (sun_path). */
  liveSocket: string;
  reset(): void;
  close(): void;
}

export function fakeReleaseHost(): FakeReleaseHost {
  const state: FakeHostState = {
    scratchHealthy: new Set(),
    liveHealthy: new Set(),
    lints: [],
    scratchDirs: [],
    scratchHadRecord: [],
    scratchBoots: [],
    scratchRunning: new Map(),
    orphanStops: [],
    orphanSweeps: 0,
    strayScratch: new Set(),
    refusedStops: [],
    failNextScratchStop: false,
    v2Uid: OWN_V2_UID,
    impostor: new Map(),
    ownershipAsked: [],
    scratchAnswer: null,
    restarts: 0,
    stops: 0,
    stopCode: 0,
    currentAtStop: [],
    live: null,
  };
  // <tmp>/v2s-XXXX/{live,scratch<slot>}/v2.sock: the shape layout.ts v2Sockets derives, short enough for sun_path.
  const runtimeRoot = mkdtempSync(join(tmpdir(), 'v2s-'));
  const liveSocket = join(runtimeRoot, 'live', 'v2.sock');
  mkdirSync(dirname(liveSocket));
  const liveServer = Bun.serve({
    unix: liveSocket,
    fetch: () => {
      // An impostor on the live socket answers 200 whatever the release (RCY-104).
      if (state.impostor.has(liveSocket)) return new Response(null, { status: 200 });
      return new Response(null, { status: state.live !== null && state.liveHealthy.has(state.live) ? 200 : 503 });
    },
  });
  // The confinement and the sweep read the slots' sockets from V2_SOCKET: this host's.
  const hostConfig = { ...config, V2_SOCKET: liveSocket };
  const confinement = createExec(hostConfig, recordingSpawner().spawner);
  const scratchSockets = new Map<string, string>();
  const polkitRule = polkitRenderer.render({ ...RULE_LAYOUT, v2: { ...RULE_LAYOUT.v2, unit: config.V2_UNIT } }, FIXTURE_FACTS)[0]!.body;
  const sweepExec = createExec(hostConfig, {
    async run(argv) {
      if (argv[1] === 'list-units') {
        const listed = [...state.scratchRunning.keys(), ...state.strayScratch];
        return { code: 0, stdout: listed.map(unit => `${unit} loaded active running scratch\n`).join(''), stderr: '' };
      }
      const unit = argv[2] ?? '';
      if (argv[1] !== 'stop') throw new Error(`release tests never run systemctl ${argv.slice(1).join(' ')}`);
      if (decide(polkitRule, RULE_LAYOUT.identity.agentUser, MANAGE_UNITS, unit, 'stop') !== 'yes') {
        state.refusedStops.push(unit);
        return { code: 1, stdout: '', stderr: `Failed to stop ${unit}: Access denied as the requested operation requires interactive authentication.` };
      }
      const running = state.scratchRunning.get(unit);
      if (running !== undefined) {
        state.orphanStops.push({ unit, dirExisted: existsSync(running.dir) });
        running.halt();
        state.scratchRunning.delete(unit);
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  const exec: Exec = {
    webConfigtest: async () => {
      throw new Error('release tests never run the web server configtest');
    },
    webReload: async () => {
      throw new Error('release tests never reload the web server');
    },
    webActive: async () => {
      throw new Error('release tests never poll the web server');
    },
    sleep: async () => {},
    startHostMap: async () => {
      throw new Error('release tests never start the host map renderer');
    },
    startRulesApply: async () => {
      throw new Error('release tests never start the rules applier');
    },
    mediaAccessLists: async () => {
      throw new Error('release tests never read a media access list');
    },
    v2Restart: async () => {
      state.restarts++;
      state.live = currentRelease('v2');
      return { code: 0, stdout: '', stderr: '' };
    },
    v2Stop: async () => {
      state.stops++;
      state.currentAtStop.push(currentRelease('v2'));
      if (state.stopCode !== 0) return { code: state.stopCode, stdout: '', stderr: 'Failed to stop: Access denied' };
      state.live = null;
      return { code: 0, stdout: '', stderr: '' };
    },
    phpLint: async (file: string) => {
      state.lints.push(file);
      const text = await Bun.file(file).text();
      return text.includes('SYNTAX_ERROR')
        ? { code: 255, stdout: '', stderr: `PHP Parse error:  syntax error in ${file} on line 1` }
        : { code: 0, stdout: `No syntax errors detected in ${file}`, stderr: '' };
    },
    v2ScratchBoot: async (releaseDir: string, slot: number) => {
      // Ensure links/ exists (created by provision in prod, or store.ensureLayout).
      mkdirSync(join(dirname(dirname(releaseDir)), 'links'), { recursive: true });
      // Task 3's REAL confinement first: throws for anything but a direct child of v2/releases/.
      const unit = await confinement.v2ScratchBoot(releaseDir, slot);
      state.scratchDirs.push(releaseDir);
      state.scratchHadRecord.push(existsSync(join(releaseDir, BUNDLE_SHA_FILE)));
      const id = basename(releaseDir);
      state.scratchBoots.push(id);
      const healthy = state.scratchHealthy.has(id);
      let requests = 0;
      // systemd's RuntimeDirectory=: the slot's directory exists exactly while its unit runs.
      const socket = v2ScratchSocket(liveSocket, slot);
      mkdirSync(dirname(socket));
      const server = Bun.serve({
        unix: socket,
        fetch: () => {
          requests += 1;
          if (healthy || state.impostor.has(socket)) return new Response(null, { status: 200 });
          return state.scratchAnswer === null ? new Response(null, { status: 503 }) : state.scratchAnswer(requests);
        },
      });
      const halt = () => {
        server.stop(true);
        rmSync(dirname(socket), { recursive: true, force: true });
      };
      state.scratchRunning.set(unit.unit, { dir: releaseDir, halt });
      scratchSockets.set(unit.unit, socket);
      return {
        unit: unit.unit,
        stop: async () => {
          if (state.failNextScratchStop) {
            // A refused `systemctl stop` (polkit, dbus): the unit keeps running, exec.ts throws.
            state.failNextScratchStop = false;
            throw new HostActionFailedError(`systemctl stop ${unit.unit} exited 1: denied`, 'scratch_stop_failed');
          }
          halt();
          state.scratchRunning.delete(unit.unit);
        },
      };
    },
    // The identity proof's facts as a real host would lstat them: the socket bound by the v2 uid
    // (or by the impostor's), in directories only root or the v2 uid can write.
    v2SocketOwnership: async (unit: string) => {
      state.ownershipAsked.push(unit);
      const socket = unit === config.V2_UNIT ? liveSocket : (scratchSockets.get(unit) ?? join(runtimeRoot, 'absent', 'v2.sock'));
      const uid = state.impostor.get(socket) ?? OWN_V2_UID;
      const present = existsSync(socket);
      return {
        unitUid: state.v2Uid,
        socket: present ? { path: socket, kind: 'socket' as const, uid, mode: 0o140660 } : { path: socket, kind: 'absent' as const, uid: -1, mode: 0 },
        chain: [
          { path: dirname(socket), kind: 'dir' as const, uid: OWN_V2_UID, mode: 0o40710 },
          { path: runtimeRoot, kind: 'dir' as const, uid: 0, mode: 0o40755 },
        ],
      };
    },
    // The REAL sweep (exec.ts v2ScratchStopOrphans) over a systemd + polkitd stand-in: it lists
    // the running scratch units and the strays; a stop is answered by the RENDERED polkit rule for
    // this host's v2 — so the sweep can never ask what a real host refuses.
    v2ScratchStopOrphans: async () => {
      state.orphanSweeps += 1;
      return sweepExec.v2ScratchStopOrphans();
    },
  };
  return {
    exec,
    state,
    liveSocket,
    reset() {
      state.scratchHealthy.clear();
      state.liveHealthy.clear();
      state.lints.length = 0;
      state.scratchDirs.length = 0;
      state.scratchHadRecord.length = 0;
      state.scratchBoots.length = 0;
      for (const running of state.scratchRunning.values()) running.halt();
      state.scratchRunning.clear();
      state.orphanStops.length = 0;
      state.orphanSweeps = 0;
      state.strayScratch.clear();
      state.refusedStops.length = 0;
      state.failNextScratchStop = false;
      state.v2Uid = OWN_V2_UID;
      state.impostor.clear();
      state.ownershipAsked.length = 0;
      scratchSockets.clear();
      state.scratchAnswer = null;
      state.restarts = 0;
      state.stops = 0;
      state.stopCode = 0;
      state.currentAtStop.length = 0;
      state.live = null;
    },
    close() {
      liveServer.stop(true);
      rmSync(runtimeRoot, { recursive: true, force: true });
    },
  };
}

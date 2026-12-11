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
 *     other directory is refused here exactly as in production. Then a real loopback
 *     Bun.serve on the chosen port answers 200 only for release ids in `scratchHealthy`.
 *   - the orphan sweep: the REAL exec.ts v2ScratchStopOrphans over a systemd stand-in whose stop
 *     is answered by the RENDERED polkit rule (tests/support/polkit_decide.ts) — a stray listed
 *     outside the band (`strayScratch`) is refused exactly as on a real host.
 *   - v2 restart: records which release is live (= the `current` link at restart time).
 *     A real loopback health server answers 200 only while that release is in `liveHealthy`.
 */

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { config } from '../../src/config';
import { HostActionFailedError } from '../../src/errors';
import { createExec, type Exec, type ExecResult, type Spawner } from '../../src/exec';
import type { InstallTiming } from '../../src/releases/install';
import { derive } from '../../src/provision/layout';
import { polkitRenderer } from '../../src/provision/render/polkit';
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

/** The fake v2 user's uid: every listener the fake units hold is this uid's. */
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
  /** Scratch units systemd lists that this agent did not start (a pre-band agent's ephemeral port, a re-ported band). */
  strayScratch: Set<string>;
  /** Every sweep stop the rendered polkit rule refused (must stay empty: the sweep asks only its band). */
  refusedStops: string[];
  /** RCY-373: the next scratch stop fails like a refused `systemctl stop` — the unit keeps running. */
  failNextScratchStop: boolean;
  /** The uid the v2 units run as (what `systemctl show User=` + `id -u` resolve); null = unresolved. */
  v2Uid: number | null;
  /** RCY-104: ports another instance's process holds (port → its uid); it answers 200 there. */
  squatted: Map<number, number>;
  /** Every v2PortOwnership question: the unit and the port. */
  ownershipAsked: { unit: string; port: number }[];
  /** What an UNHEALTHY scratch boot answers, by the number of the request (from 1); null = a bare 503. */
  scratchAnswer: ((request: number) => Response) | null;
  restarts: number;
  live: string | null;
}

export interface FakeReleaseHost {
  exec: Exec;
  state: FakeHostState;
  healthUrl: string;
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
    squatted: new Map(),
    ownershipAsked: [],
    scratchAnswer: null,
    restarts: 0,
    live: null,
  };
  const liveServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => {
      // A squatter on the live port answers 200 whatever the release (RCY-104).
      if (state.squatted.has(liveServer.port as number)) return new Response(null, { status: 200 });
      return new Response(null, { status: state.live !== null && state.liveHealthy.has(state.live) ? 200 : 503 });
    },
  });
  const healthUrl = `http://127.0.0.1:${liveServer.port}/publication/server_api/v2/health`;
  // The confinement reads its scratch band from V2_HEALTH_URL: this host's, as the install's seam.
  const confinement = createExec({ ...config, V2_HEALTH_URL: healthUrl }, recordingSpawner().spawner);
  const scratchPorts = new Map<string, number>();
  const polkitRule = polkitRenderer.render(
    { ...RULE_LAYOUT, v2: { ...RULE_LAYOUT.v2, unit: config.V2_UNIT, port: liveServer.port as number, healthUrl } },
    FIXTURE_FACTS,
  )[0]!.body;
  const sweepExec = createExec({ ...config, V2_HEALTH_URL: healthUrl }, {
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
    startHostMap: async () => {
      throw new Error('release tests never start the host map renderer');
    },
    mediaAccessLists: async () => {
      throw new Error('release tests never read a media access list');
    },
    v2Restart: async () => {
      state.restarts++;
      state.live = currentRelease('v2');
      return { code: 0, stdout: '', stderr: '' };
    },
    phpLint: async (file: string) => {
      state.lints.push(file);
      const text = await Bun.file(file).text();
      return text.includes('SYNTAX_ERROR')
        ? { code: 255, stdout: '', stderr: `PHP Parse error:  syntax error in ${file} on line 1` }
        : { code: 0, stdout: `No syntax errors detected in ${file}`, stderr: '' };
    },
    v2ScratchBoot: async (releaseDir: string, port: number) => {
      // Task 3's REAL confinement first: throws for anything but a direct child of v2/releases/.
      const unit = await confinement.v2ScratchBoot(releaseDir, port);
      state.scratchDirs.push(releaseDir);
      state.scratchHadRecord.push(existsSync(join(releaseDir, BUNDLE_SHA_FILE)));
      const id = basename(releaseDir);
      state.scratchBoots.push(id);
      const healthy = state.scratchHealthy.has(id);
      let requests = 0;
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port,
        fetch: () => {
          requests += 1;
          if (healthy || state.squatted.has(port)) return new Response(null, { status: 200 });
          return state.scratchAnswer === null ? new Response(null, { status: 503 }) : state.scratchAnswer(requests);
        },
      });
      state.scratchRunning.set(unit.unit, { dir: releaseDir, halt: () => server.stop(true) });
      scratchPorts.set(unit.unit, port);
      return {
        unit: unit.unit,
        stop: async () => {
          if (state.failNextScratchStop) {
            // A refused `systemctl stop` (polkit, dbus): the unit keeps running, exec.ts throws.
            state.failNextScratchStop = false;
            throw new HostActionFailedError(`systemctl stop ${unit.unit} exited 1: denied`, 'scratch_stop_failed');
          }
          server.stop(true);
          state.scratchRunning.delete(unit.unit);
        },
      };
    },
    v2PortOwnership: async (unit: string, port: number) => {
      state.ownershipAsked.push({ unit, port });
      const squatter = state.squatted.get(port);
      const ours = port === liveServer.port || [...state.scratchRunning.keys()].some(running => scratchPorts.get(running) === port);
      const listenerUids = squatter !== undefined ? [squatter] : ours ? [OWN_V2_UID] : [];
      return { unitUid: state.v2Uid, listenerUids };
    },
    // The REAL sweep (exec.ts v2ScratchStopOrphans) over a systemd + polkitd stand-in: it lists
    // the running scratch units and the strays; a stop is answered by the RENDERED polkit rule for
    // this host's v2 (port = the live health port) — so the sweep can never ask what a real host refuses.
    v2ScratchStopOrphans: async () => {
      state.orphanSweeps += 1;
      return sweepExec.v2ScratchStopOrphans();
    },
  };
  return {
    exec,
    state,
    healthUrl,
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
      state.squatted.clear();
      state.ownershipAsked.length = 0;
      scratchPorts.clear();
      state.scratchAnswer = null;
      state.restarts = 0;
      state.live = null;
    },
    close() {
      liveServer.stop(true);
    },
  };
}

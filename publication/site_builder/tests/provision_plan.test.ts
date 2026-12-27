/**
 * THE PLAN'S GATE — the orderings and the refusals, never the wording.
 *
 * `src/provision/plan.ts` exists so that the decisions a provisioning run makes are a VALUE
 * a gate can hold, instead of a sequence of side effects that can only be observed by
 * running them as root on a museum's host. This file is the payoff: every property below is
 * asserted over a MATRIX of host states — nothing exists, everything exists, one thing
 * drifted — because a provisioner is only interesting on the second run and on the wrong
 * host, and a single happy-path fixture would go green on all of the defects this subsystem
 * was built to delete.
 *
 * What is asserted, and why each one is here rather than left to review:
 *
 *   - A `groupadd` always precedes the `useradd` that names it, and no `useradd` is ever
 *     planned without `--gid`. That is the retired installer's defect 3, which the engine's
 *     own unit also documents (`deploy/dedalo-ts.service`, above `User=`): a clean install
 *     and a daemon that never starts, on whichever host's `USERGROUPS_ENAB` says no.
 *   - Every path in the unit's `ReadWritePaths=` is a directory the plan creates. Under
 *     `ProtectSystem=strict` a missing entry is not an install failure — it is EROFS at
 *     publish time, on a museum's live site.
 *   - A settled host yields an EMPTY plan. Idempotence is the property that makes this tool
 *     schedulable and its output readable, and it is the first thing a refactor breaks.
 *   - A credential is never rewritten, and no value ever reaches a printed line.
 *   - The web server's configuration test stands between a vhost change and a reload, by
 *     ORDER, because one bad vhost takes down every site on the host.
 *
 * The host states are built by SIMULATING an apply over the plan's own output. That is not
 * a convenience: a hand-written "everything exists" fixture drifts away from the plan the
 * moment a row is added to §3, and would then assert idempotence about a host the
 * provisioner does not actually produce.
 */

import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { agentSliceNames } from '../src/drivers/agent_slice';
import { restoredTreesOf } from '../src/provision/apply';
import { parseStamp, stamp } from '../src/provision/hash';
import type { AgentLedger } from '../src/provision/identities';
import { ledgerOrdinals } from '../src/provision/identities';
import type { InstanceLayout, InstanceManifest } from '../src/provision/layout';
import { credentialSources, derive, INSTANCE_MARKER, isStrictlyWithin, MODES, markerContent, readWritePaths, SURFACES } from '../src/provision/layout';
import { settleReceipt } from '../src/provision/loaded';
import type {
  Action,
  ExecAction,
  FileAction,
  HostState,
  PathObservation,
  UserAction,
} from '../src/provision/plan';
import {
  agentPlan,
  assertPlanIsCoherent,
  changesTheHost,
  describe as describeAction,
  observedPaths,
  orphanedVhosts,
  PHASES,
  plan,
  releaseStore,
} from '../src/provision/plan';
import type { ModeKey } from '../src/provision/render';
import { artifact, renderAll } from '../src/provision/render';
import { SERVICE_TOKEN_KEY } from '../src/provision/render/engine_fragment';
import { HAND_EDIT_LINES } from '../src/provision/render/types';
import type { RestoredTree, SiteTree, TreeOwners } from '../src/provision/restored_trees';
import { foreignInodeProofArgv, restoredOwnershipArgvs, restoredTree } from '../src/provision/restored_trees';
import { parseManifest } from '../src/provision/schema';
import { type FakeAccount, fakeLedger, useraddAccount, usermodAccount } from './support/fake_accounts';
import { simulatedTurnHomeListings } from './support/turn_home_listing';

/* ────────────────────────────────────────────────────────────────────────────────────
 * Declarations
 * ──────────────────────────────────────────────────────────────────────────────────── */

/** The smallest declaration that parses — the shape every other provision gate uses. */
function baseDoc(): Record<string, any> {
  return {
    instance: 'gate',
    engine: {
      private_dir: '/srv/dedalo/gate/private',
      group: 'dedalo-gate',
      checkout_dir: '/srv/dedalo/gate/master_dedalo',
      bun_bin: '/srv/dedalo/gate/.bun/bin/bun',
    },
    web: { server: 'nginx', group: 'www-data' },
    publication_api: { url: 'http://127.0.0.1:3100/publication/server_api/v2', public_url: 'https://data.example.org/publication/server_api/v2' },
    sites: [{ slug: 'one', domain: 'one.example.org' }],
    serving: {
      preprod: {
        enabled: true,
        auth: {
          mode: 'htpasswd',
          users: [{ name: 'preview', password_file: '/etc/creds/PREPROD_PASSWORD' }],
        },
      },
      prod: { tls: { mode: 'none' } },
    },
    agent: { driver: 'claude_code', bins: { claude_code: '/usr/local/bin/claude' } },
  };
}

function docWith(patch: Record<string, any>): Record<string, any> {
  const doc = baseDoc();
  for (const [key, value] of Object.entries(patch)) {
    doc[key] =
      value !== null && typeof value === 'object' && !Array.isArray(value) && typeof doc[key] === 'object'
        ? { ...doc[key], ...value }
        : value;
  }
  return doc;
}

interface Declaration {
  readonly manifest: InstanceManifest;
  readonly layout: InstanceLayout;
}

function declare(doc: unknown = baseDoc()): Declaration {
  const manifest = parseManifest(doc, { source: 'the plan gate' });
  return { manifest, layout: derive(manifest) };
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * Host states
 * ──────────────────────────────────────────────────────────────────────────────────── */

/** A fixed clock. The plan reads no clock; only the fixtures need one, for rotation. */
const NOW = 1_000_000;
const EARLIER = NOW - 5_000;

/** A host on which nothing of this instance exists. The first run's world. */
function bareHost(): HostState {
  return { users: [], groups: [], entries: {}, unitEnabled: false, unitActive: false };
}

function withEntries(host: HostState, entries: Record<string, PathObservation>): HostState {
  return { ...host, entries: { ...host.entries, ...entries } };
}

/**
 * ONE APPLY, SIMULATED. It is deliberately as dumb as `apply.ts` is supposed to be: it
 * performs what each action says and decides nothing, so a host state built from it is the
 * host the provisioner actually produces rather than the one a fixture author imagined.
 */
function simulate(host: HostState, actions: readonly Action[], layout: InstanceLayout): HostState {
  const entries: Record<string, PathObservation> = { ...host.entries };
  const users = [...host.users];
  const groups = [...host.groups];
  let unitEnabled = host.unitEnabled;
  let unitActive = host.unitActive;
  let htpasswdUsers = host.htpasswdUsers;
  // THE IDENTITY LEDGER (LEAD-1b) — what `getent` would report after the run: uids and gids
  // handed out in order, `--groups` and `gpasswd -a` memberships, `usermod --lock
  // --expiredate`: kept as the ACCOUNTS useradd/usermod leave, read back by the real parser.
  let ledgerAccounts: FakeAccount[] = [...(host.agentLedger?.accounts ?? [])].map(account => ({
    ...useraddAccount(account.name, account.uid, account.gid, account.gecos),
    ...(account.retired ? { password: '!!', expire: '1' } : {}),
  }));
  const ledgerGroups = [...(host.agentLedger?.groups ?? [])].map(group => ({ ...group, members: [...group.members] }));
  const enabledSockets = new Set(host.enabledSockets ?? []);
  let nextId = 20_000 + ledgerAccounts.length + ledgerGroups.length;
  const groupNamed = (name: string) => {
    let group = ledgerGroups.find(entry => entry.name === name);
    if (!group) {
      group = { name, gid: nextId++, members: [] };
      ledgerGroups.push(group);
    }
    return group;
  };
  const flag = (argv: readonly string[], name: string) => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : undefined;
  };

  for (const action of actions) {
    switch (action.kind) {
      case 'group':
        groups.push(action.name);
        groupNamed(action.name);
        break;
      case 'user': {
        users.push(action.name);
        ledgerAccounts.push(useraddAccount(action.name, nextId++, groupNamed(action.group).gid, flag(action.argv, '--comment') ?? ''));
        if (action.supplementary) groupNamed(action.supplementary).members.push(action.name);
        break;
      }
      case 'archive':
        for (const path of Object.keys(entries)) {
          if (path === action.from || path.startsWith(`${action.from}/`)) delete entries[path];
        }
        break;
      case 'unlink':
        delete entries[action.path];
        break;
      case 'dir':
        entries[action.path] = {
          type: 'dir',
          mode: action.mode,
          owner: action.owner,
          group: action.group,
          empty: true,
        };
        break;
      case 'symlink':
        entries[action.path] = {
          type: 'symlink',
          target: action.target,
          owner: action.owner,
          group: action.group,
        };
        break;
      case 'file': {
        if (action.disposition === 'awaiting') break; // only a human can place this one
        const previous = entries[action.path];
        // The opaque sources are opaque here too: the simulator never invents a credential,
        // which is what keeps this fixture honest about what a HostState may hold.
        const content =
          action.content.source === 'literal' || action.content.source === 'receipt'
            ? settleReceipt(action.content.body, path => entries[path])
            : (previous?.content ?? '(opaque, never observed)');
        if (action.content.source === 'htpasswd') {
          htpasswdUsers = [...action.content.users.map(user => user.name), ...action.content.keep];
        }
        entries[action.path] = {
          type: 'file',
          mode: action.mode,
          owner: action.owner,
          group: action.group,
          content,
          mtimeMs: NOW,
        };
        break;
      }
      case 'exec':
        if (action.step === 'unit_enable') unitEnabled = true;
        if (action.step === 'unit_start' || action.step === 'unit_restart') unitActive = true;
        if (action.step === 'daemon_stop') unitActive = false;
        if (action.step === 'identity_membership') {
          const group = groupNamed(action.argv[3] as string);
          if (!group.members.includes(action.argv[2] as string)) group.members.push(action.argv[2] as string);
        }
        if (action.step === 'identity_lock') {
          const name = action.argv[action.argv.length - 1];
          ledgerAccounts = ledgerAccounts.map(entry => (entry.name === name ? usermodAccount(entry, action.argv) : entry));
        }
        if (action.step === 'agent_sockets_enable') for (const socket of action.argv.slice(3)) enabledSockets.add(socket);
        if (action.step === 'agent_sockets_disable') for (const socket of action.argv.slice(3)) enabledSockets.delete(socket);
        // systemd-tmpfiles --create <file>: every `d` line of the file as written, as root does it.
        if (action.step === 'agent_tmpfiles_create') {
          for (const line of String(entries[action.argv[2] as string]?.content ?? '').split('\n')) {
            const [type, path, mode, owner, group] = line.trim().split(/\s+/);
            if (type !== 'd' || !path || !mode || !owner || !group) continue;
            entries[path] = { type: 'dir', mode: Number.parseInt(mode, 8), owner, group, empty: true };
          }
        }
        break;
    }
  }

  // The rest of the observation is carried through unchanged — an apply does not stop the
  // observer from having listed the vhost directories, and `vhostDirEntries` in particular
  // must survive, or a fixture would forget the files a dropped site left behind.
  return markNonEmpty({
    ...host,
    users,
    groups,
    entries,
    // As `observeHost` lists them (a real turn-HOME dir with no listing is a planned problem).
    turnHomeEntries: simulatedTurnHomeListings(layout.agentStateRoot, entries, host.turnHomeEntries),
    unitEnabled,
    unitActive,
    htpasswdUsers,
    agentLedger: fakeLedger(layout, ledgerAccounts, ledgerGroups),
    enabledSockets: [...enabledSockets],
  });
}

/** A directory holding anything is not empty — which is what §5's refusal turns on. */
function markNonEmpty(host: HostState): HostState {
  const entries: Record<string, PathObservation> = { ...host.entries };
  for (const [path, observation] of Object.entries(entries)) {
    if (observation.type !== 'dir') continue;
    const holds = Object.keys(entries).some(other => other !== path && other.startsWith(`${path}/`));
    entries[path] = { ...observation, empty: !holds };
  }
  return { ...host, entries };
}

/** The operator does their half: every credential the provisioner cannot invent is placed. */
function placeOperatorFiles(host: HostState, actions: readonly Action[]): HostState {
  const entries: Record<string, PathObservation> = { ...host.entries };
  for (const action of actions) {
    if (action.kind !== 'file' || action.disposition !== 'awaiting') continue;
    entries[action.path] = {
      type: 'file',
      mode: action.mode,
      owner: action.owner,
      group: action.group,
      content: '(a credential, never read into a HostState)',
      mtimeMs: EARLIER,
    };
  }
  return markNonEmpty({ ...host, entries });
}

/**
 * RUN THE THING UNTIL IT STOPS CHANGING — and report how many applies that took.
 *
 * Two is the honest answer and the fixture asserts it: the first run cannot generate the
 * htpasswd because the operator's password file is not on the host yet, and the second one
 * can. A third would mean something in the plan is not idempotent.
 */
function settle(decl: Declaration, start: HostState = bareHost()): { host: HostState; rounds: number } {
  let host = start;
  for (let round = 1; round <= 5; round++) {
    const actions = plan(decl.layout, decl.manifest, host);
    if (actions.length === 0) return { host, rounds: round - 1 };
    host = placeOperatorFiles(simulate(host, actions, decl.layout), actions);
  }
  throw new Error('the plan never settled in five applies');
}

function planFor(decl: Declaration, host: HostState): Action[] {
  return plan(decl.layout, decl.manifest, host);
}

function files(actions: readonly Action[]): FileAction[] {
  return actions.filter((action): action is FileAction => action.kind === 'file');
}

function fileAt(actions: readonly Action[], path: string): FileAction | undefined {
  return files(actions).find(action => action.path === path);
}

function execSteps(actions: readonly Action[]): string[] {
  return actions.filter(action => action.kind === 'exec').map(action => action.step);
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * 1. Identities — defect 3, made unwritable
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('identities', () => {
  test('the group is created BEFORE the user that names it', () => {
    const decl = declare();
    const actions = planFor(decl, bareHost());
    const groupIndex = actions.findIndex(action => action.kind === 'group');
    const userIndex = actions.findIndex(action => action.kind === 'user');

    expect(groupIndex).toBeGreaterThanOrEqual(0);
    expect(userIndex).toBeGreaterThanOrEqual(0);
    expect(groupIndex).toBeLessThan(userIndex);
  });

  test('no useradd is ever planned without --gid naming the instance group', () => {
    // Over the whole matrix, not one host: the interesting case is the host where the
    // group already exists and only the user is created — precisely the state in which
    // `useradd` with no `--gid` would have looked fine.
    const decl = declare();
    const hosts: HostState[] = [
      bareHost(),
      { ...bareHost(), groups: [decl.layout.identity.group] },
      { ...bareHost(), users: ['someone-else'], groups: ['unrelated'] },
    ];
    for (const host of hosts) {
      for (const action of planFor(decl, host)) {
        if (action.kind !== 'user') continue;
        const gid = action.argv.indexOf('--gid');
        expect(gid).toBeGreaterThan(0);
        expect(action.argv[gid + 1]).toBe(decl.layout.identity.group);
        expect(action.group).toBe(decl.layout.identity.group);
      }
    }
  });

  test('an existing identity is left alone — no usermod, no groupmod, no second useradd', () => {
    // A converged host: the service user and group, and the site's identity with its private
    // group (the service user a member) — the ledger `getent` reports. Nothing is re-created,
    // nothing is modified: the existing accounts are VERIFIED (identities.ts), not rebuilt.
    const decl = declare();
    const settled = settle(decl).host;
    const actions = planFor(decl, settled);
    expect(actions.some(action => action.kind === 'user' || action.kind === 'group')).toBe(false);
    expect(actions.some(action => action.kind === 'exec' && action.argv[0] === 'usermod')).toBe(false);
  });

  test('each declared SITE gets its own identity: private group, account, then the daemon joins (LEAD-1b)', () => {
    // The retired per-museum agent user is NEVER created — a host that has only the service
    // user plans one identity per declared site, and nothing named `dedalo-agent-*`.
    const decl = declare();
    const host: HostState = {
      ...bareHost(),
      users: [decl.layout.identity.user],
      groups: [decl.layout.identity.group],
    };
    const actions = planFor(decl, host);
    const users = actions.filter((action): action is UserAction => action.kind === 'user');
    expect(users.map(action => action.name)).toEqual(['dedalo-a-gate_1']);
    const [identity] = users;
    expect(identity?.group).toBe(decl.layout.identity.group);
    expect(identity?.supplementary).toBe('dedalo-a-gate_1');
    expect(identity?.argv).toContain('dedalo site one');
    const order = actions.map(action =>
      action.kind === 'group' ? `group ${action.name}` : action.kind === 'user' ? `user ${action.name}` : action.kind === 'exec' ? action.argv.join(' ') : '',
    );
    expect(order.indexOf('group dedalo-a-gate_1')).toBeLessThan(order.indexOf('user dedalo-a-gate_1'));
    expect(order.indexOf('user dedalo-a-gate_1')).toBeLessThan(order.indexOf(`gpasswd -a ${decl.layout.identity.user} dedalo-a-gate_1`));
    expect(actions.some(action => 'argv' in action && action.argv.includes(decl.layout.identity.agentUser))).toBe(false);
  });

  test('an ADOPTED identity still gets its group when the host lacks one', () => {
    // The declaration names a user that already exists and a group that does not — the
    // shape a hand-built install arrives in, and the one where the unit's Group= is a boot
    // failure waiting to happen.
    const decl = declare(docWith({ identity: { user: 'legacy-builder', group: 'legacy-builder' } }));
    const host: HostState = {
      ...bareHost(),
      users: ['legacy-builder'],
      groups: [],
    };
    const actions = planFor(decl, host);
    const group = actions.find(action => action.kind === 'group');
    expect(group?.kind === 'group' && group.name).toBe('legacy-builder');
    // The only account created is the SITE identity, never the adopted service user again.
    expect(actions.filter(action => action.kind === 'user').map(action => (action as UserAction).name)).toEqual(['dedalo-a-gate_1']);
  });

  test('no useradd creates a HOME: the service user has none, a site identity\'s are per door', () => {
    const decl = declare();
    for (const user of planFor(decl, bareHost()).filter((action): action is UserAction => action.kind === 'user')) {
      expect({ name: user.name, home: user.home }).toEqual({ name: user.name, home: '/nonexistent' });
      expect(user.argv).toContain('--no-create-home');
      expect(user.argv).toContain('--system');
    }
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 2. The tree — every writable path, and every matrix row
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('the tree', () => {
  test('every ReadWritePaths= entry gets a directory action', () => {
    // Asserted over a declaration whose roots have been moved OFF the defaults and whose
    // second site lives outside the webspace base, because naming the base instead of the
    // sites is exactly the shortcut that produced the original EROFS.
    const decl = declare(
      docWith({
        roots: { audit: '/srv/audit/gate', workspaces: '/data/gate/workspaces' },
        webspace_base: '/srv/www',
        sites: [
          { slug: 'one', domain: 'one.example.org' },
          { slug: 'two', domain: 'two.example.org', webspace: '/srv/legacy/two' },
        ],
      }),
    );
    const actions = planFor(decl, bareHost());
    const dirs = new Set(actions.filter(action => action.kind === 'dir').map(action => action.path));
    // What is in /run — the socket folder and the sites' egress base — is created by
    // systemd-tmpfiles from the rendered tmpfiles.d file (applied before the daemon starts),
    // never by a plan `dir` action: it must be a `d` line of THAT file.
    const tmpfiles = actions.find(
      (action): action is Extract<(typeof actions)[number], { kind: 'file' }> =>
        action.kind === 'file' && action.path === decl.layout.agentTmpfilesPath,
    );
    const tmpfilesLines = tmpfiles?.content.source === 'literal' ? tmpfiles.content.body.split('\n') : [];
    const uncreated: string[] = [];
    for (const writable of readWritePaths(decl.layout)) {
      if (dirs.has(writable)) continue;
      if (tmpfilesLines.some(line => line.startsWith(`d ${writable} `))) continue;
      uncreated.push(writable);
    }
    expect(uncreated).toEqual([]);
    expect(actions.some(action => action.kind === 'exec' && action.step === 'agent_tmpfiles_create')).toBe(true);
  });

  test('every directory row of the matrix is planned with its own owner, group and mode', () => {
    const decl = declare();
    const actions = planFor(decl, bareHost());
    const byPath = new Map(
      actions.filter(action => action.kind === 'dir').map(action => [action.path, action]),
    );

    const expected: [string, ModeKey][] = [
      [decl.layout.configDir, 'configDir'],
      [decl.layout.secretsDir, 'secretsDir'],
      [decl.layout.stateDir, 'stateDir'],
      [decl.layout.roots.workspaces, 'workspaces'],
      [decl.layout.roots.audit, 'auditDir'],
      [decl.layout.agentStateRoot, 'agentStateRoot'],
      [decl.layout.retiredDir, 'retired'],
      [join(decl.layout.agentStateRoot, 's1'), 'agentStateSite'],
      // S3-HOME: the turn HOME is root's, with only `state/` the identity's.
      [join(decl.layout.agentStateRoot, 's1', 'turn'), 'agentTurnHome'],
      [join(decl.layout.agentStateRoot, 's1', 'turn', 'state'), 'agentTurnState'],
      [join(decl.layout.agentStateRoot, 's1', 'turn', '.config'), 'agentTurnConfig'],
      [join(decl.layout.agentStateRoot, 's1', 'build'), 'agentHome'],
      [decl.layout.sites[0]!.webspace, 'webspace'],
      [decl.layout.sites[0]!.releasesDir('preprod'), 'releases'],
      [decl.layout.sites[0]!.releasesDir('prod'), 'releases'],
    ];

    for (const [path, modeKey] of expected) {
      const action = byPath.get(path);
      expect({ path, kind: action?.kind }).toEqual({ path, kind: 'dir' });
      if (action?.kind !== 'dir') continue;
      expect(action.modeKey).toBe(modeKey);
      expect(action.mode).toBe(MODES[modeKey].mode);
      expect(action.changes).toContain('create');
    }
    // The BUILD HOME, and the turn HOME's `state/`, are the SITE identity's — never the service
    // user's; the turn HOME itself is root's (S3-HOME), so nothing at HOME level is agent-writable.
    expect(byPath.get(join(decl.layout.agentStateRoot, 's1', 'build'))?.owner).toBe('dedalo-a-gate_1');
    expect(byPath.get(join(decl.layout.agentStateRoot, 's1', 'turn', 'state'))?.owner).toBe('dedalo-a-gate_1');
    expect(byPath.get(join(decl.layout.agentStateRoot, 's1', 'turn'))?.owner).toBe('root');
  });

  test('the release STORE itself is planned, not left to an implicit mkdir -p', () => {
    // `.releases` created as a side effect of `mkdir -p .releases/web` would be 0755
    // root:root: no setgid, so every release the daemon writes carries the wrong group and
    // the web server 403s on a site that published successfully.
    const decl = declare();
    const store = decl.layout.sites[0]!.releasesDir('prod').replace(/\/[^/]+$/, '');
    const action = planFor(decl, bareHost()).find(a => a.kind === 'dir' && a.path === store);
    expect(action?.kind).toBe('dir');
    if (action?.kind !== 'dir') return;
    expect(action.mode).toBe(MODES.releases.mode);
    expect(action.mode & 0o2000).toBe(0o2000); // setgid, compared as a bit and not a word
  });

  test('the webspace keeps its setgid bit and its closed world bits', () => {
    const decl = declare();
    const action = planFor(decl, bareHost()).find(
      a => a.kind === 'dir' && a.path === decl.layout.sites[0]!.webspace,
    );
    if (action?.kind !== 'dir') throw new Error('no webspace action');
    expect(action.mode).toBe(0o2750);
    expect(action.owner).toBe(decl.layout.identity.user);
    expect(action.group).toBe(decl.layout.identity.webGroup);
  });

  test('a directory that is already right produces NO action, and a drifted mode produces one', () => {
    const decl = declare();
    const path = decl.layout.roots.workspaces;
    const correct: PathObservation = {
      type: 'dir',
      mode: MODES.workspaces.mode,
      owner: decl.layout.identity.user,
      group: decl.layout.identity.group,
      empty: true,
    };
    const rightHost = withEntries(bareHost(), { [path]: correct });
    expect(planFor(decl, rightHost).some(a => a.kind === 'dir' && a.path === path)).toBe(false);

    const looseHost = withEntries(bareHost(), { [path]: { ...correct, mode: 0o755 } });
    const drifted = planFor(decl, looseHost).find(a => a.kind === 'dir' && a.path === path);
    expect(drifted?.kind === 'dir' && drifted.changes).toEqual(['mode']);
  });

  test('a FILE where a root must be is refused, and nothing is planned', () => {
    const decl = declare();
    const host = withEntries(bareHost(), {
      [decl.layout.roots.workspaces]: { type: 'file', mode: 0o644, owner: 'root', group: 'root' },
    });
    expect(() => planFor(decl, host)).toThrow(/must be a directory/);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 3. The marker law (§5)
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('the marker law', () => {
  // The daemon's roots and every webspace. NOT the retired shared agent HOME (archived by
  // the plan, never claimed) and not the agent state root (root's, written by no daemon).
  const marked = (layout: InstanceLayout) => [
    layout.roots.workspaces,
    layout.roots.audit,
    ...layout.sites.map(site => site.webspace),
  ];

  test('every root is planted with a marker naming this instance and nothing else', () => {
    const decl = declare();
    const actions = planFor(decl, bareHost());
    for (const root of marked(decl.layout)) {
      const action = fileAt(actions, join(root, INSTANCE_MARKER));
      expect(action?.disposition).toBe('create');
      expect(action?.content).toEqual({
        source: 'literal',
        body: markerContent(decl.layout.instance),
      });
      // Root-owned: a claim the daemon could rewrite is not a claim.
      expect(action?.owner).toBe('root');
    }
  });

  test('a NON-EMPTY root that declares nothing is REFUSED by name', () => {
    const decl = declare();
    const root = decl.layout.roots.workspaces;
    const host = withEntries(bareHost(), {
      [root]: { type: 'dir', mode: MODES.workspaces.mode, owner: decl.layout.identity.user, group: decl.layout.identity.group, empty: false },
    });
    expect(() => planFor(decl, host)).toThrow(new RegExp(root));
    expect(() => planFor(decl, host)).toThrow(/no marker/);
  });

  test("a NON-EMPTY root marked for ANOTHER instance is refused, naming what it found", () => {
    const decl = declare();
    const root = decl.layout.sites[0]!.webspace;
    const host = withEntries(bareHost(), {
      [root]: { type: 'dir', mode: MODES.webspace.mode, owner: decl.layout.identity.user, group: decl.layout.identity.webGroup, empty: false },
      [join(root, INSTANCE_MARKER)]: { type: 'file', mode: 0o644, owner: 'root', group: 'root', content: markerContent('another-museum') },
    });
    expect(() => planFor(decl, host)).toThrow(/another-museum/);
  });

  test('an EMPTY unmarked root is adopted and marked — a clean host is not punished', () => {
    const decl = declare();
    const root = decl.layout.roots.audit;
    const host = withEntries(bareHost(), {
      [root]: { type: 'dir', mode: MODES.auditDir.mode, owner: 'root', group: decl.layout.identity.group, empty: true },
    });
    const actions = planFor(decl, host);
    expect(fileAt(actions, join(root, INSTANCE_MARKER))?.disposition).toBe('create');
  });

  test('the audit FILE is created once and never rewritten, whatever it holds', () => {
    const decl = declare();
    const created = fileAt(planFor(decl, bareHost()), decl.layout.auditFile);
    expect(created?.disposition).toBe('create');
    expect(created?.owner).toBe(decl.layout.identity.user);
    expect(created?.mode).toBe(MODES.auditFile.mode);

    // A log with lines in it. A "drifted" audit trail is a working one.
    const host = withEntries(bareHost(), {
      [decl.layout.auditFile]: {
        type: 'file',
        mode: MODES.auditFile.mode,
        owner: decl.layout.identity.user,
        group: decl.layout.identity.group,
        content: '{"event":"session.start"}\n',
      },
    });
    expect(fileAt(planFor(decl, host), decl.layout.auditFile)).toBeUndefined();
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 4. The served links
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('the served links', () => {
  test('each surface gets a relative link into its own release store, owned by the daemon', () => {
    const decl = declare();
    const actions = planFor(decl, bareHost());
    const site = decl.layout.sites[0]!;
    for (const surface of SURFACES) {
      const link = actions.find(a => a.kind === 'symlink' && a.path === site.linkPath(surface));
      expect(link?.kind).toBe('symlink');
      if (link?.kind !== 'symlink') continue;
      expect(link.target.startsWith('/')).toBe(false); // relocatable, as promote.ts requires
      expect(join(site.webspace, link.target)).toBe(site.releasesDir(surface));
      // Link and target share an owner, or Apache's SymLinksIfOwnerMatch will not follow it.
      expect(link.owner).toBe(decl.layout.identity.user);
      expect(link.group).toBe(decl.layout.identity.webGroup);
    }
  });

  test('an EXISTING link is never re-pointed — a published site is not rolled back by a re-apply', () => {
    const decl = declare();
    const site = decl.layout.sites[0]!;
    const host = withEntries(bareHost(), {
      [site.linkPath('prod')]: {
        type: 'symlink',
        target: '.releases/web/20260829T101010101Z-000001',
        owner: decl.layout.identity.user,
        group: decl.layout.identity.webGroup,
      },
    });
    expect(planFor(decl, host).some(a => a.kind === 'symlink' && a.path === site.linkPath('prod'))).toBe(
      false,
    );
  });

  test('a DIRECTORY standing where a served link belongs is refused', () => {
    // promote.ts swaps the link with rename(2), which cannot replace a directory: every
    // publish would fail, at publish time, on a museum's site.
    const decl = declare();
    const site = decl.layout.sites[0]!;
    const host = withEntries(bareHost(), {
      [site.linkPath('preprod')]: { type: 'dir', mode: 0o755, owner: 'root', group: 'root', empty: true },
    });
    expect(() => planFor(decl, host)).toThrow(/must be a symlink/);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 5. Credentials — minted once, never rewritten, never printed
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('credentials', () => {
  test('the shared bearer is minted when absent, at the path the engine fragment names', () => {
    const decl = declare();
    const path = decl.layout.secretPath(SERVICE_TOKEN_KEY);
    const action = fileAt(planFor(decl, bareHost()), path);
    expect(action?.disposition).toBe('create');
    expect(action?.content.source).toBe('random');
    expect(action?.owner).toBe('root');
    expect(action?.group).toBe('root');
    expect(action?.mode).toBe(0o600);
    // The recipe is in the plan; the value never is, because plan() cannot draw one.
    expect(JSON.stringify(action)).not.toMatch(/[A-Za-z0-9_-]{32,}/);
  });

  test("a declaration that names its own SERVICE_TOKEN file is minted THERE, not twice", () => {
    const pinned = '/etc/creds/gate/SERVICE_TOKEN';
    const decl = declare(docWith({ secrets: { SERVICE_TOKEN: pinned } }));
    const minted = files(planFor(decl, bareHost())).filter(a => a.content.source === 'random');
    expect(minted).toHaveLength(1);
    expect(minted[0]!.path).toBe(pinned);
  });

  test('a declared credential the provisioner cannot invent is AWAITING, not created', () => {
    const decl = declare(docWith({ secrets: { ANTHROPIC_API_KEY: '/etc/creds/ANTHROPIC_API_KEY' } }));
    const action = fileAt(planFor(decl, bareHost()), '/etc/creds/ANTHROPIC_API_KEY');
    expect(action?.disposition).toBe('awaiting');
    expect(action?.content).toEqual({ source: 'operator' });
    expect(changesTheHost(action!)).toBe(false);
  });

  test('a credential is NEVER planned for rewrite, on any host state', () => {
    const decl = declare(docWith({ secrets: { ANTHROPIC_API_KEY: '/etc/creds/ANTHROPIC_API_KEY' } }));
    const secretPaths = new Set([
      decl.layout.secretPath(SERVICE_TOKEN_KEY),
      '/etc/creds/ANTHROPIC_API_KEY',
      '/etc/creds/PREPROD_PASSWORD',
    ]);
    const hosts: HostState[] = [
      bareHost(),
      settle(decl).host,
      // Present, but with the modes an operator left behind: still never a content rewrite.
      withEntries(bareHost(), {
        [decl.layout.secretPath(SERVICE_TOKEN_KEY)]: {
          type: 'file',
          mode: 0o644,
          owner: 'root',
          group: 'staff',
          content: '(opaque)',
        },
      }),
    ];
    for (const host of hosts) {
      for (const action of files(planFor(decl, host))) {
        if (!secretPaths.has(action.path)) continue;
        expect(action.disposition).not.toBe('rewrite');
        expect(action.content.source).not.toBe('literal');
      }
    }
  });

  test('a credential inside the provisioner\'s own directory has its access re-asserted', () => {
    const decl = declare();
    const path = decl.layout.secretPath(SERVICE_TOKEN_KEY);
    const host = withEntries(bareHost(), {
      [path]: { type: 'file', mode: 0o644, owner: 'root', group: 'root', content: '(opaque)' },
    });
    const action = fileAt(planFor(decl, host), path);
    expect(action?.disposition).toBe('metadata');
    expect(action?.mode).toBe(0o600);
  });

  test("a credential the operator placed OUTSIDE the instance's directories is not chowned", () => {
    // The provisioner asserts modes on the tree it derives. Re-owning a file somewhere else
    // on the host to root:root 0600 would break whatever else was reading it.
    const decl = declare(docWith({ secrets: { ANTHROPIC_API_KEY: '/opt/shared/ANTHROPIC_API_KEY' } }));
    const host = withEntries(bareHost(), {
      '/opt/shared/ANTHROPIC_API_KEY': {
        type: 'file',
        mode: 0o640,
        owner: 'ops',
        group: 'ops',
        content: '(opaque)',
      },
    });
    expect(fileAt(planFor(decl, host), '/opt/shared/ANTHROPIC_API_KEY')).toBeUndefined();
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 6. The rendered artifacts and their drift
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('rendered artifacts', () => {
  test('every artifact renderAll produces is planned, with the access the renderer resolved', () => {
    const decl = declare();
    const actions = planFor(decl, bareHost());
    // Rendered with the plan's OWN host facts (which ordinal each site's identity holds, PID
    // 1's release, the resume epoch — LEAD-1b), exactly as `plan()` renders them.
    const { facts } = agentPlan(decl.layout, bareHost());
    const rendered = renderAll(decl.layout, decl.manifest, facts);
    expect(rendered.some(artifact => artifact.kind === 'agent_units')).toBe(true);
    for (const rendered of renderAll(decl.layout, decl.manifest, facts)) {
      const action = fileAt(actions, rendered.path);
      expect(action?.disposition).toBe('create');
      expect(action?.content).toEqual({ source: 'literal', body: rendered.body });
      expect(action?.owner).toBe(rendered.owner);
      expect(action?.group).toBe(rendered.group);
      expect(action?.mode).toBe(rendered.mode);
      expect(action?.artifactKind).toBe(rendered.kind);
    }
  });

  test("the plan's own owner/mode resolution agrees with the renderer's, row by row", () => {
    // `plan.ts` resolves a MODES row to names in two lines that `render/types.ts` also has,
    // privately. Until that helper is shared, this is what keeps the two copies honest: for
    // EVERY row of the matrix, the plan's answer must equal `artifact()`'s.
    const decl = declare();
    const actions = planFor(decl, bareHost());
    const seen = new Map<ModeKey, { owner: string; group: string; mode: number }>();
    for (const action of actions) {
      if (action.kind === 'dir') seen.set(action.modeKey, action);
      if (action.kind === 'file' && action.modeKey) seen.set(action.modeKey, action);
    }
    expect(seen.size).toBeGreaterThan(5);
    for (const [modeKey, resolved] of seen) {
      // A SITE identity's row (its own HOMEs) has no artifact equivalent: `artifact()` refuses
      // it by design (no host artifact is one site's). Its owner is asserted in 'the tree'.
      if (MODES[modeKey].owner === 'identity') continue;
      const reference = artifact(decl.layout, { kind: 'unit', path: '/tmp/x', mode: modeKey, body: '' });
      expect({ owner: resolved.owner, group: resolved.group, mode: resolved.mode }).toEqual({
        owner: reference.owner,
        group: reference.group,
        mode: reference.mode,
      });
    }
  });

  test('a hand-edited artifact is a REWRITE, named as a hand edit', () => {
    const decl = declare();
    const { host } = settle(decl);
    const unit = host.entries[decl.layout.unitPath]!;
    const edited = withEntries(host, {
      [decl.layout.unitPath]: { ...unit, content: `${unit.content}\n# somebody's local fix\n` },
    });
    const action = fileAt(planFor(decl, edited), decl.layout.unitPath);
    expect(action?.disposition).toBe('rewrite');
    expect(action?.drift).toBe('hand_edited');
    expect(action?.reason).toMatch(/REVERTED/);
  });

  test('RDA-1500: an edited virtual host is planned as a revert, and its own header says that, not a refusal', () => {
    for (const server of ['nginx', 'apache']) {
      const decl = declare(docWith({ web: { server, group: 'www-data' } }));
      const { host } = settle(decl);
      const vhosts = Object.entries(host.entries).filter(([path]) => /\/(nginx|apache2)\/.*dedalo-site-.*\.conf$/.test(path) && host.entries[path]?.type === 'file');
      expect(vhosts.length).toBeGreaterThan(1);
      for (const [path, entry] of vhosts) {
        const edited = withEntries(host, { [path]: { ...entry, content: `${entry.content}\n# somebody's local fix\n` } });
        expect(fileAt(planFor(decl, edited), path)).toMatchObject({ disposition: 'rewrite', drift: 'hand_edited' });
        for (const line of HAND_EDIT_LINES) expect(entry.content).toContain(line);
        expect(entry.content).not.toMatch(/refuse[ds]? (to touch|as a hand edit)/);
      }
    }
  });

  test('an artifact stamped for ANOTHER instance is reported as foreign, not as stale', () => {
    const decl = declare();
    const { host } = settle(decl);
    const foreign = stamp('unit', 'another-museum', '# some other museum\n');
    const action = fileAt(
      planFor(decl, withEntries(host, {
        [decl.layout.unitPath]: { ...host.entries[decl.layout.unitPath]!, content: foreign },
      })),
      decl.layout.unitPath,
    );
    expect(action?.drift).toBe('foreign');
  });

  test('a file with no stamp at all is reported as unstamped', () => {
    const decl = declare();
    const { host } = settle(decl);
    const action = fileAt(
      planFor(decl, withEntries(host, {
        [decl.layout.envFile]: { ...host.entries[decl.layout.envFile]!, content: 'PORT=1\n' },
      })),
      decl.layout.envFile,
    );
    expect(action?.drift).toBe('unstamped');
  });

  test('a changed DECLARATION makes the artifact stale, not hand-edited', () => {
    const before = declare();
    const { host } = settle(before);
    const after = declare(docWith({ resources: { memory_max: '8G' } }));
    const action = fileAt(planFor(after, host), after.layout.unitPath);
    expect(action?.disposition).toBe('rewrite');
    expect(action?.drift).toBe('stale');
  });

  test('an artifact whose bytes are right but whose access is not is METADATA, not a rewrite', () => {
    const decl = declare();
    const { host } = settle(decl);
    const env = host.entries[decl.layout.envFile]!;
    const action = fileAt(
      planFor(decl, withEntries(host, { [decl.layout.envFile]: { ...env, mode: 0o644 } })),
      decl.layout.envFile,
    );
    expect(action?.disposition).toBe('metadata');
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 7. The preprod password file
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('the preprod password file', () => {
  test('it is not generated until every reviewer password is on the host', () => {
    const decl = declare();
    const first = planFor(decl, bareHost());
    expect(fileAt(first, decl.layout.htpasswd)).toBeUndefined();
    expect(fileAt(first, '/etc/creds/PREPROD_PASSWORD')?.disposition).toBe('awaiting');
  });

  test('it is generated from the password FILES, and carries no password and no hash', () => {
    const decl = declare();
    const host = placeOperatorFiles(bareHost(), planFor(decl, bareHost()));
    const action = fileAt(planFor(decl, host), decl.layout.htpasswd);
    expect(action?.disposition).toBe('create');
    expect(action?.content).toEqual({
      source: 'htpasswd',
      users: [{ name: 'preview', passwordFile: '/etc/creds/PREPROD_PASSWORD' }],
      keep: [],
    });
    expect(action?.group).toBe(decl.layout.identity.webGroup);
    expect(action?.mode).toBe(MODES.htpasswd.mode);
  });

  test('a settled file is not re-hashed — a salted bcrypt would drift on every single run', () => {
    const decl = declare();
    const { host } = settle(decl);
    expect(fileAt(planFor(decl, host), decl.layout.htpasswd)).toBeUndefined();
  });

  test('adding a reviewer rewrites it; the reason names the declared set', () => {
    const decl = declare();
    const { host } = settle(decl);
    const grown = declare(
      docWith({
        serving: {
          ...baseDoc().serving,
          preprod: {
            enabled: true,
            auth: {
              mode: 'htpasswd',
              users: [
                { name: 'preview', password_file: '/etc/creds/PREPROD_PASSWORD' },
                { name: 'curator', password_file: '/etc/creds/CURATOR_PASSWORD' },
              ],
            },
          },
        },
      }),
    );
    const withPasswords = withEntries(host, {
      '/etc/creds/CURATOR_PASSWORD': { type: 'file', mode: 0o600, owner: 'root', group: 'root', content: '(opaque)', mtimeMs: EARLIER },
    });
    const action = fileAt(planFor(grown, withPasswords), grown.layout.htpasswd);
    expect(action?.disposition).toBe('rewrite');
    expect(action?.reason).toMatch(/curator/);
  });

  test('a ROTATED password rewrites it — a newer password file than the hash', () => {
    const decl = declare();
    const { host } = settle(decl);
    const rotated = withEntries(host, {
      '/etc/creds/PREPROD_PASSWORD': {
        ...host.entries['/etc/creds/PREPROD_PASSWORD']!,
        mtimeMs: NOW + 60_000,
      },
    });
    const action = fileAt(planFor(decl, rotated), decl.layout.htpasswd);
    expect(action?.disposition).toBe('rewrite');
    expect(action?.reason).toMatch(/rotated/);
  });

  /**
   * RDA-576: the file moved into place is OLDER than the hash made from the one it replaces
   * (`mv`, `cp -p`, a restore), so no comparison of dates sees it.
   */
  test('a password file replaced by an OLDER one rewrites it too, once', () => {
    const decl = declare();
    const { host } = settle(decl);
    const old = host.entries['/etc/creds/PREPROD_PASSWORD']!;
    const moved = withEntries(host, { '/etc/creds/PREPROD_PASSWORD': { ...old, ino: 4242, mtimeMs: EARLIER - 60_000 } });
    const actions = planFor(decl, moved);
    expect(fileAt(actions, decl.layout.htpasswd)?.disposition).toBe('rewrite');
    // The daemon does not read a reviewer's password: it is not restarted for one.
    expect(actions.filter(action => action.kind === 'exec')).toEqual([]);
    expect(planFor(decl, simulate(moved, actions, decl.layout))).toEqual([]);
  });

  /**
   * RDA-616: with the drafts off the plan made no hash, and the receipt still recorded the new
   * password file as the one it was made from — so the old password was valid for good.
   */
  test('a password rotated while the drafts are off reaches the hash, then or when they come back', () => {
    const decl = declare();
    const base = baseDoc();
    const off = declare(docWith({ serving: { ...base.serving, preprod: { ...base.serving.preprod, enabled: false } } }));
    const passwordFile = '/etc/creds/PREPROD_PASSWORD';
    const settledOff = settle(off, settle(decl).host).host;
    const rotated = withEntries(settledOff, { [passwordFile]: { ...settledOff.entries[passwordFile]!, ino: 4242 } });

    // The retired draft vhost still reads the file, so the rotation reaches it now, once.
    const actions = planFor(off, rotated);
    expect(fileAt(actions, off.layout.htpasswd)?.disposition).toBe('rewrite');
    const applied = simulate(rotated, actions, off.layout);
    expect(planFor(off, applied)).toEqual([]);
    expect(fileAt(planFor(decl, applied), decl.layout.htpasswd)).toBeUndefined();

    // With no file to rewrite, nothing is made — and nothing is claimed: a file put back from
    // before the rotation is made again.
    const htpasswd = rotated.entries[decl.layout.htpasswd]!;
    const { [decl.layout.htpasswd]: _gone, ...without } = rotated.entries;
    const removed = settle(off, { ...rotated, entries: { ...without, [off.layout.unitPath]: { ...without[off.layout.unitPath]!, content: '' } } }).host;
    expect(removed.entries[decl.layout.htpasswd]).toBeUndefined();
    const back = withEntries(removed, { [decl.layout.htpasswd]: htpasswd });
    expect(fileAt(planFor(decl, back), decl.layout.htpasswd)?.disposition).toBe('rewrite');
  });

  /** RDA-1759: the login that must stop working does, whoever else's password is still awaited. */
  test('a removed reviewer and a rotated password leave the file while a NEW reviewer has no password yet', () => {
    const reviewers = (...names: string[]) => {
      const base = baseDoc();
      const users = names.map(name => ({ name, password_file: `/etc/creds/${name}` }));
      return declare(docWith({ serving: { ...base.serving, preprod: { ...base.serving.preprod, enabled: true, auth: { mode: 'htpasswd', users } } } }));
    };
    const { host } = settle(reviewers('external_a', 'curator'));
    expect([...(host.htpasswdUsers ?? [])].sort()).toEqual(['curator', 'external_a']);
    const names = (action: FileAction | undefined) => (action?.content.source === 'htpasswd' ? action.content.users.map(user => user.name) : null);

    const replaced = reviewers('curator', 'curator_b');
    const actions = planFor(replaced, host);
    expect(names(fileAt(actions, replaced.layout.htpasswd))).toEqual(['curator']);
    expect(fileAt(actions, '/etc/creds/curator_b')?.reason).toContain('that reviewer cannot open the drafts');
    // Applied, only the awaited file is left to say; and the new reviewer gets in once it is there.
    const applied = simulate(host, actions, replaced.layout);
    expect(files(planFor(replaced, applied)).map(action => action.disposition)).toEqual(['awaiting']);
    const placed = placeOperatorFiles(applied, planFor(replaced, applied));
    expect(names(fileAt(planFor(replaced, placed), replaced.layout.htpasswd))).toEqual(['curator', 'curator_b']);

    const grown = reviewers('external_a', 'curator', 'curator_b');
    const rotated = withEntries(host, { '/etc/creds/curator': { ...host.entries['/etc/creds/curator']!, ino: 4242 } });
    expect(names(fileAt(planFor(grown, rotated), grown.layout.htpasswd))).toEqual(['external_a', 'curator']);

    const nobody = reviewers('curator_b');
    expect(names(fileAt(planFor(nobody, host), nobody.layout.htpasswd))).toEqual([]);
  });

  test('a rotated daemon credential restarts the daemon, once, and says which', () => {
    const decl = declare();
    const { host } = settle(decl);
    for (const [key, path] of Object.entries(credentialSources(decl.layout))) {
      const old = host.entries[path]!;
      const moved = withEntries(host, { [path]: { ...old, ino: 4242 } });
      const actions = planFor(decl, moved);
      const execs = actions.filter(action => action.kind === 'exec');
      expect(execs.map(action => action.step)).toEqual(['unit_restart']);
      expect(execs[0]?.reason).toContain(key);
      // The credential itself is the museum's: nothing writes it.
      expect(fileAt(actions, path)).toBeUndefined();
      expect(planFor(decl, simulate(moved, actions, decl.layout))).toEqual([]);
    }
  });

  /** RDA-1499: the web server reads a certificate at a reload only, and its path does not change at a renewal. */
  test('a certificate replaced at the same path reloads the web server, once', () => {
    const base = baseDoc();
    const pair = { certificate: '/etc/ssl/zz.crt', key: '/etc/ssl/zz.key' };
    const decl = declare(docWith({ serving: { ...base.serving, prod: { tls: { mode: 'files', ...pair } } } }));
    const seen = (print: string) => ({ certificates: { [pair.certificate]: true, [pair.key]: true }, certificateFiles: { [pair.certificate]: print, [pair.key]: 'file:2' } });
    const first = settle(decl, { ...bareHost(), ...seen('file:1') }).host;
    const renewed = { ...first, ...seen('file:9') };
    const actions = planFor(decl, renewed);
    expect(execSteps(actions)).toEqual(['web_configtest', 'web_reload']);
    expect(planFor(decl, { ...simulate(renewed, actions, decl.layout), ...seen('file:9') })).toEqual([]);
  });

  /** RDA-624: an engine update replaces the daemon's code and changes no file the provisioner writes. */
  test('new daemon code restarts the daemon, once, and says so; code nobody could read decides nothing', () => {
    const decl = declare();
    const first = settle(decl, { ...bareHost(), daemonCode: 'code-a' }).host;
    const updated = { ...first, daemonCode: 'code-b' };
    const actions = planFor(decl, updated);
    const execs = actions.filter(action => action.kind === 'exec');
    expect(execs.map(action => action.step)).toEqual(['unit_restart']);
    expect(execs[0]?.reason).toContain('code changed on disk');
    expect(planFor(decl, simulate(updated, actions, decl.layout))).toEqual([]);
    expect(planFor(decl, { ...first, daemonCode: undefined })).toEqual([]);
  });

  test('preprod turned off plans no password file at all', () => {
    const decl = declare(
      docWith({
        serving: { ...baseDoc().serving, preprod: { enabled: false, auth: { mode: 'none' } } },
      }),
    );
    expect(fileAt(planFor(decl, bareHost()), decl.layout.htpasswd)).toBeUndefined();
  });

  test("an adopted declaration that pins a password file and declares no reviewers waits for it", () => {
    const decl = declare(
      docWith({
        serving: {
          ...baseDoc().serving,
          preprod: {
            enabled: true,
            auth: { mode: 'htpasswd', htpasswd: '/etc/legacy/preprod.htpasswd' },
          },
        },
      }),
    );
    const action = fileAt(planFor(decl, bareHost()), '/etc/legacy/preprod.htpasswd');
    expect(action?.disposition).toBe('awaiting');
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 8. systemd and the web server — ordering, and only on a real change
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('systemd and the web server', () => {
  test('a first run reloads systemd, enables and starts, tests the config and reloads — in that order', () => {
    const decl = declare();
    expect(execSteps(planFor(decl, bareHost()))).toEqual([
      // LEAD-1b: the daemon joins the site identity's private group (identity phase), and the
      // site's agent sockets listen before the daemon is started.
      'identity_membership',
      'daemon_reload',
      // The egress directories are root's (tmpfiles.d), there before any door listens.
      'agent_tmpfiles_create',
      'agent_sockets_enable',
      'unit_enable',
      'unit_start',
      'web_configtest',
      'web_reload',
    ]);
  });

  /**
   * A START-LIMITED DAEMON IS STARTABLE (round 5). New code that starts before `provision apply`
   * (a reboot or crash after an in-app update) exits 1 on the retired env keys, and Restart=always
   * + StartLimitBurst=5/300 s puts it at start-limit-hit in ~15 s — where a plain `systemctl start`
   * fails 'Start request repeated too quickly' and apply halts before the web reload and the
   * retire phase. So an enabled daemon that is not running is `reset-failed` IMMEDIATELY before
   * its start; a running one, and a first install (its unit was never started), get none.
   */
  test('an enabled daemon that is not running is reset-failed immediately before unit_start — and only then', () => {
    const decl = declare();
    const { host } = settle(decl);
    const down = planFor(decl, { ...host, unitActive: false });
    const steps = execSteps(down);
    const at = steps.indexOf('unit_start');
    expect(at).toBeGreaterThan(0);
    expect(steps[at - 1]).toBe('unit_reset_failed');
    const reset = down.find(action => action.kind === 'exec' && action.step === 'unit_reset_failed');
    expect(reset?.kind === 'exec' ? reset.argv : null).toEqual(['systemctl', 'reset-failed', decl.layout.unitName]);
    expect(execSteps(planFor(decl, host))).not.toContain('unit_reset_failed');
    expect(execSteps(planFor(decl, bareHost()))).not.toContain('unit_reset_failed');
  });

  /**
   * ENABLED IS NOT LISTENING. A socket that hit its trigger limit is FAILED and stays so; one
   * stopped by hand stays stopped — `is-enabled` says yes to both. The plan starts exactly the
   * enabled sockets that are not active, and nothing on a host where every one listens (or
   * where the observer did not look).
   */
  test('an agent socket that is enabled but NOT listening is started — exactly that one, and only then', () => {
    const decl = declare();
    const { host } = settle(decl);
    const enabled = [...(host.enabledSockets ?? [])].sort();
    expect(enabled.length).toBeGreaterThanOrEqual(3);
    const failed = enabled[1] as string;
    const starts = (activeSockets: readonly string[] | undefined) =>
      planFor(decl, { ...host, ...(activeSockets ? { activeSockets } : {}) })
        .filter(action => action.kind === 'exec' && action.step === 'agent_sockets_start')
        .map(action => (action.kind === 'exec' ? action.argv.join(' ') : ''));
    expect({
      oneFailed: starts(enabled.filter(socket => socket !== failed)),
      allListening: starts(enabled),
      notObserved: starts(undefined),
    }).toEqual({ oneFailed: [`systemctl start ${failed}`], allListening: [], notObserved: [] });
    // …and it is started BEFORE the daemon would be, like every door.
    const order = execSteps(planFor(decl, { ...host, unitActive: false, activeSockets: enabled.filter(socket => socket !== failed) }));
    expect(order.indexOf('agent_sockets_start')).toBeLessThan(order.indexOf('unit_start'));
  });

  /**
   * THE EGRESS DIRECTORIES ARE OBSERVED, not assumed: a settled host whose `/run` lost one, or
   * holds one with another owner, group or mode (a pre-fix daemon-made directory), is repaired
   * by re-applying the rendered tmpfiles.d file — and a host that holds them as declared plans
   * nothing. Without the observation, only a CHANGED file would ever re-apply them.
   */
  test('an egress directory missing or not root’s is repaired from the tmpfiles.d file; a settled one is left alone', () => {
    const decl = declare();
    const { host } = settle(decl);
    const egress = Object.keys(host.entries).filter(path => /\/egress\/s\d+$/.test(path)).sort();
    expect(egress.length).toBeGreaterThanOrEqual(1);
    const dir = egress[0] as string;
    const tmpfiles = (h: HostState) => planFor(decl, h).filter(action => action.kind === 'exec' && action.step === 'agent_tmpfiles_create').length;
    const without = { ...host.entries };
    delete without[dir];
    const drifted = (change: Partial<PathObservation>) => ({ ...host, entries: { ...host.entries, [dir]: { ...(host.entries[dir] as PathObservation), ...change } } });
    expect({
      settled: tmpfiles(host),
      missing: tmpfiles({ ...host, entries: without }),
      daemonOwned: tmpfiles(drifted({ owner: decl.layout.identity.user })),
      wrongGroup: tmpfiles(drifted({ group: decl.layout.identity.group })),
      wrongMode: tmpfiles(drifted({ mode: 0o750 })),
      aLink: tmpfiles(drifted({ type: 'symlink' })),
    }).toEqual({ settled: 0, missing: 1, daemonOwned: 1, wrongGroup: 1, wrongMode: 1, aLink: 1 });
  });

  test('daemon-reload happens ONLY when a unit body actually changed', () => {
    const decl = declare();
    const { host } = settle(decl);
    // A vhost drifted; the unit did not.
    const vhost = decl.layout.sites[0]!.vhostPaths.prod;
    const drifted = withEntries(host, {
      [vhost]: { ...host.entries[vhost]!, content: '# replaced by hand\n' },
    });
    const steps = execSteps(planFor(decl, drifted));
    expect(steps).not.toContain('daemon_reload');
    expect(steps).toEqual(['web_configtest', 'web_reload']);
  });

  test('the configuration test always stands immediately before the reload', () => {
    const decl = declare();
    for (const host of [bareHost(), settle(decl).host]) {
      const steps = execSteps(planFor(decl, host));
      const reload = steps.indexOf('web_reload');
      if (reload === -1) continue;
      expect(steps[reload - 1]).toBe('web_configtest');
    }
  });

  test('nothing is reloaded when no vhost changed', () => {
    const decl = declare();
    const { host } = settle(decl);
    const env = host.entries[decl.layout.envFile]!;
    const drifted = withEntries(host, { [decl.layout.envFile]: { ...env, content: '# gone\n' } });
    expect(execSteps(planFor(decl, drifted))).not.toContain('web_reload');
  });

  test('a rewritten env restarts the daemon, because it reads its environment once', () => {
    const decl = declare();
    const { host } = settle(decl);
    const env = host.entries[decl.layout.envFile]!;
    const drifted = withEntries(host, { [decl.layout.envFile]: { ...env, content: '# gone\n' } });
    const restart = planFor(decl, drifted).find(a => a.kind === 'exec' && a.step === 'unit_restart');
    expect(restart?.kind).toBe('exec');
    expect(restart?.reason).toMatch(/reads it once/);
  });

  test('an Apache host tests and reloads Apache, never nginx', () => {
    const decl = declare(docWith({ web: { server: 'apache', group: 'www-data' } }));
    const actions = planFor(decl, bareHost()).filter(a => a.kind === 'exec');
    const argv = actions.map(a => a.argv.join(' '));
    expect(argv).toContain('apachectl configtest');
    expect(argv.some(line => line.startsWith('nginx'))).toBe(false);
  });

  test('the observer may name the web server unit this distro actually uses', () => {
    const decl = declare(docWith({ web: { server: 'apache', group: 'apache' } }));
    const host = { ...bareHost(), webServerUnit: 'httpd' };
    const reload = planFor(decl, host).find(a => a.kind === 'exec' && a.step === 'web_reload');
    expect(reload?.kind === 'exec' && reload.argv).toEqual(['systemctl', 'reload', 'httpd']);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 8b. THE VHOSTS ARE ENABLED — the difference between a converged host and a served one
 *
 * Until 2026-08-30 this provisioner wrote every vhost into `sites-available/` and no action
 * anywhere linked it into `sites-enabled/`. On Debian — the documented target — a fully
 * converged, fully green provision therefore served NOTHING: nginx reads only the enabled
 * directory, and every gate in this file was green the whole time because every artifact
 * the subsystem knew about was in place.
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('a rendered vhost is a served vhost', () => {
  /** Two sites, so the assertion is "one enable per vhost" and not "an enable exists". */
  function twoSites(): Declaration {
    return declare(
      docWith({
        sites: [
          { slug: 'one', domain: 'one.example.org' },
          { slug: 'two', domain: 'two.example.org' },
        ],
      }),
    );
  }

  test('a two-site instance plans one enabling link per vhost, and the configtest and reload still follow', () => {
    const decl = twoSites();
    const actions = planFor(decl, bareHost());

    const expected = decl.layout.sites
      .flatMap(site => SURFACES.map(surface => site.vhostEnabledPaths[surface]))
      .sort();
    expect(expected.length).toBe(4);

    const enables = actions.filter(
      (action): action is Extract<Action, { kind: 'symlink' }> =>
        action.kind === 'symlink' && expected.includes(action.path),
    );
    expect(
      enables.map(action => action.path).sort(),
      'every vhost this declaration renders must be linked into the directory the web ' +
        'server actually reads. A vhost in sites-available and nothing in sites-enabled is ' +
        'a museum whose domain answers the default host.',
    ).toEqual(expected);

    // The link names its own vhost, RELATIVELY, so the pair survives a chroot or a bind
    // mount — and it names the file for THIS site and surface, not just any of the four.
    for (const site of decl.layout.sites) {
      for (const surface of SURFACES) {
        const action = enables.find(entry => entry.path === site.vhostEnabledPaths[surface]);
        expect(action?.kind).toBe('symlink');
        const target = action?.kind === 'symlink' ? action.target : '';
        expect({ surface, absolute: target.startsWith('/') }).toEqual({ surface, absolute: false });
        expect(resolve(dirname(site.vhostEnabledPaths[surface]), target)).toBe(site.vhostPaths[surface]);
      }
    }

    // AND THE GATING SURVIVES: every enable stands before the configtest, which stands
    // immediately before the reload. A link created after the test would be served without
    // ever having been parsed.
    const steps = execSteps(actions);
    expect(steps.slice(-2)).toEqual(['web_configtest', 'web_reload']);
    const configtest = actions.findIndex(a => a.kind === 'exec' && a.step === 'web_configtest');
    for (const enable of enables) expect(actions.indexOf(enable)).toBeLessThan(configtest);
  });

  test('a host whose vhosts are settled but never enabled is repaired, and reloaded', () => {
    // The exact state the defect left behind on every host it ever provisioned: every
    // artifact correct, `check` reporting nothing to do, and the museum unserved.
    const decl = twoSites();
    const { host } = settle(decl);
    const unenabled = {
      ...host,
      entries: Object.fromEntries(
        Object.entries(host.entries).filter(
          ([path]) => !decl.layout.sites.some(site => SURFACES.some(s => site.vhostEnabledPaths[s] === path)),
        ),
      ),
    };

    const actions = planFor(decl, unenabled);
    expect(actions.filter(action => action.kind === 'symlink').length).toBe(4);
    // No vhost drifted, so the reload is justified by the enabling alone.
    expect(actions.some(action => action.kind === 'file' && action.artifactKind?.endsWith('vhost'))).toBe(false);
    expect(execSteps(actions)).toEqual(['web_configtest', 'web_reload']);
  });

  test('a settled host plans no enabling link at all — the second run is still empty', () => {
    const decl = twoSites();
    const { host } = settle(decl);
    expect(plan(decl.layout, decl.manifest, host)).toEqual([]);
  });

  test('a host that includes its vhost directory directly needs no enabling step', () => {
    // RHEL's conf.d: the two directories are ONE, and writing the file IS enabling it.
    const decl = declare(
      docWith({ paths: { vhost_dir: '/etc/nginx/conf.d', vhost_enabled_dir: '/etc/nginx/conf.d' } }),
    );
    expect(decl.layout.sites[0]!.vhostEnabledPaths.prod).toBe(decl.layout.sites[0]!.vhostPaths.prod);
    expect(planFor(decl, bareHost()).filter(action => action.kind === 'symlink' && action.phase === 'web')).toEqual([]);
    // …and it is still tested and reloaded, because the file itself is the configuration.
    expect(execSteps(planFor(decl, bareHost())).slice(-2)).toEqual(['web_configtest', 'web_reload']);
  });

  test('a COPY of a vhost standing where the link belongs refuses the whole instance', () => {
    const decl = declare();
    const path = decl.layout.sites[0]!.vhostEnabledPaths.prod;
    const host = withEntries(bareHost(), {
      [path]: { type: 'file', mode: 0o644, owner: 'root', group: 'root', content: '# hand-copied\n' },
    });
    expect(() => plan(decl.layout, decl.manifest, host)).toThrow(/is a file on this host/);
  });

  test('a link pointing at somebody else’s configuration is never re-pointed', () => {
    const decl = declare();
    const path = decl.layout.sites[0]!.vhostEnabledPaths.preprod;
    const host = withEntries(bareHost(), {
      [path]: { type: 'symlink', target: '../sites-available/somebody-else.conf', owner: 'root', group: 'root' },
    });
    expect(() => plan(decl.layout, decl.manifest, host)).toThrow(/points at/);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 8c. A SITE THE DECLARATION DROPPED IS STILL BEING SERVED
 *
 * Deleting a site from `sites[]` un-declares it and nothing else: its two vhosts stay on the
 * host, stay enabled, and stay pointed at a webspace holding every release. Every signal the
 * provisioner gives says otherwise — the row leaves `sites.json`, `check` says "converged" —
 * which is what makes it dangerous rather than merely incomplete.
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * What the observer's `vhostStamps` reads off a settled host: the instance stamped in each
 * listed file, an enabled LINK read through to the file it names; no stamp, no entry.
 */
function stampsAsObserved(host: HostState, listing: Readonly<Record<string, readonly string[]>>): Record<string, string> {
  const stamps: Record<string, string> = {};
  for (const [dir, names] of Object.entries(listing)) {
    for (const name of names) {
      const path = join(dir, name);
      const entry = host.entries[path];
      const file = entry?.type === 'symlink' ? host.entries[resolve(dir, entry.target ?? '')] : entry;
      const instance = parseStamp(file?.content ?? '')?.instance;
      if (instance !== undefined) stamps[path] = instance;
    }
  }
  return stamps;
}

describe('vhosts the declaration used to carry', () => {
  /** A host settled on TWO sites, then a declaration that carries only one. */
  function afterDropping(): { decl: Declaration; host: HostState } {
    const two = declare(
      docWith({
        sites: [
          { slug: 'one', domain: 'one.example.org' },
          { slug: 'two', domain: 'two.example.org' },
        ],
      }),
    );
    const { host } = settle(two);
    // What the real observer reports: the NAMES in the two vhost directories.
    const listed = withEntries(host, {}) as HostState;
    const names = (dir: string): string[] =>
      Object.keys(host.entries)
        .filter(path => dirname(path) === dir)
        .map(path => path.slice(dir.length + 1));
    const vhostDirEntries = {
      [two.layout.vhostDir]: names(two.layout.vhostDir),
      [two.layout.vhostEnabledDir]: names(two.layout.vhostEnabledDir),
    };
    const withListing: HostState = { ...listed, vhostDirEntries, vhostStamps: stampsAsObserved(host, vhostDirEntries) };
    return {
      decl: declare(docWith({ sites: [{ slug: 'one', domain: 'one.example.org' }] })),
      host: withListing,
    };
  }

  test('the dropped site’s vhosts are named, and the enabled one is called out', () => {
    const { decl, host } = afterDropping();
    const orphans = orphanedVhosts(decl.layout, host);
    expect(orphans.map(orphan => orphan.path.replace(/^.*\//, '')).sort()).toEqual([
      'dedalo-site-gate-two-pre.conf',
      'dedalo-site-gate-two-pre.conf',
      'dedalo-site-gate-two.conf',
      'dedalo-site-gate-two.conf',
    ]);
    // Two of the four are the LINKS: the museum is still being served from them.
    expect(orphans.filter(orphan => orphan.enabled).length).toBe(2);
  });

  test('…while the plan itself reports the host as converged', () => {
    // The whole reason this is a separate question. Once the drop has been applied, every
    // artifact matches, nothing drifts, and `check` says there is nothing to do — with the
    // site still on the internet.
    const { decl, host } = afterDropping();
    const settled = settle(decl, host).host;
    expect(plan(decl.layout, decl.manifest, settled).filter(changesTheHost)).toEqual([]);
    // And it is STILL reported, on that hundredth run as on the first: the answer is read
    // off the directories, not out of a site table this run rewrote.
    expect(orphanedVhosts(decl.layout, settled).length).toBe(4);
  });

  test('a declaration that carries every site reports nothing', () => {
    const decl = declare();
    const { host } = settle(decl);
    const dir = decl.layout.vhostDir;
    const enabled = decl.layout.vhostEnabledDir;
    const listing: HostState = {
      ...host,
      vhostDirEntries: {
        [dir]: decl.layout.sites.flatMap(site => SURFACES.map(s => basename(site.vhostPaths[s]))),
        [enabled]: decl.layout.sites.flatMap(site => SURFACES.map(s => basename(site.vhostEnabledPaths[s]))),
      },
    };
    expect(orphanedVhosts(decl.layout, listing)).toEqual([]);
  });

  test('another museum’s vhosts, and the web server’s own, are never this instance’s to speak about', () => {
    const decl = declare();
    const { host } = settle(decl);
    const listing: HostState = {
      ...host,
      vhostDirEntries: {
        [decl.layout.vhostDir]: [
          'default',
          'dedalo-site-other-museum-coleccion.conf',
          ...decl.layout.sites.flatMap(site => SURFACES.map(s => basename(site.vhostPaths[s]))),
        ],
      },
    };
    expect(orphanedVhosts(decl.layout, listing)).toEqual([]);
  });

  test("RCY-286: instance 'gate-x' (whose names extend 'gate''s prefix) is never 'gate''s orphan — the STAMP decides, not the name", () => {
    // Two legal, fleet-disjoint instances on one host, sharing the vhost directories: every
    // file of 'gate-x' starts `dedalo-site-gate-`. Both settled, both listed, as the observer does.
    const gate = declare();
    const sibling = declare(docWith({ instance: 'gate-x', sites: [{ slug: 'coleccion', domain: 'coleccion.example.org' }] }));
    const gateHost = settle(gate).host;
    const siblingHost = settle(sibling).host;
    const both: HostState = { ...gateHost, entries: { ...siblingHost.entries, ...gateHost.entries } };
    const inDir = (dir: string): string[] =>
      Object.keys(both.entries)
        .filter(path => dirname(path) === dir)
        .map(path => path.slice(dir.length + 1));
    const vhostDirEntries = { [gate.layout.vhostDir]: inDir(gate.layout.vhostDir), [gate.layout.vhostEnabledDir]: inDir(gate.layout.vhostEnabledDir) };
    // anti-vacuity: the sibling's four vhost entries ARE listed and DO carry gate's prefix
    const siblingNames = Object.values(vhostDirEntries).flat().filter(name => name.startsWith('dedalo-site-gate-x-'));
    expect(siblingNames.length).toBe(4);
    const listing: HostState = { ...both, vhostDirEntries, vhostStamps: stampsAsObserved(both, vhostDirEntries) };
    expect(orphanedVhosts(gate.layout, listing)).toEqual([]);
    // …and a file carrying gate's prefix with NO stamp (hand-written) is not provably gate's either
    const unstamped: HostState = { ...listing, vhostDirEntries: { ...vhostDirEntries, [gate.layout.vhostDir]: [...(vhostDirEntries[gate.layout.vhostDir] ?? []), 'dedalo-site-gate-handmade.conf'] } };
    expect(orphanedVhosts(gate.layout, unstamped)).toEqual([]);
    // CONTROL: the sibling's own dropped site IS reported to the sibling (its stamp is its own)
    const siblingDropped = declare(docWith({ instance: 'gate-x', sites: [{ slug: 'otra', domain: 'otra.example.org' }] }));
    expect(orphanedVhosts(siblingDropped.layout, listing).map(orphan => basename(orphan.path)).sort()).toEqual([
      'dedalo-site-gate-x-coleccion-pre.conf',
      'dedalo-site-gate-x-coleccion-pre.conf',
      'dedalo-site-gate-x-coleccion.conf',
      'dedalo-site-gate-x-coleccion.conf',
    ]);
  });

  test('an observer that did not list the directories reports nothing, and refuses nothing', () => {
    const decl = declare();
    expect(orphanedVhosts(decl.layout, bareHost())).toEqual([]);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 9. Idempotence — P4, at the plan level
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('idempotence', () => {
  test('a settled host yields an EMPTY plan: no write, no reload, no daemon-reload', () => {
    const decl = declare();
    const { host, rounds } = settle(decl);
    expect(plan(decl.layout, decl.manifest, host)).toEqual([]);
    // Two applies and no more: the first cannot hash a password that is not on the host yet.
    expect(rounds).toBe(2);
  });

  test('the settled host of the COMMITTED example declaration is settled too', () => {
    const example = declare(
      JSON.parse(
        require('node:fs').readFileSync(
          join(import.meta.dir, '..', 'deploy', 'examples', 'instance.example.json'),
          'utf8',
        ),
      ),
    );
    const { host } = settle(example);
    expect(plan(example.layout, example.manifest, host).filter(changesTheHost)).toEqual([]);
  });

  test('observedPaths() names every path the plan consults — nothing is decided blind', () => {
    // If the observer's shopping list were one path short, the plan would believe that path
    // absent and re-create it forever. Narrowing a settled host to exactly the list must
    // therefore leave the plan empty.
    const decl = declare();
    const { host } = settle(decl);
    // With the ordinals the host's ledger binds — exactly what `observeHost` hands it — so the
    // per-site agent paths (state dirs, unit files) are on the list too.
    const allowed = new Set(observedPaths(decl.layout, decl.manifest, ledgerOrdinals(decl.layout, host.agentLedger)));
    const narrowed: Record<string, PathObservation> = {};
    for (const [path, observation] of Object.entries(host.entries)) {
      if (allowed.has(path)) narrowed[path] = observation;
    }
    expect(plan(decl.layout, decl.manifest, { ...host, entries: narrowed })).toEqual([]);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 10. The laws that hold over every plan
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('laws that hold over every plan', () => {
  /** The matrix: the states a provisioner is actually run against. */
  function matrix(): { name: string; decl: Declaration; host: HostState }[] {
    const plain = declare();
    const settled = settle(plain).host;
    const unit = settled.entries[plain.layout.unitPath]!;
    const apache = declare(docWith({ web: { server: 'apache', group: 'www-data' } }));
    const moved = declare(
      docWith({
        roots: { audit: '/srv/audit/gate' },
        webspace_base: '/srv/www',
        secrets: { ANTHROPIC_API_KEY: '/etc/creds/ANTHROPIC_API_KEY' },
        sites: [
          { slug: 'one', domain: 'one.example.org' },
          { slug: 'two', domain: 'two.example.org', webspace: '/srv/legacy/two' },
        ],
      }),
    );
    return [
      { name: 'nothing exists', decl: plain, host: bareHost() },
      { name: 'everything exists', decl: plain, host: settled },
      {
        name: 'partially drifted',
        decl: plain,
        host: withEntries(settled, {
          [plain.layout.unitPath]: { ...unit, content: `${unit.content}# edited\n` },
          [plain.layout.roots.workspaces]: { ...settled.entries[plain.layout.roots.workspaces]!, mode: 0o755 },
        }),
      },
      { name: 'apache, nothing exists', decl: apache, host: bareHost() },
      { name: 'moved roots and a second site', decl: moved, host: bareHost() },
      { name: 'identities already present', decl: plain, host: { ...bareHost(), users: [plain.layout.identity.user], groups: [plain.layout.identity.group] } },
    ];
  }

  test('the phases never go backwards', () => {
    for (const { name, decl, host } of matrix()) {
      const ranks = planFor(decl, host).map(action => PHASES.indexOf(action.phase));
      const sorted = [...ranks].sort((a, b) => a - b);
      expect({ name, ranks }).toEqual({ name, ranks: sorted });
    }
  });

  test('NOTHING in any plan deletes a user, a group or a path', () => {
    const destructive = /^(userdel|groupdel|deluser|delgroup|rm|rmdir|unlink|shred)$/;
    for (const { decl, host } of matrix()) {
      for (const action of planFor(decl, host)) {
        const argv = 'argv' in action ? action.argv : [];
        expect(argv.filter(word => destructive.test(word))).toEqual([]);
      }
    }
  });

  test('every path in every plan is absolute', () => {
    for (const { decl, host } of matrix()) {
      for (const action of planFor(decl, host)) {
        if ('path' in action) expect(action.path.startsWith('/')).toBe(true);
      }
    }
  });

  test('every action carries a reason a person can read', () => {
    for (const { decl, host } of matrix()) {
      for (const action of planFor(decl, host)) {
        expect(action.reason.length).toBeGreaterThan(15);
      }
    }
  });

  test('describe() prints no file body, and no value of any opaque file', () => {
    for (const { decl, host } of matrix()) {
      for (const action of planFor(decl, host)) {
        const line = describeAction(action);
        expect(line).toContain(action.reason);
        expect(line.includes('\n')).toBe(false);
        if (action.kind !== 'file') continue;
        if (action.content.source === 'literal' && action.content.body.length > 0) {
          // The bytes are never quoted — only their count.
          expect(line).not.toContain(action.content.body);
          expect(line).toMatch(/\d+ bytes/);
        }
        if (action.content.source === 'random') {
          expect(line).toMatch(/never printed/);
        }
      }
    }
  });

  test('the plan itself carries no credential value — only paths and recipes', () => {
    for (const { decl, host } of matrix()) {
      for (const action of files(planFor(decl, host))) {
        // Rendered bytes, secret-free by law; the receipt of a run that mints names files, never bytes.
        if (action.content.source === 'literal' || action.content.source === 'receipt') continue;
        expect(JSON.stringify(action.content)).not.toContain('opaque');
        expect(Object.keys(action.content)).not.toContain('body');
      }
    }
  });

  test('a plan over a drifted host still contains only actions that change something', () => {
    for (const { decl, host } of matrix()) {
      for (const action of planFor(decl, host)) {
        if (action.kind === 'dir') expect(action.changes.length).toBeGreaterThan(0);
        if (action.kind === 'file' && action.disposition === 'awaiting') {
          expect(changesTheHost(action)).toBe(false);
        }
      }
    }
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * A FAILED APPLY MUST NOT WEDGE THE INSTANCE.
 *
 * The markers used to be appended after EVERY directory action, so a root could be created
 * and then FILLED — a webspace gets its .releases/pre and .releases/web children in the same
 * phase — while still carrying no marker. An apply that died in that window (full disk,
 * killed run, failed chown) left a non-empty unmarked root, which §5's refusal then reads as
 * "another instance's tree" on every subsequent run. The museum could never be provisioned
 * again without deleting directories by hand on a live host.
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('every root is claimed before anything can be put in it', () => {
  test("each marked root's marker is planned before any action writes INSIDE that root", () => {
    const { manifest, layout } = declare();
    const actions = plan(layout, manifest, bareHost());

    const markedRoots = [
      layout.roots.workspaces,
      layout.roots.audit,
      ...layout.sites.map(site => site.webspace),
    ];

    for (const root of markedRoots) {
      const pathOf = (a: Action): string | undefined => ('path' in a ? a.path : undefined);
      const markerIndex = actions.findIndex(a => pathOf(a) === join(root, INSTANCE_MARKER));
      expect(markerIndex).toBeGreaterThanOrEqual(0);

      // Anything strictly inside the root, other than the marker itself.
      const firstInside = actions.findIndex(a => {
        const p = pathOf(a);
        return p !== undefined && p !== join(root, INSTANCE_MARKER) && isStrictlyWithin(p, root);
      });
      if (firstInside >= 0) {
        expect(markerIndex).toBeLessThan(firstInside);
      }
    }
  });

  test('the root directory itself is created immediately before its marker', () => {
    const { manifest, layout } = declare();
    const actions = plan(layout, manifest, bareHost());
    for (const root of [layout.roots.workspaces, ...layout.sites.map(s => s.webspace)]) {
      const dirIndex = actions.findIndex(a => a.kind === 'dir' && 'path' in a && a.path === root);
      const markerIndex = actions.findIndex(a => 'path' in a && a.path === join(root, INSTANCE_MARKER));
      expect(dirIndex).toBeGreaterThanOrEqual(0);
      expect(markerIndex).toBe(dirIndex + 1);
    }
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * THE PLAN'S OWN SAFETY CHECK
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * `assertPlanIsCoherent` IS the enforcement of never-reuse-a-uid and of the retired
 * installer's defect 3, and none of its refusals had ever been executed: a violating plan
 * cannot come out of `plan()`, so nothing in the suite could reach them. Measured before
 * this block existed — disarming the phase-order assertion, the `--gid` check, the
 * group-before-user check, the destructive-argv loop and the re-mint refusal each left the
 * suite at 699 pass / 0 fail. Breaking the PLAN instead does redden, which is what proves
 * the properties currently hold and leaves open the question of what holds them.
 *
 * So a REAL plan is built and then perturbed one rule at a time. The unperturbed plan is
 * asserted to pass first, so a refusal below can never be the perturbation machinery.
 */
describe('a plan that broke one of its own rules would be refused', () => {
  const decl = declare();
  /** A lawful plan of a fresh host — long enough to contain every action kind. */
  function lawfulPlan(): Action[] {
    return planFor(decl, bareHost());
  }

  test('the lawful plan passes — so every refusal below is the perturbation, not the fixture', () => {
    expect(() => assertPlanIsCoherent(lawfulPlan(), decl.layout)).not.toThrow();
  });

  test('phases that go BACKWARDS are refused, naming the order', () => {
    const actions = lawfulPlan();
    // The last action of the plan, moved to the front: a `web` step before `identity`.
    const last = actions[actions.length - 1] as Action;
    expect(PHASES.indexOf(last.phase)).toBeGreaterThan(0);
    const message = refusal(() => assertPlanIsCoherent([...actions.slice(0, -1), last, actions[0] as Action], decl.layout));
    expect(message).toContain('after a later phase had already begun');
    expect(message).toContain(PHASES.join(' → '));
  });

  test('an action carrying no known phase is refused rather than sorted somewhere', () => {
    const actions = lawfulPlan();
    const broken = { ...(actions[0] as Action), phase: 'invented' as never };
    expect(() => assertPlanIsCoherent([broken, ...actions.slice(1)], decl.layout)).toThrow(
      /carries no known phase/,
    );
  });

  test('a useradd with no --gid is refused — the trap the retired install.sh fell into', () => {
    const actions = lawfulPlan();
    const user = actions.find((action): action is UserAction => action.kind === 'user');
    expect(user).toBeDefined();
    const stripped = { ...(user as UserAction), argv: (user as UserAction).argv.filter(arg => arg !== '--gid') };
    const message = refusal(() =>
      assertPlanIsCoherent(actions.map(action => (action === user ? stripped : action)), decl.layout),
    );
    expect(message).toContain('carries no --gid');
    expect(message).toContain('Nothing was planned');
  });

  test('a user created BEFORE its primary group is refused — useradd --gid would fail', () => {
    const actions = lawfulPlan();
    const userIndex = actions.findIndex(action => action.kind === 'user');
    const user = actions[userIndex] as UserAction;
    const groupIndex = actions.findIndex(
      action => action.kind === 'group' && action.name === user.group,
    );
    expect(groupIndex).toBeGreaterThanOrEqual(0);
    expect(groupIndex).toBeLessThan(userIndex);

    // Swap them: same actions, same phases, only the order of the two is wrong.
    const swapped = [...actions];
    swapped[groupIndex] = user;
    swapped[userIndex] = actions[groupIndex] as Action;
    const message = refusal(() => assertPlanIsCoherent(swapped, decl.layout));
    expect(message).toContain('is created before its primary group');
  });

  test.each(['userdel', 'groupdel', 'deluser', 'delgroup', 'rm', 'rmdir', 'unlink', 'shred', 'mkfs'])(
    'a plan step that would run %s is refused — NOTHING in a plan deletes',
    binary => {
      // A uid freed by a deletion is a uid the next instance can be handed, and it inherits
      // every file the first one left behind.
      const actions = lawfulPlan();
      const exec = actions.find((action): action is ExecAction => action.kind === 'exec');
      expect(exec).toBeDefined();
      const destructive = { ...(exec as ExecAction), argv: [binary, '-rf', '/srv/webspaces/museum'] };
      const message = refusal(() =>
        assertPlanIsCoherent(actions.map(action => (action === exec ? destructive : action)), decl.layout),
      );
      expect(message).toContain('would delete something');
      expect(message).toContain('a reused uid inherits');
    },
  );

  test('a MINTED credential that would be rewritten rather than created is refused', () => {
    // A rotation is an operator act; a plan that could roll a token would break the pairing
    // on both sides of the socket at once.
    const actions = lawfulPlan();
    const minted = actions.find(
      (action): action is FileAction => action.kind === 'file' && action.content.source === 'random',
    );
    expect(minted).toBeDefined();
    expect((minted as FileAction).disposition).toBe('create');
    const rewritten = { ...(minted as FileAction), disposition: 'rewrite' as const };
    const message = refusal(() =>
      assertPlanIsCoherent(actions.map(action => (action === minted ? rewritten : action)), decl.layout),
    );
    expect(message).toContain('fresh random bytes');
    expect(message).toContain('minted once');
  });

  test('an AWAITING file that the provisioner could actually write is refused', () => {
    const actions = lawfulPlan();
    const writable = actions.find(
      (action): action is FileAction => action.kind === 'file' && action.content.source !== 'operator',
    );
    expect(writable).toBeDefined();
    const pretending = { ...(writable as FileAction), disposition: 'awaiting' as const };
    expect(() =>
      assertPlanIsCoherent(actions.map(action => (action === writable ? pretending : action)), decl.layout),
    ).toThrow(/marked awaiting but carries content/);
  });

  test('every refusal names the instance, because --all refuses ONE museum and carries on', () => {
    const actions = lawfulPlan();
    const broken = { ...(actions[0] as Action), phase: 'invented' as never };
    expect(refusal(() => assertPlanIsCoherent([broken, ...actions.slice(1)], decl.layout))).toContain(
      `plan(${decl.layout.instance})`,
    );
  });
});

/** A settled museum with its daemon running, and the socket the engine needs. */
function serving(decl: Declaration): HostState {
  const { user, engineGroup } = decl.layout.identity;
  const socket: PathObservation = { type: 'other', owner: user, group: engineGroup, mode: 0o660 };
  return { ...settle(decl).host, unitActive: true, daemonSocket: socket, liveSlices: [] };
}

describe('RC1 F4: the engine reaches the running daemon, held on the real host', () => {
  const decl = declare();

  test('a settled museum whose socket is the engine’s owes nothing', () => {
    expect(planFor(decl, serving(decl))).toEqual([]);
  });

  test('a socket of another group, or none that listens, restarts the daemon', () => {
    const host = serving(decl);
    const own = { ...(host.daemonSocket as PathObservation), group: decl.layout.identity.group };
    for (const daemonSocket of [own, null]) {
      const actions = planFor(decl, { ...host, daemonSocket });
      expect(execSteps(actions)).toEqual(['unit_restart']);
      expect(actions[0]?.reason).toContain('the engine cannot reach the running daemon');
    }
  });

  test('the socket folder the older unit left (its own group, 0750) is made again', () => {
    const { user, group } = decl.layout.identity;
    const older = withEntries(serving(decl), { [decl.layout.runtimeDir]: { type: 'dir', owner: user, group, mode: 0o750 } });
    expect(execSteps(planFor(decl, older))).toEqual(['agent_tmpfiles_create']);
  });
});

describe('RC1 F8: a changed limit reaches the slice that stands', () => {
  const decl = declare();
  const names = agentSliceNames(decl.layout.instance);
  const live = (kernel: string) => [{ name: names.runs, loaded: '6442450944', kernel }];

  test('the kernel holding another limit than systemd is a step; the same limit is none', () => {
    const host = serving(decl);
    expect(planFor(decl, { ...host, liveSlices: live('6442450944') })).toEqual([]);
    const actions = planFor(decl, { ...host, liveSlices: live('314572800') });
    expect(execSteps(actions)).toEqual(['daemon_reload', 'agent_slices_realise']);
    expect(actions[1]).toMatchObject({ argv: ['systemd-run', '--quiet', '--wait', '--collect', `--slice=${names.runs}`, '/usr/bin/true'] });
  });

  test('a rewritten slice file is followed by the reload, then by the step — only when the slice stands', () => {
    const host = serving(decl);
    const edited = withEntries(host, {
      [join(decl.layout.unitDir, names.runs)]: { ...host.entries[join(decl.layout.unitDir, names.runs)], type: 'file', content: 'edited' },
    });
    const steps = (state: HostState) => execSteps(planFor(decl, state)).filter(step => /reload|realise/.test(step));
    expect(steps({ ...edited, liveSlices: live('6442450944') })).toEqual(['daemon_reload', 'agent_slices_realise']);
    expect(steps(edited)).toEqual(['daemon_reload']);
  });
});

describe('RC1 F5, F6: a host with SELinux', () => {
  const decl = declare();
  const webspace = decl.layout.sites[0]!.webspace;

  test('a webspace whose readable label can be restored is relabelled IN it; the others are left to the operator', () => {
    const host = serving(decl);
    const [action, ...rest] = planFor(decl, { ...host, selinux: { bunType: 'bin_t', webspaces: [{ webspace, state: 'restorable' }] } });
    expect(rest).toEqual([]);
    expect(action).toMatchObject({ step: 'web_label_restore', argv: ['restorecon', '-R', '.'], in: webspace });
    const unreadable = { webspace, state: 'unreadable', at: webspace, label: 'u:r:var_t:s0', hasRule: false } as const;
    expect(planFor(decl, { ...host, selinux: { bunType: 'bin_t', webspaces: [unreadable] } })).toEqual([]);
  });

  test('on a first apply the label is restored after the webspace is made', () => {
    const steps = planFor(decl, { ...bareHost(), selinux: { bunType: null, webspaces: [{ webspace, state: 'restorable' }] } });
    const made = steps.findIndex(action => action.kind === 'dir' && action.path === webspace);
    expect(made).toBeGreaterThanOrEqual(0);
    expect(steps.findIndex(action => action.kind === 'exec' && action.step === 'web_label_restore')).toBeGreaterThan(made);
  });

  test('the engine’s Bun is refused before anything is planned', () => {
    const host = { ...bareHost(), selinux: { bunType: 'dedalo_engine_exec_t', webspaces: [] } };
    expect(refusal(() => planFor(decl, host))).toContain("declare engine.bun_bin '/opt/dedalo/provision/bin/bun'");
  });
});

/** The message of a call that must throw. */
function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected a refusal, got none');
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * A tree restored from another host (RDA-623)
 *
 * No gate can change a uid without being root: the walks are read through a small evaluator of
 * find(1)'s expression, over hosts whose numbers OVERLAP (system ids are handed out in a row), and
 * the real find(1) runs them on a real tree with a recording `chown`.
 * ──────────────────────────────────────────────────────────────────────────────────── */

/** One entry of a tree, by number; a name resolves through `NAMES` as it would on the new host. */
interface Entry {
  uid: number;
  gid: number;
  readonly links?: number;
  readonly dir?: boolean;
}
const NAMES: Readonly<Record<string, number>> = { svc: 997, id: 996, grp: 990, web: 33 };
const idOf = (value: string): number => NAMES[value] ?? Number(value);

/** Evaluate one find expression on one entry; returns what the matched `chown -h` was handed. */
function evaluate(tokens: readonly string[], entry: Entry): { readonly truth: boolean; readonly given?: string } {
  let at = 0;
  let given: string | undefined;
  const primary = (live: boolean): boolean => {
    const token = tokens[at++];
    if (token === '!') return !primary(live);
    if (token === '(') {
      const value = either(live);
      at++;
      return value;
    }
    if (token === '-execdir') {
      const end = tokens.indexOf('+', at);
      if (live) given = tokens[at + 2];
      at = end + 1;
      return true;
    }
    const operand = tokens[at++] as string;
    if (token === '-uid' || token === '-user') return entry.uid === idOf(operand);
    if (token === '-gid' || token === '-group') return entry.gid === idOf(operand);
    if (token === '-type') return (operand === 'd') === (entry.dir === true);
    if (token === '-links') return operand.startsWith('+') ? (entry.links ?? 1) > Number(operand) : (entry.links ?? 1) === Number(operand);
    throw new Error(`the gate does not read '${token}'`);
  };
  const both = (live: boolean): boolean => {
    let value = primary(live);
    while (at < tokens.length && tokens[at] !== '-o' && tokens[at] !== ')') value = primary(live && value) && value;
    return value;
  };
  const either = (live: boolean): boolean => {
    let value = both(live);
    while (tokens[at] === '-o') {
      at++;
      value = both(live && !value) || value;
    }
    return value;
  };
  return { truth: either(true), given };
}

function walk(argv: readonly string[], entries: readonly Entry[]): void {
  const from = argv.indexOf('-xdev') + 1;
  if (from === 0) return; // the tree's own directory
  const given = entries.map(entry => evaluate(argv.slice(from), entry).given);
  entries.forEach((entry, index) => {
    const [user, group] = (given[index] ?? '').split(':');
    if (user) entry.uid = idOf(user);
    if (group) entry.gid = idOf(group);
  });
}

const OWNERS: TreeOwners = { user: 'svc', identity: 'id', group: 'grp' };
const WORKSPACE: SiteTree = { slug: 'one', kind: 'workspace', root: '/w/one' };
const from = (uid: number, gid: number): RestoredTree => restoredTree({ uid, gid }, { uid: NAMES.svc, gid: NAMES.grp }, true) as RestoredTree;

describe('the walks (RDA-623)', () => {
  // old daemon, old identity, old group → the new host's are 997, 996, 990
  const hosts: readonly (readonly [string, number, number, number])[] = [
    ['no number in common', 501, 502, 503],
    ['the old identity is the new daemon', 998, 997, 991],
    ['the two are swapped', 996, 997, 991],
    ['the same group, the old identity is the new daemon', 998, 997, 990],
    ['only the identity moved', 997, 998, 990],
  ];
  test.each(hosts)('%s: the daemon keeps its files and the agent its own', (_what, daemon, identity, gid) => {
    const entries: Entry[] = [{ uid: daemon, gid }, { uid: identity, gid }, { uid: identity, gid, dir: true, links: 3 }, { uid: 0, gid: 0 }];
    for (const argv of restoredOwnershipArgvs(WORKSPACE, from(daemon, gid), OWNERS)) walk(argv, entries);
    expect(entries.map(entry => [entry.uid, entry.gid])).toEqual([[997, 990], [996, 990], [996, 990], [0, 0]]);
  });

  test('a run that stopped in the middle is finished by the next one, not undone', () => {
    const entries: Entry[] = [{ uid: 997, gid: 990 }, { uid: 998, gid: 991 }, { uid: 997, gid: 991 }];
    for (const argv of restoredOwnershipArgvs(WORKSPACE, from(998, 991), OWNERS)) walk(argv, entries);
    expect(entries.map(entry => entry.uid)).toEqual([997, 997, 996]);
  });

  test('a release store is all the daemon’s, in the web server’s group', () => {
    const entries: Entry[] = [{ uid: 996, gid: 33 }, { uid: 997, gid: 12 }, { uid: 55, gid: 55, dir: true, links: 2 }];
    const store: SiteTree = { slug: 'one', kind: 'releases', root: '/r/one' };
    for (const argv of restoredOwnershipArgvs(store, from(997, 33), { ...OWNERS, group: 'web' })) walk(argv, entries);
    expect(entries.map(entry => [entry.uid, entry.gid])).toEqual([[997, 33], [997, 33], [997, 33]]);
  });
});

describe('the observer and the real find(1) (RDA-623)', () => {
  const uid = process.getuid?.() ?? 0;
  const nameOf = (flag: string) => spawnSync('id', [flag], { encoding: 'utf8' }).stdout.trim();

  function restoredSite() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'site-builder-restored-')));
    const { layout } = declare(docWith({ roots: { workspaces: join(root, 'workspaces') } }));
    const site = join(layout.roots.workspaces, 'one');
    mkdirSync(join(site, 'src'), { recursive: true });
    writeFileSync(join(site, 'src', 'page.html'), 'x');
    return { root, layout, site, gid: statSync(site).gid };
  }
  const ledger = (layout: InstanceLayout, svcUid: number, gid: number): AgentLedger => ({
    accounts: [{ name: layout.identity.user, uid: svcUid, gid, gecos: '', retired: false }],
    groups: [{ name: layout.identity.group, gid, members: [] }],
  });

  test('a tree of its own accounts is left alone; one of another number is found', () => {
    const { root, layout, site, gid } = restoredSite();
    try {
      const seen = (svcUid: number, group: number) => restoredTreesOf(layout, ledger(layout, svcUid, group), new Map())[site];
      expect(seen(uid, gid)).toBeUndefined();
      expect(seen(uid + 1, gid)).toEqual({ uid, moved: true, groupMoved: false });
      expect(seen(uid, gid + 1)).toEqual({ uid, moved: true, groupMoved: true });
      expect(restoredTreesOf(layout, { accounts: [], groups: [] }, new Map())[site]).toEqual({ uid, moved: true, groupMoved: false });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('find(1) accepts every argv, hands chown bare names, and the proof names a second name', () => {
    const { root, site } = restoredSite();
    try {
      const log = join(root, 'log');
      mkdirSync(join(root, 'bin'));
      writeFileSync(join(root, 'bin', 'chown'), `#!/bin/sh\necho "$@" >> '${log}'\n`);
      chmodSync(join(root, 'bin', 'chown'), 0o755);
      const owners: TreeOwners = { user: nameOf('-un'), identity: nameOf('-un'), group: nameOf('-gn') };
      const old: RestoredTree = { uid: uid + 1, moved: true, groupMoved: false };
      const run = (argv: readonly string[]) =>
        spawnSync(argv[0] as string, argv.slice(1), { cwd: site, encoding: 'utf8', env: { PATH: `${join(root, 'bin')}:/usr/bin:/bin` } });
      for (const argv of restoredOwnershipArgvs(WORKSPACE, old, owners)) expect([run(argv).status, run(argv).stderr]).toEqual([0, '']);
      const handed = readFileSync(log, 'utf8');
      expect(handed).toContain('page.html');
      expect(handed).not.toContain('src/page.html');
      expect(run(foreignInodeProofArgv(WORKSPACE, old, owners)).status).toBe(0);
      linkSync(join(site, 'src', 'page.html'), join(root, 'elsewhere.html'));
      const refused = run(foreignInodeProofArgv(WORKSPACE, old, owners));
      expect(refused.status).not.toBe(0);
      expect(refused.stdout).toContain('./src/page.html');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the plan (RDA-623)', () => {
  test('a restored tree is drift: everything stopped and proved idle, both trees proved, then re-owned, then started', () => {
    const decl = declare();
    const { host } = settle(decl);
    expect(planFor(decl, host)).toEqual([]);
    const store = releaseStore(decl.layout.sites[0]!);
    const workspace = join(decl.layout.roots.workspaces, 'one');
    const old: RestoredTree = { uid: 998, moved: true, groupMoved: true };
    const rows = planFor(decl, { ...host, restoredTrees: { [workspace]: old, [store]: old } }).flatMap(action =>
      action.kind === 'exec' ? [{ step: action.step, in: action.in }] : [],
    );
    const names = rows.map(row => row.step);
    expect([...new Set(names)]).toEqual(['daemon_stop', 'quiesce_proof', 'shared_inode_proof', 'normalise_ownership', 'unit_start']);
    expect(names.lastIndexOf('normalise_ownership')).toBeLessThan(names.indexOf('unit_start'));
    expect(names.lastIndexOf('shared_inode_proof')).toBeLessThan(names.indexOf('normalise_ownership'));
    for (const step of ['shared_inode_proof', 'normalise_ownership']) {
      expect([...new Set(rows.filter(row => row.step === step).map(row => row.in))]).toEqual([workspace, store]);
    }
  });
});

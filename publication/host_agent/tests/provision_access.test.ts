/**
 * "The account that runs it can read and run it" (plan.ts accessRefusals, ./access.ts) and
 * "engine_group is the work system's group" (plan.ts engineGroupRefusal). The predicate is
 * judged exhaustively against the kernel's rule; the plan cases are the operator's real
 * failures (a root-only agent_dir that passed every trust check, then systemd's "Changing to
 * the requested working directory failed: Permission denied"; an engine_group that was the
 * agent's own group, so pairing only ever said "unreachable"). Since RCZ-057 (owner ruling
 * 2026-12-16) the units run root's runtime copy: agent_dir and bun_bin are judged for trust only,
 * never for the agent's or v2's reach — the way down to the copy is.
 */
import { describe, expect, test } from 'bun:test';
import type { AccessFacts, Credentials } from '../src/provision/access';
import {
  accessClass,
  accessLetters,
  accountCredentials,
  chmodFix,
  EXECUTE,
  missingAccess,
  permits,
  READ,
  unitCredentials,
  WRITE,
} from '../src/provision/access';
import type { AgentLayout, HostDeclaration } from '../src/provision/layout';
import { derive } from '../src/provision/layout';
import { accessRefusals, engineGroupRefusal, PlanRefused, plan } from '../src/provision/plan';
import type { UnitGroups } from '../src/provision/render/types';
import { PENDING_FACTS } from '../src/provision/render/types';
import { agentUnitGroups, agentUnitRenderer } from '../src/provision/render/unit_agent';
import { v2ScratchUnitRenderer, v2UnitGroups, v2UnitRenderer } from '../src/provision/render/unit_v2';
import { tlsDeclaration, unixDeclaration } from './fixtures/provision_declaration';
import { FakeHost } from './support/provision_fake_host';

/* ── the predicate ────────────────────────────────────────────────────────────────── */

const OWNER = 1000;
const GROUP = 2000;
const file = (mode: number, uid = OWNER, gid = GROUP): AccessFacts => ({ type: 'file', uid, gid, mode });
const dir = (mode: number, uid = OWNER, gid = GROUP): AccessFacts => ({ type: 'dir', uid, gid, mode });
const asOwner: Credentials = { uid: OWNER, gids: [GROUP] };
const asMember: Credentials = { uid: 3000, gids: [4000, GROUP] };
const asOther: Credentials = { uid: 3000, gids: [4000] };
const asRoot: Credentials = { uid: 0, gids: [0] };

describe('access: the kernel consults exactly one class', () => {
  test('owner → u bits, a member of the owning gid → g bits, anyone else → o bits, uid 0 → root', () => {
    expect(accessClass(file(0o644), asOwner)).toBe('u');
    expect(accessClass(file(0o644), asMember)).toBe('g');
    expect(accessClass(file(0o644), asOther)).toBe('o');
    expect(accessClass(file(0o644), asRoot)).toBe('root');
  });

  test('exhaustive: every mode × every need × each class grants exactly its own three bits', () => {
    for (let mode = 0; mode <= 0o777; mode += 1) {
      for (let need = 0; need <= 0o7; need += 1) {
        for (const [cred, shift] of [
          [asOwner, 6],
          [asMember, 3],
          [asOther, 0],
        ] as const) {
          const granted = (mode >> shift) & 0o7;
          expect(missingAccess(file(mode), cred, need)).toBe(need & ~granted);
          expect(permits(dir(mode), cred, need)).toBe((need & granted) === need);
        }
      }
    }
  });

  test('the narrower class wins even when a wider one would grant: owner of 0077, member of 0707', () => {
    expect(permits(file(0o077), asOwner, READ)).toBe(false);
    expect(permits(file(0o707), asMember, READ)).toBe(false);
    expect(permits(file(0o707), asOther, READ)).toBe(true);
  });

  test('uid 0: reads and traverses anything, executes a file only with some x bit', () => {
    expect(permits(dir(0o000), asRoot, READ | EXECUTE)).toBe(true);
    expect(permits(file(0o000), asRoot, READ | WRITE)).toBe(true);
    expect(missingAccess(file(0o600), asRoot, READ | EXECUTE)).toBe(EXECUTE);
    expect(permits(file(0o001), asRoot, EXECUTE)).toBe(true);
  });

  test('the fix names the class the kernel consults, and only the missing letters', () => {
    expect(chmodFix('/home/site', dir(0o750, 0, 0), asOther, EXECUTE)).toBe('chmod o+x /home/site');
    expect(chmodFix('/x/bun', file(0o700), asMember, READ | EXECUTE)).toBe('chmod g+rx /x/bun');
    expect(chmodFix('/x/bun', file(0o400), asOwner, READ | EXECUTE)).toBe('chmod u+x /x/bun');
    expect(chmodFix('/x/bun', file(0o755), asOther, READ | EXECUTE)).toBeNull();
    expect(chmodFix('/x/bun', file(0o600), asRoot, EXECUTE)).toBe('chmod a+x /x/bun');
    expect(accessLetters(READ | WRITE | EXECUTE)).toBe('rwx');
    expect(accessLetters(0)).toBe('');
  });
});

describe('access: credentials are what the unit gives the process', () => {
  const database = { primary: 990, all: [990, 33, 44] };

  test("a unit with Group=: that gid replaces the primary; SupplementaryGroups= and the database's others join", () => {
    expect(unitCredentials(990, 1000, [991], database)).toEqual({ uid: 990, gids: [1000, 991, 33, 44] });
  });

  test("a unit without Group=: the user's primary gid applies", () => {
    expect(unitCredentials(990, null, [991], database)).toEqual({ uid: 990, gids: [990, 991, 33, 44] });
  });

  test('duplicates collapse', () => {
    expect(unitCredentials(990, 33, [33], database)).toEqual({ uid: 990, gids: [33, 44] });
  });

  test('an account no unit of ours starts (v1): its primary + the database groups', () => {
    expect(accountCredentials(992, { primary: 33, all: [33, 50] })).toEqual({ uid: 992, gids: [33, 50] });
  });
});

describe("access: plan's unit groups ARE the rendered units' Group=/SupplementaryGroups= lines", () => {
  /** What a rendered unit actually says: its Group= (null = absent) and SupplementaryGroups= (space-separated). */
  const parsed = (body: string): UnitGroups => {
    const lines = body.split('\n');
    const values = (key: string) => lines.filter(line => line.startsWith(`${key}=`)).map(line => line.slice(key.length + 1));
    const group = values('Group');
    const supplementary = values('SupplementaryGroups');
    expect(group.length).toBeLessThanOrEqual(1);
    expect(supplementary.length).toBeLessThanOrEqual(1);
    return { group: group[0] ?? null, supplementary: supplementary[0]?.split(/\s+/).filter(Boolean) ?? [] };
  };
  const layouts: [string, AgentLayout][] = [
    ['unix', derive(unixDeclaration())],
    ['tls', derive(tlsDeclaration())],
    // engine_group = v2.group (rule 2 refuses it, but the renderer must still agree with plan)
    ['unix, engine_group = v2.group', derive({ ...unixDeclaration(), engine_group: derive(unixDeclaration()).identity.v2Group })],
  ];

  for (const [name, layout] of layouts) {
    test(`${name}: the agent unit`, () => {
      const [unit] = agentUnitRenderer.render(layout, PENDING_FACTS);
      expect(parsed(unit!.body)).toEqual({ ...agentUnitGroups(layout), supplementary: [...agentUnitGroups(layout).supplementary] });
    });
    test(`${name}: the v2 unit and its scratch template`, () => {
      const expected = { ...v2UnitGroups(layout), supplementary: [...v2UnitGroups(layout).supplementary] };
      for (const renderer of [v2UnitRenderer, v2ScratchUnitRenderer]) {
        const [unit] = renderer.render(layout, PENDING_FACTS);
        expect(parsed(unit!.body)).toEqual(expected);
      }
    });
  }

  test('the values are what the spec states: unix Group=engine_group, tls none; v2 Group=the socket group, v2.group supplementary', () => {
    const unix = derive(unixDeclaration());
    expect(agentUnitGroups(unix).group).toBe(unix.identity.engineGroup);
    expect(agentUnitGroups(derive(tlsDeclaration())).group).toBeNull();
    // Q5 (owner ruling 2026-12-17): Group= is the v2 socket group, v2.group is held as supplementary.
    expect(v2UnitGroups(unix)).toEqual({ group: unix.v2.socketGroup, supplementary: [unix.identity.v2Group] });
  });
});

/* ── the plan ─────────────────────────────────────────────────────────────────────── */

/** The operator's per-site layout: agent checkout, per-site Bun and the state root all under /home/<site>. */
function siteDeclaration(base: HostDeclaration = unixDeclaration()): HostDeclaration {
  return {
    ...base,
    agent_dir: '/home/museum.org/host_agent',
    bun_bin: '/home/museum.org/.bun/bin/bun',
    state_root: '/home/museum.org/publication',
  };
}

const SITE = '/home/museum.org';
const AGENT_DIR = `${SITE}/host_agent`;
const BUN = `${SITE}/.bun/bin/bun`;

function site(base?: HostDeclaration): { l: AgentLayout; host: FakeHost } {
  const l = derive(siteDeclaration(base));
  return { l, host: new FakeHost(l) };
}

function entry(host: FakeHost, path: string) {
  const found = host.entries.get(path);
  if (!found) throw new Error(`fixture: no entry at ${path}`);
  return found;
}

function refusals(l: AgentLayout, host: FakeHost): readonly string[] {
  try {
    plan(l, host.state());
  } catch (error) {
    if (error instanceof PlanRefused) return error.reasons;
    throw error;
  }
  throw new Error('plan did not refuse');
}

const accepted = (l: AgentLayout, host: FakeHost): void => {
  expect(() => plan(l, host.state())).not.toThrow();
};

/*
 * RCZ-057 (owner ruling 2026-12-16): the agent and v2 run ROOT'S COPY (agent_runtime.ts), never
 * agent_dir or bun_bin — both are SOURCES only root reads. What once was "the agent can read its
 * checkout" is now its opposite: nothing about the agent's reach of agent_dir is judged, while
 * EVERY entry is still judged for trust (root copies from it) and a walk that stopped is refused.
 */
describe('rule 1 (RCZ-057): agent_dir is a source only root reads — the agent never needs to', () => {
  test("a root-only checkout (root:root 0700, files 0600) is accepted: no unit reads it any more", () => {
    const { l, host } = site();
    entry(host, AGENT_DIR).mode = 0o700;
    host.seedDir(`${AGENT_DIR}/node_modules/zod`);
    host.entries.set(`${AGENT_DIR}/node_modules/zod/a.js`, { type: 'file', uid: 0, gid: 0, mode: 0o600, body: '' });
    entry(host, `${AGENT_DIR}/node_modules`).mode = 0o700;
    accepted(l, host);
  });

  test('plan: a symlink entry in the tree is never judged by its own (meaningless) mode', () => {
    // PLAN's half only. That the walk never enters the link is apply.ts walkAgentTree's, held on
    // a real tree in provision_host_io.test.ts (which also holds FakeHost's walk equal to it).
    const { l, host } = site();
    host.entries.set(`${AGENT_DIR}/node_modules`, { type: 'symlink', uid: 0, gid: 0, mode: 0o000, body: '', target: '/etc' });
    accepted(l, host);
  });

  test('RCZ-167: a symlinked directory on the path of code root copies (src/provision) is REFUSED — what it points at was never judged', () => {
    const { l, host } = site();
    for (const key of [...host.entries.keys()]) if (key.startsWith(`${AGENT_DIR}/src/provision/`)) host.entries.delete(key);
    host.entries.set(`${AGENT_DIR}/src/provision`, { type: 'symlink', uid: 0, gid: 0, mode: 0o777, body: '', target: '/home/example.org/agent_src/provision' });
    expect(refusals(l, host).join('\n')).toContain(`'${AGENT_DIR}/src/provision' (a symlink on the path of code root copies — it must be a real directory)`);
  });

  const notWhole = (why: string) =>
    `agent_dir '${AGENT_DIR}' could not be walked whole (${why}) — root copies the code it runs from this tree, so every entry ` +
    'must be judged; agent_dir must hold the agent checkout only (src/, node_modules/, package.json…)';

  test('an unlistable directory in the tree: REFUSED as a tree not walked whole (the trust walk), never skipped', () => {
    const { l, host } = site();
    host.unlistable.add(`${AGENT_DIR}/src`);
    expect(refusals(l, host)).toEqual([notWhole(`'${AGENT_DIR}/src' could not be listed (EACCES)`)]);
  });

  test('past the walk cap: REFUSED, never skipped', () => {
    const { l, host } = site();
    host.agentTreeCap = 2;
    expect(refusals(l, host)).toEqual([notWhole('it holds more than 2 entries')]);
    host.agentTreeCap = 3; // agent_dir, src/, src/index.ts
    accepted(l, host);
  });

  test('a file the agent account owns is refused on the trust law alone, whatever its bits', () => {
    const { l, host } = site();
    const owned = `${AGENT_DIR}/package.json`;
    host.entries.set(owned, { type: 'file', uid: 990, gid: 0, mode: 0o044, body: '' });
    // RCY-259: root would copy from a tree a non-root principal can replace.
    expect(refusals(l, host)).toEqual([
      `agent_dir '${AGENT_DIR}' holds 1 entry a non-root principal could replace ('${owned}' (owned by uid 990, not root)) — ` +
        `root copies the code it runs from this tree: chown -R root:root ${AGENT_DIR} && chmod -R u=rwX,go=rX ${AGENT_DIR}`,
    ]);
  });
});

describe('rule 1: the way down, and the pinned runtimes', () => {
  test('Ubuntu home: /home/<site> root 0750 → refused for every account that goes through it; 0751 (traverse only) → ok', () => {
    const { l, host } = site();
    entry(host, SITE).mode = 0o750;
    expect(refusals(l, host)).toEqual([
      `'${SITE}' cannot be traversed by dedalo-pubhost (the agent) — chmod o+x ${SITE}`,
      `'${SITE}' cannot be traversed by dedalo-api-v2 (v2) — chmod o+x ${SITE}`,
      `'${SITE}' cannot be traversed by dedalo-api-v1 (v1) — chmod o+x ${SITE}`,
    ]);
    entry(host, SITE).mode = 0o751;
    accepted(l, host);
  });

  test('a directory above state_root alone is judged for EACH of the agent, v2 and v1 (each leg on its own)', () => {
    const l = derive({ ...siteDeclaration(), state_root: '/srv/pub_only/state' });
    const host = new FakeHost(l);
    entry(host, '/srv/pub_only').mode = 0o700; // only state_root lies below it
    expect(refusals(l, host)).toEqual([
      `'/srv/pub_only' cannot be traversed by dedalo-pubhost (the agent) — chmod o+x /srv/pub_only`,
      `'/srv/pub_only' cannot be traversed by dedalo-api-v2 (v2) — chmod o+x /srv/pub_only`,
      `'/srv/pub_only' cannot be traversed by dedalo-api-v1 (v1) — chmod o+x /srv/pub_only`,
    ]);
    entry(host, '/srv/pub_only').mode = 0o711;
    accepted(l, host);
  });

  test("the operator's real host: home root 0751 (traverse only) + host_agent root:root 0750 → accepted (RCZ-057: nothing but root reads it)", () => {
    const { l, host } = site();
    entry(host, SITE).mode = 0o751;
    entry(host, AGENT_DIR).mode = 0o750;
    accepted(l, host);
  });

  test('a directory above agent_dir alone is no account\'s way any more (RCZ-057); one above the runtime copy is the agent\'s and v2\'s', () => {
    const l = derive(unixDeclaration()); // agent_dir /opt/dedalo/publication/host_agent
    const host = new FakeHost(l);
    entry(host, '/opt/dedalo').mode = 0o700;
    accepted(l, host);
    // The copy the units run lies below host_base: an existing directory above it closed to others is named for both.
    const above = '/var/lib/dedalo_publication_host';
    host.seedDir(above);
    entry(host, above).mode = 0o700;
    expect(refusals(l, host)).toEqual([
      `'${above}' cannot be traversed by dedalo-pubhost (the agent) — chmod o+x ${above}`,
      `'${above}' cannot be traversed by dedalo-api-v2 (v2) — chmod o+x ${above}`,
    ]);
  });

  test('a group-owned ancestor: the account in that group traverses it, the others are told the class that applies', () => {
    const { l, host } = site();
    entry(host, SITE).mode = 0o750;
    entry(host, SITE).gid = 33; // www-data: v1's primary
    expect(refusals(l, host)).toEqual([
      `'${SITE}' cannot be traversed by dedalo-pubhost (the agent) — chmod o+x ${SITE}`,
      `'${SITE}' cannot be traversed by dedalo-api-v2 (v2) — chmod o+x ${SITE}`,
    ]);
  });

  test('bun_bin only root can run (root:root 0744) → accepted: the agent and v2 exec root\'s copy of it (RCZ-057)', () => {
    const { l, host } = site();
    entry(host, BUN).mode = 0o744;
    accepted(l, host);
  });

  test('an ancestor of bun_bin v2 cannot cross is no refusal any more (RCZ-057)', () => {
    const { l, host } = site();
    entry(host, `${SITE}/.bun`).mode = 0o750;
    entry(host, `${SITE}/.bun`).gid = 1000;
    accepted(l, host);
  });

  test('php_bin is judged for the agent (the v1 syntax check), never for v2', () => {
    const { l, host } = site();
    entry(host, l.v1!.phpBin).mode = 0o700;
    expect(refusals(l, host)).toEqual([
      `php_bin '${l.v1!.phpBin}' is not readable and executable by dedalo-pubhost (the agent) — chmod o+rx ${l.v1!.phpBin}`,
    ]);
  });

  test("an account whose groups cannot be read is refused, not assumed", () => {
    const { l, host } = site();
    host.accountGroups.delete('dedalo-api-v1');
    expect(refusals(l, host)).toEqual([
      "the groups of user 'dedalo-api-v1' (v1.user) could not be read (id -G dedalo-api-v1) — this host's user database does not answer",
    ]);
  });

  test("state_root's OWN tree is the provisioner's (MODES): drift there is planned, not refused", () => {
    const { l, host } = site();
    host.seedDir(l.state.root);
    entry(host, l.state.root).mode = 0o700;
    expect(accessRefusals(l, host.state())).toEqual([]);
    expect(plan(l, host.state())).toContainEqual({ op: 'chmod', path: l.state.root, mode: 0o755 });
  });
});

describe("rule 2: engine_group is the work system's group (unix only)", () => {
  const withGroup = (group: string, base: HostDeclaration = unixDeclaration()) => {
    const l = derive({ ...base, engine_group: group });
    return { l, host: new FakeHost(l) };
  };
  const line = (group: string, is: string) =>
    `engine_group '${group}' is ${is} — it must be a group that holds the account that runs Dédalo and nobody else (provision init creates <that account>_pubagent)`;

  test("the agent's own primary group → refused", () => {
    const { l, host } = withGroup('dedalo-pubhost');
    expect(refusals(l, host)).toEqual([line('dedalo-pubhost', "the agent's own group")]);
  });

  test("the v1 user's primary group → refused", () => {
    const { l, host } = withGroup('www-data');
    expect(refusals(l, host)).toEqual([line('www-data', "the v1 user's group")]);
  });

  test('the v2 group → refused', () => {
    const { l, host } = withGroup('dedalo-api-v2');
    expect(refusals(l, host)).toEqual([line('dedalo-api-v2', 'the v2 group')]);
  });

  test("the v2 user's own primary group (when it is not v2.group) → refused", () => {
    const { l, host } = withGroup('v2own');
    host.groups.set('v2own', 1234);
    host.accountGroups.set('dedalo-api-v2', { primary: 1234, all: [1234, 991] });
    expect(refusals(l, host)).toEqual([line('v2own', "the v2 user's group")]);
  });

  // RDA-1606: init blocks this state; the by-hand route applied it, and the public API held the socket's group.
  test('an account of this install that is a supplementary MEMBER of it → refused, naming the account; not on tls', () => {
    const users = ['dedalo-pubhost', 'dedalo-api-v1', 'dedalo-api-v2'];
    for (const user of users) {
      const { l, host } = withGroup('dedalo');
      const gid = host.groups.get('dedalo') as number;
      const own = host.accountGroups.get(user) as { primary: number; all: readonly number[] };
      host.accountGroups.set(user, { primary: own.primary, all: [...own.all, gid] });
      expect(refusals(l, host)).toEqual([
        `engine_group 'dedalo' has '${user}' as a member — every member can open the agent's socket, so it must hold the account that runs Dédalo and nobody else. Run: gpasswd -d ${user} dedalo, then restart what runs as it (a running program keeps its groups)`,
      ]);
      const tls: AgentLayout = { ...l, listen: derive(tlsDeclaration()).listen };
      expect(engineGroupRefusal(tls, host.state())).toBeNull();
    }
  });

  test("the work system's group → ok", () => {
    const { l, host } = withGroup('dedalo');
    accepted(l, host);
    expect(engineGroupRefusal(l, host.state())).toBeNull();
  });

  test('a tls listener has no socket group: rule 2 is not applied', () => {
    const tls = derive(tlsDeclaration());
    const host = new FakeHost(tls);
    accepted(tls, host);
    const forged: AgentLayout = { ...tls, identity: { ...tls.identity, engineGroup: 'dedalo-pubhost' } };
    expect(engineGroupRefusal(forged, host.state())).toBeNull();
    const unix = derive({ ...unixDeclaration(), engine_group: 'dedalo-pubhost' });
    expect(engineGroupRefusal(unix, host.state())).toBe(line('dedalo-pubhost', "the agent's own group"));
  });
});

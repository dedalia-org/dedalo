/**
 * siblings.ts — several instances on one host: what one may never share with another.
 * The CLI wiring (reading, parsing, refusing) is held by tests/provision_cli.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { hostDeps, hostSiblingIds, type ProvisionDeps, siblingProblems } from '../src/provision/cli';
import type { HostDeclaration } from '../src/provision/layout';
import { derive, v2ScratchSocket } from '../src/provision/layout';
import type { PathFacts } from '../src/provision/plan';
import {
  anySiblingHomeBound,
  heldLoopbackPorts,
  loopbackPorts,
  type SiblingIds,
  siblingRefusals,
} from '../src/provision/siblings';
import { tlsDeclaration, unixDeclaration } from './fixtures/provision_declaration';

/** A sibling with every principal, unit, port and root of its own; `patch` re-shares one. */
function separated(base: HostDeclaration, patch: Partial<HostDeclaration> = {}): HostDeclaration {
  return {
    ...base,
    instance: 'other',
    agent_user: 'pubhost-other',
    state_root: '/srv/pub_other',
    media: { mode: 'shared', root: '/mnt/media_other' },
    v1: { user: 'pool-other' },
    v2: {
      unit: 'api-v2-other',
      user: 'api-v2-other',
      group: 'api-v2-other',
      health_url: 'http://localhost/health',
    },
    ...patch,
  };
}

const judge = (own: HostDeclaration, other: HostDeclaration, ids: SiblingIds | null = null) =>
  siblingRefusals(derive(own), [{ source: '/etc/dedalo_publication_host/other.json', layout: derive(other) }], ids);

/** A host's ids: groups by name, accounts by user (primary first in `all`). */
function hostIds(groups: Record<string, number>, accounts: Record<string, number[]>): SiblingIds {
  return {
    groupId: name => groups[name] ?? null,
    userGroups: user => {
      const all = accounts[user];
      return all === undefined ? null : { primary: all[0] as number, all };
    },
  };
}

describe('siblingRefusals', () => {
  test('separated instances coexist; sharing the web server, php, bun, agent code and a shared media root is fine', () => {
    const own = unixDeclaration();
    expect(judge(own, separated(own, { media: own.media }))).toEqual([]);
  });

  test("a user is never shared across roles either: our agent_user as their v2.user is refused", () => {
    const own = unixDeclaration();
    const other = separated(own);
    expect(judge(own, { ...other, v2: { ...other.v2, user: own.agent_user } })).toEqual([
      `agent_user '${own.agent_user}' is that instance's v2.user — also used by instance 'other' (/etc/dedalo_publication_host/other.json); give each instance its own users (one compromised instance must not reach the other)`,
    ]);
  });

  test('tls: the same address and port is refused; another port on the same address is fine', () => {
    const own = tlsDeclaration();
    expect(judge(own, separated(own)).join('\n')).toContain(`listen ${own.listen.kind === 'tls' ? own.listen.host : ''}`);
    const listen = own.listen.kind === 'tls' ? { ...own.listen, port: own.listen.port + 1 } : own.listen;
    expect(judge(own, separated(own, { listen }))).toEqual([]);
  });

  test('a copy-mode media root under the other instance state root, or a state root inside theirs, is refused', () => {
    const own = { ...unixDeclaration(), media: { mode: 'copy' as const, root: '/srv/pub_other/media' } };
    expect(judge(own, separated(own))).toEqual([
      "media.root (copy) '/srv/pub_other/media' overlaps that instance's state_root '/srv/pub_other' — also used by instance 'other' (/etc/dedalo_publication_host/other.json); use separate directories",
    ]);
    const nested = unixDeclaration();
    expect(judge(nested, separated(nested, { state_root: `${nested.state_root}/inner` })).join('\n')).toContain(
      `state_root '${nested.state_root}' overlaps that instance's state_root`,
    );
  });

  test('our v2 unit named like their web unit or their agent unit is refused (it would shadow or control it)', () => {
    const own = unixDeclaration();
    const other = separated(own, { web: { server: 'nginx', unit: 'nginx' } });
    expect(judge({ ...own, v2: { ...own.v2, unit: 'nginx' } }, other).join('\n')).toContain(
      "v2.unit 'nginx' is that instance's web.unit",
    );
    expect(judge({ ...own, v2: { ...own.v2, unit: 'dedalo-publication-host-other' } }, other).join('\n')).toContain(
      "v2.unit 'dedalo-publication-host-other' is that instance's agent unit",
    );
    // SEC7-200: and the units root installs beside theirs
    const theirs = derive(other);
    for (const [unit, role] of [
      [theirs.rulesUnitName, 'rules unit'],
      [`${theirs.agentUnitName}-audit-rotate`, 'audit-rotate unit'],
    ] as const) {
      expect(judge({ ...own, v2: { ...own.v2, unit } }, other).join('\n')).toContain(
        `v2.unit '${unit}' is that instance's ${role}`,
      );
    }
  });

  test('our engine_group as one of their service groups is refused (their code could open our socket)', () => {
    const own = unixDeclaration();
    const other = separated(own);
    expect(judge({ ...own, engine_group: other.v2.group }, other).join('\n')).toContain(
      `engine_group '${other.v2.group}' is that instance's v2.group`,
    );
    // One work system, one engine group: sharing it is the normal case.
    expect(judge(own, { ...other, engine_group: own.engine_group })).toEqual([]);
  });

  test('RCZ-049: a loopback tls listener on the port an earlier v2 used is no clash: v2 holds no port', () => {
    const own = { ...tlsDeclaration(), listen: { kind: 'tls' as const, host: '127.0.0.1', port: 3999 } };
    expect(judge(own, separated(own, { listen: { kind: 'tls', host: '10.9.0.9', port: 7443 } }))).toEqual([]);
  });

  test('segment-wise overlap: a "..x" child segment is inside, a sibling prefix is not', () => {
    const own = unixDeclaration();
    expect(judge(own, separated(own, { state_root: `${own.state_root}/..x` })).join('\n')).toContain('overlaps');
    expect(judge(own, separated(own, { state_root: `${own.state_root}x` }))).toEqual([]);
  });

  test('one pool user for two sites (or mod_php) is refused: it owns, and reads, both v1 configurations', () => {
    const own = unixDeclaration();
    expect(judge(own, separated(own, { v1: own.v1 }))).toEqual([
      `v1.user '${own.v1!.user}' is that instance's v1.user — also used by instance 'other' (/etc/dedalo_publication_host/other.json); run each site's v1 API in its own PHP-FPM pool, under its own user, and declare that user as v1.user`,
    ]);
  });

  test('our v1 user as their agent user is refused', () => {
    const own = unixDeclaration();
    expect(judge(own, separated(own, { agent_user: own.v1!.user })).join('\n')).toContain(
      `v1.user '${own.v1!.user}' is that instance's agent_user`,
    );
  });

  test('our shared (read-only) media root under a tree they write is refused', () => {
    const own = unixDeclaration();
    const other = separated(own, { state_root: '/mnt', media: { mode: 'none' } });
    expect(judge(own, other).join('\n')).toContain(`media.root '${own.media.root}' overlaps that instance's state_root '/mnt'`);
  });

  test("the web server's group shared by every site's pool is NOT a refusal: the v1 user guards the configuration", () => {
    const own = unixDeclaration();
    expect(judge(own, separated(own, { web: own.web }))).toEqual([]);
  });
});

describe('the site block across instances (spec S6)', () => {
  const siteOf = (domain: string, flavor: 'debian' | 'el' | 'remi' = 'debian') => ({ domain, fpm: { flavor, version: '8.4' } });
  const own: HostDeclaration = { ...unixDeclaration(), v1: { user: 'test_v1' }, site: siteOf('a.example.org') };

  test('two sites on one host, each its own: coexist', () => {
    expect(judge(own, separated(own, { site: siteOf('b.example.org') }))).toEqual([]);
  });

  test('the same domain is refused, named', () => {
    const refusals = judge(own, separated(own, { site: siteOf('a.example.org') }));
    expect(refusals.some(line => line.startsWith("site.domain 'a.example.org' — also used by instance 'other'"))).toBe(true);
  });

  test('the same v1Var, pool socket and pool file are refused (a shared paths.v1_var_base / fpm_pool_dir can collide)', () => {
    // derive() names these paths by instance, so two parsed declarations cannot meet here; the rule
    // still holds the line (a hand-edited override, a future flavour). Seam: a sibling layout forged to ours.
    const shared = { paths: { fpm_pool_dir: '/scratch/pool.d', v1_var_base: '/scratch/var' } };
    const a = derive({ ...own, ...shared });
    const b = derive({ ...separated(own, { site: siteOf('b.example.org') }), ...shared });
    const forged = { ...b, site: b.site === null ? null : { ...b.site, v1: a.site?.v1 ?? b.site.v1 } };
    const refusals = siblingRefusals(a, [{ source: '/etc/dedalo_publication_host/other.json', layout: forged }]);
    expect(refusals.some(line => line.includes("the v1 pool directory '/scratch/var/test/v1'"))).toBe(true);
    expect(refusals.some(line => line.includes("the v1 pool socket '/run/php/dedalo-test-v1-php8.4.sock'"))).toBe(true);
    expect(refusals.some(line => line.includes("the v1 pool file '/scratch/pool.d/dedalo_test_v1.conf'"))).toBe(true);
  });

  test('a sibling without a site never clashes on site fields', () => {
    expect(judge(own, separated(own, { site: undefined }))).toEqual([]);
  });

  test('anySiblingHomeBound: the host-wide ProtectHome fact (spec S10)', () => {
    const home = separated(unixDeclaration(), { state_root: '/home/b.example.org/dedalo' });
    expect(anySiblingHomeBound([{ source: 'x', layout: derive(home) }])).toBe(true);
    expect(anySiblingHomeBound([{ source: 'x', layout: derive(separated(unixDeclaration())) }])).toBe(false);
    expect(anySiblingHomeBound([])).toBe(false);
  });
});

/* ── RCY-104 / RCY-265: one set of loopback ports per instance, compared both ways ─────────── */

describe('loopback ports and v2 socket trees — never shared', () => {
  const SOURCE = '/etc/dedalo_publication_host/other.json';

  test('RCZ-049: v2 holds no loopback port; only a loopback agent listener does, and two never share one', () => {
    expect([...loopbackPorts(derive(unixDeclaration()))]).toEqual([]);
    const tls = { ...tlsDeclaration(), listen: { kind: 'tls' as const, host: '127.0.0.1', port: 4001 } };
    expect([...loopbackPorts(derive(tls))]).toEqual([4001]);
    expect(loopbackPorts(derive(tlsDeclaration())).has(7443)).toBe(false); // 10.8.0.2: not loopback
    expect(heldLoopbackPorts([derive(tls), derive(unixDeclaration())])).toEqual(new Set([4001]));
    expect(heldLoopbackPorts([])).toEqual(new Set());
    // one loopback listener shared: refused, one line from each side
    const shared = judge(tls, separated(tls));
    expect(shared.filter(line => line.includes('4001'))).toEqual([
      "listen port 4001 is that instance's loopback agent listener port — also used by instance 'other' (/etc/dedalo_publication_host/other.json); give each instance its own listener port",
    ]);
    expect(judge(tls, separated(tls, { listen: { kind: 'tls', host: '127.0.0.1', port: 4002 } }))).toEqual([]);
  });

  test('RCZ-049: distinct instances own disjoint v2 socket trees (live + every slot); one instance name twice is refused', () => {
    const socketsOf = (instance: string) => {
      const { sockets } = derive({ ...separated(unixDeclaration()), instance }).v2;
      return [sockets.live, ...[0, 1, 2, 3].map(slot => v2ScratchSocket(sockets.live, slot))];
    };
    const names = ['ab', 'abc', 'ab_c', 'museo', 'museo2', 'test'];
    for (const one of names) {
      const tree = derive({ ...separated(unixDeclaration()), instance: one }).v2.sockets.instanceDir;
      for (const socket of socketsOf(one)) expect(socket.startsWith(`${tree}/`)).toBe(true);
      for (const other of names.filter(name => name !== one)) {
        for (const socket of socketsOf(other)) expect(socket.startsWith(`${tree}/`)).toBe(false);
      }
    }
    const own = unixDeclaration();
    expect(judge(own, { ...separated(own), instance: own.instance })).toEqual([
      `/etc/dedalo_publication_host/other.json declares instance '${own.instance}' too — one declaration per instance; remove one`,
    ]);
    expect(siblingRefusals(derive(unixDeclaration()), [], null)).toEqual([]);
    expect(SOURCE).toContain('other');
  });
});

/* ── RCY-271: groups by gid, both directions ────────────────────────────────────────────────── */

describe('groups that open an instance are held by none of the other\'s side (by gid, both ways)', () => {
  test("the NEWCOMER whose v2.group is an existing sibling's engine_group is refused (by name, no ids needed)", () => {
    const existing = unixDeclaration(); // engine_group 'dedalo'
    const newcomer = separated(existing, { engine_group: 'other_pubagent', v2: { ...separated(existing).v2, group: existing.engine_group as string } });
    expect(judge(newcomer, existing).join('\n')).toContain(`v2.group '${existing.engine_group}' is that instance's engine_group`);
    // from the existing side it is the same clash, said once
    expect(judge(existing, newcomer).filter(line => line.includes(`'${existing.engine_group}'`))).toEqual([
      `engine_group '${existing.engine_group}' is that instance's v2.group — also used by instance 'other' (/etc/dedalo_publication_host/other.json); use a group that holds the account that runs Dédalo and nobody else (<account>_pubagent), never a web or API group`,
    ]);
  });

  test("a v2.group that is a sibling principal's PRIMARY group (no name in any declaration) is refused, both ways", () => {
    const own = unixDeclaration();
    const other = separated(own);
    // useradd --user-group: their agent user's own group happens to be our v2.group (gid 5001)
    const ids = hostIds(
      { 'dedalo-api-v2': 5001, dedalo: 5000, 'api-v2-other': 6001 },
      { 'pubhost-other': [5001], 'pool-other': [6100], 'api-v2-other': [6001], 'dedalo-pubhost': [7000, 5001], 'dedalo-api-v1': [7100], 'dedalo-api-v2': [5001] },
    );
    expect(judge(own, other, ids).join('\n')).toContain("v2.group 'dedalo-api-v2' is that instance's agent_user 'pubhost-other''s primary group");
    expect(judge(other, own, ids).join('\n')).toContain("agent_user 'pubhost-other''s primary group is that instance's v2.group 'dedalo-api-v2'");
    // without ids the primary group is invisible: the name-only comparison misses it
    expect(judge(own, other)).toEqual([]);
  });

  test('our engine_group held (supplementary) by one of their principals is refused; one engine_group shared by both is not', () => {
    const own = unixDeclaration();
    const other = separated(own, { engine_group: own.engine_group });
    const ids = hostIds(
      { 'dedalo-api-v2': 5001, dedalo: 5000, 'api-v2-other': 6001 },
      { 'pubhost-other': [6000, 6001], 'pool-other': [6100], 'api-v2-other': [6001], 'dedalo-pubhost': [7000, 5001], 'dedalo-api-v1': [7100], 'dedalo-api-v2': [5001] },
    );
    expect(judge(own, other, ids)).toEqual([]);
    const member = hostIds(
      { 'dedalo-api-v2': 5001, dedalo: 5000, 'api-v2-other': 6001 },
      { 'pubhost-other': [6000, 6001, 5000], 'pool-other': [6100], 'api-v2-other': [6001] },
    );
    expect(judge(own, other, member).join('\n')).toContain("engine_group 'dedalo' is that instance's a group agent_user 'pubhost-other' holds");
  });

  test('every line starts with OUR declared field (the engine draft form maps the first word to a field)', () => {
    const own = unixDeclaration();
    const crossed = separated(own, { engine_group: own.v2.group, v2: { ...separated(own).v2, group: own.engine_group as string } });
    const ids = hostIds({ 'dedalo-api-v2': 5001, dedalo: 5000 }, { 'dedalo-pubhost': [5000] });
    for (const [a, b] of [[own, crossed], [crossed, own]] as const) {
      const lines = judge(a, b, ids);
      expect(lines.length).toBeGreaterThan(2);
      for (const line of lines) expect(line).toMatch(/^(agent_user|v1\.user|v2\.user|v2\.group|engine_group|v2\.unit|instance|listen|state_root|media\.root|site\.domain|the v1 pool) /);
    }
  });

  test('one clash found from both sides is one line; two crossings are two', () => {
    const own = unixDeclaration();
    const shared = judge(own, separated(own, { v2: { ...separated(own).v2, group: own.v2.group } }));
    expect(shared.filter(line => line.includes(`'${own.v2.group}'`))).toHaveLength(1);
    // our v2.group = their engine_group AND our engine_group = their v2.group: two groups, two lines
    const crossed = separated(own, { engine_group: own.v2.group, v2: { ...separated(own).v2, group: own.engine_group as string } });
    const lines = judge(own, crossed);
    expect(lines.some(line => line.startsWith(`v2.group '${own.v2.group}' is that instance's engine_group`))).toBe(true);
    expect(lines.some(line => line.startsWith(`engine_group '${own.engine_group}' is that instance's v2.group`))).toBe(true);
  });
});

describe('the CLI passes the host ids (cli.ts readSiblings → siblingRefusals)', () => {
  const OWN = '/etc/dedalo_publication_host/test.json';
  const OTHER = '/etc/dedalo_publication_host/other.json';
  const dir: PathFacts = { type: 'dir', uid: 0, gid: 0, mode: 0o755 };
  const file: PathFacts = { type: 'file', uid: 0, gid: 0, mode: 0o644 };
  const deps = (ids: SiblingIds | undefined): ProvisionDeps =>
    ({
      readDeclaration: (path: string) => (path === OTHER ? JSON.stringify(separated(unixDeclaration())) : null),
      listDeclarations: () => [OWN, OTHER],
      canonical: (path: string) => path,
      lstat: (path: string) => (path.endsWith('.json') ? file : dir),
      hostIds: () => ids ?? null,
    }) as unknown as ProvisionDeps;

  test("a gid-only clash is refused through the CLI's own door, and only with the ids", () => {
    const layout = derive(unixDeclaration());
    const ids = hostIds({ 'dedalo-api-v2': 5001 }, { 'pubhost-other': [5001] });
    expect(siblingProblems(layout, OWN, deps(ids), new Set()).join('\n')).toContain("agent_user 'pubhost-other''s primary group");
    expect(siblingProblems(layout, OWN, deps(undefined), new Set())).toEqual([]);
  });

  // second review of C7b (S2): the PRODUCTION factory answers the host's ids (a null there falls back
  // to names with every harness green), and they come from the closed provisioner exec's own doors.
  test('hostDeps answers the host ids, routed to the provisioner exec (getent group / id -G)', () => {
    expect(hostDeps().hostIds()).not.toBeNull();
    const calls: string[] = [];
    const ids = hostSiblingIds({
      groupId: name => (calls.push(`groupId ${name}`), 5001),
      userGroups: user => (calls.push(`userGroups ${user}`), { primary: 5001, all: [5001, 5002] }),
    });
    expect(ids.groupId('dedalo-api-v2')).toBe(5001);
    expect(ids.userGroups('pubhost-other')).toEqual({ primary: 5001, all: [5001, 5002] });
    expect(calls).toEqual(['groupId dedalo-api-v2', 'userGroups pubhost-other']);
  });
});

describe('RCZ-171: the groups systemd grants at run time are held too', () => {
  test("derive refuses the host-wide group every agent holds as v2.group or engine_group", () => {
    const own = unixDeclaration();
    expect(() => derive({ ...own, v2: { ...own.v2, group: 'dedalo_pubhost' } })).toThrow(/v2\.group.*host-wide group every agent holds/);
    expect(() => derive({ ...own, engine_group: 'dedalo_pubhost' })).toThrow(/engine_group.*host-wide group every agent holds/);
  });

  test("a v2.group that IS the host-wide group by gid (another name) is refused: the sibling's agent unit holds it (SupplementaryGroups=)", () => {
    const own = unixDeclaration();
    const ids = hostIds({ dedalo_pubhost: 7001, pubhost_alias: 7001 }, {});
    const refusals = judge({ ...own, v2: { ...own.v2, group: 'pubhost_alias' } }, separated(own), ids);
    expect(refusals.some(line => line.startsWith("v2.group 'pubhost_alias' is that instance's a group the agent unit holds (SupplementaryGroups=)"))).toBe(true);
    // without the alias: no clash
    expect(judge(own, separated(own), ids)).toEqual([]);
  });
});

describe('RCZ-054: one media backend, one publication instance', () => {
  const backend = {
    unit: 'dedalo-web@museo',
    user: 'dw_museo',
    group: 'ded_museo',
    port: 648,
    config: '/etc/apache2/dedalo/museo/backend.conf',
    httpd: '/usr/sbin/apache2',
    path: '/dedalo/media',
  };
  const onBackend = (decl: HostDeclaration, patch: Partial<typeof backend> = {}): HostDeclaration => ({
    ...decl,
    media: { mode: 'shared', root: '/srv/dedalo/museo/dedalo/media', backend: { ...backend, ...patch } },
  });

  test('two instances on the same backend are refused, both ways; distinct backends coexist', () => {
    const own = onBackend(unixDeclaration());
    const other = onBackend(separated(unixDeclaration()));
    const refusals = judge(own, other);
    expect(refusals.filter(line => line.startsWith("media.backend.unit 'dedalo-web@museo'"))).toHaveLength(1);
    expect(siblingRefusals(derive(other), [{ source: 'own.json', layout: derive(own) }]).some(line => line.startsWith('media.backend.unit'))).toBe(true);
    const elsewhere = onBackend(separated(unixDeclaration()), {
      unit: 'dedalo-web@archivo',
      user: 'dw_archivo',
      group: 'ded_archivo',
      port: 650,
      config: '/etc/apache2/dedalo/archivo/backend.conf',
    });
    expect(judge(own, { ...elsewhere, media: { ...elsewhere.media, root: '/srv/dedalo/archivo/dedalo/media' } }).filter(line => line.startsWith('media.backend'))).toEqual([]);
  });
});

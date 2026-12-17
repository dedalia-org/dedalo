/**
 * Q5 (owner ruling 2026-12-17, RCZ-049) — WHO may connect to an instance's v2 socket: a per-instance
 * group {the web server's account, the agent}, DAC only.
 *
 *   - the group is DERIVED from the instance (`<instance>_v2sock`, a long one shortened, ≤ 32), never
 *     one of the declared groups (v2.group reads v2.env; engine_group opens the agent's socket);
 *   - both v2 units run with it as Group= (so systemd's RuntimeDirectory= and v2's 0660 socket carry
 *     it) and keep v2.group as SupplementaryGroups=; the runtime directory is MODES.v2Runtime, 0710;
 *   - the agent holds it through its unit (SupplementaryGroups=), its account untouched;
 *   - the web account is the SITE's server's (webUserFor), null without a site;
 *   - provision apply creates the group and puts the web account in it, then reloads the web server
 *     (new workers take the group); nothing when both are right;
 *   - a sibling holding our socket group is refused (siblings.ts);
 *   - the exec doors admit only a `_v2sock` group and only a web server account.
 */
import { describe, expect, test } from 'bun:test';
import { dirname } from 'node:path';
import type { HostDeclaration } from '../src/provision/layout';
import { derive, LayoutError, MODES, v2SocketGroup, webUserFor } from '../src/provision/layout';
import { plan, planReport, renderAll, socketGroupActions } from '../src/provision/plan';
import { agentUnitGroups } from '../src/provision/render/unit_agent';
import { PENDING_FACTS } from '../src/provision/render/types';
import { v2UnitGroups } from '../src/provision/render/unit_v2';
import { siblingRefusals } from '../src/provision/siblings';
import { unixDeclaration } from './fixtures/provision_declaration';
import { FakeHost, FakeInitHost } from './support/provision_fake_host';

/** The fixture instance with a Debian Apache site (its web account: www-data). */
function site(): HostDeclaration {
  return { ...unixDeclaration(), site: { domain: 'museum.example.org', fpm: { flavor: 'debian', version: '8.2' } } };
}

/** A host for it: the FPM install present, the web and FPM units running (provision_plan.test.ts siteHost). */
function siteHost(): { layout: ReturnType<typeof derive>; host: FakeInitHost } {
  const layout = derive(site());
  const host = new FakeInitHost(layout, { os: 'debian', selinux: 'absent' });
  const fpm = layout.site?.v1?.fpm;
  if (fpm !== undefined) {
    host.seedFile(fpm.bin, '', 0o755);
    host.seedDir(dirname(fpm.poolFile));
    host.units.set(fpm.unit, { enabled: true, active: true });
  }
  host.seedDir('/var/lib');
  return { layout, host };
}

function refusal(decl: HostDeclaration): LayoutError {
  try {
    derive(decl);
  } catch (error) {
    if (error instanceof LayoutError) return error;
    throw error;
  }
  throw new Error('derive accepted the declaration');
}

describe('the socket group is derived from the instance', () => {
  test('`<instance>_v2sock`; a long instance is shortened to 32 characters, two long ones never meet', () => {
    expect(derive(unixDeclaration()).v2.socketGroup).toBe('test_v2sock');
    const a = v2SocketGroup('a'.repeat(32));
    const b = v2SocketGroup(`${'a'.repeat(31)}b`);
    expect(a.length).toBeLessThanOrEqual(32);
    expect(a.endsWith('_v2sock')).toBe(true);
    expect(a).not.toBe(b);
  });

  test('v2.group or engine_group naming it is refused (it would open v2.env / the agent socket to the web account)', () => {
    const decl = unixDeclaration();
    expect(refusal({ ...decl, v2: { ...decl.v2, group: 'test_v2sock' } }).field).toBe('v2.group');
    expect(refusal({ ...decl, engine_group: 'test_v2sock' }).field).toBe('engine_group');
  });

  test("the web account is the site server's; none without a site", () => {
    expect(derive(site()).v2.webAccount).toBe('www-data');
    expect(derive(unixDeclaration()).v2.webAccount).toBeNull();
  });
});

describe('the units carry it', () => {
  test('v2 and its scratch template: Group=<socket group>, SupplementaryGroups=<v2.group>, RuntimeDirectoryMode=0710', () => {
    const layout = derive(site());
    expect(v2UnitGroups(layout)).toEqual({ group: 'test_v2sock', supplementary: [layout.identity.v2Group] });
    expect(MODES.v2Runtime).toEqual({ owner: 'v2', group: 'v2SocketGroup', mode: 0o710 });
    const units = renderAll(layout, PENDING_FACTS).filter(a => a.kind === 'unit_v2' || a.kind === 'v2_scratch_unit');
    expect(units).toHaveLength(2);
    for (const unit of units) {
      expect(unit.body).toContain('\nGroup=test_v2sock\n');
      expect(unit.body).toContain(`\nSupplementaryGroups=${layout.identity.v2Group}\n`);
      expect(unit.body).toContain('\nRuntimeDirectoryMode=0710\n');
    }
  });

  test('the agent unit holds it (SupplementaryGroups=), never through its account', () => {
    const layout = derive(site());
    expect(agentUnitGroups(layout).supplementary).toContain('test_v2sock');
    const unit = renderAll(layout, PENDING_FACTS).find(a => a.kind === 'unit_agent');
    expect(unit?.body).toMatch(/\nSupplementaryGroups=[^\n]*\btest_v2sock\b/);
  });
});

describe('provision apply creates the group and the web account joins it', () => {
  test('missing group: created, the web account joined, the web server configtested and reloaded — in that order', () => {
    const { layout, host } = siteHost();
    host.groups.delete('test_v2sock');
    host.accountGroups.set('www-data', { primary: 33, all: [33] });
    const ops = plan(layout, host.state()).map(a => (a.op === 'group-create' ? `${a.op} ${a.group}` : a.op === 'group-join' ? `${a.op} ${a.group} ${a.user}` : a.op));
    const create = ops.indexOf('group-create test_v2sock');
    const join = ops.indexOf('group-join test_v2sock www-data');
    expect(create).toBeGreaterThanOrEqual(0);
    expect(join).toBeGreaterThan(create);
    expect(ops.indexOf('web-reload')).toBeGreaterThan(join);
    expect(ops.indexOf('web-configtest')).toBeGreaterThan(join);
  });

  test('the group exists, the web account is not in it: joined and reloaded, nothing created', () => {
    const { layout, host } = siteHost();
    host.accountGroups.set('www-data', { primary: 33, all: [33] });
    const actions = plan(layout, host.state());
    expect(actions.some(a => a.op === 'group-create')).toBe(false);
    expect(actions.filter(a => a.op === 'group-join')).toEqual([{ op: 'group-join', instance: 'test', group: 'test_v2sock', user: 'www-data' }]);
    expect(actions.some(a => a.op === 'web-reload')).toBe(true);
  });

  test('both right: no group action', () => {
    const { layout, host } = siteHost();
    const actions = plan(layout, host.state());
    expect(actions.some(a => a.op === 'group-create' || a.op === 'group-join')).toBe(false);
  });

  test('applied: the group exists and the web account holds it; a second plan has nothing to do with it', async () => {
    const { apply } = await import('../src/provision/apply');
    const { layout, host } = siteHost();
    host.groups.delete('test_v2sock');
    host.accountGroups.set('www-data', { primary: 33, all: [33] });
    const report = apply(plan(layout, host.state()), host);
    expect(report.ok).toBe(true);
    const gid = host.groups.get('test_v2sock') as number;
    expect(host.accountGroups.get('www-data')?.all).toContain(gid);
    expect(host.calls).toContain('groupadd test_v2sock');
    expect(host.calls).toContain('usermod -aG test_v2sock www-data');
    expect(plan(layout, host.state()).some(a => a.op === 'group-create' || a.op === 'group-join')).toBe(false);
  });

  test('idempotent: plan+apply twice — the second run plans no group action and changes nothing (Q11)', async () => {
    const { apply } = await import('../src/provision/apply');
    const { layout, host } = siteHost();
    host.groups.delete('test_v2sock');
    host.accountGroups.set('www-data', { primary: 33, all: [33] });
    expect(apply(plan(layout, host.state()), host).ok).toBe(true);
    const groupsAfterFirst = JSON.stringify([...host.groups]);
    const membershipAfterFirst = JSON.stringify([...host.accountGroups]);
    const callsAfterFirst = host.calls.length;
    const second = plan(layout, host.state());
    expect(second.filter(a => a.op === 'group-create' || a.op === 'group-join')).toEqual([]);
    expect(apply(second, host).ok).toBe(true);
    // Nothing the second run did touched a group or a membership: no groupadd, no usermod, same database.
    expect(host.calls.slice(callsAfterFirst).filter(call => /^(groupadd|usermod) /.test(call))).toEqual([]);
    expect(JSON.stringify([...host.groups])).toBe(groupsAfterFirst);
    expect(JSON.stringify([...host.accountGroups])).toBe(membershipAfterFirst);
  });

  test('a converged host whose web account left the group: joined again, and THAT alone reloads the web server', async () => {
    const { apply } = await import('../src/provision/apply');
    const { layout, host } = siteHost();
    expect(apply(plan(layout, host.state()), host).ok).toBe(true);
    expect(plan(layout, host.state()).map(a => a.op)).not.toContain('web-reload');
    host.accountGroups.set('www-data', { primary: 33, all: [33] });
    const ops = plan(layout, host.state()).map(a => a.op);
    expect(ops).toEqual(['group-join', 'web-configtest', 'web-reload']);
  });

  test('a site whose web account does not exist: refused, naming the account (the web server is installed first)', () => {
    const { layout, host } = siteHost();
    host.users.delete('www-data');
    const refusals: string[] = [];
    expect(socketGroupActions(layout, host.state(), refusals).map(a => a.op)).toEqual([]);
    expect(refusals).toEqual([expect.stringContaining("the web server's account 'www-data'")]);
    expect(refusals[0]).toContain('test_v2sock');
  });

  test('no site: the group is created, no account joined; the report says the proxy account is the operator’s to add', () => {
    const layout = derive(unixDeclaration());
    const host = new FakeHost(layout);
    host.groups.delete('test_v2sock');
    const actions = plan(layout, host.state());
    expect(actions.some(a => a.op === 'group-create')).toBe(true);
    expect(actions.some(a => a.op === 'group-join')).toBe(false);
    expect(planReport(layout, host.state()).facts.join('\n')).toContain("usermod -aG test_v2sock <your web server's account>");
  });
});

describe('a sibling never holds it', () => {
  test("a sibling whose v2.group is our socket group is refused, named", () => {
    const own = unixDeclaration();
    const other: HostDeclaration = {
      ...own,
      instance: 'other',
      agent_user: 'pubhost-other',
      state_root: '/srv/pub_other',
      media: { mode: 'shared', root: '/mnt/media_other' },
      v1: { user: 'pool-other' },
      v2: { unit: 'api-v2-other', user: 'api-v2-other', group: 'test_v2sock', health_url: 'http://localhost/health' },
    };
    const refusals = siblingRefusals(derive(own), [{ source: '/etc/dedalo_publication_host/other.json', layout: derive(other) }]);
    expect(refusals.join('\n')).toContain('test_v2sock');
  });
});

describe('the exec doors are bound to THEIR instance (owner ruling 2026-12-17, Q11)', () => {
  // Through the real doors with a recording spawner: a refusal throws and spawns NOTHING.
  const recording = async () => {
    const { provisionExec } = await import('../src/exec');
    const spawned: string[][] = [];
    const exec = provisionExec({ run: argv => (spawned.push([...argv]), { code: 0, stdout: '', stderr: '' }) });
    return { exec, spawned };
  };

  test('the instance\'s own group, the web server accounts: spawned exactly', async () => {
    const { exec, spawned } = await recording();
    expect(exec.v2SocketGroupCreate('test', 'test_v2sock').code).toBe(0);
    for (const user of ['www-data', 'apache', 'nginx']) expect(exec.v2SocketGroupJoin('test', 'test_v2sock', user).code).toBe(0);
    // A long instance's shortened name is its own too.
    const long = 'a'.repeat(30);
    expect(exec.v2SocketGroupCreate(long, v2SocketGroup(long)).code).toBe(0);
    expect(spawned).toEqual([
      ['/usr/sbin/groupadd', '--system', 'test_v2sock'],
      ['/usr/sbin/usermod', '-aG', 'test_v2sock', 'www-data'],
      ['/usr/sbin/usermod', '-aG', 'test_v2sock', 'apache'],
      ['/usr/sbin/usermod', '-aG', 'test_v2sock', 'nginx'],
      ['/usr/sbin/groupadd', '--system', v2SocketGroup(long)],
    ]);
    // Every account a layout can name as its web account passes the member door (one list, layout.ts).
    for (const flavor of ['debian', 'el'] as const) for (const server of ['apache', 'nginx'] as const) expect(() => exec.v2SocketGroupJoin('test', 'test_v2sock', webUserFor(flavor, server))).not.toThrow();
  });

  test('refused, nothing spawned: another instance\'s `_v2sock`, any other group, a bad instance', async () => {
    const { exec, spawned } = await recording();
    for (const [instance, group] of [
      ['test', 'museum_org_v2sock'], // another instance's socket group
      ['museum_org', 'test_v2sock'],
      ['test', '_v2sock'],
      ['test', 'test_v2sock2'],
      ['test', 'dedalo-api-v2'],
      ['test', 'root'],
      ['test', 'test_pubagent'],
      ['Test', 'Test_v2sock'], // not an instance name
      ['', '_v2sock'],
    ] as const) {
      expect(() => exec.v2SocketGroupCreate(instance, group), `${instance}/${group}`).toThrow(/exec:/);
      expect(() => exec.v2SocketGroupJoin(instance, group, 'www-data'), `${instance}/${group}`).toThrow(/exec:/);
    }
    expect(spawned).toEqual([]);
  });

  test('refused, nothing spawned: any account that is not a web server\'s', async () => {
    const { exec, spawned } = await recording();
    for (const user of ['root', 'dedalo-pubhost', 'dedalo-api-v2', 'test_agent', 'museum_site', '', 'www-data2']) {
      expect(() => exec.v2SocketGroupJoin('test', 'test_v2sock', user), user).toThrow(/exec:/);
    }
    expect(spawned).toEqual([]);
  });
});

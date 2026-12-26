/**
 * plan(): pure, ordered, writes only on drift, refuses what is not ours, refuses code a
 * non-root principal could replace, configtest before any web reload.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { runtimeLinkVerdict } from '../src/provision/agent_runtime';
import { apply } from '../src/provision/apply';
import { renderAuditRotatorVersion } from '../src/provision/audit_rotator';
import { stamp } from '../src/provision/hash';
import { MAP_GRAMMAR, MAP_RENDERER_FILES, MAP_RENDERER_REVISION } from '../src/provision/host_map_renderer';
import type { AgentLayout, HostDeclaration } from '../src/provision/layout';
import { derive, HOST_MAP_UNIT, markerContent, PUBHOST_GROUP } from '../src/provision/layout';
import type {
  Action,
  HostState,
  MkdirAction,
  PathFacts,
  RemoveAction,
  RemoveLeftoverAction,
  RemoveTreeAction,
  RuntimeInstallAction,
  SelinuxImportAction,
  SelinuxObserved,
  SelinuxRestoreconAction,
  WriteAction,
} from '../src/provision/plan';
import {
  AGENT_DEV_DEPENDENCIES,
  agentDevDependencyPaths,
  agentScratchPath,
  ancestorsBelow,
  assertPlanIsCoherent,
  assertRendererCensus,
  describe as describeAction,
  hostDirTemp,
  judgeAncestors,
  managedUnitNames,
  PlanRefused,
  POLKIT_DAEMON_USER,
  plan,
  planReport,
  RENDERERS,
  renderAll,
  selinuxPaths,
  TEST_SCRATCH_DIR,
  trustProblem,
  v2EnvPath,
} from '../src/provision/plan';
import { auditRotateTimerPath, auditRotateUnitPath } from '../src/provision/render/audit_rotate';
import { hostMapUnitPath } from '../src/provision/render/host_map_unit';
import type { Renderer } from '../src/provision/render/types';
import { artifact, PENDING_FACTS } from '../src/provision/render/types';
import { owedUnits, renderRestartOwed, restartOwedPath } from '../src/provision/restart_owed';
import { encodeSelinuxState, parseSelinuxState, restoreconTargets, selinuxRules } from '../src/provision/selinux';
import { V2_RUN_TYPE } from '../src/provision/selinux_module';
import { envelopePcre } from '../src/rules/directives';
import { unixDeclaration } from './fixtures/provision_declaration';
import { FakeHost, FakeInitHost } from './support/provision_fake_host';

/** A root copy as observed with no `current` link: `installed` the VERSION text the decision reads (agent_runtime.ts). */
function observedCopy(installed: string | null, ownDigest: string | null): NonNullable<HostState['renderer']> {
  return { installed, ownDigest, active: null, linkProblem: null, entries: [] };
}

function layout(): AgentLayout {
  return derive(unixDeclaration());
}

function converged(l: AgentLayout): FakeHost {
  const host = new FakeHost(l);
  const report = apply(plan(l, host.state()), host);
  if (!report.ok) throw new Error(`fixture apply failed: ${report.failure?.detail}`);
  return host;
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

function entry(host: FakeHost, path: string) {
  const found = host.entries.get(path);
  if (!found) throw new Error(`fixture: no entry at ${path}`);
  return found;
}

describe('trust helpers', () => {
  test('ancestorsBelow: strict ancestors below the trust root, shallowest first', () => {
    expect(ancestorsBelow('/srv/a/b', '/')).toEqual(['/srv', '/srv/a']);
    expect(ancestorsBelow('/srv', '/')).toEqual([]);
    expect(ancestorsBelow('/scratch/x/y', '/scratch')).toEqual(['/scratch/x']);
    expect(() => ancestorsBelow('/elsewhere/y', '/scratch')).toThrow(/not under the trust root/);
  });

  test('trustProblem: root or the declared root uid, never group/world-writable', () => {
    expect(trustProblem({ uid: 0, mode: 0o755 }, 0)).toBeNull();
    expect(trustProblem({ uid: 501, mode: 0o755 }, 501)).toBeNull();
    expect(trustProblem({ uid: 990, mode: 0o755 }, 0)).toBe('owned by uid 990, not root');
    expect(trustProblem({ uid: 0, mode: 0o775 }, 0)).toBe('group- or world-writable (mode 0775)');
  });
});

describe('renderer registry', () => {
  test('census: every ARTIFACT_KINDS entry has exactly one renderer', () => {
    expect(() => assertRendererCensus(RENDERERS)).not.toThrow();
    expect(() => assertRendererCensus([])).toThrow(/no renderer is registered for the artifact kind 'env'/);
    expect(() => assertRendererCensus([...RENDERERS, ...RENDERERS])).toThrow(/two renderers/);
  });

  test('renderAll: sorted, one path one artifact', () => {
    const l = layout();
    expect(renderAll(l).map(a => a.path)).toEqual([
      l.envFile,
      l.engineFragmentPath,
      l.polkitPath,
      l.rulesUnitPath,
      l.v2ScratchUnitPath,
      l.v2UnitPath,
      auditRotateUnitPath(l),
      auditRotateTimerPath(l),
      l.agentUnitPath,
    ]);
    const twin: Renderer = { kind: 'env', render: x => [artifact(x, { kind: 'env', path: x.envFile, mode: 'envFile', body: 'x\n' })] };
    expect(() => renderAll(l, PENDING_FACTS, [...RENDERERS, twin])).toThrow(/written twice/);
  });
});

describe('plan on a fresh host', () => {
  const l = layout();
  const actions = plan(l, new FakeHost(l).state());

  test('mkdir every declared directory, parents first, with its MODES row', () => {
    const mkdirs = actions.filter(a => a.op === 'mkdir');
    const own = new Set(l.directories.map(d => d.path));
    expect(mkdirs.filter(a => own.has(a.path)).map(a => a.path)).toEqual(l.directories.map(d => d.path));
    // …and the host-wide state (spec S11): its missing ancestors, HOST_BASE and its locks, each via a temporary name.
    expect(mkdirs.filter(a => !own.has(a.path)).map(a => [a.path, a.via, a.owner, a.group, a.mode])).toEqual([
      ['/var', '/.var.dedalo-provision.tmp', 'root', 'root', 0o755],
      ['/var/lib', '/var/.lib.dedalo-provision.tmp', 'root', 'root', 0o755],
      ['/var/lib/dedalo_publication_host', '/var/lib/.dedalo_publication_host.dedalo-provision.tmp', 'root', 'root', 0o755],
      ['/var/lib/dedalo_publication_host/_host', '/var/lib/dedalo_publication_host/._host.dedalo-provision.tmp', 'root', 'root', 0o755],
      // API v2's trees (owner decision 2026-12-23, item 15): the host-wide base; the instance's is the layout's own row.
      ['/var/lib/dedalo_publication_host/_host/api_v2', '/var/lib/dedalo_publication_host/_host/.api_v2.dedalo-provision.tmp', 'root', 'root', 0o755],
      // The audit rotator's root-owned copies (RCY-100): the host-wide base via a temporary name, the
      // instance's own directory below it plainly (no other instance creates that name).
      ['/var/lib/dedalo_publication_host/_host/audit_rotator', '/var/lib/dedalo_publication_host/_host/.audit_rotator.dedalo-provision.tmp', 'root', 'root', 0o755],
      ['/var/lib/dedalo_publication_host/_host/audit_rotator/test', undefined, 'root', 'root', 0o755],
      ['/var/lib/dedalo_publication_host/_host/locks', '/var/lib/dedalo_publication_host/_host/.locks.dedalo-provision.tmp', 'root', 'root', 0o700],
      // Root's rules-applier copies (SEC7-008/042/044): same shape as audit_rotator.
      ['/var/lib/dedalo_publication_host/_host/rules_applier', '/var/lib/dedalo_publication_host/_host/.rules_applier.dedalo-provision.tmp', 'root', 'root', 0o755],
      ['/var/lib/dedalo_publication_host/_host/rules_applier/test', undefined, 'root', 'root', 0o755],
      // Root's agent runtime copies (RCZ-057): the same shape as the rotator's, read and run by the agent and v2.
      ['/var/lib/dedalo_publication_host/_host/runtime', '/var/lib/dedalo_publication_host/_host/.runtime.dedalo-provision.tmp', 'root', 'root', 0o755],
      ['/var/lib/dedalo_publication_host/_host/runtime/test', undefined, 'root', 'root', 0o755],
    ]);
    expect(mkdirs.find(a => a.path === l.credentialsDir)).toMatchObject({ owner: 'root', group: 'root', mode: 0o700 });
    expect(mkdirs.find(a => a.path === l.state.root)).toMatchObject({ owner: 'root', uid: 0, mode: 0o755 });
    expect(mkdirs.find(a => a.path === l.state.publicationApi)).toMatchObject({ owner: 'root', uid: 0, mode: 0o755 });
    expect(mkdirs.find(a => a.path === l.state.audit)).toMatchObject({ owner: 'root', uid: 0, mode: 0o755 });
    expect(mkdirs.find(a => a.path === l.state.rules)).toMatchObject({ owner: 'root', uid: 0, mode: 0o755 });
    expect(mkdirs.find(a => a.path === l.state.rulesStaging)).toMatchObject({ owner: 'dedalo-pubhost', uid: 990, mode: 0o700 });
    expect(mkdirs.find(a => a.path === l.state.apis.v2.root)).toMatchObject({ owner: 'root', uid: 0, mode: 0o755 });
    expect(mkdirs.find(a => a.path === l.state.apis.v2.links)).toMatchObject({ owner: 'dedalo-pubhost', uid: 990, mode: 0o755 });
    expect(mkdirs.find(a => a.path === l.state.apis.v2.staging)).toMatchObject({ owner: 'dedalo-pubhost', uid: 990, mode: 0o700 });
    expect(mkdirs.find(a => a.path === l.v1!.dirs.shared)).toMatchObject({ group: 'root', gid: 0, mode: 0o711 });
  });

  test('writes the marker, mints the token, creates the audit log, then every artifact — in that order', () => {
    const writes = actions.filter(a => a.op === 'write');
    expect(writes.map(a => [a.path, a.label, a.disposition])).toEqual([
      ['/var/lib/dedalo_publication_host/_host/locks/provision.lock', 'host_lock', 'create'],
      ['/var/lib/dedalo_publication_host/_host/locks/web.lock', 'host_lock', 'create'],
      [l.state.marker, 'marker', 'create'],
      [l.serviceTokenPath, 'credential', 'create'],
      [l.state.auditFile, 'audit_log', 'create'],
      [l.envFile, 'env', 'create'],
      [l.engineFragmentPath, 'engine_fragment', 'create'],
      [l.polkitPath, 'polkit', 'create'],
      [l.rulesUnitPath, 'rules_apply_unit', 'create'],
      [l.v2ScratchUnitPath, 'v2_scratch_unit', 'create'],
      [l.v2UnitPath, 'unit_v2', 'create'],
      [auditRotateUnitPath(l), 'audit_rotate_unit', 'create'],
      [auditRotateTimerPath(l), 'audit_rotate_timer', 'create'],
      [l.agentUnitPath, 'unit_agent', 'create'],
    ]);
    expect(writes.find(a => a.path === l.sudoersPath)).toBeUndefined();
    expect(writes.find(a => a.path === l.rulesUnitPath)).toMatchObject({ mode: 0o644 });
    expect(writes[0]).toMatchObject({ content: { source: 'literal', body: '' }, owner: 'root', group: 'root', mode: 0o600 });
    expect(writes[1]).toMatchObject({ content: { source: 'literal', body: '' }, owner: 'root', group: 'root', gid: 0, mode: 0o600 });
    expect(writes[2]).toMatchObject({ content: { source: 'literal', body: markerContent('test') } });
    expect(writes[3]).toMatchObject({ content: { source: 'random', bytes: 32 }, mode: 0o600 });
    expect(writes[4]).toMatchObject({ content: { source: 'literal', body: '' }, owner: 'dedalo-pubhost', uid: 990, mode: 0o600 });
  });

  test('the audit log is made append-only, as the LAST filesystem action (chown/chmod would then fail)', () => {
    const seals = actions.filter(a => a.op === 'append-only');
    expect(seals).toEqual([{ op: 'append-only', path: l.state.auditFile }]);
    expect(actions.filter(a => ['mkdir', 'write', 'chown', 'chmod', 'append-only'].includes(a.op)).at(-1)).toEqual({
      op: 'append-only',
      path: l.state.auditFile,
    });
  });

  test('the tail: daemon-reload, enable both units and the audit rotation timer, start the agent and the timer (v2 has no release yet)', () => {
    // (the provision record, LAST, is retire's: tests/provision_retire.test.ts)
    expect(actions.filter(a => !['mkdir', 'write', 'append-only', 'provision-record'].includes(a.op))).toEqual([
      { op: 'daemon-reload' },
      { op: 'enable', unit: 'dedalo-publication-api-v2' },
      { op: 'enable', unit: 'dedalo-publication-host-test-audit-rotate.timer' },
      { op: 'enable', unit: 'dedalo-publication-host-test' },
      { op: 'start', unit: 'dedalo-publication-host-test-audit-rotate.timer' },
      { op: 'start', unit: 'dedalo-publication-host-test' },
    ]);
  });

  test('describe never prints the token', () => {
    const line = describeAction(actions.find(a => a.op === 'write' && a.label === 'credential') as Action);
    expect(line).toContain('32 random bytes, never shown');
  });
});

describe('plan on a converged host', () => {
  test('is empty — writes only on drift', () => {
    const l = layout();
    expect(plan(l, converged(l).state())).toEqual([]);
  });

  test('metadata drift → chown/chmod only, no write; a directory is fixed before files', () => {
    const l = layout();
    const host = converged(l);
    entry(host, l.envFile).mode = 0o666;
    entry(host, l.state.rulesStaging).uid = 0;
    expect(plan(l, host.state())).toEqual([
      { op: 'chown', path: l.state.rulesStaging, owner: 'dedalo-pubhost', group: 'root', uid: 990, gid: 0 },
      { op: 'chmod', path: l.envFile, mode: 0o644 },
    ]);
  });

  // RDA-474: the manual had v2.env installed root:<v2 group> 0640, and nothing but the guided install ever said so.
  test("an existing v2.env gets the layout's owner and mode, never its bytes; an absent one is the operator's to create", () => {
    const l = layout();
    const host = converged(l);
    const path = v2EnvPath(l);
    host.entries.set(path, { type: 'file', uid: 0, gid: 992, mode: 0o640, body: 'DB_PASSWORD=x\n' });
    expect(plan(l, host.state())).toEqual([
      { op: 'chown', path, owner: 'root', group: 'root', uid: 0, gid: 0 },
      { op: 'chmod', path, mode: 0o600 },
    ]);
    entry(host, path).gid = 0;
    entry(host, path).mode = 0o600;
    expect(plan(l, host.state())).toEqual([]);
  });

  test("a drifted parent's chown precedes the creation of its missing child", () => {
    const l = layout();
    const host = converged(l);
    entry(host, l.v1!.dirs.root).uid = 0;
    host.entries.delete(l.v1!.dirs.staging);
    const ops = plan(l, host.state()).map(a => `${a.op} ${'path' in a ? a.path : ''}`);
    expect(ops.indexOf(`chown ${l.v1!.dirs.root}`)).toBeLessThan(ops.indexOf(`mkdir ${l.v1!.dirs.staging}`));
  });

  test('a renderer change (valid stamp, other bytes) → rewrite, and restart when the agent runs', () => {
    const l = layout();
    const host = converged(l);
    entry(host, l.envFile).body = stamp('env', 'test', 'OLD="1"\n');
    host.units.set(l.agentUnitName, { enabled: true, active: true });
    const actions = plan(l, host.state());
    expect(actions.map(a => a.op)).toEqual(['write', 'restart']);
    expect(actions[0]).toMatchObject({ path: l.envFile, disposition: 'rewrite' });
    expect(actions[1]).toEqual({ op: 'restart', unit: 'dedalo-publication-host-test' });
  });

  test('a minted token (rotation: SERVICE_TOKEN removed) restarts the RUNNING agent — it reads the token once, at start', () => {
    // Measured on Ubuntu 24.04.5 (two-machine drill, 2026-10-09): the guided re-install after the
    // token was removed minted a new one but left the agent on the old one; init's verify.agent then
    // saw another fingerprint and failed (exit 4) — nothing else in that run restarted it.
    const l = layout();
    const host = converged(l);
    host.entries.delete(l.serviceTokenPath);
    host.units.set(l.agentUnitName, { enabled: true, active: true });
    const actions = plan(l, host.state());
    expect(actions.find(a => a.op === 'write' && a.path === l.serviceTokenPath)).toMatchObject({ label: 'credential', disposition: 'create' });
    expect(actions.at(-1)).toEqual({ op: 'restart', unit: 'dedalo-publication-host-test' });
    // A stopped agent is started by its own tail, never restarted twice.
    host.units.set(l.agentUnitName, { enabled: true, active: false });
    expect(plan(l, host.state()).filter(a => a.op === 'restart')).toEqual([]);
  });

  test('an audit log that lost its attribute gets it back (after its metadata is fixed)', () => {
    const l = layout();
    const host = converged(l);
    host.appendOnlyPaths.delete(l.state.auditFile);
    entry(host, l.state.auditFile).mode = 0o640;
    expect(plan(l, host.state())).toEqual([
      { op: 'chmod', path: l.state.auditFile, mode: 0o600 },
      { op: 'append-only', path: l.state.auditFile },
    ]);
  });

  // review r3 (S2, RCZ-047): a rotation killed inside its swap leaves audit/ root 0700 and the new
  // trail without +a. apply must never reopen it — its fs phase runs before the trail's +a; root's
  // rotator reopens after its own +a. Executed: the directory stays closed, the trail gets +a.
  test("a CLOSED audit/ (root 0700: the rotation's window) is not drift: never reopened by apply, the trail's +a still planned", () => {
    const l = layout();
    const host = converged(l);
    entry(host, l.state.audit).mode = 0o700;
    host.appendOnlyPaths.delete(l.state.auditFile); // killed after the rename, before its +a
    const actions = plan(l, host.state());
    expect(actions).toEqual([{ op: 'append-only', path: l.state.auditFile }]);
    expect(apply(actions, host).ok).toBe(true);
    expect(entry(host, l.state.audit).mode).toBe(0o700);
    expect(host.appendOnlyPaths.has(l.state.auditFile)).toBe(true);
    expect(plan(l, host.state())).toEqual([]); // converged as far as apply goes: the rotator reopens
    // any OTHER drift of audit/ is fixed as before: another mode, or the closed mode under another owner
    entry(host, l.state.audit).mode = 0o750;
    expect(plan(l, host.state())).toEqual([{ op: 'chmod', path: l.state.audit, mode: 0o755 }]);
    entry(host, l.state.audit).mode = 0o700;
    entry(host, l.state.audit).uid = 990;
    expect(plan(l, host.state()).map(a => a.op)).toEqual(['chown', 'chmod']);
  });

  test('the token and the audit log are never rewritten, whatever they hold', () => {
    const l = layout();
    const host = converged(l);
    entry(host, l.serviceTokenPath).body = 'something-else-entirely-but-ours-to-keep';
    entry(host, l.state.auditFile).body = '{"actor":"ana"}\n';
    expect(plan(l, host.state())).toEqual([]);
  });
});

describe('plan refusals', () => {
  test('metadata drift on an append-only audit log is refused (the kernel would refuse the fix)', () => {
    const l = layout();
    const host = converged(l);
    host.appendOnlyPaths.delete(l.state.auditFile);
    entry(host, l.state.auditFile).uid = 0;
    host.appendOnlyPaths.add(l.state.auditFile);
    expect(refusals(l, host).join('\n')).toContain('is append-only, so its owner/mode cannot be corrected in place');
  });

  test('a test scratch tree in agent_dir is refused (no .env.test fallback on a provisioned host)', () => {
    const l = layout();
    const host = converged(l);
    expect(TEST_SCRATCH_DIR).toBe('.test-tmp');
    host.entries.set(agentScratchPath(l), { type: 'dir', uid: 0, gid: 0, mode: 0o755, body: '' });
    expect(refusals(l, host)).toEqual([
      `agent_dir holds a test scratch tree '${l.agentDir}/.test-tmp' — the suite ran in this checkout; ` +
        'remove it (it is what lets a hand start fall back to the committed .env.test test mode)',
    ]);
  });

  test('a development dependency installed in agent_dir is refused (the deployment install is production-only)', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8')) as {
      devDependencies: Record<string, string>;
    };
    // The list IS the package's devDependencies, and it is not empty (never a vacuous gate).
    expect(AGENT_DEV_DEPENDENCIES).toEqual(Object.keys(pkg.devDependencies).sort());
    expect(AGENT_DEV_DEPENDENCIES).toContain('typescript');
    const l = layout();
    expect(() => plan(l, converged(l).state())).not.toThrow();
    for (const path of agentDevDependencyPaths(l)) {
      expect(path.startsWith(`${l.agentDir}/node_modules/`)).toBe(true);
      const host = converged(l);
      host.entries.set(path, { type: 'dir', uid: 0, gid: 0, mode: 0o755, body: '' });
      expect(refusals(l, host)).toEqual([
        `agent_dir holds development dependencies ('${path}') — it was prepared with hostagent:install:dev ` +
          "or the suite ran in it; delete its node_modules/ (a production install over it keeps the development packages), run 'bun run hostagent:install' (frozen, production-only) and copy that tree",
      ]);
    }
    // A runtime dependency is expected there.
    const host = converged(l);
    host.entries.set(`${l.agentDir}/node_modules/zod`, { type: 'dir', uid: 0, gid: 0, mode: 0o755, body: '' });
    expect(() => plan(l, host.state())).not.toThrow();
  });

  test('a hand-edited artifact is refused, not overwritten', () => {
    const l = layout();
    const host = converged(l);
    entry(host, l.envFile).body = `${entry(host, l.envFile).body}EXTRA="1"\n`;
    expect(refusals(l, host).join('\n')).toContain('edited by hand');
  });

  test('a file that is not ours is refused', () => {
    const l = layout();
    const host = converged(l);
    entry(host, l.envFile).body = 'STATE_ROOT=/elsewhere\n';
    expect(refusals(l, host).join('\n')).toContain('not written by this provisioner');
  });

  test("another instance's marker is refused", () => {
    const l = layout();
    const host = converged(l);
    entry(host, l.state.marker).body = markerContent('other');
    expect(refusals(l, host).join('\n')).toContain('belongs to another instance');
  });

  test('a media backend (work instance on this machine): converges; refused, never created, when the work installer has not installed it', () => {
    const declaration = unixDeclaration();
    const l = derive({
      ...declaration,
      web: { server: 'apache', unit: 'apache2' },
      media: {
        mode: 'shared',
        root: '/srv/dedalo/museo/dedalo/media',
        backend: {
          unit: 'dedalo-web@museo',
          user: 'dw_museo',
          group: 'ded_museo',
          port: 648,
          config: '/etc/apache2/dedalo/museo/backend.conf',
          httpd: '/usr/sbin/apache2',
          path: '/dedalo/media',
        },
      },
    });
    const host = converged(l);
    // the media backend's include directory: root-owned, instance group (the backend reads it), setgid
    const dir = entry(host, '/etc/apache2/dedalo/museo/publication');
    expect({ type: dir.type, uid: dir.uid, gid: dir.gid, mode: dir.mode }).toEqual({
      type: 'dir',
      uid: 0,
      gid: host.groups.get('ded_museo') as number,
      mode: 0o2750,
    });
    const missing = new FakeHost(l);
    missing.users.delete('dw_museo');
    missing.groups.delete('ded_museo');
    missing.entries.delete('/etc/apache2/dedalo/museo/backend.conf');
    const reasons = refusals(l, missing).join('\n');
    expect(reasons).toContain("group 'ded_museo' (media.backend.group) does not exist");
    expect(reasons).toContain("user 'dw_museo' (media.backend.user) does not exist");
    expect(reasons).toContain("media.backend.config '/etc/apache2/dedalo/museo/backend.conf' does not exist");
    // a configuration a non-root account could write is root's code too (sudo <httpd> -t -f <config>)
    const writable = new FakeHost(l);
    entry(writable, '/etc/apache2/dedalo/museo/backend.conf').mode = 0o664;
    expect(refusals(l, writable).join('\n')).toContain("media.backend.config '/etc/apache2/dedalo/museo/backend.conf' is");
  });

  test('missing accounts, binaries and agent checkout are ALL named, with the field and the exact command', () => {
    const l = layout();
    const host = new FakeHost(l);
    host.users.delete('dedalo-pubhost');
    host.users.delete('dedalo-api-v1');
    host.users.delete('dedalo-api-v2');
    host.groups.delete('dedalo-api-v2');
    host.groups.delete('dedalo');
    host.entries.delete(l.v1!.phpBin);
    host.entries.delete(l.agentEntry);
    const reasons = refusals(l, host);
    // Accounts first, in the order the commands must run: the v2 group before the v2 user joining it.
    expect(reasons.slice(0, 5)).toEqual([
      "group 'dedalo-api-v2' (v2.group) does not exist — create it: groupadd --system dedalo-api-v2",
      "group 'dedalo' (engine_group) does not exist — it must hold the account that runs Dédalo on this machine and nobody else: provision init creates it (<that account>_pubagent); by hand: groupadd --system dedalo && usermod -aG dedalo <that account>, then restart Dédalo",
      "user 'dedalo-pubhost' (agent_user) does not exist — create it: useradd --system --no-create-home --shell /usr/sbin/nologin --user-group dedalo-pubhost",
      "user 'dedalo-api-v1' (v1.user) does not exist — create it: useradd --system --no-create-home --shell /usr/sbin/nologin --user-group dedalo-api-v1; it runs only the dedicated v1 pool",
      "user 'dedalo-api-v2' (v2.user) does not exist — create it: useradd --system --no-create-home --shell /usr/sbin/nologin -g dedalo-api-v2 dedalo-api-v2",
    ]);
    expect(reasons).toHaveLength(7);
    expect(reasons.join('\n')).toContain("php_bin '/usr/bin/php'");
    expect(reasons.join('\n')).toContain('check out publication/host_agent');
  });

  test('a symlinked php_bin / bun_bin / agent_dir is refused, naming the resolved path to declare', () => {
    const l = layout();
    const host = new FakeHost(l);
    Object.assign(entry(host, l.v1!.phpBin), { type: 'symlink', mode: 0o777, target: '/usr/bin/php8.3' });
    Object.assign(entry(host, l.bunBin), { type: 'symlink', mode: 0o777 });
    Object.assign(entry(host, l.agentDir), { type: 'symlink', mode: 0o777, target: '/opt/real/host_agent' });
    expect(refusals(l, host)).toEqual([
      `php_bin '${l.v1!.phpBin}' is a symlink — declare the real path ('/usr/bin/php8.3') (a link can be repointed after this check)`,
      `bun_bin '${l.bunBin}' is a symlink — declare the real path (it does not resolve) (a link can be repointed after this check)`,
      `agent_dir '${l.agentDir}' is a symlink — declare the real path ('/opt/real/host_agent') (a link can be repointed after this check)`,
      // …and the entry beneath it is refused through its ancestry, independently.
      `'${l.agentDir}' (above agent entry '${l.agentEntry}') is a symlink, not a real directory — declare the canonical path`,
    ]);
  });

  test('a symlinked configtest binary never asks to "declare" it: it is not a declared field', () => {
    const l = layout();
    const host = new FakeHost(l);
    Object.assign(entry(host, l.web.configtestBin), { type: 'symlink', mode: 0o777, target: '/usr/sbin/elsewhere' });
    expect(refusals(l, host)).toEqual([
      `web.configtest_bin: none of /usr/sbin/apache2ctl, /usr/sbin/apachectl is a real executable file on this host ('/usr/sbin/apache2ctl' is a symlink) — install apache from the distribution's package`,
    ]);
  });

  test('no configtest candidate on the host: refused once, naming every candidate', () => {
    const l = layout();
    const host = new FakeHost(l);
    host.entries.delete(l.web.configtestBin);
    expect(refusals(l, host)).toEqual([
      'web.configtest_bin: none of /usr/sbin/apache2ctl, /usr/sbin/apachectl is a real executable file on this host — install apache first',
    ]);
  });

  test('an agent-owned agent_dir is refused', () => {
    const l = layout();
    const host = new FakeHost(l);
    entry(host, l.agentDir).uid = 990;
    expect(refusals(l, host).join('\n')).toContain(`agent_dir '${l.agentDir}' is owned by uid 990, not root`);
  });

  test('a writable ancestor of a pinned binary is refused', () => {
    const l = layout();
    const host = new FakeHost(l);
    entry(host, '/usr/local/bin').mode = 0o777;
    expect(refusals(l, host).join('\n')).toContain(
      "'/usr/local/bin' (above bun_bin '/usr/local/bin/bun') is group- or world-writable (mode 0777)",
    );
  });

  test('an untrusted ancestor of a managed tree is refused', () => {
    const l = layout();
    const host = new FakeHost(l);
    entry(host, '/srv').uid = 990;
    expect(refusals(l, host).join('\n')).toContain(
      `'/srv' (above the managed '${l.state.root}') is owned by uid 990, not root`,
    );
  });

  // EL's polkit package ships /etc/polkit-1/rules.d polkitd:root 0700 (measured, RHEL 9.8 polkit-0.117).
  test("the polkit rules directory owned by the polkit daemon's account is the package's shape: no refusal", () => {
    const l = layout();
    const host = new FakeHost(l);
    host.users.set(POLKIT_DAEMON_USER, 998);
    Object.assign(entry(host, dirname(l.polkitPath)), { uid: 998, mode: 0o700 });
    expect(() => plan(l, host.state())).not.toThrow();
  });

  test('…but owned by another account, or writable by its group, it is refused', () => {
    const l = layout();
    const other = new FakeHost(l);
    other.users.set(POLKIT_DAEMON_USER, 997);
    Object.assign(entry(other, dirname(l.polkitPath)), { uid: 998, mode: 0o700 });
    expect(refusals(l, other).join('\n')).toContain(`'${dirname(l.polkitPath)}' (above the managed '${l.polkitPath}') is owned by uid 998, not root`);
    const writable = new FakeHost(l);
    writable.users.set(POLKIT_DAEMON_USER, 998);
    Object.assign(entry(writable, dirname(l.polkitPath)), { uid: 998, mode: 0o770 });
    expect(refusals(l, writable).join('\n')).toContain(`'${dirname(l.polkitPath)}' (above the managed '${l.polkitPath}') is owned by uid 998, not root`);
    const noDaemon = new FakeHost(l);
    Object.assign(entry(noDaemon, dirname(l.polkitPath)), { uid: 998, mode: 0o700 });
    expect(refusals(l, noDaemon).join('\n')).toContain('is owned by uid 998, not root');
  });

  test('a managed path of the wrong type is refused', () => {
    const l = layout();
    const host = converged(l);
    host.entries.set(l.state.rules, { type: 'file', uid: 990, gid: 0, mode: 0o755, body: '' });
    expect(refusals(l, host).join('\n')).toContain(`'${l.state.rules}' must be a directory`);
  });

  test('a missing parent of a top-level directory is refused', () => {
    const l = derive({ ...unixDeclaration(), state_root: '/nowhere/deep/state' });
    expect(refusals(l, new FakeHost(derive(unixDeclaration()))).join('\n')).toContain(
      "parent directory '/nowhere/deep' of '/nowhere/deep/state' does not exist",
    );
  });
});

describe('assertPlanIsCoherent', () => {
  const l = layout();
  const host = new FakeHost(l).state();

  test('a web reload without an immediately preceding configtest is a bug', () => {
    expect(() => assertPlanIsCoherent([{ op: 'web-reload', unit: 'apache2' }], host)).toThrow(/web-configtest/);
    expect(() => assertPlanIsCoherent([{ op: 'fpm-reload', unit: 'php8.2-fpm', bin: '/usr/sbin/php-fpm8.2', restore: [] }], host)).toThrow(
      /fpm-configtest/,
    );
    expect(() =>
      assertPlanIsCoherent(
        [
          { op: 'fpm-configtest', bin: '/usr/sbin/php-fpm8.2' },
          { op: 'fpm-reload', unit: 'php8.2-fpm', bin: '/usr/sbin/php-fpm8.2', restore: [] },
        ],
        host,
      ),
    ).not.toThrow();
    expect(() =>
      assertPlanIsCoherent(
        [
          { op: 'web-configtest', server: 'apache', bin: '/usr/sbin/apache2ctl' },
          { op: 'web-reload', unit: 'apache2' },
        ],
        host,
      ),
    ).not.toThrow();
  });

  test('chown/chmod/write after the append-only seal is a bug', () => {
    expect(() =>
      assertPlanIsCoherent(
        [
          { op: 'append-only', path: l.envFile },
          { op: 'chmod', path: l.envFile, mode: 0o600 },
        ],
        { ...host, paths: new Map([...host.paths, [l.envFile, { type: 'file', uid: 0, gid: 0, mode: 0o644 }]]) },
      ),
    ).toThrow(/after the file was made append-only/);
    expect(() => assertPlanIsCoherent([{ op: 'append-only', path: '/nope' }], host)).toThrow(/names no file/);
  });

  test('a unit action before daemon-reload, or a filesystem action after a service action, is a bug', () => {
    expect(() => assertPlanIsCoherent([{ op: 'enable', unit: 'x' }, { op: 'daemon-reload' }], host)).toThrow(/daemon-reload/);
    expect(() =>
      assertPlanIsCoherent([{ op: 'daemon-reload' }, { op: 'chmod', path: l.envFile, mode: 0o644 }], host),
    ).toThrow(/after a service action/);
  });

  test('a write without a parent, a rewritten credential and a rewritten audit log are bugs', () => {
    const own = { owner: 'root', group: 'root', uid: 0, gid: 0, mode: 0o600, validate: null };
    expect(() =>
      assertPlanIsCoherent(
        [{ op: 'write', path: '/nope/x', label: 'env', content: { source: 'literal', body: '' }, disposition: 'create', ...own }],
        host,
      ),
    ).toThrow(/no parent/);
    expect(() =>
      assertPlanIsCoherent(
        [{ op: 'write', path: '/etc/x', label: 'credential', content: { source: 'literal', body: 'x' }, disposition: 'rewrite', ...own }],
        host,
      ),
    ).toThrow(/credential/);
    expect(() =>
      assertPlanIsCoherent(
        [{ op: 'write', path: '/etc/y', label: 'audit_log', content: { source: 'literal', body: 'x' }, disposition: 'create', ...own }],
        host,
      ),
    ).toThrow(/audit log/);
  });
});

describe('the tail, through a renderer with effects', () => {
  test('daemon-reload → configtest → reload → enable → start, for a service + web artifact', () => {
    const l = layout();
    const probe: Renderer = {
      kind: 'env',
      render: x => [
        artifact(x, {
          kind: 'env',
          path: x.envFile,
          mode: 'envFile',
          body: 'X="1"\n',
          effects: ['daemon_reload', 'reload_web', 'restart_agent'],
          service: { unit: x.agentUnitName, start: true },
        }),
      ],
    };
    const tail = plan(l, new FakeHost(l).state(), PENDING_FACTS, [probe]).filter(a => !['mkdir', 'write', 'append-only', 'provision-record'].includes(a.op));
    expect(tail).toEqual([
      { op: 'daemon-reload' },
      { op: 'web-configtest', server: 'apache', bin: '/usr/sbin/apache2ctl', lock: { dir: l.host.locksDir, uid: 0, gid: 0 } },
      { op: 'web-reload', unit: 'apache2', restore: [], server: 'apache', bin: '/usr/sbin/apache2ctl' },
      { op: 'enable', unit: 'dedalo-publication-host-test' },
      { op: 'start', unit: 'dedalo-publication-host-test' },
    ]);
  });
});

/* ── provision init, step 1 (spec S4-S11, §5.9) ───────────────────────────────────── */

const HOME = '/home/museum.example.org';

function siteDecl(extra: Partial<HostDeclaration> = {}): HostDeclaration {
  return {
    ...unixDeclaration(),
    agent_dir: `${HOME}/host_agent`,
    state_root: `${HOME}/dedalo`,
    bun_bin: `${HOME}/.bun/bin/bun`,
    site: { domain: 'museum.example.org', fpm: { flavor: 'debian', version: '8.2' } },
    ...extra,
  };
}

/** A FakeInitHost with an instant reload poll: the web and FPM units running, the FPM install present. */
class SiteHost extends FakeInitHost {
  sleepSync(ms: number): void {
    this.lockIo.sleepSync(ms);
  }
}

function refusalsOrNone(l: AgentLayout, state: HostState): readonly string[] {
  try {
    plan(l, state);
    return [];
  } catch (error) {
    if (error instanceof PlanRefused) return error.reasons;
    throw error;
  }
}

function siteHost(decl: HostDeclaration, options: { os?: 'debian' | 'el'; selinux?: 'absent' | 'disabled' | 'permissive' | 'enforcing' } = {}) {
  const l = derive(decl);
  const host = new SiteHost(l, { os: options.os ?? 'debian', selinux: options.selinux ?? 'absent' });
  if (l.site?.v1 != null) {
    host.seedFile(l.site.v1!.fpm.bin, '', 0o755);
    host.seedDir(dirname(l.site.v1!.fpm.poolFile));
    host.units.set(l.site.v1!.fpm.unit, { enabled: true, active: true });
  }
  host.seedDir('/var/lib');
  return { l, host };
}

/** The SELinux facts observeHost would read from this FakeHost's store (its own restorecon -n computes pending). */
function selinuxOf(host: FakeInitHost, l: AgentLayout, state: string | null = null, storePresent = true): SelinuxObserved {
  const mode = host.selinuxMode;
  const portTypes = new Map<number, string>([...host.portTypes, ...host.localPorts]);
  const targets = restoreconTargets(l).filter(t => host.entries.has(t.path));
  const dry = targets.length === 0 ? '' : host.exec.restorecon(targets, true).stdout;
  return {
    mode,
    storePresent,
    localFcontext: host.fcontext.map(rule => ({ spec: rule.spec, type: rule.type })), equivalences: host.equivalences,
    localPorts: [...host.localPorts].map(([port, type]) => ({ type, proto: 'tcp', port })),
    portTypes,
    pending: dry.split('\n').filter(Boolean).map(line => {
      const [, path = '', from = '', to = ''] = /^Would relabel (\S+) from \S+?:\S+?:(\S+?):\S+ to \S+?:\S+?:(\S+?):\S+$/.exec(line) ?? [];
      return { path, from, to };
    }),
    state,
    booleans: Object.fromEntries(host.booleans),
    mediaLabelable: true,
    module: host.moduleObserved(),
  };
}

function stateOf(host: FakeInitHost, l: AgentLayout, extra: Partial<HostState> = {}): HostState {
  const base = host.state();
  const selinux = host.selinuxMode === 'absent' ? undefined : selinuxOf(host, l, host.body(selinuxPaths(l).stateFile) ?? null);
  return { ...base, ...(selinux === undefined ? {} : { selinux }), ...extra };
}

function refusalsOf(l: AgentLayout, state: HostState): readonly string[] {
  try {
    plan(l, state);
  } catch (error) {
    if (error instanceof PlanRefused) return error.reasons;
    throw error;
  }
  throw new Error('plan did not refuse');
}

describe('judgeAncestors (exported, spec §2.2)', () => {
  test('one line per untrusted ancestor, each judged once, missing ones skipped', () => {
    const facts = new Map<string, PathFacts>([
      ['/a', { type: 'dir', uid: 0, gid: 0, mode: 0o755 }],
      ['/a/b', { type: 'dir', uid: 990, gid: 0, mode: 0o755 }],
      ['/a/b/c', { type: 'symlink', uid: 0, gid: 0, mode: 0o777 }],
    ]);
    const judged = new Set<string>();
    expect(judgeAncestors('x', '/a/b/c/d/leaf', '/', p => facts.get(p), 0, judged)).toEqual([
      "'/a/b' (above x) is owned by uid 990, not root",
      "'/a/b/c' (above x) is a symlink, not a real directory — declare the canonical path",
    ]);
    expect(judgeAncestors('y', '/a/b/other', '/', p => facts.get(p), 0, judged)).toEqual([]);
    expect(judgeAncestors('z', '/a/w/leaf', '/', p => facts.get(p), 0, new Set())).toEqual([]);
    expect(judgeAncestors('g', '/a/x', '/', () => ({ type: 'dir', uid: 0, gid: 0, mode: 0o775 }), 0, new Set())).toEqual([
      "'/a' (above g) is group- or world-writable (mode 0775)",
    ]);
  });
});

describe('the pubhost group, systemd floor and host-wide anomalies', () => {
  test('a host without dedalo_pubhost is REFUSED with the exact groupadd (a hand-run apply, spec S11)', () => {
    const l = layout();
    const host = new FakeHost(l);
    host.groups.delete(PUBHOST_GROUP);
    expect(refusals(l, host)).toContain(
      "group 'dedalo_pubhost' (host-wide: every agent unit's SupplementaryGroups=) does not exist — create it: groupadd --system dedalo_pubhost",
    );
  });

  test('a host systemd below SYSTEMD_FLOOR (249) is refused; 249 and newer plan; the report names no profile', () => {
    const l = layout();
    const state = new FakeHost(l).state();
    expect(refusalsOf(l, { ...state, systemdVersion: 239 }).join('\n')).toContain(
      'systemd 239 is older than 249, the oldest systemd the units are rendered for — this host is not supported',
    );
    expect(refusalsOf(l, { ...state, systemdVersion: 248 }).join('\n')).toContain('systemd 248 is older than 249');
    const reasonsAt = (version: number): string => {
      try {
        plan(l, { ...state, systemdVersion: version });
        return '';
      } catch (error) {
        if (error instanceof PlanRefused) return error.reasons.join('\n');
        throw error;
      }
    };
    for (const version of [249, 252, 257]) expect(reasonsAt(version)).not.toContain('systemd');
    expect(planReport(l, { ...state, systemdVersion: 252 }).facts.join('\n')).not.toContain('profile');
  });

  test('a host-wide directory with other metadata is REFUSED, never chowned; a leftover temp too', () => {
    const l = layout();
    const host = converged(l);
    entry(host, l.host.locksDir).mode = 0o770;
    const reasons = refusals(l, host);
    expect(reasons.join('\n')).toContain(`'${l.host.locksDir}' (host-wide, shared by every instance on this host) is uid 0 gid 0 mode 0770`);
    entry(host, l.host.locksDir).mode = 0o700;
    host.seedDir(hostDirTemp(l.host.locksDir));
    expect(refusals(l, host).join('\n')).toContain('is left over from an interrupted apply');
  });

  test('a host lock file with other metadata is refused (never fixed in place)', () => {
    const l = layout();
    const host = converged(l);
    entry(host, `${l.host.locksDir}/web.lock`).mode = 0o666;
    expect(refusals(l, host).join('\n')).toContain('(the host web lock) is not a root:root 0600 regular file');
  });

  test('assertPlanIsCoherent: a host lock is only ever created empty', () => {
    const own = { owner: 'root', group: 'root', uid: 0, gid: 0, mode: 0o600, validate: null };
    expect(() =>
      assertPlanIsCoherent(
        [{ op: 'write', path: '/etc/z', label: 'host_lock', content: { source: 'literal', body: 'x' }, disposition: 'create', ...own }],
        new FakeHost(layout()).state(),
      ),
    ).toThrow(/host lock/);
  });
});

describe('a site (spec S4, S5): pool, web include, v1 directories, validators, the FPM and web tails', () => {
  const { l, host } = siteHost(siteDecl());
  const actions = plan(l, host.state());

  test('the v1 pool directories: <base>/<instance> root 0755, v1 root 0711, tmp/log v1 0700', () => {
    const mk = (path: string) => actions.find(a => a.op === 'mkdir' && a.path === path);
    expect(mk('/var/lib/dedalo_publication_host/test')).toMatchObject({ owner: 'root', mode: 0o755 });
    expect(mk('/var/lib/dedalo_publication_host/test/v1')).toMatchObject({ owner: 'root', mode: 0o711 });
    expect(mk('/var/lib/dedalo_publication_host/test/v1/tmp')).toMatchObject({ owner: 'dedalo-api-v1', group: 'root', mode: 0o700 });
    expect(mk('/var/lib/dedalo_publication_host/test/v1/log')).toMatchObject({ owner: 'dedalo-api-v1', mode: 0o700 });
  });

  test('the pool and the include are written with their validators, under the host web lock', () => {
    const write = (label: string) => actions.find(a => a.op === 'write' && a.label === label) as WriteAction;
    expect(write('fpm_pool')).toMatchObject({
      path: '/etc/php/8.2/fpm/pool.d/dedalo_test_v1.conf',
      validate: 'fpm',
      validator: { kind: 'fpm', bin: '/usr/sbin/php-fpm8.2', unit: 'php8.2-fpm' },
      lock: { dir: l.host.locksDir, uid: 0, gid: 0 },
    });
    expect(write('web_include')).toMatchObject({
      path: '/etc/dedalo_publication_host/test/web.apache.conf',
      validate: 'web',
      validator: { kind: 'web', server: 'apache', bin: '/usr/sbin/apache2ctl', unit: 'apache2' },
    });
  });

  test('the tail: daemon-reload → fpm-configtest → fpm-reload → web-configtest → web-reload → units, each reload restoring its files', () => {
    const tail = actions.filter(a => !['mkdir', 'write', 'chown', 'chmod', 'append-only', 'remove'].includes(a.op)).map(a => a.op);
    expect(tail).toEqual(['daemon-reload', 'fpm-configtest', 'fpm-reload', 'web-configtest', 'web-reload', 'enable', 'enable', 'enable', 'start', 'start', 'provision-record']);
    expect(actions.find(a => a.op === 'fpm-reload')).toEqual({
      op: 'fpm-reload',
      unit: 'php8.2-fpm',
      bin: '/usr/sbin/php-fpm8.2',
      restore: [{ path: '/etc/php/8.2/fpm/pool.d/dedalo_test_v1.conf', disposition: 'create' }],
    });
    expect(actions.find(a => a.op === 'web-reload')).toMatchObject({ restore: [{ path: '/etc/dedalo_publication_host/test/web.apache.conf', disposition: 'create' }] });
  });

  test('the FPM master binary is pinned code (root runs `-t` on it)', () => {
    const { l: l2, host: h2 } = siteHost(siteDecl());
    entry(h2, l2.site!.v1!.fpm.bin).uid = 990;
    expect(refusalsOf(l2, h2.state()).join('\n')).toContain("site.fpm.bin '/usr/sbin/php-fpm8.2' is owned by uid 990, not root");
  });

  test('a missing pool directory names the FPM install', () => {
    const { l: l2, host: h2 } = siteHost(siteDecl());
    h2.entries.delete(dirname(l2.site!.v1!.fpm.poolFile));
    expect(refusalsOf(l2, h2.state()).join('\n')).toContain("is PHP-FPM 8.2 (debian) installed?");
  });

  test('a stopped web server or FPM unit is refused before anything moves (its reload would fail)', () => {
    const { l: l2, host: h2 } = siteHost(siteDecl());
    h2.units.set('php8.2-fpm', { enabled: true, active: false });
    expect(refusalsOf(l2, h2.state()).join('\n')).toContain("PHP-FPM unit 'php8.2-fpm' is not running");
  });

  test('converges, then a second plan is empty; a hand-edited pool is refused', () => {
    const { l: l2, host: h2 } = siteHost(siteDecl());
    const report = apply(plan(l2, h2.state()), h2);
    expect(report.failure).toBeNull();
    expect(plan(l2, h2.state())).toEqual([]);
    const pool = entry(h2, l2.site!.v1!.fpm.poolFile);
    pool.body = pool.body.replace('pm.max_children = 5', 'pm.max_children = 50');
    expect(refusalsOf(l2, h2.state()).join('\n')).toContain('(fpm_pool) was edited by hand');
  });

  test('a rollback left beside a validated file means "reload pending": the next plan reloads it', () => {
    const { l: l2, host: h2 } = siteHost(siteDecl());
    apply(plan(l2, h2.state()), h2);
    h2.seedFile(`${l2.site!.v1!.fpm.poolFile}.dedalo-provision.created`, '', 0o600);
    const again = plan(l2, h2.state());
    expect(again.map(a => a.op)).toEqual(['fpm-configtest', 'fpm-reload']);
    expect(again[1]).toMatchObject({ restore: [{ path: l2.site!.v1!.fpm.poolFile, disposition: 'create' }] });
  });

  test('assertPlanIsCoherent: a validated write outside the web lock is a bug', () => {
    const write = actions.find(a => a.op === 'write' && a.label === 'fpm_pool') as WriteAction;
    const { lock: _lock, ...unlocked } = write;
    expect(() => assertPlanIsCoherent([unlocked], host.state())).toThrow(/outside the host web lock/);
  });
});

describe('SELinux (spec S9, §5.9)', () => {
  test('enforcing: ONE import holding exactly the S9 rules (no port: RCZ-049), then restorecon, both before every configtest', () => {
    const { l, host } = siteHost(siteDecl({ web: { server: 'apache', unit: 'httpd' } }), { os: 'el', selinux: 'enforcing' });
    const actions = plan(l, stateOf(host, l));
    const imp = actions.find(a => a.op === 'selinux-import') as SelinuxImportAction;
    const expected = selinuxRules(l).map(r => `fcontext -a -f ${r.fileType} -t ${r.type} '${r.spec}'`);
    expect(imp.lines).toEqual(expected);
    expect(imp.file).toBe('/etc/dedalo_publication_host/test/selinux.import');
    expect(imp.statePath).toBe('/etc/dedalo_publication_host/test/selinux.state');
    const ops = actions.map(a => a.op);
    expect(ops.indexOf('selinux-import')).toBeLessThan(ops.indexOf('selinux-restorecon'));
    expect(ops.indexOf('selinux-restorecon')).toBeLessThan(ops.indexOf('fpm-configtest'));
    const relabel = actions.find(a => a.op === 'selinux-restorecon') as SelinuxRestoreconAction;
    expect(relabel.targets.find(t => t.path === HOME)).toEqual({ path: HOME, recursive: false });
  });

  test('converges: after apply the store holds the rules, nothing is pending, a second plan is empty', () => {
    const { l, host } = siteHost(siteDecl({ web: { server: 'apache', unit: 'httpd' } }), { os: 'el', selinux: 'enforcing' });
    const report = apply(plan(l, stateOf(host, l)), host);
    expect(report.failure).toBeNull();
    expect(host.fcontext.map(r => r.spec)).toEqual(selinuxRules(l).map(r => r.spec));
    expect(host.localPorts.size).toBe(0); // RCZ-049: v2 holds no port to label
    expect(plan(l, stateOf(host, l))).toEqual([]);
  });

  // Review v2 #0: a fresh version directory of ANY root copy inherits its parent's usr_t — its Bun is
  // bin_t only once relabelled (rows P/bun, Q/bun, R/bun: `<root>/[0-9a-f]{64}/bun`). On a converged
  // enforcing host, a digest change plans the copy root's RECURSIVE restorecon after the install.
  test('a new version of each root copy on an enforcing host: its root relabelled recursively, after the install', () => {
    const { l, host } = siteHost(siteDecl({ web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } }), { os: 'el', selinux: 'enforcing' });
    host.seedFile('/usr/sbin/nginx', '', 0o755);
    host.seedDir(l.host.nginxConfD);
    expect(apply(plan(l, stateOf(host, l)), host).ok).toBe(true);
    expect(plan(l, stateOf(host, l))).toEqual([]);
    const [OLD, NEW] = ['a'.repeat(64), 'b'.repeat(64)];
    const serving = { active: OLD, linkProblem: null, entries: [{ name: 'current', type: 'symlink' as const }, { name: OLD, type: 'dir' as const }] };
    const cases: ReadonlyArray<readonly [string, Partial<HostState>]> = [
      [l.auditRotatorRoot, { auditRotator: { ...serving, installed: renderAuditRotatorVersion(OLD, 'test'), ownDigest: NEW } }],
      [l.host.mapRendererRoot, { renderer: { ...serving, installed: JSON.stringify({ digest: OLD, from: 'test', grammar: MAP_GRAMMAR, revision: MAP_RENDERER_REVISION - 1 }), ownDigest: NEW } }],
      [
        l.agentRuntimeRoot,
        { agentRuntime: { ...serving, installed: JSON.stringify({ digest: OLD, from: 'test', grammar: 1 }), ownDigest: NEW, files: ['package.json'], problems: [], bunCurrent: true } },
      ],
    ];
    for (const [root, copy] of cases) {
      const actions = plan(l, stateOf(host, l, copy));
      const install = actions.findIndex(a => a.op === 'runtime-install' && a.root === root);
      const relabel = actions.findIndex(a => a.op === 'selinux-restorecon');
      expect([root, install > -1, relabel > install]).toEqual([root, true, true]);
      expect((actions[relabel] as SelinuxRestoreconAction).targets).toContainEqual({ path: root, recursive: true });
    }
  });

  test("an operator rule on one of our specs with another type is REFUSED, never overridden", () => {
    const { l, host } = siteHost(siteDecl(), { os: 'el', selinux: 'enforcing' });
    const v1 = selinuxRules(l).find(r => r.row === 'S/publication_api/v1')!;
    host.fcontext.push({ spec: v1.spec, ftype: 'a', type: 'httpd_sys_rw_content_t' });
    expect(refusalsOf(l, stateOf(host, l)).join('\n')).toContain(`the local SELinux rule '${v1.spec}' types it 'httpd_sys_rw_content_t'`);
  });

  test('RCZ-049: the v2 port label an earlier apply registered is unregistered (still ours, still local); a relocation deletes the old specs — unless a sibling still needs them', () => {
    const { l, host } = siteHost(siteDecl(), { os: 'el', selinux: 'enforcing' });
    apply(plan(l, stateOf(host, l)), host);
    // the state an agent from before the socket ruling left: its port recorded and labelled
    const statePath = '/etc/dedalo_publication_host/test/selinux.state';
    const recorded = parseSelinuxState(host.body(statePath) as string) as NonNullable<ReturnType<typeof parseSelinuxState>>;
    host.seedFile(statePath, encodeSelinuxState({ ...recorded, ports: [3100] }));
    host.localPorts.set(3100, 'http_port_t');
    const imp = plan(l, stateOf(host, l)).find(a => a.op === 'selinux-import') as SelinuxImportAction;
    expect(imp.lines).toEqual(['port -d -t http_port_t -p tcp 3100']);
    apply(plan(l, stateOf(host, l)), host);
    expect(host.localPorts.has(3100)).toBe(false);
    expect(plan(l, stateOf(host, l))).toEqual([]);
    // a recorded port the operator already removed (no longer local) is not asked for again
    host.seedFile(statePath, encodeSelinuxState({ ...recorded, ports: [3100] }));
    expect((plan(l, stateOf(host, l)).find(a => a.op === 'selinux-import') as SelinuxImportAction | undefined)?.lines ?? []).not.toContain('port -d -t http_port_t -p tcp 3100');
    // relocation to the system layout: the home rules go
    const system = derive({ ...siteDecl(), agent_dir: '/opt/dedalo_publication_host/host_agent', bun_bin: '/opt/dedalo_publication_host/bun/bin/bun', state_root: '/srv/dedalo_publication_host/test' });
    host.seedDir('/srv/dedalo_publication_host');
    host.seedDir('/opt/dedalo_publication_host/host_agent/src');
    host.seedFile('/opt/dedalo_publication_host/host_agent/src/index.ts', '');
    host.seedFile('/opt/dedalo_publication_host/bun/bin/bun', '', 0o755);
    const reloc = plan(system, stateOf(host, system)).find(a => a.op === 'selinux-import') as SelinuxImportAction;
    expect(reloc.lines).toContain(`fcontext -d -f d -t home_root_t '/home/museum\\.example\\.org'`);
    expect(reloc.lines).toContain(`fcontext -d -f a -t usr_t '/home/museum\\.example\\.org/host_agent(/.*)?'`);
    // a sibling that still needs a spec keeps it
    const sibling = { layout: derive({ ...siteDecl(), instance: 'other', v1: { user: 'other_v1' }, v2: { ...unixDeclaration().v2, unit: 'v2-other', user: 'other_v2', group: 'other_v2' }, agent_user: 'other_agent', site: { domain: 'other.example.org', fpm: { flavor: 'debian', version: '8.2' } } }), agentUid: 2001 };
    const kept = plan(system, stateOf(host, system, { siblings: [sibling] })).find(a => a.op === 'selinux-import') as SelinuxImportAction;
    expect(kept.lines).not.toContain(`fcontext -d -f a -t usr_t '/home/museum\\.example\\.org/host_agent(/.*)?'`);
  });

  // RDA-506: each instance's consent decides ITS rules; a sibling publishing the same folder still needs its own.
  test('shared media: one instance withdraws its consent, the sibling’s label rule stays', () => {
    const shared = (label: boolean, extra: Partial<HostDeclaration> = {}) =>
      siteDecl({ media: { mode: 'shared', root: '/srv/museum/media', ...(label ? { selinux_label: true as const } : {}) }, ...extra });
    const { l, host } = siteHost(shared(true), { os: 'el', selinux: 'enforcing' });
    expect(apply(plan(l, stateOf(host, l)), host).failure).toBeNull();
    const spec = '/srv/museum/media(/.*)?';
    expect(host.fcontext.map(rule => rule.spec)).toContain(spec);
    const withdrawn = derive(shared(false));
    const other = derive(shared(true, { instance: 'other', v1: { user: 'other_v1' }, agent_user: 'other_agent', site: { domain: 'other.example.org', fpm: { flavor: 'debian', version: '8.2' } } }));
    const deleted = (siblings: HostState['siblings']) =>
      plan(withdrawn, stateOf(host, withdrawn, { siblings })).flatMap(a => (a.op === 'selinux-import' ? a.lines : [])).some(line => line.startsWith('fcontext -d') && line.includes(spec));
    expect(deleted([{ layout: other, agentUid: 2001 }])).toBe(false);
    expect(deleted([])).toBe(true);
  });

  // G3-R5-publication#4-1: the import is one transaction, so one line in the wrong spelling left a fresh
  // EL 9 host with nothing registered, reloaded, enabled or started — on every retry.
  test.each([
    ['EL 9', { alias: '/run', target: '/var/run' }, '/var/run/'],
    ['EL 10', { alias: '/var/run', target: '/run' }, '/run/'],
  ])('%s policy: the first apply converges, the socket rule in the spelling its equivalence keeps', (_os, line, prefix) => {
    const { l, host } = siteHost(siteDecl(), { os: 'el', selinux: 'enforcing' });
    host.equivalences = { local: [], dist: [line] };
    expect(apply(plan(l, stateOf(host, l)), host).failure).toBeNull();
    expect(host.fcontext.filter(rule => rule.spec.includes('dedalo_publication_v2/')).map(rule => rule.spec)).toEqual([`${prefix}dedalo_publication_v2/test(/.*)?`]);
    expect(plan(l, stateOf(host, l))).toEqual([]);
  });

  test('a policy that turned its equivalence round (EL 9 upgraded to EL 10): the old spelling is unregistered, the new one registered', () => {
    const { l, host } = siteHost(siteDecl(), { os: 'el', selinux: 'enforcing' });
    host.equivalences = { local: [], dist: [{ alias: '/run', target: '/var/run' }] };
    apply(plan(l, stateOf(host, l)), host);
    host.equivalences = { local: [], dist: [{ alias: '/var/run', target: '/run' }] };
    const imp = plan(l, stateOf(host, l)).find(a => a.op === 'selinux-import') as SelinuxImportAction;
    expect(imp.lines).toEqual([
      `fcontext -d -f a -t ${V2_RUN_TYPE} '/var/run/dedalo_publication_v2/test(/.*)?'`,
      `fcontext -a -f a -t ${V2_RUN_TYPE} '/run/dedalo_publication_v2/test(/.*)?'`,
    ]);
    expect(apply(plan(l, stateOf(host, l)), host).failure).toBeNull();
    expect(plan(l, stateOf(host, l))).toEqual([]);
  });

  test('disabled with the policy store: the rules are registered, nothing is relabelled; without the store nothing', () => {
    const { l, host } = siteHost(siteDecl(), { os: 'el', selinux: 'disabled' });
    const ops = plan(l, stateOf(host, l)).map(a => a.op);
    expect(ops).toContain('selinux-import');
    expect(ops).not.toContain('selinux-restorecon');
    expect(planReport(l, stateOf(host, l)).facts).toContain('SELinux disabled: rules registered for a later enable; nothing relabelled');
    const bare = plan(l, { ...host.state(), selinux: { ...selinuxOf(host, l), storePresent: false } }).map(a => a.op);
    expect(bare.some(op => op.startsWith('selinux-'))).toBe(false);
  });

  test('assertPlanIsCoherent: restorecon before the import, or an SELinux op after a configtest, is a bug', () => {
    const state = new FakeHost(layout()).state();
    const imp: SelinuxImportAction = { op: 'selinux-import', file: '/etc/x', lines: [], statePath: '/etc/y', stateBody: '', uid: 0, gid: 0 };
    const rel: SelinuxRestoreconAction = { op: 'selinux-restorecon', targets: [{ path: '/srv', recursive: false }] };
    expect(() => assertPlanIsCoherent([rel, imp], state)).toThrow(/restorecon precedes/);
    expect(() => assertPlanIsCoherent([{ op: 'fpm-configtest', bin: '/usr/sbin/php-fpm' }, imp], state)).toThrow(/after a configtest/);
  });
});

describe('nginx conf_d (spec §13.5, §13.6): identities, the sweep, the renderer copy, the host-wide include', () => {
  const nginxDecl = (extra: Partial<HostDeclaration> = {}) =>
    siteDecl({ web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' }, ...extra });

  function nginxHost(extra: Partial<HostDeclaration> = {}) {
    const result = siteHost(nginxDecl(extra));
    result.host.seedFile('/usr/sbin/nginx', '', 0o755);
    result.host.seedDir(result.l.host.nginxConfD);
    return result;
  }

  test('the include is a host-wide artifact stamped _host; an instance-stamped one is refused', () => {
    const { l, host } = nginxHost();
    const write = plan(l, host.state()).find(a => a.op === 'write' && a.label === 'nginx_map_include') as WriteAction;
    expect(write.path).toBe('/etc/nginx/conf.d/dedalo_media_map.conf');
    expect(write.content.source === 'literal' && write.content.body.startsWith('# dedalo-provision: _host nginx_map_include ')).toBe(true);
    host.seedFile(write.path, stamp('nginx_map_include', '_host', 'x\n').replace('_host', 'test'));
    expect(refusalsOf(l, host.state()).join('\n')).toContain('not written by this provisioner');
  });

  test('identities.json: this instance and every nginx conf_d sibling; not planned while siblings are unobserved', () => {
    const { l, host } = nginxHost();
    expect(plan(l, host.state()).some(a => a.op === 'write' && a.label === 'host_identities')).toBe(false);
    expect(planReport(l, host.state()).facts.join('\n')).toContain('the sibling declarations were not observed');
    const sibling = derive(nginxDecl({ instance: 'other', agent_user: 'other_agent', v1: { user: 'other_v1' } }));
    const apache = derive(siteDecl({ instance: 'third' }));
    const actions = plan(l, { ...host.state(), siblings: [{ layout: sibling, agentUid: 2001 }, { layout: apache, agentUid: 2002 }], contributions: [] });
    const write = actions.find(a => a.op === 'write' && a.label === 'host_identities') as WriteAction;
    expect(write.path).toBe('/var/lib/dedalo_publication_host/_host/map_renderer/identities.json');
    // SEC7-202: beside the uid, the envelope root DECLARES for each (the defaults, declared by nobody)
    const envelope = envelopePcre('media', 'image');
    expect(write.content.source === 'literal' && JSON.parse(write.content.body)).toEqual({ other: { uid: 2001, envelope }, test: { uid: 990, envelope } });
    expect(write.mode).toBe(0o644);
  });

  /** identities.json as the plan would write it, for one host map state. */
  const identitiesFor = (l: AgentLayout, state: HostState): unknown => {
    const write = plan(l, state).find(a => a.op === 'write' && a.label === 'host_identities') as WriteAction;
    return write.content.source === 'literal' ? JSON.parse(write.content.body) : null;
  };
  const boundTo = (bindings: Record<string, string>) => ({ live: true, result: null, bindings: JSON.stringify(bindings) });

  test('SEC7-202: the declared folders are what identities.json carries, for this instance and for a sibling', () => {
    const { l, host } = nginxHost({ media: { mode: 'shared', root: '/mnt/dedalo_media', url_dir: 'media_mib', image_folder: 'fotos' } });
    const sibling = derive(nginxDecl({ instance: 'other', agent_user: 'other_agent', v1: { user: 'other_v1' }, media: { mode: 'none', url_dir: 'media.two' } }));
    expect(identitiesFor(l, { ...host.state(), siblings: [{ layout: sibling, agentUid: 2001 }], contributions: [] })).toEqual({
      test: { uid: 990, envelope: envelopePcre('media_mib', 'fotos') },
      other: { uid: 2001, envelope: envelopePcre('media.two', 'image') },
    });
  });

  test('SEC7-202: a recorded binding that differs from the declaration stops the plan and names the key and its value; the same one passes', () => {
    const { l, host } = nginxHost();
    const state = (mediaDir: string, imageFolder: string) => ({ ...host.state(), siblings: [], contributions: [], hostMap: boundTo({ test: envelopePcre(mediaDir, imageFolder) }) });
    const url = refusalsOf(l, state('media_mib', 'image')).join('\n');
    expect(url).toContain('media.url_dir');
    expect(url).toContain('"url_dir": "media_mib"');
    expect(url).not.toContain('image_folder');
    const image = refusalsOf(l, state('media', 'fotos.v2')).join('\n');
    expect(image).toContain('"image_folder": "fotos.v2"');
    expect(image).not.toContain('url_dir');
    const both = refusalsOf(l, state('media_mib', 'fotos')).join('\n');
    expect(both).toContain('"url_dir": "media_mib", "image_folder": "fotos"');
    expect(() => plan(l, state('media', 'image'))).not.toThrow();
    // the key added as the refusal says: the plan goes on, and declares what was served
    const declared = nginxHost({ media: { mode: 'shared', root: '/mnt/dedalo_media', url_dir: 'media_mib', image_folder: 'fotos' } });
    const after = { ...declared.host.state(), siblings: [], contributions: [], hostMap: boundTo({ test: envelopePcre('media_mib', 'fotos') }) };
    expect(identitiesFor(declared.l, after)).toEqual({ test: { uid: 990, envelope: envelopePcre('media_mib', 'fotos') } });
    // a binding that names no folder at all: refused too, never read as the default
    expect(refusalsOf(l, { ...host.state(), siblings: [], hostMap: boundTo({ test: 'E1' }) }).join('\n')).toContain('media.url_dir');
  });

  test('SEC7-202: a SIBLING bound to another folder than it declares stops nobody: it is written uid only (its folder goes on) and reported', () => {
    const { l, host } = nginxHost();
    const sibling = derive(nginxDecl({ instance: 'other', agent_user: 'other_agent', v1: { user: 'other_v1' } }));
    const state = { ...host.state(), siblings: [{ layout: sibling, agentUid: 2001 }], contributions: [], hostMap: boundTo({ other: envelopePcre('media_mib', 'image') }) };
    expect(identitiesFor(l, state)).toEqual({ other: 2001, test: { uid: 990, envelope: envelopePcre('media', 'image') } });
    expect(planReport(l, state).facts.join('\n')).toContain('"url_dir": "media_mib"');
  });

  test('SEC7-202: the renderer that reads the declaration is installed before the declaration is written', () => {
    const { l, host } = nginxHost();
    const actions = plan(l, { ...host.state(), siblings: [], contributions: [], renderer: observedCopy(null, 'd'.repeat(64)) });
    const at = (match: (a: Action) => boolean) => actions.findIndex(match);
    const install = at(a => a.op === 'runtime-install' && a.root === l.host.mapRendererRoot);
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(at(a => a.op === 'write' && a.label === 'host_identities'));
  });

  test('SEC7-202: root refused this instance\'s folder and the declaration now changes: the renderer runs again', () => {
    const { l, host } = nginxHost({ media: { mode: 'shared', root: '/mnt/dedalo_media', url_dir: 'media_mib' } });
    const result = JSON.stringify({
      v: 1, seq: 1, at: '2026-12-23T00:00:00Z', outcome: 'unchanged', host_hash: null, contributions: [], invalid: 1,
      refused: [{ instance: 'test', reason: 'map_envelope_undeclared' }],
    });
    const starts = (state: HostState) => plan(l, state).filter(a => a.op === 'start').map(a => (a as { unit: string }).unit);
    const state = { ...host.state(), siblings: [], contributions: [], hostMap: { live: true, result, bindings: null } };
    expect(starts(state)).toContain('dedalo-pubhost-map');
    expect(planReport(l, state).drift.join('\n')).toContain('media.url_dir');
    // RDA-801: identities.json is the host's. Whoever writes a refused instance's new folders has it judged again…
    const sibling = derive(nginxDecl({ instance: 'other', agent_user: 'other_agent', v1: { user: 'other_v1' } }));
    const others = { ...state, siblings: [{ layout: sibling, agentUid: 2001 }], hostMap: { live: true, result: result.replace('"test"', '"other"'), bindings: null } };
    expect(starts(others)).toContain('dedalo-pubhost-map');
    // …and a run that wrote it and stopped before the start still owes it, though the file is right by then.
    const owed = owedUnits(l, plan(l, state));
    expect(owed).toContain('dedalo-pubhost-map');
    const { path, content } = plan(l, state).find(a => a.op === 'write' && a.label === 'host_identities') as WriteAction;
    host.seedFile(path, content.source === 'literal' ? content.body : '');
    host.units.set('dedalo-pubhost-map', { enabled: true, active: false });
    const written = { ...host.state(), siblings: [], contributions: [], hostMap: state.hostMap };
    expect(starts(written)).not.toContain('dedalo-pubhost-map');
    host.seedFile(restartOwedPath(l), renderRestartOwed(owed));
    expect(starts({ ...host.state(), siblings: [], contributions: [], hostMap: state.hostMap })).toContain('dedalo-pubhost-map');
  });

  test('RDA-800: a renamed v2.unit whose former service is still this instance\'s is refused with the commands that retire it', () => {
    const { l, host } = siteHost(siteDecl());
    const { v2 } = siteDecl();
    const renamed = derive(siteDecl({ v2: { ...v2, unit: 'renamed-api' } }));
    host.seedFile(l.envFile, `V2_UNIT="${v2.unit}"\n`);
    const refusals = () => refusalsOrNone(renamed, host.state()).filter(line => line.includes('v2.unit is now'));
    expect(refusals()).toEqual([]); // the operator removed it
    host.seedFile(l.v2UnitPath, stamp('unit_v2', 'other', 'x\n'));
    expect(refusals()).toEqual([]); // somebody else's
    host.seedFile(l.v2UnitPath, stamp('unit_v2', 'test', 'x\n'));
    expect(refusals()).toHaveLength(1);
    expect(refusals()[0]).toContain(`systemctl disable --now ${v2.unit}.service && rm -f ${l.v2UnitPath} ${l.v2ScratchUnitPath} && systemctl daemon-reload`);
    expect(refusalsOrNone(l, host.state()).filter(line => line.includes('v2.unit is now'))).toEqual([]);
  });

  test('the sweep: an undeclared instance, a foreign owner, a non-file, a name that is no contribution → removed; the root _seed, own file and dot-temps kept; the renderer started', () => {
    const { l, host } = nginxHost();
    const contributions = [
      { name: 'test.json', type: 'file' as const, uid: 990 },
      { name: '_seed.json', type: 'file' as const, uid: 0 },
      { name: 'gone.json', type: 'file' as const, uid: 990 },
      { name: 'other.json', type: 'file' as const, uid: 990 },
      { name: 'odd.json', type: 'symlink' as const, uid: 2001 },
      { name: '.test.json.tmp', type: 'file' as const, uid: 990 },
      // RDA-492: a dot-name that is no declared agent's in-flight temp is swept — kept, a flood fills every listing
      { name: '.flood', type: 'file' as const, uid: 990 },
      { name: '.test.json.x.tmp', type: 'file' as const, uid: 2001 },
      // RCY-264: names the renderer never reads — swept, whoever owns them
      { name: 'test', type: 'file' as const, uid: 990 },
      { name: 'other.json.bak', type: 'file' as const, uid: 2001 },
    ];
    const sibling = derive(nginxDecl({ instance: 'other', agent_user: 'other_agent', v1: { user: 'other_v1' } }));
    const actions = plan(l, { ...host.state(), siblings: [{ layout: sibling, agentUid: 2001 }], contributions });
    const removed = actions.filter(a => a.op === 'remove') as RemoveAction[];
    expect(removed.map(a => [a.path.split('/').at(-1), a.why])).toEqual([
      ['gone.json', "no nginx conf_d declaration names instance 'gone'"],
      ['other.json', "owned by uid 990, not instance 'other''s agent (uid 2001)"],
      ['odd.json', 'a symlink, not a contribution file'],
      ['.flood', "a temporary name that is no declared agent's"],
      ['.test.json.x.tmp', "a temporary name that is no declared agent's"],
      ['test', 'not a contribution name (<instance>.json)'],
      ['other.json.bak', 'not a contribution name (<instance>.json)'],
    ]);
    expect(actions.filter(a => a.op === 'start').map(a => (a as { unit: string }).unit)).toContain('dedalo-pubhost-map');
  });

  test("RCZ-200: root reserves this instance's contribution name for its agent — created when free, REPLACED when squatted, left when the agent owns it", () => {
    const { l, host } = nginxHost();
    const sibling = derive(nginxDecl({ instance: 'other', agent_user: 'other_agent', v1: { user: 'other_v1' } }));
    const reserve = (contributions: { name: string; type: 'file' | 'symlink'; uid: number }[]) =>
      plan(l, { ...host.state(), siblings: [{ layout: sibling, agentUid: 2001 }], contributions }).filter(
        a => a.op === 'write' && a.label === 'host_contribution_reserve',
      ) as WriteAction[];
    const free = reserve([]);
    expect(free).toHaveLength(1);
    expect(free[0]).toMatchObject({ path: `${l.host.nginxContribDir}/test.json`, disposition: 'create', mode: 0o640, owner: l.identity.agentUser, uid: 990 });
    expect(free[0]?.content).toEqual({ source: 'literal', body: '' });
    // a sibling squatted the final name (its uid, or a link): root's atomic rename takes the name back
    expect(reserve([{ name: 'test.json', type: 'file', uid: 2001 }])[0]?.disposition).toBe('rewrite');
    expect(reserve([{ name: 'test.json', type: 'symlink', uid: 2001 }])[0]?.disposition).toBe('rewrite');
    // the agent owns it already: nothing to do (its contribution is never clobbered)
    expect(reserve([{ name: 'test.json', type: 'file', uid: 990 }])).toEqual([]);
    // RDA-492: a listing that failed proves nothing free
    expect(plan(l, { ...host.state(), siblings: [{ layout: sibling, agentUid: 2001 }] }).some(a => a.op === 'write' && a.label === 'host_contribution_reserve')).toBe(false);
    // a sibling's own name is reserved by the sibling's apply, never by ours
    expect(reserve([]).some(a => a.path.endsWith('/other.json'))).toBe(false);
  });

  test('the renderer copy: installed when absent, never downgraded, refused when agent_dir cannot be read whole', () => {
    const { l, host } = nginxHost();
    const digest = 'a'.repeat(64);
    const install = plan(l, { ...host.state(), renderer: observedCopy(null, digest) }).find(a => a.op === 'runtime-install' && a.root === l.host.mapRendererRoot) as RuntimeInstallAction;
    // A fresh version directory named by the digest, switched in through `current` (coordinator ruling
    // 2026-12-17); the renderer's digest leaves the Bun out (host-wide, ordered by revision).
    expect(install).toMatchObject({ root: l.host.mapRendererRoot, dir: join(l.host.mapRendererRoot, digest), link: l.host.mapRendererDir, sourceDir: l.agentDir, bun: l.bunBin, bunInDigest: false, why: 'absent' });
    expect(l.host.mapRendererDir).toBe(join(l.host.mapRendererRoot, 'current'));
    expect(install.files).toEqual([...MAP_RENDERER_FILES]);
    expect(install.subdirs).toEqual(['src', 'src/instance', 'src/media', 'src/provision', 'src/rules']);
    expect(JSON.parse(install.versionBody)).toEqual({ digest, from: 'test', grammar: MAP_GRAMMAR, revision: MAP_RENDERER_REVISION });
    const newer = JSON.stringify({ digest: 'b'.repeat(64), from: 'other', grammar: MAP_GRAMMAR + 1 });
    expect(plan(l, { ...host.state(), renderer: observedCopy(newer, digest) }).some(a => a.op === 'runtime-install' && a.root === l.host.mapRendererRoot)).toBe(false);
    // RCY-267: a sibling on an older agent of the SAME grammar never reverts a newer revision; a copy
    // from before revisions (none recorded) is upgraded; one revision with other bytes is kept
    const at = (revision: number | undefined, bytes: string) =>
      JSON.stringify({ digest: bytes.repeat(64), from: 'other', grammar: MAP_GRAMMAR, ...(revision === undefined ? {} : { revision }) });
    const installs = (installed: string) =>
      plan(l, { ...host.state(), renderer: observedCopy(installed, digest) }).find(a => a.op === 'runtime-install' && a.root === l.host.mapRendererRoot) as RuntimeInstallAction | undefined;
    expect(installs(at(MAP_RENDERER_REVISION + 1, 'b'))).toBeUndefined();
    expect(installs(at(undefined, 'b'))?.why).toBe('newer');
    expect(installs(at(MAP_RENDERER_REVISION, 'b'))).toBeUndefined();
    expect(installs(at(MAP_RENDERER_REVISION, 'a'))).toBeUndefined();
    expect(refusalsOf(l, { ...host.state(), renderer: observedCopy(null, null) }).join('\n')).toContain('could not be read whole');
  });

  // Coordinator review of the versioned copies, finding 2: the renderer's `current` that is not root's
  // switch — refused in the renderer's own words, and said before an unreadable source.
  test("the renderer copy: a `current` that is not root's switch refused in its own words, before the source's refusal", () => {
    const { l, host } = nginxHost();
    const facts = { type: 'dir' as const, uid: 0, text: null, named: null };
    const verdict = runtimeLinkVerdict(l.host.mapRendererDir, facts, 0, "root's host map renderer copy");
    expect(verdict.problem).toContain(`root's host map renderer copy: its link '${l.host.mapRendererDir}'`);
    const broken = { ...observedCopy(null, 'a'.repeat(64)), linkProblem: verdict.problem };
    expect(refusalsOf(l, { ...host.state(), renderer: broken })).toContain(verdict.problem as string);
    const both = refusalsOf(l, { ...host.state(), renderer: { ...broken, ownDigest: null } });
    expect(both).toContain(verdict.problem as string);
    expect(both.join('\n')).not.toContain('could not be read whole');
  });

  // Coordinator ruling 2026-12-17: the renderer's real directory holds `current`, its versions — and
  // identities.json (+ its write temp), which the renderer reads there and no removal may take. Today's
  // in-place copy (no `current`) migrates: the flat files removed, `src/` retired — all in the tail,
  // after daemon-reload (finding 0: the loaded unit names the flat bun until the reload).
  test('the renderer copy: migrated from the in-place copy, a version left by a newer agent removed — identities.json never', () => {
    const { l, host } = nginxHost();
    const root = l.host.mapRendererRoot;
    const digest = 'a'.repeat(64);
    const entry = (name: string, type: 'file' | 'dir' | 'symlink') => ({ name, type });
    const identities = [entry('identities.json', 'file'), entry('identities.json.dedalo-provision.tmp', 'file')];
    const removed = (actions: readonly Action[]) =>
      actions
        .filter((a): a is RemoveAction | RemoveLeftoverAction | RemoveTreeAction => (a.op === 'remove' || a.op === 'remove-leftover' || a.op === 'remove-tree') && dirname(a.path) === root)
        .map(a => [a.op, a.path.slice(root.length + 1)]);
    const flat = plan(l, { ...host.state(), renderer: { ...observedCopy(null, digest), entries: [...identities, entry('VERSION', 'file'), entry('bun', 'file'), entry('empty.bunfig.toml', 'file'), entry('src', 'dir')] } });
    expect(flat.some(a => a.op === 'runtime-install' && a.root === root)).toBe(true);
    expect(removed(flat)).toEqual([['remove-leftover', 'VERSION'], ['remove-leftover', 'bun'], ['remove-leftover', 'empty.bunfig.toml'], ['remove-tree', 'src']]);
    // A newer revision serving (kept): the version it replaced goes; identities.json stays.
    const newer = JSON.stringify({ digest: 'b'.repeat(64), from: 'other', grammar: MAP_GRAMMAR + 1 });
    const kept = plan(l, {
      ...host.state(),
      renderer: { ...observedCopy(newer, digest), active: 'b'.repeat(64), entries: [...identities, entry('current', 'symlink'), entry('b'.repeat(64), 'dir'), entry('c'.repeat(64), 'dir')] },
    });
    expect(kept.some(a => a.op === 'runtime-install' && a.root === root)).toBe(false);
    expect(removed(kept)).toEqual([['remove-tree', 'c'.repeat(64)]]);
  });

  // Coordinator review of the versioned copies, finding 0: the migration rewrites both units (their
  // paths through `current`) — systemd runs the loaded ones until daemon-reload, so NO removal under
  // either copy's root comes before it.
  test('migrating both copies while their units change: every removal under either root comes after daemon-reload', () => {
    const { l, host } = nginxHost();
    const entry = (name: string, type: 'file' | 'dir') => ({ name, type });
    const flat = [entry('VERSION', 'file'), entry('bun', 'file'), entry('empty.bunfig.toml', 'file'), entry('src', 'dir')];
    const actions = plan(l, {
      ...host.state(),
      renderer: { ...observedCopy(null, 'a'.repeat(64)), entries: [entry('identities.json', 'file'), ...flat] },
      auditRotator: { ...observedCopy(null, 'b'.repeat(64)), entries: flat },
    });
    const writes = actions.filter(a => a.op === 'write').map(a => (a as WriteAction).path);
    expect(writes).toEqual(expect.arrayContaining([hostMapUnitPath(l), auditRotateUnitPath(l)]));
    const reload = actions.findIndex(a => a.op === 'daemon-reload');
    expect(reload).toBeGreaterThan(-1);
    const removals = actions
      .map((a, index) => ({ a, index }))
      .filter(({ a }) => (a.op === 'remove' || a.op === 'remove-leftover' || a.op === 'remove-tree') && [l.host.mapRendererRoot, l.auditRotatorRoot].some(root => a.path.startsWith(`${root}/`)));
    expect(removals.length).toBe(8);
    for (const { index } of removals) expect(index).toBeGreaterThan(reload);
  });

  // …and the reload is RESUMABLE: an apply killed between its unit writes and its reload leaves a
  // unit systemd has not loaded (NeedDaemonReload); the next plan reloads with nothing else to do.
  // Only the units this plan renders count: the web server's or PHP-FPM's pending reload is not ours.
  test('NeedDaemonReload of a unit this plan renders plans daemon-reload alone; of the web server, nothing', () => {
    const l = layout();
    const host = converged(l);
    for (const unit of managedUnitNames(l)) {
      const facts = host.units.get(unit) ?? { enabled: false, active: false };
      host.units.set(unit, { ...facts, needsReload: true });
      expect([unit, plan(l, host.state())]).toEqual([unit, [{ op: 'daemon-reload' }]]);
      host.units.set(unit, facts);
    }
    // RDA-451: exactly the units rendered (a template is never loaded by its name), never a list kept beside them.
    const rendered = (of: AgentLayout) =>
      renderAll(of)
        .filter(a => a.effects.includes('daemon_reload') && !a.path.includes('@'))
        .map(a => basename(a.path).replace(/\.service$/, ''))
        .sort();
    for (const of of [l, nginxHost().l]) expect([...managedUnitNames(of)].sort()).toEqual(rendered(of));
    host.units.set(l.web.unit, { enabled: true, active: true, needsReload: true });
    expect(plan(l, host.state())).toEqual([]);
    const { l: nginx } = nginxHost();
    expect(managedUnitNames(nginx)).toContain(HOST_MAP_UNIT);
  });

  test('the host-wide map and renderer directories: created via temp names, with their modes', () => {
    const { l, host } = nginxHost();
    const mk = plan(l, host.state())
      .filter((a): a is MkdirAction => a.op === 'mkdir' && a.via !== undefined)
      .map(a => [a.path, a.mode, a.group]);
    expect(mk).toEqual(
      expect.arrayContaining([
        [l.host.nginxMapDir, 0o755, 'root'],
        [l.host.nginxContribDir, 0o3770, 'dedalo_pubhost'],
        [l.host.mapRendererRoot, 0o755, 'root'],
      ]),
    );
  });
});

describe('planReport (spec §5.9 check facts)', () => {
  test('nginx conf_d: one renderer revision with other bytes than this agent is drift, never replaced (RCY-267)', () => {
    const l = derive(siteDecl({ web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } }));
    const state = new FakeHost(l).state();
    const installed = JSON.stringify({ digest: 'd'.repeat(64), from: 'other', grammar: MAP_GRAMMAR, revision: MAP_RENDERER_REVISION });
    const drift = (ownDigest: string) => planReport(l, { ...state, hostMap: { live: true, result: null, bindings: null }, renderer: observedCopy(installed, ownDigest) }).drift.join('\n');
    expect(drift('e'.repeat(64))).toContain(
      `root's host map renderer copy (${l.host.mapRendererDir}, revision ${MAP_RENDERER_REVISION}, installed by 'other') holds other bytes than this agent's revision ${MAP_RENDERER_REVISION}`,
    );
    expect(drift('d'.repeat(64))).not.toContain('holds other bytes');
  });

  test('nginx conf_d: the live map, the last render, the renderer copy; a newer-grammar refusal is drift', () => {
    const l = derive(siteDecl({ web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } }));
    const state = new FakeHost(l).state();
    const result = JSON.stringify({
      v: 1, seq: 3, at: '2026-10-08T00:00:00Z', outcome: 'map_contribution_newer', host_hash: null, contributions: [], invalid: 1,
      refused: [{ instance: 'other', reason: 'map_contribution_newer' }, { instance: 'third', reason: 'map_envelope_rebind' }],
    });
    const installed = JSON.stringify({ digest: 'd'.repeat(64), from: 'test', grammar: 1 });
    const report = planReport(l, { ...state, hostMap: { live: true, result, bindings: null }, renderer: observedCopy(installed, 'd'.repeat(64)) });
    expect(report.facts).toContain('host map: the live map exists; last render map_contribution_newer, 0 contribution(s), 1 invalid');
    expect(report.facts).toContain(`host map renderer: grammar 1, revision 0, digest ${'d'.repeat(12)}, installed by 'test'`);
    expect(report.facts).toContain("the host map renderer refused 'third': map_envelope_rebind");
    expect(report.drift.join('\n')).toContain("the host map renderer refused 'other': map_contribution_newer — run 'provision apply' for instance 'other' (it upgrades the renderer); its previous map entry is kept");
    expect(planReport(l, { ...state, hostMap: { live: false, result: null, bindings: null } }).facts).toContain(
      'host map: no live map yet (nothing pushed: the variables are undefined); the renderer has not run',
    );
  });

  test('the web reference: missing after the include existed = drift; unknown = a fact', () => {
    const { l, host } = siteHost(siteDecl());
    const include = join(l.instanceDir, `web.${l.web.server}.conf`);
    const state = host.state();
    const withInclude = { ...state, paths: new Map([...state.paths, [include, { type: 'file' as const, uid: 0, gid: 0, mode: 0o644 }]]) };
    expect(planReport(l, { ...withInclude, webReference: false }).drift.join('\n')).toContain('the vhost reference was removed');
    // C8 S2 F4: the FIRST apply — no include yet, so no reference can have been removed: a fact, not drift.
    const first = planReport(l, { ...state, paths: new Map([...state.paths].filter(([path]) => path !== include)), webReference: false });
    expect(first.drift).toEqual([]);
    expect(first.facts).toContain(`the web server's configuration does not include ${include} yet: this apply writes it, and provision init adds the vhost reference after it`);
    expect(planReport(l, host.state()).facts.join('\n')).toContain('the vhost reference to the web include was not checked');
    expect(planReport(l, { ...host.state(), webReference: true }).drift).toEqual([]);
  });

  test('host-wide ProtectHome and scratch overrides are printed as facts; SELinux pending as drift, the network booleans no longer (RCZ-049)', () => {
    const l = derive({ ...unixDeclaration(), paths: { host_base: '/scratch/host' } });
    const facts = planReport(l, new FakeHost(l).state()).facts.join('\n');
    expect(facts).toContain('ProtectHome=yes on the agent unit');
    expect(facts).toContain('scratch override set: paths.host_base = /scratch/host');
    const { l: el, host } = siteHost(siteDecl(), { os: 'el', selinux: 'enforcing' });
    host.booleans.set('httpd_graceful_shutdown', false);
    const report = planReport(el, { ...host.state(), selinux: { ...selinuxOf(host, el), pending: [{ path: '/x', from: 'a', to: 'b' }] } });
    // v2 is a unix socket now: httpd_can_network_relay/_connect do not govern it, so neither off is
    // drift. The WHOLE drift list is the pending-label line alone — a boolean line in any wording is red.
    expect(host.booleans.get('httpd_can_network_relay') ?? false).toBe(false);
    expect(report.drift).toEqual([expect.stringContaining('carry another label than their rule')]);
    expect(report.facts.join('\n')).toContain('httpd_can_network_relay=false');
  });
});

describe("the site's web logs, outside the home (owner decision 1(c))", () => {
  test('home layout: /var/log/<server>/<domain> created root 0755 and rotated by a stamped logrotate file; the system layout has neither', () => {
    const { l, host } = siteHost(siteDecl());
    const actions = plan(l, stateOf(host, l));
    expect(actions).toContainEqual(expect.objectContaining({ op: 'mkdir', path: '/var/log/apache2/museum.example.org', mode: 0o755, uid: 0, gid: 0 }));
    const rotate = actions.find(a => a.op === 'write' && a.path === '/etc/logrotate.d/dedalo_test_web') as WriteAction | undefined;
    expect(rotate).toMatchObject({ mode: 0o644, uid: 0, gid: 0, validate: null });
    expect(JSON.stringify(rotate?.content)).toContain('/var/log/apache2/museum.example.org/*.log {');
    const system = siteHost(siteDecl({ agent_dir: '/opt/dedalo_publication_host/host_agent', state_root: '/srv/dedalo_publication_host/test', bun_bin: '/opt/dedalo_publication_host/bun/bin/bun' }));
    const none = plan(system.l, stateOf(system.host, system.l));
    expect(none.some(a => 'path' in a && (a.path.startsWith('/var/log/') || a.path === '/etc/logrotate.d/dedalo_test_web'))).toBe(false);
  });

  test("B5: the v1 pool's own log is rotated in EITHER layout, as the v1 user (su), the new file the pool user's", () => {
    for (const decl of [siteDecl(), siteDecl({ agent_dir: '/opt/dedalo_publication_host/host_agent', state_root: '/srv/dedalo_publication_host/test', bun_bin: '/opt/dedalo_publication_host/bun/bin/bun' })]) {
      const { l, host } = siteHost(decl);
      const rotate = plan(l, stateOf(host, l)).find(a => a.op === 'write' && a.path === '/etc/logrotate.d/dedalo_test_v1') as WriteAction | undefined;
      expect(rotate).toMatchObject({ mode: 0o644, uid: 0, gid: 0, validate: null });
      const body = JSON.stringify(rotate?.content);
      expect(body).toContain(`${l.site?.v1?.var.log}/*.log {`);
      expect(body).toContain(`\\tsu ${l.v1!.user} root`);
      expect(body).toContain(`\\tcreate 0600 ${l.v1!.user} root`);
    }
    // No site, no pool: nothing to rotate.
    const bare = derive(unixDeclaration());
    expect(RENDERERS.find(r => r.kind === 'logrotate_v1')?.appliesTo?.(bare)).toBe(false);
  });

  test("Ubuntu's rsyslog /var/log (root:syslog 0775) above a root parent is no refusal — the parent is pinned; with an untrusted parent it is", () => {
    const { l, host } = siteHost(siteDecl());
    (host.entries.get('/var/log') as { mode: number; gid: number }).mode = 0o775;
    (host.entries.get('/var/log') as { mode: number; gid: number }).gid = 104;
    expect(plan(l, stateOf(host, l))).toContainEqual(expect.objectContaining({ op: 'mkdir', path: '/var/log/apache2/museum.example.org' }));
    (host.entries.get('/var/log/apache2') as { mode: number }).mode = 0o775;
    expect(refusals(l, host).join('\n')).toContain("'/var/log' (above the managed '/var/log/apache2/museum.example.org') is group- or world-writable");
  });

  test('S3-1: the pinned parent rides the actions as OBSERVED (owner, group, mode, dev, ino); a mount over it is refused', () => {
    const { l, host } = siteHost(siteDecl());
    const varLog = host.entries.get('/var/log') as { mode: number; gid: number; dev?: number; ino?: number };
    varLog.mode = 0o775;
    varLog.gid = 104;
    varLog.dev = 7;
    const apache = host.entries.get('/var/log/apache2') as { uid: number; gid: number; mode: number; dev?: number; ino?: number };
    apache.dev = 7;
    apache.ino = 4242;
    const actions = plan(l, stateOf(host, l));
    expect(actions).toContainEqual(
      expect.objectContaining({
        op: 'mkdir',
        path: '/var/log/apache2/museum.example.org',
        pin: { parent: '/var/log/apache2', uid: apache.uid, gid: apache.gid, mode: apache.mode, dev: 7, ino: 4242 },
      }),
    );
    // Rule 1 holds (trusted /var/log): nothing is pinned, nothing carries an expectation.
    varLog.mode = 0o755;
    expect(plan(l, stateOf(host, l)).some(a => 'pin' in a)).toBe(false);
    // A drifted site log directory is fixed through the same pin.
    varLog.mode = 0o775;
    host.seedDir('/var/log/apache2/museum.example.org');
    (host.entries.get('/var/log/apache2/museum.example.org') as { mode: number }).mode = 0o700;
    expect(plan(l, stateOf(host, l))).toContainEqual(expect.objectContaining({ op: 'chmod', path: '/var/log/apache2/museum.example.org', pin: expect.objectContaining({ ino: 4242 }) }));
    // Another device than its untrusted parent: something is mounted over the name.
    apache.dev = 8;
    expect(refusals(l, host).join('\n')).toContain("'/var/log/apache2' is a mount point (device 8, its parent '/var/log' on 7)");
  });
});

describe('restorecon targets come from what exists or is created', () => {
  test('the site logs are no relabel target: an existing <home>/logs is not ours, /var/log/httpd/<domain> is typed by the policy', () => {
    const { l, host } = siteHost(siteDecl({ web: { server: 'apache', unit: 'httpd' } }), { os: 'el', selinux: 'enforcing' });
    host.seedDir(`${HOME}/logs`);
    const relabel = plan(l, stateOf(host, l)).find(a => a.op === 'selinux-restorecon') as SelinuxRestoreconAction;
    expect(relabel.targets.some(t => t.path === `${HOME}/logs`)).toBe(false);
    expect(relabel.targets.some(t => t.path.startsWith('/var/log/'))).toBe(false);
  });
});

/**
 * apply(): dumb, ordered, atomic writes, halts on the first failure, never reloads the web
 * server after a failed configtest, and a second run writes nothing.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { SELINUX_IMPORT_TEMP_NAME } from '../src/exec';
import type { ProvisionIo } from '../src/provision/apply';
import { apply, BACKUP_SUFFIX, CREATED_SUFFIX, hostIo, lockHostProvision, observeHost, RELOAD_POLL, TEMP_SUFFIX } from '../src/provision/apply';
import { AUDIT_ROTATOR_FILES } from '../src/provision/audit_rotator';
import { EXIT } from '../src/provision/cli';
import type { ProvisionExec } from '../src/provision/exec_contract';
import { stamp } from '../src/provision/hash';
import { MAP_RENDERER_FILES, MAP_RENDERER_REVISION, rendererDigest, renderIdentities, renderRendererVersion } from '../src/provision/host_map_renderer';
import type { AgentLayout, HostDeclaration } from '../src/provision/layout';
import { derive, PUBHOST_GROUP } from '../src/provision/layout';
import type { Action, HostLockRef, RuntimeInstallAction, WriteAction } from '../src/provision/plan';
import { describe as describeAction, isFilesystemAction, PlanRefused, plan, planReport, RENDERERS } from '../src/provision/plan';
import { auditRotateTimerPath, auditRotateUnitPath } from '../src/provision/render/audit_rotate';
import { renderFacts } from '../src/provision/render/engine_fragment';
import { PENDING_FACTS } from '../src/provision/render/types';
import { recordPath } from '../src/provision/retire';
import { RULES_APPLIER_FILES } from '../src/provision/rules_applier';
import { NO_MODULE, SELINUX_MODULE_FILE, SELINUX_MODULE_NAME } from '../src/provision/selinux_module';
import { MOVED_RELEASE_ID, PROMOTION_RECORD, RELEASE_RECORD } from '../src/provision/v2_move';
import { BUNDLE_SHA_FILE, RELEASE_ID } from '../src/releases/store';
import { envelopePcre } from '../src/rules/directives';
import { scratchPath } from './fixtures/instance';
import { unixDeclaration, v2OnlySiteDeclaration } from './fixtures/provision_declaration';
import { applyByCli as runApply } from './support/apply_by_cli';
import { FAKE_TOKEN, FakeHost, FakeInitHost } from './support/provision_fake_host';

const l = derive(unixDeclaration());

/* ── RDA-472 + owner decision 17: the envelope binding against the declaration ── */
describe('a bound map envelope (nginx conf_d)', () => {
  const nl = derive({ ...unixDeclaration(), web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } });
  const bindings = join(nl.host.nginxMapDir, 'bindings.json');
  const DECLARED = envelopePcre('media', 'image');
  const bound = (envelopes: Record<string, string>) => `${JSON.stringify(envelopes)}\n`;
  const refusedFor = (instance: string | null) =>
    JSON.stringify({
      v: 1, seq: 1, at: '2026-12-23T00:00:00Z', outcome: 'unchanged', host_hash: null, contributions: [], invalid: 0,
      refused: instance === null ? [] : [{ instance, reason: 'map_envelope_rebind' }],
    });
  const setup = () => {
    const host = new FakeInitHost(nl);
    host.seedFile('/usr/sbin/nginx', '', 0o755);
    host.seedDir(nl.host.nginxConfD);
    const sibling = { layout: derive({ ...unixDeclaration(), instance: 'other', web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } }), agentUid: 2001 };
    const observed = (result: string) => ({
      ...host.state(),
      siblings: [sibling],
      contributions: [{ name: `${nl.instance}.json`, type: 'file' as const, uid: 990 }],
      hostMap: { live: true, result, bindings: host.body(bindings) ?? null },
    });
    apply(plan(nl, observed(refusedFor(null))), host);
    host.seedFile(bindings, bound({ gone: 'E0', other: 'E2', test: DECLARED }));
    return { host, observed };
  };

  test('an undeclared instance’s binding goes, this one’s and a sibling’s stay, whatever root refused', () => {
    const { host, observed } = setup();
    expect(apply(plan(nl, observed(refusedFor('test'))), host).failure).toBeNull();
    expect(JSON.parse(host.body(bindings) as string)).toEqual({ other: 'E2', test: DECLARED });
    expect(host.entries.get(bindings)).toMatchObject({ uid: 0, gid: 0, mode: 0o644 });
    expect(host.lockIo.calls).toContain(`open ${nl.host.locksDir}/web.lock`);
    expect(plan(nl, observed(refusedFor(null))).filter(a => a.op === 'map-unbind')).toEqual([]);
  });

  test('owner decision 17: bound to another folder than declared — refused by key before anything is written, even when root refused a rebind', () => {
    const { host, observed } = setup();
    host.seedFile(bindings, bound({ gone: 'E0', other: 'E2', test: envelopePcre('media_mib', 'image') }));
    const before = JSON.stringify([...host.entries]);
    for (const instance of [null, 'test']) {
      expect(() => apply(plan(nl, observed(refusedFor(instance))), host)).toThrow(/media\.url_dir/);
    }
    expect(JSON.stringify([...host.entries])).toBe(before);
    // the operator who DOES move the site takes this instance's entry out: the next apply goes on
    host.seedFile(bindings, bound({ other: 'E2' }));
    expect(apply(plan(nl, observed(refusedFor('test'))), host).failure).toBeNull();
  });

  test('a binding root added after the observation survives: the file is read again under the lock', () => {
    const { host, observed } = setup();
    const actions = plan(nl, observed(refusedFor('test')));
    host.seedFile(bindings, bound({ gone: 'E0', late: 'E3', other: 'E2', test: DECLARED }));
    apply(actions, host);
    expect(JSON.parse(host.body(bindings) as string)).toEqual({ late: 'E3', other: 'E2', test: DECLARED });
  });

  test('no refusal: this instance stays bound (an apply is no rebind); a sibling’s refusal is not ours to clear', () => {
    const { observed } = setup();
    for (const instance of [null, 'other']) {
      expect(plan(nl, observed(refusedFor(instance))).filter(a => a.op === 'map-unbind')).toMatchObject([{ instances: ['gone'] }]);
    }
  });
});

/* ── RDA-455: the media include the agent wrote itself, before root's applier did ── */
describe('an agent-owned media include', () => {
  const good = `# config-hash: ${'a'.repeat(64)}\nAlias /dedalo/media "${l.media.root}"\n`;
  const live = `${l.state.rules}/dedalo_media_publication.apache.conf`;
  const upgraded = (body: string, companions: readonly string[] = []) => {
    const host = new FakeHost(l);
    apply(plan(l, host.state()), host);
    host.seedFile(live, body, 0o640, 990, 0);
    for (const suffix of companions) host.seedFile(`${live}${suffix}`, 'CustomLog "|/bin/id" x\n', 0o640, 990, 0);
    expect(apply(plan(l, host.state()), host).failure).toBeNull();
    expect(plan(l, host.state())).toEqual([]);
    return host;
  };

  test('the applier’s allowlist accepts it: rewritten as root’s own file, the media keep being served; companions go', () => {
    const host = upgraded(good, ['.new', '.prev', '.restore']);
    expect(host.entries.get(live)).toMatchObject({ uid: 0, gid: 0, mode: 0o644, body: good });
    expect([...host.entries.keys()].filter(path => path.startsWith(`${live}.`))).toEqual([]);
  });

  test('a directive the allowlist refuses, or a reload still pending: removed, never made root’s', () => {
    expect(upgraded(`${good}CustomLog "|/bin/id" common\n`).entries.has(live)).toBe(false);
    expect(upgraded(good, ['.reload-pending']).entries.has(live)).toBe(false);
  });

  test('root’s own include and .prev are left alone', () => {
    const host = new FakeHost(l);
    apply(plan(l, host.state()), host);
    host.seedFile(live, good);
    host.seedFile(`${live}.prev`, good);
    expect(plan(l, host.state())).toEqual([]);
  });
});

describe('apply on a fresh host', () => {
  test('converges: every action done, files in place with their metadata, token minted, audit log agent-owned', () => {
    const host = new FakeHost(l);
    const report = apply(plan(l, host.state()), host);
    expect(report.ok).toBe(true);
    expect(report.failure).toBeNull();
    expect(report.outcomes.every(o => o.status === 'done')).toBe(true);
    expect(report.written).toEqual([
      `${l.host.locksDir}/provision.lock`,
      `${l.host.locksDir}/web.lock`,
      l.state.marker,
      l.serviceTokenPath,
      l.state.auditFile,
      l.envFile,
      l.engineFragmentPath,
      l.polkitPath,
      l.rulesUnitPath,
      l.v2ScratchUnitPath,
      l.v2UnitPath,
      auditRotateUnitPath(l),
      auditRotateTimerPath(l),
      l.agentUnitPath,
      // LAST: the provision record (retire.ts) — the v1 tree this declaration provisions.
      recordPath(l),
    ]);
    expect(host.body(l.serviceTokenPath)).toBe(FAKE_TOKEN);
    expect(host.entries.get(l.serviceTokenPath)).toMatchObject({ uid: 0, gid: 0, mode: 0o600 });
    expect(host.entries.get(l.state.auditFile)).toMatchObject({ type: 'file', uid: 990, gid: 0, mode: 0o600, body: '' });
    expect([...host.appendOnlyPaths]).toEqual([l.state.auditFile]);
    // The seal is the last filesystem phase mutation; only the tail's provision record follows it.
    const record = recordPath(l);
    expect(host.calls.filter(call => /^(mkdir|writeTemp|chown|chmod|rename|appendOnly) /.test(call) && !call.includes(record)).at(-1)).toBe(
      `appendOnly ${l.state.auditFile}`,
    );
    expect(host.entries.get(l.state.root)).toMatchObject({ type: 'dir', uid: 0, mode: 0o755 });
    expect(host.entries.get(l.v1!.dirs.releases)).toMatchObject({ type: 'dir', uid: 990, mode: 0o755 });
    expect([...host.entries.keys()].some(path => path.endsWith(TEMP_SUFFIX))).toBe(false);
  });

  test('idempotent: the second plan is empty and a second apply makes zero mutations', () => {
    const host = new FakeHost(l);
    apply(plan(l, host.state()), host);
    const before = host.mutations;
    const second = plan(l, host.state());
    expect(second).toEqual([]);
    expect(apply(second, host).outcomes).toEqual([]);
    expect(host.mutations).toBe(before);
  });

  test('a write goes temp → chown → chmod → rename, never straight to the path', () => {
    const host = new FakeHost(l);
    apply(plan(l, host.state()), host);
    const envCalls = host.calls.filter(call => call.includes(l.envFile));
    expect(envCalls).toEqual([
      `writeTemp ${l.envFile}${TEMP_SUFFIX}`,
      `chown ${l.envFile}${TEMP_SUFFIX}`,
      `chmod ${l.envFile}${TEMP_SUFFIX}`,
      `rename ${l.envFile}`,
    ]);
  });
});

describe('apply halts on the first failure', () => {
  test('a failed configtest: the reload and everything after it are skipped, never run', () => {
    const host = new FakeHost(l);
    host.failOn = 'configtest apache';
    const actions: Action[] = [
      { op: 'web-configtest', server: 'apache', bin: '/usr/sbin/apache2ctl' },
      { op: 'web-reload', unit: 'apache2' },
      { op: 'restart', unit: 'dedalo-publication-host-test' },
    ];
    const report = apply(actions, host);
    expect(report.ok).toBe(false);
    expect(report.outcomes.map(o => o.status)).toEqual(['failed', 'skipped', 'skipped']);
    expect(report.failure?.detail).toContain('/usr/sbin/apache2ctl -t exited 1');
    expect(host.calls).toEqual(['configtest apache']);
  });

  test('a filesystem failure stops the run where it happened', () => {
    const host = new FakeHost(l);
    const actions = plan(l, host.state());
    host.entries.delete(l.configBase.slice(0, l.configBase.lastIndexOf('/')) || '/');
    const report = apply(actions, host);
    expect(report.ok).toBe(false);
    expect(report.outcomes[0]?.status).toBe('failed');
    expect(report.outcomes.slice(1).every(o => o.status === 'skipped')).toBe(true);
    expect(report.written).toEqual([]);
  });

  test('a sudoers file that visudo rejects is never renamed into place; its temp is removed', () => {
    const host = new FakeHost(l);
    const temp = `${l.sudoersPath}${TEMP_SUFFIX}`;
    host.failOn = `visudo ${temp}`;
    const write: WriteAction = {
      op: 'write',
      path: l.sudoersPath,
      label: 'env',
      content: { source: 'literal', body: 'broken\n' },
      disposition: 'create',
      owner: 'root',
      group: 'root',
      uid: 0,
      gid: 0,
      mode: 0o440,
      validate: 'sudoers',
    };
    const report = apply([write], host);
    expect(report.ok).toBe(false);
    expect(report.failure?.detail).toContain('visudo -cf exited 1');
    expect(host.entries.has(l.sudoersPath)).toBe(false);
    expect(host.entries.has(temp)).toBe(false);
    expect(host.calls.at(-1)).toBe(`removeTemp ${temp}`);
  });
});

describe('a failed rename leaves no temp behind', () => {
  test('the minted credential: rename fails → the temp holding the token is removed, nothing installed', () => {
    const host = new FakeHost(l);
    const temp = `${l.serviceTokenPath}${TEMP_SUFFIX}`;
    host.rename = (_from: string, to: string) => {
      host.calls.push(`rename ${to}`);
      throw new Error('EXDEV: simulated rename failure');
    };
    const write: WriteAction = {
      op: 'write',
      path: l.serviceTokenPath,
      label: 'credential',
      content: { source: 'random', bytes: 32 },
      disposition: 'create',
      owner: 'root',
      group: 'root',
      uid: 0,
      gid: 0,
      mode: 0o600,
      validate: null,
    };
    host.seedDir(l.credentialsDir);
    const report = apply([write], host);
    expect(report.ok).toBe(false);
    expect(report.failure?.detail).toContain('EXDEV');
    expect(host.entries.has(temp)).toBe(false);
    expect(host.entries.has(l.serviceTokenPath)).toBe(false);
    expect(host.calls.at(-1)).toBe(`removeTemp ${temp}`);
  });
});

describe('the append-only seal', () => {
  test('a failed chattr +a fails the run (the agent would refuse to boot on that trail)', () => {
    const host = new FakeHost(l);
    host.failOn = `appendOnly ${l.state.auditFile}`;
    const report = apply(plan(l, host.state()), host);
    expect(report.ok).toBe(false);
    expect(report.failure?.action).toEqual({ op: 'append-only', path: l.state.auditFile });
    expect(report.failure?.detail).toContain('chattr +a');
  });
});

describe('unit actions go through the closed exec', () => {
  test('daemon-reload, enable, start, restart, reload', () => {
    const host = new FakeHost(l);
    const report = apply(
      [
        { op: 'daemon-reload' },
        { op: 'web-configtest', server: 'apache', bin: '/usr/sbin/apache2ctl' },
        { op: 'web-reload', unit: 'apache2' },
        { op: 'enable', unit: 'u' },
        { op: 'start', unit: 'u' },
        { op: 'restart', unit: 'v' },
      ],
      host,
    );
    expect(report.ok).toBe(true);
    expect(host.calls).toEqual(['daemon-reload', 'configtest apache', 'reload apache2', 'enable u', 'start u', 'restart v']);
  });
});

describe('sudoers: visudo -cf on the temp file, then visudo -c on the whole policy', () => {
  const sudoersWrite = (disposition: 'create' | 'rewrite', body: string): WriteAction => ({
    op: 'write',
    path: l.sudoersPath,
    label: 'env',
    content: { source: 'literal', body },
    disposition,
    owner: 'root',
    group: 'root',
    uid: 0,
    gid: 0,
    mode: 0o440,
    validate: 'sudoers',
  });
  const strays = (host: FakeHost) => [...host.entries.keys()].filter(path => path.startsWith(`${l.sudoersPath}.`));

  test('valid alone and as a policy: in place, no temp, no backup left', () => {
    const host = new FakeHost(l);
    host.entries.set(l.sudoersPath, { type: 'file', uid: 0, gid: 0, mode: 0o440, body: 'OLD\n' });
    const report = apply([sudoersWrite('rewrite', 'NEW\n')], host);
    expect(report.ok).toBe(true);
    expect(host.body(l.sudoersPath)).toBe('NEW\n');
    expect(strays(host)).toEqual([]);
    expect(host.calls.filter(call => call.startsWith('visudo'))).toEqual([
      `visudo ${l.sudoersPath}${TEMP_SUFFIX}`,
      'visudo -c',
    ]);
  });

  test('the policy refuses it: the previous bytes come back by rename, the failure says so', () => {
    const host = new FakeHost(l);
    host.entries.set(l.sudoersPath, { type: 'file', uid: 0, gid: 0, mode: 0o440, body: 'OLD\n' });
    host.failOn = 'visudo -c';
    const report = apply([sudoersWrite('rewrite', 'NEW\n')], host);
    expect(report.ok).toBe(false);
    expect(report.failure?.detail).toContain('visudo -c exited 1');
    expect(report.failure?.detail).toContain('the previous state was restored');
    expect(host.body(l.sudoersPath)).toBe('OLD\n');
    expect(strays(host)).toEqual([]);
    expect(report.written).toEqual([]);
  });

  test('the policy refuses a first install: the new file is removed', () => {
    const host = new FakeHost(l);
    host.failOn = 'visudo -c';
    const report = apply([sudoersWrite('create', 'NEW\n')], host);
    expect(report.ok).toBe(false);
    expect(host.entries.has(l.sudoersPath)).toBe(false);
    expect(strays(host)).toEqual([]);
  });
});

/* ── provision init, step 1 (spec §5.9) ──────────────────────────────────────────────── */

/** A FakeInitHost (flock door, reload outcomes) whose reload poll does not sleep for real. */
class SiteHost extends FakeInitHost {
  readonly installs: string[] = [];
  sleepSync(ms: number): void {
    this.lockIo.sleepSync(ms);
  }
  installFile(src: string, dst: string, mode: number, uid: number, gid: number): string {
    this.calls.push(`installFile ${dst}`);
    this.installs.push(dst);
    const from = this.entries.get(src);
    if (from?.type !== 'file') throw new Error(`ENOENT: ${src}`);
    this.entries.set(dst, { ...from, mode, uid, gid });
    return createHash('sha256').update(from.body).digest('hex');
  }
  switchLink(link: string, target: string): void {
    this.calls.push(`switchLink ${link} ${target}`);
    this.seedLink(link, target, join(dirname(link), target));
  }
}

const SITE: HostDeclaration = {
  ...unixDeclaration(),
  site: { domain: 'museum.example.org', fpm: { flavor: 'debian', version: '8.2' } },
};
const S = derive(SITE);
const LOCK: HostLockRef = { dir: S.host.locksDir, uid: 0, gid: 989 };
const POOL = S.site!.v1!.fpm.poolFile;
const INCLUDE = `${S.instanceDir}/web.apache.conf`;

function siteHost(layout: AgentLayout = S): SiteHost {
  const host = new SiteHost(layout);
  host.seedFile(layout.site!.v1!.fpm.bin, '', 0o755);
  host.seedDir(POOL.slice(0, POOL.lastIndexOf('/')));
  host.seedDir(layout.instanceDir);
  host.units.set('php8.2-fpm', { enabled: true, active: true });
  return host;
}

function validated(kind: 'web' | 'fpm', path: string, disposition: 'create' | 'rewrite', body: string): WriteAction {
  return {
    op: 'write',
    path,
    label: kind === 'web' ? 'web_include' : 'fpm_pool',
    content: { source: 'literal', body },
    disposition,
    owner: 'root',
    group: 'root',
    uid: 0,
    gid: 0,
    mode: 0o644,
    validate: kind,
    validator: kind === 'web' ? { kind: 'web', server: 'apache', bin: '/usr/sbin/apache2ctl', unit: 'apache2' } : { kind: 'fpm', bin: S.site!.v1!.fpm.bin, unit: 'php8.2-fpm' },
    lock: LOCK,
  };
}

describe('the post-rename validated install (web/fpm, spec §5.9)', () => {
  test('create: renamed in place, configtest run under the web lock, a created-marker kept until the reload', () => {
    const host = siteHost();
    const report = apply([validated('fpm', POOL, 'create', 'POOL\n')], host);
    expect(report.failure).toBeNull();
    expect(host.body(POOL)).toBe('POOL\n');
    expect(host.entries.has(`${POOL}${CREATED_SUFFIX}`)).toBe(true);
    expect(host.calls).toContain(`fpm-configtest ${S.site!.v1!.fpm.bin}`);
    expect(host.lockIo.calls).toContain(`open ${S.host.locksDir}/web.lock`);
    expect(host.lockIo.heldBySelf(`${S.host.locksDir}/web.lock`)).toBeNull();
  });

  test('rewrite + failing configtest: the previous bytes come back, configtest runs again, both exits named', () => {
    const host = siteHost();
    host.seedFile(INCLUDE, 'OLD\n');
    host.configtestBreakers.push('BROKEN');
    const report = apply([validated('web', INCLUDE, 'rewrite', 'BROKEN\n')], host);
    expect(report.ok).toBe(false);
    expect(report.failure?.detail).toMatch(/-t exited 1 with the new web_include in place .*restored and \/usr\/sbin\/apache2ctl -t then exited 0/);
    expect(host.body(INCLUDE)).toBe('OLD\n');
    expect(host.entries.has(`${INCLUDE}${BACKUP_SUFFIX}`)).toBe(false);
    expect(host.calls.filter(call => call === 'configtest apache')).toHaveLength(2);
    expect(host.lockIo.heldBySelf(`${S.host.locksDir}/web.lock`)).toBeNull();
  });

  test('create + failing configtest: the new file and its marker are removed', () => {
    const host = siteHost();
    host.configtestBreakers.push('BROKEN');
    const report = apply([validated('fpm', POOL, 'create', 'BROKEN\n')], host);
    expect(report.ok).toBe(false);
    expect(host.entries.has(POOL)).toBe(false);
    expect(host.entries.has(`${POOL}${CREATED_SUFFIX}`)).toBe(false);
  });

  test('without a lock door nothing is configtested: the write fails and its temp goes', () => {
    const host = new FakeHost(S);
    // The shared fake carries a flock door; this case is an io WITHOUT one.
    Object.defineProperty(host, 'lockIo', { value: undefined });
    host.seedDir(S.instanceDir);
    const report = apply([validated('web', INCLUDE, 'create', 'X\n')], host);
    expect(report.failure?.detail).toContain('no lock door');
    expect(host.entries.has(INCLUDE)).toBe(false);
    expect(host.entries.has(`${INCLUDE}${TEMP_SUFFIX}`)).toBe(false);
  });
});

describe('reload + the active poll (spec §5.9; the EL AVC case)', () => {
  const webLock = `${S.host.locksDir}/web.lock`;
  const pair = (kind: 'web' | 'fpm', restore: { path: string; disposition: 'create' | 'rewrite' }[]): Action[] =>
    kind === 'web'
      ? [
          { op: 'web-configtest', server: 'apache', bin: '/usr/sbin/apache2ctl', lock: LOCK },
          { op: 'web-reload', unit: 'apache2', restore, server: 'apache', bin: '/usr/sbin/apache2ctl' },
        ]
      : [
          { op: 'fpm-configtest', bin: S.site!.v1!.fpm.bin, lock: LOCK },
          { op: 'fpm-reload', unit: 'php8.2-fpm', bin: S.site!.v1!.fpm.bin, restore },
        ];

  test('active through the poll: done, the rollback dropped, the lock held from configtest to reload then released', () => {
    const host = siteHost();
    apply([validated('web', INCLUDE, 'create', 'NEW\n')], host);
    const before = host.lockIo.calls.length;
    // the lock is HELD while the reload runs (released only after it)
    const heldAtReload: (string | null)[] = [];
    const reload = host.exec.reloadUnit;
    Object.assign(host.exec, { reloadUnit: (unit: string) => (heldAtReload.push(host.lockIo.heldBySelf(webLock)), reload(unit)) });
    const report = apply(pair('web', [{ path: INCLUDE, disposition: 'create' }]), host);
    expect(heldAtReload).toEqual(['ex']);
    expect(report.failure).toBeNull();
    expect(host.entries.has(`${INCLUDE}${CREATED_SUFFIX}`)).toBe(false);
    expect(host.body(INCLUDE)).toBe('NEW\n');
    expect(host.lockIo.calls.slice(before).filter(call => call.startsWith('open'))).toHaveLength(1);
    expect(host.lockIo.heldBySelf(`${S.host.locksDir}/web.lock`)).toBeNull();
    expect(host.calls.filter(call => call === 'reload apache2')).toHaveLength(1);
    expect(RELOAD_POLL.intervalMs * RELOAD_POLL.count).toBe(5000);
  });

  for (const kind of ['web', 'fpm'] as const) {
    test(`${kind}: the master dies at the reload → restore, configtest, restart, rolled_back{reload}`, () => {
      const host = siteHost();
      const path = kind === 'web' ? INCLUDE : POOL;
      const unit = kind === 'web' ? 'apache2' : 'php8.2-fpm';
      host.seedFile(path, 'OLD\n');
      apply([validated(kind, path, 'rewrite', 'NEW\n')], host);
      expect(host.body(`${path}${BACKUP_SUFFIX}`)).toBe('OLD\n');
      host.reloadKills.add(unit);
      const report = apply(pair(kind, [{ path, disposition: 'rewrite' }]), host);
      expect(report.ok).toBe(false);
      expect(report.failure?.detail).toContain(`rolled_back{reload}: ${unit} was not active after the reload`);
      expect(report.failure?.detail).toContain('active again');
      expect(host.body(path)).toBe('OLD\n');
      expect(host.calls).toContain(`restart ${unit}`);
      expect(host.calls.filter(call => call === (kind === 'web' ? 'configtest apache' : `fpm-configtest ${S.site!.v1!.fpm.bin}`)).length).toBeGreaterThanOrEqual(3);
      expect(host.lockIo.heldBySelf(`${S.host.locksDir}/web.lock`)).toBeNull();
    });
  }

  test('a restart that does not bring it back says so', () => {
    const host = siteHost();
    host.reloadKills.add('apache2');
    host.restartFails.add('apache2');
    const report = apply(pair('web', []), host);
    expect(report.failure?.detail).toContain('STILL NOT ACTIVE');
  });

  test('the host web lock held elsewhere past its wait: configtest never runs, the reload is skipped', () => {
    const host = siteHost();
    host.lockIo.holders.push({ path: `${S.host.locksDir}/web.lock`, mode: 'ex', pid: 77, untilMs: Number.POSITIVE_INFINITY });
    host.lockIo.files.set(`${S.host.locksDir}/web.lock`, { type: 'file', uid: 0, gid: 989, mode: 0o640 });
    const report = apply(pair('web', []), host);
    expect(report.outcomes.map(o => o.status)).toEqual(['failed', 'skipped']);
    expect(host.calls).not.toContain('configtest apache');
  });
});

describe('SELinux ops (spec §5.9)', () => {
  test('import: a root 0600 provisioner temp at the one admitted name, semanage import, the temp removed, then the state', () => {
    const host = siteHost();
    host.selinuxMode = 'enforcing';
    const file = `${S.instanceDir}/selinux.import`;
    const report = apply(
      [{ op: 'selinux-import', file, lines: ["fcontext -a -f a -t usr_t '/opt/x(/.*)?'"], statePath: `${S.instanceDir}/selinux.state`, stateBody: 'STATE\n', uid: 0, gid: 0 }],
      host,
    );
    expect(report.failure).toBeNull();
    expect(host.calls).toContain(`semanage import ${file}${TEMP_SUFFIX}/${SELINUX_IMPORT_TEMP_NAME}`);
    expect(host.calls).toContain(`removeTemp ${file}${TEMP_SUFFIX}`);
    expect([...host.entries.keys()].some(path => path.startsWith(`${file}${TEMP_SUFFIX}`))).toBe(false);
    expect(host.fcontext).toEqual([{ spec: '/opt/x(/.*)?', ftype: 'a', type: 'usr_t' }]);
    expect(host.entries.get(`${S.instanceDir}/selinux.state`)).toMatchObject({ body: 'STATE\n', mode: 0o644 });
  });

  test('a failed import leaves no temp and writes no state', () => {
    const host = siteHost();
    host.failOn = `semanage import ${S.instanceDir}/selinux.import${TEMP_SUFFIX}/${SELINUX_IMPORT_TEMP_NAME}`;
    const report = apply(
      [{ op: 'selinux-import', file: `${S.instanceDir}/selinux.import`, lines: ['port -a -t http_port_t -p tcp 3100'], statePath: `${S.instanceDir}/selinux.state`, stateBody: 'S\n', uid: 0, gid: 0 }],
      host,
    );
    expect(report.ok).toBe(false);
    expect(host.entries.has(`${S.instanceDir}/selinux.state`)).toBe(false);
    expect([...host.entries.keys()].some(path => path.includes(TEMP_SUFFIX))).toBe(false);
  });

  test('restorecon then a dry run that must find nothing: a path still pending FAILS naming it', () => {
    const host = siteHost();
    host.seedDir('/srv/x');
    host.labels.set('/srv/x', 'var_t');
    host.fcontext.push({ spec: '/srv/x(/.*)?', ftype: 'a', type: 'httpd_sys_content_t' });
    expect(apply([{ op: 'selinux-restorecon', targets: [{ path: '/srv/x', recursive: true }] }], host).failure).toBeNull();
    expect(host.labels.get('/srv/x')).toBe('httpd_sys_content_t');
    const stuck = siteHost();
    stuck.seedDir('/srv/y');
    stuck.labels.set('/srv/y', 'var_t');
    stuck.fcontext.push({ spec: '/srv/y(/.*)?', ftype: 'a', type: 'usr_t' });
    const realRestorecon = stuck.exec.restorecon;
    Object.assign(stuck.exec, { restorecon: (t: readonly { path: string; recursive: boolean }[], dry: boolean) => (dry ? realRestorecon(t, true) : { code: 0, stdout: '', stderr: '' }) });
    const report = apply([{ op: 'selinux-restorecon', targets: [{ path: '/srv/y', recursive: true }] }], stuck);
    expect(report.failure?.detail).toContain('restorecon left 1 path(s) unrelabelled: /srv/y (var_t → usr_t)');
  });
});

describe('host-wide filesystem ops', () => {
  test('a host-wide mkdir: temp → chown → chmod → rename', () => {
    const host = siteHost();
    host.seedDir('/var/lib/dedalo_publication_host');
    const report = apply(
      [{ op: 'mkdir', path: '/var/lib/dedalo_publication_host/_host', via: '/var/lib/dedalo_publication_host/._host.dedalo-provision.tmp', mode: 0o755, owner: 'root', group: 'root', uid: 0, gid: 0 }],
      host,
    );
    expect(report.failure).toBeNull();
    expect(host.calls.slice(-4)).toEqual([
      'mkdir /var/lib/dedalo_publication_host/._host.dedalo-provision.tmp',
      'chown /var/lib/dedalo_publication_host/._host.dedalo-provision.tmp',
      'chmod /var/lib/dedalo_publication_host/._host.dedalo-provision.tmp',
      'rename /var/lib/dedalo_publication_host/_host',
    ]);
  });

  test('the sweep removes through the provisioner temp name only', () => {
    const host = siteHost();
    host.seedFile('/var/lib/c/gone.json', '{}');
    const report = apply([{ op: 'remove', path: '/var/lib/c/gone.json', why: 'x' }], host);
    expect(report.failure).toBeNull();
    expect(host.entries.has('/var/lib/c/gone.json')).toBe(false);
    const [renamed = '', cleared = ''] = host.calls.slice(-2);
    expect(renamed).toMatch(/^rename \/var\/lib\/c\/gone\.json\.\d+\.[0-9a-f]{12}\.dedalo-provision\.tmp$/);
    expect(cleared).toBe(renamed.replace('rename', 'removeTemp'));
  });

  const SOURCES = ['src/a.ts', 'src/b/c.ts'].map(file => ({ path: file, bytes: new TextEncoder().encode(file) }));
  const BUN_SOURCE = { path: 'bun', bytes: new TextEncoder().encode('BUN') };

  // Every root copy goes through ONE door (coordinator ruling 2026-12-17): the renderer's identity
  // leaves its Bun out, the rotator's counts it — each copied into a FRESH `<root>/<digest>/`, VERSION
  // last, then `current` switched; bytes that do not make the digest (a source changed after the plan
  // or during the copy) get no VERSION and no switch: the previous version still serves.
  test('a root copy: a fresh version directory, every file, bun, the bunfig, VERSION, then the switch — never one that is not its digest', () => {
    const seeded = (): SiteHost => {
      const host = siteHost();
      host.seedDir('/r');
      for (const file of SOURCES) host.seedFile(`/agent/${file.path}`, file.path);
      host.seedFile('/bun', 'BUN', 0o755);
      return host;
    };
    const action = (digest: string, bunInDigest: boolean): RuntimeInstallAction => ({
      op: 'runtime-install',
      label: "root's host map renderer copy",
      root: '/r',
      dir: `/r/${digest}`,
      link: '/r/current',
      mode: 0o755,
      clear: false,
      resumeRetired: false,
      sourceDir: '/agent',
      files: SOURCES.map(file => file.path),
      subdirs: ['src', 'src/b'],
      bun: '/bun',
      bunInDigest,
      versionBody: renderRendererVersion({ grammar: 1, revision: 1, digest, from: 'test' }),
      why: 'absent',
      uid: 0,
      gid: 0,
    });
    for (const [bunInDigest, digest] of [[false, rendererDigest(SOURCES)], [true, rendererDigest([...SOURCES, BUN_SOURCE])]] as const) {
      const host = seeded();
      const report = apply([action(digest, bunInDigest)], host);
      expect(report.failure).toBeNull();
      expect(host.installs).toEqual([`/r/${digest}/src/a.ts`, `/r/${digest}/src/b/c.ts`, `/r/${digest}/bun`]);
      expect(host.entries.get(`/r/${digest}/bun`)).toMatchObject({ mode: 0o755, body: 'BUN' });
      expect(host.body(`/r/${digest}/empty.bunfig.toml`)).toBe('');
      expect(host.calls.filter(call => call.startsWith('rename /r/') || call.startsWith('switchLink')).slice(-2)).toEqual([`rename /r/${digest}/VERSION`, `switchLink /r/current ${digest}`]);
      expect(report.written).toEqual([`/r/${digest}/VERSION`, '/r/current']);
      // The other identity's digest is not what these bytes make: no VERSION, no switch.
      const wrong = seeded();
      const refused = apply([action(digest, !bunInDigest)], wrong);
      expect(refused.failure?.detail).toContain(`root's host map renderer copy '/r/${digest}' does not hold the digest it is named by`);
      expect(wrong.entries.has(`/r/${digest}/VERSION`)).toBe(false);
      expect(wrong.calls.some(call => call.startsWith('switchLink'))).toBe(false);
    }
    const bare = new FakeHost(S);
    bare.seedDir('/r');
    expect(apply([action(rendererDigest(SOURCES), false)], bare).failure?.detail).toContain("cannot copy files or switch a link — root's host map renderer copy was not installed");
  });
});

describe('lockHostProvision (spec S12 2)', () => {
  test('creates HOST_BASE and its locks via temp names with exact metadata, then holds provision.lock', () => {
    const host = siteHost();
    host.seedDir('/var/lib/dedalo_publication_host');
    const lock = lockHostProvision(S, host as unknown as ProvisionIo, { rootUid: 0, rootGid: 0, pubhostGid: 989 });
    expect(host.calls.filter(call => call.includes('.dedalo-provision.tmp') || call.startsWith('rename')).slice(0, 8)).toEqual([
      'mkdir /var/lib/dedalo_publication_host/._host.dedalo-provision.tmp',
      'chown /var/lib/dedalo_publication_host/._host.dedalo-provision.tmp',
      'chmod /var/lib/dedalo_publication_host/._host.dedalo-provision.tmp',
      'rename /var/lib/dedalo_publication_host/_host',
      'mkdir /var/lib/dedalo_publication_host/_host/.locks.dedalo-provision.tmp',
      'chown /var/lib/dedalo_publication_host/_host/.locks.dedalo-provision.tmp',
      'chmod /var/lib/dedalo_publication_host/_host/.locks.dedalo-provision.tmp',
      'rename /var/lib/dedalo_publication_host/_host/locks',
    ]);
    expect(host.lockIo.heldBySelf(`${S.host.locksDir}/provision.lock`)).toBe('ex');
    lock.release();
    expect(host.lockIo.heldBySelf(`${S.host.locksDir}/provision.lock`)).toBeNull();
  });

  test('no dedalo_pubhost: PlanRefused with the groupadd line; a foreign locks dir: refused, never chowned', () => {
    const host = siteHost();
    expect(() => lockHostProvision(S, host as unknown as ProvisionIo, { rootUid: 0, rootGid: 0, pubhostGid: null })).toThrow(PlanRefused);
    host.lockIo.files.set(S.host.base, { type: 'dir', uid: 0, gid: 0, mode: 0o755 });
    host.lockIo.files.set(S.host.locksDir, { type: 'dir', uid: 990, gid: 989, mode: 0o750 });
    expect(() => lockHostProvision(S, host as unknown as ProvisionIo, { rootUid: 0, rootGid: 0, pubhostGid: 989 })).toThrow(/host-wide anomaly/);
    // RDA-414: a host of the last release has these modes; the refusal says so, and what to do.
    expect(() => lockHostProvision(S, host as unknown as ProvisionIo, { rootUid: 0, rootGid: 0, pubhostGid: 989 })).toThrow(
      `last provisioned by v7.0.0-beta.10 or older still has that release's: chown root:root ${S.host.locksDir} ${S.host.locksDir}/web.lock && chmod 0700 ${S.host.locksDir} && chmod 0600 ${S.host.locksDir}/web.lock`,
    );
  });
});

describe('a site converges through plan → apply, and the rollbacks are gone after the reloads', () => {
  test('two reload pairs, both active, no backup or marker left; the second plan is empty', () => {
    const host = siteHost();
    host.seedDir('/var/lib');
    const report = apply(plan(S, host.state()), host);
    expect(report.failure).toBeNull();
    expect([...host.entries.keys()].filter(path => path.endsWith(BACKUP_SUFFIX) || path.endsWith(CREATED_SUFFIX))).toEqual([]);
    expect(plan(S, host.state())).toEqual([]);
  });
});

/* ── the real doors: observeHost's new facts and hostIo's new doors (scratch tree) ───── */

describe('observeHost + hostIo on a real scratch tree (spec S9-S11, §5.9 facts)', () => {
  // SEAMS: every path is a scratch override (paths.*, state_root, agent_dir, bun_bin); the
  // configtest binary is pointed into the scratch tree; commands are a stub; the SELinux config and
  // /proc/self/mountinfo come through options.readText. Runs as the developer's uid.
  const dir = scratchPath('provision_apply_fs');
  let root = '';
  let layout: AgentLayout;
  const calls: string[] = [];
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  const uid = process.getuid?.() ?? 0;

  function stub(include: string): ProvisionExec {
    const record = (name: string, stdout = '') => {
      calls.push(name);
      return ok(stdout);
    };
    return {
      userId: name => (name === 'other_agent' ? 2001 : uid),
      groupId: () => process.getgid?.() ?? 0,
      userGroups: () => ({ primary: 0x7ffffffe, all: [0x7ffffffe] }),
      unitState: () => ({ enabled: true, active: true }),
      daemonReload: () => ok(),
      enableUnit: () => ok(),
      startUnit: () => ok(),
      restartUnit: () => ok(),
      reloadUnit: () => ok(),
      webConfigtest: () => ok(),
      visudoCheck: () => ok(),
      visudoCheckPolicy: () => ok(),
      appendOnly: () => ok(),
      fpmConfigtest: () => ok(),
      apacheIncludes: () => ok(),
      nginxDump: () => record('nginx -T', `# configuration file ${include}:\nlocation / {}\n`),
      selinuxMode: () => record('getenforce', 'Enforcing\n'),
      semanageLocal: kind =>
        record(
          `semanage ${kind}`,
          kind === 'fcontext' ? `${root}/state(/.*)?    all files    system_u:object_r:usr_t:s0\n` : 'http_port_t    tcp    3100\nhttp_port_t    tcp    8000-8100\n', // the second is another service's (RDA-620)
        ),
      semanageImport: () => ok(),
      restorecon: (targets, dry) =>
        record(`restorecon${dry ? ' -n' : ''} ${targets.length}`, dry ? `Would relabel ${root}/state from system_u:object_r:var_t:s0 to system_u:object_r:usr_t:s0\n` : ''),
      getsebool: name => record(`getsebool ${name}`, `${name} --> ${name === 'httpd_can_network_relay' ? 'on' : 'off'}\n`),
      systemdVersion: () => record('systemctl --version', 'systemd 252 (252.33-1~deb12u1)\n+PAM +AUDIT\n'),
      semanagePortList: () => record('semanage port -l', 'http_port_t    tcp    80, 443, 3100\nmysqld_port_t    tcp    1186, 3306, 63132-63164\n'),
      selinuxLabel: () => ok(),
      removeTree: () => ok(),
      semoduleList: () => record('semodule --list-modules=full', '400 permissive_rhcd_t cil\n'),
      semoduleExtract: () => ({ result: ok(), text: null }),
      semoduleInstall: () => ok(),
      semoduleRemove: () => ok(),
      scratchInstances: () => ok(),
      clearScratchInstance: () => ok(),
      v2SocketGroupCreate: () => ok(),
      v2SocketGroupJoin: () => ok(),
    };
  }

  beforeAll(() => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    root = realpathSync(dir);
    for (const sub of ['bin', 'agent/src/rules', 'agent/src/provision', 'agent/src/instance', 'conf.d', 'host/nginx_map/contrib', 'host/map_renderer', 'srv/media', 'etc/test']) {
      mkdirSync(join(root, sub), { recursive: true });
    }
    for (const file of MAP_RENDERER_FILES) {
      // every directory of the closure, whatever it grows to (src/media/web_access.ts, C10)
      mkdirSync(dirname(join(root, 'agent', file)), { recursive: true });
      writeFileSync(join(root, 'agent', file), `// ${file}\n`);
    }
    writeFileSync(join(root, 'bin/bun'), 'BUN-BYTES');
    chmodSync(join(root, 'bin/bun'), 0o755);
    writeFileSync(join(root, 'host/nginx_map/contrib/test.json'), '{}');
    writeFileSync(join(root, 'host/nginx_map/contrib/gone.json'), '{}');
    const derived = derive({
      ...unixDeclaration(),
      web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' },
      site: { domain: 'museum.example.org', fpm: { flavor: 'debian', version: '8.2' } },
      agent_dir: join(root, 'agent'),
      state_root: join(root, 'state'),
      media: { mode: 'copy', root: join(root, 'srv/media') },
      php_bin: join(root, 'bin/php'),
      bun_bin: join(root, 'bin/bun'),
      paths: {
        config_base: join(root, 'etc'),
        unit_dir: join(root, 'units'),
        sudoers_dir: join(root, 'sudoers.d'),
        polkit_rules_dir: join(root, 'polkit'),
        host_base: join(root, 'host'),
        nginx_conf_d: join(root, 'conf.d'),
        v1_var_base: join(root, 'var'),
        fpm_pool_dir: join(root, 'pool.d'),
        logrotate_dir: join(root, 'logrotate.d'),
      },
    });
    // The configtest and FPM binaries are derived host paths: the two facts a scratch tree cannot own.
    const site = derived.site!;
    layout = {
      ...derived,
      web: { ...derived.web, configtestBin: join(root, 'bin/nginx') },
      site: { ...site, v1: { ...site.v1!, fpm: { ...site.v1!.fpm, bin: join(root, 'bin/php-fpm8.2') } } },
    };
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const renderers = RENDERERS.filter(r => r.kind !== 'sudoers');
  const mountinfo = (path: string) =>
    `36 35 98:0 / / rw,relatime - apfs /dev/disk1 rw\n37 36 0:44 / ${path} rw,noatime - nfs4 server:/export rw,vers=4.2\n`;

  test('SELinux, systemd, the web reference, the contributions, the renderer digest and the siblings are observed', () => {
    const include = `${layout.instanceDir}/web.nginx.conf`;
    const sibling = derive({ ...unixDeclaration(), instance: 'other', agent_user: 'other_agent', web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } });
    const state = observeHost(layout, stub(include), {
      trustRoot: root,
      renderers,
      appendOnlyProbe: () => 'writable',
      siblings: [{ layout: sibling }],
      readText: path => (path === '/proc/self/mountinfo' ? mountinfo(join(root, 'srv/media')) : path === '/etc/selinux/config' ? 'SELINUX=enforcing\nSELINUXTYPE=targeted\n' : path === '/etc/selinux/targeted/contexts/files/file_contexts.subs_dist' ? '# EL 9\n/run /var/run\n' : null),
    });
    expect(state.systemdVersion).toBe(252);
    expect(state.webReference).toBe(true);
    expect(state.selinux?.mode).toBe('enforcing');
    expect(state.selinux?.localFcontext).toEqual([{ spec: `${root}/state(/.*)?`, type: 'usr_t' }]);
    expect(state.selinux?.equivalences).toEqual({ local: [], dist: [{ alias: '/run', target: '/var/run' }] });
    expect(state.selinux?.localPorts).toEqual([{ type: 'http_port_t', proto: 'tcp', port: 3100 }]);
    expect(state.selinux?.portTypes.get(3306)).toBe('mysqld_port_t');
    expect(state.selinux?.portTypes.has(63140)).toBe(false);
    expect(state.selinux?.booleans.httpd_can_network_relay).toBe(true);
    expect(state.selinux?.mediaLabelable).toBe(false);
    expect(state.selinux?.pending.length).toBeGreaterThan(0);
    expect(state.contributions?.map(c => c.name)).toEqual(['test.json', 'gone.json']); // the declared names first (RDA-492)
    expect(state.siblings).toEqual([{ layout: sibling, agentUid: 2001, mediaLabelable: true }]);
    const own = rendererDigest(MAP_RENDERER_FILES.map(file => ({ path: file, bytes: new TextEncoder().encode(`// ${file}\n`) })));
    expect(state.renderer).toEqual({ installed: null, active: null, linkProblem: null, entries: [], ownDigest: own });
    expect(state.hostMap).toEqual({ live: false, result: null, bindings: null });
    // RDA-492: a flood that sorts first never hides the declared names
    for (let i = 0; i < 1100; i += 1) writeFileSync(join(root, `host/nginx_map/contrib/.f${i}`), '');
    const flooded = observeHost(layout, stub(include), { trustRoot: root, siblings: [{ layout: sibling }] });
    expect(flooded.contributions?.[0]).toEqual({ name: 'test.json', type: 'file', uid });
    expect(flooded.contributions).toHaveLength(1 + 1024);
    // the real record door (RDA-472): root's file only, never a link
    const door = hostIo(stub(include), { trustRoot: root });
    writeFileSync(join(root, 'host/nginx_map/bindings.json'), '{}\n');
    symlinkSync(join(root, 'host/nginx_map/bindings.json'), join(root, 'host/nginx_map/link.json'));
    expect(door.readRecord(join(root, 'host/nginx_map/bindings.json'))).toBe('{}\n');
    expect(door.readRecord(join(root, 'host/nginx_map/none.json'))).toBeNull();
    expect(() => door.readRecord(join(root, 'host/nginx_map/link.json'))).toThrow('symbolic link');
    // the relabel targets the plan does not create are observed: the home's logs, the media root
    expect(state.paths.has(join(root, 'srv/media'))).toBe(true);
    expect(state.groups.has(PUBHOST_GROUP)).toBe(true);
  });

  test('the SELinux policy module: every row of its name, -E only when one is at 400, its source file read like an artifact', () => {
    const include = `${layout.instanceDir}/web.nginx.conf`;
    const readText = (path: string) => (path === '/etc/selinux/config' ? 'SELINUX=enforcing\nSELINUXTYPE=targeted\n' : null);
    const options = { trustRoot: root, renderers, appendOnlyProbe: () => 'writable' as const, readText };
    const source = `${layout.host.base}/${SELINUX_MODULE_FILE}`;
    writeFileSync(source, '; the module source\n');
    let extracted = 0;
    const listing = (text: string) => ({
      ...stub(include),
      semoduleList: () => ok(text),
      semoduleExtract: () => {
        extracted += 1;
        return { result: ok(), text: '; extracted\n' };
      },
    });
    const both = observeHost(layout, listing(`400 permissive_rhcd_t cil\n400 ${SELINUX_MODULE_NAME} cil\n100 ${SELINUX_MODULE_NAME} pp disabled\n`), options);
    expect(both.selinux?.module).toEqual({
      listed: [
        { priority: 400, lang: 'cil', disabled: false },
        { priority: 100, lang: 'pp', disabled: true },
      ],
      source: '; extracted\n',
    });
    expect(extracted).toBe(1);
    expect(both.contents.get(source)).toBe('; the module source\n');
    const elsewhere = observeHost(layout, listing(`200 ${SELINUX_MODULE_NAME} cil\n`), options);
    expect(elsewhere.selinux?.module).toEqual({ listed: [{ priority: 200, lang: 'cil', disabled: false }], source: null });
    expect(extracted).toBe(1);
    expect(observeHost(layout, listing('400 permissive_rhcd_t cil\n'), options).selinux?.module).toEqual(NO_MODULE);
    // A failed extraction is never "absent": observeHost throws.
    const failing = { ...listing(`400 ${SELINUX_MODULE_NAME} cil\n`), semoduleExtract: () => ({ result: { code: 1, stdout: '', stderr: 'boom' }, text: null }) };
    expect(() => observeHost(layout, failing, options)).toThrow(/semodule -E dedalo_publication_host exited 1/);
    rmSync(source);
  });

  test('no SELinux userland: absent, nothing else asked; an agent_dir missing a renderer file: no digest', () => {
    calls.length = 0;
    const exec = { ...stub('/x'), selinuxMode: () => ({ code: 127, stdout: '', stderr: '' }) };
    rmSync(join(root, 'agent', MAP_RENDERER_FILES[0]!));
    const state = observeHost(layout, exec, { trustRoot: root, renderers, appendOnlyProbe: () => 'writable', readText: () => null });
    expect(state.selinux?.mode).toBe('absent');
    expect(calls.some(call => call.startsWith('semanage'))).toBe(false);
    expect(state.renderer?.ownDigest).toBeNull();
    expect(state.siblings).toBeUndefined();
    writeFileSync(join(root, 'agent', MAP_RENDERER_FILES[0]!), `// ${MAP_RENDERER_FILES[0]}\n`);
  });

  test('hostIo.installFile copies the bytes atomically with the mode; never through a link; the flock door is there', () => {
    const io = hostIo(stub('/x'), { trustRoot: root });
    io.installFile?.(join(root, 'bin/bun'), join(root, 'host/map_renderer/bun'), 0o755, uid, process.getgid?.() ?? 0);
    expect(readFileSync(join(root, 'host/map_renderer/bun'), 'utf8')).toBe('BUN-BYTES');
    expect(statSync(join(root, 'host/map_renderer/bun')).mode & 0o777).toBe(0o755);
    expect(existsSync(join(root, `host/map_renderer/bun${TEMP_SUFFIX}`))).toBe(false);
    symlinkSync(join(root, 'bin/bun'), join(root, 'bin/bun-link'));
    expect(() => io.installFile?.(join(root, 'bin/bun-link'), join(root, 'host/map_renderer/x'), 0o644, uid, 0)).toThrow(/symbolic link/);
    expect(io.lockIo).toBeDefined();
    expect(() => io.sleepSync?.(1)).not.toThrow();
  });

  // Coordinator review of the versioned copies, findings 1 and 2 — the host map renderer's copy on a
  // REAL tree, through the real door (observeHost → plan → hostIo): today's in-place copy beside
  // identities.json migrates to `<root>/<digest>/` + `current`; an install stopped half-way leaves the
  // previous version serving whole and the next apply converges; identities.json (and its write temp)
  // stay byte-for-byte; a `current` that is not root's switch is refused, never replaced.
  /** Every regular file below `dir`, relative path → text: a version's whole bytes. */
  const bytesOf = (dir: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const rel of readdirSync(dir, { recursive: true }) as string[]) {
      if (statSync(join(dir, rel)).isFile()) out[rel] = readFileSync(join(dir, rel), 'utf8');
    }
    return out;
  };

  test("the renderer's copy on a real tree: migrated beside identities.json, switched whole, converged; a `current` that is not root's switch refused", () => {
    const rendererRoot = layout.host.mapRendererRoot;
    const exec: ProvisionExec = {
      ...stub('/x'),
      // The real door's removal (exec.ts removeTree's checks aside): BSD rm has no --one-file-system.
      removeTree: path => {
        rmSync(path, { recursive: true });
        return ok();
      },
    };
    // A sibling on the map: plan judges identities.json (review: its observation moved to the real
    // directory — read through `current` it is never seen, and rewritten on every run).
    const sibling = derive({ ...unixDeclaration(), instance: 'other', agent_user: 'other_agent', web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } });
    const options = { trustRoot: root, renderers, appendOnlyProbe: () => 'writable' as const, readText: () => null, siblings: [{ layout: sibling }] };
    const observe = () => observeHost(layout, exec, options);
    const underRoot = (path: string) => path.startsWith(`${rendererRoot}/`);
    // EVERY action under the renderer's root, whatever its op (the identities' write, chown, chmod too).
    const rendererActions = (): Action[] =>
      plan(layout, observe(), undefined, renderers).filter(a => (a.op === 'runtime-install' && a.root === rendererRoot) || ('path' in a && underRoot(a.path)));
    const identitiesPath = join(rendererRoot, 'identities.json');
    const envelope = envelopePcre('media', 'image');
    const expected = renderIdentities({ other: { uid: 2001, envelope }, test: { uid, envelope } });
    /** identities.json as observeHost sees it: a file at the real directory, the body plan renders. */
    const identitiesObserved = () => {
      const state = observe();
      return [state.paths.get(identitiesPath)?.type, state.contents.get(identitiesPath)];
    };
    // The pinned binaries and the agent's entry a whole plan judges (none is what this gate is about).
    for (const bin of ['nginx', 'php', 'php-fpm8.2']) {
      writeFileSync(join(root, 'bin', bin), '');
      chmodSync(join(root, 'bin', bin), 0o755);
    }
    writeFileSync(join(root, 'agent/src/index.ts'), '');
    writeFileSync(join(root, 'agent/package.json'), '{"dependencies":{}}\n');
    for (const file of new Set([...AUDIT_ROTATOR_FILES, ...RULES_APPLIER_FILES])) {
      if (existsSync(join(root, 'agent', file))) continue;
      mkdirSync(dirname(join(root, 'agent', file)), { recursive: true });
      writeFileSync(join(root, 'agent', file), `// ${file}\n`);
    }
    for (const sub of ['units', 'polkit', 'pool.d', 'logrotate.d']) mkdirSync(join(root, sub), { recursive: true });
    chmodSync(layout.host.nginxContribDir, 0o3770);
    const source = join(root, 'agent', MAP_RENDERER_FILES[0]!);
    try {
      // Today's in-place copy, and the identities the renderer reads.
      writeFileSync(join(rendererRoot, 'bun'), 'BUN-BYTES');
      writeFileSync(join(rendererRoot, 'VERSION'), '{"digest":"0","from":"old","grammar":1}\n');
      writeFileSync(join(rendererRoot, 'empty.bunfig.toml'), '');
      mkdirSync(join(rendererRoot, 'src/rules'), { recursive: true });
      writeFileSync(join(rendererRoot, 'src/rules/host_map_main.ts'), '// the flat copy\n');
      const identities = `${JSON.stringify({ test: uid })}\n`;
      writeFileSync(join(rendererRoot, 'identities.json'), identities);
      // …and a temp an old install killed mid-file left beside its file (review v2 #2).
      writeFileSync(join(rendererRoot, `bun${TEMP_SUFFIX}`), 'an install killed mid-file');
      const io = hostIo(exec, { trustRoot: root });
      // The first apply rewrites identities.json (a sibling joined), beside the migration.
      const migrate = rendererActions();
      expect(migrate.some(a => a.op === 'write' && a.path === identitiesPath)).toBe(true);
      expect(apply(migrate, io).failure).toBeNull();
      expect(identitiesObserved()).toEqual(['file', expected]);
      const first = realpathSync(layout.host.mapRendererDir);
      expect(dirname(first)).toBe(rendererRoot);
      expect(readdirSync(rendererRoot).sort()).toEqual([basename(first), 'current', 'identities.json'].sort());
      // A write of identities.json in flight (its temp): never a leftover of the copy.
      writeFileSync(join(rendererRoot, `identities.json${TEMP_SUFFIX}`), 'a write in flight');
      expect(readFileSync(identitiesPath, 'utf8')).toBe(expected);
      expect(readFileSync(join(first, MAP_RENDERER_FILES[0]!), 'utf8')).toBe(`// ${MAP_RENDERER_FILES[0]}\n`);
      expect(rendererActions()).toEqual([]);
      // A NEWER revision (the serving one's VERSION says an older one) with other bytes, its install
      // stopped at the second file: `current` still names the previous version, every byte as it was.
      writeFileSync(source, '// the next revision\n');
      const older = JSON.parse(readFileSync(join(first, 'VERSION'), 'utf8')) as Record<string, unknown>;
      writeFileSync(join(first, 'VERSION'), `${JSON.stringify({ ...older, revision: MAP_RENDERER_REVISION - 1 })}\n`);
      const before = bytesOf(first);
      const own = observe().renderer?.ownDigest as string;
      const next = rendererActions();
      // The install, then (in the tail) the previous version's retirement.
      expect(next.map(a => [a.op, 'dir' in a ? a.dir : 'path' in a ? a.path : null, 'why' in a ? a.why : null])).toEqual([
        ['runtime-install', join(rendererRoot, own), 'newer'],
        ['remove-tree', first, null],
      ]);
      let copied = 0;
      const dying: ProvisionIo = {
        ...io,
        installFile(src, dst, mode, owner, group) {
          copied += 1;
          if (copied === 2) throw new Error('stopped here');
          return io.installFile?.(src, dst, mode, owner, group) ?? '';
        },
      };
      expect(apply(next, dying).ok).toBe(false);
      expect(realpathSync(layout.host.mapRendererDir)).toBe(first);
      expect(bytesOf(first)).toEqual(before);
      expect(existsSync(join(rendererRoot, own, 'VERSION'))).toBe(false);
      // The next apply clears the half-made directory, switches, removes the previous version.
      expect(apply(rendererActions(), io).failure).toBeNull();
      expect(realpathSync(layout.host.mapRendererDir)).toBe(join(rendererRoot, own));
      expect(readdirSync(rendererRoot).sort()).toEqual([own, 'current', 'identities.json', `identities.json${TEMP_SUFFIX}`].sort());
      expect(readFileSync(identitiesPath, 'utf8')).toBe(expected);
      expect(rendererActions()).toEqual([]);
      expect(identitiesObserved()).toEqual(['file', expected]);
      // A `current` that is not root's switch (a real directory in its place): refused by name, never replaced.
      rmSync(layout.host.mapRendererDir);
      mkdirSync(layout.host.mapRendererDir);
      let refusal = '';
      try {
        plan(layout, observe(), undefined, renderers);
      } catch (error) {
        if (!(error instanceof PlanRefused)) throw error;
        refusal = error.reasons.join('\n');
      }
      expect(refusal).toContain(`root's host map renderer copy: its link '${layout.host.mapRendererDir}'`);
    } finally {
      // Whatever the gate left (review v2 #3): the closure's bytes back, no real directory as `current`.
      writeFileSync(source, `// ${MAP_RENDERER_FILES[0]}\n`);
      if (existsSync(layout.host.mapRendererDir) && !lstatSync(layout.host.mapRendererDir).isSymbolicLink()) rmSync(layout.host.mapRendererDir, { recursive: true });
    }
  });
});

// RDA-817: while the rollback of a write whose reload never came stands, the file on disk is not the loaded one.
describe('a second, different write over a file the server never loaded', () => {
  const FILES = { web: { path: INCLUDE, kind: 'web_include', unit: 'apache2' }, fpm: { path: POOL, kind: 'fpm_pool', unit: 'php8.2-fpm' } } as const;
  const UNLOADED = 'unloaded text\n';
  /** A converged site; then an apply wrote UNLOADED and stopped before the reload. `loaded` false: that write was the file's first. */
  function interrupted(kind: 'web' | 'fpm', loaded: boolean) {
    const host = siteHost();
    host.seedDir('/var/lib');
    expect(apply(plan(S, host.state()), host).failure).toBeNull();
    const { path, kind: label } = FILES[kind];
    const wanted = host.body(path) as string;
    const before = stamp(label, 'test', 'the text the server runs\n');
    host.seedFile(path, stamp(label, 'test', UNLOADED), 0o644);
    host.seedFile(`${path}${loaded ? BACKUP_SUFFIX : CREATED_SUFFIX}`, loaded ? before : '', loaded ? 0o644 : 0o600);
    const left = () => [BACKUP_SUFFIX, CREATED_SUFFIX].filter(suffix => host.entries.has(`${path}${suffix}`));
    return { host, path, wanted, before, left, retry: () => apply(plan(S, host.state()), host) };
  }
  const cases = (['web', 'fpm'] as const).flatMap(kind => [true, false].map(loaded => [kind, loaded] as const));

  test.each(cases)('%s, a loaded one before it: %p — a good reload leaves the new text and no rollback', (kind, loaded) => {
    const w = interrupted(kind, loaded);
    expect(w.retry().failure).toBeNull();
    expect([w.host.body(w.path), w.left()]).toEqual([w.wanted, []]);
    expect(plan(S, w.host.state())).toEqual([]);
  });

  test.each(cases)('%s, a loaded one before it: %p — a failed configtest, or a server that dies at the reload, goes back to what it ran', (kind, loaded) => {
    const refused = interrupted(kind, loaded);
    refused.host.configtestBreakers.push(refused.wanted);
    const dead = interrupted(kind, loaded);
    dead.host.reloadKills.add(FILES[kind].unit);
    for (const w of [refused, dead]) {
      expect(w.retry().ok).toBe(false);
      expect([w.host.body(w.path), w.left()]).toEqual([loaded ? w.before : undefined, []]);
    }
  });
});

/* ── API v2 leaves the state root (owner decision 2026-12-23, item 15) ── */
describe('a host whose API v2 is still under the state root', () => {
  const LAYOUTS: Record<string, HostDeclaration> = { system: unixDeclaration(), 'site home': v2OnlySiteDeclaration() };
  const [OLDER, SERVED, CUT] = ['7.0.0_aaaaaaa', '7.0.1_bbbbbbb', '7.0.2_ccccccc'] as const;
  /** Not UTF-8: a decode anywhere on the way would change it. */
  const ENV = Uint8Array.from([...new TextEncoder().encode("DB_PASSWORD='s\\3$x"), 0xff, 0xfe, 0x0d, ...new TextEncoder().encode("'\n")]);
  type Era = 'beta.10' | 'links';
  const own = (host: FakeHost, path: string, uid: number, mode?: number) => Object.assign(host.entries.get(path) as object, { uid, gid: uid }, mode === undefined ? {} : { mode });
  const agentDir = (host: FakeHost, path: string) => {
    host.seedDir(path);
    own(host, path, 990);
  };
  const agentFile = (host: FakeHost, path: string, body: string) => host.seedFile(path, body, 0o644, 990, 990);

  function world(name: string, era: Era) {
    const layout = derive(LAYOUTS[name] as HostDeclaration);
    const host = new FakeHost(layout);
    host.units.set(layout.web.unit, { ...host.units.get(layout.web.unit), enabled: true, active: true } as never);
    expect(apply(plan(layout, host.state()), host).failure).toBeNull();
    const now = layout.state.apis.v2;
    const old = join(layout.state.publicationApi, 'v2');
    const place = (path: string) => path.replace(now.root, old);
    const before: AgentLayout = {
      ...layout,
      state: { ...layout.state, apis: { ...layout.state.apis, v2: { root: old, releases: place(now.releases), shared: join(old, 'shared'), staging: place(now.staging), links: place(now.links), current: era === 'links' ? place(now.current) : join(old, 'current'), scratch: place(now.scratch) } } },
    };
    for (const path of [...host.entries.keys()]) if (path === now.root || path.startsWith(`${now.root}/`)) host.entries.delete(path);
    for (const path of [old, `${old}/releases`, `${old}/staging`, `${old}/links`]) agentDir(host, path);
    host.seedDir(`${old}/shared`);
    own(host, `${old}/shared`, 0, 0o711);
    host.seedFile(`${old}/shared/v2.env`, 'x', 0o640, 0, 991);
    (host.entries.get(`${old}/shared/v2.env`) as { bytes?: Uint8Array }).bytes = ENV;
    for (const id of [OLDER, SERVED, CUT]) {
      agentDir(host, `${old}/releases/${id}`);
      agentDir(host, `${old}/releases/${id}/src`);
      agentFile(host, `${old}/releases/${id}/src/index.ts`, `release ${id}`);
      if (id !== CUT) agentFile(host, `${old}/releases/${id}/${RELEASE_RECORD}`, 'sha');
    }
    const link = era === 'links' ? `../releases/${SERVED}` : `releases/${SERVED}`;
    host.entries.set(before.state.apis.v2.current, { type: 'symlink', uid: 990, gid: 990, mode: 0o777, body: '', link, target: `${old}/releases/${SERVED}` });
    for (const renderer of RENDERERS) {
      if (!['unit_v2', 'v2_scratch_unit', 'unit_agent', 'env'].includes(renderer.kind)) continue;
      for (const a of renderer.render(before, PENDING_FACTS)) host.seedFile(a.path, a.body, a.mode);
    }
    host.units.set(layout.v2.unit, { ...host.units.get(layout.v2.unit), enabled: true, active: true } as never);
    const unit = () => host.body(layout.v2UnitPath) as string;
    return { layout, host, old, now, unit, env: join(layout.instanceDir, 'v2.env') };
  }
  type OldWorld = ReturnType<typeof world>;

  /** What v2 would run if systemd started it with `unit` now: the release's code and the environment's bytes. */
  function serves({ host }: OldWorld, unit: string): { code: string | undefined; env: Uint8Array | undefined } {
    const value = (key: string) => new RegExp(`^${key}=(.*)$`, 'm').exec(unit)?.[1] as string;
    const release = host.entries.get(value('WorkingDirectory'))?.target;
    return { code: host.body(`${release}/src/index.ts`) ?? undefined, env: host.entries.get(value('EnvironmentFile'))?.bytes };
  }
  const RUNNING = { code: `release ${SERVED}`, env: ENV };
  const cases = Object.keys(LAYOUTS).flatMap(name => (['beta.10', 'links'] as const).map(era => [name, era] as const));

  test.each(cases)('%s layout, %s links: one apply moves code and v2.env, the old tree goes, a second plans nothing', (name, era) => {
    const w = world(name, era);
    expect(serves(w, w.unit())).toEqual(RUNNING);
    expect(apply(plan(w.layout, w.host.state()), w.host).failure).toBeNull();
    expect(serves(w, w.unit())).toEqual(RUNNING);
    expect(w.host.entries.get(w.env)).toMatchObject({ uid: 0, gid: 0, mode: 0o600, bytes: ENV });
    expect(w.unit()).not.toContain(w.old);
    expect([...w.host.entries.keys()].filter(path => path.startsWith(w.old))).toEqual([]);
    // Every whole release is still there to roll back to; one a push never finished is not.
    expect([OLDER, SERVED, CUT].filter(id => w.host.entries.has(`${w.now.releases}/${id}`))).toEqual([OLDER, SERVED]);
    expect(plan(w.layout, w.host.state())).toEqual([]);
  });

  const planOf = ({ layout, host }: OldWorld): Action[] => plan(layout, host.state(), renderFacts(layout, path => host.body(path) ?? null));

  /** `provision apply` as the command runs it (cli.ts run(): the plan in its two steps), over this world. */
  function applyByCli(w: OldWorld, name: string): { code: number; out: string[] } {
    const lines: string[] = [];
    const code = runApply(LAYOUTS[name] as HostDeclaration, w.host, () => w.host.state(), { say: line => lines.push(line) });
    return { code, out: lines };
  }

  test.each(cases)('%s layout, %s links: the command runs the actions in the plan’s own order (RDA-619)', (name, era) => {
    const w = world(name, era);
    const planned = planOf(w).map(describeAction);
    const { code, out } = applyByCli(w, name);
    expect(code, out.join('\n')).toBe(EXIT.OK);
    expect(out.filter(line => line.startsWith('[done] ')).map(line => line.slice('[done] '.length))).toEqual(planned);
  });

  // Killed at the n-th change it makes to the host, by the command itself: a list this gate cut by hand
  // was once in an order no host executes (RDA-619).
  test.each(cases)('%s layout, %s links: stopped ANYWHERE, v2 can start (loaded and on-disk unit) and the next apply finishes', (name, era) => {
    for (let n = 0, stopped = true; stopped; n += 1) {
      const w = world(name, era);
      const loadedBefore = w.unit();
      const envBefore = w.host.body(w.layout.envFile);
      const [record, start] = [w.host.calls.push.bind(w.host.calls), w.host.mutations];
      stopped = false;
      const calls = w.host.calls.length;
      w.host.calls.push = (...made: string[]) => {
        stopped ||= w.host.mutations - start >= n;
        if (stopped) throw new Error('killed here');
        return record(...made);
      };
      const { code } = applyByCli(w, name);
      w.host.calls.push = record;
      expect(code).toBe(stopped ? EXIT.FAILED : EXIT.OK);
      const done = w.host.calls.slice(calls);
      const at = `after ${n} changes (${done.at(-1)})`;
      const loaded = done.includes('daemon-reload') ? w.unit() : loadedBefore;
      expect(serves(w, loaded), at).toEqual(RUNNING);
      expect(serves(w, w.unit()), at).toEqual(RUNNING);
      // An older agent stops on a key it does not know: its new environment comes after the move too.
      if (w.host.body(w.layout.envFile) !== envBefore) expect(w.host.entries.has(w.now.current), at).toBe(true);
      expect(applyByCli(w, name).code, at).toBe(EXIT.OK);
      expect(serves(w, w.unit()), at).toEqual(RUNNING);
      expect(planOf(w), at).toEqual([]);
    }
  });

  test('two different v2.env files: refused with both paths, neither touched, never shown', () => {
    const w = world('site home', 'beta.10');
    w.host.seedFile(w.env, 'DB_PASSWORD=other\n', 0o600);
    const size = w.host.entries.size;
    let text = '';
    try {
      plan(w.layout, w.host.state());
    } catch (error) {
      text = (error as PlanRefused).message;
    }
    expect(text).toContain('two different environment files');
    for (const path of [w.env, `${w.old}/shared/v2.env`]) expect(text).toContain(path);
    expect(text).not.toContain('other');
    expect(w.host.entries.size).toBe(size);
  });

  test('a release being switched: refused, nothing moves', () => {
    const w = world('site home', 'links');
    w.host.seedFile(`${w.old}/links/${PROMOTION_RECORD}`, '{}', 0o644, 990, 990);
    expect(() => plan(w.layout, w.host.state())).toThrow(PlanRefused);
  });

  test('v2 stopped, or a file nobody of ours put there: carried, and the old tree is kept and said', () => {
    const stopped = world('site home', 'beta.10');
    stopped.host.units.set(stopped.layout.v2.unit, { ...stopped.host.units.get(stopped.layout.v2.unit), active: false } as never);
    const mine = world('site home', 'beta.10');
    mine.host.seedFile(`${mine.old}/shared/notes.txt`, 'operator', 0o600);
    for (const [w, why] of [[stopped, 'is not running'], [mine, 'notes.txt']] as const) {
      expect(planReport(w.layout, w.host.state()).facts.join('\n')).toContain(why);
      expect(apply(plan(w.layout, w.host.state()), w.host).failure).toBeNull();
      expect(serves(w, w.unit())).toEqual(RUNNING);
      expect(w.host.entries.get(`${w.old}/shared/v2.env`)?.bytes).toEqual(ENV);
      expect(plan(w.layout, w.host.state())).toEqual([]);
    }
  });

  const LATE = '7.0.3_ddddddd';
  /** The old agent installs LATE at `mtime`; recorded, not switched to yet. */
  function lateRelease(w: OldWorld, mtime: number): void {
    agentDir(w.host, `${w.old}/releases/${LATE}`);
    agentDir(w.host, `${w.old}/releases/${LATE}/src`);
    agentFile(w.host, `${w.old}/releases/${LATE}/src/index.ts`, `release ${LATE}`);
    agentFile(w.host, `${w.old}/releases/${LATE}/${RELEASE_RECORD}`, 'sha');
    Object.assign(w.host.entries.get(`${w.old}/releases/${LATE}`) as object, { mtime });
  }
  /** The old agent switches the old tree's `current` (a push, or a rollback) at `mtime`. */
  function oldSwitch(w: OldWorld, id: string, mtime: number): void {
    Object.assign(w.host.entries.get(`${w.old}/links/current`) as object, { link: `../releases/${id}`, target: `${w.old}/releases/${id}`, mtime });
  }

  // RDA-784: until v2 runs from the new place, what the old agent switched to last is what v2 must serve.
  test.each([['a push', LATE], ['a rollback', OLDER]] as const)('%s taken by the old agent while the apply runs: it stops, and the next one serves it', (_what, id) => {
    const w = world('system', 'links');
    const actions = plan(w.layout, w.host.state());
    if (id === LATE) lateRelease(w, 2);
    oldSwitch(w, id, 3);
    const loaded = w.unit();
    expect(apply(actions, w.host).failure?.detail ?? '').toContain('run provision apply again');
    expect(serves(w, loaded).code).toBe(`release ${id}`);
    expect(apply(plan(w.layout, w.host.state()), w.host).failure).toBeNull();
    expect(serves(w, w.unit()).code).toBe(`release ${id}`);
    expect(w.host.entries.has(w.old)).toBe(false);
  });

  test.each([['a push', LATE], ['a rollback', OLDER]] as const)('%s taken by the old agent after an apply that stopped once `current` was carried: the next one serves it, v2 restarted', (_what, id) => {
    const w = world('system', 'links');
    oldSwitch(w, SERVED, 1);
    expect(apply(plan(w.layout, w.host.state()).filter(isFilesystemAction), w.host).failure).toBeNull();
    expect(w.host.entries.get(w.now.current)?.link).toBe(`../releases/${SERVED}`);
    if (id === LATE) lateRelease(w, 2);
    oldSwitch(w, id, 3);
    const next = plan(w.layout, w.host.state());
    expect(next).toContainEqual({ op: 'restart', unit: w.layout.v2.unit });
    expect(apply(next, w.host).failure).toBeNull();
    expect(serves(w, w.unit()).code).toBe(`release ${id}`);
    expect(w.host.entries.has(w.old)).toBe(false);
    expect(plan(w.layout, w.host.state())).toEqual([]);
  });

  // RDA-799: the kept old tree is no source of releases once the new agent decides what is retained.
  test('a release the new agent pruned is not carried back from an old tree that is kept', () => {
    const w = world('system', 'links');
    oldSwitch(w, SERVED, 1);
    w.host.seedFile(`${w.old}/shared/notes.txt`, 'operator', 0o600);
    expect(apply(plan(w.layout, w.host.state()), w.host).failure).toBeNull();
    for (const path of [...w.host.entries.keys()]) if (path.startsWith(`${w.now.releases}/${OLDER}`)) w.host.entries.delete(path);
    expect(plan(w.layout, w.host.state())).toEqual([]);
    w.host.entries.delete(`${w.old}/shared/notes.txt`);
    expect(apply(plan(w.layout, w.host.state()), w.host).failure).toBeNull(); // nor does it hold the old tree back
    expect(w.host.entries.has(w.old)).toBe(false);
  });

  test('a release pushed to the old agent after the plan was made is not deleted: the old tree stays, the next apply carries it', () => {
    const w = world('system', 'links');
    const actions = plan(w.layout, w.host.state());
    lateRelease(w, 2);
    expect(apply(actions, w.host).failure).not.toBeNull();
    expect(w.host.entries.has(`${w.old}/releases/${LATE}`)).toBe(true);
    expect(apply(plan(w.layout, w.host.state()), w.host).failure).toBeNull();
    expect(w.host.entries.has(`${w.now.releases}/${LATE}`)).toBe(true);
    expect(w.host.entries.has(w.old)).toBe(false);
  });

  test('the names the move goes by are the agent’s own', () => {
    expect([MOVED_RELEASE_ID.source, RELEASE_RECORD]).toEqual([RELEASE_ID.source, BUNDLE_SHA_FILE]);
  });
});

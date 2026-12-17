/**
 * The REAL filesystem doors (hostIo + observeHost) through a full plan → apply → observe →
 * plan cycle, unprivileged, inside a scratch root under .test-tmp/ that is the trust root
 * (the ancestry ABOVE it — the developer's checkout — is not the provisioner's to judge).
 * Every account resolves to the running user, so "root-owned" = owned by this uid and
 * fchown is a no-op the kernel allows; units and commands are stubbed — no systemctl, no
 * sudo. Then:
 *   - the AGENT'S OWN boot preflight accepts the provisioned tree (one ownership rule, two
 *     readers: STATE_TREE_OWNERSHIP);
 *   - a symlink planted between plan and apply — at the leaf, and at the parent — makes
 *     apply refuse, and the link's target keeps its mode;
 *   - the append-only seal goes through the stub (an unprivileged gate cannot set
 *     FS_APPEND_FL); observeHost's probe is paired with it, and the real door refuses a link.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ProvisionExec } from '../src/exec';
import { bootPreflight } from '../src/instance/roots';
import { AUDIT_ROTATOR_FILES } from '../src/provision/audit_rotator';
import type { ApplyReport, ProvisionIo } from '../src/provision/apply';
import { apply, hostIo, observeHost } from '../src/provision/apply';
import { parseStamp } from '../src/provision/hash';
import type { AgentLayout } from '../src/provision/layout';
import { INSTANCE_MARKER, WEB_CONFIGTEST_CANDIDATES, derive } from '../src/provision/layout';
import type { Action, PinExpectation, RuntimeInstallAction } from '../src/provision/plan';
import { RENDERERS, plan as planWith } from '../src/provision/plan';
import type { Renderer } from '../src/provision/render/types';
import { recordPath } from '../src/provision/retire';
import { PENDING_FACTS } from '../src/provision/render/types';
import { sudoersRenderer } from '../src/provision/render/sudoers';
import { unixDeclaration } from './fixtures/provision_declaration';
import { FakeHost } from './support/provision_fake_host';
import { scratchPath } from './fixtures/instance';

const uid = process.getuid?.() ?? 0;
const gid = process.getgid?.() ?? 0;
const ok = { code: 0, stdout: '', stderr: '' };
const OWN_PRIMARY_GID = 0x7ffffffe;
/** What the stub's `chattr +a` sealed; the paired probe reports exactly these. */
const sealed = new Set<string>();

/** Stateful units: once Task 9's units are rendered, a second plan must see the first apply's enable/start. */
const units = new Map<string, { enabled: boolean; active: boolean }>();
const unitOf = (unit: string) => units.get(unit) ?? { enabled: false, active: false };

const stubExec: ProvisionExec = {
  userId: () => uid,
  groupId: () => gid,
  // Every group name resolves to this process's gid, so each account's OWN primary group must be
  // another (unused) gid: one the engine group could equal is plan's engine_group refusal.
  userGroups: () => ({ primary: OWN_PRIMARY_GID, all: [OWN_PRIMARY_GID] }),
  unitState: unit => unitOf(unit),
  daemonReload: () => ok,
  enableUnit: unit => {
    units.set(unit, { ...unitOf(unit), enabled: true });
    return ok;
  },
  startUnit: unit => {
    units.set(unit, { ...unitOf(unit), active: true });
    return ok;
  },
  restartUnit: () => ok,
  reloadUnit: () => ok,
  webConfigtest: () => ok,
  visudoCheck: () => ok,
  visudoCheckPolicy: () => ok,
  appendOnly: file => {
    sealed.add(file);
    return ok;
  },
  // spec §2.4's read-only additions: this unix/apache declaration has no site, no nginx map and no
  // SELinux (getenforce absent = 127), so observeHost only asks the systemd version.
  fpmConfigtest: () => ok,
  apacheIncludes: () => ok,
  nginxDump: () => ok,
  selinuxMode: () => ({ code: 127, stdout: '', stderr: 'getenforce: not found' }),
  semanageLocal: () => ok,
  semanageImport: () => ok,
  restorecon: () => ok,
  getsebool: () => ok,
  systemdVersion: () => ({ code: 0, stdout: 'systemd 252 (252.33-1)\n', stderr: '' }),
  semanagePortList: () => ok,
  selinuxLabel: () => ok,
  semoduleList: () => ok,
  semoduleExtract: () => ({ result: ok, text: null }),
  semoduleInstall: () => ok,
  semoduleRemove: () => ok,
  scratchInstances: () => ok,
  clearScratchInstance: () => ok,
  v2SocketGroupCreate: () => ok,
  v2SocketGroupJoin: () => ok,
  // The real door's checks (exec.ts removeTree), then the removal itself: BSD rm has no --one-file-system.
  removeTree: path => {
    const stats = lstatSync(path);
    if (!stats.isDirectory() || stats.uid !== uid || (stats.mode & 0o7777) !== 0o700 || !path.endsWith('.dedalo-provision.retired')) {
      return { code: 1, stdout: '', stderr: `refused ${path}` };
    }
    rmSync(path, { recursive: true });
    return ok;
  },
};
const appendOnlyProbe = (path: string): string => (sealed.has(path) ? 'append_only' : 'writable');

let SCRATCH = '';
let layout: AgentLayout;

/** Every directory under `dir` to 0755: the scratch tree must not inherit a group-writable umask. */
function chmodTree(dir: string): void {
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) chmodTree(join(dir, entry.name));
  }
}

/**
 * The configtest binary is pointed into the scratch tree (below), but the real sudoers renderer
 * grants ONLY the canonical path: this gate substitutes it with one rendering the canonical
 * layout's grant, so the production guard is not loosened for a test.
 */
const SCRATCH_RENDERERS: readonly Renderer[] = RENDERERS.map(renderer =>
  renderer.kind !== 'sudoers'
    ? renderer
    : {
        kind: 'sudoers',
        render: (l, facts) =>
          sudoersRenderer.render({ ...l, web: { ...l.web, configtestBin: l.envVars.WEB_CONFIGTEST_BIN ?? '' } }, facts),
      },
);
const plan = (l: AgentLayout, host: ReturnType<typeof observeHost>): Action[] => planWith(l, host, PENDING_FACTS, SCRATCH_RENDERERS);
const observe = () => observeHost(layout, stubExec, { trustRoot: SCRATCH, appendOnlyProbe, renderers: SCRATCH_RENDERERS });
const io = () => hostIo(stubExec, { trustRoot: SCRATCH });

beforeAll(() => {
  const scratch = scratchPath('provision_host_io');
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  SCRATCH = realpathSync(scratch);
  writeFileSync(join(SCRATCH, INSTANCE_MARKER), 'test\n');
  for (const dir of ['etc', 'etc/systemd/system', 'etc/sudoers.d', 'etc/polkit-1/rules.d', 'srv', 'bin', 'opt/host_agent/src']) {
    mkdirSync(join(SCRATCH, dir), { recursive: true });
  }
  chmodTree(SCRATCH);
  for (const bin of ['apachectl', 'php', 'bun']) {
    writeFileSync(join(SCRATCH, 'bin', bin), '');
    chmodSync(join(SCRATCH, 'bin', bin), 0o755);
  }
  writeFileSync(join(SCRATCH, 'opt/host_agent/src/index.ts'), '');
  chmodSync(join(SCRATCH, 'opt/host_agent/src/index.ts'), 0o644);
  // …and its manifest (RCZ-057): root's agent runtime copy is package.json + src/ + the production
  // dependencies it names (none here: a node_modules/ the gates below plant and remove is not one).
  writeFileSync(join(SCRATCH, 'opt/host_agent/package.json'), '{"dependencies":{}}\n');
  // A real agent_dir holds the audit rotator's closure (RCY-100): root copies it from there.
  const packageRoot = join(import.meta.dir, '..');
  for (const rel of AUDIT_ROTATOR_FILES) {
    const target = join(SCRATCH, 'opt/host_agent', rel);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(packageRoot, rel), target);
    chmodSync(target, 0o644);
  }
  chmodTree(join(SCRATCH, 'opt/host_agent'));
  const derived = derive({
    ...unixDeclaration(),
    agent_dir: join(SCRATCH, 'opt/host_agent'),
    state_root: join(SCRATCH, 'srv/pub'),
    media: { mode: 'copy', root: join(SCRATCH, 'srv/media') },
    php_bin: join(SCRATCH, 'bin/php'),
    bun_bin: join(SCRATCH, 'bin/bun'),
    paths: {
      config_base: join(SCRATCH, 'etc/dedalo_publication_host'),
      unit_dir: join(SCRATCH, 'etc/systemd/system'),
      sudoers_dir: join(SCRATCH, 'etc/sudoers.d'),
      polkit_rules_dir: join(SCRATCH, 'etc/polkit-1/rules.d'),
      // The host-wide base (spec S11) — every plan creates it and its locks: inside the trust root.
      host_base: join(SCRATCH, 'var/lib/dedalo_publication_host/_host'),
    },
  });
  // The configtest binary is derived (/usr/sbin/...), the one host fact a scratch tree cannot
  // own; it alone is pointed into the scratch tree.
  layout = { ...derived, web: { ...derived.web, configtestBin: join(SCRATCH, 'bin/apachectl') } };
  // …which the real sudoers renderer refuses: the scratch gate's renderers stand in (above).
  expect(() => sudoersRenderer.render(layout, PENDING_FACTS)).toThrow(/is not one of \/usr\/sbin\/apache2ctl, \/usr\/sbin\/apachectl/);
  expect(WEB_CONFIGTEST_CANDIDATES.apache).toContain(derived.web.configtestBin);
});

afterAll(() => {
  rmSync(SCRATCH, { recursive: true, force: true });
});

describe('hostIo + observeHost on a real tree', () => {
  test('a symlinked runtime is observed with its resolved target (the refusal names what to declare)', () => {
    const real = join(SCRATCH, 'bin/php');
    const link = join(SCRATCH, 'bin/php-link');
    const dangling = join(SCRATCH, 'bin/bun-dangling');
    symlinkSync(real, link);
    symlinkSync(join(SCRATCH, 'bin/absent'), dangling);
    try {
      const state = observeHost({ ...layout, v1: { ...layout.v1!, phpBin: link }, bunBin: dangling }, stubExec, {
        trustRoot: SCRATCH,
        appendOnlyProbe,
        renderers: SCRATCH_RENDERERS,
      });
      expect(state.paths.get(link)).toMatchObject({ type: 'symlink', target: realpathSync(real) });
      expect(state.paths.get(dangling)?.type).toBe('symlink');
      expect(state.paths.get(dangling)?.target).toBeUndefined();
      expect(state.paths.get(real)?.target).toBeUndefined();
    } finally {
      rmSync(link);
      rmSync(dangling);
    }
  });

  test('converges, then observes itself as converged', () => {
    expect(readFileSync(join(SCRATCH, INSTANCE_MARKER), 'utf8')).toBe('test\n');
    const first = plan(layout, observe());
    expect(first.length).toBeGreaterThan(0);
    const report = apply(first, io());
    expect(report.failure).toBeNull();
    expect(plan(layout, observe())).toEqual([]);
  });

  // review of 3b21825d40 (S2): the audit rotator's copy is identified by its closure AND the
  // instance's Bun — a Bun-only upgrade (closure unchanged) must reinstall root's copied Bun.
  test("the audit rotator's identity covers bun_bin: new Bun bytes, same closure → another digest → plan reinstalls", () => {
    const bun = join(SCRATCH, 'bin/bun');
    const before = observe().auditRotator?.ownDigest;
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(plan(layout, observe()).filter(a => a.op === 'renderer-install')).toEqual([]);
    try {
      writeFileSync(bun, 'a newer bun');
      const after = observe();
      expect(after.auditRotator?.ownDigest).not.toBe(before);
      const install = plan(layout, after).filter(a => a.op === 'renderer-install' || a.op === 'runtime-install');
      // Both root copies hold the Bun: the rotator's and the agent runtime's (RCZ-057), each replaced —
      // the runtime's as a new version directory beside the one serving (finding 7).
      expect(install.map(a => [(a as { dir: string }).dir, (a as { why: string }).why])).toEqual([
        [layout.auditRotatorDir, 'digest'],
        [join(layout.agentRuntimeRoot, after.agentRuntime?.ownDigest as string), 'digest'],
      ]);
      expect(after.agentRuntime?.bunCurrent).toBe(false);
    } finally {
      writeFileSync(bun, '');
    }
    expect(observe().auditRotator?.ownDigest).toBe(before);
  });

  /**
   * Puts agent_dir's code back and the runtime copy with it — in a `finally` (review round 3 #5): a red
   * leg must never leave `current` naming another digest, or every later empty-plan gate goes red too.
   */
  const lstatExists = (path: string): boolean => {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  };
  const restoreAgentCode = (entry: string, code: string): ApplyReport => {
    writeFileSync(entry, code);
    return apply(plan(layout, observe()), io());
  };

  // Review finding 7: root's agent runtime copy is switched WHOLE. An apply that stops half-way
  // through a new version — here the io dies at the version's second file, as a killed process
  // stops: no code after that point runs — leaves `current` naming the previous version, every byte
  // of it as it was, and the half-made directory never named. The next apply clears it, switches,
  // and only after the restarts removes the previous version.
  test('an apply stopped mid-install leaves the previous agent runtime serving, whole; the next one switches, then clears', () => {
    const link = layout.agentRuntimeDir;
    const bytesOf = (dir: string): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const rel of readdirSync(dir, { recursive: true }) as string[]) {
        const path = join(dir, rel);
        if (lstatSync(path).isFile()) out[rel] = readFileSync(path, 'utf8');
      }
      return out;
    };
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    const serving = realpathSync(link);
    const before = bytesOf(serving);
    expect(Object.keys(before)).toEqual(expect.arrayContaining(['VERSION', 'bun', 'src/index.ts', 'package.json']));
    const entry = join(layout.agentDir, 'src/index.ts');
    const code = readFileSync(entry, 'utf8');
    let restored: ApplyReport | undefined;
    try {
      writeFileSync(entry, `${code}// the next version\n`);
      const first = plan(layout, observe());
      const install = first.find(a => a.op === 'runtime-install') as RuntimeInstallAction;
      expect(install).toMatchObject({ link, clear: false });
      expect(install.dir).not.toBe(serving);
      let copied = 0;
      const live = io();
      const dying: ProvisionIo = {
        ...live,
        installFile(src, dst, mode, owner, group) {
          if (dst.startsWith(`${install.dir}/`) && ++copied === 2) throw new Error('stopped here');
          return live.installFile?.(src, dst, mode, owner, group) ?? '';
        },
      };
      expect(apply(first, dying).ok).toBe(false);
      expect(realpathSync(link)).toBe(serving);
      expect(bytesOf(serving)).toEqual(before);
      expect(existsSync(install.dir)).toBe(true); // half-made, never named
      expect(existsSync(join(install.dir, 'VERSION'))).toBe(false);
      const second = plan(layout, observe());
      expect(second.find(a => a.op === 'runtime-install')).toMatchObject({ dir: install.dir, clear: true });
      // The previous version goes in the tail, after the restarts — never while it may still run.
      const ops = second.map(a => a.op);
      expect(ops.lastIndexOf('remove-tree')).toBeGreaterThan(ops.indexOf('restart'));
      expect(apply(second, io()).failure).toBeNull();
      expect(realpathSync(link)).toBe(install.dir);
      expect(readFileSync(join(link, 'src/index.ts'), 'utf8')).toBe(`${code}// the next version\n`);
      expect(readdirSync(layout.agentRuntimeRoot).sort()).toEqual([basename(install.dir), 'current'].sort());
      expect(plan(layout, observe())).toEqual([]);
    } finally {
      restored = restoreAgentCode(entry, code);
    }
    expect(restored?.failure).toBeNull();
    expect(plan(layout, observe())).toEqual([]);
  });

  // Final review #8/#9, on a real tree: interruptions at each of the install's steps — a copy stopped,
  // then the clear's `rm -rf` cut short (its retire temp left non-empty), then a copy stopped again —
  // and the next apply still converges. The clear renames onto that temp: the install finishes a
  // leftover there FIRST. Then the state the review names, built directly (a half-made version AND
  // its non-empty retire temp): one apply converges, the next plan is empty.
  test('interrupted twice and more (copy stopped, its clear\'s rm cut short, copy stopped): the next apply converges', () => {
    const entry = join(layout.agentDir, 'src/index.ts');
    const code = readFileSync(entry, 'utf8');
    const installOf = (): RuntimeInstallAction => plan(layout, observe()).find(a => a.op === 'runtime-install') as RuntimeInstallAction;
    const stopCopy = (dir: string): ProvisionIo => {
      const live = io();
      let copied = 0;
      return {
        ...live,
        installFile(src, dst, mode, owner, group) {
          if (dst.startsWith(`${dir}/`) && ++copied === 2) throw new Error('stopped here');
          return live.installFile?.(src, dst, mode, owner, group) ?? '';
        },
      };
    };
    // rm -rf cut short: one file gone, the tree left (non-empty), the step failed.
    const cutRm: ProvisionIo = {
      ...io(),
      exec: { ...stubExec, removeTree: path => (rmSync(join(path, 'package.json'), { force: true }), { code: 1, stdout: '', stderr: 'killed' }) },
    };
    let restored: ApplyReport | undefined;
    try {
      writeFileSync(entry, `${code}// interrupted twice\n`);
      const dir = installOf().dir;
      const temp = `${dir}.dedalo-provision.retired`;
      expect(apply(plan(layout, observe()), stopCopy(dir)).ok).toBe(false);
      expect(installOf()).toMatchObject({ clear: true, resumeRetired: false });
      expect(apply(plan(layout, observe()), cutRm).ok).toBe(false);
      expect(existsSync(dir)).toBe(false);
      expect(readdirSync(temp).length).toBeGreaterThan(0);
      expect(apply(plan(layout, observe()), stopCopy(dir)).ok).toBe(false);
      expect(apply(plan(layout, observe()), io()).failure).toBeNull();
      expect(realpathSync(layout.agentRuntimeDir)).toBe(dir);
      expect(plan(layout, observe())).toEqual([]);
      // The state itself: a half-made version of the digest installed now beside its non-empty retire temp.
      writeFileSync(entry, `${code}// the state the review names\n`);
      const next = installOf().dir;
      expect(apply(plan(layout, observe()), stopCopy(next)).ok).toBe(false);
      mkdirSync(`${next}.dedalo-provision.retired/src`, { recursive: true });
      writeFileSync(`${next}.dedalo-provision.retired/src/left.ts`, 'left\n');
      expect(installOf()).toMatchObject({ clear: true, resumeRetired: true });
      expect(apply(plan(layout, observe()), io()).failure).toBeNull();
      expect(realpathSync(layout.agentRuntimeDir)).toBe(next);
      expect(readdirSync(layout.agentRuntimeRoot).sort()).toEqual([basename(next), 'current'].sort());
      expect(plan(layout, observe())).toEqual([]);
    } finally {
      restored = restoreAgentCode(entry, code);
    }
    expect(restored?.failure).toBeNull();
    expect(plan(layout, observe())).toEqual([]);
  });

  // Review round 3 #0, the plan EXECUTED: an apply killed inside switchLink leaves the temp link
  // `current.dedalo-provision.tmp` beside `current`. Installing, the switch clears that name itself —
  // a removal planned after it would find it gone (ENOENT after the switch: no restart, no tail). Not
  // installing, it is removed. Both converge; the next plan is empty.
  test('a switch temp left by a killed apply: an install converges over it; with nothing to install it is removed', () => {
    const entry = join(layout.agentDir, 'src/index.ts');
    const code = readFileSync(entry, 'utf8');
    const temp = join(layout.agentRuntimeRoot, 'current.dedalo-provision.tmp');
    const serving = realpathSync(layout.agentRuntimeDir);
    let restored: ApplyReport | undefined;
    try {
      symlinkSync(basename(serving), temp);
      expect(apply(plan(layout, observe()), io()).failure).toBeNull();
      expect(lstatExists(temp)).toBe(false);
      expect(plan(layout, observe())).toEqual([]);
      symlinkSync(basename(serving), temp);
      writeFileSync(entry, `${code}// over a switch temp\n`);
      const report = apply(plan(layout, observe()), io());
      expect(report.failure).toBeNull();
      expect(realpathSync(layout.agentRuntimeDir)).not.toBe(serving);
      expect(lstatExists(temp)).toBe(false);
      expect(plan(layout, observe())).toEqual([]);
    } finally {
      rmSync(temp, { force: true });
      restored = restoreAgentCode(entry, code);
    }
    expect(restored?.failure).toBeNull();
    expect(plan(layout, observe())).toEqual([]);
  });

  // Review round 3 #4: the version directory is named by the digest the plan judged; the bytes copied
  // are hashed as they are written and must make that digest before VERSION and the switch. agent_dir
  // changed between plan and apply: refused, `current` still names the previous version, the directory
  // never named; the next apply copies what agent_dir holds now.
  test('agent_dir changed between plan and apply: the copy does not make its digest — refused before VERSION and the switch', () => {
    const entry = join(layout.agentDir, 'src/index.ts');
    const code = readFileSync(entry, 'utf8');
    const serving = realpathSync(layout.agentRuntimeDir);
    let restored: ApplyReport | undefined;
    try {
      writeFileSync(entry, `${code}// judged\n`);
      const judged = plan(layout, observe());
      const dir = (judged.find(a => a.op === 'runtime-install') as RuntimeInstallAction).dir;
      writeFileSync(entry, `${code}// changed after the plan\n`);
      const report = apply(judged, io());
      expect(report.ok).toBe(false);
      expect(report.failure?.detail).toContain(`does not hold the digest it is named by`);
      expect(realpathSync(layout.agentRuntimeDir)).toBe(serving);
      expect(existsSync(join(dir, 'VERSION'))).toBe(false);
      expect(apply(plan(layout, observe()), io()).failure).toBeNull();
      expect(readFileSync(join(layout.agentRuntimeDir, 'src/index.ts'), 'utf8')).toBe(`${code}// changed after the plan\n`);
      expect(existsSync(dir)).toBe(false);
      expect(plan(layout, observe())).toEqual([]);
    } finally {
      restored = restoreAgentCode(entry, code);
    }
    expect(restored?.failure).toBeNull();
    expect(plan(layout, observe())).toEqual([]);
  });

  // Review round 3 #4, the renderer class (owner ruling: same check): `renderer-install` copies IN
  // PLACE, so the sources are hashed BEFORE the first byte is copied — agent_dir (or bun_bin, part of
  // the audit rotator's identity) changed after the plan: refused, nothing copied, the previous copy
  // keeps serving byte-for-byte and its VERSION unchanged. The next apply copies what agent_dir holds.
  test("the audit rotator's copy: agent_dir or bun_bin changed after the plan — refused before any byte is copied", () => {
    const rel = AUDIT_ROTATOR_FILES[0] as string;
    const source = join(layout.agentDir, rel);
    const bun = join(SCRATCH, 'bin/bun');
    const original = readFileSync(source, 'utf8');
    const copy = join(layout.auditRotatorDir, rel);
    const version = join(layout.auditRotatorDir, 'VERSION');
    const served = { copy: readFileSync(copy, 'utf8'), bun: readFileSync(join(layout.auditRotatorDir, 'bun'), 'utf8'), version: readFileSync(version, 'utf8') };
    const rotatorInstall = () => plan(layout, observe()).filter(a => a.op === 'renderer-install' && a.dir === layout.auditRotatorDir);
    let restored: ApplyReport | undefined;
    try {
      for (const [what, change] of [
        ['agent_dir', () => writeFileSync(source, `${original}// changed after the plan\n`)],
        ['bun_bin', () => writeFileSync(bun, 'another bun after the plan')],
      ] as const) {
        writeFileSync(source, `${original}// judged\n`);
        const judged = rotatorInstall();
        expect(judged.length).toBe(1);
        change();
        const report = apply(judged, io());
        expect([what, report.failure?.detail]).toEqual([what, expect.stringContaining('apply: the audit rotator in agent_dir no longer makes the digest the plan judged')]);
        expect(readFileSync(copy, 'utf8')).toBe(served.copy);
        expect(readFileSync(join(layout.auditRotatorDir, 'bun'), 'utf8')).toBe(served.bun);
        expect(readFileSync(version, 'utf8')).toBe(served.version);
        writeFileSync(bun, '');
      }
      expect(apply(rotatorInstall(), io()).failure).toBeNull();
      expect(readFileSync(copy, 'utf8')).toBe(`${original}// judged\n`);
    } finally {
      writeFileSync(bun, '');
      restored = restoreAgentCode(source, original);
    }
    expect(restored?.failure).toBeNull();
    expect(plan(layout, observe())).toEqual([]);
  });

  // The one switch door (finding 7): a name beside the link only; an existing link replaced by rename
  // (never a moment without one), no temp left; a rename that fails (a real directory in the way)
  // removes its temp and says so.
  test('switchLink: a name beside it only; replaced by rename, no temp left; a failed rename leaves nothing of its own', () => {
    const dir = join(SCRATCH, 'switch');
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    const link = join(dir, 'current');
    try {
      for (const bad of ['a/b', '../x', '.hidden', '']) expect(() => io().switchLink?.(link, bad, uid, gid)).toThrow(/a name beside it only/);
      io().switchLink?.(link, 'one', uid, gid);
      io().switchLink?.(link, 'two', uid, gid);
      expect(readlinkSync(link)).toBe('two');
      expect(readdirSync(dir)).toEqual(['current']);
      rmSync(link);
      mkdirSync(link);
      expect(() => io().switchLink?.(link, 'three', uid, gid)).toThrow();
      expect(readdirSync(dir)).toEqual(['current']);
      expect(lstatSync(link).isDirectory()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('modes are what MODES says, not what the umask left', () => {
    expect(statSync(layout.credentialsDir).mode & 0o7777).toBe(0o700);
    expect(statSync(layout.serviceTokenPath).mode & 0o7777).toBe(0o600);
    expect(statSync(layout.envFile).mode & 0o7777).toBe(0o644);
    expect(statSync(layout.v1!.dirs.shared).mode & 0o7777).toBe(0o711);
    expect(statSync(layout.state.audit).mode & 0o7777).toBe(0o755);
    expect(statSync(layout.state.auditFile).mode & 0o7777).toBe(0o600);
    expect([...sealed]).toEqual([layout.state.auditFile]);
    expect(statSync(join(SCRATCH, 'srv/media')).mode & 0o7777).toBe(0o755);
  });

  test('the token is 43 base64url chars, the env file carries our stamp, the audit log is empty', () => {
    expect(readFileSync(layout.serviceTokenPath, 'utf8')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(parseStamp(readFileSync(layout.envFile, 'utf8'))?.kind).toBe('env');
    expect(readFileSync(layout.state.marker, 'utf8')).toBe('test\n');
    expect(readFileSync(layout.state.auditFile, 'utf8')).toBe('');
  });

  test("the agent's own boot preflight accepts the provisioned tree (one ownership rule, two readers)", () => {
    expect(() =>
      bootPreflight({ INSTANCE: 'test', STATE_ROOT: layout.state.root, NODE_ENV: 'test' }, { uid, rootUid: uid }),
    ).not.toThrow();
  });

  test('observeHost never reads the credential', () => {
    expect(observe().contents.has(layout.serviceTokenPath)).toBe(false);
  });

  test('observeHost sees a test scratch tree in agent_dir, and plan refuses it', () => {
    const scratchTree = join(layout.agentDir, '.test-tmp');
    mkdirSync(scratchTree);
    try {
      expect(() => plan(layout, observe())).toThrow(/test scratch tree/);
    } finally {
      rmSync(scratchTree, { recursive: true, force: true });
    }
    expect(plan(layout, observe())).toEqual([]);
  });

  test('observeHost sees a development dependency in agent_dir/node_modules (scoped too), and plan refuses it', () => {
    const modules = join(layout.agentDir, 'node_modules');
    mkdirSync(join(modules, 'zod'), { recursive: true });
    try {
      expect(plan(layout, observe())).toEqual([]); // a runtime dependency is expected there
      for (const name of ['typescript', '@types/bun']) {
        mkdirSync(join(modules, name), { recursive: true });
        try {
          expect(() => plan(layout, observe())).toThrow(/development dependencies/);
        } finally {
          rmSync(join(modules, name), { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(modules, { recursive: true, force: true });
    }
    expect(plan(layout, observe())).toEqual([]);
  });

  // RCZ-057 (owner ruling 2026-12-16): the agent runs root's copy, never agent_dir — a file of the
  // checkout the agent cannot read is no refusal any more (root reads it; it was one before).
  test("observeHost walks agent_dir's whole tree; a file the agent cannot read is no refusal (owner bits: every account is this uid)", () => {
    const tree = observe().agentTree;
    expect(tree.incomplete).toBeNull();
    expect(tree.paths[0]).toBe(layout.agentDir);
    expect(tree.paths).toContain(layout.agentEntry);
    const deep = join(layout.agentDir, 'node_modules', 'zod', 'index.js');
    mkdirSync(join(layout.agentDir, 'node_modules', 'zod'), { recursive: true });
    chmodTree(join(layout.agentDir, 'node_modules'));
    writeFileSync(deep, '');
    chmodSync(deep, 0o044); // group/other may read; the OWNER — this uid, every account here — may not
    try {
      expect(observe().agentTree.paths).toContain(deep);
      expect(plan(layout, observe())).toEqual([]);
    } finally {
      rmSync(join(layout.agentDir, 'node_modules'), { recursive: true, force: true });
    }
  });

  test('the walk never leaves the tree through a symlink, and past its cap it REFUSES', () => {
    const link = join(layout.agentDir, 'outside');
    symlinkSync(join(SCRATCH, 'srv'), link);
    try {
      const state = observe();
      expect(state.agentTree.paths).toContain(link);
      expect(state.paths.get(link)?.type).toBe('symlink');
      expect(state.agentTree.paths.some(path => path.startsWith(`${link}/`))).toBe(false);
      expect(plan(layout, state)).toEqual([]);
    } finally {
      unlinkSync(link);
    }
    const capped = observeHost(layout, stubExec, { trustRoot: SCRATCH, appendOnlyProbe, renderers: SCRATCH_RENDERERS, agentTreeCap: 2 });
    expect(capped.agentTree.incomplete).toBe('it holds more than 2 entries');
    expect(() => plan(layout, capped)).toThrow(/could not be walked whole \(it holds more than 2 entries\)/);
  });

  // Root lists anything, so as uid 0 the directory below IS listable and the branch cannot be built.
  test.if(uid !== 0)('a directory in agent_dir that readdir cannot list STOPS the walk and plan REFUSES (non-root only: root lists anything)', () => {
    const locked = join(layout.agentDir, 'locked');
    mkdirSync(join(locked, 'inner'), { recursive: true });
    chmodSync(locked, 0o000);
    try {
      const state = observe();
      expect(state.agentTree.incomplete).toBe(`'${locked}' could not be listed (EACCES)`);
      expect(state.agentTree.paths).toContain(locked);
      expect(() => plan(layout, state)).toThrow(
        `agent_dir '${layout.agentDir}' could not be walked whole ('${locked}' could not be listed (EACCES))`,
      );
    } finally {
      chmodSync(locked, 0o755);
      rmSync(locked, { recursive: true, force: true });
    }
  });

  test.if(uid !== 0)("FakeHost's walk (the plan gates' host) is EQUAL to walkAgentTree on the same real tree: order, links, cap, unlistable", () => {
    // One tree built twice: on disk, and as FakeHost entries. Same answer at every cap.
    const extra = join(layout.agentDir, 'node_modules');
    const outside = join(SCRATCH, 'walk_link_target');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'behind_the_link.js'), '');
    const spec: [string, 'dir' | 'file' | 'symlink'][] = [
      ['node_modules', 'dir'],
      ['node_modules/b', 'dir'],
      ['node_modules/b/index.js', 'file'],
      ['node_modules/a.js', 'file'],
      ['node_modules/link', 'symlink'],
      ['node_modules/c', 'dir'],
      ['node_modules/c/d', 'dir'],
      ['node_modules/c/d/e.js', 'file'],
    ];
    for (const [rel, type] of spec) {
      const path = join(layout.agentDir, rel);
      if (type === 'dir') mkdirSync(path, { recursive: true });
      else if (type === 'file') writeFileSync(path, '');
      else symlinkSync(outside, path);
    }
    chmodTree(extra);
    try {
      const fakeFor = () => {
        const fake = new FakeHost(layout);
        for (const path of [...fake.entries.keys()]) {
          if (path === layout.agentDir || path.startsWith(`${layout.agentDir}/`)) fake.entries.delete(path);
        }
        // Everything the namespace shows below agent_dir, from disk — INCLUDING what is reachable
        // through the link (as `<link>/<name>`), so a walk that entered links would list it.
        const real = (path: string): void => {
          const stats = lstatSync(path);
          const type = stats.isSymbolicLink() ? 'symlink' : stats.isDirectory() ? 'dir' : 'file';
          fake.entries.set(path, { type, uid: stats.uid, gid: stats.gid, mode: stats.mode & 0o7777, body: '' });
          if (type === 'dir' || (type === 'symlink' && statSync(path).isDirectory())) {
            for (const name of readdirSync(path)) real(join(path, name));
          }
        };
        real(layout.agentDir);
        return fake;
      };
      const full = observe().agentTree;
      for (const cap of [1, 2, 3, 5, 8, full.paths.length, full.paths.length + 1]) {
        const fake = fakeFor();
        fake.agentTreeCap = cap;
        const viaReal = observeHost(layout, stubExec, { trustRoot: SCRATCH, appendOnlyProbe, renderers: SCRATCH_RENDERERS, agentTreeCap: cap });
        expect(fake.state().agentTree).toEqual(viaReal.agentTree);
      }
      const fake = fakeFor();
      const lockedDir = join(extra, 'c');
      fake.unlistable.add(lockedDir);
      chmodSync(lockedDir, 0o000);
      try {
        expect(fake.state().agentTree).toEqual(observe().agentTree);
      } finally {
        chmodSync(lockedDir, 0o755);
      }
    } finally {
      rmSync(extra, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('observeHost asks the user database for each account (id -g / id -G)', () => {
    const groups = observe().accountGroups;
    expect([...groups.keys()].sort()).toEqual(['dedalo-api-v1', 'dedalo-api-v2', 'dedalo-pubhost']);
    expect(groups.get('dedalo-pubhost')).toEqual({ primary: OWN_PRIMARY_GID, all: [OWN_PRIMARY_GID] });
  });

  test('RCZ-059: with a media backend, observeHost resolves its account and group — plan never calls an installed backend missing', () => {
    const backend = {
      unit: 'dedalo-web@museo',
      user: 'dw_museo',
      group: 'ded_museo',
      port: 8081,
      config: join(SCRATCH, 'etc/apache2/dedalo/museo/backend.conf'),
      httpd: join(SCRATCH, 'bin/apachectl'),
      path: '/dedalo/media',
      rulesDir: join(SCRATCH, 'etc/apache2/dedalo/museo/publication'),
    };
    const withBackend = { ...layout, media: { ...layout.media, backend } } as AgentLayout;
    const asked: string[] = [];
    const state = observeHost(
      withBackend,
      { ...stubExec, userId: name => (asked.push(`u:${name}`), uid), groupId: name => (asked.push(`g:${name}`), gid) },
      { trustRoot: SCRATCH, appendOnlyProbe, renderers: SCRATCH_RENDERERS },
    );
    expect(asked).toContain('u:dw_museo');
    expect(asked).toContain('g:ded_museo');
    expect(state.users.get('dw_museo')).toBe(uid);
    expect(state.groups.get('ded_museo')).toBe(gid);
    let reasons: readonly string[] = [];
    try {
      plan(withBackend, state);
    } catch (error) {
      reasons = (error as { reasons?: readonly string[] }).reasons ?? [String(error)];
    }
    expect(reasons.filter(reason => /media\.backend\.(user|group)/.test(reason))).toEqual([]); // the account + group refusals (the scratch tree holds no backend.conf)
  });

  test("observeHost lists the v2 scratch template's instances (plan.ts scratch-clear); a failed listing is NOT observed, never 'none'", () => {
    const asked: string[] = [];
    const listing = [
      `${layout.v2.unit}-scratch@41234.service loaded failed failed scratch`,
      `${layout.v2.unit}-scratch@2.service loaded active running scratch`,
      'sshd.service loaded active running not ours',
    ].join('\n');
    const seen = (answer: { code: number; stdout: string; stderr: string }) =>
      observeHost(layout, { ...stubExec, scratchInstances: unit => (asked.push(unit), answer) }, { trustRoot: SCRATCH, appendOnlyProbe, renderers: SCRATCH_RENDERERS });
    expect(seen({ code: 0, stdout: listing, stderr: '' }).scratchInstances).toEqual([
      { unit: `${layout.v2.unit}-scratch@2.service`, slot: 2 },
      { unit: `${layout.v2.unit}-scratch@41234.service`, slot: null },
    ]);
    expect(asked).toEqual([layout.v2.unit]);
    expect('scratchInstances' in seen({ code: 1, stdout: '', stderr: 'Failed to connect to bus' })).toBe(false);
  });
});

describe('root never follows a link planted between plan and apply', () => {
  test('at the leaf: a symlink in place of releases/ — refused, the target keeps its mode', () => {
    const releases = layout.v1!.dirs.releases;
    chmodSync(releases, 0o700);
    const actions = plan(layout, observe());
    expect(actions).toEqual([{ op: 'chmod', path: releases, mode: 0o755 }]);

    const victim = join(SCRATCH, 'victim_file');
    writeFileSync(victim, 'secret');
    chmodSync(victim, 0o600);
    renameSync(releases, `${releases}.moved`);
    symlinkSync(victim, releases);
    try {
      const report = apply(actions, io());
      expect(report.ok).toBe(false);
      expect(report.failure?.detail).toContain('is a symbolic link');
      expect(statSync(victim).mode & 0o777).toBe(0o600);
    } finally {
      unlinkSync(releases);
      renameSync(`${releases}.moved`, releases);
      rmSync(victim, { force: true });
      chmodSync(releases, 0o755);
    }
  });

  test('the append-only seal: a symlink in place of the audit trail — refused, chattr never runs', () => {
    const audit = layout.state.auditFile;
    sealed.delete(audit);
    const actions = plan(layout, observe());
    expect(actions).toEqual([{ op: 'append-only', path: audit }]);

    const victim = join(SCRATCH, 'victim_trail');
    writeFileSync(victim, '');
    renameSync(audit, `${audit}.moved`);
    symlinkSync(victim, audit);
    try {
      const report = apply(actions, io());
      expect(report.ok).toBe(false);
      expect(report.failure?.detail).toContain('is a symbolic link');
      expect(sealed.has(audit)).toBe(false);
    } finally {
      unlinkSync(audit);
      renameSync(`${audit}.moved`, audit);
      rmSync(victim, { force: true });
    }
    expect(apply(plan(layout, observe()), io()).ok).toBe(true);
    expect(plan(layout, observe())).toEqual([]);
  });

  test('at the parent: a symlink in place of publication_api/v1 — refused before anything is opened', () => {
    const apiRoot = layout.v1!.dirs.root;
    const releases = layout.v1!.dirs.releases;
    chmodSync(releases, 0o700);
    const actions = plan(layout, observe());
    expect(actions).toEqual([{ op: 'chmod', path: releases, mode: 0o755 }]);

    renameSync(apiRoot, `${apiRoot}.moved`);
    symlinkSync(`${apiRoot}.moved`, apiRoot);
    try {
      const report = apply(actions, io());
      expect(report.ok).toBe(false);
      expect(report.failure?.detail).toContain(`'${apiRoot}' is not a real directory`);
      expect(statSync(join(`${apiRoot}.moved`, 'releases')).mode & 0o777).toBe(0o700);
    } finally {
      unlinkSync(apiRoot);
      renameSync(`${apiRoot}.moved`, apiRoot);
      chmodSync(releases, 0o755);
    }
    expect(plan(layout, observe())).toEqual([]);
  });
});

/*
 * RULE 1'S ONE EXCEPTION (apply.ts pinnedParentOf): the directory doors on a path whose GRANDPARENT
 * is untrusted and whose parent is root's — the site's web log directory under Ubuntu's rsyslog
 * /var/log (root:syslog 0775). Modelled with a world-writable grandparent (trustProblem treats a
 * foreign owner alike; a non-root gate cannot create one). The parent must be the one EXPECTED
 * (review S3-1: owner, group, mode and the observed dev + ino the plan carries), and a substitute
 * made after the pin never receives the operation (S3-2). No platform guard: runs wherever the
 * suite runs (darwin locally, Linux in CI's hermetic tier).
 */
describe('the directory doors pin the parent under an untrusted grandparent', () => {
  const tree = () => {
    const grandparent = join(SCRATCH, 'pin', 'var_log');
    const parent = join(grandparent, 'apache2');
    rmSync(join(SCRATCH, 'pin'), { recursive: true, force: true });
    mkdirSync(parent, { recursive: true });
    chmodSync(join(SCRATCH, 'pin'), 0o755);
    chmodSync(grandparent, 0o777);
    chmodSync(parent, 0o750);
    return { grandparent, parent, site: join(parent, 'museum.example.org') };
  };
  /** What observeHost saw of `dir`, as plan() carries it into the action. */
  const observed = (dir: string): PinExpectation => {
    const stats = lstatSync(dir);
    return { parent: dir, uid: stats.uid, gid: stats.gid, mode: stats.mode & 0o7777, dev: stats.dev, ino: stats.ino };
  };

  test('mkdir, chown and chmod land by name in the pinned parent; the working directory is restored', () => {
    const { parent, site } = tree();
    const pin = observed(parent);
    const cwd = process.cwd();
    io().mkdir(site, 0o700, pin);
    io().chmod(site, 0o755, pin);
    io().chown(site, uid, process.getgid?.() ?? 0, pin);
    expect(statSync(site).isDirectory()).toBe(true);
    expect(statSync(site).mode & 0o777).toBe(0o755);
    expect(process.cwd()).toBe(cwd);
  });

  test('a parent swapped for a link, or one others may write, is refused and nothing is created', () => {
    const { grandparent, parent } = tree();
    const pin = observed(parent);
    const elsewhere = join(SCRATCH, 'pin', 'elsewhere');
    mkdirSync(elsewhere);
    rmSync(parent, { recursive: true });
    symlinkSync(elsewhere, parent);
    expect(() => io().mkdir(join(parent, 'museum.example.org'), 0o755, pin)).toThrow('without following a link');
    expect(readdirSync(elsewhere)).toEqual([]);
    unlinkSync(parent);
    mkdirSync(parent);
    chmodSync(parent, 0o777);
    expect(() => io().mkdir(join(parent, 'museum.example.org'), 0o755, observed(parent))).toThrow('group- or world-writable');
    expect(readdirSync(parent)).toEqual([]);
    // Above the grandparent, rule 1 whole: an untrusted great-grandparent is refused.
    chmodSync(parent, 0o755);
    chmodSync(join(SCRATCH, 'pin'), 0o777);
    expect(() => io().mkdir(join(parent, 'x', 'y'), 0o755)).toThrow('group- or world-writable');
    chmodSync(join(SCRATCH, 'pin'), 0o755);
    expect(grandparent).toContain('var_log');
  });

  test('S3-1: a root directory closed to others is not enough — it must be the one expected', () => {
    const { parent, site } = tree();
    const pin = observed(parent);
    // No expectation at all, or one naming another directory: refused before anything is opened.
    expect(() => io().mkdir(site, 0o755)).toThrow('stated no expectation');
    expect(() => io().mkdir(site, 0o755, { ...pin, parent: join(SCRATCH, 'pin') })).toThrow("expectation names");
    // Another mode, another group: what a substitute root directory would differ in.
    expect(() => io().mkdir(site, 0o755, { ...pin, mode: 0o755 })).toThrow('not the expected');
    expect(() => io().mkdir(site, 0o755, { ...pin, gid: pin.gid + 1 })).toThrow('not the expected');
    // Same owner, group and mode, but not the inode observed: a look-alike made after the plan.
    // The original is RENAMED away, never removed: a removed directory's inode number is free,
    // and ext4/overlayfs hand it straight back to the next mkdir (measured in the CI image), so
    // a removed-then-recreated parent can be the observed (dev, ino) again — a look-alike made
    // while the original still exists cannot.
    renameSync(parent, `${parent}.original`);
    mkdirSync(parent);
    chmodSync(parent, 0o750);
    expect(() => io().mkdir(site, 0o755, pin)).toThrow('replaced after it was observed');
    expect(readdirSync(parent)).toEqual([]);
    expect(() => io().mkdir(site, 0o755, { ...pin, ino: undefined, dev: (pin.dev ?? 0) + 1 })).toThrow('not the observed');
    // The MODES-row form (no observed identity) holds on owner, group and mode alone.
    const { dev: _dev, ino: _ino, ...row } = observed(parent);
    io().mkdir(site, 0o755, row);
    expect(statSync(site).isDirectory()).toBe(true);
  });

  test('S3-2: a substitute put in place AFTER the pin receives nothing — the operation lands in the pinned inode', () => {
    const { parent, site } = tree();
    const pin = observed(parent);
    const moved = `${parent}.moved`;
    const raced = hostIo(stubExec, {
      trustRoot: SCRATCH,
      onPinned: dir => {
        // The attacker's move inside the window: the pinned directory renamed away, a substitute made.
        renameSync(dir, moved);
        mkdirSync(dir);
        chmodSync(dir, 0o750);
      },
    });
    raced.mkdir(site, 0o700, pin);
    expect(readdirSync(parent)).toEqual([]);
    expect(readdirSync(moved)).toEqual(['museum.example.org']);
    expect(lstatSync(moved).ino).toBe(pin.ino as number);
    // The next door call re-pins from scratch: the substitute is not the inode observed.
    expect(() => raced.chmod(site, 0o755, pin)).toThrow('replaced after it was observed');
  });
});

describe('retire.ts on a real tree: v1 dropped from the declaration', () => {
  test('the v1 tree goes (its contents, a planted link NOT followed); the record moves; a second plan is empty', () => {
    // The instance converged above with v1 (the first describe). Its agent and pool leave things in it.
    const api = layout.v1?.dirs.root as string;
    expect(statSync(api).isDirectory()).toBe(true);
    const outside = join(SCRATCH, 'srv', 'outside_sentinel');
    writeFileSync(outside, 'keep me\n');
    mkdirSync(join(api, 'releases', 'r1'), { recursive: true });
    writeFileSync(join(api, 'releases', 'r1', 'index.php'), '<?php');
    symlinkSync(outside, join(api, 'releases', 'r1', 'link_out'));
    symlinkSync(join(SCRATCH, 'srv'), join(api, 'releases', 'dir_link_out'));
    const { v1: _v1, php_bin: _php, ...rest } = unixDeclaration();
    const derived = derive({
      ...rest,
      agent_dir: layout.agentDir,
      state_root: layout.state.root,
      media: { mode: 'copy', root: join(SCRATCH, 'srv/media') },
      bun_bin: layout.bunBin,
      paths: {
        config_base: layout.configBase,
        unit_dir: dirname(layout.agentUnitPath),
        sudoers_dir: dirname(layout.sudoersPath),
        polkit_rules_dir: dirname(layout.polkitPath),
        host_base: layout.host.base,
      },
    });
    const v2Only: AgentLayout = { ...derived, web: { ...derived.web, configtestBin: layout.web.configtestBin } };
    const look = () => observeHost(v2Only, stubExec, { trustRoot: SCRATCH, appendOnlyProbe, renderers: SCRATCH_RENDERERS });
    const actions = plan(v2Only, look());
    expect(actions.filter(a => a.op === 'remove-tree').map(a => (a as { path: string }).path)).toEqual([api]);
    const report = apply(actions, io());
    expect(report.failure).toBeNull();
    expect(existsSync(api)).toBe(false);
    expect(existsSync(`${api}.dedalo-provision.retired`)).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('keep me\n');
    expect(statSync(join(SCRATCH, 'srv', 'pub')).isDirectory()).toBe(true);
    expect(existsSync(v2Only.state.apis.v2.root)).toBe(true);
    expect(JSON.parse(readFileSync(recordPath(v2Only), 'utf8'))).toEqual({ v: 1, artifacts: [], trees: [] });
    expect(plan(v2Only, look())).toEqual([]);
  });
});

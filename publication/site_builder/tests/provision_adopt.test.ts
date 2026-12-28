/**
 * ADOPTION, AGAINST A PRE-INSTANCE INSTALL THAT REALLY EXISTS.
 *
 * `tests/provision_cli.test.ts` holds the COMMAND — the flags, the exit codes, the order the
 * verb calls its siblings in. This file holds the thing that actually has to be true, and it
 * cannot be asserted with fakes: given a hand-built install on disk, with real released bytes
 * under real served symlinks, adoption must produce a declaration whose DERIVED layout is the
 * tree that is already there, move the credentials out of the plaintext env, retire that file
 * rather than delete it — and be able to PROVE afterwards that not one site moved.
 *
 * WHAT THE SYNTHETIC INSTALL IS. A temporary prefix holding exactly what the retired
 * installer left on a museum's host: a `.env` with the roots and five credentials in
 * plaintext, a `dedalo-site-builder.service` naming a `User=` and no `Group=` (the latent
 * failure the installer left — the unit hard-required a group that distro policy might never
 * have created), three state roots with content in them, and two webspaces whose `pre` and
 * `web` symlinks point at real, non-empty release directories. It is built by this file and
 * torn down after; nothing here touches a path outside its own prefix.
 *
 * WHY IT RUNS THE REAL `plan()` AND `apply()`. Because "nothing moves" is a claim about what
 * PROVISIONING does to an adopted host, not about what adoption writes. Running the migration
 * and then stopping would prove that the declaration is right; running the whole converge
 * afterwards and re-reading the same six links is what proves that the museum's live pages
 * are still coming off the same bytes. The io is the seam: real writes and real renames
 * inside the prefix, ownership recorded (a suite is not root), commands stubbed.
 *
 * WHAT IT MAY NOT DO, and does not: assert a credential's VALUE anywhere it could be printed.
 * The secrecy assertions run the other way round — every line of every report is searched for
 * the values, and the values are distinctive strings chosen so that a leak cannot hide.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

import {
  type AdoptIo,
  type AdoptOverlay,
  applyMigration,
  describeMigration,
  inferManifest,
  LEGACY_UNIT_PATH,
  MIGRATED_CREDENTIALS,
  migrationSteps,
  movesBytes,
  observePreInstance,
  PRE_INSTANCE_ENV,
  type PreInstance,
  preInstanceSurface,
  RETIRED_ENV,
  resumeSurfaces,
} from '../src/provision/adopt';
import { apply, type ExecResult, observeWebServer, type PathFacts, publishedWebspaces, turnHomeListings } from '../src/provision/apply';
import { certificatePaths } from '../src/provision/certificates';
import { EXIT, hostDeps, type ProvisionDeps, run, servedSites } from '../src/provision/cli';
import { daemonDownReason } from '../src/provision/daemon_up';
import { ledgerOrdinals } from '../src/provision/identities';
import {
  derive,
  INSTANCE_MARKER,
  type InstanceLayout,
  type InstanceManifest,
  SURFACES,
  type Surface,
  surfacePaths,
} from '../src/provision/layout';
import { apacheWildcardTakes } from '../src/provision/legacy_vhosts';
import { type EntryType, type HostState, observedPaths, type PathObservation, plan } from '../src/provision/plan';
import { renderAll } from '../src/provision/render';
import {
  describeVerdict,
  expectationsFor,
  relocateExpectations,
  type ServedSite,
  verifyServing,
} from '../src/provision/verify';
import { type FakeAccount, fakeLedger, useraddAccount, usermodAccount } from './support/fake_accounts';
import { servedSocket } from './support/served_daemon';

/* ────────────────────────────────────────────────────────────────────────────────────
 * The distinctive credential values — chosen so a leak cannot hide in a report
 * ──────────────────────────────────────────────────────────────────────────────────── */

const VALUES: Readonly<Record<string, string>> = Object.freeze({
  SERVICE_TOKEN: 'ZZbearer-value-must-never-be-printed-0000',
  ANTHROPIC_API_KEY: 'ZZanthropic-value-must-never-be-printed',
  OPENCODE_ENV: 'OPENAI_API_KEY=ZZopencode-value-must-never-be-printed',
  PI_ENV: 'PI_API_KEY=ZZpi-value-must-never-be-printed',
  PUBLICATION_API_KEY: 'ZZpublication-value-must-never-be-printed',
});

const RELEASES: Readonly<Record<Surface, string>> = Object.freeze({
  preprod: '20260829-draft',
  prod: '20260828-live',
});

const SITES = Object.freeze([
  { slug: 'collection', domain: 'www.example.org' },
  { slug: 'archive', domain: 'archive.example.net' },
]);

const prefixes: string[] = [];
afterAll(() => {
  for (const prefix of prefixes) rmSync(prefix, { recursive: true, force: true });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * The pre-instance install — BUILT FROM THE BYTES THAT ACTUALLY SHIPPED
 *
 * There has only ever been ONE installer: `install.sh` + `sample.env` +
 * `deploy/dedalo-site-builder.service`, deleted in b46a29418e when the renderers replaced
 * them. This fixture is built from those three files, recovered verbatim into
 * `tests/fixtures/pre_instance/` and frozen by hash below, because a fixture written from
 * memory is how `adopt` came to read AGENT_HOME, AUDIT_DIR and WEBSPACE_BASE — three keys
 * that install never wrote — and so could not adopt any install that has ever existed.
 *
 * Recover them again, if you ever need to check:
 *     git show b46a29418e^:publication/site_builder/sample.env
 *     git show b46a29418e^:publication/site_builder/install.sh
 *     git show b46a29418e^:publication/site_builder/deploy/dedalo-site-builder.service
 * ──────────────────────────────────────────────────────────────────────────────────── */

const FIXTURE_DIR = join(import.meta.dir, 'fixtures', 'pre_instance');

/**
 * THE RECOVERED BYTES, FROZEN. History cannot be re-fetched by a hermetic gate — there is no
 * git here — so the three files are committed and their hashes are stated. Editing one to
 * make a test pass is then a red gate rather than a quiet rewrite of what the past was.
 */
const RECOVERED: Readonly<Record<string, string>> = Object.freeze({
  'sample.env': 'a5fc4310755f58cacbda538e3d47a2a9d052b182613877f0ef510ea93523b753',
  'install.sh': '458bfad3c5ea7b3269ca95f60f1b35e81ae8fa8256197b0310c3fd0e21ce2cb1',
  'dedalo-site-builder.service': '5b579e8b4aa1798165fbb9f42f7f32fe79264211f11d86b59a17f4eee00f9716',
});

function recovered(name: string): string {
  return readFileSync(join(FIXTURE_DIR, name), 'utf8');
}

interface Install {
  readonly prefix: string;
  /** `install.sh`'s `HERE` — the package directory the `.env` sits beside. */
  readonly from: string;
  readonly unitPath: string;
  /** `SITES_ROOT`. */
  readonly workspaces: string;
  /** `PREPROD_ROOT` / `PROD_ROOT` — the two SHARED surface roots of the retired shape. */
  readonly preprodRoot: string;
  readonly prodRoot: string;
  /** The checkout the unit runs the daemon out of, and the pinned bun beside it. */
  readonly checkout: string;
  readonly bunBin: string;
  /** Where the ADOPTED layout puts webspaces — declared in the fragment, not inferred. */
  readonly webspaceBase: string;
  readonly overlay: AdoptOverlay;
}

/** `<webspace base>/<domain>` — where a site's bytes END UP, not where they start. */
function webspaceOf(install: Install, site: { domain: string }): string {
  return join(install.webspaceBase, site.domain);
}

/**
 * The retired `(root, slug)` pair — ASKED OF `adopt.ts`, never spelled here.
 *
 * `preInstanceSurface()` is the one place in the tree that still remembers the shape the
 * only shipped daemon wrote; a gate that spelled it a second time would keep passing on the
 * day that spelling was corrected, which is what the seam tripwire refuses.
 */
function legacySurface(install: Install, surface: Surface, slug: string): { store: string; link: string } {
  const paths = preInstanceSurface(surface === 'prod' ? install.prodRoot : install.preprodRoot, slug, surface);
  return { store: paths.storeDir, link: paths.linkPath };
}

function write(path: string, body: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, 'utf8');
  chmodSync(path, mode);
}

/**
 * Build a museum's pre-instance host, out of the shipped files.
 *
 * `sample.env` and the unit are read verbatim and RELOCATED — every absolute path the two
 * of them name is rewritten under this run's temporary prefix, and nothing else about them
 * is touched. So the KEYS this fixture feeds adoption are exactly the keys that install
 * wrote, including the three modern ones it never had, and a change to what history was is
 * a change to a hash.
 */
function makeInstall(options: { published?: boolean; unitWithoutGroup?: boolean } = {}): Install {
  const prefix = mkdtempSync(join(tmpdir(), 'dedalo-adopt-'));
  prefixes.push(prefix);

  const under = (path: string): string => join(prefix, path.replace(/^\//, ''));
  const install: Install = {
    prefix,
    from: under('/opt/dedalo/master_dedalo/publication/site_builder'),
    unitPath: under('/etc/systemd/system/dedalo-site-builder.service'),
    workspaces: under('/var/lib/dedalo_sites/workspaces'),
    preprodRoot: under('/var/lib/dedalo_sites/preprod'),
    prodRoot: under('/var/www/dedalo_sites'),
    checkout: under('/opt/dedalo/master_dedalo'),
    bunBin: under('/opt/dedalo/.bun/bin/bun'),
    webspaceBase: under('/srv/www'),
    overlay: {
      // The three facts a pre-instance install records NOWHERE, plus this gate's own
      // relocation of the host bases into its prefix.
      engine: {
        private_dir: under('/srv/dedalo/example/private'),
        group: 'dedalo-example',
      },
      web: { server: 'nginx', group: 'www-data' },
      webspace_base: under('/srv/www'),
      paths: {
        state_base: under('/var/lib/dedalo_sites'),
        unit_dir: under('/etc/systemd/system'),
        vhost_dir: under('/etc/nginx/sites-available'),
        vhost_enabled_dir: under('/etc/nginx/sites-enabled'),
      },
      // The draft policy is an operator's fact too (RDA-112): adoption never infers "none".
      serving: {
        preprod: { auth: { mode: 'none' } },
        prod: { tls: { mode: 'letsencrypt', account_email: 'ops@example.org' } },
      },
    },
  };

  // ── THE `.env`, as install.sh wrote it: sample.env with a generated SERVICE_TOKEN, and
  //    every absolute path relocated into this prefix. The credentials are this file's own
  //    distinctive values so a leak into any report cannot hide.
  let env = recovered('sample.env').replace(/^([A-Z_]+)=(\/\S*)$/gm, (_line, key, value) => `${key}=${under(value)}`);
  for (const [key, value] of Object.entries(VALUES)) {
    env = env.replace(new RegExp(`^${key}=.*$`, 'm'), `${key}="${value}"`);
  }
  env = env.replace(/^CLAUDE_CODE_BIN=.*$/m, `CLAUDE_CODE_BIN=${under('/usr/local/bin/claude')}`);
  write(join(install.from, PRE_INSTANCE_ENV), env, 0o600);

  // ── THE INSTALLED UNIT, relocated the same way. `--unit` names it; its `User=`/`Group=`
  //    are the museum's identity and its `WorkingDirectory=`/`ExecStart=` are where the
  //    daemon's code and runtime actually are.
  let unit = recovered('dedalo-site-builder.service').replace(/(^|=|\s)(\/(?:opt|var|etc|srv|usr)\/\S*)/gm, (_m, lead, path) => `${lead}${under(path)}`);
  if (options.unitWithoutGroup) {
    // The retired installer's LATENT FAILURE, kept reachable: `useradd --system
    // --create-home` with no `--user-group` left group creation to distro policy, and a
    // unit with no `Group=` is read as "named after the user" (plan() creates it).
    unit = unit.replace(/^Group=.*$\n/m, '');
  }
  write(install.unitPath, unit);

  // ── THE ROOTS install.sh §2 created, and no others. There is no AGENT_HOME and no
  //    separate audit directory: the audit trail is a file inside SITES_ROOT/.audit.
  for (const dir of [install.workspaces, join(install.workspaces, '.audit'), install.preprodRoot, install.prodRoot]) {
    mkdirSync(dir, { recursive: true });
  }
  write(join(install.workspaces, '.audit', 'audit.jsonl'), '{"action":"create_site"}\n');

  // ── The sites: a manifest each under SITES_ROOT, and two surfaces each under the SHARED
  //    surface roots — `<root>/.releases/<slug>/<release>`, served through `<root>/<slug>`.
  for (const site of SITES) {
    write(
      join(install.workspaces, site.slug, 'site.json'),
      `${JSON.stringify(
        {
          slug: site.slug,
          name: site.slug,
          owner_user_id: 1,
          created_at: '2026-08-01T00:00:00.000Z',
          driver: 'claude_code',
          template: 'basic',
          build: { install: 'bun install', build: 'bun run build', output: 'dist' },
          domain: site.domain,
          published:
            options.published === false ? null : { release: RELEASES.prod, at: '2026-08-28T00:00:00.000Z', by: 'paco' },
        },
        null,
        2,
      )}\n`,
    );
    plantSurfaces(install, site, options.published !== false);
  }

  return install;
}

/**
 * One site's two surfaces, as the RETIRED daemon left them: a store per (root, slug), a
 * release directory holding real bytes, and a served symlink whose target is RELATIVE —
 * the store's own path plus the release, which is what `promote.ts` wrote, verbatim.
 */
function plantSurfaces(install: Install, site: { slug: string; domain: string }, published: boolean): void {
  for (const surface of SURFACES) {
    const { store, link } = legacySurface(install, surface, site.slug);
    const release = RELEASES[surface];
    if (surface === 'prod' && !published) {
      mkdirSync(store, { recursive: true });
      symlinkSync(relative(dirname(link), store), link);
      continue;
    }
    write(join(store, release, 'index.html'), `<h1>${site.slug} ${surface}</h1>\n`);
    symlinkSync(relative(dirname(link), join(store, release)), link);
  }
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * The io: real bytes inside the prefix, ownership recorded, commands stubbed
 * ──────────────────────────────────────────────────────────────────────────────────── */

interface RecordingIo extends AdoptIo {
  readonly access: Map<string, { owner: string; group: string; mode: number }>;
  readonly execLog: string[][];
  readonly host: {
    users: Set<string>;
    groups: Set<string>;
    unitEnabled: boolean;
    unitActive: boolean;
    /** The identity ledger `getent` would report (LEAD-1b): what the stubbed commands did. */
    accounts: Map<string, FakeAccount>;
    ledgerGroups: Map<string, { name: string; gid: number; members: string[] }>;
    enabledSockets: Set<string>;
    /** The certificate files on the host, for the gates that say; absent = not observed. */
    certificates?: Set<string>;
    nextId: number;
  };
}

function entryType(path: string): EntryType {
  const entry = lstatSync(path);
  return entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other';
}

/** Anything the layout puts outside the prefix (only `/run`) lands inside it. */
function onHost(install: Install, path: string): string {
  return path.startsWith(install.prefix) ? path : join(install.prefix, path);
}

/** The pre-instance service user — the unit's `User=`, the account the retired daemon ran as. */
const SERVICE_USER = 'dedalo-sites';

/**
 * WHAT THE RETIRED DAEMON WROTE IS ITS SERVICE USER'S (RCY-108). On a real host every release
 * store and the audit trail were created by that daemon, so they are `dedalo-sites`-owned; a
 * suite is not root and cannot chown, so the recording io says so — and adoption's relocate
 * refuses any source that is not (a planted tree is root's, or another account's).
 */
function recordDaemonOwnership(install: Install, access: Map<string, { owner: string; group: string; mode: number }>): void {
  // The env is that account's too: install.sh chowned it to the service user, 0600.
  const sources = [join(install.workspaces, '.audit', 'audit.jsonl'), join(install.from, PRE_INSTANCE_ENV)];
  for (const surface of SURFACES) {
    for (const site of SITES) sources.push(legacySurface(install, surface, site.slug).store);
  }
  for (const path of sources.filter(source => existsSync(source))) access.set(path, { owner: SERVICE_USER, group: SERVICE_USER, mode: lstatSync(path).mode & 0o7777 });
}

function makeIo(install: Install): RecordingIo {
  const access = new Map<string, { owner: string; group: string; mode: number }>();
  const execLog: string[][] = [];
  const host = {
    users: new Set<string>(),
    groups: new Set<string>(),
    unitEnabled: false,
    unitActive: false,
    accounts: new Map<string, FakeAccount>(),
    ledgerGroups: new Map<string, { name: string; gid: number; members: string[] }>(),
    enabledSockets: new Set<string>(),
    nextId: 40_000,
  };
  const on = (path: string): string => onHost(install, path);
  recordDaemonOwnership(install, access);

  return {
    access,
    execLog,
    host,
    stat(path: string): PathFacts | null {
      const real = on(path);
      try {
        lstatSync(real);
      } catch {
        return null;
      }
      const recorded = access.get(path);
      return {
        type: entryType(real),
        mode: recorded?.mode ?? lstatSync(real).mode & 0o7777,
        owner: recorded?.owner ?? 'root',
        group: recorded?.group ?? 'root',
        ino: lstatSync(real).ino,
        size: lstatSync(real).size,
        mtimeMs: lstatSync(real).mtimeMs,
        dev: lstatSync(real).dev,
      };
    },
    readFile(path: string): string | null {
      try {
        return readFileSync(on(path), 'utf8');
      } catch {
        return null;
      }
    },
    readLink(path: string): string | null {
      try {
        return readlinkSync(on(path));
      } catch {
        return null;
      }
    },
    readDir(path: string): string[] | null {
      try {
        return readdirSync(on(path)).sort();
      } catch {
        return null;
      }
    },
    readInstanceMarker(root: string): string | null {
      try {
        return readFileSync(on(`${root}/.dedalo_site_instance`), 'utf8').trim() || null;
      } catch {
        return null;
      }
    },
    mkdir(path: string): void {
      mkdirSync(on(path), { recursive: true });
    },
    writeFile(path: string, body: string, mode: number): void {
      mkdirSync(dirname(on(path)), { recursive: true });
      writeFileSync(on(path), body, 'utf8');
      chmodSync(on(path), mode);
      const recorded = access.get(path);
      access.set(path, { owner: recorded?.owner ?? 'root', group: recorded?.group ?? 'root', mode });
    },
    symlink(path: string, target: string): void {
      symlinkSync(target, on(path));
    },
    rename(from: string, to: string): void {
      renameSync(on(from), on(to));
      // An inode keeps its owner across a rename: a retired env is still its first owner's.
      for (const [path, recorded] of [...access]) {
        if (path !== from && !path.startsWith(`${from}/`)) continue;
        access.set(`${to}${path.slice(from.length)}`, recorded);
        access.delete(path);
      }
    },
    chown(path: string, owner: string, group: string): void {
      const recorded = access.get(path);
      access.set(path, { owner, group, mode: recorded?.mode ?? lstatSync(on(path)).mode & 0o7777 });
    },
    chmod(path: string, mode: number): void {
      chmodSync(on(path), mode);
      const recorded = access.get(path);
      access.set(path, { owner: recorded?.owner ?? 'root', group: recorded?.group ?? 'root', mode });
    },
    unlink(path: string): void {
      rmSync(on(path), { force: true });
    },
    exec(argv: readonly string[]): ExecResult {
      execLog.push([...argv]);
      const line = argv.join(' ');
      const name = argv[argv.length - 1] as string;
      const flag = (key: string) => (argv.indexOf(key) >= 0 ? argv[argv.indexOf(key) + 1] : undefined);
      const group = (groupName: string) => {
        let entry = host.ledgerGroups.get(groupName);
        if (!entry) {
          entry = { name: groupName, gid: host.nextId++, members: [] };
          host.ledgerGroups.set(groupName, entry);
        }
        return entry;
      };
      if (argv[0] === 'groupadd') {
        host.groups.add(name);
        group(name);
      }
      if (argv[0] === 'useradd') {
        host.users.add(name);
        host.accounts.set(name, useraddAccount(name, host.nextId++, group(flag('--gid') ?? name).gid, flag('--comment') ?? ''));
        const supplementary = flag('--groups');
        if (supplementary) group(supplementary).members.push(name);
      }
      if (argv[0] === 'gpasswd' && argv[1] === '-a' && !group(argv[3]!).members.includes(argv[2]!)) group(argv[3]!).members.push(argv[2]!);
      if (argv[0] === 'usermod') {
        const account = host.accounts.get(name);
        if (account) host.accounts.set(name, usermodAccount(account, argv));
      }
      if (argv[0] === 'pgrep') return { code: 1, stdout: '', stderr: '' };
      // `systemd-tmpfiles --create <file>`: every `d` line of the file as written, made root's.
      if (argv[0] === 'systemd-tmpfiles' && argv[1] === '--create') {
        for (const entry of readFileSync(on(argv[2] as string), 'utf8').split('\n')) {
          const [type, path, mode, owner, group] = entry.trim().split(/\s+/);
          if (type !== 'd' || !path || !mode || !owner || !group) continue;
          mkdirSync(on(path), { recursive: true });
          access.set(path, { owner, group, mode: Number.parseInt(mode, 8) });
        }
      }
      if (line.startsWith('systemctl enable --now ')) for (const socket of argv.slice(3)) host.enabledSockets.add(socket);
      else if (line.startsWith('systemctl enable')) host.unitEnabled = true;
      if (line.startsWith('systemctl stop dedalo-site-builder@')) host.unitActive = false;
      if (line.startsWith('systemctl start') || line.startsWith('systemctl restart')) host.unitActive = true;
      if (line.startsWith('systemctl show -p ActiveState')) return { code: 0, stdout: `ActiveState=${host.unitActive ? 'active' : 'failed'}\nMainPID=7\n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    mintToken(): string {
      return 'ZZminted-token-that-must-never-be-printed';
    },
    hashPassword(password: string): string {
      return `$2y$fake$${password.length}`;
    },
  };
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * Helpers the whole file shares
 * ──────────────────────────────────────────────────────────────────────────────────── */

interface Adopted {
  readonly install: Install;
  readonly io: RecordingIo;
  readonly pre: PreInstance;
  readonly manifest: InstanceManifest;
  readonly layout: InstanceLayout;
  readonly served: ServedSite[];
}

/** Observe and infer, without writing anything. */
function adoptDryRun(install: Install, io: RecordingIo = makeIo(install)): Adopted {
  const observed = observePreInstance({ from: install.from, legacyUnitPath: install.unitPath }, io);
  const manifest = inferManifest(observed, {
    instance: 'example',
    configDir: join(install.prefix, 'etc/dedalo_sites/instances'),
    overlay: install.overlay,
  });
  const layout = derive(manifest);
  // `cli.ts`'s own two steps: where each surface is now, and the pairing with its webspace.
  const pre = resumeSurfaces(observed, layout, io);
  return { install, io, pre, manifest, layout, served: servedSites(pre, layout) };
}

/** The `HostState` the real observer would produce, read off the synthetic host. */
function observe(adopted: Adopted): HostState {
  const { install, io, layout, manifest } = adopted;
  const agentLedger = fakeLedger(layout, io.host.accounts.values(), io.host.ledgerGroups.values());
  const identities = ledgerOrdinals(layout, agentLedger);
  const contentful = new Set<string>([
    ...renderAll(layout, manifest, { agentIdentities: identities, systemdVersion: 255 }).map(artifact => artifact.path),
    ...[layout.roots.workspaces, layout.roots.audit, ...layout.sites.map(site => site.webspace)].map(
      root => join(root, INSTANCE_MARKER),
    ),
    layout.loadReceiptPath,
  ]);

  const entries: Record<string, PathObservation> = {};
  for (const path of observedPaths(layout, manifest, identities)) {
    const facts = io.stat(path);
    if (!facts) continue;
    const real = onHost(install, path);
    entries[path] = {
      type: facts.type,
      mode: facts.mode,
      owner: facts.owner,
      group: facts.group,
      ...(contentful.has(path) ? { content: readFileSync(real, 'utf8') } : {}),
      ...(facts.type === 'symlink' ? { target: readlinkSync(real) } : {}),
      ...(facts.type === 'dir' ? { empty: readdirSync(real).length === 0 } : {}),
      ino: facts.ino,
      size: facts.size,
      mtimeMs: facts.mtimeMs,
    };
  }

  return {
    users: [...io.host.users],
    groups: [...io.host.groups, layout.identity.webGroup, layout.identity.engineGroup],
    entries,
    unitEnabled: io.host.unitEnabled,
    unitActive: io.host.unitActive,
    nologinShell: '/usr/sbin/nologin',
    // The REAL census of the vhost directories: they are real directories inside the prefix.
    ...observeWebServer(layout),
    publishedWebspaces: publishedWebspaces(layout, entries[layout.siteTablePath]?.content),
    ...(io.host.certificates
      ? { certificates: Object.fromEntries(certificatePaths(layout).map(path => [path, io.host.certificates!.has(path)])) }
      : {}),
    webServerUnit: layout.webServer === 'nginx' ? 'nginx' : 'apache2',
    // As the real observer lists them (`turnHomeListings`, the same function).
    turnHomeEntries: turnHomeListings(layout, ledgerOrdinals(layout, agentLedger).values(), path => onHost(install, path)),
    agentLedger,
    pid1Version: 255,
    enabledSockets: [...io.host.enabledSockets],
  };
}

/** The whole thing: migrate, then converge through the ordinary plan/apply. */
function adoptFully(install: Install): Adopted & { migrationLines: string[]; applyLines: string[] } {
  const adopted = adoptDryRun(install);
  const steps = migrationSteps(adopted.pre, adopted.layout, adopted.manifest);
  const migration = applyMigration(steps, adopted.pre, adopted.io);
  expect(migration.failure?.detail ?? 'ok').toBe('ok');

  const actions = plan(adopted.layout, adopted.manifest, observe(adopted));
  const report = apply(actions, adopted.io);
  expect(report.failure?.detail ?? 'ok').toBe('ok');

  return {
    ...adopted,
    migrationLines: migration.outcomes.map(outcome => `${describeMigration(outcome.step)} :: ${outcome.detail}`),
    applyLines: report.outcomes.map(outcome => outcome.detail),
  };
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * 1. Nothing moves
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('the inferred declaration describes what is already on disk', () => {
  test('the recovered installer files are the ones that shipped, byte for byte', () => {
    // The whole fixture is built from these three, so if they can drift, so can every
    // assertion below. There is no git in a hermetic gate; a hash is the frozen substitute.
    for (const [name, digest] of Object.entries(RECOVERED)) {
      expect({ name, sha256: createHash('sha256').update(recovered(name)).digest('hex') }).toEqual({
        name,
        sha256: digest,
      });
    }
    // And they really are the pre-instance shape: the three modern root keys are ABSENT,
    // which is the whole reason adoption could not read them.
    const sample = recovered('sample.env');
    for (const key of ['SITES_ROOT', 'PREPROD_ROOT', 'PROD_ROOT']) expect(sample).toContain(`${key}=`);
    for (const key of ['AGENT_HOME', 'AUDIT_DIR', 'WEBSPACE_BASE']) expect(sample).not.toContain(`${key}=`);
  });

  test('the identity is the unit’s, verbatim — never the derived `dedalo-site-<instance>`', () => {
    const { layout } = adoptDryRun(makeInstall());
    expect(layout.identity.user).toBe('dedalo-sites');
    expect(layout.identity.group).toBe('dedalo-sites');
    expect(layout.identity.adopted).toBe(true);
  });

  test('a unit with no Group= reads as “named after the user” — the installer’s latent failure', () => {
    // `useradd --system --create-home` with no `--user-group` left group creation to distro
    // policy while the unit hard-required a Group=. plan() creates it, before the user.
    const { layout } = adoptDryRun(makeInstall({ unitWithoutGroup: true }));
    expect(layout.identity.user).toBe('dedalo-sites');
    expect(layout.identity.group).toBe('dedalo-sites');
  });

  test('the daemon’s code and runtime are READ off the installed unit, never inferred', () => {
    const install = makeInstall();
    const { manifest, layout } = adoptDryRun(install);
    expect(manifest.engine.checkout_dir).toBe(install.checkout);
    expect(manifest.engine.bun_bin).toBe(install.bunBin);
    expect(layout.daemon.workingDirectory).toBe(install.from);
  });

  test('the workspaces root is kept VERBATIM; the two roots it never had are derived', () => {
    const install = makeInstall();
    const { manifest, layout } = adoptDryRun(install);
    // SITES_ROOT: every site's source and its git history stays exactly where it is.
    expect(layout.roots.workspaces).toBe(install.workspaces);
    // AGENT_HOME and AUDIT_DIR were never keys of the daemon that shipped, so they are left
    // UNSTATED in the declaration and the layout derives them — writing today's default
    // into a museum's file would freeze it there.
    expect(manifest.roots?.home).toBeUndefined();
    expect(manifest.roots?.audit).toBeUndefined();
    expect(layout.roots.home).toBe(join(layout.stateDir, 'home'));
    expect(layout.roots.audit).toBe(join(layout.stateDir, 'audit'));
    // And the audit root is NOT the one the retired daemon appended to: that one lives
    // inside the workspaces root, where an agent turn could unlink the record of itself.
    expect(layout.roots.audit.startsWith(install.workspaces)).toBe(false);
  });

  test('every site’s webspace is where the new layout puts it, and the bytes are not there yet', () => {
    const install = makeInstall();
    const { layout } = adoptDryRun(install);
    expect(layout.sites.map(site => site.slug).sort()).toEqual(SITES.map(site => site.slug).sort());
    for (const site of layout.sites) {
      const declared = SITES.find(candidate => candidate.slug === site.slug)!;
      expect(site.webspace).toBe(webspaceOf(install, declared));
      // Nothing has moved yet — the surfaces are still under the two shared roots.
      expect(existsSync(site.webspace)).toBe(false);
      for (const surface of SURFACES) {
        expect(existsSync(legacySurface(install, surface, site.slug).link)).toBe(true);
      }
    }
  });

  test('the caps the install had stated survive, and the ones it did not stay unstated', () => {
    const { manifest } = adoptDryRun(makeInstall());
    // sample.env's own numbers, not this gate's.
    expect(manifest.limits?.max_sites).toBe(20);
    expect(manifest.limits?.releases_retained).toBe(5);
    // Every cap sample.env stated is carried; an unstated one stays unstated.
    expect(manifest.limits?.build_timeout_ms).toBe(300000);
  });

  test('the --declare fragment supplies what a pre-instance install never recorded', () => {
    const install = makeInstall();
    const { manifest } = adoptDryRun(install);
    expect(manifest.engine.group).toBe('dedalo-example');
    expect(manifest.web.group).toBe('www-data');
    expect(manifest.serving.prod.tls.mode).toBe('letsencrypt');
  });

  test('without it, adoption REFUSES and says which flag supplies the missing fields', () => {
    const install = { ...makeInstall(), overlay: {} };
    expect(() => adoptDryRun(install)).toThrow(/--declare/);
  });

  test('a site on disk that the declaration would drop is refused, not silently unserved', () => {
    const install = makeInstall();
    const io = makeIo(install);
    const pre = observePreInstance({ from: install.from, legacyUnitPath: install.unitPath }, io);
    const manifest = inferManifest(pre, {
      instance: 'example',
      configDir: join(install.prefix, 'etc/dedalo_sites/instances'),
      overlay: { ...install.overlay, sites: [{ slug: 'collection', domain: 'www.example.org' }] },
    });
    const layout = derive(manifest);
    expect(layout.sites.map(site => site.slug)).toEqual(['collection']);
    // The CLI's `servedSites()` is what refuses; the fact it refuses ON is here.
    expect(pre.sites.map(site => site.slug).sort()).toEqual(['archive', 'collection']);
  });
});

describe('a full adoption moves nothing a museum is serving', () => {
  test('the six surfaces serve the same releases, the same listings and the same bytes', () => {
    const install = makeInstall();
    const before = snapshotServing(legacyLinks(install));
    const done = adoptFully(install);
    expect(snapshotServing(webspaceLinks(done.layout))).toEqual(before);
  });

  test('and the serving check says so, run against the same claims at both addresses', () => {
    const install = makeInstall();
    const dry = adoptDryRun(install);
    const expectations = expectationsFor(dry.layout, dry.served, dry.io);
    expect(verifyServing(expectations, dry.io).ok).toBe(true);

    const done = adoptFully(install);
    const after = verifyServing(relocateExpectations(expectations, done.layout), done.io);
    expect(after.failed.flatMap(describeVerdict)).toEqual([]);
    expect(after.ok).toBe(true);
    // The claims themselves are untouched: same slug, same surface, same release, same
    // source. Only the pair of paths is re-derived, which is what makes the second
    // measurement a measurement and not a tautology.
    const relocated = relocateExpectations(expectations, done.layout);
    expect(relocated.map(entry => [entry.slug, entry.surface, entry.expected, entry.source])).toEqual(
      expectations.map(entry => [entry.slug, entry.surface, entry.expected, entry.source]),
    );
  });

  test('the published bytes are MOVED, never copied, and the old store is gone', () => {
    const install = makeInstall();
    const done = adoptFully(install);
    for (const site of SITES) {
      for (const surface of SURFACES) {
        const { store } = legacySurface(install, surface, site.slug);
        expect({ surface, slug: site.slug, left: existsSync(store) }).toEqual({
          surface,
          slug: site.slug,
          left: false,
        });
      }
    }
  });

  test('the audit trail is moved OUT of the root the service user can unlink from', () => {
    const install = makeInstall();
    const done = adoptFully(install);
    expect(existsSync(join(install.workspaces, '.audit', 'audit.jsonl'))).toBe(false);
    expect(readFileSync(onHost(install, done.layout.auditFile), 'utf8')).toContain('create_site');
  });

  test('the unit, the vhosts, sites.json and the pairing fragment are installed', () => {
    const install = makeInstall();
    const { layout, manifest, io } = adoptFully(install);
    for (const artifact of renderAll(layout, manifest)) {
      expect({ path: artifact.path, present: io.stat(artifact.path) !== null }).toEqual({
        path: artifact.path,
        present: true,
      });
    }
  });

  test('EVERY VHOST ENDS UP ENABLED — the museum is served, not merely converged', () => {
    // B1, proved through the whole stack rather than at the plan level: after a real
    // migration and a real apply, each rendered vhost has a link in the directory the web
    // server actually reads, and that link resolves to the file this run wrote. A host with
    // the files and without the links is a museum whose domain answers the default host.
    const install = makeInstall();
    const { layout, io } = adoptFully(install);
    for (const site of layout.sites) {
      for (const surface of SURFACES) {
        const link = site.vhostEnabledPaths[surface];
        const facts = io.stat(link);
        expect({ site: site.slug, surface, type: facts?.type }).toEqual({
          site: site.slug,
          surface,
          type: 'symlink',
        });
        const target = io.readLink(link) as string;
        expect(resolve(dirname(link), target)).toBe(site.vhostPaths[surface]);
        // …and it names a file that is really there, with this instance's stamp on it.
        expect(io.readFile(site.vhostPaths[surface])).toContain(`dedalo-provision: ${layout.instance}`);
      }
    }
  });

  test('the group the retired installer never created is created BEFORE the user', () => {
    const install = makeInstall();
    const { io, layout } = adoptFully(install);
    const commands = io.execLog.map(argv => argv.join(' '));
    const group = commands.findIndex(line => line.startsWith('groupadd'));
    const user = commands.findIndex(line => line.startsWith('useradd'));
    expect(group).toBeGreaterThan(-1);
    expect(commands[group]).toContain(layout.identity.group);
    if (user > -1) expect(group).toBeLessThan(user);
  });

  test('every root is stamped with this instance’s marker', () => {
    const install = makeInstall();
    const { layout, io } = adoptFully(install);
    // The daemon's roots and every webspace. The retired shared agent HOME is ARCHIVED by the
    // provisioning adoption hands over to (LEAD-1b), never claimed.
    for (const root of [layout.roots.workspaces, layout.roots.audit, ...layout.sites.map(site => site.webspace)]) {
      expect(io.readFile(join(root, INSTANCE_MARKER))).toContain('example');
    }
  });
});

/**
 * WHAT EACH SURFACE IS SERVING, keyed by site and surface rather than by path.
 *
 * The path is the one thing that legitimately CHANGES — a pre-instance surface lives under
 * a shared root and ends up inside its site's webspace — so keying on it would compare two
 * disjoint maps and pass. What must not change is the answer to "which release, holding
 * which bytes": the release NAME, the directory listing, and the page itself.
 */
function snapshotServing(links: Readonly<Record<string, string>>): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  for (const [key, link] of Object.entries(links)) {
    const target = readlinkSync(link);
    const resolved = join(dirname(link), target);
    snapshot[key] = {
      release: basename(resolved),
      entries: existsSync(resolved) ? readdirSync(resolved).sort() : null,
      body: existsSync(join(resolved, 'index.html')) ? readFileSync(join(resolved, 'index.html'), 'utf8') : null,
    };
  }
  return snapshot;
}

/** The six links as they stand BEFORE the migration: `(root, slug)`, per surface. */
function legacyLinks(install: Install): Record<string, string> {
  const links: Record<string, string> = {};
  for (const site of SITES) {
    for (const surface of SURFACES) links[`${site.slug}/${surface}`] = legacySurface(install, surface, site.slug).link;
  }
  return links;
}

/** The same six, AFTER: inside each site's own webspace. */
function webspaceLinks(layout: InstanceLayout): Record<string, string> {
  const links: Record<string, string> = {};
  for (const site of layout.sites) {
    for (const surface of SURFACES) links[`${site.slug}/${surface}`] = site.linkPath(surface);
  }
  return links;
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * 2. The credentials leave the env file
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('the credentials leave the plaintext env', () => {
  test('THE MIGRATION ITSELF writes each one 0600 root:root', () => {
    // Asserted on the migration ALONE, before `plan()`/`apply()` run. The provisioner
    // re-asserts a credential's metadata on every converge, so a migration that wrote a
    // secret world-readable would be repaired a second later and the repair would hide the
    // window in which the value was readable by anything on the host.
    const install = makeInstall();
    const adopted = adoptDryRun(install);
    const report = applyMigration(migrationSteps(adopted.pre, adopted.layout, adopted.manifest), adopted.pre, adopted.io);
    expect(report.ok).toBe(true);

    for (const key of MIGRATED_CREDENTIALS) {
      const path =
        key === 'PUBLICATION_API_KEY' ? (adopted.layout.envVars.PUBLICATION_API_KEY_FILE as string) : adopted.layout.secretPath(key);
      expect({ key, access: adopted.io.access.get(path) }).toEqual({
        key,
        access: { owner: 'root', group: 'root', mode: 0o600 },
      });
    }
  });

  test('each lands in its own file at 0600 root:root', () => {
    const install = makeInstall();
    const { io, layout } = adoptFully(install);

    for (const key of MIGRATED_CREDENTIALS) {
      const path = key === 'PUBLICATION_API_KEY' ? (layout.envVars.PUBLICATION_API_KEY_FILE as string) : layout.secretPath(key);
      expect({ key, present: io.stat(path) !== null }).toEqual({ key, present: true });
      expect({ key, access: io.access.get(path) }).toEqual({ key, access: { owner: 'root', group: 'root', mode: 0o600 } });
      expect(io.readFile(path)?.trim()).toBe(VALUES[key] as string);
    }
  });

  test('the shared bearer is PRESERVED, never re-minted — the engine is already paired with it', () => {
    const install = makeInstall();
    const { io, layout } = adoptFully(install);
    expect(io.readFile(layout.secretPath('SERVICE_TOKEN'))?.trim()).toBe(VALUES.SERVICE_TOKEN);
  });

  test('the old file is RENAMED, never deleted, and still holds everything', () => {
    const install = makeInstall();
    adoptFully(install);

    expect(existsSync(join(install.from, PRE_INSTANCE_ENV))).toBe(false);
    const retired = join(install.from, RETIRED_ENV);
    expect(existsSync(retired)).toBe(true);
    const text = readFileSync(retired, 'utf8');
    for (const key of MIGRATED_CREDENTIALS) expect(text).toContain(`${key}="${VALUES[key] as string}"`);
  });

  test('the retired file is taken AWAY from the daemon uid — 0600 service-owned', () => {
    // The retired installer wrote that file `chown $SERVICE_USER:$SERVICE_GROUP`,
    // `chmod 600` (its §4). Renaming it and stopping there leaves the daemon's own uid —
    // and every agent turn that runs as it — owning a file with the bearer and every
    // provider key in it, which undoes the whole point of moving them to LoadCredential.
    const install = makeInstall();
    const io = makeIo(install);
    io.access.set(join(install.from, PRE_INSTANCE_ENV), {
      owner: 'dedalo-sites',
      group: 'dedalo-sites',
      mode: 0o600,
    });

    const adopted = adoptDryRun(install, io);
    const report = applyMigration(migrationSteps(adopted.pre, adopted.layout, adopted.manifest), adopted.pre, io);
    expect(report.failure?.detail ?? 'ok').toBe('ok');

    const retired = join(install.from, RETIRED_ENV);
    expect(io.access.get(retired)).toEqual({ owner: 'root', group: 'root', mode: 0o600 });
    // The bytes are still there — it is kept as the only record of how this daemon was
    // configured — just no longer as the service user's.
    expect(readFileSync(retired, 'utf8')).toContain(VALUES.SERVICE_TOKEN as string);
  });

  test('…and from a WORLD-READABLE one: 0644 is taken away too', () => {
    // The other plausible starting mode, and the worse one: an operator who edited the file
    // and let their umask decide. Nothing about the retirement may depend on which it was.
    const install = makeInstall();
    const io = makeIo(install);
    const envPath = join(install.from, PRE_INSTANCE_ENV);
    chmodSync(envPath, 0o644);
    io.access.set(envPath, { owner: 'dedalo-sites', group: 'dedalo-sites', mode: 0o644 });

    const adopted = adoptDryRun(install, io);
    const report = applyMigration(migrationSteps(adopted.pre, adopted.layout, adopted.manifest), adopted.pre, io);
    expect(report.failure?.detail ?? 'ok').toBe('ok');

    const retired = join(install.from, RETIRED_ENV);
    expect(io.access.get(retired)).toEqual({ owner: 'root', group: 'root', mode: 0o600 });
    expect(lstatSync(retired).mode & 0o7777).toBe(0o600);
  });

  test('a retirement that could not revoke is a FAILED step, not a quiet success', () => {
    // The bytes moved and the credentials did not become root's. Reporting that as done is
    // reporting a migration as secure when the uid it was taken away from can still read it.
    const install = makeInstall();
    const io = makeIo(install);
    const adopted = adoptDryRun(install, io);
    const refusing: AdoptIo = {
      ...io,
      chown(path: string, owner: string, group: string): void {
        if (path.endsWith(RETIRED_ENV)) throw new Error('Operation not permitted');
        io.chown(path, owner, group);
      },
    };
    const report = applyMigration(
      migrationSteps(adopted.pre, adopted.layout, adopted.manifest),
      adopted.pre,
      refusing,
    );
    expect(report.ok).toBe(false);
    expect(report.failure?.detail).toContain('could NOT be taken away from the service user');
    // …without printing a byte of the file, nor a root command to paste (RDA-100).
    expect(report.failure?.detail).not.toMatch(/chown|chmod/);
    for (const value of Object.values(VALUES)) expect(report.failure?.detail).not.toContain(value);

    // THE NEXT RUN FINISHES IT (RDA-116). The file already has its retired name, and that used
    // to be read as "retired": the service user kept every credential for good.
    const again = adoptDryRun(install, io);
    expect(again.pre.envAlreadyRetired).toBe(true);
    expect(applyMigration(migrationSteps(again.pre, again.layout, again.manifest), again.pre, io).ok).toBe(true);
    expect(io.access.get(join(install.from, RETIRED_ENV))).toEqual({ owner: 'root', group: 'root', mode: 0o600 });
  });

  test('the rendered environment carries not one of them', () => {
    const install = makeInstall();
    const { io, layout } = adoptFully(install);
    const env = io.readFile(layout.envFile) ?? '';
    for (const value of Object.values(VALUES)) expect(env).not.toContain(value);
    // What it carries instead is the PATH of the one key that is named as a path.
    expect(env).toContain('PUBLICATION_API_KEY_FILE');
  });

  test('no value reaches any report, description or error', () => {
    const install = makeInstall();
    const done = adoptFully(install);
    const printed = [
      ...done.migrationLines,
      ...done.applyLines,
      ...migrationSteps(done.pre, done.layout, done.manifest).map(describeMigration),
      JSON.stringify(done.manifest),
    ].join('\n');
    for (const value of Object.values(VALUES)) expect(printed).not.toContain(value);
    // …while the KEYS are named, because an operator has to know where each one went.
    for (const key of MIGRATED_CREDENTIALS) expect(printed).toContain(key);
  });

  test('a credential with nowhere to go is REFUSED, never silently left behind', () => {
    // The value survives — nothing here deletes anything — but a museum whose provider key
    // was quietly dropped at retirement has a daemon that boots and cannot reach its provider,
    // and nothing on disk says why.
    const adopted = adoptDryRun(makeInstall());
    // A layout derived from a declaration that names no credential files at all. `adopt`'s
    // own inference never produces one — it asks the layout where each credential goes — but
    // `migrationSteps` is an exported door and this is what a caller reaching it with a
    // hand-built declaration would hand it. A guard whose only value is for a future caller
    // has to be reachable BY one, so it is asked here directly.
    const stripped = { ...adopted.manifest, secrets: {}, publication_api: { url: adopted.manifest.publication_api.url, public_url: adopted.manifest.publication_api.public_url } };
    expect(() => migrationSteps(adopted.pre, derive(stripped as InstanceManifest), adopted.manifest)).toThrow(
      /names no file for it/,
    );
  });

  test('an install whose API address is internal is refused, naming the key, until the fragment states it', () => {
    // RDA-098: the old daemon wrote that address into its pages, so nothing on the host knows the
    // one a visitor uses. Taken silently, adoption would go on publishing 127.0.0.1.
    const install = makeInstall();
    const path = join(install.from, PRE_INSTANCE_ENV);
    writeFileSync(path, readFileSync(path, 'utf8').replace(/^PUBLICATION_API_URL=.*$/m, 'PUBLICATION_API_URL=http://127.0.0.1:3100/v2'), 'utf8');
    expect(() => adoptDryRun(install)).toThrow(/publication_api\.public_url is not declared[\s\S]*--declare/);
  });

  test('an EMPTY assignment is not a credential and is not migrated', () => {
    const install = makeInstall();
    const path = join(install.from, PRE_INSTANCE_ENV);
    writeFileSync(path, readFileSync(path, 'utf8').replace(/^PI_ENV=.*$/m, 'PI_ENV=""'), 'utf8');
    const { pre, manifest } = adoptDryRun(install);
    expect(Object.keys(pre.credentials).sort()).not.toContain('PI_ENV');
    expect(Object.keys(manifest.secrets ?? {})).not.toContain('PI_ENV');
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 3. Idempotence — a second adopt is a row of skips
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('a second adoption of the same instance', () => {
  test('reads the retired env, infers the SAME declaration, and writes nothing', () => {
    const install = makeInstall();
    const first = adoptFully(install);

    const second = adoptDryRun(install, first.io);
    expect(second.pre.envAlreadyRetired).toBe(true);
    expect(second.manifest).toEqual(first.manifest);

    const steps = migrationSteps(second.pre, second.layout, second.manifest);
    const report = applyMigration(steps, second.pre, second.io);
    expect(report.ok).toBe(true);
    // NOT ONE BYTE. The two `systemctl` steps are re-issued on purpose (re-asserting that a
    // superseded daemon is not running is the safe direction), so the property is stated on
    // the steps that WRITE: none of them may be carried out a second time.
    expect(
      report.outcomes.filter(outcome => outcome.status === 'done' && movesBytes(outcome.step)).map(outcome => outcome.step.kind),
    ).toEqual([]);
    expect(report.changed).toBe(false);
  });

  test('and the provisioning it hands over to writes nothing either', () => {
    const install = makeInstall();
    const first = adoptFully(install);
    const actions = plan(first.layout, first.manifest, observe(first));
    expect(actions.filter(action => !(action.kind === 'file' && action.disposition === 'awaiting'))).toEqual([]);
  });

  test('a declaration on disk that DIFFERS from the inference is refused, not overwritten', () => {
    const install = makeInstall();
    const first = adoptFully(install);
    const hand = `${JSON.stringify({ ...first.manifest, description: 'edited by an operator' }, null, 2)}\n`;
    first.io.writeFile(first.layout.manifestPath, hand, 0o640);

    const second = adoptDryRun(install, first.io);
    const report = applyMigration(migrationSteps(second.pre, second.layout, second.manifest), second.pre, second.io);
    expect(report.ok).toBe(false);
    expect(report.failure?.detail).toContain('NOT what adoption infers');
    // And the operator's file is exactly as they left it.
    expect(first.io.readFile(first.layout.manifestPath)).toBe(hand);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 3b. Stopped anywhere, run again (RDA-116, RDA-092)
 * ──────────────────────────────────────────────────────────────────────────────────── */

/** The io's doors that change the host: where an adoption can stop. */
const MUTATING_DOORS = ['mkdir', 'writeFile', 'symlink', 'rename', 'chown', 'chmod', 'unlink', 'exec'] as const;

/** `io`, stopped at its `stopAt`-th change (0: never): that call and every later one throw. */
function interrupted(io: RecordingIo, stopAt: number): { io: AdoptIo; changes: () => number } {
  let changes = 0;
  const doors = Object.fromEntries(
    MUTATING_DOORS.map(door => [
      door,
      (...args: unknown[]) => {
        changes += 1;
        if (stopAt > 0 && changes >= stopAt) throw new Error('the machine stopped');
        return (io[door] as (...forwarded: unknown[]) => unknown)(...args);
      },
    ]),
  );
  return { io: { ...io, ...doors } as AdoptIo, changes: () => changes };
}

/** What each program would read now: the enabled vhosts, and the daemon's environment and table. */
function onDisk(install: Install): { web: string; daemon: string } {
  const read = (path: string) => (existsSync(path) ? `${path}\n${readFileSync(path, 'utf8')}` : `${path} ABSENT`);
  const enabled = (install.overlay.paths as { vhost_enabled_dir: string }).vhost_enabled_dir;
  const vhosts = existsSync(enabled) ? readdirSync(enabled).sort().map(name => read(join(enabled, name))) : [];
  const config = join(install.prefix, 'etc/dedalo_sites/instances/example');
  return { web: vhosts.join('\n'), daemon: [read(join(config, 'env')), read(join(config, 'sites.json'))].join('\n') };
}

/** `io`, remembering what each program LOADED: a program reads its files at that moment only. */
function withPrograms(install: Install, io: RecordingIo): { io: RecordingIo; running: { web: string; daemon: string } } {
  const running = { web: '', daemon: '' };
  const exec = (argv: readonly string[]): ExecResult => {
    const line = argv.join(' ');
    if (/^systemctl reload (nginx|apache2)/.test(line)) running.web = onDisk(install).web;
    if (/^systemctl (re)?start dedalo-site-builder@/.test(line)) running.daemon = onDisk(install).daemon;
    return io.exec(argv);
  };
  return { io: { ...io, exec }, running };
}

/** `provision adopt`, whole: the real CLI and modules, with only the host's io stubbed. */
function adoptByCli(install: Install, io: RecordingIo, stopAt = 0) {
  const fragment = join(install.prefix, 'fragment.json');
  writeFileSync(fragment, JSON.stringify(install.overlay));
  const stopping = interrupted(io, stopAt);
  const lines: string[] = [];
  const deps: ProvisionDeps = {
    ...hostDeps(),
    loadFleet: dir => ({ dir, members: [], layouts: [], refusals: [], ignored: [] }) as unknown as ReturnType<ProvisionDeps['loadFleet']>,
    adoptIo: () => stopping.io,
    hostIo: () => stopping.io,
    // Asked of the host itself: a question is not a change the run can stop at, and nobody waits here.
    daemonDownReason: daemon => daemonDownReason(daemon, { exec: io.exec, ...servedSocket(daemon) }, () => {}),
    liveSlices: () => [],
    observeLabels: () => undefined,
    observeHost: (layout, manifest) => observe({ install, io, layout, manifest } as Adopted),
  };
  const say = (line: string) => void lines.push(line);
  const argv = ['adopt', '--instance', 'example', '--from', install.from, '--unit', install.unitPath, '--declare', fragment];
  const code = run([...argv, '--config-dir', join(install.prefix, 'etc/dedalo_sites/instances')], { deps, out: say, err: say });
  return { code, lines: lines.join('\n'), changes: stopping.changes() };
}

/** Every path of the host, its bytes or link target and its recorded owner — prefix- and hash-free. */
function hostImage(install: Install, io: RecordingIo): Record<string, string> {
  const image: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      // A half-made turn HOME is archived there and made again (S3-HOME), and that rebuild also
      // makes the CLI's empty directory, which on a new HOME the first run makes.
      if (/agents\/(retired\/s\d+-turn\.|s\d+\/turn\/state\/claude$)/.test(path)) continue;
      const facts = io.stat(path) as PathFacts;
      const body = facts.type === 'symlink' ? readlinkSync(path) : facts.type === 'file' ? readFileSync(path, 'utf8') : '';
      image[path.slice(install.prefix.length)] = `${facts.type} ${facts.owner}:${facts.group} ${body}`.replaceAll(install.prefix, '').replace(/[0-9a-f]{64}/g, 'HASH').replace(/file:\d+:\d+:[\d.]+/g, 'FILE');
      if (facts.type === 'dir') walk(path);
    }
  };
  walk(install.prefix);
  return image;
}

/** The same museum behind the other web server. */
function behind(install: Install, server: 'nginx' | 'apache'): Install {
  if (server === 'nginx') return install;
  const under = (path: string) => join(install.prefix, path);
  const paths = { ...(install.overlay.paths as object), vhost_dir: under('etc/apache2/sites-available'), vhost_enabled_dir: under('etc/apache2/sites-enabled') };
  return { ...install, overlay: { ...install.overlay, web: { server, group: 'www-data' }, paths } as AdoptOverlay };
}

describe('an adoption that would leave the museum dark says so before it changes anything', () => {
  const vhostDir = (install: Install) => (install.overlay.paths as { vhost_enabled_dir: string }).vhost_enabled_dir;

  test('RDA-859: a credential the daemon would refuse is refused before the first change, by name and never by value', () => {
    const install = makeInstall();
    const env = join(install.from, PRE_INSTANCE_ENV);
    writeFileSync(env, readFileSync(env, 'utf8').replace(/^OPENCODE_ENV=.*$/m, 'OPENCODE_ENV=OPENCODE_CONFIG=ZZsecret-path'));
    const io = makeIo(install);
    const before = hostImage(install, io);
    const run = adoptByCli(install, io);
    expect({ code: run.code, changes: run.changes }).toEqual({ code: EXIT.REFUSED, changes: 0 });
    expect(run.lines).toContain("OPENCODE_ENV names 'OPENCODE_CONFIG'");
    expect(run.lines).not.toContain('ZZsecret-path');
    const { '/fragment.json': _declared, ...after } = hostImage(install, io);
    expect(after).toEqual(before);
  });

  test('RDA-859: a daemon that dies after its start is a failed adoption, never "adopted"', () => {
    const install = makeInstall();
    const io = makeIo(install);
    const dying: RecordingIo = {
      ...io,
      exec: argv => {
        const result = io.exec(argv);
        if (argv[0] === 'systemctl' && argv[1] === 'start') io.host.unitActive = false;
        return result;
      },
    };
    const run = adoptByCli(install, dying);
    expect(run.code).toBe(EXIT.FAILED);
    expect(run.lines).toContain('was started and does not serve');
    expect(run.lines).toContain('journalctl -u dedalo-site-builder@example');
    expect(run.lines).not.toContain('example: adopted.');
  });

  for (const server of ['apache', 'nginx'] as const) {
    test(`RDA-1617: ${server}: a wildcard name ${server === 'apache' ? 'takes the site from its new vhost, so it refuses the adoption' : 'loses to an exact one, so it refuses nothing'}`, () => {
      const install = behind(makeInstall(), server);
      const site = SITES[0]!;
      const wildcard = `*.${site.domain.split('.').slice(1).join('.')}`;
      const file = join(vhostDir(install), '000-museum.conf');
      write(file, server === 'nginx'
        ? `server {\n  listen 80;\n  server_name zz.invalid ${wildcard};\n}\n`
        : `<VirtualHost *:80>\n  ServerName zz.invalid\n  ServerAlias ${wildcard}\n</VirtualHost>\n`);
      const io = makeIo(install);
      const run = adoptByCli(install, io);
      if (server === 'nginx') expect(run.lines).toContain('example: adopted.');
      else {
        expect({ code: run.code, changes: run.changes }).toEqual({ code: EXIT.REFUSED, changes: 0 });
        expect(run.lines).toContain(`through ${wildcard}: edit it`);
        expect(run.lines).toContain(site.domain);
        expect(run.lines).not.toContain(`mv ${file}`);
      }
    });
  }

  test('RDA-1617: the Apache wildcard rule: * and ?, the whole name, no case', () => {
    const takes = (pattern: string) => apacheWildcardTakes(pattern, 'coins.museum.org');
    expect(['*', '*.museum.org', 'coins.*', '*.MUSEUM.org', 'c?ins.museum.org', '*coins*org', 'c*m*g'].map(takes)).toEqual(Array(7).fill(true));
    expect(['museum.org', '*.museum.or', '?.museum.org', 'coins.museum.org?', '*x*', 'coins.museum.org.*', '*org*org'].map(takes)).toEqual(Array(7).fill(false));
  });

  for (const server of ['nginx', 'apache'] as const) {
    test(`RDA-806: ${server}: a hand-written vhost still enabled for a declared site refuses the adoption, and gone lets it pass`, () => {
      const install = behind(makeInstall(), server);
      const site = SITES[0]!;
      const file = join(vhostDir(install), '000-museum.conf');
      const text = server === 'nginx'
        ? `server {\n  listen 80;\n  # server_name old.example.org;\n  server_name ${site.domain} other.example.org;\n}\n`
        : `<VirtualHost *:80>\n  ServerName ${site.domain}:80\n  ServerAlias other.example.org\n</VirtualHost>\n`;
      write(file, text);
      // A neighbour's vhost, for another name, is nobody's business here.
      write(join(vhostDir(install), 'neighbour.conf'), text.replaceAll(site.domain, 'neighbour.example.org'));
      const io = makeIo(install);
      const refused = adoptByCli(install, io);
      expect({ code: refused.code, changes: refused.changes }).toEqual({ code: EXIT.REFUSED, changes: 0 });
      expect(refused.lines).toContain(`${file}  (${site.domain})`);
      expect(refused.lines).toContain('also serves other.example.org');
      expect(refused.lines).not.toContain('neighbour.conf');
      rmSync(file);
      expect(adoptByCli(install, io).lines).toContain('example: adopted.');
    });
  }
});

describe('an adoption stopped at any point goes on when it is run again', () => {
  for (const server of ['nginx', 'apache'] as const) {
    test(`${server}: stopped at EVERY change in turn, the second run ends on the host an uninterrupted one makes`, () => {
      const whole = behind(makeInstall(), server);
      const wholeIo = makeIo(whole);
      const reference = adoptByCli(whole, wholeIo);
      expect(reference.lines).toContain('example: adopted.');
      // The served links are the service user's: a web server that follows a link only when it and
      // its target share an owner (`SymLinksIfOwnerMatch`) answers 403 over root's.
      for (const site of adoptDryRun(whole, wholeIo).layout.sites) {
        for (const surface of SURFACES) expect(wholeIo.stat(surfacePaths(site.webspace, surface).linkPath)?.owner).toBe(SERVICE_USER);
      }
      const expected = hostImage(whole, wholeIo);
      expect(reference.changes).toBeGreaterThan(50);

      const stuck: unknown[] = [];
      for (let stopAt = 1; stopAt <= reference.changes; stopAt += 1) {
        const install = behind(makeInstall(), server);
        const { io, running } = withPrograms(install, makeIo(install));
        const first = adoptByCli(install, io, stopAt);
        expect({ stopAt, code: first.code }).toEqual({ stopAt, code: EXIT.FAILED });
        const second = adoptByCli(install, io);
        const image = hostImage(install, io);
        const differs = [...new Set([...Object.keys(expected), ...Object.keys(image)])].filter(path => expected[path] !== image[path]);
        // And what RUNS is what is written: a file changed before the stop is still loaded after it.
        const stale = Object.entries(onDisk(install)).filter(([program, bytes]) => running[program as 'web' | 'daemon'] !== bytes);
        differs.push(...stale.map(([program]) => `${program} still runs what it loaded before`));
        if (second.code !== reference.code || differs.length > 0) stuck.push({ stopAt, code: second.code, differs: differs.slice(0, 6), said: second.lines.split('stopped at').slice(1).join('').slice(0, 500) });
        rmSync(install.prefix, { recursive: true, force: true });
      }
      expect(stuck).toEqual([]);
    }, 300_000);
  }
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 3c. A converged host whose declaration is edited: what RUNS follows what is declared
 * ──────────────────────────────────────────────────────────────────────────────────── */

interface Museum {
  readonly install: Install;
  readonly io: RecordingIo;
  readonly running: { web: string; daemon: string };
  readonly manifest: InstanceManifest;
}

/** One adopted, converged museum behind either web server. */
function convergedMuseum(server: 'nginx' | 'apache', serving?: object): Museum {
  const base = behind(makeInstall(), server);
  const install = serving ? { ...base, overlay: { ...base.overlay, serving } as AdoptOverlay } : base;
  const { io, running } = withPrograms(install, makeIo(install));
  const adopted = adoptByCli(install, io);
  expect(adopted.lines).toContain('example: adopted.');
  const manifest = JSON.parse(readFileSync(join(install.prefix, 'etc/dedalo_sites/instances/example/instance.json'), 'utf8')) as InstanceManifest;
  return { install, io, running, manifest };
}

/** `provision <verb> --instance example` over an edited declaration, stopped at `stopAt` (0: never). */
function provision(museum: Museum, manifest: InstanceManifest, stopAt = 0, verb: 'apply' | 'check' = 'apply', io: RecordingIo = museum.io) {
  const { install } = museum;
  const layout = derive(manifest);
  const member = { instance: 'example', manifestPath: layout.manifestPath, manifest, layout };
  const stopping = interrupted(io, stopAt);
  const lines: string[] = [];
  const deps: ProvisionDeps = {
    ...hostDeps(),
    loadFleet: dir => ({ dir, members: [member], layouts: [layout], refusals: [], ignored: [] }) as unknown as ReturnType<ProvisionDeps['loadFleet']>,
    adoptIo: () => stopping.io,
    hostIo: () => stopping.io,
    // Asked of the host itself: a question is not a change the run can stop at, and nobody waits here.
    daemonDownReason: daemon => daemonDownReason(daemon, { exec: io.exec, ...servedSocket(daemon) }, () => {}),
    liveSlices: () => [],
    observeLabels: () => undefined,
    observeHost: (at, declared) => observe({ install, io, layout: at, manifest: declared } as Adopted),
  };
  const say = (line: string) => void lines.push(line);
  const code = run([verb, '--instance', 'example'], { deps, out: say, err: say });
  return { code, lines: lines.join('\n'), changes: stopping.changes() };
}

/** Edits that change what the web server serves AND what the daemon reads. */
function edited(manifest: InstanceManifest): InstanceManifest {
  const serving = { ...manifest.serving, prod: { tls: { mode: 'none' } } };
  return { ...manifest, serving, limits: { ...manifest.limits, build_timeout_ms: 123_000 } } as InstanceManifest;
}

/** The programs that do not hold the bytes on disk. */
function staleProgramsOf({ install, running }: Museum): string[] {
  return Object.entries(onDisk(install)).filter(([program, bytes]) => running[program as 'web' | 'daemon'] !== bytes).map(([program]) => program);
}

for (const server of ['nginx', 'apache'] as const) {
  describe(`${server}: 'converged' is said of what runs, not of what was written`, () => {
    test('RDA-092: an apply stopped at EVERY change in turn is finished by the next one', () => {
      const whole = convergedMuseum(server);
      const total = provision(whole, edited(whole.manifest)).changes;
      expect(total).toBeGreaterThan(8);
      expect(onDisk(whole.install).daemon).toContain('123000');
      expect(staleProgramsOf(whole)).toEqual([]);

      for (let stopAt = 1; stopAt <= total; stopAt += 1) {
        for (const next of ['the edit', 'the edit withdrawn'] as const) {
          const museum = convergedMuseum(server);
          expect(provision(museum, edited(museum.manifest), stopAt).code).toBe(EXIT.FAILED);
          // Withdrawn: A → B → A. The files say A again whether or not a program loaded B.
          const wanted = next === 'the edit' ? edited(museum.manifest) : museum.manifest;
          const again = provision(museum, wanted);
          expect({ stopAt, next, code: again.code, stale: staleProgramsOf(museum) }).toEqual({ stopAt, next, code: EXIT.OK, stale: [] });
          expect(provision(museum, wanted, 0, 'check').code).toBe(EXIT.OK);
          rmSync(museum.install.prefix, { recursive: true, force: true });
        }
      }
    }, 300_000);

    test('RDA-092: an edit loaded and then withdrawn by a run that stops is not taken for never loaded', () => {
      const edits = { web: ['serving'], daemon: ['limits'] } as const;
      for (const [program, fields] of Object.entries(edits) as ['web' | 'daemon', readonly ('serving' | 'limits')[]][]) {
        for (let stopAt = 1, done = false; !done; stopAt += 1) {
          const museum = convergedMuseum(server);
          const loadedBefore = museum.running[program];
          const edit = { ...museum.manifest, ...Object.fromEntries(fields.map(field => [field, edited(museum.manifest)[field]])) } as InstanceManifest;
          // The program loads the edit, and the run stops before that is recorded.
          const unrecorded: RecordingIo = {
            ...museum.io,
            writeFile: (path, body, mode) => {
              if (path.endsWith('/loaded.json') && museum.running[program] !== loadedBefore) throw new Error('the machine stopped');
              museum.io.writeFile(path, body, mode);
            },
          };
          expect(provision(museum, edit, 0, 'apply', unrecorded).code).toBe(EXIT.FAILED);
          // Withdrawn, by a run that stops as well: the files say A again, the program holds B.
          done = provision(museum, museum.manifest, stopAt).code === EXIT.OK;
          const last = provision(museum, museum.manifest).code;
          expect({ program, stopAt, code: last, stale: staleProgramsOf(museum) }).toEqual({ program, stopAt, code: EXIT.OK, stale: [] });
          rmSync(museum.install.prefix, { recursive: true, force: true });
        }
      }
    }, 300_000);

    test('RDA-092: a failed configuration test is tried again, and a host with no record is loaded once', () => {
      const museum = convergedMuseum(server);
      const failing: RecordingIo = {
        ...museum.io,
        // The parser quotes the file it refuses; a terminal must not run what it quotes.
        exec: argv => (/^(nginx -t|apachectl configtest)$/.test(argv.join(' ')) ? { code: 1, stdout: '', stderr: 'bad \u001b[2J\u009b2J line' } : museum.io.exec(argv)),
      };
      const failed = provision(museum, edited(museum.manifest), 0, 'apply', failing);
      expect(failed.code).toBe(EXIT.FAILED);
      expect(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(failed.lines)).toBe(false);
      expect(staleProgramsOf(museum)).toEqual(['web']);
      expect(provision(museum, edited(museum.manifest), 0, 'check').code).toBe(EXIT.DRIFT);
      expect(provision(museum, edited(museum.manifest)).code).toBe(EXIT.OK);
      expect(staleProgramsOf(museum)).toEqual([]);

      // A host an earlier version left: right files, no receipt, and programs nobody restarted.
      rmSync(join(museum.install.prefix, 'etc/dedalo_sites/instances/example/loaded.json'));
      museum.running.web = museum.running.daemon = 'what was loaded long ago';
      expect(provision(museum, edited(museum.manifest)).code).toBe(EXIT.OK);
      expect(staleProgramsOf(museum)).toEqual([]);
    });

    test('RDA-101/102: a draft surface turned off is reported until it is retired, and never leaves a link to nothing', () => {
      const museum = convergedMuseum(server);
      const off = { ...museum.manifest, serving: { ...museum.manifest.serving, preprod: { ...museum.manifest.serving.preprod, enabled: false } } } as InstanceManifest;
      const layout = derive(off);
      const site = layout.sites[0]!;
      for (const verb of ['check', 'apply'] as const) {
        const said = provision(museum, off, 0, verb);
        expect([EXIT.DRIFT, EXIT.REFUSED]).toContain(said.code as 1 | 3);
        expect(said.lines).toContain(site.vhostEnabledPaths.preprod);
        // The site is still declared: nobody is told to move the webspace it is served from.
        expect(said.lines).not.toContain('<webspace>');
      }
      // The file moved out and its link forgotten: a dangling include, still reported.
      for (const each of layout.sites) rmSync(each.vhostPaths.preprod);
      expect(provision(museum, off).lines).toContain(site.vhostEnabledPaths.preprod);
      for (const each of layout.sites) rmSync(each.vhostEnabledPaths.preprod);
      expect(provision(museum, off).code).toBe(EXIT.OK);
      expect(provision(museum, off, 0, 'check').code).toBe(EXIT.OK);
    });

    test('RDA-102: a museum declared with no drafts enables no vhost that was never written', () => {
      const tls = { mode: 'letsencrypt', account_email: 'ops@example.org' };
      const museum = convergedMuseum(server, { preprod: { enabled: false, auth: { mode: 'none' } }, prod: { tls } });
      const { vhostEnabledDir, sites } = derive(museum.manifest);
      const links = readdirSync(vhostEnabledDir);
      expect(links).toHaveLength(sites.length);
      expect(links.filter(name => !existsSync(join(vhostEnabledDir, name)))).toEqual([]);
    });

    test('RDA-120: a changed domain is refused while the releases are in the old webspace, and accepted once moved', () => {
      const museum = convergedMuseum(server);
      const [first, ...others] = museum.manifest.sites ?? [];
      const moved = { ...museum.manifest, sites: [{ ...first!, domain: 'new.example.org' }, ...others] } as InstanceManifest;
      const before = hostImage(museum.install, museum.io);
      const refused = provision(museum, moved);
      expect(refused.code).toBe(EXIT.REFUSED);
      expect(refused.lines).toContain("Changing a site's domain");
      expect(hostImage(museum.install, museum.io)).toEqual(before);

      const at = (manifest: InstanceManifest) => derive(manifest).sites.find(site => site.slug === first!.slug)!.webspace;
      museum.io.rename(at(museum.manifest), at(moved));
      expect(provision(museum, moved).code).toBe(EXIT.OK);
      expect(onDisk(museum.install).daemon).toContain('new.example.org');
      expect(staleProgramsOf(museum)).toEqual([]);
    });

    test('RDA-111: a declared certificate that is not there refuses the plan before a byte is written', () => {
      const museum = convergedMuseum(server);
      const pair = { certificate: join(museum.install.prefix, 'tls/cert.pem'), key: join(museum.install.prefix, 'tls/key.pem') };
      const files = { ...museum.manifest, serving: { ...museum.manifest.serving, prod: { tls: { mode: 'files', ...pair } } } } as InstanceManifest;
      museum.io.host.certificates = new Set([pair.certificate]);
      const before = hostImage(museum.install, museum.io);
      const refused = provision(museum, files);
      expect([refused.code, refused.lines.includes(pair.key), refused.lines.includes(pair.certificate)]).toEqual([EXIT.REFUSED, true, false]);
      expect(hostImage(museum.install, museum.io)).toEqual(before);
      museum.io.host.certificates.add(pair.key);
      expect(provision(museum, files).code).toBe(EXIT.OK);
      expect(onDisk(museum.install).web).toContain(pair.certificate);
    });
  });
}

describe('RDA-399: a site that left the declaration', () => {
  test('its agent state is archived by the next run wherever the first one stopped', () => {
    for (let stopAt = 1, done = false; !done; stopAt += 1) {
      const museum = convergedMuseum('nginx');
      const { agentStateRoot, retiredDir } = derive(museum.manifest);
      const homes = () => readdirSync(agentStateRoot).filter(name => /^s\d+$/.test(name));
      expect(homes()).toHaveLength(SITES.length);
      const dropped = { ...museum.manifest, sites: museum.manifest.sites?.slice(0, 1) } as InstanceManifest;
      // Its vhosts are the operator's to retire, so a finished run is REFUSED, never FAILED.
      done = provision(museum, dropped, stopAt).code === EXIT.REFUSED;
      expect(provision(museum, dropped).code).toBe(EXIT.REFUSED);
      const archived = existsSync(retiredDir) ? readdirSync(retiredDir).filter(name => /^s\d+\./.test(name)) : [];
      expect({ stopAt, homes: homes().length, archived: archived.length }).toEqual({ stopAt, homes: 1, archived: 1 });
      rmSync(museum.install.prefix, { recursive: true, force: true });
    }
  }, 300_000);
});

describe('RDA-111: a museum whose first certificate does not exist yet', () => {
  test('nginx: the challenge is served first, the run says what is awaited, and the next one serves the site', () => {
    const museum = convergedMuseum('nginx');
    const site = derive(museum.manifest).sites[0]!;
    museum.io.host.certificates = new Set();
    const waiting = provision(museum, museum.manifest);
    expect(waiting.code).toBe(EXIT.REFUSED);
    expect(waiting.lines).toContain(`certificate for '${site.domain}' is not on this host`);
    const challenge = readFileSync(site.vhostPaths.prod, 'utf8');
    // No certificate path the parser would open, and the challenge's directory is answered.
    expect(challenge).not.toMatch(/^\s*ssl_certificate/m);
    expect(challenge).toContain('/.well-known/acme-challenge/');
    expect(staleProgramsOf(museum)).toEqual([]);
    expect(provision(museum, museum.manifest, 0, 'check').code).toBe(EXIT.REFUSED);

    museum.io.host.certificates = new Set(certificatePaths(derive(museum.manifest)));
    expect(provision(museum, museum.manifest).code).toBe(EXIT.OK);
    expect(readFileSync(site.vhostPaths.prod, 'utf8')).toMatch(/^\s*ssl_certificate /m);
    expect(staleProgramsOf(museum)).toEqual([]);
  });

  test('apache: without a certificate the site stays on port 80, challenge answered; with it, HTTPS is ours', () => {
    const museum = convergedMuseum('apache');
    const site = derive(museum.manifest).sites[0]!;
    const challenge = new RegExp(`^\\s*Alias "?/\\.well-known/acme-challenge/?"? "?${site.webspace}/`, 'm');
    museum.io.host.certificates = new Set();
    const waiting = provision(museum, museum.manifest);
    expect(waiting.code).toBe(EXIT.REFUSED);
    expect(waiting.lines).toContain(`certificate for '${site.domain}' is not on this host`);
    const plain = readFileSync(site.vhostPaths.prod, 'utf8');
    expect(plain).toMatch(challenge);
    expect(plain).toMatch(/^\s*DocumentRoot /m);
    expect(plain).not.toMatch(/^\s*(SSLCertificate|Redirect)/m);

    museum.io.host.certificates = new Set(certificatePaths(derive(museum.manifest)));
    expect(provision(museum, museum.manifest).code).toBe(EXIT.OK);
    const [http, https] = readFileSync(site.vhostPaths.prod, 'utf8').split('<VirtualHost *:443>');
    expect(http).toMatch(challenge);
    // mod_alias runs a Redirect before an Alias: what is redirected must not include the challenge.
    const redirect = new RegExp(/^\s*RedirectMatch permanent "(.*?)" /m.exec(http as string)?.[1] as string);
    expect(redirect.test('/.well-known/acme-challenge/token')).toBe(false);
    expect(['/', '/a/b.html', '/.well-known/other'].map(path => redirect.test(path))).toEqual([true, true, true]);
    expect(https).toContain(`DocumentRoot "${site.linkPath('prod')}"`);
    expect(https).toMatch(/^\s*SSLCertificateFile /m);
  });

  test('apache: a certbot copy of the vhost is named until it is retired, and never while it is the only HTTPS (RDA-626)', () => {
    const museum = convergedMuseum('apache');
    const layout = derive(museum.manifest);
    const site = layout.sites[0]!;
    const copy = site.vhostPaths.prod.replace(/\.conf$/, '-le-ssl.conf');
    const link = join(layout.vhostEnabledDir, basename(copy));
    writeFileSync(copy, '<IfModule mod_ssl.c>\n<VirtualHost *:443>\n</VirtualHost>\n</IfModule>\n');
    symlinkSync(copy, link);
    const seen = provision(museum, museum.manifest, 0, 'check');
    expect(seen.code).toBe(EXIT.DRIFT);
    expect(seen.lines).toContain(`${link}   (enabled)   (the HTTPS copy certbot made of site '${site.slug}'s vhost)`);
    expect(seen.lines).toContain('run that first, then retire the copy');
    expect(provision(museum, museum.manifest).code).toBe(EXIT.REFUSED);

    museum.io.host.certificates = new Set();
    expect(provision(museum, museum.manifest, 0, 'check').lines).not.toContain('certbot');
    museum.io.host.certificates = new Set(certificatePaths(layout));

    rmSync(link);
    rmSync(copy);
    expect(provision(museum, museum.manifest, 0, 'check').code).toBe(EXIT.OK);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 3d. What adoption never assumes, and never tells root to run
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('RDA-112: who may read the drafts is stated, never assumed', () => {
  const PROD = { tls: { mode: 'letsencrypt', account_email: 'ops@example.org' } };
  const adoptWith = (serving: object) => {
    const base = makeInstall();
    const install = { ...base, overlay: { ...base.overlay, serving } as AdoptOverlay };
    const io = makeIo(install);
    writeFileSync(join(install.prefix, 'fragment.json'), JSON.stringify(install.overlay));
    const before = hostImage(install, io);
    return { ...adoptByCli(install, io), before, after: hostImage(install, io) };
  };

  for (const [what, serving] of [
    ['nothing about drafts', { prod: PROD }],
    ['a preprod block with no auth', { preprod: { enabled: true }, prod: PROD }],
  ] as const) {
    test(`a fragment that states ${what} is refused, by name, with nothing written`, () => {
      const refused = adoptWith(serving);
      expect(refused.code).toBe(EXIT.REFUSED);
      expect(refused.lines).toContain('serving.preprod.auth');
      expect(refused.after).toEqual(refused.before);
    });
  }

  test('a stated "none" is said back as what it is: public drafts', () => {
    const stated = adoptWith({ preprod: { auth: { mode: 'none' } }, prod: PROD });
    expect(stated.lines).toMatch(/drafts\s+PUBLIC/);
  });
});

describe('RDA-100: nothing printed is a command over a tree an agent writes', () => {
  /** A command word followed, on the same line, by a path under one of the agent-writable trees. */
  const commandOver = (text: string, trees: readonly string[]): string[] =>
    text.split('\n').filter(line => /(^|[`(\s])(jq|cp|mv|rm|ln|chown|chmod|cat|tee|find)\s+[-./'"<]/.test(line) && trees.some(tree => line.includes(tree)));

  test('the shared-inode halt, a broken site.json, a filesystem boundary and a refused revocation say it in words', () => {
    const install = makeInstall();
    const io = makeIo(install);
    const trees = [install.workspaces, install.preprodRoot, install.prodRoot, install.webspaceBase, install.from];
    const said: string[] = [];

    const adopted = adoptDryRun(install, io);
    applyMigration(migrationSteps(adopted.pre, adopted.layout, adopted.manifest), adopted.pre, io);
    const proofs = plan(adopted.layout, adopted.manifest, observe(adopted)).filter(action => action.kind === 'exec' && action.step === 'shared_inode_proof');
    expect(proofs.length).toBeGreaterThan(0);
    // The reason is read beside the workspace it is about: judged as if it named it.
    said.push(...proofs.map(action => `${install.workspaces}: ${action.reason}`));

    const crossing = makeInstall();
    const crossingIo = makeIo(crossing);
    const noRename = { ...crossingIo, rename: () => { throw Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' }); } };
    const blocked = adoptByCli(crossing, noRename);
    expect(blocked.lines).toContain('Copy the whole tree yourself');
    said.push(blocked.lines);
    trees.push(crossing.workspaces, crossing.preprodRoot, crossing.prodRoot, crossing.webspaceBase, crossing.from);

    const broken = makeInstall();
    writeFileSync(join(broken.workspaces, SITES[0]!.slug, 'site.json'), '{ not json');
    const unread = adoptByCli(broken, makeIo(broken));
    expect(unread.lines).toContain('is not valid JSON');
    said.push(unread.lines);
    trees.push(broken.workspaces, broken.from);

    expect(commandOver(said.join('\n'), trees)).toEqual([]);
    // CONTROL: the measure sees the text this replaced.
    expect(commandOver(`Run \`jq . '${broken.workspaces}/x/site.json'\``, trees)).toHaveLength(1);
  });

  test('RDA-116: the hand copy that boundary asks for is where the next run goes on', () => {
    const install = makeInstall();
    const io = makeIo(install);
    const crossing = { ...io, rename: () => { throw Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' }); } };
    expect(adoptByCli(install, crossing).code).toBe(EXIT.FAILED);
    // The operator moves every tree the message names, one per run, exactly as it says.
    const { pre, layout, manifest } = adoptDryRun(install, io);
    for (const step of migrationSteps(pre, layout, manifest)) {
      if (step.kind !== 'relocate' || !existsSync(step.from)) continue;
      mkdirSync(dirname(step.to), { recursive: true });
      io.rename(step.from, step.to);
      const next = adoptByCli(install, { ...crossing, rename: (from, to) => (from.endsWith(PRE_INSTANCE_ENV) ? io.rename(from, to) : crossing.rename()) });
      expect(next.lines).not.toContain('cannot be adopted');
    }
    const done = adoptByCli(install, io);
    expect([done.code, done.lines.includes('example: adopted.')]).toEqual([EXIT.OK, true]);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 4. The serving check FAILS on each of the three things that can go wrong
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('the post-migration serving check', () => {
  /** Adopt for real, then break exactly one thing, then re-run the same expectations. */
  function afterBreaking(mutate: (install: Install, adopted: Adopted) => void): ReturnType<typeof verifyServing> {
    const install = makeInstall();
    const adopted = adoptDryRun(install);
    const expectations = expectationsFor(adopted.layout, adopted.served, adopted.io);
    expect(verifyServing(expectations, adopted.io).ok).toBe(true);
    mutate(install, adopted);
    return verifyServing(expectations, adopted.io);
  }

  test('FAILS when a served symlink dangles', () => {
    const report = afterBreaking(install => {
      const { link } = legacySurface(install, 'prod', SITES[0]!.slug);
      rmSync(join(dirname(link), readlinkSync(link)), { recursive: true, force: true });
    });
    expect(report.ok).toBe(false);
    expect(report.failed.flatMap(describeVerdict).join('\n')).toContain('dangles');
  });

  test('FAILS when the target exists but is EMPTY', () => {
    const report = afterBreaking(install => {
      const { link } = legacySurface(install, 'prod', SITES[0]!.slug);
      unlinkSync(join(dirname(link), readlinkSync(link), 'index.html'));
    });
    expect(report.ok).toBe(false);
    expect(report.failed.flatMap(describeVerdict).join('\n')).toContain('EMPTY');
  });

  test('FAILS when the served release disagrees with what site.json says is published', () => {
    const report = afterBreaking(install => {
      const { link, store } = legacySurface(install, 'prod', SITES[0]!.slug);
      write(join(store, 'someone-elses-release', 'index.html'), 'x\n');
      unlinkSync(link);
      symlinkSync(relative(dirname(link), join(store, 'someone-elses-release')), link);
    });
    expect(report.ok).toBe(false);
    const text = report.failed.flatMap(describeVerdict).join('\n');
    expect(text).toContain("serves release 'someone-elses-release'");
    expect(text).toContain(RELEASES.prod);
  });

  test("an install whose prod link ALREADY disagrees with site.json is caught BEFORE anything is written", () => {
    // The expectation for production comes from `site.json`'s `published.release` and never
    // from the link being checked. Reading it off the link would make the production half of
    // this verifier unfalsifiable — it would agree with itself by construction — and the one
    // install it must refuse is exactly this one: after the migration nobody could tell a
    // pre-existing disagreement from one the migration caused, so "done" becomes unsayable.
    const install = makeInstall();
    const { link, store } = legacySurface(install, 'prod', SITES[0]!.slug);
    write(join(store, 'a-release-nobody-published', 'index.html'), 'x\n');
    unlinkSync(link);
    symlinkSync(relative(dirname(link), join(store, 'a-release-nobody-published')), link);

    const adopted = adoptDryRun(install);
    const report = verifyServing(expectationsFor(adopted.layout, adopted.served, adopted.io), adopted.io);
    expect(report.ok).toBe(false);
    const text = report.failed.flatMap(describeVerdict).join('\n');
    expect(text).toContain("serves release 'a-release-nobody-published'");
    expect(text).toContain(RELEASES.prod);
    expect(text).toContain("site.json's published.release");
  });

  test('a site that was never published expects a PLACEHOLDER, and that is checkable too', () => {
    const install = makeInstall({ published: false });
    const adopted = adoptDryRun(install);
    const expectations = expectationsFor(adopted.layout, adopted.served, adopted.io);
    expect(verifyServing(expectations, adopted.io).ok).toBe(true);

    // Point it at a release it never published: the check catches the OTHER direction too.
    const { link, store } = legacySurface(install, 'prod', SITES[0]!.slug);
    write(join(store, 'sneaked-in', 'index.html'), 'x\n');
    unlinkSync(link);
    symlinkSync(relative(dirname(link), join(store, 'sneaked-in')), link);
    const report = verifyServing(expectations, adopted.io);
    expect(report.ok).toBe(false);
    expect(report.failed.flatMap(describeVerdict).join('\n')).toContain('never been published');
  });

  test('A SITE THAT WAS NEVER PUBLISHED OR PREVIEWED IS NORMAL, not a refusal', () => {
    // The daemon that shipped created a surface's link on its FIRST promote, so a museum
    // with a drafted-but-unbuilt site simply has no link for it. Reading that as "this
    // surface is broken" refused adoption for a HEALTHY install, before writing anything,
    // over a site nobody had finished — and there was no flag and no repair, because there
    // was nothing wrong.
    const install = makeInstall();
    for (const surface of SURFACES) {
      const { link, store } = legacySurface(install, surface, SITES[0]!.slug);
      unlinkSync(link);
      rmSync(store, { recursive: true, force: true });
    }
    // …and the site's own manifest agrees: it claims no published release.
    const manifestPath = join(install.workspaces, SITES[0]!.slug, 'site.json');
    const document = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    document.published = null;
    writeFileSync(manifestPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');

    const adopted = adoptDryRun(install);
    const expectations = expectationsFor(adopted.layout, adopted.served, adopted.io);
    const report = verifyServing(expectations, adopted.io);
    expect(report.failed.flatMap(describeVerdict)).toEqual([]);
    expect(report.ok).toBe(true);

    // The OTHER site is untouched and still held to what it serves — the tolerance is per
    // surface, not a switch that turns the check off.
    expect(
      expectations
        .filter(entry => entry.mustBeServed)
        .map(entry => `${entry.slug}/${entry.surface}`)
        .sort(),
    ).toEqual(SURFACES.map(surface => `${SITES[1]!.slug}/${surface}`).sort());
  });

  test('…but a site whose manifest CLAIMS a release and has no link is still a refusal', () => {
    // The tolerance may not extend one inch further: a site that says it published
    // something and has nothing serving it is the exact disagreement this check exists for.
    const install = makeInstall();
    const { link } = legacySurface(install, 'prod', SITES[0]!.slug);
    unlinkSync(link);

    const adopted = adoptDryRun(install);
    const report = verifyServing(expectationsFor(adopted.layout, adopted.served, adopted.io), adopted.io);
    expect(report.ok).toBe(false);
    expect(report.failed.flatMap(describeVerdict).join('\n')).toContain('does not exist');
  });

  test('after the migration, every declared surface must have a link — placeholder or not', () => {
    // The tolerance is for what was found BEFORE. Afterwards the provisioner has created a
    // placeholder for every declared site, so the second measurement holds the host to it.
    const install = makeInstall();
    for (const surface of SURFACES) {
      const { link, store } = legacySurface(install, surface, SITES[0]!.slug);
      unlinkSync(link);
      rmSync(store, { recursive: true, force: true });
    }
    const manifestPath = join(install.workspaces, SITES[0]!.slug, 'site.json');
    const document = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    document.published = null;
    writeFileSync(manifestPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');

    const adopted = adoptDryRun(install);
    const expectations = expectationsFor(adopted.layout, adopted.served, adopted.io);
    for (const entry of relocateExpectations(expectations, adopted.layout)) {
      expect({ slug: entry.slug, surface: entry.surface, mustBeServed: entry.mustBeServed }).toEqual({
        slug: entry.slug,
        surface: entry.surface,
        mustBeServed: true,
      });
    }
  });

  test('an expectation for a webspace this instance does not own is refused outright', () => {
    const install = makeInstall();
    const adopted = adoptDryRun(install);
    expect(() =>
      expectationsFor(adopted.layout, [{ slug: 'collection', webspace: '/srv/somebody-else', publishedRelease: null }], adopted.io),
    ).toThrow(/not\s+one of instance/);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 5. Refusals
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('adoption refuses rather than guessing', () => {
  test('an install directory with no environment file at all', () => {
    const install = makeInstall();
    unlinkSync(join(install.from, PRE_INSTANCE_ENV));
    expect(() => adoptDryRun(install)).toThrow(/holds neither/);
  });

  test('a unit that states no User=', () => {
    const install = makeInstall();
    write(install.unitPath, ['[Service]', 'ExecStart=/usr/bin/bun run start', ''].join('\n'));
    expect(() => adoptDryRun(install)).toThrow(/states no 'User='/);
  });

  test('an environment file the shared parser cannot read', () => {
    const install = makeInstall();
    const path = join(install.from, PRE_INSTANCE_ENV);
    writeFileSync(path, `${readFileSync(path, 'utf8')}this is not an assignment\n`, 'utf8');
    expect(() => adoptDryRun(install)).toThrow(/cannot read \(line/);
  });

  test('a site manifest with no domain', () => {
    const install = makeInstall();
    write(join(install.workspaces, 'collection', 'site.json'), '{"slug":"collection"}\n');
    expect(() => adoptDryRun(install)).toThrow(/has no domain/);
  });

  test('and the default unit path is the one the retired installer used', () => {
    expect(LEGACY_UNIT_PATH.endsWith('/dedalo-site-builder.service')).toBe(true);
  });
});

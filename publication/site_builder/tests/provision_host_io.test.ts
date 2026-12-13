/**
 * THE REAL HOST I/O — the seam `tests/provision_apply.test.ts` deliberately replaces.
 *
 * That gate drives every apply through a FAKE `ProvisionIo`, which is right: it is about
 * the PLAN, and a plan gate that touched a real machine could not run in a suite. But it
 * means `hostIo()` itself — the only code in the subsystem that writes to a host — was
 * never executed by anything. Coverage said so: the whole function was unrun, and the
 * chown-failure throw survived a mutation sweep. It is the same shape as the earlier
 * parseManifest-vs-derive defect, one altitude up: a gate that routes around the thing it
 * is named for.
 *
 * The `$2y$` prefix was the sharpest case. `tests/provision_apply.test.ts` asserts it
 * against `const HASH_PREFIX = '$2y$fake$'` — a value the test itself computes and its own
 * fake returns — so an htpasswd full of `$2b$` hashes, which not every crypt(3) a museum's
 * distro ships will accept, would have shipped green.
 *
 * WHAT THIS FILE CAN AND CANNOT DO. It writes into its own scratch corner as the user
 * running the suite: modes, atomicity, the hash and the exec wrapper are all real here.
 * `chown` to another owner is not — that needs root — so the chown assertion is the one
 * that matters without it: a chown that FAILS must throw rather than be quietly skipped,
 * which is provable by naming an owner that does not exist.
 */

import { describe, test, expect, afterEach } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmdirSync, fstatSync, fsyncSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { SCRATCH_ROOT } from './fixtures/instance';
import * as applyModule from '../src/provision/apply';
import { chmodNoFollow, hostIo, vhostStamps, writeFileAtomic } from '../src/provision/apply';
import { stamp } from '../src/provision/hash';
import { hostDeps } from '../src/provision/cli';
import { adoptIo } from '../src/provision/adopt';
import { removalIo } from '../src/provision/remove';
import { gatePin, mkdirPinned, type PinOptions, renamePinned, syncOf } from '../src/provision/pinned_path';

/** This gate's own corner, outside every root, so no reset walks over it. */
const GATE_DIR = join(SCRATCH_ROOT, 'host_io_gate');

afterEach(() => rmSync(GATE_DIR, { recursive: true, force: true }));

function dir(): string {
  mkdirSync(GATE_DIR, { recursive: true });
  return GATE_DIR;
}

/**
 * THE GATES-ONLY SEAMS ARE A STRUCTURE (review of 61fbefb4c6 #2): a door honours options only
 * when `gatePin` registered them (pinned_path.ts optionsOf — anything else throws, however it
 * is spelled). This census holds the one way in: no module under src/ imports `gatePin` — by
 * any import form (named, aliased, namespace, dynamic, require). The violations, or [].
 */
function gatePinImports(files: readonly { file: string; text: string }[]): string[] {
  const found: string[] = [];
  for (const { file, text } of files) {
    if (file.endsWith('pinned_path.ts')) continue;
    // every static import FROM pinned_path, whatever its line breaks: its bindings by source name
    for (const m of text.matchAll(/\bimport\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]*pinned_path)['"]/g)) {
      const clause = m[2] as string;
      if (/\*\s+as\b/.test(clause)) found.push(`${file}: namespace import of ${m[3]}`);
      const named = clause.match(/\{([\s\S]*)\}/)?.[1] ?? '';
      for (const binding of named.split(',').map((b) => b.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]))
        if (binding === 'gatePin') found.push(`${file}: imports gatePin`);
    }
    // any other way to reach the module: import(...) / require(...)
    if (/\b(import|require)\s*\(\s*['"`][^'"`]*pinned_path/.test(text)) found.push(`${file}: loads pinned_path dynamically`);
    // the name itself anywhere else (a re-export, a property read off a namespace)
    if (/\bgatePin\b/.test(text.replace(/\bimport\s+[\s\S]*?from\s+['"][^'"]*['"]/g, ''))) found.push(`${file}: names gatePin`);
  }
  return [...new Set(found)];
}

describe('the file writer', () => {
  test('creates the file with the FINAL mode — never briefly wider', () => {
    // A minted token is written this way. "Briefly world-readable" is not a smaller version
    // of the problem: on a shared host it is the whole of it.
    const path = join(dir(), 'secret');
    hostIo().writeFile(path, 'a-minted-token\n', 0o600);
    expect(statSync(path).mode & 0o7777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).toBe('a-minted-token\n');
  });

  test('the requested mode survives the process umask, because it is asserted after the write', () => {
    // `writeFileSync` honours the umask on CREATION, so a mode carrying a bit the umask
    // strips — 0660, which is the daemon SOCKET's mode in §3's matrix — comes out 0640 on
    // an ordinary umask 022 host unless the explicit chmod puts it back. The group bit is
    // the whole access decision for that socket: the engine reaches the daemon because it
    // group-owns it.
    const previous = process.umask(0o022);
    try {
      const path = join(dir(), 'group-readable-and-writable');
      hostIo().writeFile(path, 'x', 0o660);
      expect((statSync(path).mode & 0o7777).toString(8)).toBe('660');
    } finally {
      process.umask(previous);
    }
  });

  test('a rewrite is atomic — the reader sees the old bytes or the new ones', () => {
    const path = join(dir(), 'vhost.conf');
    hostIo().writeFile(path, 'server { listen 80; }\n', 0o644);
    hostIo().writeFile(path, 'server { listen 443; }\n', 0o644);
    expect(readFileSync(path, 'utf8')).toBe('server { listen 443; }\n');
    // And no temporary is left behind — a `.tmp` beside a vhost is a file the web server
    // may or may not read depending on its include glob.
    expect(readdirSync(GATE_DIR)).toEqual(['vhost.conf']);
  });

  test('a write whose RENAME fails leaves no temporary behind', () => {
    // The temporary really is created here and the rename really does fail — a directory
    // standing where the file should be. A `.dedalo-provision.tmp` left beside a vhost is a
    // file the web server may or may not read depending on its include glob, and it would
    // carry the bytes of whatever was being written, secrets included.
    const path = join(dir(), 'occupied');
    mkdirSync(path, { recursive: true });
    expect(() => hostIo().writeFile(path, 'a-minted-token', 0o600)).toThrow();
    expect(readdirSync(GATE_DIR).sort()).toEqual(['occupied']);
  });

  test('a write into a directory that does not exist fails and creates nothing', () => {
    const path = join(GATE_DIR, 'no-such-directory', 'file');
    mkdirSync(GATE_DIR, { recursive: true });
    expect(() => hostIo().writeFile(path, 'x', 0o644)).toThrow();
    expect(existsSync(join(GATE_DIR, 'no-such-directory'))).toBe(false);
    expect(readdirSync(GATE_DIR)).toEqual([]);
  });
});

/**
 * RCX-113 — ROOT WRITES THROUGH NOTHING A DIRECTORY'S OWNER PLANTED.
 *
 * `provision apply` is root, and three of the directories it writes a marker into are NOT
 * root's: the workspaces root and every webspace are the daemon's (the agent identities can
 * write the first too). The old writer created `.<name>.dedalo-provision.<pid>.tmp` with a plain
 * `writeFileSync` (O_CREAT|O_TRUNC, links followed) and then `chmod`ed that PATH: whoever owned
 * the directory planted a symlink at that name — the pid is a small range, or read from /proc —
 * and root truncated the link's target, wrote `<instance>\n` over it and set it 0644.
 * /etc/shadow, a sudoers file, any root credential.
 *
 * The law now: the temporary's name is 128 random bits; it is opened O_CREAT|O_EXCL|O_NOFOLLOW,
 * so a name that exists — a file, a link, a dangling link — is a refusal and is never opened;
 * the mode is set on the HANDLE; and `chmod` opens its path O_NOFOLLOW and sets the mode on the
 * handle too, so a directory swapped for a link after it was looked at is refused, not followed.
 */
describe('RCX-113: a planted link is never written or chmodded through', () => {
  const VICTIM_BODY = 'root:$6$a-credential-root-must-keep\n';

  /** A file standing for /etc/shadow: outside the written directory, 0600. */
  function victim(): string {
    const path = join(dir(), 'victim-outside');
    writeFileSync(path, VICTIM_BODY, { mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  }

  function owned(): string {
    const path = join(dir(), 'daemon-owned-root');
    mkdirSync(path, { recursive: true });
    return path;
  }

  test("a link at the old writer's temporary name is not followed: the target keeps its bytes and its mode", () => {
    const target = victim();
    const root = owned();
    const marker = join(root, '.dedalo_site_builder_instance');
    // The plant: every name the pid-derived scheme could produce for THIS process.
    // (`.<basename>…`, and the marker's own name starts with a dot.)
    symlinkSync(target, join(root, `..dedalo_site_builder_instance.dedalo-provision.${process.pid}.tmp`));
    hostIo().writeFile(marker, 'myinstance\n', 0o644);
    expect(readFileSync(target, 'utf8')).toBe(VICTIM_BODY);
    expect(statSync(target).mode & 0o7777).toBe(0o600);
    expect(lstatSync(marker).isFile()).toBe(true);
    expect(readFileSync(marker, 'utf8')).toBe('myinstance\n');
  });

  test('chmod never follows a link: a path swapped for one is refused and the target keeps its mode', () => {
    const target = victim();
    const link = join(owned(), 'swapped-after-the-look');
    symlinkSync(target, link);
    expect(() => hostIo().chmod(link, 0o644)).toThrow(/symlink|link/);
    expect(statSync(target).mode & 0o7777).toBe(0o600);
    // …and it still does its job on what is really there: a file, a directory.
    const file = join(owned(), 'a-file');
    writeFileSync(file, 'x', { mode: 0o600 });
    hostIo().chmod(file, 0o640);
    expect(statSync(file).mode & 0o7777).toBe(0o640);
    const directory = join(owned(), 'a-directory');
    mkdirSync(directory, { mode: 0o700 });
    hostIo().chmod(directory, 0o2750);
    expect(statSync(directory).mode & 0o7777).toBe(0o2750);
  });

  test('the temporary is created EXCLUSIVELY: a name that already exists — file, link, dangling link — is refused, never opened', () => {
    const write = (applyModule as unknown as { writeFileAtomic: (path: string, body: string, mode: number, temporary?: string) => void }).writeFileAtomic;
    expect(typeof write).toBe('function');
    const target = victim();
    const root = owned();
    const marker = join(root, 'marker');
    const plants: readonly (readonly [string, (at: string) => void])[] = [
      ['a link to a file', at => symlinkSync(target, at)],
      ['a dangling link', at => symlinkSync(join(dir(), 'created-by-root-nowhere'), at)],
      ['a regular file', at => writeFileSync(at, 'planted', { mode: 0o666 })],
    ];
    for (const [name, plant] of plants) {
      const temporary = join(root, `.planted-${name.replace(/ /g, '-')}`);
      plant(temporary);
      expect(() => write(marker, 'myinstance\n', 0o644, temporary)).toThrow(/EEXIST/);
      // Not ours, so not removed either: what was planted is still exactly what was planted.
      expect(lstatSync(temporary).isSymbolicLink() || readFileSync(temporary, 'utf8') === 'planted').toBe(true);
      expect(existsSync(marker)).toBe(false);
    }
    expect(readFileSync(target, 'utf8')).toBe(VICTIM_BODY);
    expect(statSync(target).mode & 0o7777).toBe(0o600);
    expect(existsSync(join(dir(), 'created-by-root-nowhere'))).toBe(false);
  });

  test('the temporary name cannot be guessed: 128 random bits, no pid, a new one every time', () => {
    const nameFor = (applyModule as unknown as { temporaryNameFor: (path: string) => string }).temporaryNameFor;
    expect(typeof nameFor).toBe('function');
    const names = new Set(Array.from({ length: 64 }, () => nameFor('/srv/site_builder/workspaces/.marker')));
    expect(names.size).toBe(64);
    for (const name of names) {
      expect(name).toMatch(/^\/srv\/site_builder\/workspaces\/\.\.marker\.dedalo-provision\.[0-9a-f]{32}\.tmp$/);
      expect(name).not.toContain(`.${process.pid}.`);
    }
  });
});

describe('RCY-286: the observer reads WHOSE each candidate vhost is from the stamp inside it', () => {
  test("an 'ab-x' vhost (carrying 'ab''s prefix) reads as 'ab-x'; an enabled link reads through to its file; an unstamped one has no entry", () => {
    const available = join(dir(), 'sites-available');
    const enabled = join(dir(), 'sites-enabled');
    mkdirSync(available, { recursive: true });
    mkdirSync(enabled, { recursive: true });
    const write = (name: string, instance: string | null) =>
      writeFileSync(join(available, name), instance === null ? 'server {}\n' : stamp('vhost', instance, 'server {}\n'));
    write('dedalo-site-ab-museo.conf', 'ab');
    write('dedalo-site-ab-x-coleccion.conf', 'ab-x');
    write('dedalo-site-ab-handmade.conf', null);
    write('dedalo-site-other-thing.conf', 'other'); // not ab's prefix: never read
    symlinkSync(join(available, 'dedalo-site-ab-x-coleccion.conf'), join(enabled, 'dedalo-site-ab-x-coleccion.conf'));
    symlinkSync(join(available, 'dedalo-site-ab-museo.conf'), join(enabled, 'dedalo-site-ab-museo.conf'));
    const listings = { [available]: readdirSync(available).sort(), [enabled]: readdirSync(enabled).sort() };
    expect(vhostStamps(listings, 'dedalo-site-ab-')).toEqual({
      [join(available, 'dedalo-site-ab-museo.conf')]: 'ab',
      [join(available, 'dedalo-site-ab-x-coleccion.conf')]: 'ab-x',
      [join(enabled, 'dedalo-site-ab-museo.conf')]: 'ab',
      [join(enabled, 'dedalo-site-ab-x-coleccion.conf')]: 'ab-x',
    });
  });
});

describe('the password hash is the one a museum web server will actually read', () => {
  test("it is bcrypt, and it is spelled $2y$ — not the $2b$ most libraries emit", () => {
    // Apache's htpasswd and nginx's auth_basic both read `$2y$`; `$2b$` is not recognised
    // by every crypt(3) a museum's distro might ship. The hashes are identical otherwise,
    // which is exactly why this can only be caught by looking at the real one.
    const hash = hostIo().hashPassword('a-preview-password');
    expect(hash.startsWith('$2y$')).toBe(true);
    expect(hash).not.toContain('$2b$');
    // A REAL bcrypt hash, not a prefix on something else: it verifies.
    expect(Bun.password.verifySync('a-preview-password', hash)).toBe(true);
    expect(Bun.password.verifySync('the-wrong-password', hash)).toBe(false);
    // Three bcrypt operations at the production cost (12) ON PURPOSE — the real hash is
    // the point. ~1 s on a desk; GitHub ci 41327866839 measured 5237 ms against Bun's
    // 5000 ms default on a contended runner. The cap is sized to the work, not widened.
  }, 30000);

  test('two hashes of one password differ — the salt is real', () => {
    const io = hostIo();
    expect(io.hashPassword('same')).not.toBe(io.hashPassword('same'));
    // two cost-12 hashes: same reasoning as above
  }, 30000);
});

/**
 * RCX-113, THE RESIDUAL — ROOT REACHES THE DIRECTORY IT WRITES IN PINNED (src/provision/pinned_path.ts).
 *
 * Closing the final component left every component above it resolved by path: the owner of an
 * INTERMEDIATE directory plants (or swaps in) a link, and root's mkdir -p / chown / rename /
 * symlink / write / chmod / unlink lands wherever it points. Every row here plants the link at an
 * intermediate component and asserts two things: the door REFUSES, and nothing outside the tree
 * was touched. This suite is not root, so the scratch tree is "not root's alone" exactly as a
 * daemon-owned root is on a host — the default law (only a link in a root-only directory is
 * followed) refuses it without any test seam.
 */
describe('RCX-113 residual: an intermediate component is never walked by path', () => {
  const SECRET = 'root:$6$a-credential-root-must-keep\n';
  // Numeric, on purpose: `chown` takes ids, and a CI container's uid has no passwd entry to name.
  const ME = String(process.getuid?.() ?? 0);
  const MY_GROUP = String(process.getgid?.() ?? 0);
  const REFUSAL = /symbolic link in a directory that is not root's alone/;

  /**
   * <gate>/tree/real/…      the daemon-owned tree root is asked to work in
   * <gate>/outside/shadow   what must never be touched (0600), and <gate>/outside/b/ (a landing spot)
   * <gate>/tree/mid         → <gate>/outside   THE PLANT, at an intermediate component
   */
  function scene(): { tree: string; outside: string; shadow: string; mid: string } {
    const base = realpathSync(dir());
    const tree = join(base, 'tree');
    const outside = join(base, 'outside');
    mkdirSync(join(tree, 'real', 'b'), { recursive: true });
    mkdirSync(join(outside, 'b'), { recursive: true });
    const shadow = join(outside, 'shadow');
    writeFileSync(shadow, SECRET, { mode: 0o600 });
    chmodSync(shadow, 0o600);
    const mid = join(tree, 'mid');
    symlinkSync(outside, mid);
    return { tree, outside, shadow, mid };
  }

  /** Everything under `outside`, as names + bytes/modes: the "nothing was touched" witness. */
  function snapshot(root: string): string {
    const rows: string[] = [];
    const visit = (path: string): void => {
      const entry = lstatSync(path);
      rows.push(`${path.slice(root.length)} ${entry.mode.toString(8)} ${entry.isFile() ? readFileSync(path, 'utf8') : ''}`);
      if (entry.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
    };
    visit(root);
    return rows.join('\n');
  }

  test('mkdir -p through a planted link is refused; nothing is created behind it', () => {
    const { outside, mid } = scene();
    const before = snapshot(outside);
    expect(() => hostIo().mkdir(join(mid, 'new', 'deep'))).toThrow(REFUSAL);
    expect(() => hostIo().mkdir(join(mid, 'b', 'deeper'))).toThrow(REFUSAL);
    expect(snapshot(outside)).toBe(before);
  });

  test('write, chmod and unlink through a planted link are refused; the file behind it keeps bytes, mode and existence', () => {
    const { outside, mid } = scene();
    const before = snapshot(outside);
    expect(() => hostIo().writeFile(join(mid, 'shadow'), 'owned\n', 0o644)).toThrow(REFUSAL);
    expect(() => hostIo().writeFile(join(mid, 'b', 'new-file'), 'owned\n', 0o644)).toThrow(REFUSAL);
    expect(() => hostIo().chmod(join(mid, 'shadow'), 0o666)).toThrow(REFUSAL);
    expect(() => hostIo().unlink(join(mid, 'shadow'))).toThrow(REFUSAL);
    expect(snapshot(outside)).toBe(before);
  });

  test('chown through a planted link is refused before any chown runs', () => {
    // Not root: a chown to ourselves SUCCEEDS on the unfixed door (and changes nothing a test
    // can see), so the refusal itself is the outcome — the walk stops before the child is spawned.
    const { mid } = scene();
    expect(() => hostIo().chown(join(mid, 'shadow'), ME, MY_GROUP)).toThrow(REFUSAL);
    expect(() => hostIo().chown(join(mid, 'b'), ME, MY_GROUP)).toThrow(REFUSAL);
  });

  test('symlink through a planted link is refused; no link appears behind it', () => {
    const { outside, mid } = scene();
    const before = snapshot(outside);
    expect(() => hostIo().symlink(join(mid, 'planted'), '/etc')).toThrow(REFUSAL);
    expect(snapshot(outside)).toBe(before);
  });

  test('rename is refused when EITHER side runs through a planted link; nothing moves', () => {
    const { tree, outside, mid } = scene();
    const mine = join(tree, 'real', 'mine');
    writeFileSync(mine, 'mine\n');
    const before = snapshot(outside);
    // into the outside tree
    expect(() => hostIo().rename(mine, join(mid, 'moved'))).toThrow(REFUSAL);
    expect(() => hostIo().rename(mine, join(mid, 'b', 'moved'))).toThrow(REFUSAL);
    // out of it (root would hand the daemon a root file)
    expect(() => hostIo().rename(join(mid, 'shadow'), join(tree, 'real', 'stolen'))).toThrow(REFUSAL);
    expect(snapshot(outside)).toBe(before);
    expect(readFileSync(mine, 'utf8')).toBe('mine\n');
    expect(existsSync(join(tree, 'real', 'stolen'))).toBe(false);
  });

  test('THE SWAP AFTER THE PIN: a directory replaced by a link once root holds it changes nothing — the work lands in the directory pinned', () => {
    // The race, driven: the moment the parent is pinned, its ancestor `a` is renamed away and a
    // link to the outside tree takes its name. A path would now resolve to outside/b/…
    // The first four doors CREATE `made`; the last four act on one that exists — and a twin of it
    // stands behind the link (outside/b/made), which is what a path would reach.
    const creating = ['writeFile', 'mkdir', 'symlink', 'rename'] as const;
    const existing = ['renameWithin', 'chown', 'chmod', 'unlink'] as const;
    for (const door of [...creating, ...existing]) {
      const { tree, outside } = scene();
      mkdirSync(join(tree, 'a', 'b'), { recursive: true });
      writeFileSync(join(tree, 'real', 'source'), 'payload\n');
      const path = join(tree, 'a', 'b', 'made');
      const acts = (existing as readonly string[]).includes(door);
      if (acts) {
        writeFileSync(join(tree, 'a', 'b', door === 'renameWithin' ? 'source' : 'made'), 'payload\n', { mode: 0o600 });
        if (door !== 'chown') writeFileSync(join(outside, 'b', door === 'renameWithin' ? 'source' : 'made'), 'twin\n', { mode: 0o600 });
      }
      const before = snapshot(outside);
      let swaps = 0;
      const io = hostIo(gatePin({
        onPinned: () => {
          if (swaps++ > 0) return;
          renameSync(join(tree, 'a'), join(tree, 'a.away'));
          symlinkSync(outside, join(tree, 'a'));
        },
      }));
      if (door === 'writeFile') io.writeFile(path, 'payload\n', 0o600);
      if (door === 'mkdir') io.mkdir(path);
      if (door === 'symlink') io.symlink(path, '/somewhere');
      if (door === 'rename') io.rename(join(tree, 'real', 'source'), path);
      if (door === 'renameWithin') io.rename(join(tree, 'a', 'b', 'source'), path);
      // By path this chown would name outside/b/made, which does not exist, and fail.
      if (door === 'chown') io.chown(path, ME, MY_GROUP);
      if (door === 'chmod') io.chmod(path, 0o640);
      if (door === 'unlink') io.unlink(path);
      expect(swaps, door).toBeGreaterThan(0);
      expect(snapshot(outside), door).toBe(before);
      const landed = join(tree, 'a.away', 'b', 'made');
      if (door === 'unlink') expect(existsSync(landed), door).toBe(false);
      else expect(lstatSync(landed), door).toBeDefined();
      if (door === 'chmod') expect(lstatSync(landed).mode & 0o7777).toBe(0o640);
      rmSync(GATE_DIR, { recursive: true, force: true });
    }
  });

  test('THE SWAP OF THE SOURCE SIDE of a rename across directories: root never moves a file out of the tree a link names', () => {
    // Both parents are pinned; then the SOURCE's directory `real` is renamed away and a link to the
    // outside tree takes its name. By path, `real/source` is now outside/source — a root file the
    // rename would hand to the daemon. With /proc/self/fd the source is named by HANDLE, so the
    // payload moves from the directory pinned; without it the by-path fallback must notice and refuse.
    const { tree, outside } = scene();
    mkdirSync(join(tree, 'a', 'b'), { recursive: true });
    writeFileSync(join(tree, 'real', 'source'), 'payload\n');
    writeFileSync(join(outside, 'source'), 'twin\n', { mode: 0o600 });
    const before = snapshot(outside);
    let swaps = 0;
    const io = hostIo(gatePin({
      onPinned: () => {
        if (swaps++ > 0) return;
        renameSync(join(tree, 'real'), join(tree, 'real.away'));
        symlinkSync(outside, join(tree, 'real'));
      },
    }));
    const dest = join(tree, 'a', 'b', 'made');
    const act = (): void => io.rename(join(tree, 'real', 'source'), dest);
    if (existsSync('/proc/self/fd')) {
      act();
      expect(readFileSync(dest, 'utf8')).toBe('payload\n');
      expect(existsSync(join(tree, 'real.away', 'source'))).toBe(false);
    } else {
      expect(act).toThrow(/was replaced while it was being walked/);
      expect(readFileSync(join(tree, 'real.away', 'source'), 'utf8')).toBe('payload\n');
      expect(existsSync(dest)).toBe(false);
    }
    expect(swaps).toBe(1);
    expect(snapshot(outside)).toBe(before);
  });

  test('THE macOS WINDOW (recorded limit, owner ruling 2026-12-06 #4): a swap between the by-path proof and the rename is DETECTED after it — refused loudly, naming the destination; a clean fallback rename passes', () => {
    // The by-path fallback is driven on every platform (byHandle: false + a non-Linux platform),
    // so Linux CI judges it too. The swap lands INSIDE the window (onRenameWindow): the source's
    // directory becomes a link to the outside tree, whose twin `source` the rename then moves.
    const cwd = process.cwd();
    const { tree, outside } = scene();
    mkdirSync(join(tree, 'a', 'b'), { recursive: true });
    writeFileSync(join(tree, 'real', 'clean'), 'clean\n');
    const fallback = { byHandle: false } as const;
    renamePinned(join(tree, 'real', 'clean'), join(tree, 'a', 'b', 'clean'), gatePin({ ...fallback, platform: 'darwin' }));
    expect(readFileSync(join(tree, 'a', 'b', 'clean'), 'utf8')).toBe('clean\n');

    writeFileSync(join(tree, 'real', 'source'), 'payload\n');
    writeFileSync(join(outside, 'source'), 'twin\n', { mode: 0o600 });
    let swaps = 0;
    const dest = join(tree, 'a', 'b', 'made');
    const act = (): void =>
      renamePinned(join(tree, 'real', 'source'), dest, gatePin({
        ...fallback,
        onRenameWindow: () => {
          swaps++;
          renameSync(join(tree, 'real'), join(tree, 'real.away'));
          symlinkSync(outside, join(tree, 'real'));
        },
        platform: 'darwin',
      }));
    expect(act).toThrow(`was replaced during the rename — '${dest}' may now hold an entry from outside the tree`);
    expect(swaps).toBe(1);
    // detected, not prevented — the recorded limit: the twin moved, the payload stayed
    expect(readFileSync(dest, 'utf8')).toBe('twin\n');
    expect(readFileSync(join(tree, 'real.away', 'source'), 'utf8')).toBe('payload\n');
    expect(process.cwd()).toBe(cwd);
  });

  test('THE macOS WINDOW, swapped back (review of 1d9bcca543 #2/#3/#4): a swap before the reference read, undone for the proof, and one undone after the rename are each still refused', () => {
    const cwd = process.cwd();
    const fallback = { byHandle: false } as const;
    const swapOut = (tree: string, outside: string): void => {
      renameSync(join(tree, 'real'), join(tree, 'real.away'));
      symlinkSync(outside, join(tree, 'real'));
    };
    const swapBack = (tree: string): void => {
      unlinkSync(join(tree, 'real'));
      renameSync(join(tree, 'real.away'), join(tree, 'real'));
    };
    const staged = (): { tree: string; outside: string; dest: string } => {
      rmSync(GATE_DIR, { recursive: true, force: true }); // scene() builds at one fixed place
      const { tree, outside } = scene();
      mkdirSync(join(tree, 'a', 'b'), { recursive: true });
      writeFileSync(join(tree, 'real', 'source'), 'payload\n');
      writeFileSync(join(outside, 'source'), 'twin\n', { mode: 0o600 });
      return { tree, outside, dest: join(tree, 'a', 'b', 'made') };
    };
    // #2/#3: out before the reference is read, back for the proof, out again in the window — the
    // reference is the pinned directory's own entry, so the moved twin is another inode
    const three = staged();
    expect(() =>
      renamePinned(join(three.tree, 'real', 'source'), three.dest, gatePin({
        ...fallback,
        onEntryRead: () => swapOut(three.tree, three.outside),
        onPinned: () => swapBack(three.tree),
        onRenameWindow: () => swapOut(three.tree, three.outside),
        platform: 'darwin',
      })),
    ).toThrow(`was replaced during the rename — '${three.dest}' may now hold an entry from outside the tree`);
    expect(readFileSync(three.dest, 'utf8')).toBe('twin\n');
    // #4: out in the window, BACK after the rename — the directory looks untouched, the entry is not
    const aba = staged();
    expect(() =>
      renamePinned(join(aba.tree, 'real', 'source'), aba.dest, gatePin({
        ...fallback,
        onRenameWindow: () => swapOut(aba.tree, aba.outside),
        onRenamed: () => swapBack(aba.tree),
        platform: 'darwin',
      })),
    ).toThrow(`was replaced during the rename — '${aba.dest}' may now hold an entry from outside the tree`);
    expect(readFileSync(aba.dest, 'utf8')).toBe('twin\n');
    expect(lstatSync(join(aba.tree, 'real')).isDirectory()).toBe(true);
    expect(process.cwd()).toBe(cwd);
  });

  test('THE GATES-ONLY SEAMS (review of 1d9bcca543 #5, 61fbefb4c6 #2): options no gate registered are REFUSED at every door, and no src module can register them', () => {
    // the outcome: a production-shaped caller handing an option (any spelling) is a throw, never honoured
    const target = join(dir(), 'never');
    const unregistered = { byHandle: false } as PinOptions;
    for (const call of [
      () => hostIo(unregistered).mkdir(target),
      () => hostIo({ trustedUid: 0 }).writeFile(join(dir(), 'f'), 'x', 0o600),
      () => mkdirPinned(target, unregistered),
      () => renamePinned(join(dir(), 'a'), join(dir(), 'b'), { platform: 'darwin' }),
      () => syncOf({ sync: () => {} }),
    ])
      expect(call).toThrow(/gates-only options .* reached a door from a caller that is not a gate — refused/);
    expect(existsSync(target)).toBe(false);
    // no options at all is production: honoured
    expect(syncOf({})).toBe(fsyncSync);
    // the one way in stays out of src/
    const SRC = join(import.meta.dir, '..', 'src');
    const files = readdirSync(SRC, { recursive: true })
      .map(String)
      .filter((file) => file.endsWith('.ts'))
      .map((file) => ({ file, text: readFileSync(join(SRC, file), 'utf8') }));
    expect(files.length).toBeGreaterThan(10);
    expect(files.some((f) => f.file.endsWith('pinned_path.ts') && f.text.includes('export function gatePin('))).toBe(true);
    expect(gatePinImports(files)).toEqual([]);
    // planted: every form of reaching it, multi-line and aliased included, is red
    for (const planted of [
      "import { gatePin } from './pinned_path';",
      "import {\n  mkdirPinned,\n  gatePin as pin,\n} from './pinned_path';",
      "import * as P from './pinned_path';",
      "const P = await import('./pinned_path');",
      "const P = require(\n  '../provision/pinned_path');",
      "export { gatePin } from './pinned_path';",
      'const p = io.gatePin;',
    ])
      expect([planted, gatePinImports([{ file: 'provision/x.ts', text: planted }]).length > 0]).toEqual([planted, true]);
    // control: the production import is clean
    expect(gatePinImports([{ file: 'provision/apply.ts', text: "import {\n  inPinnedParent,\n  type PinOptions,\n  renamePinned,\n} from './pinned_path';" }])).toEqual([]);
  });

  test('EVERY door hostIo() has is classified: read-only with its reason, or a path door probed against the planted link (exec included, for the directory it runs in)', () => {
    // The door set is READ from hostIo(), not listed: a door added tomorrow is in neither table
    // and is red here until someone says which it is — and, if it changes the host, proves it pinned.
    const READ_ONLY: Readonly<Record<string, string>> = {
      stat: 'lstat by path: reports what is there, changes nothing (a link reports as a link)',
      readFile: 'opens for reading only; never creates, truncates or re-modes',
      mintToken: 'random bytes; touches no file',
      hashPassword: 'a bcrypt hash; touches no file',
    };
    type Io = ReturnType<typeof hostIo>;
    // `exec` is a path door for the directory it runs a command IN (probed below: a refusal is
    // exit 126, never a run somewhere else). The ARGV is the other half, and it is not this io's:
    // the plan may not name a declared tree in one (assertPlanIsCoherent law 5, gated in
    // tests/lead1b_c4_apply.test.ts over the real plans).
    const PROBES: Readonly<Record<string, (io: Io, at: { mid: string; tree: string }) => void>> = {
      mkdir: (io, { mid }) => io.mkdir(join(mid, 'b', 'probe')),
      writeFile: (io, { mid }) => io.writeFile(join(mid, 'b', 'probe'), 'x', 0o600),
      symlink: (io, { mid }) => io.symlink(join(mid, 'b', 'probe'), '/etc'),
      chown: (io, { mid }) => io.chown(join(mid, 'shadow'), ME, MY_GROUP),
      chmod: (io, { mid }) => io.chmod(join(mid, 'shadow'), 0o666),
      rename: (io, { mid, tree }) => io.rename(join(mid, 'shadow'), join(tree, 'real', 'stolen')),
      unlink: (io, { mid }) => io.unlink(join(mid, 'shadow')),
      exec: (io, { mid }) => {
        const ran = io.exec(['touch', 'probe'], join(mid, 'b'));
        if (ran.code === 126) throw new Error(ran.stderr);
      },
    };
    const doors = Object.keys(hostIo()).sort();
    expect(doors.length).toBeGreaterThanOrEqual(12); // anti-vacuity: the real seam, not an empty object
    const classes = [READ_ONLY, PROBES].map(table => Object.keys(table));
    // Exactly one class per door: none unclassified, none stale, none in two.
    expect(doors.filter(door => classes.filter(names => names.includes(door)).length !== 1)).toEqual([]);
    expect(classes.flat().filter(door => !doors.includes(door))).toEqual([]);
    expect(Object.keys(READ_ONLY).sort()).toEqual(['hashPassword', 'mintToken', 'readFile', 'stat']);
    for (const door of doors.filter(name => PROBES[name] !== undefined)) {
      const { tree, outside, mid } = scene();
      const before = snapshot(outside);
      expect(() => (PROBES[door] as (io: Io, at: { mid: string; tree: string }) => void)(hostIo(), { mid, tree }), door).toThrow(REFUSAL);
      expect(snapshot(outside), door).toBe(before);
      rmSync(GATE_DIR, { recursive: true, force: true });
    }
  });

  test('RCY-108: EVERY io factory the CLI wires (hostDeps — adoptIo, removalIo, …) reaches its directories pinned: a door it spreads from hostIo() and OVERRIDES is probed as its own', () => {
    // The factory set is READ from hostDeps(): every dep named `*Io` builds an io the CLI hands
    // a verb. A factory added tomorrow is red here until it is built below and classified.
    const deps = hostDeps();
    const factories = Object.keys(deps).filter(name => /Io$/.test(name)).sort();
    expect(factories).toEqual(['adoptIo', 'hostIo', 'removalIo']);
    const BUILD: Readonly<Record<string, () => Record<string, unknown>>> = {
      hostIo: () => deps.hostIo() as unknown as Record<string, unknown>,
      adoptIo: () => deps.adoptIo() as unknown as Record<string, unknown>,
      removalIo: () => deps.removalIo(deps.adoptIo()) as unknown as Record<string, unknown>,
    };
    // Reads beyond hostIo's own, with their reason. Every other key is a door hostIo() already
    // classifies — and is PROBED again on this factory, because an override is a new door.
    const READS: Readonly<Record<string, string>> = {
      stat: 'lstat by path', readFile: 'read only', mintToken: 'no file', hashPassword: 'no file',
      readLink: 'readlink: reports a link target, changes nothing',
      readDir: 'readdir: lists names, changes nothing',
      readInstanceMarker: 'a never-blocking regular-file read',
    };
    type AnyIo = Record<string, (...args: unknown[]) => unknown>;
    const PROBE: Readonly<Record<string, (io: AnyIo, at: { mid: string; tree: string }) => unknown>> = {
      mkdir: (io, { mid }) => io.mkdir!(join(mid, 'b', 'probe')),
      writeFile: (io, { mid }) => io.writeFile!(join(mid, 'b', 'probe'), 'x', 0o600),
      symlink: (io, { mid }) => io.symlink!(join(mid, 'b', 'probe'), '/etc'),
      chown: (io, { mid }) => io.chown!(join(mid, 'shadow'), ME, MY_GROUP),
      chmod: (io, { mid }) => io.chmod!(join(mid, 'shadow'), 0o666),
      rename: (io, { mid, tree }) => io.rename!(join(mid, 'shadow'), join(tree, 'real', 'stolen')),
      unlink: (io, { mid }) => io.unlink!(join(mid, 'shadow')),
      exec: (io, { mid }) => {
        const ran = io.exec!(['touch', 'probe'], join(mid, 'b')) as { code: number; stderr: string };
        if (ran.code === 126) throw new Error(ran.stderr);
      },
    };
    let probed = 0;
    for (const factory of factories) {
      const doors = Object.keys((BUILD[factory] as () => Record<string, unknown>)()).sort();
      expect(doors.filter(door => (READS[door] === undefined) === (PROBE[door] === undefined)).map(door => `${factory}.${door}`)).toEqual([]);
      for (const door of doors.filter(name => PROBE[name] !== undefined)) {
        const { tree, outside, mid } = scene();
        const before = snapshot(outside);
        const io = (BUILD[factory] as () => Record<string, unknown>)() as AnyIo;
        expect(() => (PROBE[door] as (io: AnyIo, at: { mid: string; tree: string }) => unknown)(io, { mid, tree }), `${factory}.${door}`).toThrow(REFUSAL);
        expect(snapshot(outside), `${factory}.${door}`).toBe(before);
        rmSync(GATE_DIR, { recursive: true, force: true });
        probed++;
      }
    }
    expect(probed).toBe(3 * 8); // anti-vacuity: three factories, eight mutating doors each
  });

  test("removalIo's pinned unlink removes the sites-enabled LINK entry itself — never what it points at", () => {
    const { tree, shadow } = scene();
    const enabled = join(tree, 'real', 'b', 'dedalo-site-x-museo.conf');
    symlinkSync(shadow, enabled);
    removalIo(adoptIo()).unlink(enabled);
    expect([existsSync(enabled), readFileSync(shadow, 'utf8')]).toEqual([false, SECRET]);
  });

  test('a command runs IN the directory pinned: its "." is the inode walked to, a planted or swapped-in link never its working directory', () => {
    const { tree, outside, mid } = scene();
    mkdirSync(join(tree, 'a', 'b'), { recursive: true });
    const cwd = process.cwd();
    // In a real tree: the command's working directory is that directory, and `.` is it.
    const here = hostIo().exec(['pwd', '-P'], join(tree, 'a', 'b'));
    expect([here.code, here.stdout.trim()]).toEqual([0, join(tree, 'a', 'b')]);
    // A recursive walk over '.', for real (`--from` is GNU-only, so not here): exits 0, nothing outside touched.
    writeFileSync(join(tree, 'a', 'b', 'f'), 'x');
    const before = snapshot(outside);
    expect(hostIo().exec(['chown', '-R', '-P', ME, '.'], join(tree, 'a')).code).toBe(0);
    // A link on the way: the command DOES NOT RUN (126 + the refusal), nothing appears behind it.
    const refused = hostIo().exec(['touch', 'probe'], join(mid, 'b'));
    expect(refused.code).toBe(126);
    expect(refused.stderr).toMatch(REFUSAL);
    // The directory itself a link: refused too (never a command run in a link's target).
    symlinkSync(join(outside, 'b'), join(tree, 'real', 'linked'));
    expect(hostIo().exec(['touch', 'probe'], join(tree, 'real', 'linked')).code).toBe(126);
    // Absent: 126 and says so — apply's `absentOk` then reads it as "nothing to do yet".
    const absent = hostIo().exec(['touch', 'probe'], join(tree, 'real', 'not-created-yet'));
    expect([absent.code, /does not exist/.test(absent.stderr)]).toEqual([126, true]);
    expect(snapshot(outside)).toBe(before);
    // THE SWAP AFTER THE PIN: `a` renamed away and a link to the outside tree in its place — the
    // command still works in the directory pinned.
    let swaps = 0;
    const io = hostIo(gatePin({
      onPinned: () => {
        if (swaps++ > 0) return;
        renameSync(join(tree, 'a'), join(tree, 'a.away'));
        symlinkSync(outside, join(tree, 'a'));
      },
    }));
    expect(io.exec(['touch', 'made'], join(tree, 'a', 'b')).code).toBe(0);
    expect(swaps).toBe(1);
    expect(existsSync(join(tree, 'a.away', 'b', 'made'))).toBe(true);
    expect(snapshot(outside)).toBe(before);
    expect(process.cwd()).toBe(cwd);
    // Without a directory, exec is what it was.
    expect(hostIo().exec(['pwd', '-P']).stdout.trim()).toBe(realpathSync(cwd));
  });

  test('THE SWAP WHILE ENTERING: a component replaced by a link between its open and the move into it is refused — nothing is done there', () => {
    // `open(name, O_NOFOLLOW)` saw a real directory; the instant before `chdir(name)` it becomes a
    // link. The process would now stand in outside/b: the dev+ino proof is what says it does not.
    for (const door of ['writeFile', 'mkdir', 'symlink', 'chown', 'rename'] as const) {
      const { tree, outside } = scene();
      mkdirSync(join(tree, 'a', 'b'), { recursive: true });
      writeFileSync(join(tree, 'real', 'source'), 'payload\n');
      writeFileSync(join(outside, 'b', 'target'), 'twin\n', { mode: 0o600 });
      const before = snapshot(outside);
      let swaps = 0;
      const io = hostIo(gatePin({
        onEntering: name => {
          if (name !== 'b' || swaps++ > 0) return;
          renameSync(join(tree, 'a', 'b'), join(tree, 'a', 'b.away'));
          symlinkSync(join(outside, 'b'), join(tree, 'a', 'b'));
        },
      }));
      const cwd = process.cwd();
      const path = join(tree, 'a', 'b', door === 'chown' ? 'target' : 'made');
      const act = (): void => {
        if (door === 'writeFile') io.writeFile(path, 'payload\n', 0o600);
        if (door === 'mkdir') io.mkdir(join(path, 'deeper'));
        if (door === 'symlink') io.symlink(path, '/somewhere');
        if (door === 'chown') io.chown(path, ME, MY_GROUP);
        if (door === 'rename') io.rename(join(tree, 'real', 'source'), path);
      };
      expect(act, door).toThrow(/was replaced while it was being entered/);
      expect(swaps, door).toBe(1);
      expect(snapshot(outside), door).toBe(before);
      expect(process.cwd(), door).toBe(cwd);
      rmSync(GATE_DIR, { recursive: true, force: true });
    }
  });

  test("a link only ROOT could have placed is followed — and one in a group-writable directory is not", () => {
    // The trusted owner is injected (this suite's uid stands for root): `/srv -> /mnt/data/srv`.
    const { tree, outside, mid } = scene();
    const me = process.getuid?.() ?? -1;
    chmodSync(tree, 0o755);
    hostIo(gatePin({ trustedUid: me })).mkdir(join(mid, 'via-absolute-link'));
    expect(lstatSync(join(outside, 'via-absolute-link')).isDirectory()).toBe(true);
    symlinkSync('../outside/b', join(tree, 'relative'));
    hostIo(gatePin({ trustedUid: me })).writeFile(join(tree, 'relative', 'f'), 'x\n', 0o600);
    expect(readFileSync(join(outside, 'b', 'f'), 'utf8')).toBe('x\n');
    // Same link, same owner — but now the group may write the directory holding it.
    chmodSync(tree, 0o775);
    expect(() => hostIo(gatePin({ trustedUid: me })).mkdir(join(mid, 'never'))).toThrow(REFUSAL);
    expect(existsSync(join(outside, 'never'))).toBe(false);
    // A loop of trusted links ends as a refusal, not a hang.
    chmodSync(tree, 0o755);
    symlinkSync(join(tree, 'loop-b'), join(tree, 'loop-a'));
    symlinkSync(join(tree, 'loop-a'), join(tree, 'loop-b'));
    expect(() => hostIo(gatePin({ trustedUid: me })).mkdir(join(tree, 'loop-a', 'x'))).toThrow(/too many symbolic links/);
  });

  test('the doors still do their job in a real tree, and the working directory is put back — after a refusal too', () => {
    const { tree, mid } = scene();
    const cwd = process.cwd();
    const io = hostIo();
    io.mkdir(join(tree, 'real', 'x', 'y', 'z'));
    io.mkdir(join(tree, 'real', 'x', 'y', 'z')); // mkdir -p: an existing directory is fine
    expect(lstatSync(join(tree, 'real', 'x', 'y', 'z')).isDirectory()).toBe(true);
    io.writeFile(join(tree, 'real', 'x', 'file'), 'body\n', 0o640);
    io.chown(join(tree, 'real', 'x', 'file'), ME, MY_GROUP);
    io.rename(join(tree, 'real', 'x', 'file'), join(tree, 'real', 'x', 'y', 'file')); // across directories
    io.rename(join(tree, 'real', 'x', 'y', 'file'), join(tree, 'real', 'x', 'y', 'renamed')); // within one
    expect(readFileSync(join(tree, 'real', 'x', 'y', 'renamed'), 'utf8')).toBe('body\n');
    io.symlink(join(tree, 'real', 'x', 'link'), '/a/target');
    io.chown(join(tree, 'real', 'x', 'link'), ME, MY_GROUP); // the LINK: -h, a dangling target is no error
    io.unlink(join(tree, 'real', 'x', 'y', 'renamed'));
    expect(existsSync(join(tree, 'real', 'x', 'y', 'renamed'))).toBe(false);
    expect(() => io.mkdir(join(mid, 'x'))).toThrow(REFUSAL);
    expect(() => io.writeFile(join(tree, 'real', 'absent', 'f'), 'x', 0o600)).toThrow(/does not exist/);
    // A FILE at an intermediate component is a refusal too, and so is a relative path.
    expect(() => io.mkdir(join(tree, 'real', 'x', 'link', 'under'))).toThrow(REFUSAL);
    writeFileSync(join(tree, 'real', 'a-file'), 'x');
    expect(() => io.mkdir(join(tree, 'real', 'a-file', 'under'))).toThrow(/not a directory/);
    expect(() => io.mkdir('relative/path')).toThrow(/absolute/);
    expect(process.cwd()).toBe(cwd);
  });

  // No /proc/self/fd here (macOS): a LINUX host in that state is refused, never downgraded to
  // the by-path fallback. On Linux /proc is there and this cannot be staged.
  test.if(!existsSync('/proc/self/fd'))('a rename across directories on Linux without /proc/self/fd is refused', () => {
    const { tree } = scene();
    writeFileSync(join(tree, 'real', 'source'), 'x');
    expect(() => renamePinned(join(tree, 'real', 'source'), join(tree, 'real', 'b', 'dest'), gatePin({ platform: 'linux' }))).toThrow(/\/proc\/self\/fd is not available/);
    expect(existsSync(join(tree, 'real', 'source'))).toBe(true);
    renamePinned(join(tree, 'real', 'source'), join(tree, 'real', 'same-dir'), gatePin({ platform: 'linux' })); // one directory: no handle needed
    expect(existsSync(join(tree, 'real', 'same-dir'))).toBe(true);
  });
});

describe('the writer is durable, and chmod says what really happened', () => {
  test('the bytes are fsynced BEFORE the rename, the directory after it', () => {
    const path = join(realpathSync(dir()), 'unit.service');
    const seen: string[] = [];
    writeFileAtomic(path, '[Unit]\n', 0o644, undefined, fd => {
      const entry = fstatSync(fd);
      if (entry.isFile()) seen.push(`file size=${entry.size} renamed=${existsSync(path)}`);
      else if (entry.isDirectory()) seen.push(`dir ino-is-parent=${entry.ino === statSync(dir()).ino} renamed=${existsSync(path)}`);
    });
    expect(seen).toEqual(['file size=7 renamed=false', 'dir ino-is-parent=true renamed=true']);
    // A failed data fsync fails the write and leaves neither the name nor a temporary.
    const other = join(realpathSync(dir()), 'never.service');
    expect(() =>
      writeFileAtomic(other, 'x', 0o644, undefined, () => {
        throw new Error('EIO');
      }),
    ).toThrow('EIO');
    expect(readdirSync(dir()).sort()).toEqual(['unit.service']);
  });

  test('THE DOORS flush for real: the seam defaults to fsyncSync, and write, mkdir and rename each hand it the handles they changed', () => {
    // The flush is one resolution (syncOf) and its default is the real fsync…
    expect(syncOf()).toBe(fsyncSync);
    expect(syncOf({})).toBe(fsyncSync);
    // …and every door goes through it: a recorder in its place sees what production flushes.
    const base = realpathSync(dir());
    mkdirSync(join(base, 'p', 'q'), { recursive: true });
    const ino = (path: string): string => String(statSync(path).ino);
    const seen: string[] = [];
    const io = hostIo(gatePin({
      sync: fd => {
        const entry = fstatSync(fd);
        seen.push(`${entry.isDirectory() ? 'dir' : 'file'}:${entry.ino}`);
      },
    }));
    const flushed = (act: () => void): string[] => {
      seen.length = 0;
      act();
      return [...seen];
    };
    const file = join(base, 'p', 'unit.service');
    const written = flushed(() => io.writeFile(file, '[Unit]\n', 0o644));
    expect(written).toEqual([`file:${ino(file)}`, `dir:${ino(join(base, 'p'))}`]);
    // mkdir -p: each directory that gained an entry, in order; an existing path flushes nothing.
    expect(flushed(() => io.mkdir(join(base, 'p', 'n1', 'n2')))).toEqual([`dir:${ino(join(base, 'p'))}`, `dir:${ino(join(base, 'p', 'n1'))}`]);
    expect(flushed(() => io.mkdir(join(base, 'p', 'n1', 'n2')))).toEqual([]);
    // rename within one directory: that directory; across two: the destination's, then the source's.
    expect(flushed(() => io.rename(file, join(base, 'p', 'renamed')))).toEqual([`dir:${ino(join(base, 'p'))}`]);
    expect(flushed(() => io.rename(join(base, 'p', 'renamed'), join(base, 'p', 'q', 'moved')))).toEqual([`dir:${ino(join(base, 'p', 'q'))}`, `dir:${ino(join(base, 'p'))}`]);
    // symlink and unlink change the parent's entries too: the parent, once each.
    const link = join(base, 'p', 'q', 'served');
    expect(flushed(() => io.symlink(link, '/a/release'))).toEqual([`dir:${ino(join(base, 'p', 'q'))}`]);
    expect(flushed(() => io.unlink(join(base, 'p', 'q', 'moved')))).toEqual([`dir:${ino(join(base, 'p', 'q'))}`]);
    // chown and chmod change no entry: nothing to flush.
    expect(flushed(() => io.chmod(join(base, 'p', 'n1'), 0o750))).toEqual([]);

    // A filesystem that does not flush a DIRECTORY handle does not fail the door — each such errno.
    const failing = (code: string) =>
      hostIo(gatePin({
        sync: fd => {
          if (fstatSync(fd).isDirectory()) throw Object.assign(new Error(`${code}: fsync`), { code });
        },
      }));
    for (const code of ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EBADF']) {
      const tolerant = failing(code);
      const at = join(base, 'p', `unsupported-${code}`);
      tolerant.mkdir(at);
      tolerant.writeFile(join(at, 'f'), 'x', 0o600);
      tolerant.rename(join(at, 'f'), join(at, 'g'));
      tolerant.symlink(join(at, 'l'), '/x');
      tolerant.unlink(join(at, 'g'));
      expect(readdirSync(at), code).toEqual(['l']);
    }
    // EIO is not that: the entry may not be on disk, and every door says so instead of "done".
    const broken = failing('EIO');
    const at = join(base, 'p', 'io');
    hostIo().mkdir(at);
    writeFileSync(join(at, 'old'), 'x');
    expect(() => broken.mkdir(join(at, 'd'))).toThrow(/EIO/);
    expect(() => broken.writeFile(join(at, 'f'), 'x', 0o600)).toThrow(/EIO/);
    expect(() => broken.rename(join(at, 'old'), join(at, 'new'))).toThrow(/EIO/);
    expect(() => broken.symlink(join(at, 'l'), '/x')).toThrow(/EIO/);
    expect(() => broken.unlink(join(at, 'new'))).toThrow(/EIO/);
    expect(() => broken.rename(join(at, 'f'), join(base, 'p', 'q', 'f'))).toThrow(/EIO/); // across directories
    // …and a FILE whose bytes could not be flushed is not written at all, whatever the errno.
    const noData = hostIo(gatePin({
      sync: () => {
        throw Object.assign(new Error('EINVAL: fsync'), { code: 'EINVAL' });
      },
    }));
    expect(() => noData.writeFile(join(base, 'p', 'never'), 'x', 0o600)).toThrow('EINVAL');
    expect(existsSync(join(base, 'p', 'never'))).toBe(false);
  });

  test('a path that is GONE is reported as gone — only a link is called a link', () => {
    const missing = join(dir(), 'gone');
    let message = '';
    try {
      chmodNoFollow(missing, 0o644);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('ENOENT');
    expect(message).not.toMatch(/symlink|link/i);
    const link = join(dir(), 'a-link');
    symlinkSync(missing, link);
    expect(() => chmodNoFollow(link, 0o644)).toThrow(/symlink/);
  });

  const HAS_MKFIFO = Bun.which('mkfifo') !== null;
  test.if(HAS_MKFIFO)(
    'a FIFO is refused at once — never opened blocking, never chmodded',
    () => {
      // In a CHILD with a deadline: a blocking open of a FIFO never returns, and a synchronous
      // hang in this process would stop the whole suite instead of failing this one test.
      const fifo = join(dir(), 'a-fifo');
      expect(Bun.spawnSync(['mkfifo', '-m', '600', fifo]).exitCode).toBe(0);
      const apply = resolve(import.meta.dir, '../src/provision/apply.ts');
      const script =
        `const { hostIo } = await import(${JSON.stringify(apply)});` +
        `try { hostIo().chmod(${JSON.stringify(fifo)}, 0o666); console.log('CHMODDED'); }` +
        `catch (error) { console.log('REFUSED: ' + error.message); process.exit(3); }`;
      const child = Bun.spawnSync([process.execPath, '-e', script], { timeout: 5000, stdout: 'pipe', stderr: 'pipe' });
      const said = child.stdout.toString() + child.stderr.toString();
      expect(child.exitedDueToTimeout ?? false, `the chmod HUNG on the FIFO: ${said}`).toBe(false);
      expect(child.exitCode, said).toBe(3);
      expect(said).toMatch(/REFUSED: .*neither a regular file nor a directory/);
      expect(lstatSync(fifo).mode & 0o7777).toBe(0o600);
    },
    20_000,
  );
});

describe('the rest of the seam', () => {
  test('a chown that FAILS throws — a half-owned tree is not a converged host', () => {
    // Without the status check the provisioner reports success over a webspace still owned
    // by root, which the daemon then refuses to boot against (assertRunningAs) — a failure
    // one layer away from its cause. Root is not needed to prove it: an owner that cannot
    // exist fails for everyone.
    const path = join(dir(), 'owned');
    writeFileSync(path, 'x', 'utf8');
    expect(() =>
      hostIo().chown(path, 'no-such-user-ffffffff', 'no-such-group-ffffffff'),
    ).toThrow(/chown -h/);
  });

  test('a minted token is base64url and long enough to be one', () => {
    const token = hostIo().mintToken(32, 'base64url');
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(hostIo().mintToken(32, 'base64url')).not.toBe(token);
  });

  test('exec reports a command that could not be run at all as 127, not as success', () => {
    const result = hostIo().exec(['/no/such/binary/anywhere', '--version']);
    expect(result.code).toBe(127);
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  test('exec reports a real command faithfully', () => {
    const ok = hostIo().exec(['/usr/bin/true']);
    expect(ok.code).toBe(0);
    const bad = hostIo().exec(['/usr/bin/false']);
    expect(bad.code).toBe(1);
  });

  test('stat reports the type, mode, owner and group of what is really there', () => {
    const path = join(dir(), 'a-directory');
    mkdirSync(path, { recursive: true });
    const facts = hostIo().stat(path);
    expect(facts?.type).toBe('dir');
    expect(facts?.mode).toBe(statSync(path).mode & 0o7777);
    expect(hostIo().stat(join(GATE_DIR, 'nothing-here'))).toBeNull();
  });

  test('a symlink is reported as a symlink, not as what it points at', () => {
    // `chown -h` and the mode matrix both depend on this: a link reported as its target
    // would be a served link whose ownership was checked against the release behind it.
    const target = join(dir(), 'target');
    mkdirSync(target, { recursive: true });
    const link = join(GATE_DIR, 'link');
    hostIo().symlink(link, target);
    expect(hostIo().stat(link)?.type).toBe('symlink');
  });
});

// The provisioner runs from a directory its caller may remove before it is done (an installer's
// stage, cleaned up on success). Every pinned door chdirs and puts the working directory back; it
// read `process.cwd()` first, which THROWS (ENOENT) once that directory is gone — every pinned
// mkdir, write and rename failed. Same class as host_agent's returnDirOf. It goes back to '/'.
describe('a removed working directory never fails a pinned door', () => {
  test('cwd removed: a pinned mkdir, write and rename still land, and the process ends in /', () => {
    const target = dir();
    const home = process.cwd();
    const gone = mkdtempSync(join(tmpdir(), 'sb-gone-cwd-'));
    process.chdir(gone);
    rmdirSync(gone);
    try {
      expect(() => process.cwd()).toThrow(/ENOENT/);
      mkdirPinned(join(target, 'a', 'b'));
      hostIo().writeFile(join(target, 'a', 'b', 'f.txt'), 'body', 0o640);
      renamePinned(join(target, 'a', 'b', 'f.txt'), join(target, 'a', 'g.txt'));
      expect(readFileSync(join(target, 'a', 'g.txt'), 'utf8')).toBe('body');
      expect(existsSync(join(target, 'a', 'b', 'f.txt'))).toBe(false);
      expect(process.cwd()).toBe('/');
    } finally {
      process.chdir(home);
    }
  });
});

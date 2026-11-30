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
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCRATCH_ROOT } from './fixtures/instance';
import * as applyModule from '../src/provision/apply';
import { hostIo } from '../src/provision/apply';

/** This gate's own corner, outside every root, so no reset walks over it. */
const GATE_DIR = join(SCRATCH_ROOT, 'host_io_gate');

afterEach(() => rmSync(GATE_DIR, { recursive: true, force: true }));

function dir(): string {
  mkdirSync(GATE_DIR, { recursive: true });
  return GATE_DIR;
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

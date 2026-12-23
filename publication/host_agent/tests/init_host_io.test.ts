/**
 * init/host_io.ts — init's REAL filesystem doors, unprivileged, in a scratch tree under
 * .test-tmp/. SEAM (spec §2.2, §9 "Non-root on macOS"): the scratch directory is the trust root
 * and the test's own uid counts as root (`rootUid`), so "root-owned" = owned by this uid and
 * fchown to our own ids is a no-op the kernel allows; foreign uids are never created. Proves:
 *   - writeBytesAtomic: binary bytes, owner/mode set on the descriptor, the hidden temp gone,
 *     a stale link at the temp name unlinked (never followed), a link at the target replaced
 *     (its target untouched);
 *   - every door re-judges the ancestry at the moment of the write: a symlinked or
 *     group-writable ancestor is refused;
 *   - O_NOFOLLOW everywhere: appendSync, readOperatorFile, readRootFile refuse/ignore a link,
 *     readOperatorFile refuses a second hard link; flock.ts refuses a planted link at
 *     init.lock / web.lock;
 *   - removeTree never leaves its root nor follows a link; renameDir never lands on an entry;
 *   - readProcFile serves only the /proc allowlist.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, chownSync, closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, type Stats, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { STATE_TREE_OWNERSHIP } from '../src/instance/roots';
import type { ProvisionExec } from '../src/provision/exec_contract';
import { flockIo } from '../src/provision/flock';
import { ensureDir, INIT_TEMP_SUFFIX, initHostIo, initTempPath, lstatFacts, PROC_ALLOWLIST, procPathAllowed, READ_CAP_BYTES, readLinesBackward, readLinesBackwardOver, readStageFileAt } from '../src/provision/init/host_io';
import type { InitIo } from '../src/provision/init/types';
import { BINARY_READ_CAP_BYTES } from '../src/provision/init/types';
import { MODES } from '../src/provision/layout';
import type { PinExpectation } from '../src/provision/plan';
import { freshScratch } from './fixtures/instance';

const UID = process.getuid?.() ?? 0;
const GID = process.getgid?.() ?? 0;
/** Only userId is consulted by the doors (hostIo's root uid); everything else is never spawned here. */
const exec = { userId: () => UID } as unknown as ProvisionExec;

let root = '';
let io: InitIo;
beforeEach(async () => {
  root = await freshScratch('ihio');
  chmodSync(root, 0o755);
  io = initHostIo(exec, { trustRoot: root, rootUid: UID, procRoot: join(root, 'fakeproc') });
});
afterAll(async () => {
  await freshScratch('ihio');
});

function nested(...parts: string[]): string {
  const dir = join(root, ...parts);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  return dir;
}

describe('writeBytesAtomic', () => {
  test('binary bytes land whole, with the mode and owner, through a hidden temp that is gone after', () => {
    const dir = nested('a');
    const path = join(dir, 'blob.bin');
    const bytes = new Uint8Array(256).map((_, i) => i);
    io.writeBytesAtomic(path, bytes, 0o640, UID, GID);
    expect(new Uint8Array(readFileSync(path))).toEqual(bytes);
    const stats = statSync(path);
    expect(stats.mode & 0o7777).toBe(0o640);
    expect(stats.uid).toBe(UID);
    expect(initTempPath(path)).toBe(join(dir, `.blob.bin${INIT_TEMP_SUFFIX}`));
    expect(lstatFacts(initTempPath(path))).toBeNull();
  });

  test('a stale symlink at the temp name is unlinked, never written through', () => {
    const dir = nested('a');
    const victim = join(root, 'victim');
    writeFileSync(victim, 'keep');
    const path = join(dir, 'conf');
    symlinkSync(victim, initTempPath(path));
    io.writeBytesAtomic(path, new TextEncoder().encode('new'), 0o644, UID, GID);
    expect(readFileSync(victim, 'utf8')).toBe('keep');
    expect(readFileSync(path, 'utf8')).toBe('new');
  });

  test('a symlink AT the target is replaced by the file; its target is untouched', () => {
    const dir = nested('a');
    const victim = join(root, 'victim');
    writeFileSync(victim, 'keep');
    const path = join(dir, 'conf');
    symlinkSync(victim, path);
    io.writeBytesAtomic(path, new TextEncoder().encode('mine'), 0o600, UID, GID);
    expect(lstatSync(path).isFile()).toBe(true);
    expect(readFileSync(victim, 'utf8')).toBe('keep');
  });

  test('a directory at the temp name is refused, not recursed', () => {
    const dir = nested('a');
    const path = join(dir, 'conf');
    mkdirSync(initTempPath(path));
    expect(() => io.writeBytesAtomic(path, new Uint8Array([1]), 0o600, UID, GID)).toThrow('a directory sits at the temp name');
  });

  test('a failed write leaves no temp behind', () => {
    const dir = nested('a');
    mkdirSync(join(dir, 'isdir'));
    expect(() => io.writeBytesAtomic(join(dir, 'isdir'), new Uint8Array([1]), 0o600, UID, GID)).toThrow();
    expect(lstatFacts(initTempPath(join(dir, 'isdir')))).toBeNull();
  });
});

describe('the ancestry is judged at the moment of every write', () => {
  test('a symlinked ancestor is refused (the write cannot be redirected)', () => {
    const real = nested('real', 'inner');
    symlinkSync(join(root, 'real'), join(root, 'link'));
    expect(real).toContain('real');
    expect(() => io.writeBytesAtomic(join(root, 'link', 'inner', 'f'), new Uint8Array([1]), 0o600, UID, GID)).toThrow('not a real directory');
    expect(() => io.appendSync(join(root, 'link', 'inner', 'j'), 'x')).toThrow('not a real directory');
  });

  test('a group-writable ancestor above the grandparent is refused; the immediate parent may be anyone’s', () => {
    nested('loose', 'mid', 'parent');
    chmodSync(join(root, 'loose'), 0o775);
    expect(() => io.writeBytesAtomic(join(root, 'loose', 'mid', 'parent', 'f'), new Uint8Array([1]), 0o600, UID, GID)).toThrow('group- or world-writable');
    // appendSync (the journal) has no grandparent exception: rule 1 whole.
    expect(() => io.appendSync(join(root, 'loose', 'mid', 'j'), 'x')).toThrow('group- or world-writable');
    chmodSync(join(root, 'loose'), 0o755);
    chmodSync(join(root, 'loose', 'mid', 'parent'), 0o775);
    expect(() => io.writeBytesAtomic(join(root, 'loose', 'mid', 'parent', 'f'), new Uint8Array([1]), 0o600, UID, GID)).not.toThrow();
  });

  /*
   * The state tree's API files: `publication_api/<api>/` is the agent's, `shared/` in it root's.
   * Modelled with a world-writable grandparent (a non-root gate cannot create a foreign-owned one;
   * trustProblem treats both alike). Without the pinned write, rule 1 refused the drill's v2.env.
   * The caller states the MODES row `shared/` must match (review S3-1); a substitute made after
   * the pin receives nothing (S3-2). No platform guard: CI's hermetic tier runs it on Linux.
   */
  // The group a new directory gets is the platform's (BSD: the parent's; Linux: ours): read it back.
  const sharedRow = (dir: string): PinExpectation => ({ parent: dir, uid: UID, gid: lstatFacts(dir)?.gid ?? GID, mode: 0o750 });

  test('an untrusted GRANDPARENT: the write is pinned to the root parent (O_NOFOLLOW + inode), and lands', () => {
    const shared = nested('publication_api', 'v2', 'shared');
    chmodSync(join(root, 'publication_api', 'v2'), 0o777);
    chmodSync(shared, 0o750);
    const cwd = process.cwd();
    io.writeBytesAtomic(join(shared, 'v2.env'), new TextEncoder().encode('DB=x\n'), 0o640, UID, GID, sharedRow(shared));
    expect(readFileSync(join(shared, 'v2.env'), 'utf8')).toBe('DB=x\n');
    expect(statSync(join(shared, 'v2.env')).mode & 0o777).toBe(0o640);
    expect(lstatFacts(initTempPath(join(shared, 'v2.env')))).toBeNull();
    expect(process.cwd()).toBe(cwd);
  });

  // C9 campaign (S1-S4 F3): the READ of that file was refused by rule 1 — every re-run's last screen
  // lost the read-only account line, silently (null). It is read through the same pin.
  test('an untrusted GRANDPARENT: the file is READ through the pinned parent — never without the pin, never through another', () => {
    const shared = nested('publication_api', 'v2', 'shared');
    chmodSync(join(root, 'publication_api', 'v2'), 0o777);
    chmodSync(shared, 0o750);
    const file = join(shared, 'v2.env');
    writeFileSync(file, 'DB_USER=museo_ro\n');
    const cwd = process.cwd();
    expect(io.readRootFile(file, sharedRow(shared))).toBe('DB_USER=museo_ro\n');
    expect(process.cwd()).toBe(cwd);
    expect(io.readRootFile(file)).toBeNull();
    expect(io.readRootFile(file, sharedRow(join(root, 'publication_api', 'v2')))).toBeNull();
    expect(io.readRootFile(file, { ...sharedRow(shared), mode: 0o755 })).toBeNull();
    symlinkSync(file, join(shared, 'link'));
    expect(io.readRootFile(join(shared, 'link'), sharedRow(shared))).toBeNull();
  });

  // Review C10 (S2/S3): readRootFileOrWhy's absent/why split, on the REAL door — readRootFile folds
  // both into null, so only this tells "no such file" (said nothing) from "refused" (named on the
  // last screen). Only ENOENT is absent.
  test('readRootFileOrWhy: absent ONLY for no such file; every refusal or failure is a why naming it', () => {
    const shared = nested('publication_api', 'v2', 'shared');
    chmodSync(join(root, 'publication_api', 'v2'), 0o777);
    chmodSync(shared, 0o750);
    const file = join(shared, 'v2.env');
    writeFileSync(file, 'DB_USER=museo_ro\n');
    const why = (got: unknown) => (got as { why?: string }).why ?? `NOT A WHY: ${JSON.stringify(got)}`;
    expect(io.readRootFileOrWhy(file, sharedRow(shared))).toEqual({ text: 'DB_USER=museo_ro\n' });
    expect(io.readRootFileOrWhy(join(shared, 'missing.env'), sharedRow(shared))).toEqual({ absent: true });
    expect(why(io.readRootFileOrWhy(file))).toContain('no pinned parent was stated');
    expect(why(io.readRootFileOrWhy(file, sharedRow(join(root, 'publication_api', 'v2'))))).toContain('the pinned parent stated is');
    symlinkSync(file, join(shared, 'link'));
    expect(why(io.readRootFileOrWhy(join(shared, 'link'), sharedRow(shared)))).toContain('symbolic link');
    mkdirSync(join(shared, 'adir'));
    expect(why(io.readRootFileOrWhy(join(shared, 'adir'), sharedRow(shared)))).toContain('not a regular file');
    writeFileSync(join(shared, 'big.env'), 'x'.repeat(READ_CAP_BYTES + 1));
    expect(why(io.readRootFileOrWhy(join(shared, 'big.env'), sharedRow(shared)))).toContain(join(shared, 'big.env'));
    // Review C10-2 #5: an lstat failure that is NOT ENOENT, as ANY uid (root too): a path through a
    // regular file (ENOTDIR) is a why naming it — "any lstat error → absent" is red here, as root.
    const through = io.readRootFileOrWhy(join(file, 'inner.env'));
    expect(through).not.toEqual({ absent: true });
    expect(why(through)).toContain('ENOTDIR');
  });

  // An unreadable regular file, and one whose parent cannot be searched (lstat EACCES): a why,
  // never absent. Root reads past any mode, so this leg is skipped — VISIBLY — as root; the
  // ENOTDIR leg above holds the same split for every uid. CI's tiers run as uid 1001.
  test.if(UID !== 0)('readRootFileOrWhy: EACCES (an unreadable file, a sealed parent) is a why (skipped as root: root reads past any mode)', () => {
    const shared = nested('publication_api', 'v2', 'shared');
    chmodSync(join(root, 'publication_api', 'v2'), 0o777);
    chmodSync(shared, 0o750);
    const why = (got: unknown) => (got as { why?: string }).why ?? `NOT A WHY: ${JSON.stringify(got)}`;
    {
      writeFileSync(join(shared, 'closed.env'), 'x\n');
      chmodSync(join(shared, 'closed.env'), 0o000);
      expect(why(io.readRootFileOrWhy(join(shared, 'closed.env'), sharedRow(shared)))).toContain('EACCES');
      const sealed = nested('sealed');
      writeFileSync(join(sealed, 'f.env'), 'x\n');
      chmodSync(sealed, 0o000);
      try {
        const got = io.readRootFileOrWhy(join(sealed, 'f.env'));
        expect(why(got)).toContain('cannot be inspected either (EACCES)');
      } finally {
        chmodSync(sealed, 0o755);
      }
    }
  });

  // C10 S2/S3 F1 (Debian 13, Ubuntu 26): the pinned read above passed here and failed on every real
  // re-run — init runs IN install.sh's stage and removes it (cleanupAfterSuccess) before the last
  // screen, so withPinnedDir's process.cwd() threw ENOENT, caught as "no file": no read-only line.
  // The real situation: a removed working directory, the file as init writes it (v2Env row 0640 in
  // a v1Shared-row directory under an untrusted grandparent), read AND written through the pin.
  test('a REMOVED working directory (init removed its own stage): the pinned read and write still land; the process ends in /', () => {
    const shared = nested('publication_api', 'v2', 'shared');
    chmodSync(join(root, 'publication_api', 'v2'), 0o777);
    chmodSync(shared, MODES.v1Shared.mode);
    const file = join(shared, 'v2.env');
    writeFileSync(file, 'DB_USER=museo_ro\n', { mode: MODES.v2Env.mode });
    chmodSync(file, MODES.v2Env.mode);
    const stage = nested('init', 'stage');
    const cwd = process.cwd();
    try {
      process.chdir(stage);
      rmdirSync(stage);
      expect(() => process.cwd()).toThrow(); // the situation is real: the cwd is gone
      expect(io.readRootFile(file, { ...sharedRow(shared), mode: MODES.v1Shared.mode })).toBe('DB_USER=museo_ro\n');
      expect(process.cwd()).toBe('/');
      process.chdir(nested('init', 'stage2'));
      rmdirSync(join(root, 'init', 'stage2'));
      io.writeBytesAtomic(join(shared, 'v1.txt'), new TextEncoder().encode('x\n'), 0o640, UID, GID, { ...sharedRow(shared), mode: MODES.v1Shared.mode });
      expect(readFileSync(join(shared, 'v1.txt'), 'utf8')).toBe('x\n');
      expect(process.cwd()).toBe('/');
    } finally {
      process.chdir(cwd);
    }
  });

  // C9 follow-up: the agent's AUDIT TRAIL (pairingState / the package item) is NOT behind an
  // untrusted ancestor — audit/ and the state root are root's (STATE_TREE_OWNERSHIP, MODES rows):
  // the plain door reads it, no pin. Its realistic refusal is the cap (append-only, never rotated):
  // null, which run.ts auditTrail NAMES (init_run "the audit trail exists but cannot be read").
  test('the audit trail under its MODES rows is read by the plain door; over the cap it is refused (null), never truncated', () => {
    expect([STATE_TREE_OWNERSHIP.stateRoot, STATE_TREE_OWNERSHIP.audit]).toEqual(['root', 'root']);
    const audit = nested('state', 'audit');
    chmodSync(join(root, 'state'), 0o755);
    chmodSync(audit, MODES.audit.mode);
    const file = join(audit, 'audit.jsonl');
    writeFileSync(file, '{"ts":"2999-01-01T00:00:00.000Z","action":"rules.apply"}\n', { mode: 0o600 });
    expect(io.readRootFile(file)).toBe('{"ts":"2999-01-01T00:00:00.000Z","action":"rules.apply"}\n');
    writeFileSync(file, 'x'.repeat(READ_CAP_BYTES + 1), { mode: 0o600 });
    expect(io.readRootFile(file)).toBeNull();
  });

  // C9 follow-up: the trail over the cap is READ FROM ITS END through the same door — bounded,
  // line-safe, a regular file only — instead of refused whole.
  test('readRootFileBackward: a trail over the whole-file cap is read from its end, within the budget; a link or a directory is refused (null)', () => {
    const audit = nested('state2', 'audit');
    const file = join(audit, 'audit.jsonl');
    const last = '{"ts":"2999-01-01T00:00:00.000Z","action":"rules.apply"}';
    writeFileSync(file, `${'x'.repeat(READ_CAP_BYTES + 10)}\n${last}\n`, { mode: 0o600 });
    expect(io.readRootFile(file)).toBeNull();
    const seen: string[] = [];
    expect(io.readRootFileBackward(file, l => { seen.push(l); return true; }, 64 * 1024)).toBe('stopped');
    expect(seen).toEqual([last]);
    const all: string[] = [];
    expect(io.readRootFileBackward(file, l => { all.push(l); return false; }, 64 * 1024)).toBe('budget');
    expect(all).toEqual([last]); // the oversized older line is never handed over in part
    symlinkSync(file, join(audit, 'link'));
    expect(io.readRootFileBackward(join(audit, 'link'), () => true, 1024)).toBeNull();
    expect(io.readRootFileBackward(audit, () => true, 1024)).toBeNull();
    expect(io.readRootFileBackward(join(audit, 'absent'), () => true, 1024)).toBeNull();
  });

  test('readLinesBackward is LINE-SAFE across chunk boundaries (every chunk size), newest first, the first line and a torn last line included', () => {
    const lines = ['alpha', 'b', 'gamma-gamma', '', 'delta', 'torn-without-newline'];
    const text = lines.join('\n');
    const file = join(nested('chunks'), 'f');
    writeFileSync(file, text);
    for (let chunk = 1; chunk <= text.length + 1; chunk++) {
      const got: string[] = [];
      const fd = openSync(file, 'r');
      try {
        expect(readLinesBackward(fd, text.length, l => { got.push(l); return false; }, 1 << 20, chunk)).toBe('start');
      } finally {
        closeSync(fd);
      }
      expect({ chunk, got }).toEqual({ chunk, got: ['torn-without-newline', 'delta', 'gamma-gamma', 'b', 'alpha'] });
      const over: string[] = [];
      readLinesBackwardOver(Buffer.from(text), l => { over.push(l); return false; }, 1 << 20, undefined, chunk);
      expect(over).toEqual(got);
    }
  });

  test('an untrusted grandparent: a parent swapped for a link, or one others may write, is refused and nothing is written', () => {
    const v2 = nested('publication_api', 'v2');
    chmodSync(v2, 0o777);
    const elsewhere = nested('elsewhere');
    symlinkSync(elsewhere, join(v2, 'shared'));
    expect(() => io.writeBytesAtomic(join(v2, 'shared', 'v2.env'), new Uint8Array([1]), 0o640, UID, GID, sharedRow(join(v2, 'shared')))).toThrow('without following a link');
    expect(readdirSync(elsewhere)).toEqual([]);
    const loose = nested('publication_api', 'v2', 'loose');
    chmodSync(loose, 0o777);
    expect(() => io.writeBytesAtomic(join(loose, 'v2.env'), new Uint8Array([1]), 0o640, UID, GID, { ...sharedRow(loose), mode: 0o777 })).toThrow('group- or world-writable');
    expect(readdirSync(loose)).toEqual([]);
    expect(process.cwd()).not.toBe(loose);
  });

  // Review C9-2 #1: readRootFileBackward is the same door — its ancestry and pin refusals, twin of
  // the readRootFile leg above.
  test('readRootFileBackward, an untrusted GRANDPARENT: read only through the right pin — never without it, never another, never a wrong mode, never a link', () => {
    const shared = nested('publication_api', 'v1', 'shared');
    chmodSync(join(root, 'publication_api', 'v1'), 0o777);
    chmodSync(shared, 0o750);
    const file = join(shared, 'trail.jsonl');
    writeFileSync(file, 'older\nnewest\n');
    const seen: string[] = [];
    const take = (line: string) => { seen.push(line); return true; };
    expect(io.readRootFileBackward(file, take, 1024)).toBeNull();
    expect(io.readRootFileBackward(file, take, 1024, sharedRow(join(root, 'publication_api', 'v1')))).toBeNull();
    expect(io.readRootFileBackward(file, take, 1024, { ...sharedRow(shared), mode: 0o755 })).toBeNull();
    // a well-formed pin naming ANOTHER directory that holds a file of the same name: never read there
    const decoy = nested('decoy_shared');
    chmodSync(decoy, 0o750);
    writeFileSync(join(decoy, 'trail.jsonl'), 'decoy\n');
    expect(io.readRootFileBackward(file, take, 1024, sharedRow(decoy))).toBeNull();
    expect(seen).toEqual([]);
    const cwd = process.cwd();
    expect(io.readRootFileBackward(file, take, 1024, sharedRow(shared))).toBe('stopped');
    expect(seen).toEqual(['newest']);
    expect(process.cwd()).toBe(cwd);
    symlinkSync(file, join(shared, 'link'));
    expect(io.readRootFileBackward(join(shared, 'link'), take, 1024, sharedRow(shared))).toBeNull();
  });

  test('readRootFileBackward, an untrusted ancestor ABOVE the grandparent: refused, pin or not', () => {
    const shared = nested('loose', 'api', 'v1', 'shared');
    chmodSync(join(root, 'loose'), 0o777);
    const file = join(shared, 'trail.jsonl');
    writeFileSync(file, 'line\n');
    expect(io.readRootFileBackward(file, () => true, 1024)).toBeNull();
    expect(io.readRootFileBackward(file, () => true, 1024, sharedRow(shared))).toBeNull();
    // control: the same tree trusted reads
    chmodSync(join(root, 'loose'), 0o755);
    expect(io.readRootFileBackward(file, () => true, 1024)).toBe('stopped');
  });

  test('S3-1: the pinned parent must be the MODES row the caller expects — any other root directory is refused', () => {
    const v2 = nested('publication_api', 'v2');
    chmodSync(v2, 0o777);
    const shared = nested('publication_api', 'v2', 'shared');
    chmodSync(shared, 0o755); // root's, closed to others — but not v1Shared's 0711
    const file = join(shared, 'v2.env');
    expect(() => io.writeBytesAtomic(file, new Uint8Array([1]), 0o640, UID, GID)).toThrow('stated no expectation');
    expect(() => io.writeBytesAtomic(file, new Uint8Array([1]), 0o640, UID, GID, sharedRow(v2))).toThrow('expectation names');
    expect(() => io.writeBytesAtomic(file, new Uint8Array([1]), 0o640, UID, GID, sharedRow(shared))).toThrow('not the expected uid');
    expect(() => io.writeBytesAtomic(file, new Uint8Array([1]), 0o640, UID, GID, { ...sharedRow(shared), mode: 0o755, gid: (lstatFacts(shared)?.gid ?? GID) + 1 })).toThrow('not the expected uid');
    expect(readdirSync(shared)).toEqual([]);
    chmodSync(shared, 0o750);
    io.writeBytesAtomic(file, new Uint8Array([1]), 0o640, UID, GID, sharedRow(shared));
    expect(readdirSync(shared)).toEqual(['v2.env']);
  });

  test('S3-2: a substitute put in place AFTER the pin receives nothing — the write lands in the pinned inode', () => {
    const v2 = nested('publication_api', 'v2');
    chmodSync(v2, 0o777);
    const shared = nested('publication_api', 'v2', 'shared');
    chmodSync(shared, 0o750);
    const inode = lstatSync(shared).ino;
    const moved = join(v2, 'shared.moved');
    const raced = initHostIo(exec, {
      trustRoot: root,
      rootUid: UID,
      onPinned: dir => {
        renameSync(dir, moved);
        mkdirSync(dir);
        chmodSync(dir, 0o750);
      },
    });
    raced.writeBytesAtomic(join(shared, 'v2.env'), new TextEncoder().encode('DB=x\n'), 0o640, UID, GID, sharedRow(shared));
    expect(readdirSync(shared)).toEqual([]);
    expect(readdirSync(moved)).toEqual(['v2.env']);
    expect(readFileSync(join(moved, 'v2.env'), 'utf8')).toBe('DB=x\n');
    expect(lstatSync(moved).ino).toBe(inode);
  });

  test('the temp of a pinned write (an interrupted v2.env, --resume) is removed through the same pin, never without it', () => {
    const v2 = nested('publication_api', 'v2');
    chmodSync(v2, 0o777);
    const shared = nested('publication_api', 'v2', 'shared');
    chmodSync(shared, 0o750);
    const temp = initTempPath(join(shared, 'v2.env'));
    writeFileSync(temp, 'x');
    expect(() => io.removeInitTemp(temp)).toThrow('no matching expectation');
    expect(() => io.removeInitTemp(temp, { ...sharedRow(shared), mode: 0o755 })).toThrow('not the expected');
    expect(lstatFacts(temp)).not.toBeNull();
    io.removeInitTemp(temp, sharedRow(shared));
    expect(lstatFacts(temp)).toBeNull();
    io.removeInitTemp(temp, sharedRow(shared)); // absent: nothing to do
  });

  test('a path that is not clean is refused before any lstat', () => {
    expect(() => io.writeBytesAtomic(`${root}/a/../b`, new Uint8Array([1]), 0o600, UID, GID)).toThrow('not a clean absolute path');
    expect(() => io.writeBytesAtomic('relative/x', new Uint8Array([1]), 0o600, UID, GID)).toThrow('not a clean absolute path');
  });
});

describe('the other doors', () => {
  test('writeTempNamed is exclusive and takes a plain name only', () => {
    const dir = nested('t');
    const path = io.writeTempNamed(dir, 'x.txt', new TextEncoder().encode('one'), 0o640);
    expect(readFileSync(path, 'utf8')).toBe('one');
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(() => io.writeTempNamed(dir, 'x.txt', new Uint8Array([1]), 0o640)).toThrow();
    for (const bad of ['', '.', '..', 'a/b']) expect(() => io.writeTempNamed(dir, bad, new Uint8Array([1]), 0o600)).toThrow('plain file name');
  });

  test('removeInitTemp removes only *.dedalo-init.tmp, never a directory', () => {
    const dir = nested('r');
    const temp = join(dir, `.f${INIT_TEMP_SUFFIX}`);
    writeFileSync(temp, 'x');
    io.removeInitTemp(temp);
    expect(lstatFacts(temp)).toBeNull();
    io.removeInitTemp(temp); // absent: nothing to do
    writeFileSync(join(dir, 'keep.conf'), 'x');
    expect(() => io.removeInitTemp(join(dir, 'keep.conf'))).toThrow('not an init temp file');
    mkdirSync(join(dir, `.d${INIT_TEMP_SUFFIX}`));
    expect(() => io.removeInitTemp(join(dir, `.d${INIT_TEMP_SUFFIX}`))).toThrow('is a directory');
  });

  test('removeTree stays under its root and never follows a link out', () => {
    const outside = nested('outside');
    writeFileSync(join(outside, 'precious'), 'keep');
    const tree = nested('tree', 'sub');
    writeFileSync(join(tree, 'f'), 'x');
    symlinkSync(outside, join(root, 'tree', 'escape'));
    io.removeTree(join(root, 'tree'), root);
    expect(lstatFacts(join(root, 'tree'))).toBeNull();
    expect(readFileSync(join(outside, 'precious'), 'utf8')).toBe('keep');
    io.removeTree(join(root, 'tree'), root); // absent
    expect(() => io.removeTree(outside, join(root, 'tree'))).toThrow('is not under');
    expect(() => io.removeTree(root, root)).toThrow('is not under');
  });

  // RCY-102: an account that can change a tree root walks (a directory of its own in it, or the
  // directory it lives in) could swap a name for a link between the walk's lstat and its unlink.
  // Every such tree is refused WHOLE, before the first unlink: nothing in it is removed.
  describe('RCY-102: root never removes or renames a tree another account can change', () => {
    /** <root>/<name>/{keep, a/{shadow, b/sudoers}}: every entry listed, to prove nothing went. */
    const plant = (name: string): string[] => {
      const top = nested(name, 'a', 'b');
      writeFileSync(join(root, name, 'keep'), 'k');
      writeFileSync(join(root, name, 'a', 'shadow'), 's');
      writeFileSync(join(top, 'sudoers'), 'x');
      return [join(root, name), join(root, name, 'keep'), join(root, name, 'a'), join(root, name, 'a', 'shadow'), top, join(top, 'sudoers')];
    };
    const allThere = (paths: string[]) => expect(paths.filter(path => lstatFacts(path) === null)).toEqual([]);

    test('a directory deep in the tree another account can write (group-writable): refused, nothing removed', () => {
      const paths = plant('tree.dedalo-init.new');
      chmodSync(join(root, 'tree.dedalo-init.new', 'a', 'b'), 0o775);
      expect(() => io.removeTree(join(root, 'tree.dedalo-init.new'), root)).toThrow(/refusing to remove .*'\S+\/a\/b' is group- or world-writable/);
      allThere(paths);
    });

    test('the directory the tree lives in is writable by others: refused (the tree name itself could be swapped)', () => {
      nested('home');
      const tree = join(root, 'home', 'tree');
      mkdirSync(join(tree, 'a'), { recursive: true });
      writeFileSync(join(tree, 'a', 'f'), 'x');
      chmodSync(join(root, 'home'), 0o777);
      expect(() => io.removeTree(tree, root)).toThrow(/its directory '\S+\/home' is group- or world-writable/);
      expect(readFileSync(join(tree, 'a', 'f'), 'utf8')).toBe('x');
    });

    test('a tree owned by another uid (this uid is not "root" here): refused, nothing removed or renamed', () => {
      const paths = plant('dedalo_host_agent');
      const strict = initHostIo(exec, { trustRoot: root, rootUid: UID + 1, procRoot: join(root, 'fakeproc') });
      expect(() => strict.removeTree(join(root, 'dedalo_host_agent'), root)).toThrow(`owned by uid ${UID}, not root`);
      expect(() => strict.renameDir(join(root, 'dedalo_host_agent'), join(root, 'x.dedalo-init.prev'))).toThrow('refusing to rename');
      allThere(paths);
      expect(lstatFacts(join(root, 'x.dedalo-init.prev'))).toBeNull();
    });

    test('renameDir refuses a tree with a directory another account can write, and onto a name in such a directory', () => {
      const paths = plant('host_agent');
      chmodSync(join(root, 'host_agent', 'a'), 0o770);
      expect(() => io.renameDir(join(root, 'host_agent'), join(root, 'host_agent.dedalo-init.prev'))).toThrow(/refusing to rename '\S+host_agent': '\S+\/a' is group/);
      allThere(paths);
      chmodSync(join(root, 'host_agent', 'a'), 0o755);
      const open = nested('open');
      chmodSync(open, 0o777);
      expect(() => io.renameDir(join(root, 'host_agent'), join(open, 'moved'))).toThrow('refusing to rename onto');
      allThere(paths);
    });

    test('control: the same trees, root\'s alone, go', () => {
      const paths = plant('tree.dedalo-init.new');
      io.removeTree(paths[0] as string, root);
      expect(lstatFacts(paths[0] as string)).toBeNull();
    });

    // The host map's contrib/ is root:<pubhost> 0o3770 BY DESIGN (MODES.hostNginxContrib): the
    // pubhost group writes its contributions there. init --resume's undo of a hand-map seed removes
    // the `_seed.json` it may have written there (act.ts resumeOperatorFile) — a root FILE in a
    // root-owned STICKY directory, which no other account can rename or unlink: it must go. What
    // RCY-102 refuses stays refused: a non-sticky writable directory, one not root's, a tree.
    describe('a root file in a root-owned sticky directory others can write (contrib/)', () => {
      const contrib = (mode = MODES.hostNginxContrib.mode): string => {
        const dir = nested('contrib'); // directly under the trust root: only its own judge applies
        chmodSync(dir, mode);
        expect(lstatSync(dir).mode & 0o1020).toBe(0o1020 & mode); // sticky + group-write really set
        return dir;
      };

      test('goes (the resume undo of a hand-map seed)', () => {
        const dir = contrib();
        const seed = join(dir, '_seed.json');
        writeFileSync(seed, '{}');
        writeFileSync(join(dir, 'museum.json'), '{}'); // a pubhost contribution beside it: kept
        io.removeTree(seed, dir);
        expect(lstatFacts(seed)).toBeNull();
        expect(readFileSync(join(dir, 'museum.json'), 'utf8')).toBe('{}');
      });

      test('a NON-sticky directory others can write: still refused (the name could be swapped)', () => {
        const dir = contrib(0o770);
        const seed = join(dir, '_seed.json');
        writeFileSync(seed, '{}');
        expect(() => io.removeTree(seed, dir)).toThrow(/its directory '\S+\/contrib' is group- or world-writable/);
        expect(readFileSync(seed, 'utf8')).toBe('{}');
      });

      test('a sticky directory NOT root\'s: still refused, judged on the directory', () => {
        const dir = contrib();
        const seed = join(dir, '_seed.json');
        writeFileSync(seed, '{}');
        const strict = initHostIo(exec, { trustRoot: root, rootUid: UID + 1, procRoot: join(root, 'fakeproc') });
        expect(() => strict.removeTree(seed, dir)).toThrow(`its directory '${dir}' is owned by uid ${UID}, not root`);
        expect(readFileSync(seed, 'utf8')).toBe('{}');
      });

      test('a DIRECTORY there (a tree, walked): still refused, nothing removed', () => {
        const dir = contrib();
        const tree = join(dir, '_seed.json');
        mkdirSync(join(tree, 'a'), { recursive: true, mode: 0o755 });
        writeFileSync(join(tree, 'a', 'f'), 'x');
        expect(() => io.removeTree(tree, dir)).toThrow(/its directory '\S+\/contrib' is group- or world-writable/);
        expect(readFileSync(join(tree, 'a', 'f'), 'utf8')).toBe('x');
      });

      test('a symbolic link there is a leaf: the link goes, never its target', () => {
        const dir = contrib();
        const target = join(root, 'precious');
        writeFileSync(target, 'keep');
        symlinkSync(target, join(dir, '_seed.json'));
        io.removeTree(join(dir, '_seed.json'), dir);
        expect(lstatFacts(join(dir, '_seed.json'))).toBeNull();
        expect(readFileSync(target, 'utf8')).toBe('keep');
      });
    });
  });

  test('renameDir moves a real directory onto a free name only', () => {
    nested('from');
    io.renameDir(join(root, 'from'), join(root, 'to'));
    expect(lstatFacts(join(root, 'to'))?.type).toBe('dir');
    nested('busy');
    expect(() => io.renameDir(join(root, 'to'), join(root, 'busy'))).toThrow('it exists');
    writeFileSync(join(root, 'file'), 'x');
    expect(() => io.renameDir(join(root, 'file'), join(root, 'free'))).toThrow('not a real directory');
  });

  test('appendSync appends (creating 0600) and refuses a symlink at the path', () => {
    const dir = nested('j');
    const path = join(dir, 'journal.jsonl');
    io.appendSync(path, 'one\n');
    io.appendSync(path, 'two\n');
    expect(readFileSync(path, 'utf8')).toBe('one\ntwo\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const victim = join(root, 'victim');
    writeFileSync(victim, 'keep');
    symlinkSync(victim, join(dir, 'planted'));
    expect(() => io.appendSync(join(dir, 'planted'), 'x')).toThrow('without following a link');
    expect(readFileSync(victim, 'utf8')).toBe('keep');
  });

  test('readOperatorFile: bytes, owner, mode, sha — never through a link, never a second hard link', () => {
    const dir = nested('o');
    const path = join(dir, 'vhost.conf');
    writeFileSync(path, 'ServerName example.org\n', { mode: 0o644 });
    const file = io.readOperatorFile(path);
    expect(Buffer.from(file.bytes).toString()).toBe('ServerName example.org\n');
    expect(file.uid).toBe(UID);
    expect(file.mode).toBe(0o644);
    expect(file.sha).toBe(new Bun.CryptoHasher('sha256').update('ServerName example.org\n').digest('hex'));
    symlinkSync(path, join(dir, 'link.conf'));
    expect(() => io.readOperatorFile(join(dir, 'link.conf'))).toThrow('symbolic link');
    linkSync(path, join(dir, 'hard.conf'));
    expect(() => io.readOperatorFile(path)).toThrow('2 hard links');
    mkdirSync(join(dir, 'd'));
    expect(() => io.readOperatorFile(join(dir, 'd'))).toThrow('not a regular file');
  });

  // RDA-819: discovery reads what another site keeps under its own tree; the write door still refuses it.
  test('readFoundFile: an untrusted ancestor and a second hard link are facts, a link or a directory is refused', () => {
    const dir = nested('www', 'site', 'conf');
    const path = join(dir, 'vhost.conf');
    writeFileSync(path, 'ServerName other.org\n');
    linkSync(path, join(dir, 'twin.conf'));
    chmodSync(join(root, 'www', 'site'), 0o775);
    expect(() => io.readOperatorFile(path)).toThrow('is group- or world-writable');
    const found = io.readFoundFile(path);
    expect(Buffer.from(found.bytes).toString()).toBe('ServerName other.org\n');
    expect(found.links).toBe(2);
    symlinkSync(path, join(dir, 'link.conf'));
    expect(() => io.readFoundFile(join(dir, 'link.conf'))).toThrow('symbolic link');
    expect(() => io.readFoundFile(dir)).toThrow('not a regular file');
  });

  test('readOperatorFile caps: 8 MiB by default; a binary cap reads the Bun archive; a larger cap is clamped', () => {
    const dir = nested('cap');
    const path = join(dir, 'bun-linux-aarch64.zip');
    writeFileSync(path, '', { mode: 0o600 });
    truncateSync(path, 36_602_920); // the drill's real archive size (sparse: nothing is written)
    expect(() => io.readOperatorFile(path)).toThrow(`over the ${READ_CAP_BYTES}-byte cap`);
    expect(io.readOperatorFile(path, BINARY_READ_CAP_BYTES).bytes.length).toBe(36_602_920);
    truncateSync(path, BINARY_READ_CAP_BYTES + 1);
    expect(() => io.readOperatorFile(path, Number.MAX_SAFE_INTEGER)).toThrow(`over the ${BINARY_READ_CAP_BYTES}-byte cap`);
  });

  test('readRootFile: text, or null when absent or a link', () => {
    const dir = nested('rr');
    writeFileSync(join(dir, 'sudoers'), '@includedir /etc/sudoers.d\n');
    expect(io.readRootFile(join(dir, 'sudoers'))).toBe('@includedir /etc/sudoers.d\n');
    expect(io.readRootFile(join(dir, 'absent'))).toBeNull();
    symlinkSync(join(dir, 'sudoers'), join(dir, 'link'));
    expect(io.readRootFile(join(dir, 'link'))).toBeNull();
  });

  test('removeOperatorFile: only the file that still hashes to the confirmed sha256; a link or another file stays (any parent: the kit may sit in a world-writable /tmp)', () => {
    const dir = nested('kit');
    chmodSync(dir, 0o1777);
    const kit = join(dir, 'museum.kit.tar.gz');
    const bytes = 'kit bytes';
    const digest = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(kit, bytes);
    writeFileSync(join(dir, 'victim'), bytes);
    symlinkSync(join(dir, 'victim'), join(dir, 'link.tar.gz'));
    expect(() => io.removeOperatorFile(join(dir, 'link.tar.gz'), digest)).toThrow('it is a symbolic link');
    expect(readFileSync(join(dir, 'victim'), 'utf8')).toBe(bytes);
    expect(() => io.removeOperatorFile(kit, 'f'.repeat(64))).toThrow(`its sha256 is ${digest}, not the ${'f'.repeat(64)} confirmed`);
    expect(statSync(kit).isFile()).toBe(true);
    expect(() => io.removeOperatorFile(join(dir, 'absent'), digest)).toThrow('cannot open it (ENOENT)');
    io.removeOperatorFile(kit, digest);
    expect(() => lstatSync(kit)).toThrow();
    expect(readFileSync(join(dir, 'victim'), 'utf8')).toBe(bytes);
  });

  test("removeOperatorFile: root removes the kit from an account's own home (RDA-415), and a swap of the file or of the directory meanwhile removes nothing else", () => {
    const dir = nested('admin_home');
    if (UID === 0) chownSync(dir, 1000, 1000);
    const bytes = 'kit bytes';
    const digest = createHash('sha256').update(bytes).digest('hex');
    const kit = join(dir, 'kit.tar.gz');
    const cwd = process.cwd();
    const getuid = process.getuid;
    process.getuid = () => 0; // init runs as root: the directory is another account's
    try {
      writeFileSync(kit, bytes);
      io.removeOperatorFile(kit, digest);
      expect(() => lstatSync(kit)).toThrow();
      // the file replaced after its digest was read
      writeFileSync(kit, bytes);
      const swapsFile = initHostIo(exec, { trustRoot: root, rootUid: UID, onPinned: () => {
        writeFileSync(`${kit}.other`, 'not the kit');
        renameSync(`${kit}.other`, kit);
      } });
      expect(() => swapsFile.removeOperatorFile(kit, digest)).toThrow('it was replaced while it was checked');
      expect(readFileSync(kit, 'utf8')).toBe('not the kit');
      // the directory replaced by a link to another one holding the same bytes
      writeFileSync(kit, bytes);
      const victim = join(nested('elsewhere'), 'kit.tar.gz');
      writeFileSync(victim, bytes);
      const swapsDir = initHostIo(exec, { trustRoot: root, rootUid: UID, onPinned: () => {
        renameSync(dir, `${dir}.moved`);
        symlinkSync(dirname(victim), dir);
      } });
      swapsDir.removeOperatorFile(kit, digest);
      expect(readFileSync(victim, 'utf8')).toBe(bytes);
      expect(() => lstatSync(join(`${dir}.moved`, 'kit.tar.gz'))).toThrow();
      expect(() => io.removeOperatorFile(join(dir, 'kit.tar.gz'), digest)).toThrow('its directory cannot be opened without following a link');
      expect(readFileSync(victim, 'utf8')).toBe(bytes);
      expect(process.cwd()).toBe(cwd);
    } finally {
      process.getuid = getuid;
    }
  });

  test('ensureDir creates once with the mode; an existing non-directory is refused', () => {
    const path = join(root, 'kept');
    ensureDir(io, path, 0o700, UID, GID, lstatFacts);
    expect(statSync(path).mode & 0o777).toBe(0o700);
    ensureDir(io, path, 0o700, UID, GID, lstatFacts); // kept as it is
    writeFileSync(join(root, 'plain'), 'x');
    expect(() => ensureDir(io, join(root, 'plain'), 0o700, UID, GID, lstatFacts)).toThrow('not a directory');
  });

  test('the ProvisionIo doors are hostIo’s, on the same seam', () => {
    const dir = join(root, 'pdir');
    io.mkdir(dir, 0o750);
    io.chmod(dir, 0o750);
    expect(statSync(dir).mode & 0o777).toBe(0o750);
    const temp = io.writeTemp(join(dir, 'x'), 'body', 0o600);
    expect(temp.endsWith('.dedalo-provision.tmp')).toBe(true);
    io.removeTemp(temp);
  });
});

describe('readProcFile serves the allowlist only', () => {
  test('allowed paths are read (here from the scratch /proc), anything else is refused loudly', () => {
    const proc = nested('fakeproc', 'proc', 'sys', 'kernel');
    writeFileSync(join(proc, 'osrelease'), '4.18.0-553.el8_10.x86_64\n');
    nested('fakeproc', 'proc', 'self');
    writeFileSync(join(root, 'fakeproc', 'proc', 'self', 'environ'), 'PATH=/usr/bin\0');
    expect(io.readProcFile('/proc/sys/kernel/osrelease')).toBe('4.18.0-553.el8_10.x86_64\n');
    expect(io.readProcFile('/proc/self/environ')).toBe('PATH=/usr/bin\0');
    expect(io.readProcFile('/proc/locks')).toBeNull(); // allowed, absent here
    // One process's status (its Gid and Groups: does the running work system hold the socket group?) — and nothing else of it.
    nested('fakeproc', 'proc', '4242');
    writeFileSync(join(root, 'fakeproc', 'proc', '4242', 'status'), 'Gid:\t1000\t1000\t1000\t1000\nGroups:\t1000 986 \n');
    expect(io.readProcFile('/proc/4242/status')).toContain('Groups:\t1000 986');
    expect(io.readProcFile('/proc/4243/status')).toBeNull(); // allowed, no such process
    for (const bad of ['/proc/cpuinfo', '/etc/passwd', '/proc/self/../1/environ', '/proc/1/environ', '/proc/4242/environ', '/proc/4242/cmdline', '/proc/0/status', '/proc/4242/task/1/status', '/proc/4242/../self/status', '/proc/sys/kernel/hostname', '/proc/net/../self/x']) {
      expect(() => io.readProcFile(bad)).toThrow('not on the /proc allowlist');
    }
    expect(PROC_ALLOWLIST).toHaveLength(6);
    expect(procPathAllowed('/proc/self/attr/current')).toBe(true);
    expect(procPathAllowed('/proc/net/tcp6')).toBe(true);
    expect(procPathAllowed('/proc/sys/kernel/random/boot_id')).toBe(true);
  });

  test('a link at the last component is not followed', () => {
    const self = nested('fakeproc', 'proc', 'self');
    writeFileSync(join(root, 'secret'), 'x');
    symlinkSync(join(root, 'secret'), join(self, 'cmdline'));
    expect(readlinkSync(join(self, 'cmdline'))).toBe(join(root, 'secret'));
    expect(io.readProcFile('/proc/self/cmdline')).toBeNull();
  });
});

describe('flock.ts refuses a planted link at the lock paths (O_NOFOLLOW)', () => {
  test('init.lock and web.lock', () => {
    const lockIo = flockIo();
    for (const name of ['init.lock', 'web.lock']) {
      const victim = join(root, `victim-${name}`);
      writeFileSync(victim, '');
      symlinkSync(victim, join(root, name));
      expect(() => lockIo.openLockFile(join(root, name), { uid: UID, gid: GID, mode: 0o600, create: true })).toThrow();
    }
  });
});

// C11 S4b F5 (beta9 condition a/b): install.sh's rerun_args read as DATA from the stage init started
// in, before any world (rootUid 0 — and this uid, the account install.sh → init runs as): the stage
// a real 0700 directory of that owner; the file regular, one link, 0600, that owner, bounded.
describe('readStageFileAt: a stage file read as data', () => {
  let n = 0;
  const stage = async () => {
    const dir = join(await freshScratch(`stage_read_${n++}`), 'stage');
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
  };
  const file = (dir: string, body = 'cd /x && sh install.sh t\n', mode = 0o600) => {
    writeFileSync(join(dir, 'rerun_args'), body, { mode });
    chmodSync(join(dir, 'rerun_args'), mode);
  };
  test('the file as install.sh writes it: its text', async () => {
    const dir = await stage();
    file(dir);
    expect(readStageFileAt(dir, 'rerun_args', 8192)).toEqual({ text: 'cd /x && sh install.sh t\n' });
  });
  test('nothing there: absent (only then)', async () => {
    expect(readStageFileAt(await stage(), 'rerun_args', 8192)).toEqual({ absent: true });
  });
  test('refused, said: not 0600, a link, two links, over the cap, a stage not 0700, a stage that is a link', async () => {
    const why = (dir: string) => {
      const read = readStageFileAt(dir, 'rerun_args', 64);
      return 'why' in read ? read.why : JSON.stringify(read);
    };
    const loose = await stage();
    file(loose, 'x\n', 0o644);
    expect(why(loose)).toContain("is not root's own 0600 file");
    const linked = await stage();
    file(linked);
    renameSync(join(linked, 'rerun_args'), join(linked, 'real'));
    symlinkSync(join(linked, 'real'), join(linked, 'rerun_args'));
    expect(why(linked)).toContain('is a symbolic link');
    const hard = await stage();
    file(hard);
    linkSync(join(hard, 'rerun_args'), join(hard, 'other'));
    expect(why(hard)).toContain('not a regular file with one link');
    const big = await stage();
    file(big, `${'a'.repeat(100)}\n`);
    expect(why(big)).toContain('over the 64-byte cap');
    const open = await stage();
    file(open);
    chmodSync(open, 0o755);
    expect(why(open)).toContain("is not root's own 0700 stage");
    const away = await stage();
    file(away);
    const alias = join(away, '..', 'alias');
    symlinkSync(away, alias);
    expect(why(alias)).toContain('is not a real directory');
  });
  // beta9 review of 93bebcd72d #1/#4: the owner set is root or the uid running init — a stage or a
  // file of ANOTHER owner is refused (off root there is no such file to make: the stat reports it)
  test('a stage of another owner, and a file of another owner, are refused; the same as this uid read', async () => {
    const self = process.geteuid?.() ?? 0;
    const dir = await stage();
    file(dir);
    const foreign = (stats: Stats): Stats => Object.assign(stats, { uid: 4242 });
    const read = (seam: Parameters<typeof readStageFileAt>[3]) => readStageFileAt(dir, 'rerun_args', 8192, seam);
    expect(read({ selfUid: self })).toEqual({ text: 'cd /x && sh install.sh t\n' });
    const stageWhy = read({ selfUid: self, lstat: path => foreign(lstatSync(path)) });
    expect('why' in stageWhy ? stageWhy.why : '').toContain("is not root's own 0700 stage (uid 4242");
    const fileWhy = read({ selfUid: self, fstat: fd => foreign(fstatSync(fd)) });
    expect('why' in fileWhy ? fileWhy.why : '').toContain("is not root's own 0600 file (uid 4242");
  });
  // #2: decoded fatally — a byte that is not UTF-8 would print as U+FFFD, not the word given
  test('a file that is not UTF-8: refused, said (never U+FFFD in a printed word)', async () => {
    const dir = await stage();
    writeFileSync(join(dir, 'rerun_args'), Buffer.from([0x63, 0x64, 0x20, 0xff, 0x0a]), { mode: 0o600 });
    chmodSync(join(dir, 'rerun_args'), 0o600);
    const read = readStageFileAt(dir, 'rerun_args', 8192);
    expect('why' in read ? read.why : JSON.stringify(read)).toContain('is not UTF-8');
  });
});

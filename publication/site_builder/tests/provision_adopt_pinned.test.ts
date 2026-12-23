/**
 * RCY-108 — ADOPTION'S RELOCATE NEVER MOVES A TREE A PLANTED LINK NAMES.
 *
 * `provision adopt` runs as root and renames each pre-instance release store
 * (`<PREPROD_ROOT|PROD_ROOT>/.releases/<slug>`) and the audit trail
 * (`<SITES_ROOT>/.audit/audit.jsonl`) into the adopted layout. Those roots are the pre-instance
 * SERVICE USER's. Its io used to override `hostIo()`'s pinned rename with a by-path
 * `renameSync`, so that user could plant `.releases -> /` and have root move `/etc` (or another
 * museum's store / audit trail) into this museum's webspace.
 *
 * Driven here with the REAL `adoptIo()` against a scratch tree (the suite is not root, so its
 * directories are "not root's alone" exactly as the service user's roots are on a host — the
 * default pin law refuses without any seam). The outcome is what is asserted: the planted
 * target's bytes stay where they were; a clean store moves (the control).
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { adoptIo, applyMigration, type MigrationStep, type PreInstance, preInstanceSurface } from '../src/provision/adopt';
import { SCRATCH_ROOT } from './fixtures/instance';

const GATE_DIR = join(SCRATCH_ROOT, 'adopt_pinned_gate');
afterEach(() => rmSync(GATE_DIR, { recursive: true, force: true }));

/**
 * The account running the suite, by the same NSS answer `hostIo().stat` reports — INCLUDING its
 * fallback: a uid with no passwd entry (the CI image's bare uid 1001) is named by its number
 * there (apply.ts nameOfUser), and `id -nu` prints nothing for it.
 */
const MY_UID = String(process.getuid?.() ?? 0);
const NAMED = spawnSync('id', ['-nu', MY_UID], { encoding: 'utf8' });
const ME = (NAMED.status === 0 ? NAMED.stdout.trim() : '') || MY_UID;

/** Only `identity` is read by a relocate; the rest of a PreInstance is not this gate's. */
function preOwnedBy(user: string): PreInstance {
  return { identity: { user, group: user } } as unknown as PreInstance;
}

/**
 * <gate>/preprod/                 the service user's PREPROD_ROOT
 * <gate>/outside/etc/secret       what must never move (stands for /etc, or another museum's store)
 * <gate>/web/x.example/           the adopted webspace (destination parent)
 */
function scene(): { preprod: string; outside: string; victim: string; to: string } {
  mkdirSync(GATE_DIR, { recursive: true });
  const base = realpathSync(GATE_DIR);
  const preprod = join(base, 'preprod');
  const outside = join(base, 'outside');
  const victim = join(outside, 'etc');
  mkdirSync(preprod, { recursive: true });
  mkdirSync(victim, { recursive: true });
  writeFileSync(join(victim, 'secret'), 'root:$6$must-stay-put\n');
  return { preprod, outside, victim, to: join(base, 'web', 'x.example', 'store') };
}

/** `<root>/.releases/<slug>` — ASKED OF adopt.ts (the one place the retired shape is spelled). */
function storeOf(root: string, slug: string): string {
  return preInstanceSurface(root, slug, 'preprod').storeDir;
}

function relocate(from: string, to: string, entry: 'dir' | 'file' = 'dir'): MigrationStep {
  return { kind: 'relocate', what: "site 'etc's preprod release store", from, to, entry };
}

function run(step: MigrationStep, owner = ME) {
  return applyMigration([step], preOwnedBy(owner), adoptIo());
}

describe('RCY-108: relocate is pinned and moves only what the pre-instance daemon left', () => {
  test('a link PLANTED AT AN INTERMEDIATE COMPONENT of the source (.releases -> elsewhere) is refused; the target never moves', () => {
    const { preprod, outside, victim, to } = scene();
    symlinkSync(outside, dirname(storeOf(preprod, 'etc')));
    const report = run(relocate(storeOf(preprod, 'etc'), to));
    expect(report.ok).toBe(false);
    expect(report.failure?.detail ?? '').toMatch(/symbolic link in a directory that is not root's alone/);
    expect(readFileSync(join(victim, 'secret'), 'utf8')).toBe('root:$6$must-stay-put\n');
    expect(existsSync(to)).toBe(false);
  });

  test('a link at the FINAL component (the store itself a link) is refused: a store is a real directory', () => {
    const { preprod, victim, to } = scene();
    mkdirSync(dirname(storeOf(preprod, 'etc')));
    symlinkSync(victim, storeOf(preprod, 'etc'));
    const report = run(relocate(storeOf(preprod, 'etc'), to));
    expect([report.ok, report.failure?.detail ?? '']).toEqual([false, expect.stringMatching(/is a symlink, not the real directory/)]);
    expect(lstatSync(storeOf(preprod, 'etc')).isSymbolicLink()).toBe(true);
    expect(existsSync(to)).toBe(false);
  });

  test('a source NOT owned by the pre-instance service user is refused — nothing moves', () => {
    const { preprod, to } = scene();
    mkdirSync(storeOf(preprod, 'etc'), { recursive: true });
    const report = run(relocate(storeOf(preprod, 'etc'), to), 'not-the-service-user');
    expect([report.ok, report.failure?.detail ?? '']).toEqual([false, expect.stringMatching(/not by the pre-instance service user 'not-the-service-user'/)]);
    expect(existsSync(storeOf(preprod, 'etc'))).toBe(true);
    expect(existsSync(to)).toBe(false);
  });

  test('the audit trail must be a REGULAR FILE: a directory planted at its name is refused', () => {
    const { preprod, to } = scene();
    mkdirSync(join(preprod, '.audit', 'audit.jsonl'), { recursive: true });
    const report = run(relocate(join(preprod, '.audit', 'audit.jsonl'), `${to}.jsonl`, 'file'));
    expect([report.ok, report.failure?.detail ?? '']).toEqual([false, expect.stringMatching(/is a dir, not the regular file/)]);
  });

  test('CONTROL: a real store owned by the service user, no link on the way, moves whole', () => {
    const { preprod, to } = scene();
    const store = storeOf(preprod, 'collection');
    mkdirSync(join(store, '20260829-draft'), { recursive: true });
    writeFileSync(join(store, '20260829-draft', 'index.html'), '<h1>draft</h1>\n');
    const report = run(relocate(store, to));
    expect([report.ok, report.outcomes.map(outcome => outcome.status)]).toEqual([true, ['done']]);
    expect(readdirSync(to)).toEqual(['20260829-draft']);
    expect(existsSync(store)).toBe(false);
  });
});

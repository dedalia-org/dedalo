/**
 * RCZ-183 (RCY-257's class, agent side): /v1/status counts pub/ through Bun's non-incremental
 * opendir. The real fs's count is cached on pub/'s identity, and a LARGE store's count is reused for
 * PUB_COUNT_MAX_AGE_MS even while a push changes it — never a full directory read per engine poll.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  nodeProbeFs,
  PUB_COUNT_MAX_AGE_MS,
  PUB_COUNT_RACY_MS,
  PUB_COUNT_REUSE_MIN,
  type PubCountHeld,
  pubCountReadsForTests,
  reusablePubCount,
} from '../src/media/probe';

const roots: string[] = [];
function pubDir(files: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'pub_count_'));
  roots.push(dir);
  for (let i = 0; i < files; i += 1) writeFileSync(join(dir, `m${i}`), '');
  return dir;
}
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe('pub/ marker count (the status probe)', () => {
  test('a small store: every change is seen at once on the real fs (a racy count is never trusted)', async () => {
    const dir = pubDir(3);
    expect(await nodeProbeFs.countFiles(dir)).toBe(3);
    writeFileSync(join(dir, 'm3'), ''); // same tick as the count on a coarse clock: still seen
    expect(await nodeProbeFs.countFiles(dir)).toBe(4);
    renameSync(join(dir, 'm3'), join(dir, 'renamed'));
    expect(await nodeProbeFs.countFiles(dir)).toBe(4);
    rmSync(join(dir, 'renamed'));
    expect(await nodeProbeFs.countFiles(dir)).toBe(3);
  });

  describe('the reuse rule (reusablePubCount)', () => {
    const T = 1_000_000;
    const held = (over: Partial<PubCountHeld> = {}): PubCountHeld => ({
      dir: '/p',
      node: '1:2',
      identity: '1:2:a:b',
      changedMs: T - 10_000,
      count: 3,
      at: T,
      ...over,
    });
    const look = { node: '1:2', identity: '1:2:a:b', changedMs: T - 10_000 };
    test('a settled count of an unchanged directory is reused (one read per change, not per poll)', () => {
      expect(reusablePubCount(held(), '/p', look, T + 5_000)).toBe(true);
    });
    test('RCZ-183 review: a RACY count (taken within PUB_COUNT_RACY_MS of the change) is never trusted on identity', () => {
      // a write in the same coarse tick leaves mtime/ctime — the identity — equal
      expect(reusablePubCount(held({ changedMs: T - PUB_COUNT_RACY_MS }), '/p', { ...look, changedMs: T - PUB_COUNT_RACY_MS }, T + 5_000)).toBe(false);
    });
    test('a small store that changed is recounted; another directory never answers', () => {
      expect(reusablePubCount(held(), '/p', { ...look, identity: '1:2:c:d' }, T + 1)).toBe(false);
      expect(reusablePubCount(held(), '/q', look, T + 1)).toBe(false);
      expect(reusablePubCount(null, '/p', look, T + 1)).toBe(false);
    });
    test('a LARGE store is reused while fresh, the SAME store only (a replaced/remounted pub/ is recounted)', () => {
      const big = held({ count: PUB_COUNT_REUSE_MIN });
      const changed = { ...look, identity: '1:2:c:d' };
      expect(reusablePubCount(big, '/p', changed, T + PUB_COUNT_MAX_AGE_MS - 1)).toBe(true);
      expect(reusablePubCount(big, '/p', changed, T + PUB_COUNT_MAX_AGE_MS)).toBe(false);
      expect(reusablePubCount(big, '/p', { ...changed, node: '1:9' }, T + 1)).toBe(false);
      expect(reusablePubCount(big, '/p', { ...changed, node: '7:2' }, T + 1)).toBe(false);
    });
  });

  test('a LARGE store being marked is NOT re-read per poll: the count is reused within its age bound', async () => {
    const dir = pubDir(PUB_COUNT_REUSE_MIN);
    expect(await nodeProbeFs.countFiles(dir)).toBe(PUB_COUNT_REUSE_MIN);
    const reads = pubCountReadsForTests();
    for (let poll = 0; poll < 5; poll += 1) {
      writeFileSync(join(dir, `push${poll}`), ''); // a push marking records between polls
      expect(await nodeProbeFs.countFiles(dir)).toBe(PUB_COUNT_REUSE_MIN); // as of at most PUB_COUNT_MAX_AGE_MS ago
    }
    expect(pubCountReadsForTests()).toBe(reads);
  });

  test.if(process.getuid?.() !== 0)('a reused count never hides a lost read grant: EACCES still reaches the probe (skipped as root, which reads through any mode)', async () => {
    const dir = pubDir(PUB_COUNT_REUSE_MIN);
    expect(await nodeProbeFs.countFiles(dir)).toBe(PUB_COUNT_REUSE_MIN);
    chmodSync(dir, 0o000);
    try {
      await expect(nodeProbeFs.countFiles(dir)).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  test('an absent pub/ still rejects ENOENT (probeMedia reads it as zero markers)', async () => {
    await expect(nodeProbeFs.countFiles(join(tmpdir(), 'no_such_pub_dir_rcz183'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

/**
 * handover.ts's PRODUCTION DOORS on a real filesystem (review of 5d5736d463 S2 #2 / S3 #8): the
 * gates of run.ts drive a fake host, which proves run.ts CALLS a door — these prove the door does
 * what install.sh reads. takeInitHandover: the mark removed and the stage returned (run.ts writes
 * the kept verdict there); nothing taken outside a stage or without a mark; an unremovable mark
 * said, never thrown. writeRuleKept: one line, mode 0600, under INIT_RULE_KEPT_NAME; a failure said.
 * And initHostIo's wiring: the take reads process.cwd(), the verdict goes where it is told.
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeScratchDir, scratchDir } from '../../../test/helpers/scratch_dir';
import type { ProvisionExec } from '../src/provision/exec_contract';
import { STAGE_DIR_NAME } from '../src/provision/init/constants';
import { INIT_HANDOVER_NAME, INIT_RULE_KEPT_NAME, takeInitHandover, writeRuleKept } from '../src/provision/init/handover';
import { initHostIo } from '../src/provision/init/host_io';

const asRoot = process.getuid?.() === 0;

/** `<root>/stage`, holding the hand-over mark when `marked`. */
function stageIn(root: string, marked: boolean): string {
  const stage = join(root, STAGE_DIR_NAME);
  mkdirSync(stage);
  if (marked) writeFileSync(join(stage, INIT_HANDOVER_NAME), '', { mode: 0o600 });
  return stage;
}

describe('takeInitHandover (the real door)', () => {
  test('a stage with the mark: the mark removed, the stage returned, nothing said', () => {
    const root = scratchDir('init_handover', { realpath: true });
    try {
      const stage = stageIn(root, true);
      const said: string[] = [];
      expect(takeInitHandover(stage, line => said.push(line))).toBe(stage);
      expect(existsSync(join(stage, INIT_HANDOVER_NAME))).toBe(false);
      expect(said).toEqual([]);
    } finally {
      removeScratchDir(root);
    }
  });

  test('no mark in the stage: nothing taken (null), nothing said', () => {
    const root = scratchDir('init_handover', { realpath: true });
    try {
      const stage = stageIn(root, false);
      const said: string[] = [];
      expect(takeInitHandover(stage, line => said.push(line))).toBeNull();
      expect(said).toEqual([]);
    } finally {
      removeScratchDir(root);
    }
  });

  test('a directory that is not a stage: a file of that name there is not ours — left, null, nothing said', () => {
    const root = scratchDir('init_handover', { realpath: true });
    try {
      const elsewhere = join(root, 'elsewhere');
      mkdirSync(elsewhere);
      writeFileSync(join(elsewhere, INIT_HANDOVER_NAME), '');
      const said: string[] = [];
      expect(takeInitHandover(elsewhere, line => said.push(line))).toBeNull();
      expect(existsSync(join(elsewhere, INIT_HANDOVER_NAME))).toBe(true);
      expect(said).toEqual([]);
    } finally {
      removeScratchDir(root);
    }
  });

  test.skipIf(asRoot)('an unremovable mark (the stage not writable): null, said in one line naming it, never thrown', () => {
    const root = scratchDir('init_handover', { realpath: true });
    const stage = stageIn(root, true);
    try {
      chmodSync(stage, 0o500);
      const said: string[] = [];
      expect(takeInitHandover(stage, line => said.push(line))).toBeNull();
      expect(existsSync(join(stage, INIT_HANDOVER_NAME))).toBe(true);
      expect(said).toHaveLength(1);
      expect(said[0]).toStartWith(`provision init: cannot remove the hand-over mark ${join(stage, INIT_HANDOVER_NAME)}: `);
    } finally {
      chmodSync(stage, 0o700);
      removeScratchDir(root);
    }
  });
});

describe('writeRuleKept (the real door)', () => {
  test('one line (newlines folded), mode 0600, under INIT_RULE_KEPT_NAME; nothing said', () => {
    const root = scratchDir('init_handover', { realpath: true });
    try {
      const stage = stageIn(root, false);
      const said: string[] = [];
      writeRuleKept(stage, 'another run holds\nthe instance', line => said.push(line));
      const path = join(stage, INIT_RULE_KEPT_NAME);
      expect(readFileSync(path, 'utf8')).toBe('another run holds the instance\n');
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(said).toEqual([]);
    } finally {
      removeScratchDir(root);
    }
  });

  test.skipIf(asRoot)('an unwritable stage: said in one line naming the file and why, never thrown', () => {
    const root = scratchDir('init_handover', { realpath: true });
    const stage = stageIn(root, false);
    try {
      chmodSync(stage, 0o500);
      const said: string[] = [];
      writeRuleKept(stage, 'why', line => said.push(line));
      expect(existsSync(join(stage, INIT_RULE_KEPT_NAME))).toBe(false);
      expect(said).toHaveLength(1);
      expect(said[0]).toStartWith(`provision init: cannot write ${join(stage, INIT_RULE_KEPT_NAME)} (init keeps the installer's rule: why): `);
    } finally {
      chmodSync(stage, 0o700);
      removeScratchDir(root);
    }
  });
});

describe('initHostIo: the doors wired to handover.ts', () => {
  test('takeHandover takes the mark of the WORKING DIRECTORY; markRuleKept writes the verdict where it is told', () => {
    const root = scratchDir('init_handover', { realpath: true });
    const before = process.cwd();
    try {
      const stage = stageIn(root, true);
      const io = initHostIo({ userId: () => 0 } as unknown as ProvisionExec, { trustRoot: root });
      process.chdir(stage);
      const said: string[] = [];
      expect(io.takeHandover(line => said.push(line))).toBe(stage);
      expect(existsSync(join(stage, INIT_HANDOVER_NAME))).toBe(false);
      io.markRuleKept(stage, 'kept here', line => said.push(line));
      expect(readFileSync(join(stage, INIT_RULE_KEPT_NAME), 'utf8')).toBe('kept here\n');
      expect(statSync(join(stage, INIT_RULE_KEPT_NAME)).mode & 0o777).toBe(0o600);
      expect(said).toEqual([]);
    } finally {
      process.chdir(before);
      removeScratchDir(root);
    }
  });
});

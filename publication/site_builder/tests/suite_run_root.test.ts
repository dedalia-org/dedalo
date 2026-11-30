/**
 * THIS RUN HAS ITS OWN ROOTS (tests/preload.ts, ../../test/helpers/suite_run_root.ts).
 *
 * Every `bun test` in a checkout used to work in the one scratch tree beside the committed
 * `.env.test`, and two runs at once — two lanes' verify in one tree — wiped each other's
 * roots mid-test. What is asserted here is the OUTCOME inside a run: the roots the daemon config
 * resolved are under this run's directory and nowhere in the package; the config was parsed from
 * the same bytes as the committed file; and the variable the preload sets is the one the config
 * reads. That two concurrent runs get DIFFERENT directories is the root gate's
 * (test/unit/suite_run_root_native.test.ts runs a real pair); it reads the line printed below.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { defaultEnvFilePath } from '../src/config';
import { roots, SCRATCH_DIR_NAME, SCRATCH_ROOT } from './fixtures/instance';
import { PRELOAD_ENV_FILE_VAR, SUITE_RUN } from './preload';

const PACKAGE_DIR = resolve(import.meta.dir, '..');

// One line, read by the concurrent-pair gate: where this process's roots are.
console.log(`SUITE_RUN_ROOT=${SUITE_RUN.root}`);

describe('the suite run root', () => {
  test("the preload's variable is the one the daemon config reads", () => {
    expect(defaultEnvFilePath({ [PRELOAD_ENV_FILE_VAR]: '/somewhere/named.env', NODE_ENV: 'test' })).toBe('/somewhere/named.env');
    expect(process.env[PRELOAD_ENV_FILE_VAR]).toBe(SUITE_RUN.envFile ?? process.env[PRELOAD_ENV_FILE_VAR]);
  });

  test('every root the config resolved is under this run’s directory — none in the package', () => {
    const all = [roots.sitesRoot, roots.agentStateRoot, roots.auditDir, roots.webspaceBase, roots.configDir];
    expect(all.length).toBe(5);
    for (const root of all) {
      expect(root.startsWith(`${SUITE_RUN.root}/`), root).toBe(true);
      expect(root.startsWith(`${PACKAGE_DIR}/`), root).toBe(false);
    }
    expect(SCRATCH_ROOT).toBe(join(SUITE_RUN.root, SCRATCH_DIR_NAME));
  });

  test('the config was parsed from the committed .env.test, byte for byte', () => {
    expect(SUITE_RUN.envFile).not.toBeNull();
    expect(dirname(SUITE_RUN.envFile as string)).toBe(SUITE_RUN.root);
    expect(readFileSync(SUITE_RUN.envFile as string, 'utf8')).toBe(readFileSync(join(PACKAGE_DIR, '.env.test'), 'utf8'));
  });
});

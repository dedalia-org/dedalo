/**
 * THIS RUN'S OWN ROOTS, before any test module loads (bunfig.toml [test] preload).
 *
 * src/config.ts reads a NAMED env file and resolves relative roots beside it; the committed
 * `.env.test` therefore meant ONE `<package>/.test-tmp/` for every `bun test` in a checkout, and
 * two runs at once (two lanes' verify in one tree) wiped each other's roots mid-test. The run
 * gets a fresh directory with a verbatim copy of `.env.test` in it, and `DEDALO_SITE_ENV_FILE`
 * names the copy — same bytes, a tree only this run has (../../test/helpers/suite_run_root.ts).
 *
 * The variable's NAME is spelled here, not imported: importing src/config.ts would resolve the
 * config before the variable is set. tests/suite_run_root.test.ts pins it to ENV_FILE_VAR.
 */
import { afterAll } from 'bun:test';
import { join } from 'node:path';
import { declareSuiteRunRoot, removeSuiteRunRoot } from '../../../test/helpers/suite_run_root';

export const PRELOAD_ENV_FILE_VAR = 'DEDALO_SITE_ENV_FILE';

export const SUITE_RUN = declareSuiteRunRoot({
  packageDir: join(import.meta.dir, '..'),
  envFileVar: PRELOAD_ENV_FILE_VAR,
  label: 'site_builder',
});

// Run-wide (a preload's afterAll fires once, after the last file): the roots this run made go with it.
afterAll(() => removeSuiteRunRoot(SUITE_RUN));

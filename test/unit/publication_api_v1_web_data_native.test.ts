/**
 * Publication API v1 (PHP): the SQL allow-lists, the SQL of a whole request and the database
 * name check. The cases live in publication/server_api/v1/test/web_data_Test.php; this gate runs
 * them with the PHP CLI (the CI image installs php-cli; without `php` it is RED, never skipped).
 * DB-less → hermetic.
 */

import { expect, test } from 'bun:test';
import { join } from 'node:path';

const RUNNER = join(import.meta.dir, '../../publication/server_api/v1/test/run.php');

test('publication API v1: every web_data case passes', () => {
	const run = Bun.spawnSync(['php', RUNNER]);
	const lines = run.stdout.toString().trim().split('\n');
	expect(lines.filter((line) => line.startsWith('FAIL'))).toEqual([]);
	const total = JSON.parse(lines.at(-1) ?? '{}') as { cases: number; failed: number };
	expect(total.failed).toBe(0);
	// the file was read whole: 200 cases when this gate was written
	expect(total.cases).toBeGreaterThanOrEqual(200);
	expect(run.exitCode).toBe(0);
});

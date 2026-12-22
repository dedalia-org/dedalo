/**
 * The update.log path — THE resolver updateLogPath (src/core/update/update_log_path.ts)
 * and the engine's resolveLogPath (src/core/update/engine.ts, what updateVersion
 * appends to; it imports the resolver, no copy). An EMPTY
 * UPDATE_LOG_FILE means unset: the default `<private>/update.log`, never an
 * append to '' (RCY-182 review). An existing directory means update.log inside it
 * (RCZ-210). The injected seam still wins.
 */

import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateDir } from '../../src/config/env.ts';
import { configuredWritablePaths } from '../../src/core/install/writable_roots.ts';
import { resolveLogPath } from '../../src/core/update/engine.ts';
import { updateLogPath } from '../../src/core/update/update_log_path.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';

const KEY = 'UPDATE_LOG_FILE';
const saved = process.env[KEY];
const DEFAULT = join(privateDir, 'update.log');

afterEach(() => {
	if (saved === undefined) delete process.env[KEY];
	else process.env[KEY] = saved;
});

test("an EMPTY UPDATE_LOG_FILE resolves to the default <private>/update.log, never ''", () => {
	process.env[KEY] = '';
	expect(updateLogPath()).toBe(DEFAULT);
	expect(resolveLogPath({}), 'the engine appends to the path updateLogPath names').toBe(DEFAULT);
});

test('a set UPDATE_LOG_FILE is used verbatim by the resolver and the engine', () => {
	process.env[KEY] = '/zz_update_log_path/logs/update.log';
	expect(updateLogPath()).toBe('/zz_update_log_path/logs/update.log');
	expect(resolveLogPath({})).toBe('/zz_update_log_path/logs/update.log');
});

test('an existing DIRECTORY means update.log inside it: resolver, engine, boot check and append (RCZ-210)', () => {
	const dir = scratchDir('update-log-');
	try {
		process.env[KEY] = dir;
		const log = join(dir, 'update.log');
		expect(updateLogPath()).toBe(log);
		expect(resolveLogPath({})).toBe(log);
		appendFileSync(resolveLogPath({}), 'line\n'); // EISDIR before
		expect(readFileSync(log, 'utf8')).toBe('line\n');
		// the boot judges the directory the engine appends in, not its parent
		const judged = configuredWritablePaths().filter(({ label }) => label.startsWith(KEY));
		expect(judged.map(({ path }) => path)).toEqual([dir]);
		// a path that does not exist yet, and one below a file, stay file paths
		process.env[KEY] = join(dir, 'later.log');
		expect(updateLogPath()).toBe(join(dir, 'later.log'));
		process.env[KEY] = join(log, 'below');
		expect(updateLogPath()).toBe(join(log, 'below'));
	} finally {
		removeScratchDir(dir);
	}
});

test('the injected seam wins over the environment', () => {
	process.env[KEY] = '';
	expect(resolveLogPath({ logPath: '/zz_seam/update.log' })).toBe('/zz_seam/update.log');
});

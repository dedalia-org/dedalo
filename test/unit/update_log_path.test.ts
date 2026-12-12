/**
 * The update.log path — THE resolver updateLogPath (src/core/update/update_log_path.ts)
 * and the engine's resolveLogPath (src/core/update/engine.ts, what updateVersion
 * appends to; it imports the resolver, no copy). An EMPTY
 * UPDATE_LOG_FILE means unset: the default `<private>/update.log`, never an
 * append to '' (RCY-182 review). The injected seam still wins.
 */

import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { privateDir } from '../../src/config/env.ts';
import { resolveLogPath } from '../../src/core/update/engine.ts';
import { updateLogPath } from '../../src/core/update/update_log_path.ts';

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

test('the injected seam wins over the environment', () => {
	process.env[KEY] = '';
	expect(resolveLogPath({ logPath: '/zz_seam/update.log' })).toBe('/zz_seam/update.log');
});

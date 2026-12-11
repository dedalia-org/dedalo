/**
 * updateLogPath (src/core/update/engine.ts) — THE update.log resolver, shared
 * by the engine's append and the runtime-path census. An EMPTY UPDATE_LOG_FILE
 * means unset: the default `<private>/update.log`, never an append to ''.
 */

import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { privateDir } from '../../src/config/env.ts';
import { updateLogPath } from '../../src/core/update/engine.ts';

const KEY = 'UPDATE_LOG_FILE';
const saved = process.env[KEY];

afterEach(() => {
	if (saved === undefined) delete process.env[KEY];
	else process.env[KEY] = saved;
});

test("an EMPTY UPDATE_LOG_FILE resolves to the default <private>/update.log, never ''", () => {
	process.env[KEY] = '';
	expect(updateLogPath()).toBe(join(privateDir, 'update.log'));
});

test('a set UPDATE_LOG_FILE is used verbatim', () => {
	process.env[KEY] = '/zz_update_log_path/logs/update.log';
	expect(updateLogPath()).toBe('/zz_update_log_path/logs/update.log');
});

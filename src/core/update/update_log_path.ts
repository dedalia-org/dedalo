/**
 * THE update.log resolver (RCY-182) — a LEAF (env + path only), so a reader gets it
 * without pulling the update engine in: the runtime-path census
 * (install/runtime_paths.ts, which
 * the boot's writable-roots judge and the root `--refresh-units` closure load —
 * that closure must never reach the database modules engine.ts imports;
 * install_host_privilege_tripwire). An EMPTY UPDATE_LOG_FILE means unset: the
 * default `<private>/update.log`, never an append to ''.
 * The ONE body: update/engine.ts resolveLogPath imports it (no copy — the key is read
 * in this file alone, and the census entry, this leaf and the engine's append path are
 * held to one path by outcome: test/unit/runtime_paths_census_tripwire.test.ts).
 */

import { join } from 'node:path';
import { privateDir, readEnv } from '../../config/env.ts';

/** Where the engine appends update.log: UPDATE_LOG_FILE, or `<private>/update.log` when unset or empty. */
export function updateLogPath(): string {
	const configured = readEnv('UPDATE_LOG_FILE');
	return configured === undefined || configured === ''
		? join(privateDir, 'update.log')
		: configured;
}

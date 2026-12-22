/**
 * BOOT RECORDER for legacy-aware default directories (`MEDIA_PATH`,
 * `ONTOLOGY_DATA_IO_DIR`).
 *
 * Lives in `src/core/install/` (plan Q2.8, 2026-12-22) so `src/config/` stays
 * write-free and has zero outgoing edges to `src/core/`. Delegates the durable
 * merge-write to `src/core/resolve/server_state.ts` (the single writer of
 * `ts_state.json`).
 *
 * Called at server boot (when not a smoke boot), never at config import:
 * `pg_bin.ts` imports config during the installer's machine preflight, and a
 * refused install writes nothing into its private dir.
 */

import { ONTOLOGY_DATA_IO_LEGACY } from '../../config/catalog/maintenance.ts';
import { readEnv } from '../../config/env.ts';
import {
	type LegacyDirOptions,
	resolveLegacyAwareDefaultDir,
} from '../../config/legacy_dir_default.ts';
import { recordLegacyDirDecision } from '../resolve/server_state.ts';

/**
 * Resolve a legacy-aware default directory and durably record a DERIVED
 * decision in `ts_state.json` (`legacy_dir_fallback`). For boot-time consumers
 * only — never a catalog default thunk.
 */
function recordLegacyAwareDefaultDir(
	key: string,
	legacyRel: readonly string[],
	privateRel: readonly string[],
	options: LegacyDirOptions = {},
): string {
	const resolved = resolveLegacyAwareDefaultDir(key, legacyRel, privateRel, options);
	if (resolved.derived !== null) recordLegacyDirDecision(key, resolved.derived);
	return resolved.dir;
}

/**
 * SERVER BOOT: freeze the derived `MEDIA_PATH` legacy-vs-modern decision in
 * `ts_state.json`. Both `DEDALO_TEST_MEDIA_ROOT` and an explicit `MEDIA_PATH`
 * bypass recording.
 */
export function recordMediaRootDefault(): void {
	const testRootRaw = readEnv('DEDALO_TEST_MEDIA_ROOT');
	if (testRootRaw !== undefined && testRootRaw !== '') return;
	const mediaPath = readEnv('MEDIA_PATH');
	if (mediaPath !== undefined && mediaPath !== '') return;
	recordLegacyAwareDefaultDir('MEDIA_PATH', ['media'], ['media']);
}

/**
 * SERVER BOOT: freeze the derived `ONTOLOGY_DATA_IO_DIR` decision in
 * `ts_state.json`. A configured key needs no record: the explicit value wins on
 * every read.
 *
 * `definition` is the shipped one; a gate passes it with only the directories
 * pointed at scratch (`ontology_io_dir_default_native`).
 */
export function recordOntologyDataIoDefault(
	definition: typeof ONTOLOGY_DATA_IO_LEGACY = ONTOLOGY_DATA_IO_LEGACY,
): void {
	if ((readEnv(definition.key) ?? '').trim() !== '') return;
	const { key, legacyRel, privateRel, options } = definition;
	recordLegacyAwareDefaultDir(key, legacyRel, privateRel, { ...options, warn: true });
}

export const __test = { recordLegacyAwareDefaultDir };

/**
 * THE LARGE-RAISE CONFIRMATION of the import doors (RCX-079 review fold,
 * WC-2026-11-30-explicit-id-ceiling's open item): an explicit id from USER INPUT
 * that would raise a section's counter by more than EXPLICIT_ID_MAX_GAP is refused
 * (db/explicit_id_guard.ts) unless a person confirms the raise. The confirmation is
 * the request option {@link CONFIRM_LARGE_RAISE_OPTION} `=== true`, and it is honoured
 * for a GLOBAL ADMIN only: the raise is irreversible and moves a counter every user of
 * the section shares. Anyone else's confirmation is ignored — the gap refuses as before.
 *
 * Doors: tool_import_dedalo_csv.import_files, tool_import_zotero.import_files (the
 * call-number address, via importMappedRecords), tool_import_files.import_files
 * (enumerate mode). Gate: test/unit/import_explicit_id_headroom_native.test.ts.
 */

import type { LargeRaiseConfirmation } from '../db/explicit_id_guard.ts';
import type { Principal } from '../security/permissions.ts';

/** The request option a door reads (`true` only; any other value is no confirmation). */
export const CONFIRM_LARGE_RAISE_OPTION = 'confirm_large_raise';

/**
 * True when `requested` confirms the raise AND the principal may confirm it (a global
 * admin) — as the BRANDED {@link LargeRaiseConfirmation}: this is its only producer and
 * the one cast to it in the engine (explicit_id_headroom_census_tripwire).
 */
export function largeRaiseConfirmed(
	principal: Principal,
	requested: unknown,
): LargeRaiseConfirmation {
	return (requested === true && principal.isGlobalAdmin) as LargeRaiseConfirmation;
}

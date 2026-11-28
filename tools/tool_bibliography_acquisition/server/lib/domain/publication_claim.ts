/**
 * The publication CODE CLAIM — the one lock a bibliography acquisition takes before it
 * creates an rsc205 Publication keyed by its Code (rsc137).
 *
 * rsc205/rsc137 is the SAME identity the mapped importers write: tool_import_marc21
 * (sample_config ddo_map rsc137 on rsc205) and tool_import_zotero (the Zotero key in
 * rsc137) claim their identifier with `acquireValueClaimLock(section, code component,
 * trimmed spelling)` (src/core/tools/import_execute.ts `claimedRecord`, RCD-22). This
 * door used a private key (`rsc205:code:<id>`), so an acquisition and a concurrent
 * import of one identifier took DISJOINT locks: both missed the lookup, both created —
 * two records holding one key. Claiming through the same primitive, with the same
 * spelling (trimmed, as the importers' `claimOf` trims), makes the two doors one queue.
 */

import { acquireValueClaimLock } from '../../../../../src/core/db/postgres.ts';

// rsc205 is a VIRTUAL section (relations -> rsc3) but real records are stamped section_tipo='rsc205'
// itself, not rsc3 - confirmed against rsc170 (the coin tool's own virtual image section), whose
// 1,820 real rows all carry section_tipo='rsc170'.
export const PUBLICATION_TIPO = 'rsc205';
// Dedup key - the same field tool_import_marc21/tool_import_zotero populate with their own
// source's item id (Zotero key, MARC control number). We use the OAI <identifier>.
export const CODE_TIPO = 'rsc137'; // component_input_text, "Code"

/**
 * Claim `identifier` as the Code of a Publication about to be created (inside the
 * creating transaction — the primitive refuses outside one). The spelling is the
 * trimmed text, the spelling the importers claim for the same stored value.
 */
export async function claimPublicationCode(identifier: string): Promise<void> {
	await acquireValueClaimLock(PUBLICATION_TIPO, CODE_TIPO, identifier.trim());
}

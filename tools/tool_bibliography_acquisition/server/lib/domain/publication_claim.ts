/**
 * The acquisition's CLAIMS — the locks a bibliography acquisition takes before it
 * creates a record another door also creates by the same key. Each is the
 * IMPORTERS' OWN door, not a copy of its key: a private key beside it is a second
 * queue, and two queues for one key are two records for it.
 *
 * - CODE: an rsc205 Publication keyed by its Code (rsc137) — the identity the
 *   mapped importers write (tool_import_marc21 sample_config ddo_map rsc137 on
 *   rsc205; tool_import_zotero the item identity in rsc137) and claim in
 *   import_execute.ts `claimedRecord` (RCD-22) through `lockCodeClaim`, spelled by
 *   import_code_lookup.ts `claimSpellings`. This door used `rsc205:code:<id>`.
 * - SERIES NAME: an rsc212 Series keyed by its name (rsc214) — the record the
 *   Zotero `container-title` link finds or creates (import_link.ts, locked by
 *   `lockRecordName`). This door used `rsc212:name:<folded>`.
 *
 * Both in the creating transaction, before its re-check (the primitives refuse
 * outside one).
 */

import { claimSpellings } from '../../../../../src/core/tools/import_code_lookup.ts';
import { lockCodeClaim } from '../../../../../src/core/tools/import_execute.ts';
import { lockRecordName } from '../../../../../src/core/tools/import_link.ts';
import { bibliographyTargets } from './targets.ts';

// The shipped identity the importers claim (BIBLIOGRAPHY_ACQUISITION_TARGETS holds the same
// values; the claims below read the targets in force, so a gate's zz situation claims its own).
// rsc205 is a VIRTUAL section (relations -> rsc3) but real records are stamped section_tipo='rsc205'
// itself, not rsc3 - confirmed against rsc170 (the coin tool's own virtual image section), whose
// 1,820 real rows all carry section_tipo='rsc170'.
export const PUBLICATION_TIPO = 'rsc205';
// Dedup key - the same field tool_import_marc21/tool_import_zotero populate with their own
// source's item id (Zotero key, MARC control number). We use the OAI <identifier>.
export const CODE_TIPO = 'rsc137'; // component_input_text, "Code"

// rsc212 is also virtual (relations -> dd22); its records are stamped 'rsc212'.
export const SERIES_SECTION_TIPO = 'rsc212';
export const SERIES_NAME_TIPO = 'rsc214'; // the name the Zotero container-title link names

/** Claim `identifier` as the Code of a Publication about to be created — the importers' claim. */
export async function claimPublicationCode(identifier: string): Promise<void> {
	const targets = bibliographyTargets();
	await lockCodeClaim({
		sectionTipo: targets.publication,
		componentTipo: targets.code,
		codes: claimSpellings(identifier),
	});
}

/** Claim `name` as the name of a Series about to be created — the importers' link lock. */
export async function claimSeriesName(name: string): Promise<void> {
	const targets = bibliographyTargets();
	await lockRecordName(
		{ sectionTipo: targets.seriesSection, componentTipo: targets.seriesName },
		name,
	);
}

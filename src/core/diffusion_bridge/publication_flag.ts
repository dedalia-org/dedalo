/**
 * THE PUBLICATION FLAG RULE — whether a record's own data says "publish me".
 * ONE definition, called by the runner's gate (src/diffusion/resolve/resolver.ts
 * isRecordPublishable, PHP diffusion_utils::get_component_publication_bool_value
 * :105-126) AND by the matrix verdict every unpublish asks before it removes
 * anything (record_verdict.ts, ruling D7). Two copies of it drifted (W7 review
 * #3): the verdict walked the section subtree without the virtual-section hop
 * and read the raw relation bag with its null holes, so a retry could
 * supersede a record the runner unpublishes, or the reverse.
 *
 *   - the section's component_publication is the first one in its own subtree,
 *     else — for a virtual section — in its real section's (≤ 3 hops, each hop
 *     a `section` node);
 *   - no such component ⇒ always publishable;
 *   - otherwise publishable ⇔ the FIRST stored item (null/'' holes dropped by
 *     the read chokepoint, readComponentItems) is the dd64 "yes" locator
 *     (section_id compared as a number — the stored form may be a string).
 */

import type { MatrixRecord } from '../db/matrix.ts';
import {
	findFirstDescendantTipoByModel,
	getNode,
	getSectionRealTipo,
} from '../ontology/resolver.ts';
import { readComponentItems } from '../resolve/component_data.ts';

/** PHP DEDALO_SECTION_SI_NO_TIPO / NUMERICAL_MATRIX_VALUE_YES (dd_tipos.php:83). */
const YES_NO_SECTION_TIPO = 'dd64';
const MATRIX_VALUE_YES = 1;
const PUBLICATION_MODEL = 'component_publication';

/**
 * First descendant component of `model` inside a section subtree — PHP
 * section::get_ar_children_tipo_by_model_name_in_section. The bounded subtree
 * walk is the canonical accessor (S2-19/T3: findFirstDescendantTipoByModel,
 * strict own-subtree mode); the virtual-section fallback is stricter than the
 * accessor default: chained virtual sections resolve up to 3 hops and every hop
 * validates that both the virtual node and its getSectionRealTipo target are
 * model 'section'.
 */
export async function findSectionComponentByModel(
	sectionTipo: string,
	model: string,
	depth = 0,
): Promise<string | null> {
	const found = await findFirstDescendantTipoByModel(sectionTipo, model, {
		virtualFallback: false,
	});
	if (found !== null) return found;
	if (depth >= 3) return null;
	// Virtual-section fallback through the ONE law (getSectionRealTipo: the
	// first relation of model 'section'); the virtual node itself must be a section.
	const node = await getNode(sectionTipo);
	if (node?.model !== 'section') return null;
	const realTipo = await getSectionRealTipo(sectionTipo);
	if (realTipo === sectionTipo) return null;
	return findSectionComponentByModel(realTipo, model, depth + 1);
}

/** The section's component_publication tipo (null = the section has none). */
export function publicationComponentOf(sectionTipo: string): Promise<string | null> {
	return findSectionComponentByModel(sectionTipo, PUBLICATION_MODEL);
}

/** The flag rule on one loaded record, given its section's publication component. */
export function isFlaggedPublishable(
	record: MatrixRecord,
	publicationTipo: string | null,
): boolean {
	if (publicationTipo === null) return true;
	// RAW stored locators: section_id is read as stored (an unswept string form /
	// an external remote id — WC-2026-08-10-section-id-int-canonical) and only ever
	// compared through Number() below.
	const items = (readComponentItems(record, publicationTipo, PUBLICATION_MODEL) ?? []) as {
		section_tipo?: string;
		section_id?: unknown;
	}[];
	const first = items[0];
	return (
		first !== undefined &&
		first.section_tipo === YES_NO_SECTION_TIPO &&
		Number(first.section_id) === MATRIX_VALUE_YES
	);
}

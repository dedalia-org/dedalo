/**
 * IMPORT SECTION MEMBERSHIP (RCD-50) — which component tipos an import into a
 * section may write, and the refusal for a tipo that is not one of them.
 *
 * Every import door writes columns/fields into ONE target section. A tipo that
 * is not a component of that section is not data of its records: written, it
 * lands as a foreign key in the record's JSONB that no edit form, list or
 * diffusion of the section ever reads (invisible, unrevertable by hand). The
 * write door cannot catch it — a global admin holds level 3 on every tipo — so
 * membership is checked HERE, by every door, before its dd800 run record is
 * minted: the CSV preflight (validate_import, reported), the CSV run
 * (import_files, the file refused) and the mapped-record executor
 * (importMappedRecords — MARC21, Zotero; the run refused).
 *
 * Members = every component tipo of the section (PHP
 * get_ar_children_tipo_by_model_name_in_section, recursive, resolve_virtual),
 * not crossing child sections, PLUS the common section-info components.
 *
 * (!) VIRTUAL SECTIONS. A virtual section has NO components of its own: its
 * node's relations[0].tipo points at the REAL section that owns them, minus the
 * tipos its exclude_elements child names. A plain subtree walk returns an EMPTY
 * list for one; resolveVirtualEditScope is the canonical resolver.
 *
 * SECTION INFO (dd199/dd200/dd197/dd201 audit stamps, dd271, dd1223-5, dd1596).
 * Appended only when the section has components of its own and does not
 * suppress the group (dd542, dd15) — the buildSectionElementsContext rule, from
 * the same source (sectionInfoComponents). And only for a GLOBAL ADMIN: PHP
 * forces their permission for admins only, so every other principal's write on
 * them is refused at the write door anyway. Both lists below apply it, so a
 * non-admin is never offered — nor validated clean on — a column the door
 * would then drop.
 */

import { DedaloError } from '../errors/dedalo_error.ts';
import {
	getModelByTipo,
	getOrderedSubtree,
	getSectionDefinitionTipos,
} from '../ontology/resolver.ts';
import { resolveVirtualEditScope } from '../ontology/virtual_scope.ts';
import { sectionInfoComponents } from '../resolve/section_elements_context.ts';
import type { Principal } from '../security/permissions.ts';

/** One importable component of a section: its tipo and its listed model. */
export interface SectionMember {
	tipo: string;
	model: string;
}

/**
 * The components the CSV mapper OFFERS for `sectionTipo`, as `principal`: the
 * edit scope (no box-elements subtree) plus the section info. The membership
 * the doors CHECK is importSectionStoredTipos (wider, below).
 */
export async function importSectionComponents(
	sectionTipo: string,
	principal: Principal,
): Promise<SectionMember[]> {
	const { realTipo, excludeSet } = await resolveVirtualEditScope(sectionTipo);
	const nodes = await getOrderedSubtree(realTipo);
	const own = nodes
		.filter((node) => node.model?.startsWith('component_') === true)
		.filter((node) => !excludeSet.has(node.tipo))
		.map((node) => ({ tipo: node.tipo, model: node.model as string }));
	if (own.length === 0 || !principal.isGlobalAdmin) return own;
	// No de-duplication against `own`: a tipo has ONE parent, dd196's children
	// hang under dd196 (parent dd193, a `tools` node, never inside a section),
	// so no section subtree can contain them.
	return [...own, ...(await sectionInfoComponents(sectionTipo))];
}

/** The sentence for a tipo outside the target section (one wording, every door). */
export function foreignComponentSentence(tipo: string, sectionTipo: string): string {
	return `'${tipo}' is not a component of section '${sectionTipo}'`;
}

/**
 * Every tipo an import may WRITE into a record of `sectionTipo`, as `principal`
 * — the membership every door checks. WIDER than the mapper's offer
 * (importSectionComponents): THE DEFINITIONS WALK of the real section
 * (getSectionDefinitionTipos — box-elements subtrees INCLUDED: a box-parked
 * component, e.g. a code field a MARC21/Zotero map fills, is a stored key of
 * the section's records, never a foreign one), minus a virtual's excluded
 * subtrees, plus the section-info components for a global admin (the rule
 * above). COMPONENTS ONLY (runtime model `component_*`): a grouper, list,
 * button, section_map or box container is no stored key, and a NESTED SECTION
 * (returned by the walk, not entered) is neither a member nor are its
 * components — its tipo would land as an invisible `data` key.
 *
 * (!) The excluded subtrees are pruned BY THE SAME WALK: the definitions walk
 * rooted at each excluded tipo, so a box-parked component under an excluded
 * grouper goes too (the section walk never lists box-parked nodes).
 */
export async function importSectionStoredTipos(
	sectionTipo: string,
	principal: Principal,
): Promise<Set<string>> {
	const { realTipo, excludeSet } = await resolveVirtualEditScope(sectionTipo);
	const pruned = await prunedExcludedSubtrees(excludeSet);
	const stored: string[] = [];
	for (const tipo of await getSectionDefinitionTipos(realTipo)) {
		if (!pruned.has(tipo) && (await isComponentTipo(tipo))) stored.push(tipo);
	}
	const info =
		stored.length > 0 && principal.isGlobalAdmin ? await sectionInfoComponents(sectionTipo) : [];
	return new Set([...stored, ...info.map((component) => component.tipo)]);
}

/** Each excluded tipo plus its whole definitions-walk subtree (box-parked included). */
async function prunedExcludedSubtrees(excludeSet: Iterable<string>): Promise<Set<string>> {
	const pruned = new Set(excludeSet);
	for (const excluded of [...pruned]) {
		for (const tipo of await getSectionDefinitionTipos(excluded)) pruned.add(tipo);
	}
	return pruned;
}

/** A runtime `component_*` model: the only node kind that is a stored record key. */
async function isComponentTipo(tipo: string): Promise<boolean> {
	return (await getModelByTipo(tipo))?.startsWith('component_') === true;
}

/**
 * The tipos of `tipos` that are NOT members of `sectionTipo`
 * (importSectionStoredTipos), in input order, de-duplicated.
 */
export async function foreignComponentTipos(
	tipos: Iterable<string>,
	sectionTipo: string,
	principal: Principal,
): Promise<string[]> {
	const members = await importSectionStoredTipos(sectionTipo, principal);
	const outside = [...new Set(tipos)].filter((tipo) => !members.has(tipo));
	const foreign: string[] = [];
	for (const tipo of outside) {
		if (!(await isMemberDataframeSlot(tipo, members))) foreign.push(tipo);
	}
	return foreign;
}

/**
 * A DATAFRAME SLOT outside the section's subtree is still a stored key of its
 * records when a member MAIN declares it (resolveDataframeSlotTipos: a child, an
 * own-config ddo, or the model's fixed frame — component_iri → dd560, a `dd`
 * node no section carries): its frames live in the record's relation bag. Asked
 * only of a non-member whose model IS component_dataframe.
 */
async function isMemberDataframeSlot(tipo: string, members: ReadonlySet<string>): Promise<boolean> {
	if ((await getModelByTipo(tipo)) !== 'component_dataframe') return false;
	// Dynamic: the slot module reaches the time machine and the write path.
	const { resolveDataframeSlotTipos } = await import('../relations/dataframe_slots.ts');
	for (const main of members) {
		if ((await resolveDataframeSlotTipos(main)).includes(tipo)) return true;
	}
	return false;
}

/**
 * Refuse the whole run when any of `tipos` is outside `sectionTipo` — thrown
 * BEFORE the caller mints its dd800 record, so a refused run files no event.
 */
export async function assertSectionMembers(
	tipos: Iterable<string>,
	sectionTipo: string,
	principal: Principal,
	door: string,
): Promise<void> {
	const foreign = await foreignComponentTipos(tipos, sectionTipo, principal);
	if (foreign.length === 0) return;
	const sentences = foreign.map((tipo) => foreignComponentSentence(tipo, sectionTipo));
	const detail = `${sentences.join('; ')} — nothing was written`;
	throw new DedaloError('request.invalid_data', {
		message: `${door}: import refused: ${detail}`,
		publicMessage: `Import refused: ${detail}`,
		coordinates: { section_tipo: sectionTipo, tipo: foreign[0] as string },
	});
}

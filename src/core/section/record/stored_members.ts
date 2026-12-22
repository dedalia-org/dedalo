/**
 * SECTION MEMBERSHIP OF A WRITE — which component tipos a record of a section
 * STORES, and the save-door refusal for one it does not (RCD-50 sibling,
 * WC-2026-11-28-save-section-membership).
 *
 * The ruling of WC-2026-11-28-import-section-membership is general: a tipo that
 * is not a component of the record's section is data of nothing — written, it
 * lands as a foreign key in the record's JSONB that no edit form, list or
 * diffusion of the section reads (invisible, unrevertable by hand), and the
 * level system cannot catch it (a global admin holds level 3 on every tipo).
 * So the ENGINE'S save chokepoint (saveComponentData) asks it of every write,
 * whatever door it came through: dd_core_api.save, tool_propagate_component_data
 * (whose SQO rows may address another section than the declared one), the MCP
 * write tools, every tool.
 *
 * STORED TIPOS of a section (sectionStoredTipos): THE DEFINITIONS WALK of its
 * REAL section (getSectionDefinitionTipos — box-elements subtrees INCLUDED: a
 * box-parked component is a stored key; nested sections NOT entered),
 * COMPONENTS ONLY (runtime model `component_*`), plus the common section-info
 * components when the section stores any (sectionInfoComponents; the level
 * system decides who may write them), plus the components a COMPOSED form
 * names (the section's / its real section's own request_config show.ddo_map
 * entries on its own record — composedComponentTipos). A member DATAFRAME slot outside the walk
 * (resolveDataframeSlotTipos of a member main — component_iri's fixed dd560) is
 * a stored key too (isMemberDataframeSlot), and so is a slot its main ANCHORS
 * on this section (its ddo `section_tipo` — isAnchoredDataframeSlot).
 *
 * (!) NO exclude_elements SUBTRACTION here, unlike the import doors
 * (importSectionStoredTipos): a virtual section's records share the real
 * section's keys — its list columns inherit the real section_list verbatim —
 * so an excluded component is still a key some view of those records reads.
 * The import doors refuse it for a narrower reason (a column the mapper never
 * offers). This module answers "data of something", nothing more.
 *
 * A component_alias door is a member when the ALIAS is (its data tipo is what
 * lands, wherever the target node lives) — the caller asks with both tipos.
 *
 * Cached per section (createOntologyCache: cleared on any dd_ontology write).
 */

import { DedaloError } from '../../errors/dedalo_error.ts';
import { createOntologyCache } from '../../ontology/cache_factory.ts';
import {
	getModelByTipo,
	getNode,
	getPropertiesByTipo,
	getSectionDefinitionTipos,
} from '../../ontology/resolver.ts';
import { resolveVirtualEditScope } from '../../ontology/virtual_scope.ts';

/** section tipo → its stored component tipos (in-flight promise shared). */
const storedTiposCache = createOntologyCache<string, Promise<ReadonlySet<string>>>();

/**
 * A `component_*` node: the only node kind that is a stored record key. The
 * NODE's model, not the runtime one: runtime resolution throws on a malformed
 * node (an alias-of-alias), and one bad node must not refuse every save of the
 * section that carries it — its own save is refused where it is resolved.
 */
export async function isComponentTipo(tipo: string): Promise<boolean> {
	return (await getNode(tipo))?.model?.startsWith('component_') === true;
}

/** A ddo_map entry that addresses the section's own record (section_tipo absent / 'self' / the section). */
function isOwnRecordDdo(ddo: unknown, sectionTipos: readonly string[]): ddo is { tipo: string } {
	if (ddo === null || typeof ddo !== 'object') return false;
	const { tipo, section_tipo: section } = ddo as { tipo?: unknown; section_tipo?: unknown };
	if (typeof tipo !== 'string') return false;
	return section === undefined || section === 'self' || sectionTipos.includes(section as string);
}

/** The `blocks` ddo_map entries of a node's own `properties.source.request_config`. */
function requestConfigDdos(
	properties: unknown,
	blocks: readonly ('show' | 'hide')[] = ['show'],
): unknown[] {
	const source = (properties as { source?: { request_config?: unknown } } | null)?.source;
	const items = Array.isArray(source?.request_config) ? source.request_config : [];
	return items.flatMap((item) =>
		blocks.flatMap((block) => {
			const map = (item as Record<string, { ddo_map?: unknown } | undefined> | null)?.[block]
				?.ddo_map;
			return Array.isArray(map) ? map : [];
		}),
	);
}

/**
 * THE COMPOSED FORM: a section whose OWN request_config show.ddo_map names
 * components of its own record (section_tipo 'self') renders and edits exactly
 * those, wherever their nodes are parented (the `test2` reference-cases
 * section shows `test52`, a test3 node) — each is a stored key of its records.
 */
export async function composedComponentTipos(sectionTipos: readonly string[]): Promise<string[]> {
	const composed: string[] = [];
	for (const owner of new Set(sectionTipos)) {
		for (const ddo of requestConfigDdos(await getPropertiesByTipo(owner))) {
			if (isOwnRecordDdo(ddo, sectionTipos) && (await isComponentTipo(ddo.tipo))) {
				composed.push(ddo.tipo);
			}
		}
	}
	return composed;
}

/**
 * The component tipos of the definitions walk rooted at `realTipo`, minus
 * `pruned` — the walk both the save door and the import doors read.
 */
export async function definitionComponentTipos(
	realTipo: string,
	pruned: ReadonlySet<string>,
): Promise<string[]> {
	const stored: string[] = [];
	for (const tipo of await getSectionDefinitionTipos(realTipo)) {
		if (!pruned.has(tipo) && (await isComponentTipo(tipo))) stored.push(tipo);
	}
	return stored;
}

/** The section-info component tipos `sectionTipo` carries (none when it stores nothing of its own). */
export async function sectionInfoTipos(sectionTipo: string, stored: number): Promise<string[]> {
	if (stored === 0) return [];
	// Dynamic: the elements-context module reaches the structure context.
	const { sectionInfoComponents } = await import('../../resolve/section_elements_context.ts');
	return (await sectionInfoComponents(sectionTipo)).map((component) => component.tipo);
}

async function computeStoredTipos(sectionTipo: string): Promise<ReadonlySet<string>> {
	const { realTipo } = await resolveVirtualEditScope(sectionTipo);
	const stored = [
		...(await definitionComponentTipos(realTipo, new Set())),
		...(await composedComponentTipos([sectionTipo, realTipo])),
	];
	return new Set([...stored, ...(await sectionInfoTipos(sectionTipo, stored.length))]);
}

/** Every component tipo a record of `sectionTipo` stores (see the header). */
export function sectionStoredTipos(sectionTipo: string): Promise<ReadonlySet<string>> {
	const cached = storedTiposCache.get(sectionTipo);
	if (cached !== undefined) return cached;
	const pending = computeStoredTipos(sectionTipo);
	storedTiposCache.set(sectionTipo, pending);
	pending.catch(() => {
		// swallow:cleanup evict rejected promise from cache while caller still awaits rejection
		void storedTiposCache.delete(sectionTipo);
	});
	return pending;
}

/**
 * A DATAFRAME SLOT outside the walk is still a stored key when a member MAIN
 * declares it (resolveDataframeSlotTipos: a child, an own-config ddo, or the
 * model's fixed frame — component_iri → dd560, a `dd` node no section carries):
 * its frames live in the record's relation bag. Asked only of a non-member
 * whose model IS component_dataframe.
 */
export async function isMemberDataframeSlot(
	tipo: string,
	members: ReadonlySet<string>,
): Promise<boolean> {
	if ((await getModelByTipo(tipo)) !== 'component_dataframe') return false;
	// Dynamic: the slot module reaches the time machine and the write path.
	const { resolveDataframeSlotTipos } = await import('../../relations/dataframe_slots.ts');
	for (const main of members) {
		if ((await resolveDataframeSlotTipos(main)).includes(tipo)) return true;
	}
	return false;
}

/**
 * A SIBLING-ANCHORED dataframe slot: its MAIN (the slot node's parent) declares
 * it in its own request_config with `section_tipo` = this section — the frames
 * live on a record of THAT section, not the main's (numisdata75 on
 * numisdata3; tm_record/frame_as_of.ts). Asked only of a non-member slot.
 */
export async function isAnchoredDataframeSlot(sectionTipo: string, tipo: string): Promise<boolean> {
	const node = await getNode(tipo);
	if (node?.model !== 'component_dataframe' || typeof node.parent !== 'string') return false;
	return mainAnchorsSlotOn(node.parent, tipo, sectionTipo);
}

/**
 * Does `mainTipo`'s own request_config declare slot `slotTipo` ANCHORED on `sectionTipo`
 * (its ddo `section_tipo`, virtual-aware)? The sibling half of the frame-main law
 * (dataframe_slots.ts assertFrameMainsInSection, RCY-171) and of
 * {@link isAnchoredDataframeSlot} (asked of the slot node's parent).
 */
export async function mainAnchorsSlotOn(
	mainTipo: string,
	slotTipo: string,
	sectionTipo: string,
): Promise<boolean> {
	const { realTipo } = await resolveVirtualEditScope(sectionTipo);
	const anchors = [sectionTipo, realTipo];
	return requestConfigDdos(await getPropertiesByTipo(mainTipo), ['show', 'hide']).some((ddo) => {
		const entry = ddo as { tipo?: unknown; section_tipo?: unknown } | null;
		return entry?.tipo === slotTipo && anchors.includes(entry.section_tipo as string);
	});
}

/**
 * Does a record of `sectionTipo` store `tipo` — a member, a member main's
 * dataframe slot, or a slot its main anchors on this section?
 */
export async function isSectionStoredTipo(sectionTipo: string, tipo: string): Promise<boolean> {
	const members = await sectionStoredTipos(sectionTipo);
	if (members.has(tipo)) return true;
	if (await isMemberDataframeSlot(tipo, members)) return true;
	return isAnchoredDataframeSlot(sectionTipo, tipo);
}

/**
 * THE SAVE DOOR'S MEMBERSHIP REFUSAL: refuse a write of `tipos[0]` (the tipo the
 * save is addressed at; the alias's data tipo after it) on a record of
 * `sectionTipo` when NONE of `tipos` is stored by the section. Thrown before the
 * transaction opens — nothing written, no Time Machine row. `sectionId` absent:
 * a batch door asking up front, before it names any record.
 */
export async function assertSectionStoresTipo(
	sectionTipo: string,
	tipos: readonly string[],
	sectionId?: number,
): Promise<void> {
	for (const tipo of new Set(tipos)) {
		if (await isSectionStoredTipo(sectionTipo, tipo)) return;
	}
	const tipo = tipos[0] ?? '';
	const sentence = `'${tipo}' is not a component of section '${sectionTipo}' — nothing was written`;
	throw new DedaloError('request.invalid_data', {
		message: `saveComponentData: ${sentence}`,
		publicMessage: sentence,
		coordinates: {
			section_tipo: sectionTipo,
			tipo,
			...(sectionId === undefined ? {} : { section_id: sectionId }),
		},
	});
}

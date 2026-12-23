/**
 * RELATION_RELATED resolver (RELATIONS_SPEC.md §6.6 — associative links with
 * directionality and the transitive closure "if a=b and b=c then c=a").
 *
 * Every non-search mode (a Time Machine row's own cell excepted, carriesReferences)
 * attaches the COMPUTED back-references to the item as `references`
 * [{value, label}] — [] stays OFF the item (PHP component_relation_related_json
 * :160-173). The graph walk lives in
 * relations/related.ts; UNIDIRECTIONAL components skip it entirely.
 *
 * Every mode (list included) emits through the generic portal path: the
 * own paginated locator item + each target expanded through the declared
 * show.ddo_map children (WC-2026-11-10-related-list-cells — PHP's list
 * subdatum emitted only the target's section_id item, a blank client cell).
 * Non-search items emit even when the stored data is EMPTY (PHP: "must be
 * available even when empty to allow adding references from client") —
 * unlike the generic portal path, which skips empty relations.
 *
 * PHP references: class.component_relation_related.php
 * (get_references_recursive :274, get_type_rel :231),
 * component_relation_related_json.php (:90-173).
 */

import { configOwnerOf } from '../../concepts/emit_row.ts';
import { TIME_MACHINE_SECTION_TIPO } from '../../concepts/section.ts';
import type { DataItem } from '../../resolve/component_data.ts';
import { buildDataItem } from '../../resolve/component_data.ts';
import type { RelationEmitContext, RelationModelResolver } from '../registry.ts';
import { PORTAL_LIST_LIMIT } from '../relation_core.ts';
import { portalResolver } from './portal.ts';

/**
 * Per-EMISSION memo of the references walk (RC deep audit RCX-125 / RCY-031):
 * one graph memo, one CLASS memo (each equivalence class walked once, not once
 * per row), one REACH memo (RCZ-021: each graph node expanded once per
 * emission, whatever sections its class spans) and one label memo shared by every row of one read, kept in the
 * emission's own scratch (EmissionContext.scratch) so it dies with the read —
 * no module state outlives a request.
 */
const REFERENCES_MEMO = Symbol('relation_related.references_memo');

type ReferencesMemo = {
	io: import('../related.ts').RelatedGraphIO;
	classes: import('../related.ts').RelatedClassMemo;
	reach: import('../related.ts').RelatedReachMemo;
	labels: Map<string, string | null>;
};

/**
 * Attach the computed references to the component's own item (non-search
 * modes): a bounded page (`references`) plus `references_total` when the page
 * is short of it; each label judged for the reading principal (RCX-020).
 */
async function attachReferences(
	context: RelationEmitContext,
	item: DataItem | undefined,
): Promise<void> {
	if (item === undefined || !carriesReferences(context)) return;
	const { getCalculatedReferencesPage } = await import('../related.ts');
	const { currentPrincipal } = await import('../../security/request_context.ts');
	const show = await referencesShow(context);
	const memo = await emissionMemoOf(context.emission);
	const principal = currentPrincipal();
	const { references, total } = await getCalculatedReferencesPage(
		context.ddo.tipo,
		context.row.section_tipo,
		context.row.section_id,
		context.defaultLang,
		{
			showDdoTipos: show.tipos,
			fieldsSeparator: show.separator,
			...(principal === undefined ? {} : { principal }),
			io: memo.io,
			labels: memo.labels,
			classes: memo.classes,
			reach: memo.reach,
		},
	);
	if (references.length === 0) return;
	item.references = references;
	if (total > references.length) item.references_total = total;
}

/**
 * Whether this item shows the live back-references: never in search mode, and NOT
 * on a Time Machine row's own cell (RDA-581): it shows what was stored THEN, and its
 * row address is the history row (dd15/<id>), no node of the graph. Walked from
 * there, a multidirectional component failed the whole history list.
 */
function carriesReferences({ ddoMode, row }: RelationEmitContext): boolean {
	return ddoMode !== 'search' && row.section_tipo !== TIME_MACHINE_SECTION_TIPO;
}

/** The label columns + separator of the component's own (edit) show. */
async function referencesShow(
	context: RelationEmitContext,
): Promise<{ tipos: string[]; separator: string }> {
	const { getNode } = await import('../../ontology/resolver.ts');
	const { buildRequestConfigForElement } = await import('../request_config/build.ts');
	const node = await getNode(context.ddo.tipo);
	const config = await buildRequestConfigForElement(node?.properties ?? null, {
		ownerTipo: context.ddo.tipo,
		ownerSectionTipo: configOwnerOf(context.row).section_tipo,
		mode: 'edit',
		ownerIsSection: false,
		lang: context.defaultLang,
	});
	const show = config[0]?.show as
		| { ddo_map: { tipo: string }[]; fields_separator?: string }
		| null
		| undefined;
	return {
		tipos: (show?.ddo_map ?? []).map((ddo) => ddo.tipo),
		separator: show?.fields_separator ?? ' | ',
	};
}

/** The emission's shared graph + label memo, created on first use. */
async function emissionMemoOf(emission: RelationEmitContext['emission']): Promise<ReferencesMemo> {
	const existing = emission.scratch.get(REFERENCES_MEMO) as ReferencesMemo | undefined;
	if (existing !== undefined) return existing;
	const { memoizedGraphIO, newRelatedReachMemo } = await import('../related.ts');
	const memo: ReferencesMemo = {
		io: memoizedGraphIO(),
		classes: new Map(),
		reach: newRelatedReachMemo(),
		labels: new Map(),
	};
	emission.scratch.set(REFERENCES_MEMO, memo);
	return memo;
}

export const relationRelatedResolver: RelationModelResolver = {
	model: 'component_relation_related',

	async emitDdoItems(context: RelationEmitContext): Promise<void> {
		const { ddo, row, ddoMode, callerTipo, emission } = context;

		// EVERY mode takes the generic portal path (the list grid included —
		// WC-2026-11-10-related-list-cells: the cell expands the declared
		// show.ddo_map children, never the target's section_id item) — with the
		// relation_related particularities: the item emits even when EMPTY, and
		// computed references attach to it. Legacy string section_id / external
		// remote ids: expandPortal canonicalizes the first and renders the second
		// through derived children; the own item always carries every stored
		// locator verbatim, so none is dropped.
		const before = emission.items.length;
		await portalResolver.emitDdoItems(context);
		let ownItem = emission.items
			.slice(before)
			.find((entry) => (entry as DataItem).tipo === ddo.tipo) as DataItem | undefined;
		if (ownItem === undefined && ddoMode !== 'search') {
			// Empty stored data: the portal path emits nothing — PHP still
			// emits the (empty) item so the client can add references. Its page
			// size is ddo.limit ?? the mode default (no list-config lookup: total 0).
			ownItem = buildDataItem(ddo.tipo, row.section_tipo, row.section_id, ddoMode, 'lg-nolan', []);
			ownItem.pagination = {
				total: 0,
				limit: ddo.limit ?? (ddoMode === 'list' ? PORTAL_LIST_LIMIT : 10),
				offset: 0,
			};
			ownItem.parent_tipo = callerTipo;
			ownItem.parent_section_id = row.section_id;
			ownItem.row_section_id = row.section_id;
			emission.items.push(ownItem);
		}
		await attachReferences(context, ownItem);
	},
};

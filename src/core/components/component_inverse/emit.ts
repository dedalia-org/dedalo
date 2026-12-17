/**
 * component_inverse EMIT HOOK — a REPLACE hook (the media / section_id /
 * external shape): it fully owns the ddo's emission and the generic path
 * returns after it.
 *
 * It must own emission because the value is DERIVED (descriptor `derived`):
 * the backlinks of the host record — every locator, held by any relation
 * component of any record, that points at it. The generic literal path read
 * the empty `misc` slot under the tipo and emitted `entries: []` for every
 * row, so every consumer of the computed list (tool_cataloging's "used" drag
 * marker, the component's own list/edit views) saw no references at all.
 *
 * PHP parity (component_inverse::get_data → section_record::
 * get_inverse_references → search_related::get_referenced_locators): one entry
 * per referencing LOCATOR (the breakdown — an owner holding two locators to
 * this record in two components yields two entries), each the stored locator
 * itself (so it keeps its own `from_component_tipo`, `type`, …) stamped with
 * the owner's `from_section_tipo` and `from_section_id`. PHP carried the id as
 * a STRING (samples/api_data.json); the TS wire emits it as an INT, like every
 * record address on the app API (WC-2026-08-10-section-id-int-canonical) — the
 * client only renders it, and tool_cataloging's "used" marker reads
 * `from_section_tipo`. A record without a section_id has no backlinks (PHP
 * returns [] before searching).
 *
 * THE ITEM: `lang: 'lg-nolan'` (not translatable), `entries` per WC-001 (never
 * null; `[]` when nothing points here).
 */

import { chargeRequestBudget } from '../../api/request_budget.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { termByTipo } from '../../ontology/labels.ts';
import { buildDataItem } from '../../resolve/component_data.ts';
import { currentApplicationLang } from '../../resolve/request_lang.ts';
import {
	findInverseReferenceLocators,
	findInverseReferenceLocatorsBounded,
	type InverseReferenceLocatorHit,
	inverseLocatorsExceed,
} from '../../search/search_related.ts';
import type { Principal } from '../../security/permissions.ts';
import { currentPrincipal } from '../../security/request_context.ts';
import type { ComponentEmitHook, EmitHookContext } from '../emit_hooks.ts';

/** One backlink as the wire carries it: the stored locator + its owner's coordinates. */
export type InverseEntry = Record<string, unknown> & {
	from_section_tipo: string;
	from_section_id: number;
};

/**
 * The most backlinks a WHOLE-SET reader (the export cells: dedalo_raw grid and
 * the atoms walk) takes from ONE record (RC deep audit RCY-158). Those readers
 * need every backlink — a cut cell would pass for the record's real value — so
 * past this they REFUSE (`export.inverse_too_large`) before reading any: a hub
 * (a project, a thesaurus term, a mint pointed at by 10^5-10^6 records) loaded
 * every locator into the Bun heap. The owner carrier's own bound
 * (search_related BREAKDOWN_OWNER_CAP), so an accepted read stays on the
 * carrier plan.
 */
export const INVERSE_EXPORT_CEILING = 10_000;

/**
 * The backlinks of one record (PHP section_record::get_inverse_references), the
 * WHOLE set — for the export readers. Order: section_id ASC — PHP's default
 * related-search order (build_sql_query_order_default), with the breakdown's
 * total tiebreak. More than INVERSE_EXPORT_CEILING referencing locators →
 * `export.inverse_too_large`, decided by the index probe before any row is read
 * (and re-checked on the read itself: CEILING + 1 rows).
 */
export async function resolveInverseEntries(
	sectionTipo: string,
	sectionId: number,
	/** The component_inverse being exported: the FIELD a refusal names (owner: "Abort, name the record"). */
	componentTipo: string,
	/**
	 * The principal the backlinks are scoped for, EXPLICITLY — for a caller
	 * that may run outside the request's ALS (a detached export job). FAILS
	 * CLOSED: an undefined `principal` falls back to the ALS `currentPrincipal()`
	 * (a global-admin run carries no frontier principal, and its ALS admin
	 * principal reads every owner anyway), so a door that forgets to thread its
	 * principal never exports unscoped while a non-admin is in the ALS. Absent
	 * (every request-path reader) = the ALS principal too.
	 */
	scope?: { principal: Principal | undefined },
): Promise<InverseEntry[]> {
	if (!sectionId) return [];
	const target = { section_tipo: sectionTipo, section_id: sectionId };
	if (await inverseLocatorsExceed(target, INVERSE_EXPORT_CEILING)) {
		throw await inverseTooLarge(sectionTipo, sectionId, componentTipo);
	}
	// CEILING + 1: a locator written between the probe and this read is caught
	// here too — refused, never a silently cut cell.
	const found = await findInverseReferenceLocators([target], {
		order: 'section_id',
		limit: INVERSE_EXPORT_CEILING + 1,
	});
	if (found.length > INVERSE_EXPORT_CEILING) {
		throw await inverseTooLarge(sectionTipo, sectionId, componentTipo);
	}
	return await scopedEntries(found, scope);
}

/**
 * `export.inverse_too_large`: the record's backlinks exceed what one export cell
 * takes. The WHOLE export is refused (owner 2026-12-13, "Abort, name the
 * record"): never a cut or marked cell. The refusal names what the user needs to
 * narrow the export: the record (its section's label + id) and the FIELD (the
 * inverse component's label), in the interface language.
 */
async function inverseTooLarge(
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
): Promise<DedaloError> {
	const lang = currentApplicationLang();
	const section = await termByTipo(sectionTipo, lang);
	const field = await termByTipo(componentTipo, lang);
	return new DedaloError('export.inverse_too_large', {
		message: `component_inverse: record ${sectionTipo}/${sectionId} (field ${componentTipo}) is pointed at by more than ${INVERSE_EXPORT_CEILING} locators — the export is refused, its backlinks are never exported cut (refused before reading; the Relations panel pages them)`,
		details: { limit: INVERSE_EXPORT_CEILING, section_id: sectionId, section, field },
		coordinates: { section_tipo: sectionTipo, record: sectionId, component_tipo: componentTipo },
	});
}

/**
 * AUTHZ-05 — a user-facing door: the backlinks go back to the requesting
 * user, so only owners that user may read survive (section read grant +
 * projects boundary, input order kept). Unscoped, the list read would name
 * records the caller cannot open. Outside a request (no principal: a system
 * walk) it stays unscoped, as related_sections.ts does.
 */
async function scopedEntries(
	found: InverseReferenceLocatorHit[],
	scope: { principal: Principal | undefined } | undefined,
): Promise<InverseEntry[]> {
	const principal = scope?.principal ?? currentPrincipal();
	const hits =
		principal === undefined
			? found
			: await (await import('../../security/record_scope.ts')).scopeInverseReferenceHits(
					found,
					principal,
				);
	return hits.map((hit) => ({
		...hit.locator_data,
		from_section_tipo: hit.section_tipo,
		from_section_id: hit.section_id,
	}));
}

/**
 * The most backlinks ONE read emits (RCX-045). dd1596 sits on every real
 * section's info block: a record every other record points at (a project, a
 * thesaurus term, a mint) loaded the whole install's locators into one edit
 * response. Past the ceiling the item carries `entries_total` (every
 * referencing locator, never principal-scoped) and the client says so; the
 * paginated Relations panel (get_relation_list) walks the rest. On a hub (more
 * than the breakdown owner cap) the total is a LOWER bound and the item adds
 * `entries_total_capped: true` (RCY-158, WC-2026-11-30-inverse-emit-ceiling
 * addendum 2026-12-13).
 */
export const INVERSE_EMIT_CEILING = 500;

/**
 * The statements one bounded backlink scan runs (search_related.ts
 * findInverseReferenceLocatorsBounded: the owner probe, the page — breakdown or
 * hub — and the scope check of its hits): its work charge, one unit each.
 */
export const INVERSE_SCAN_UNITS = 3;

/** A bounded page of backlinks and, when clamped, its total (null = not clamped). */
export interface BoundedInverseEntries {
	entries: InverseEntry[];
	total: number | null;
	/** The total is a LOWER bound (a hub: more than `total` locators point here). */
	totalIsLowerBound: boolean;
}

/**
 * The emitted page: the first `limit` backlinks (scoped) and, when the scan was
 * clamped, the total — ONE bounded source for every page reader (the edit /
 * list emission, the relation_list flat cell): DB work stays bounded on a hub
 * (search_related findInverseReferenceLocatorsBounded — RCY-158), where the
 * total is a lower bound.
 */
export async function boundedInverseEntries(
	sectionTipo: string,
	sectionId: number,
	limit: number = INVERSE_EMIT_CEILING,
): Promise<BoundedInverseEntries> {
	if (!sectionId) return { entries: [], total: null, totalIsLowerBound: false };
	// THE SCAN IS CHARGED BEFORE IT RUNS (RCZ-001, owner ruling 2026-12-17): its
	// statements, one unit each — the page it returns is weighed by the emission
	// (resolve/emission_budget.ts) as it enters the response.
	chargeRequestBudget(INVERSE_SCAN_UNITS, 'inverse.scan');
	const page = await findInverseReferenceLocatorsBounded(
		{ section_tipo: sectionTipo, section_id: sectionId },
		limit,
	);
	const clamped = page.totalIsLowerBound || page.total > page.hits.length;
	return {
		entries: await scopedEntries(page.hits, undefined),
		total: clamped ? page.total : null,
		totalIsLowerBound: page.totalIsLowerBound,
	};
}

export const inverseEmitHook: ComponentEmitHook = {
	async emitItem(context: EmitHookContext): Promise<void> {
		const { ddo, row, ddoMode, callerTipo, emission } = context;
		const { entries, total, totalIsLowerBound } = await boundedInverseEntries(
			row.section_tipo,
			row.section_id,
		);
		const item = buildDataItem(
			ddo.tipo,
			row.section_tipo,
			row.section_id,
			ddoMode,
			'lg-nolan',
			entries,
		);
		if (total !== null) item.entries_total = total;
		// A hub: `entries_total` is a lower bound — the client says "N+".
		if (totalIsLowerBound) item.entries_total_capped = true;
		item.row_section_id = row.section_id;
		item.parent_tipo = callerTipo;
		emission.items.push(item);
	},
};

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

import { buildDataItem } from '../../resolve/component_data.ts';
import {
	countInverseReferenceLocators,
	findInverseReferenceLocators,
	type InverseReferenceLocatorHit,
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
 * The backlinks of one record (PHP section_record::get_inverse_references).
 * Order: section_id ASC — PHP's default related-search order
 * (build_sql_query_order_default), with the breakdown's total tiebreak.
 */
export async function resolveInverseEntries(
	sectionTipo: string,
	sectionId: number,
	/**
	 * The principal the backlinks are scoped for, EXPLICITLY — for a caller
	 * that may run outside the request's ALS (a detached export job). FAILS
	 * CLOSED: an undefined `principal` falls back to the ALS `currentPrincipal()`
	 * (a global-admin run carries no frontier principal, and its ALS admin
	 * principal reads every owner anyway), so a door that forgets to thread its
	 * principal never exports unscoped while a non-admin is in the ALS. Absent
	 * (the edit view, every request-path reader) = the ALS principal too.
	 */
	scope?: { principal: Principal | undefined },
): Promise<InverseEntry[]> {
	if (!sectionId) return [];
	return await scopedEntries(await scanBacklinks(sectionTipo, sectionId, undefined), scope);
}

/** The referencing locators of one record, section_id order; `limit` = the first N only. */
async function scanBacklinks(
	sectionTipo: string,
	sectionId: number,
	limit: number | undefined,
): Promise<InverseReferenceLocatorHit[]> {
	return await findInverseReferenceLocators(
		[{ section_tipo: sectionTipo, section_id: sectionId }],
		limit === undefined ? { order: 'section_id' } : { order: 'section_id', limit },
	);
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
 * paginated Relations panel (get_relation_list) walks the rest.
 */
export const INVERSE_EMIT_CEILING = 500;

/** The emitted page: the first ceiling's worth (scoped), and the full total when the scan was clamped (null = it was not). */
export async function boundedInverseEntries(
	sectionTipo: string,
	sectionId: number,
): Promise<{ entries: InverseEntry[]; total: number | null }> {
	if (!sectionId) return { entries: [], total: null };
	const found = await scanBacklinks(sectionTipo, sectionId, INVERSE_EMIT_CEILING + 1);
	const clamped = found.length > INVERSE_EMIT_CEILING;
	const entries = await scopedEntries(found.slice(0, INVERSE_EMIT_CEILING), undefined);
	const total = clamped
		? await countInverseReferenceLocators([{ section_tipo: sectionTipo, section_id: sectionId }])
		: null;
	return { entries, total };
}

export const inverseEmitHook: ComponentEmitHook = {
	async emitItem(context: EmitHookContext): Promise<void> {
		const { ddo, row, ddoMode, callerTipo, emission } = context;
		const { entries, total } = await boundedInverseEntries(row.section_tipo, row.section_id);
		const item = buildDataItem(
			ddo.tipo,
			row.section_tipo,
			row.section_id,
			ddoMode,
			'lg-nolan',
			entries,
		);
		if (total !== null) item.entries_total = total;
		item.row_section_id = row.section_id;
		item.parent_tipo = callerTipo;
		emission.items.push(item);
	},
};

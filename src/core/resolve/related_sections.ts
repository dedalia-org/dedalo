/**
 * Related-sections payload — the "which records point at me" read the tools
 * issue as `source.action:'related_search'` + `sqo.mode:'related'` (PHP
 * dd_core_api `case 'related_search'` → sections::get_instance 'related_list').
 * Consumers (all in the TS-owned client, shapes pinned by WC-065):
 *  - tool_transcription's parent-record <select> (render_tool_transcription.js
 *    render_related_list) and tool_indexation's twin;
 *  - component_text_area's persons modal grouping (view_default_edit_text_area
 *    render_persons_list) — also embedded in edit data as
 *    `related_sections` by the text_area emit hook;
 *  - tool_tr_print's header block.
 *
 * Wire law (WC-065 — the v6-CLIENT shape, which is what the shipped client
 * reads; late-PHP sections_json emitted `entries`, unreadable by this client):
 *  - data[0] is ALWAYS the sections item `{typo:'sections', tipo, section_tipo,
 *    value:[locators]}` — even with zero hits (`value: []`), so the persons
 *    modal still renders the host record's own persons;
 *  - every section_id in the payload is CANONICAL — an int for a matrix record
 *    address (WC-2026-08-10-section-id-int-canonical, repealing the STRING half
 *    of WC-065); the clients group these ids with the hardened comparison, and
 *    the ids they group AGAINST come from this same payload, so both sides move
 *    together;
 *  - per-column data entries carry `value: string[]` (flat resolveCellValue
 *    strings, 0..1 elements) — the clients `join(' | ')` them raw;
 *  - context lists, per referencing section, the SECTION entry FIRST (the
 *    clients `find` by section_tipo and expect the section label), then one
 *    `{model, tipo, section_tipo, label}` entry per relation-list column.
 *
 * NEVER UNPAGED (RCY-130, WC-2026-12-13-related-feed-bounded). Every caller
 * names a window: the related_search door its CLIENT page (READ-4), the persons
 * feeds (get_tags_info, the text_area edit emit) the fixed
 * {@link RELATED_FEED_CEILING} through {@link relatedRecordsFeed} /
 * {@link buildRelatedSectionsFeed}, which say when they cut. `limit:false`
 * ("every referencing record") is refused loudly. The cells are WEIGHED before
 * they are resolved: records × columns × {@link RELATED_CELL_UNITS} on the
 * request work budget (request_budget.ts, the D2 unit).
 */

import { chargeRequestBudget } from '../api/request_budget.ts';
import type { StoredSectionId } from '../concepts/locator.ts';
import { canonicalizeStoredSectionId } from '../concepts/section_id.ts';
import { CLIENT_MAX_LIMIT, pageClampedNotice } from '../concepts/sqo.ts';
import { runWithRecordMemo, seedRecordMemo } from '../db/record_memo.ts';
import type { ApiNotice } from '../errors/schema.ts';
import { termByTipo } from '../ontology/labels.ts';
import { findRecordTable, getModelByTipo } from '../ontology/resolver.ts';
import { findInverseReferences, type InverseReferenceHit } from '../search/search_related.ts';
import { hydrateRecords } from '../section/record_hydration.ts';
import type { Principal } from '../security/permissions.ts';
import { pushWeighed } from './emission_budget.ts';
import {
	authorizedRelationListColumns,
	hitIdsBySection,
	INTERACTIVE_TARGET_CEILING,
	positiveWindowLimit,
	RELATED_CELL_UNITS,
	relationListCellCount,
	resolveCellValue,
} from './relation_list.ts';
import { currentDataLang } from './request_lang.ts';

export interface RelatedSectionsResult {
	context: Record<string, unknown>[];
	data: Record<string, unknown>[];
}

export interface RelatedSectionsOptions {
	/** Stamped on the sections item as `tipo` (the caller's source.tipo). */
	callerTipo: string;
	lang?: string;
	/** sqo.section_tipo axis — narrows the OWNING sections; 'all' = every. */
	sectionTipos?: string[] | 'all';
	/**
	 * The window's size — a positive integer, ALWAYS (module header: never
	 * unpaged). A caller with no client page uses the feed doors below.
	 */
	limit: number;
	offset?: number;
	/**
	 * The caller (AUTHZ-05). When present, referencing records outside the
	 * caller's scope are excluded by the related search's SQL scope (D1) before
	 * the window is cut — no label or value of one is ever emitted.
	 * Undefined (internal walks only) applies NO filter — every READER door
	 * passes one: related_search, get_tags_info and the text_area emit hook
	 * (which fails closed instead of calling here without one — RCD-03).
	 */
	principal?: Principal;
}

/** The feed options: everything but the window, which the feed owns. */
export type RelatedFeedOptions = Omit<RelatedSectionsOptions, 'limit' | 'offset'>;

/** A referencing record (canonical int id). */
export interface RelatedRecord {
	section_tipo: string;
	section_id: number;
}

/**
 * The most referencing records a persons FEED reads (get_tags_info, the
 * text_area edit emit): the READ-4 client-page ceiling. Past it the feed says
 * so (`clamped`) and the caller owes a `search.page_clamped` notice; the paged
 * related_search door walks the rest.
 */
export const RELATED_FEED_CEILING = CLIENT_MAX_LIMIT;

/** One relation-list cell's weight on the request budget (one constant for both grids). */
export { RELATED_CELL_UNITS };

/** The related payload of one bounded window (the related_search door's page). */
export async function buildRelatedSections(
	// KEPT UNION: this is the CANONICALIZING ENTRANCE the read_facade
	// related_search door defers to — the host list arrives raw from the
	// transcription/indexation tools (legacy string ids) and may name an
	// external-service host whose remote id is a string by nature. The probe
	// below canonicalizes each locator; nothing upstream does.
	locators: { section_tipo: string; section_id: StoredSectionId }[],
	options: RelatedSectionsOptions,
): Promise<RelatedSectionsResult> {
	const hits = await scopedHits(
		locators,
		options,
		positiveWindowLimit(options.limit, 'buildRelatedSections'),
		options.offset,
	);
	return relatedPayload(distinctRecords(hits), options);
}

/**
 * The referencing RECORDS of a feed (no cells): at most RELATED_FEED_CEILING,
 * `clamped` when more exist (one extra hit is asked to know it).
 */
export async function relatedRecordsFeed(
	locators: { section_tipo: string; section_id: StoredSectionId }[],
	options: RelatedFeedOptions,
): Promise<{ records: RelatedRecord[]; clamped: boolean }> {
	const hits = await scopedHits(locators, options, RELATED_FEED_CEILING + 1, 0);
	const clamped = hits.length > RELATED_FEED_CEILING;
	return { records: distinctRecords(hits.slice(0, RELATED_FEED_CEILING)), clamped };
}

/** The related payload of a feed (the text_area edit emit's `related_sections`). */
export async function buildRelatedSectionsFeed(
	locators: { section_tipo: string; section_id: StoredSectionId }[],
	options: RelatedFeedOptions,
): Promise<{ related: RelatedSectionsResult; clamped: boolean }> {
	const { records, clamped } = await relatedRecordsFeed(locators, options);
	return { related: await relatedPayload(records, options), clamped };
}

/** The notice a CUT feed owes its response: no limit was sent, the ceiling was applied. */
export function relatedFeedClampedNotice(door: string): ApiNotice {
	return pageClampedNotice(door, undefined, undefined, {
		limit: RELATED_FEED_CEILING,
		offset: 0,
		bounded: 'defaulted',
	});
}

/** The scoped related search: hits (one per relation edge) in the caller's window. */
async function scopedHits(
	locators: { section_tipo: string; section_id: StoredSectionId }[],
	options: RelatedFeedOptions,
	limit: number,
	offset: number | undefined,
): Promise<InverseReferenceHit[]> {
	// AUTHZ-05 / D1 — scoped IN the related search's SQL (record_scope
	// rowScopeFor): the window is cut from the caller's SCOPED owner sequence.
	const scope =
		options.principal === undefined
			? undefined
			: (await import('../security/record_scope.ts')).rowScopeFor(options.principal);
	return findInverseReferences(
		// Canonical address in — the index probe binds ::int, so String() minting
		// only leaked the legacy form outward (WC-2026-08-10-section-id-int-canonical).
		locators.map((l) => ({
			section_tipo: l.section_tipo,
			section_id: canonicalizeStoredSectionId(l.section_id) as string | number,
		})),
		{ sectionTipos: options.sectionTipos ?? 'all', limit, offset, scope },
	);
}

/**
 * Distinct referencing records (the index has one row per relation edge; a
 * record referencing the host twice must list once). `hit.section_id` is
 * already an int off the relation index — emitted as-is.
 */
function distinctRecords(hits: readonly InverseReferenceHit[]): RelatedRecord[] {
	const seen = new Set<string>();
	const records: RelatedRecord[] = [];
	for (const hit of hits) {
		const key = `${hit.section_tipo}_${hit.section_id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		records.push({ section_tipo: hit.section_tipo, section_id: hit.section_id });
	}
	return records;
}

/**
 * The WC-065 payload of `records`: the sections item first, then the cells, weighed before
 * they are read. One record memo per payload, as the relation-list grid: a row is loaded
 * once for all its cells, and charged (RDA-579).
 */
function relatedPayload(
	records: RelatedRecord[],
	options: RelatedFeedOptions,
): Promise<RelatedSectionsResult> {
	return runWithRecordMemo(() => buildRelatedPayload(records, options));
}

async function buildRelatedPayload(
	records: RelatedRecord[],
	options: RelatedFeedOptions,
): Promise<RelatedSectionsResult> {
	// Request-scoped data lang backstop (S2-28), never a hardcoded lang.
	const lang = options.lang ?? currentDataLang();
	const columnsBySection = await readableColumns(records);
	chargeRequestBudget(
		relationListCellCount(records, columnsBySection) * RELATED_CELL_UNITS,
		'related_sections.cells',
	);
	const context = await sectionsContext(columnsBySection, lang);
	await loadRecords(records.filter((r) => columnsBySection.get(r.section_tipo)?.length));
	const data: Record<string, unknown>[] = [
		// The sections item — ALWAYS present, first (see module doc wire law).
		{ typo: 'sections', tipo: options.callerTipo, section_tipo: [] as string[], value: records },
	];
	const unresolved: string[] = [];
	for (const record of records) {
		for (const columnTipo of columnsBySection.get(record.section_tipo) ?? []) {
			pushWeighed(data, await cellEntry(record, columnTipo, lang, unresolved));
		}
	}
	return { context, data };
}

/** The rows the cells below read, one batch per section into the payload's memo, weighed before they load. */
async function loadRecords(records: RelatedRecord[]): Promise<void> {
	for (const [sectionTipo, ids] of hitIdsBySection(records)) {
		const table = await findRecordTable(sectionTipo);
		if (table === null) continue; // the cell answers for a section with no table
		const loaded = await hydrateRecords(table, sectionTipo, ids);
		for (const id of ids) seedRecordMemo(table, sectionTipo, id, loaded.get(id) ?? null);
	}
}

/** Per referencing section, in first-sight order: the columns the requester may read (STEP 5). */
async function readableColumns(records: RelatedRecord[]): Promise<Map<string, string[]>> {
	const columnsBySection = new Map<string, string[]>();
	for (const record of records) {
		if (columnsBySection.has(record.section_tipo)) continue;
		columnsBySection.set(
			record.section_tipo,
			await authorizedRelationListColumns(record.section_tipo),
		);
	}
	return columnsBySection;
}

/** Per referencing section: the SECTION context entry first, then one per column. */
async function sectionsContext(
	columnsBySection: Map<string, string[]>,
	lang: string,
): Promise<Record<string, unknown>[]> {
	const context: Record<string, unknown>[] = [];
	for (const [sectionTipo, columns] of columnsBySection) {
		context.push({
			model: 'section',
			tipo: sectionTipo,
			section_tipo: sectionTipo,
			label: await termByTipo(sectionTipo, lang),
		});
		for (const columnTipo of columns) {
			context.push({
				model: (await getModelByTipo(columnTipo)) ?? '',
				tipo: columnTipo,
				section_tipo: sectionTipo,
				label: await termByTipo(columnTipo, lang),
			});
		}
	}
	return context;
}

/** One relation-list cell of one referencing record. */
async function cellEntry(
	record: RelatedRecord,
	columnTipo: string,
	lang: string,
	unresolved: string[],
): Promise<Record<string, unknown>> {
	const value = await resolveCellValue(
		record.section_tipo,
		record.section_id,
		columnTipo,
		lang,
		unresolved,
		undefined,
		// Referencias DISPLAYS: the interactive window of a forward relation (RCZ-018)
		{ targetCeiling: INTERACTIVE_TARGET_CEILING },
	);
	return {
		model: (await getModelByTipo(columnTipo)) ?? '',
		tipo: columnTipo,
		section_tipo: record.section_tipo,
		section_id: record.section_id,
		value: value === null || value === '' ? [] : [value],
	};
}

/**
 * indexation_grid — the thesaurus "show indexations" grid (PHP
 * core/dd_grid/class.indexation_grid.php + the per-model get_grid_value
 * cell renderers). For a thesaurus term, lists every record that indexes it
 * as a nested dd_grid_cell_object tree the client's view_indexation_dd_grid
 * renders (ts_object.js show_indexations → dd_grid).
 *
 * TS-NATIVE REINTERPRETATION (not a transliteration): PHP instantiates one
 * component object per cell per row, each re-reading its record through the
 * section_record machinery. Here every record involved is read ONCE — the
 * section_top rows are batch-prefetched per matrix table, portal targets are
 * memoized per request — and the cells are emitted by pure per-family
 * resolvers over those in-memory rows. The WIRE SHAPE is byte-parity with
 * PHP (gates: test/parity/indexation_grid_differential.test.ts + the media/
 * av-format corpus in indexation_grid_media_av_differential.test.ts — live
 * rsc29 thumb URLs and a seeded oh1/rsc167 av chain, captured 2026-07-10).
 *
 * PHP anchors (v7_php_frozen/master_dedalo):
 * - class.indexation_grid.php build_indexation_grid/get_grid_value/
 *   process_ddo_map/get_ar_section_top_tipo/get_ar_locators
 * - class.component_relation_common.php get_grid_value :311 (recursion,
 *   column_obj path grammar, row/column layout, row_count/column_count math)
 * - class.component_common.php export_value_to_grid_cell :1689 (atoms cell)
 * - component_text_area get_grid_value :100 + component_text_area_value.php
 *   (the indexation custom columns: default/pdf/av layouts)
 * - PHP QUIRK mirrored: indexation_grid:553 set_data([$locator]) resolves
 *   through the Accessors __call magic into $this->data, which get_data()
 *   never reads (it loads from the section record) — the "inject the tagged
 *   locator into the portal" branch is observably a NO-OP, so portals always
 *   render their record's own stored data. Verified against the live oracle
 *   (cu1_1 → oh1 portal renders empty).
 */

import { config } from '../../config/config.ts';
import { chargeRequestBudget } from '../api/request_budget.ts';
import {
	dateItemToValue,
	dateModeOf,
	type PeriodLabels,
} from '../components/component_date/date_value.ts';
import {
	cappedSource,
	type ServedGlyphs,
	servedTextPreview,
} from '../components/component_text_area/emit.ts';
import { createSvgTagPathMemo } from '../components/component_text_area/tag_html.ts';
import { readerTagLocatorAccess } from '../components/component_text_area/tag_locator_access.ts';
import {
	getComponentModel,
	getFlatValueFamily,
	getRenderClass,
	storesRelationLocators,
} from '../components/registry.ts';
import type { ComponentModel, RenderClass } from '../components/types.ts';
import { LocatorAddressSet } from '../concepts/locator.ts';
import { mediaTypeOf } from '../concepts/media.ts';
import {
	canonicalizeStoredSectionId,
	isSectionId,
	type SectionId,
	sectionIdAddressSqlValue,
} from '../concepts/section_id.ts';
import { type ClientPage, offsetPastPage } from '../concepts/sqo.ts';
import { getActiveTlds } from '../db/dd_ontology.ts';
import { MATRIX_JSONB_COLUMNS, type MatrixRecord } from '../db/matrix.ts';
import { sql } from '../db/postgres.ts';
import { memoizedReadMatrixRecord, runWithRecordMemo } from '../db/record_memo.ts';
import { readWeighedRows } from '../db/weighed_rows.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { logError } from '../errors/log.ts';
import { getLabels } from '../labels/catalog.ts';
import { emit } from '../log/emit.ts';
import { envelopeLang, viewLanguageFirst } from '../media/component_emit.ts';
import { externalSourceIri, externalSourceTipo } from '../media/external_source.ts';
import { additionalPath as mediaBucketPath, mediaSegmentExtension } from '../media/path.ts';
import { versionedMediaUrlAsync } from '../media/url_version.ts';
import { appServedMediaSrc } from '../media/web_base_src.ts';
import { getEffectivePropertiesByTipo, resolveDataTipo } from '../ontology/alias.ts';
import { termByTipo } from '../ontology/labels.ts';
import {
	findRecordTable,
	getColumnNameByModel,
	getModelByTipo,
	getNode,
	getTranslatableByTipo,
} from '../ontology/resolver.ts';
import { getTldFromTipo } from '../ontology/tld.ts';
import { type IndexQuestion, relationIndexQuestion } from '../relations/locator_source.ts';
import { buildRequestConfigForElement } from '../relations/request_config/build.ts';
// PHP htmlspecialchars_decode default (ENT_QUOTES) — single pass (CodeQL #7936).
import { isEmptyComponentData } from '../resolve/data_item_emptiness.ts';
import { chargeHydration, hydrationBytesLeft, pushWeighed } from '../resolve/emission_budget.ts';
import { decodeHtmlSpecialChars } from '../resolve/html_text.ts';
import {
	optimizeTcIn,
	optimizeTcOut,
	prepareTcText,
	secondsToTc,
	type TcText,
	tcToSeconds,
} from '../resolve/optimize_tc.ts';
import { INTERACTIVE_TARGET_CEILING, resolveCellItems } from '../resolve/relation_list.ts';
import { currentApplicationLang, currentDataLang } from '../resolve/request_lang.ts';
import {
	createMarkIndex,
	lastIndexAtOrBefore,
	lineEndFrom,
	type MarkIndex,
	type MarkMatch,
	type MarkShape,
	markAt,
	markShape,
	stripMarks,
} from '../resolve/tr_mark_scan.ts';
import {
	countInverseReferenceLocators,
	findInverseReferenceLocators,
	findInverseReferenceLocatorsPast,
	type InverseReferenceLocatorHit,
	type RelatedLocatorFilter,
} from '../search/search_related.ts';
import { noteFrontierRefusal } from '../security/frontier_scope.ts';
import { sanitizeRichText } from '../security/html_sanitize.ts';
import { ddoIsAuthorized, type Principal } from '../security/permissions.ts';
import { anyRowInScope, scopedRows, scopeInverseReferenceHits } from '../security/record_scope.ts';
import { currentPrincipal } from '../security/request_context.ts';
import { assertEmissionScoped } from '../security/scope_ledger.ts';
import { isSecretComponent, redactStoredSlice } from '../security/secret_value.ts';
import { getIndexationListConfig } from './list_definitions/indexation_list.ts';
import { RECORD_CACHE_LIMIT } from './record_loader.ts';

/**
 * The question of a grid whose source names no index component: every indexation
 * (dd96) locator, from any section.
 */
const INDEXATION_QUESTION: IndexQuestion = { relationType: 'dd96', targetSections: 'all' };

// ---------------------------------------------------------------------------
// dd_grid_cell_object — the wire shape (PHP class.dd_grid_cell_object.php).
// Every cell serializes ALL fields, null-defaulted, in this exact key order.
// ---------------------------------------------------------------------------

export interface GridCell {
	id: string | null;
	class_list: string | null;
	type: string | null;
	label: string | null;
	row_count: number | null;
	column_count: number | null;
	column_labels: unknown[] | null;
	fields_separator: string | null;
	records_separator: string | null;
	cell_type: string | null;
	action: unknown | null;
	value: unknown[] | null;
	fallback_value: unknown[] | null;
	data: unknown[] | null;
	render_label: boolean | null;
	column: string | null;
	ar_columns_obj: unknown[] | null;
	features: Record<string, unknown> | null;
	model: string | null;
	/**
	 * ADDITIVE (P2-6 / CARRY-01, WC-2026-09-04-context-render-class): the
	 * value's render class, derived from `model` through the descriptor
	 * `render` facet. Absent (not null) on cells with no component model — the
	 * client's escaper treats an absent class as 'text'.
	 */
	render_class?: RenderClass;
}

function cell(partial: Partial<GridCell>): GridCell {
	const model = partial.model ?? null;
	const renderClass =
		model !== null && getComponentModel(model) !== undefined
			? { render_class: getRenderClass(model) }
			: {};
	return {
		id: null,
		class_list: null,
		type: null,
		label: null,
		row_count: null,
		column_count: null,
		column_labels: null,
		fields_separator: null,
		records_separator: null,
		cell_type: null,
		action: null,
		value: null,
		fallback_value: null,
		data: null,
		render_label: null,
		column: null,
		ar_columns_obj: null,
		features: null,
		model: null,
		...partial,
		...renderClass,
	};
}

// ---------------------------------------------------------------------------
// Working locator (PHP component_relation_index::parse_data :251 mapping of
// the search_related breakdown rows).
// ---------------------------------------------------------------------------

interface IndexLocator {
	type?: string;
	/** The REFERRING record (holds the relation entry). */
	section_tipo: string;
	/**
	 * Canonical INT address (WC-2026-08-10-section-id-int-canonical) — it
	 * reaches the wire through the record_link cell. The union tolerates the
	 * unswept string form arriving from stored locator payloads.
	 */
	section_id: number | string;
	component_tipo?: string;
	tag_id?: string;
	section_top_id?: number | string;
	section_top_tipo?: string;
	from_component_top_tipo?: string;
}

/** A processed ddo (PHP process_ddo_map output). */
interface GridDdo {
	tipo: string;
	section_tipo: string;
	parent: string;
	label: string;
	mode: string;
	model: string;
	class_list?: string;
	fields_separator?: string;
	records_separator?: string;
	format_columns?: string;
	[extra: string]: unknown;
}

// ---------------------------------------------------------------------------
// Per-request context: memoized record reads + shared lookups. This is the
// Bun-side performance core — one DB read per record for the whole grid.
// ---------------------------------------------------------------------------

interface GridContext {
	dataLang: string;
	applicationLang: string;
	uiLabels: Record<string, string>;
	activeTlds: ReadonlySet<string>;
	records: Map<string, MatrixRecord | null>;
	/** Memoized default request_config ddo_maps for leaf relation ddos. */
	defaultDdoMaps: Map<string, GridDdo[]>;
	/** Memoized element tool contexts, keyed `${elementTipo}|${toolName}` (PHP structure_context->tools). */
	toolContexts: Map<string, Record<string, unknown>>;
	/**
	 * The quote key of THIS caller (WC-2026-11-10-indexation-grid-read-door):
	 * may the text_area a fragment is quoted from be read? Absent = an internal
	 * build, nothing to gate. Asked by textAreaIndexationCell for the component
	 * it ACTUALLY reads — the backstop of the per-locator pre-filter.
	 */
	quoteGate?: IndexationQuoteGate;
	/** Set by textAreaIndexationCell when the gate refused its quote: the row is withheld. */
	quoteRefused: boolean;
	/**
	 * THE COLUMN GATE of THIS caller (RCX-122, WC-2026-12-06-indexation-grid-column-gate):
	 * may the head / row column `tipo` be read at `sectionTipo`? The section
	 * read's STEP-11 rule (ddoIsAuthorized). Absent = an internal build.
	 */
	columnGate?: (sectionTipo: string, tipo: string) => Promise<boolean>;
	/**
	 * The svg-glyph path memo + THIS caller's glyph access of this grid build
	 * (servedFragmentText; RCY-063 — a glyph record is a read of the caller's).
	 */
	servedGlyphs: ServedGlyphs;
	/** Untagged fragment previews of THIS grid build, keyed by capped source text. */
	untaggedPreviews: Map<string, Promise<string>>;
	/** Prepared quote texts of THIS grid build (RCZ-022), keyed record + component + lang. */
	texts: GridTextMemo;
	/** Per-request memo of async versioned media URLs (SEC7-146). */
	mediaUrlCache: Map<string, string>;
}

async function readRecordOnce(
	ctx: GridContext,
	sectionTipo: string,
	sectionId: string | number,
): Promise<MatrixRecord | null> {
	const key = `${sectionTipo}_${sectionId}`;
	if (ctx.records.has(key)) return ctx.records.get(key) ?? null;
	const table = await findRecordTable(sectionTipo);
	const record =
		table === null ? null : await memoizedReadMatrixRecord(table, sectionTipo, Number(sectionId));
	rememberGridRecord(ctx.records, key, record);
	return record;
}

/**
 * Pin one row in a grid build's record map — BOUNDED (RC deep audit RCY-147):
 * the map grew with every row the build ever touched (tops + nested targets).
 * Same posture and number as the section read's own cache (record_loader
 * RECORD_CACHE_LIMIT): overflow CLEARS — a cleared map only costs re-reads.
 */
export function rememberGridRecord(
	records: Map<string, MatrixRecord | null>,
	key: string,
	record: MatrixRecord | null,
	limit: number = RECORD_CACHE_LIMIT,
): void {
	if (records.size >= limit && !records.has(key)) records.clear();
	records.set(key, record);
}

/**
 * The EXACT (section_tipo, section_id) pairs of one matrix table, whole rows
 * (RC deep audit RCY-147). Two independent IN lists (tipos × ids) returned the
 * CROSS PRODUCT — every existing combination of the page's top sections and
 * ids, T×I whole rows where at most I were hits — escaping the clamped page.
 * The pairs travel as ONE JSON recordset and join on both columns.
 */
export async function fetchExactPairRows(
	table: string,
	pairs: readonly { section_tipo: string; section_id: SectionId }[],
): Promise<Record<string, unknown>[]> {
	const projection = MATRIX_JSONB_COLUMNS.map((column) => `"${column}"`).join(', ');
	const bound = pairs.map((pair) => ({
		section_tipo: pair.section_tipo,
		section_id: pair.section_id,
	}));
	// Bun.sql array-param trap: bind the pairs as JSON text (repo idiom).
	const statement = {
		sql: `SELECT id, section_id, section_tipo, ${projection}
		 FROM "${table}"
		 WHERE (section_tipo, section_id) IN (
		   SELECT pair.section_tipo, pair.section_id
		   FROM jsonb_to_recordset($1::text::jsonb) AS pair(section_tipo text, section_id bigint))`,
		params: [JSON.stringify(bound)],
	};
	// The page's tops are weighed on the request budget before they load (RDA-042)
	const left = hydrationBytesLeft();
	if (left === undefined) {
		return (await sql.unsafe(statement.sql, statement.params)) as Record<string, unknown>[];
	}
	const { rows, bytes } = await readWeighedRows(
		statement,
		{ plain: ['id', 'section_id', 'section_tipo'], jsonb: MATRIX_JSONB_COLUMNS },
		left,
	);
	chargeHydration(bytes); // refuses when the set was too heavy to load
	return rows;
}

type GridTarget = { section_tipo: string; section_id: string };

/**
 * Batch-prefetch all top records per matrix table (one query per table, exact
 * pairs) into a grid build's record map. `limit` = the map bound (a test seam;
 * the engine passes nothing: RECORD_CACHE_LIMIT).
 */
export async function prefetchGridRecords(
	records: Map<string, MatrixRecord | null>,
	targets: GridTarget[],
	limit: number = RECORD_CACHE_LIMIT,
): Promise<void> {
	const byTable = await groupTargetsByTable(records, targets, limit);
	for (const [table, list] of byTable) await prefetchTable(records, table, list, limit);
}

/** The not-yet-read targets per matrix table; a section with no table is pinned unreadable. */
async function groupTargetsByTable(
	records: Map<string, MatrixRecord | null>,
	targets: GridTarget[],
	limit: number,
): Promise<Map<string, GridTarget[]>> {
	const byTable = new Map<string, GridTarget[]>();
	for (const target of targets) {
		const key = `${target.section_tipo}_${target.section_id}`;
		if (records.has(key)) continue;
		const table = await findRecordTable(target.section_tipo);
		if (table === null) {
			rememberGridRecord(records, key, null, limit);
			continue;
		}
		const list = byTable.get(table) ?? [];
		list.push(target);
		byTable.set(table, list);
	}
	return byTable;
}

/**
 * The targets that ARE record addresses, as SectionId pairs. A target id that is
 * not one (a NaN, a padded remote id) is no row: left out, it is a miss (pinned
 * unreadable) exactly as the unmatched bind was before.
 */
function addressPairs(list: GridTarget[]): { section_tipo: string; section_id: SectionId }[] {
	return list.flatMap((target) => {
		const sectionId = Number(target.section_id);
		return isSectionId(sectionId)
			? [{ section_tipo: target.section_tipo, section_id: sectionId }]
			: [];
	});
}

/**
 * One table's exact pairs pinned; misses stay unreadable → null (PHP renders
 * empty cells). A miss is a target the FETCH did not return — never one the
 * map lacks: an overflow clear mid-batch evicts fetched rows, and reading the
 * map then pinned existing records null (RCY-147 review).
 */
async function prefetchTable(
	records: Map<string, MatrixRecord | null>,
	table: string,
	list: GridTarget[],
	limit: number,
): Promise<void> {
	const fetched = new Set<string>();
	for (const row of await fetchExactPairRows(table, addressPairs(list))) {
		const key = `${row.section_tipo}_${row.section_id}`;
		fetched.add(key);
		rememberGridRecord(records, key, gridRecordOf(row), limit);
	}
	for (const target of list) {
		const key = `${target.section_tipo}_${target.section_id}`;
		if (!fetched.has(key)) rememberGridRecord(records, key, null, limit);
	}
}

/** A fetched whole row as the grid's MatrixRecord. */
function gridRecordOf(row: Record<string, unknown>): MatrixRecord {
	const columns: Record<string, unknown> = {};
	for (const column of MATRIX_JSONB_COLUMNS) columns[column] = row[column];
	return {
		id: row.id as number,
		section_id: row.section_id as number,
		section_tipo: row.section_tipo as string,
		columns,
		rawText: {},
	} as never;
}

// ---------------------------------------------------------------------------
// Component items + lang slices (PHP get_data / get_data_lang /
// get_component_data_fallback — main lang → nolan → every project lang).
// ---------------------------------------------------------------------------

type DataItem = { lang?: string; value?: unknown; [extra: string]: unknown };

async function componentItems(
	ctx: GridContext,
	sectionTipo: string,
	sectionId: string | number,
	tipo: string,
	model: string,
): Promise<DataItem[]> {
	const column = getColumnNameByModel(model);
	if (column === null) return [];
	const record = await readRecordOnce(ctx, sectionTipo, sectionId);
	if (record === null) return [];
	const bag = record.columns[column as keyof typeof record.columns] as Record<
		string,
		DataItem[]
	> | null;
	// a component_alias column reads its TARGET's slot (WC-020)
	const items = bag?.[await resolveDataTipo(tipo)];
	return Array.isArray(items) ? items : [];
}

function sliceByLang(items: DataItem[], lang: string): DataItem[] {
	return items.filter((item) => (item?.lang ?? 'lg-nolan') === lang);
}

/**
 * {data, fallback} the way the PHP export atoms partition them. Exported for its
 * gate (request_lang_static_default_native: the fallback's main lang is the
 * install DATA_LANG_DEFAULT whatever the request lang).
 */
export async function langData(
	ctx: GridContext,
	items: DataItem[],
	tipo: string,
): Promise<{ data: DataItem[]; fallback: DataItem[] }> {
	return await langDataFor(ctx.dataLang, items, tipo);
}

/** "This slice carries no value", by the model's own rule; a model with none counts items. */
async function sliceEmptiness(tipo: string): Promise<(slice: DataItem[]) => boolean> {
	const model = (await getModelByTipo(tipo)) ?? '';
	if (getComponentModel(model)?.dataItemEmptiness === undefined)
		return (slice) => slice.length === 0;
	return (slice) => isEmptyComponentData(model, slice);
}

/**
 * langData's slice choice for one data lang — shared with the AV fragment door
 * (media/tools/fragment_tag.ts, RCZ-123), so a clip is cut from the very text the
 * grid row shows. A cleared translation ('' or `<p></p>`) is not a value: it shows
 * the fallback, as the edit form and the lists do (C40; RDA-180).
 */
export async function langDataFor(
	dataLang: string,
	items: DataItem[],
	tipo: string,
): Promise<{ data: DataItem[]; fallback: DataItem[] }> {
	if (items.length === 0) return { data: [], fallback: [] };
	const translatable = await getTranslatableByTipo(tipo);
	const effectiveLang = translatable ? dataLang : 'lg-nolan';
	const data = sliceByLang(items, effectiveLang);
	const isEmpty = await sliceEmptiness(tipo);
	if (!isEmpty(data)) return { data, fallback: [] };
	// v6 get_component_data_fallback: main lang → nolan → all langs. The main
	// lang is DEDALO_DATA_LANG_DEFAULT (v6 `$main_lang = DEDALO_DATA_LANG_DEFAULT`,
	// the first candidate of the engine's one read chain) — never the menu's
	// DEDALO_DATA_LANG, a per-session selection (request-language law, T2 B10).
	const tried = new Set([effectiveLang]);
	// lang-law-exempt(indexation_grid.fallback_main_lang): owner ruling — the fallback's first candidate is the install DATA_LANG_DEFAULT (v6 $main_lang), static; the request data lang was tried first (effectiveLang)
	const candidates = [config.lang.dataLangDefault, 'lg-nolan', ...config.menu.projectsDefaultLangs];
	for (const candidate of candidates) {
		if (tried.has(candidate)) continue;
		tried.add(candidate);
		const fallbackSlice = sliceByLang(items, candidate);
		if (!isEmpty(fallbackSlice)) return { data: [], fallback: fallbackSlice };
	}
	return { data, fallback: [] };
}

// ---------------------------------------------------------------------------
// Atom values per model family (PHP get_export_value semantics).
// ---------------------------------------------------------------------------

// The date atom's formatter (PHP component_date::data_item_to_value) MOVED to
// the component's own home — components/component_date/date_value.ts — when the
// relation-list/export cell resolver was found carrying a second, divergent
// copy of it (2026-08 oh1 beta audit §5.6). One implementation, no drift.

interface AtomsResult {
	value: unknown[];
	fallbackValue: unknown[];
	cellType: string | null;
	/** Leaf-segment separators when atoms exist (null → grid defaults). */
	segFields: string | null;
	segRecords: string | null;
}

/**
 * The flat families whose value is not a stored item's `value` key: the cell shows the
 * strings every other flat reader shows (resolve/relation_list.ts resolveCellItems) —
 * an iri with its label, one JSON text per item, a widget's live outputs, a caller's id,
 * a remote value.
 */
const SHARED_FLAT_FAMILIES: ReadonlySet<ComponentModel['flatValue']> = new Set([
	'iri',
	'json',
	'info',
	'inverse',
	'external',
]);

/** A shared flat family's atoms (one text atom per item), through the grid's own record reads. */
async function sharedFlatAtoms(
	ctx: GridContext,
	ddo: GridDdo,
	sectionTipo: string,
	sectionId: string | number,
	ownSeparator: string | undefined,
): Promise<AtomsResult> {
	const separator = ddo.records_separator ?? ownSeparator ?? ' | ';
	const value = await resolveCellItems(
		sectionTipo,
		sectionId,
		ddo.tipo,
		ctx.dataLang,
		[],
		separator,
		{
			loadRecord: (_table, tipo, id) => readRecordOnce(ctx, tipo, id),
			targetCeiling: INTERACTIVE_TARGET_CEILING,
			...(ddo.fields_separator !== undefined && { iriFieldsSeparator: ddo.fields_separator }),
		},
	);
	return {
		value: value ?? [],
		fallbackValue: [],
		cellType: value === null ? null : 'text',
		segFields: value === null ? null : separator,
		segRecords: value === null ? null : separator,
	};
}

/**
 * A column of a model with no flat form is refused, never served blank (a secret model
 * has none by design: its items arrive redacted).
 */
async function assertFlatForm(ddo: GridDdo): Promise<void> {
	if (getFlatValueFamily(ddo.model) !== undefined || (await isSecretComponent(ddo.tipo))) return;
	throw new DedaloError('engine.uncovered_scope', {
		message: `indexation_grid: '${ddo.model}' (${ddo.tipo}) declares no flat value for a grid cell`,
		coordinates: { tipo: ddo.tipo },
	});
}

/**
 * The atoms of one scalar component (PHP <model>::get_export_value). Per
 * family: string models one atom per non-empty item ('' items kept as PHP
 * keeps them), date formats items, media ALWAYS emits one URL atom ('' when
 * no data), section_id emits the int id.
 */
async function resolveAtoms(
	ctx: GridContext,
	ddo: GridDdo,
	sectionTipo: string,
	sectionId: string | number,
): Promise<AtomsResult> {
	const model = ddo.model;
	const properties = ((await getEffectivePropertiesByTipo(ddo.tipo)) ?? {}) as {
		records_separator?: string;
		fields_separator?: string;
		date_mode?: string;
	};

	// section_id: one int atom, cell_type 'section_id' (PHP component_section_id)
	if (model === 'component_section_id') {
		return {
			value: [Number(sectionId)],
			fallbackValue: [],
			cellType: 'section_id',
			segFields: null,
			segRecords: null,
		};
	}

	// media family: ALWAYS one atom — the thumb/posterframe URL when the record
	// STORES media data (PHP media_common/av/3d get_export_value: isset(get_data())
	// — even an empty stored array builds the URL), '' when the key is absent.
	// Gate: indexation_grid_media/av corpus (live rsc29 image cells + seeded
	// rsc35 posterframe cell, byte-verified vs the PHP oracle 2026-07-10).
	const mediaColumn = getColumnNameByModel(model);
	if (mediaColumn === 'media') {
		const record = await readRecordOnce(ctx, sectionTipo, sectionId);
		const bag = (record?.columns.media ?? null) as Record<string, unknown> | null;
		// slot, file name and path are the TARGET's behind a component_alias (WC-020)
		const dataTipo = await resolveDataTipo(ddo.tipo);
		const stored = bag?.[dataTipo];
		const url =
			stored === undefined || stored === null
				? ''
				: await mediaCellUrl(
						ctx,
						{ ...ddo, tipo: dataTipo },
						model,
						sectionTipo,
						sectionId,
						stored,
					);
		return { value: [url], fallbackValue: [], cellType: 'img', segFields: null, segRecords: null };
	}

	if (SHARED_FLAT_FAMILIES.has(getFlatValueFamily(model))) {
		return sharedFlatAtoms(ctx, ddo, sectionTipo, sectionId, properties.records_separator);
	}
	await assertFlatForm(ddo);

	const rawItems = await componentItems(ctx, sectionTipo, sectionId, ddo.tipo, model);
	const redactedItems = await redactStoredSlice(ddo.tipo, rawItems);
	const items = Array.isArray(redactedItems) ? (redactedItems as DataItem[]) : [];

	// date: nolan items → formatted values; separators = records_separator
	// resolution for BOTH (PHP component_date::get_export_value :266)
	if (model === 'component_date') {
		const sep = ddo.records_separator ?? properties.records_separator ?? ' | ';
		const dateMode = dateModeOf(properties);
		// PHP label::get_label() for date_mode 'period'; the grid already holds
		// the application-lang catalog, so no second fetch.
		const periodLabels: PeriodLabels = {
			years: ctx.uiLabels.years ?? 'years',
			months: ctx.uiLabels.months ?? 'months',
			days: ctx.uiLabels.days ?? 'days',
		};
		const value = items.map((item) =>
			item === null || item === undefined
				? ''
				: dateItemToValue(item as Record<string, unknown>, dateMode, { periodLabels }),
		);
		return {
			value,
			fallbackValue: [],
			cellType: value.length > 0 ? 'text' : null,
			segFields: value.length > 0 ? sep : null,
			segRecords: value.length > 0 ? sep : null,
		};
	}

	// the string family (input_text/text_area/number/email) and a redacted secret:
	// lang slice + fallback chain; one atom per item, raw value.
	const { data, fallback } = await langData(ctx, items, ddo.tipo);
	const toValues = (slice: DataItem[]): unknown[] =>
		slice
			.map((item) => item?.value)
			.filter((value) => value !== null && value !== undefined && value !== '');
	const value = toValues(data);
	const fallbackValue = toValues(fallback);
	// input_text-style segment: fields=records=(ddo.records ?? props.records ?? ' | ')
	const sep = ddo.records_separator ?? properties.records_separator ?? ' | ';
	const hasAtoms = value.length > 0 || fallbackValue.length > 0;
	return {
		value,
		fallbackValue,
		cellType: hasAtoms ? 'text' : null,
		segFields: hasAtoms ? sep : null,
		segRecords: hasAtoms ? sep : null,
	};
}

/** The media's external URL (media/external_source.ts): returned verbatim, it wins over the local one. */
async function externalSourceUrl(
	ctx: GridContext,
	mediaTipo: string,
	sectionTipo: string,
	sectionId: string | number,
): Promise<string | null> {
	const principal = currentPrincipal();
	const mayRead =
		principal === undefined
			? null
			: (tipo: string) => ddoIsAuthorized(principal, sectionTipo, tipo);
	const iriTipo = await externalSourceTipo(mediaTipo, mayRead);
	if (iriTipo === null) return null;
	const iriModel = (await getModelByTipo(iriTipo)) ?? 'component_iri';
	return externalSourceIri(await componentItems(ctx, sectionTipo, sectionId, iriTipo, iriModel));
}

/**
 * The bucket folder a grid media cell names for ONE record (PHP
 * get_additional_path): `properties.additional_path`'s sibling value through
 * the WRITER's resolver (resolveAdditionalPathOverride → normalizeAdditionalPath:
 * the slash normalisation AND the character law — `" < > & # ? % \`, controls,
 * NUL, `.`/`..` segments refused), else the `max_items_folder` bucket. So the URL
 * the cell hands out names the folder the ingest wrote, and a refused folder is
 * never spelled raw into a URL (RCD-17 sibling: the grid had its own unchecked
 * read, which also followed the data-lang chain the writer does not).
 *
 * `null` = the stored folder is REFUSED: that cell gets no URL (the caller's
 * '', the no-media shape), the refusal is logged typed, the grid still answers
 * — the same degrade as a refused image_id stem.
 */
export async function gridMediaBucket(
	componentTipo: string,
	sectionTipo: string,
	sectionId: string | number,
	record?: MatrixRecord | null,
): Promise<string | null> {
	const { resolveAdditionalPathOverride } = await import('../media/ontology_path.ts');
	let named: string | null;
	try {
		named = await resolveAdditionalPathOverride(
			componentTipo,
			sectionTipo,
			Number(sectionId),
			record,
		);
	} catch (error) {
		if (!(error instanceof DedaloError) || error.code !== 'media.invalid_identifier') throw error;
		logError(error, { subsystem: 'indexation_grid' });
		return null;
	}
	if (named !== null && named !== '') return named; // '' = declared, unfilled → bucket
	const properties = (await getNode(componentTipo))?.properties as {
		max_items_folder?: unknown;
	} | null;
	return mediaBucketPath(Number(sectionId), maxItemsFolderOf(properties?.max_items_folder));
}

/** `properties.max_items_folder` as the bucket rule reads it (number, numeric string, else null). */
function maxItemsFolderOf(raw: unknown): number | null {
	if (typeof raw === 'number') return raw;
	if (typeof raw === 'string') return Number(raw) || null;
	return null;
}

/**
 * The file name of a record's stored media, without its extension: the STORED item's
 * language, as every writer names the file and every other read asks for it (RDA-1395).
 * The session's language named a file that was never written.
 */
async function storedFileId(
	tipo: string,
	sectionTipo: string,
	sectionId: string | number,
	stored: unknown,
	dataLang: string,
): Promise<string> {
	const items = viewLanguageFirst(Array.isArray(stored) ? stored : null, dataLang);
	const lang = await envelopeLang(tipo, items);
	const id = `${tipo}_${sectionTipo}_${sectionId}`;
	return lang === null ? id : `${id}_${lang}`;
}

/**
 * The media grid-cell URL (PHP <media>::get_export_value with the grid's
 * fixed posture: mode 'indexation_list' ≠ 'edit' → thumb/posterframe quality;
 * caller ≠ 'tool_export' → relative URL; test_file=false → no disk stat):
 * - image/pdf/svg (media_common :340): DEDALO_MEDIA_URL + folder +
 *   initial_media_path + '/' + thumb_quality + additional_path + '/' + id +
 *   '.' + default extension (get_media_url_dir collapses a leading '//').
 * - av/3d (component_av :253 / component_3d :200 → get_posterframe_url):
 *   DEDALO_MEDIA_URL + folder + '/posterframe' + additional_path + '/' + id +
 *   '.' + DEDALO_AV_POSTERFRAME_EXTENSION (no initial_media_path — PHP omits it).
 * - external_source wins over everything (get_url :2950).
 * - id (get_id :649): `{tipo}_{section_tipo}_{section_id}` (+ '_{lang}' of the
 *   stored item, the data language's first, when translatable); component_image (:158) first tries the external-source
 *   filename stem, then the properties.image_id sibling value.
 * - additional_path (:753): {@link gridMediaBucket} — the writer's folder rule;
 *   a refused folder → '' (no URL), like a refused image_id stem.
 */
async function mediaCellUrl(
	ctx: GridContext,
	ddo: GridDdo,
	model: string,
	sectionTipo: string,
	sectionId: string | number,
	stored: unknown,
): Promise<string> {
	const spec = mediaTypeOf(model);
	if (spec === null) {
		// Unknown media-column model: fail LOUD (repo rule) rather than guess.
		throw new DedaloError('engine.uncovered_scope', {
			message: `indexation_grid: no media spec for model '${model}' (${ddo.tipo} @ ${sectionTipo}/${sectionId})`,
			coordinates: { tipo: ddo.tipo, model, section_tipo: sectionTipo, section_id: sectionId },
		});
	}
	const externalSource = await externalSourceUrl(ctx, ddo.tipo, sectionTipo, sectionId);

	// PHP get_url returns the external source verbatim before any composition.
	if (externalSource !== null && model !== 'component_av' && model !== 'component_3d') {
		return externalSource;
	}

	// id (PHP get_id / component_image::get_id)
	let id: string | null = null;
	if (model === 'component_image' && externalSource !== null) {
		// external filename stem (pathinfo($external_source)['filename'])
		const base = externalSource.split('/').pop() ?? '';
		const dot = base.lastIndexOf('.');
		const stem = dot > 0 ? base.slice(0, dot) : base;
		if (stem !== '') id = stem;
	}
	if (id === null && model === 'component_image') {
		// properties.image_id — through the WRITER's own resolver (T1-10), so the URL
		// this cell hands out and the file the ingest wrote can never name two
		// different stems, and a refused stem (another record's file name) is
		// refused here too rather than linked.
		const { resolveFileIdOverride } = await import('../media/ontology_path.ts');
		try {
			id = await resolveFileIdOverride(ddo.tipo, sectionTipo, Number(sectionId));
		} catch (error) {
			// ONE row's refused stem (a PHP-era value with '/' or '"', or another
			// record's file name) is that CELL's fault, not the grid's: PHP's get_id
			// never threw here and the grid always answered. The cell gets no URL ('',
			// the no-media shape) — never the identifier's, which would link a file
			// the ingest did not write — and the refusal is logged typed. The edit
			// view degrades the same way per item (component_emit base_svg_url null).
			if (!(error instanceof DedaloError) || error.code !== 'media.invalid_identifier') throw error;
			logError(error, { subsystem: 'indexation_grid' });
			return '';
		}
	}
	id ??= await storedFileId(ddo.tipo, sectionTipo, sectionId, stored, ctx.dataLang);

	// The folder: the WRITER's own rule (RCD-17 sibling) — a refused folder is
	// this CELL's fault, the same degrade as a refused stem above.
	const bucket = await gridMediaBucket(
		ddo.tipo,
		sectionTipo,
		sectionId,
		await readRecordOnce(ctx, sectionTipo, sectionId),
	);
	if (bucket === null) return '';

	const mediaUrlBase = config.media.webBase;

	// av/3d: posterframe grammar (no initial_media_path, no '//' cleanup)
	if (model === 'component_av' || model === 'component_3d') {
		const rawUrl = `${mediaUrlBase}${spec.folder}/posterframe${bucket}/${id}.${mediaSegmentExtension('posterframe')}`;
		const cached = ctx.mediaUrlCache.get(rawUrl);
		if (cached !== undefined) return cached;
		const resolved = await versionedMediaUrlAsync(rawUrl);
		ctx.mediaUrlCache.set(rawUrl, resolved);
		return resolved;
	}

	// image/pdf/svg: thumb-quality media dir (PHP get_media_url_dir)
	const { resolveMediaPathOptions } = await import('../media/ontology_path.ts');
	const pathOpts = await resolveMediaPathOptions(ddo.tipo, sectionTipo);
	const quality = config.media.thumb.quality;
	let dir = `${mediaUrlBase}${spec.folder}${pathOpts.initialMediaPath}/${quality}${bucket}`;
	dir = dir.replace(/^\/\//, '/');
	const rawUrl = `${dir}/${id}.${spec.defaultExtension}`;
	const cached = ctx.mediaUrlCache.get(rawUrl);
	if (cached !== undefined) return cached;
	const resolved = await versionedMediaUrlAsync(rawUrl);
	ctx.mediaUrlCache.set(rawUrl, resolved);
	return resolved;
}

/**
 * The mode the grid's column components are built in (PHP) — BOTH the tools
 * lookup's target mode and the `properties.mode` filter, one constant so the
 * two cannot drift.
 */
const GRID_TOOL_MODE = 'indexation_list';

/**
 * One registered tool's simple context for an element, with the element's
 * properties.tool_config[toolName] (override ddo_map applied) enriched in (PHP get_structure_context →
 * common::get_tools + the tool_config enrichment, the exact objects the av
 * text_area columns embed). `{}` when the tool does not apply to the element
 * or declares another `properties.mode` (PHP array_find(...) ?? new stdClass()). Memoized per element+tool.
 */
async function elementToolContext(
	ctx: GridContext,
	elementTipo: string,
	elementSectionTipo: string,
	toolName: string,
): Promise<Record<string, unknown>> {
	const key = `${elementTipo}|${elementSectionTipo}|${toolName}`;
	const cached = ctx.toolContexts.get(key);
	if (cached !== undefined) return cached;
	let context: Record<string, unknown> = {};
	try {
		const model = (await getModelByTipo(elementTipo)) ?? '';
		const properties = ((await getEffectivePropertiesByTipo(elementTipo)) ?? {}) as {
			tool_config?: Record<string, unknown>;
		};
		const toolConfigBag = properties.tool_config ?? {};
		const { getElementTools } = await import('../tools/registry.ts');
		const { resolveElementToolConfig, toolShowsInMode } = await import(
			'../tools/section_tool_context.ts'
		);
		const elementTools = await getElementTools({
			model,
			tipo: elementTipo,
			sectionTipo: elementSectionTipo,
			mode: GRID_TOOL_MODE,
			isComponent: model.startsWith('component_'),
			translatable: await getTranslatableByTipo(elementTipo),
			toolConfigKeys: Object.keys(toolConfigBag),
		});
		// The toolbars' mode rule, the ONE predicate (TOOLS-B5): a tool declaring
		// another `properties.mode` does not apply here → `{}` (PHP read these
		// contexts from the indexation_list structure_context->tools, already
		// filtered at build_structure_context :1869).
		const tool = elementTools.tools.find(
			(entry) => entry.name === toolName && toolShowsInMode(entry, GRID_TOOL_MODE),
		);
		if (tool !== undefined) {
			// PHP key order (tool ddo serialization puts `properties` after
			// `model`) — reordered locally for byte parity on the grid wire.
			context = {
				typo: tool.typo,
				type: tool.type,
				section_tipo: tool.section_tipo,
				mode: tool.mode,
				model: tool.model,
				...(tool.properties !== undefined ? { properties: tool.properties } : {}),
				label: tool.label,
				css: tool.css,
				name: tool.name,
				icon: tool.icon,
				show_in_inspector: tool.show_in_inspector,
				show_in_component: tool.show_in_component,
			};
			// The one element stamp: ontology tool_config with the Tools-
			// configuration / register override ddo_map (T1-43,
			// WC-2026-11-12-tool-configuration-override).
			const { enriched } = await resolveElementToolConfig(
				toolName,
				toolConfigBag[toolName],
				elementTipo,
				elementSectionTipo,
			);
			if (enriched !== null) context.tool_config = enriched;
		}
	} catch (error) {
		// PHP tolerates a tool context that cannot build (logs, renders {}).
		console.error(`[indexation_grid] tool context '${toolName}' for ${elementTipo} failed:`, error);
		context = {};
	}
	ctx.toolContexts.set(key, context);
	return context;
}

/** PHP component_common::export_value_to_grid_cell (:1689). */
async function atomsCell(
	ctx: GridContext,
	ddo: GridDdo,
	sectionTipo: string,
	sectionId: string | number,
	columnObj: Record<string, unknown>,
): Promise<GridCell> {
	const atoms = await resolveAtoms(ctx, ddo, sectionTipo, sectionId);
	const out = cell({
		type: 'column',
		label: ddo.label,
		cell_type: atoms.cellType ?? 'text',
		ar_columns_obj: [columnObj],
		fields_separator: ddo.fields_separator ?? atoms.segFields ?? ', ',
		records_separator: ddo.records_separator ?? atoms.segRecords ?? ' | ',
		value: atoms.value,
		fallback_value: atoms.fallbackValue,
		model: ddo.model,
	});
	if (ddo.class_list !== undefined) out.class_list = ddo.class_list;
	if (out.cell_type === 'section_id') out.row_count = 1;
	return out;
}

// ---------------------------------------------------------------------------
// text_area indexation custom columns (component_text_area_value.php).
// ---------------------------------------------------------------------------

/**
 * PHP TR::get_mark_pattern indexIn/indexOut with id + the (.*) fragment — the
 * retired composite regex (non-global, the FIRST match):
 *   `(\\[index-[a-z]-ID(-[^-]{0,22}-data:.*?:data)?\\])(.*)(\\[\\/index-[a-z]-ID(-[^-]{0,22}-data:.*?:data)?\\])`
 * Linear here (RCD-02b; the regex was O(n²) on a line of opens with no close):
 * the open candidates are tried left to right, each one's middle `(.*)` runs to
 * the end of ITS line (PCRE `.`: `\n` only, since 2026-12-13), and the greedy middle makes the close the LAST
 * one starting in `[openEnd, lineEnd]` — found by binary search over the close
 * positions collected once. A later payload closer of the same open only
 * shrinks that window (same line), so the open's first success decides.
 * Exported for its outcome gate (server_codeql_hardening_native: the fragment
 * text is decoded ONCE — `&amp;lt;` stays `&lt;`, CodeQL #7936).
 *
 * ONE question on a text: O(text). A grid asks once per row and goes through
 * {@link quotedFragment}, which cannot be called without the prepared text.
 */
export function fragmentFromTag(tagId: string, rawText: string): TaggedFragment | null {
	if (tagId === '' || rawText === '') return null;
	return buildFragment(tagId, rawText, undefined);
}

/** {@link fragmentFromTag} on a text prepared for many rows: a lookup, never a scan (RCZ-022). */
function quotedFragment(tagId: string, prepared: GridText): TaggedFragment | null {
	if (tagId === '') return null;
	// N rows quoting one tag strip + decode its span ONCE (RDA-028)
	const held = prepared.fragments.get(tagId);
	if (held !== undefined) return held;
	const built = buildFragment(tagId, prepared.index.text, prepared);
	prepared.fragments.set(tagId, built);
	return built;
}

/** A tagged quote: its text and the marks around it. */
interface TaggedFragment {
	text: string;
	tag_in_pos: number | null;
	tag_out_pos: number | null;
	tag_in: string | null;
	tag_out: string | null;
	/** The text as served (rebased + sanitized), built on first use ({@link quoteHtml}). */
	html?: string;
}

function buildFragment(
	tagId: string,
	rawText: string,
	prepared: GridText | undefined,
): TaggedFragment | null {
	const found = taggedSpanOf(tagId, rawText, prepared);
	if (found === null) return null;
	let text = rawText.slice(found.open.end, found.close.start);
	if (text !== '') {
		text = deleteMarks(text);
		text = decodeHtmlSpecialChars(text);
	}
	return {
		text,
		tag_in_pos: found.open.start,
		tag_out_pos: found.close.end,
		tag_in: found.open.mark,
		tag_out: found.close.mark,
	};
}

/** One tag id's entries of a prepared catalog map (none when the text has no such mark). */
function ofTag<T>(byId: ReadonlyMap<string, readonly T[]>, tagId: string): readonly T[] {
	return byId.get(tagId) ?? [];
}

/** The tag's span from the grid's prepared catalog when it has one for this id shape, else by a scan. */
function taggedSpanOf(
	tagId: string,
	rawText: string,
	prepared: GridText | undefined,
): { open: MarkMatch; close: MarkMatch } | null {
	if (prepared === undefined || !CATALOG_TAG_ID.test(tagId)) {
		return firstTaggedSpan(createMarkIndex(rawText), tagId);
	}
	return catalogTaggedSpan(prepared, tagId);
}

/** The composite's first match: an open of `tagId` and the last close on its line. */
function firstTaggedSpan(
	index: MarkIndex,
	tagId: string,
): { open: MarkMatch; close: MarkMatch } | null {
	const openShape = markShape({ types: ['index'], slash: 'none', id: tagId, tail: 'group' });
	const closeShape = markShape({ types: ['index'], slash: 'required', id: tagId, tail: 'group' });
	const closes = closesAtEveryStart(index, closeShape);
	if (closes.length === 0) return null;
	const closeStarts = closes.map((close) => close.start);
	const { text } = index;
	for (let at = text.indexOf('[index-'); at !== -1; at = text.indexOf('[index-', at + 1)) {
		const open = markAt(index, at, openShape);
		if (open === null) continue;
		const close = closes[lastIndexAtOrBefore(closeStarts, lineEndFrom(index, open.end))];
		if (close !== undefined && close.start >= open.end) return { open, close };
	}
	return null;
}

/**
 * ONE TEXT, MANY ROWS (RC deep audit RCZ-022). A grid page quotes one
 * transcription once per index locator — up to a page of 1000 rows — and every
 * row rebuilt the mark index, rescanned every index open and close of the
 * whole text, and asked OptimizeTC two O(text) questions. The text is now
 * prepared ONCE per grid build: its mark index, its index marks grouped by id
 * (each group ascending, exactly the marks the id-specific scan finds), the
 * first position of every mark text, and the OptimizeTC text built on them.
 * A row is then a lookup plus binary searches.
 */
interface GridText {
	readonly index: MarkIndex;
	readonly opens: ReadonlyMap<string, readonly MarkMatch[]>;
	readonly closes: ReadonlyMap<string, readonly MarkMatch[]>;
	readonly closeStarts: ReadonlyMap<string, readonly number[]>;
	/** Each index mark's text → its first code-unit position (OptimizeTC's tag lookup). */
	readonly firstAt: ReadonlyMap<string, number>;
	/** The OptimizeTC text, built on first use (only the av layout asks). */
	tc(): TcText;
	/** Each quoted tag id's fragment, built once ({@link quotedFragment}); null = no such span. */
	readonly fragments: Map<string, TaggedFragment | null>;
}

/** The ids the catalog groups by: the generic shape's `[0-9]{1,6}` — any other id takes the scan. */
const CATALOG_TAG_ID = /^[0-9]{1,6}$/;

const ANY_OPEN = markShape({ types: ['index'], slash: 'none', tail: 'group' });
const ANY_CLOSE = markShape({ types: ['index'], slash: 'required', tail: 'group' });

/** Prepare `text` once: every index open / close, grouped by id (O(text)). */
export function prepareGridText(text: string): GridText {
	const index = createMarkIndex(text);
	const firstAt = new Map<string, number>();
	const opens = marksById(index, '[index-', ANY_OPEN, firstAt);
	const closes = marksById(index, '[/index-', ANY_CLOSE, firstAt);
	const closeStarts = new Map<string, number[]>();
	for (const [id, list] of closes)
		closeStarts.set(
			id,
			list.map((close) => close.start),
		);
	let tc: TcText | null = null;
	return {
		index,
		opens,
		closes,
		closeStarts,
		firstAt,
		tc() {
			tc ??= prepareTcText(text, firstAt);
			return tc;
		},
		fragments: new Map(),
	};
}

/** Every mark of `shape` at each `needle` occurrence, grouped by id, ascending. */
function marksById(
	index: MarkIndex,
	needle: string,
	shape: MarkShape,
	firstAt: Map<string, number>,
): Map<string, MarkMatch[]> {
	const byId = new Map<string, MarkMatch[]>();
	const { text } = index;
	for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
		const mark = markAt(index, at, shape);
		if (mark === null) continue;
		const list = byId.get(mark.id) ?? [];
		list.push(mark);
		byId.set(mark.id, list);
		if (!firstAt.has(mark.mark)) firstAt.set(mark.mark, mark.start);
	}
	return byId;
}

/** {@link firstTaggedSpan} over the prepared catalog: the same open, the same close. */
function catalogTaggedSpan(
	prepared: GridText,
	tagId: string,
): { open: MarkMatch; close: MarkMatch } | null {
	const closes = ofTag(prepared.closes, tagId);
	if (closes.length === 0) return null;
	const closeStarts = ofTag(prepared.closeStarts, tagId);
	for (const open of ofTag(prepared.opens, tagId)) {
		const close = closes[lastIndexAtOrBefore(closeStarts, lineEndFrom(prepared.index, open.end))];
		if (close !== undefined && close.start >= open.end) return { open, close };
	}
	return null;
}

/**
 * The prepared form of the text a quote cell reads, once per grid build, keyed
 * by the record + component + lang it was read from. Charged on the request
 * budget by its length BEFORE it is prepared (K1: the weight follows the text,
 * not the row count); every later row of the same text costs one unit.
 */
export function gridTextOf(texts: GridTextMemo, key: string, text: string): GridText {
	const held = texts.get(key);
	if (held !== undefined && held.text === text) {
		chargeRequestBudget(GRID_QUOTE_ROW_UNITS, 'indexation_grid.quote_row');
		return held.prepared;
	}
	chargeRequestBudget(
		GRID_QUOTE_ROW_UNITS + Math.ceil(text.length / GRID_TEXT_CHARS_PER_UNIT),
		'indexation_grid.quote_text',
	);
	const prepared = prepareGridText(text);
	texts.set(key, { text, prepared });
	return prepared;
}

/** The prepared quote text of one cell (none for an empty text), keyed record + component + lang. */
function quoteTextOf(
	texts: GridTextMemo,
	componentKey: string,
	slice: readonly DataItem[],
	text: string,
): GridText | undefined {
	if (text === '') return undefined;
	return gridTextOf(texts, `${componentKey}/${slice[0]?.lang ?? ''}`, text);
}

/** What OptimizeTC reads for a quote: the prepared TC text ('' when there is no text at all). */
function quoteTcText(prepared: GridText | undefined): TcText | string {
	return prepared === undefined ? '' : prepared.tc();
}

/** A grid build's prepared quote texts, keyed record + component + lang. */
export type GridTextMemo = Map<string, { text: string; prepared: GridText }>;

/** One quote cell's work once its text is prepared: lookups + binary searches. */
export const GRID_QUOTE_ROW_UNITS = 1;

/** Preparing a quoted text: one unit per this many characters (a few linear passes). */
export const GRID_TEXT_CHARS_PER_UNIT = 4096;

/** The close mark at EVERY start where one matches (non-global: no overlap rule), ascending. */
function closesAtEveryStart(index: MarkIndex, closeShape: MarkShape): MarkMatch[] {
	const closes: MarkMatch[] = [];
	const { text } = index;
	for (let at = text.indexOf('[/index-'); at !== -1; at = text.indexOf('[/index-', at + 1)) {
		const close = markAt(index, at, closeShape);
		if (close !== null) closes.push(close);
	}
	return closes;
}

/** The READ door a grid fragment's svg glyph record passes (RCY-063). */
const INDEXATION_GRID_GLYPH_DOOR = 'indexation_grid.svg_glyph';

/** PHP's untagged-fragment preview length (get_fragment_text_from_tag fallback). */
const UNTAGGED_FRAGMENT_MAX_CHARS = 220;

/**
 * The fragment text the grid SERVES (T2-D03-b-b): the stored rich text is
 * same-origin relative (WC-042), so its media `src` must be rebased onto
 * webBase like every other served rich text — on a split-origin install the
 * app origin serves no media.
 *  - tagged (`quotedFragment` found the index tag): the slice, rebased;
 *  - untagged: THE served-text preview (component_text_area/emit.ts
 *    servedTextPreview — rebase → tags → HTML truncate) of the text with its
 *    marks deleted FIRST, so the 220 chars count readable text and a cut can
 *    never leave half a mark behind (PHP truncated, then deleted marks) —
 *    except a mark straddling the LIST_SOURCE_CAP cut of a text with under 220
 *    readable chars before it (the bound wins over the cosmetics).
 * `previews` (optional, the grid build's) memoizes the untagged preview per
 * source text: N rows quoting one transcription compute it once.
 */
export async function servedFragmentText(
	tagged: { text: string } | null,
	rawText: string,
	glyphs: ServedGlyphs,
	previews?: Map<string, Promise<string>>,
): Promise<string> {
	if (tagged !== null) return appServedMediaSrc(tagged.text);
	if (rawText === '') return '';
	// DOS-01 (B5 review M1): bound the source BEFORE deleteMarks. The mark
	// scan is linear since RCD-02b; the cap stays as defence in depth (the
	// served preview's other passes) — a 220-char preview needs far less than
	// the same prefix every served preview sees.
	const { html, cut } = cappedSource(rawText);
	const key = `${cut}|${html}`;
	const known = previews?.get(key);
	if (known !== undefined) return known;
	const preview = servedTextPreview(deleteMarks(html), UNTAGGED_FRAGMENT_MAX_CHARS, glyphs, cut);
	previews?.set(key, preview);
	return preview;
}

/**
 * The quote cell's HTML: the served fragment through the ONE sanitizer. A tagged
 * fragment's is built once per (text, tag) and shared by every row quoting it
 * (RDA-028): a span may be the whole transcription, and the pass is O(span).
 */
async function quoteHtml(
	tagged: TaggedFragment | null,
	rawText: string,
	glyphs: ServedGlyphs,
	previews: Map<string, Promise<string>>,
): Promise<string> {
	if (tagged?.html !== undefined) return tagged.html;
	const html = sanitizeRichText(await servedFragmentText(tagged, rawText, glyphs, previews));
	if (tagged !== null) tagged.html = html;
	return html;
}

/**
 * The grid's OWN deleteMarks grammar (PHP component_text_area_value's twin of
 * TR::deleteMarks): label and payload INDEPENDENTLY optional, `/` allowed on
 * every family — distinct from tr_marks.ts's DELETE families on purpose
 * (unifying them would change what a fragment shows). The retired regexes:
 *   `\\[\\/?(index|geo|page|note|draw|reference)-[a-z]-[0-9]{1,6}(-[^-]{0,22})?(-data:.*?:data)?\\]`
 *   `\\[\\/?person-[a-z]-[0-9]{0,6}-[^-]{0,22}(-data:.*?:data)?\\]`
 *   `\\[\\/?lang-[a-z]-[0-9]{1,6}-[^-]{0,22}(-data:.*?:data)?\\]`
 *   `\\[\\/?svg-[a-z]-[0-9]{1,6}(-[^-]{0,22})?(-data:.*?:data)?\\]`
 * now shapes of the linear scanner (RCD-02b), one pass each, in that order.
 */
const GRID_DELETE_SHAPES: readonly MarkShape[] = [
	markShape({
		types: ['index', 'geo', 'page', 'note', 'draw', 'reference'],
		slash: 'optional',
		tail: 'bothOptional',
	}),
	markShape({ types: ['person'], slash: 'optional', idMinDigits: 0, tail: 'labelThenOptional' }),
	markShape({ types: ['lang'], slash: 'optional', tail: 'labelThenOptional' }),
	markShape({ types: ['svg'], slash: 'optional', tail: 'bothOptional' }),
];

/** PHP TR::deleteMarks (the grid's grammar) — strip every Dédalo [tag] mark family. */
function deleteMarks(text: string): string {
	let clean = text.replace(/\[TC_[0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(\.[0-9]{1,3})?_TC\]/g, '');
	for (const shape of GRID_DELETE_SHAPES) clean = stripMarks(clean, shape);
	return clean;
}

/**
 * The related component_av of a text_area (PHP get_related_component_av_tipo):
 * the ontology node's `relations` entries hold a related component_av tipo —
 * an alias's own, else its target's (WC-020).
 */
async function relatedAvTipo(textAreaTipo: string): Promise<string | null> {
	const own = await declaredAvTipo(textAreaTipo);
	if (own !== null) return own;
	const dataTipo = await resolveDataTipo(textAreaTipo);
	return dataTipo === textAreaTipo ? null : declaredAvTipo(dataTipo);
}

async function declaredAvTipo(tipo: string): Promise<string | null> {
	const relations = ((await getNode(tipo))?.relations ?? []) as { tipo?: string }[];
	for (const relation of relations) {
		if (typeof relation?.tipo !== 'string') continue;
		if ((await getModelByTipo(relation.tipo)) === 'component_av') return relation.tipo;
	}
	return null;
}

/**
 * component_text_area indexation cell (PHP get_grid_value :100 + the
 * component_text_area_value.php include): the outer column cell whose value
 * is the interactive custom-columns array (default/pdf/av layouts).
 */
async function textAreaIndexationCell(
	ctx: GridContext,
	ddo: GridDdo,
	sectionTipo: string,
	sectionId: string | number,
	indexLocator: IndexLocator,
	columnObj: Record<string, unknown>,
): Promise<GridCell> {
	// THE QUOTE KEY, on the component this cell actually reads: a refused quote
	// renders nothing of the text and marks the row withheld (the caller drops
	// it and counts it — never a husk row with the quote blanked).
	if (ctx.quoteGate !== undefined && !(await ctx.quoteGate(sectionTipo, ddo.tipo))) {
		ctx.quoteRefused = true;
		return cell({ type: 'column', label: ddo.label, value: [] });
	}
	const properties = ((await getEffectivePropertiesByTipo(ddo.tipo)) ?? {}) as {
		fields_separator?: string;
		records_separator?: string;
	};

	const items = await componentItems(ctx, sectionTipo, sectionId, ddo.tipo, 'component_text_area');
	const { data, fallback } = await langData(ctx, items, ddo.tipo);

	const buildColumns = async (slice: DataItem[]): Promise<GridCell[]> => {
		let fullRawText = typeof slice[0]?.value === 'string' ? (slice[0].value as string) : '';
		if (fullRawText === '' && fallback.length > 0 && slice !== fallback) {
			fullRawText = typeof fallback[0]?.value === 'string' ? (fallback[0].value as string) : '';
		}
		const locSectionTipo = indexLocator.section_tipo;
		// int-canonical on the app wire (WC-2026-08-10-section-id-int-canonical):
		// the stored index locator may carry the legacy string form until the sweep.
		const locSectionId = canonicalizeStoredSectionId(indexLocator.section_id);
		let tagId = indexLocator.tag_id ?? '';

		// fragment (PHP get_fragment_text_from_tag; 220-char preview fallback),
		// SERVED on webBase (servedFragmentText, T2-D03-b-b)
		const prepared = quoteTextOf(
			ctx.texts,
			`${sectionTipo}/${sectionId}/${ddo.tipo}`,
			slice,
			fullRawText,
		);
		const tagged = prepared === undefined ? null : quotedFragment(tagId, prepared);
		if (tagged === null && indexLocator.tag_id === undefined) tagId = '';
		const fragmentInfo = tagged ?? {
			text: '',
			tag_in_pos: null,
			tag_out_pos: null,
			tag_in: null,
			tag_out: null,
		};
		const textFragment = await quoteHtml(
			tagged,
			fullRawText,
			ctx.servedGlyphs,
			ctx.untaggedPreviews,
		);

		const recordLinkColumn = cell({
			type: 'column',
			cell_type: 'record_link',
			class_list: 'record_link',
			value: [{ section_id: locSectionId, section_tipo: locSectionTipo }],
		});
		// The fragment is a slice of the RICH text (quotedFragment decodes the
		// stored entities back to markup, as PHP component_text_area.php:474-476
		// did before injecting it raw): it is MARKUP, so it is stamped 'html' for
		// the client escaper AND run through the ONE sanitizer here — the decode
		// re-creates `<` from `&lt;`, so a pre-XSS-01 or migrated payload would
		// otherwise reach the grid's innerHTML intact (P2-6 / CARRY-01).
		const textFragmentColumn = cell({
			type: 'column',
			cell_type: 'text',
			class_list: 'text_fragment',
			value: [textFragment],
			render_class: 'html',
		});

		switch (ddo.format_columns) {
			case 'av': {
				// AV transcription layout (11 columns). Tool contexts come from the
				// element's registered tools (PHP get_structure_context->tools:
				// tool_indexation off the text_area, tool_transcription off the
				// related component_av); a missing tool → {} + label ''. Captured
				// live 2026-07-10 (seeded oh1/rsc167 scratch chain, gate corpus).
				// PHP component_text_area_value.php:191-211 — the tag STRING form of
				// OptimizeTC (byte offsets shift after HTML-encoding differences, so
				// the position-based overload is not used here), with PHP's own
				// asymmetric margins: 0 going in, 100 going out. A falsy tag (null or
				// '') yields a null cell, never a computed time code.
				const tagIn = fragmentInfo.tag_in;
				const tagOut = fragmentInfo.tag_out;
				const tcText = quoteTcText(prepared);
				const tcIn = tagIn !== null && tagIn !== '' ? optimizeTcIn(tcText, tagIn, null, 0) : null;
				const tcOut =
					tagOut !== null && tagOut !== '' ? optimizeTcOut(tcText, tagOut, null, 100) : null;
				const tcInSecs = tcToSeconds(tcIn ?? '');
				const tcOutSecs = tcToSeconds(tcOut ?? '');
				const durationTc = secondsToTc(tcOutSecs - tcInSecs);
				const openLabel = ctx.uiLabels.open ?? 'Open';
				const downloadLabel = ctx.uiLabels.download ?? 'Download';
				const fragmentLabel = ctx.uiLabels.fragment ?? 'fragment';
				const avTipo = await relatedAvTipo(ddo.tipo);
				const toolIndexation = await elementToolContext(
					ctx,
					ddo.tipo,
					sectionTipo,
					'tool_indexation',
				);
				const toolTranscription =
					avTipo !== null
						? await elementToolContext(ctx, avTipo, sectionTipo, 'tool_transcription')
						: {};
				const indexationLabel =
					typeof toolIndexation.label === 'string' ? toolIndexation.label : '';
				const transcriptionLabel =
					typeof toolTranscription.label === 'string' ? toolTranscription.label : '';
				// caller.lang is the COMPONENT instance lang (PHP indexation_grid :506
				// — DEDALO_DATA_LANG only when the text_area is translatable, else nolan).
				const callerLang = (await getTranslatableByTipo(ddo.tipo)) ? ctx.dataLang : 'lg-nolan';
				const callerBase = {
					tipo: sectionTipo,
					section_tipo: sectionTipo,
					// int-canonical (WC-2026-08-10-section-id-int-canonical).
					section_id: canonicalizeStoredSectionId(sectionId),
					mode: 'indexation_list',
					model: 'section',
					lang: callerLang,
				};
				const openTool = (
					classList: string,
					buttonClass: string,
					label: string,
					options: Record<string, unknown>,
				): GridCell =>
					cell({
						type: 'column',
						cell_type: 'button',
						class_list: classList,
						value: [
							{
								class_list: buttonClass,
								label,
								...(options.value !== undefined ? { value: options.value } : {}),
								action: options.action,
							},
						],
					});
				const columns: GridCell[] = [recordLinkColumn];
				columns.push(
					openTool('tag_id', 'button tag_id', `${openLabel} ${indexationLabel}`, {
						value: [tagId],
						action: {
							event: 'click',
							method: 'open_tool',
							module_path: '../../../core/tools_common/js/tool_common.js',
							options: {
								caller: callerBase,
								caller_options: { tag_id: tagId },
								tool_context: toolIndexation,
							},
						},
					}),
					openTool('button_indexation', 'button label', `${openLabel} ${indexationLabel}`, {
						action: {
							event: 'click',
							method: 'open_tool',
							module_path: '../../../core/tools_common/js/tool_common.js',
							options: { caller: callerBase, tool_context: toolIndexation },
						},
					}),
					openTool(
						'button_transcription',
						'button document',
						`${openLabel} ${transcriptionLabel}`,
						{
							action: {
								event: 'click',
								method: 'open_tool',
								module_path: '../../../core/tools_common/js/tool_common.js',
								options: {
									// key order mirrors PHP (tag_id before mode) for byte parity
									caller: {
										tipo: callerBase.tipo,
										section_tipo: callerBase.section_tipo,
										section_id: callerBase.section_id,
										tag_id: tagId,
										mode: callerBase.mode,
										model: callerBase.model,
										lang: callerBase.lang,
										section_top_tipo: indexLocator.section_top_tipo ?? null,
										section_top_id: indexLocator.section_top_id ?? null,
									},
									// (!) tag_id ALSO here, not only inside caller:
									// tool_common's view_window serialises the caller
									// through a fixed-key caller_ddo whitelist which
									// DROPS caller.tag_id — caller_options is the only
									// channel that reaches the opened tool
									// (WC-2026-08-12-indexation-tool-buttons).
									caller_options: { tag_id: tagId },
									tool_context: toolTranscription,
								},
							},
						},
					),
					openTool('button_av_player', 'button film', `${openLabel} av`, {
						action: {
							event: 'click',
							method: 'open_av_player',
							module_path: '../../component_av/js/component_av.js',
							options: {
								section_tipo: locSectionTipo,
								section_id: locSectionId,
								component_tipo: avTipo,
								tc_in_secs: tcInSecs,
								tc_out_secs: tcOutSecs,
							},
						},
					}),
					textFragmentColumn,
					cell({ type: 'column', cell_type: 'text', class_list: 'tc_in', value: [tcIn] }),
					cell({ type: 'column', cell_type: 'text', class_list: 'tc_out', value: [tcOut] }),
					cell({
						type: 'column',
						cell_type: 'text',
						class_list: 'duration_tc',
						value: [durationTc],
					}),
				);
				for (const watermark of [false, true]) {
					columns.push(
						cell({
							type: 'column',
							cell_type: 'button',
							class_list: `button_download_av${watermark ? ' watermark' : ''}`,
							value: [
								{
									class_list: 'button download',
									label: `${downloadLabel} ${fragmentLabel}${watermark ? ' (Watermark)' : ''}`,
									action: {
										event: 'click',
										method: 'download_av_fragment',
										module_path: '../../component_av/js/component_av.js',
										options: {
											tipo: avTipo,
											section_tipo: locSectionTipo,
											section_id: locSectionId,
											tag_id: tagId,
											lang: ctx.dataLang,
											// no tc_in/tc_out: the server cuts the tag's span (RCZ-123)
											quality: config.media.av.defaultQuality,
											watermark,
										},
									},
								},
							],
						}),
					);
				}
				return columns;
			}
			case 'pdf':
				return [
					recordLinkColumn,
					cell({ type: 'column', cell_type: 'text', class_list: 'tag_id', value: [tagId] }),
					textFragmentColumn,
				];
			default:
				return [recordLinkColumn, textFragmentColumn];
		}
	};

	const processedData = await buildColumns(data);
	const processedFallback =
		data.length === 0 && fallback.length > 0 ? await buildColumns(fallback) : [];

	const out = cell({
		type: 'column',
		label: ddo.label,
		ar_columns_obj: [columnObj],
		fields_separator: ddo.fields_separator ?? properties.fields_separator ?? ', ',
		records_separator: ddo.records_separator ?? properties.records_separator ?? ' | ',
		value: processedData as unknown[],
		fallback_value: processedFallback as unknown[],
		model: 'component_text_area',
	});
	if (ddo.class_list !== undefined) out.class_list = ddo.class_list;
	return out;
}

// ---------------------------------------------------------------------------
// relation-family cell (PHP component_relation_common::get_grid_value :311).
// ---------------------------------------------------------------------------

/** The ddo_map of a leaf relation ddo's own default request_config. */
async function defaultDdoMap(ctx: GridContext, ddo: GridDdo): Promise<GridDdo[]> {
	const cached = ctx.defaultDdoMaps.get(ddo.tipo);
	if (cached !== undefined) return cached;
	let map: GridDdo[] = [];
	try {
		const properties = await getEffectivePropertiesByTipo(ddo.tipo);
		const configs = await buildRequestConfigForElement(properties ?? null, {
			ownerTipo: ddo.tipo,
			callerSectionTipo: ddo.section_tipo,
			mode: 'indexation_list',
		} as never);
		const { selectConfigItemForConcern } = await import(
			'../relations/request_config/engine_select.ts'
		);
		const dedaloConfig = (await selectConfigItemForConcern(
			configs as unknown as { api_engine?: string }[],
			'listColumns',
			'section/indexation_grid.defaultDdoMap',
		)) as { show?: { ddo_map?: GridDdo[] } } | null;
		map = dedaloConfig?.show?.ddo_map ?? [];
	} catch (error) {
		// PHP tolerates a request_config that cannot build (logs, renders empty).
		// A CAPABILITY refusal is not that: it is a configuration answer this
		// tolerance must not swallow, so it propagates.
		const { ExternalEngineConcernUnsupportedError } = await import(
			'../relations/request_config/engine_select.ts'
		);
		if (error instanceof ExternalEngineConcernUnsupportedError) throw error;
		map = [];
	}
	ctx.defaultDdoMaps.set(ddo.tipo, map);
	return map;
}

async function relationCell(
	ctx: GridContext,
	ddo: GridDdo,
	sectionTipo: string,
	sectionId: string | number,
	indexLocator: IndexLocator,
	columnObj: Record<string, unknown>,
	injectedDdoMap: GridDdo[] | null,
	subColumnsDivision: boolean,
): Promise<GridCell> {
	const properties = ((await getEffectivePropertiesByTipo(ddo.tipo)) ?? {}) as {
		fields_separator?: string;
		records_separator?: string;
	};

	// data: the record's OWN stored data (see the set_data quirk in the header)
	const data = await componentItems(ctx, sectionTipo, sectionId, ddo.tipo, ddo.model);

	// ddo_map: injected (indexation sub-ddos) or the component's own default
	const ddoMap = injectedDdoMap ?? (await defaultDdoMap(ctx, ddo));
	const directChildren = ddoMap.filter((child) => child.parent === ddo.tipo);

	const arCells: GridCell[] = [];
	const columnOrder = new GridColumnOrder();
	let subRowCount = 0;
	let locatorCount = 0;
	// RCZ-018: the cell walks EVERY stored locator × its direct children, each
	// a cell resolution at the target (recursing per child) — weighed BEFORE
	// the walk, the relation_list law (RELATED_CELL_UNITS per resolution).
	chargeRequestBudget(
		data.length * Math.max(directChildren.length, 1) * GRID_RELATION_CELL_UNITS,
		'indexation_grid.relation_cell',
	);

	let currentKey = -1;
	for (const rawLocator of data) {
		currentKey += 1;
		// KEPT UNION: `data` is the record's OWN stored relation bag straight off
		// jsonb — an unswept install still holds the legacy string form, and the
		// bag also carries external-service targets whose remote id is a string
		// by nature (WC-2026-08-10-section-id-int-canonical). Read tolerance
		// only: nothing here re-persists the locator.
		const locator = rawLocator as { section_tipo?: string; section_id?: string | number };
		if (locator === null || typeof locator !== 'object' || locator.section_tipo === undefined) {
			continue;
		}
		locatorCount += 1;
		// PHP check_tipo_is_valid: inactive-TLD targets are skipped
		const tld = (getTldFromTipo(locator.section_tipo) ?? '').toLowerCase();
		if (tld !== '' && !ctx.activeTlds.has(tld)) continue;

		const locatorColumnObj: Record<string, unknown>[] = [];
		const arColumns: GridCell[] = [];
		for (const childDdo of directChildren) {
			if (childDdo.model === '' || childDdo.model === null) continue;
			const subDdoMap = collectDescendants(ddoMap, childDdo.tipo);
			let currentPath = `${locator.section_tipo}_${childDdo.tipo}`;
			if (subColumnsDivision && currentKey > 0) currentPath = `${currentPath}|${currentKey}`;
			const childColumnObj: Record<string, unknown> = {
				id: `${columnObj.id}_${currentPath}`,
				group: `${columnObj.id}_${locator.section_tipo}`,
			};
			const childCell = await resolveDdoCell(
				ctx,
				childDdo,
				locator.section_tipo,
				locator.section_id ?? '',
				indexLocator,
				childColumnObj,
				subDdoMap.length > 0 ? [childDdo, ...subDdoMap] : null,
				storesRelationLocators(childDdo.model),
			);
			subRowCount = childCell.row_count ?? 0;
			const childColumns = Array.isArray(childCell.ar_columns_obj)
				? (childCell.ar_columns_obj as Record<string, unknown>[])
				: [];
			locatorColumnObj.push(...childColumns);
			arColumns.push(childCell);
		}

		// layout: nested-portal children spread as columns; else one row per locator
		if (subColumnsDivision || sectionId === null) {
			arCells.push(...arColumns);
		} else {
			arCells.push(cell({ type: 'row', value: arColumns as unknown[] }));
		}

		// ar_columns_obj dedup + group-position insertion (PHP :626-658)
		for (const currentColumnObj of locatorColumnObj) {
			if (currentColumnObj === null || typeof currentColumnObj !== 'object') continue;
			const pathParts = String(currentColumnObj.id ?? '').split('|');
			columnOrder.add(
				currentColumnObj,
				(subColumnsDivision && currentKey > 0) || pathParts.length > 1,
			);
		}
	}
	const arColumnsObj = columnOrder.toArray();

	let rowCount = Math.max(locatorCount, subRowCount);
	if (rowCount === 0) rowCount = 1;

	const requestConfigShow = null; // PHP reads show.fields_separator off the injected rc — never set by these builders
	const out = cell({
		type: 'column',
		row_count: rowCount,
		column_count: arColumnsObj.length,
		label: ddo.label,
		ar_columns_obj: arColumnsObj,
		fields_separator:
			ddo.fields_separator ?? requestConfigShow ?? properties.fields_separator ?? ', ',
		records_separator:
			ddo.records_separator ?? requestConfigShow ?? properties.records_separator ?? ' | ',
		value: arCells as unknown[],
		model: ddo.model,
	});
	if (ddo.class_list !== undefined) out.class_list = ddo.class_list;
	return out;
}

/** One relation cell's per-locator × per-child weight (RCZ-018 — the relation_list cell law). */
export const GRID_RELATION_CELL_UNITS = 10;

/**
 * THE ar_columns_obj ORDER of a relation cell (PHP :626-658), LINEAR (RCZ-018).
 * PHP's rule: a column id already present is skipped; a GROUPED column (a
 * divided sub-column, or an id with a `|` path) goes right after the LAST
 * column of its group — at the end when its group has none; any other column
 * goes at the end. PHP found that slot by a scan of the whole array and an
 * array splice per column — O(n²) over a cell's locators. A linked list with a
 * tail per group places each column in O(1) with the same final order (the
 * position-0 branch of the old code was the same "after the last of its group").
 */
export class GridColumnOrder {
	readonly #ids = new Set<unknown>();
	readonly #items: Record<string, unknown>[] = [];
	readonly #next: number[] = [];
	readonly #groupTail = new Map<unknown, number>();
	#head = -1;
	#tail = -1;

	add(column: Record<string, unknown>, grouped: boolean): void {
		if (this.#ids.has(column.id)) return;
		this.#ids.add(column.id);
		const node = this.#items.length;
		this.#items.push(column);
		this.#next.push(-1);
		const after = grouped ? this.#groupTail.get(column.group) : undefined;
		if (after === undefined) this.#append(node);
		else this.#insertAfter(after, node);
		this.#groupTail.set(column.group, node);
	}

	toArray(): Record<string, unknown>[] {
		const out: Record<string, unknown>[] = [];
		for (let node = this.#head; node !== -1; node = this.#next[node] as number) {
			out.push(this.#items[node] as Record<string, unknown>);
		}
		return out;
	}

	#append(node: number): void {
		if (this.#tail === -1) this.#head = node;
		else this.#next[this.#tail] = node;
		this.#tail = node;
	}

	#insertAfter(after: number, node: number): void {
		this.#next[node] = this.#next[after] as number;
		this.#next[after] = node;
		if (this.#tail === after) this.#tail = node;
	}
}

/** All recursive descendants of `parentTipo` in the map (PHP get_children_recursive). */
function collectDescendants(ddoMap: GridDdo[], parentTipo: string): GridDdo[] {
	const out: GridDdo[] = [];
	for (const ddo of ddoMap) {
		if (ddo.parent === parentTipo) {
			out.push(ddo);
			out.push(...collectDescendants(ddoMap, ddo.tipo));
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// per-ddo dispatch (PHP indexation_grid::get_grid_value component branch +
// the component get_grid_value overrides).
// ---------------------------------------------------------------------------

async function resolveDdoCell(
	ctx: GridContext,
	rawDdo: GridDdo,
	sectionTipo: string,
	sectionId: string | number,
	indexLocator: IndexLocator,
	columnObj: Record<string, unknown>,
	injectedDdoMap: GridDdo[] | null,
	subColumnsDivision: boolean,
): Promise<GridCell> {
	// The cell label is ALWAYS the component's own ontology label in the
	// application lang (PHP get_label()), never a label a request_config
	// builder may have stamped on the ddo (those default to other langs).
	const ddo: GridDdo = { ...rawDdo, label: await termByTipo(rawDdo.tipo, ctx.applicationLang) };
	if (ddo.model === 'component_text_area' && ddo.mode === 'indexation_list') {
		return textAreaIndexationCell(ctx, ddo, sectionTipo, sectionId, indexLocator, columnObj);
	}
	if (storesRelationLocators(ddo.model)) {
		return relationCell(
			ctx,
			ddo,
			sectionTipo,
			sectionId,
			indexLocator,
			columnObj,
			injectedDdoMap,
			subColumnsDivision,
		);
	}
	return atomsCell(ctx, ddo, sectionTipo, sectionId, columnObj);
}

/**
 * One head/data grid row's cells for a locator (PHP indexation_grid::
 * get_grid_value :468): only the ddos anchored on the section_top render as
 * top-level columns; deeper ddos are injected into their parent's show map.
 */
async function gridRowCells(
	ctx: GridContext,
	arDdo: GridDdo[],
	locator: IndexLocator,
): Promise<{ rowCounts: number[]; cells: GridCell[] }> {
	// PHP indexation_grid::get_grid_value :471-472 — direct locators get their
	// top_* slots FILLED (the av columns then emit them instead of null).
	locator.section_top_tipo = locator.section_top_tipo ?? locator.section_tipo;
	locator.section_top_id = locator.section_top_id ?? locator.section_id;
	const topTipo = locator.section_top_tipo;
	const topId = locator.section_top_id;
	const childrenDdo = arDdo.filter((ddo) => ddo.section_tipo === topTipo);

	const rowCounts: number[] = [];
	const cells: GridCell[] = [];
	for (const ddo of childrenDdo) {
		const currentSectionTipo =
			ddo.section_tipo === locator.section_tipo ? locator.section_tipo : topTipo;
		if (!(await gridColumnReadable(ctx, ddo, currentSectionTipo))) continue;
		const currentSectionId = ddo.section_tipo === locator.section_tipo ? locator.section_id : topId;
		const columnObj = { id: `${ddo.section_tipo}_${ddo.tipo}` };
		const subDdoMap = arDdo.filter((child) => child.parent === ddo.tipo);
		const gridCell = await resolveDdoCell(
			ctx,
			ddo,
			currentSectionTipo,
			currentSectionId,
			locator,
			columnObj,
			subDdoMap.length > 0 ? [ddo, ...subDdoMap] : null,
			false,
		);
		rowCounts.push(gridCell.row_count ?? 0);
		cells.push(gridCell);
	}
	return { rowCounts, cells };
}

/**
 * A head / row column is served only when the caller may read it at the
 * section it is read from — the section read's top-level rule (STEP 11,
 * ddoIsAuthorized): a level-0 column is DROPPED, never floored (RCX-122,
 * WC-2026-12-06-indexation-grid-column-gate). A top-level text_area is judged
 * like any column: its TAGGED quote was already decided per row before any
 * column is built (withholdUnquotableRows — refused ⇒ the row withheld and
 * counted, on the same section + text_area pair), so a denied tagged quote
 * never reaches here; any other text_area is a plain column (review of
 * 6e0dc8f440..02aafadd0f S3 #2: the former exemption was unprovable, and
 * redundant). Not re-judged, exactly as in the section read: a portal column's
 * children inherit read through the authorized portal (subdatum,
 * permissions.inheritSubdatumPermission) — the portal itself is what is judged;
 * a NESTED quoted text_area keeps its own key (textAreaIndexationCell).
 */
async function gridColumnReadable(
	ctx: GridContext,
	ddo: GridDdo,
	sectionTipo: string,
): Promise<boolean> {
	if (ctx.columnGate === undefined) return true;
	return ctx.columnGate(sectionTipo, ddo.tipo);
}

/** The column gate of `principal`, memoized per (section, column) for one build. */
function indexationColumnGate(
	principal: Principal,
): (sectionTipo: string, tipo: string) => Promise<boolean> {
	const memo = new Map<string, Promise<boolean>>();
	return (sectionTipo, tipo) => {
		const key = `${sectionTipo}|${tipo}`;
		let decision = memo.get(key);
		if (decision === undefined) {
			decision = ddoIsAuthorized(principal, sectionTipo, tipo);
			memo.set(key, decision);
		}
		return decision;
	};
}

/** PHP indexation_grid::process_ddo_map (:603) — enrich + resolve 'self'. */
async function processDdoMap(
	rawMap: Record<string, unknown>[],
	sectionTipo: string,
	ctx: GridContext,
): Promise<GridDdo[]> {
	const out: GridDdo[] = [];
	for (const raw of rawMap) {
		const tipo = raw.tipo;
		if (typeof tipo !== 'string') {
			console.error('[indexation_grid] ignored ddo without tipo:', JSON.stringify(raw));
			continue;
		}
		const model = (await getModelByTipo(tipo)) ?? '';
		out.push({
			...raw,
			tipo,
			label: await termByTipo(tipo, ctx.applicationLang),
			section_tipo: raw.section_tipo === 'self' ? sectionTipo : (raw.section_tipo as string),
			parent: raw.parent === 'self' ? sectionTipo : (raw.parent as string),
			mode: typeof raw.mode === 'string' ? raw.mode : 'indexation_list',
			model,
		} as GridDdo);
	}
	return out;
}

/**
 * AUTHZ-05 for the indexation grid: drop the section_top groups the caller
 * cannot reach, through the SHARED helper.
 *
 * This used to be a private re-implementation that checked `isRecordInScope`
 * alone — the PROJECTS half of the rule and nothing else. That is only half a
 * gate: the sections in the projects-filter-exempt tables (matrix_hierarchy,
 * matrix_dd, matrix_list, matrix_langs, …) are in scope for every
 * authenticated user by design, so the SECTION READ GRANT is the only defence
 * left there and the grid never asked for it. A user with zero permission on a
 * section still read its row content off a thesaurus term's grid
 * (2026-08 oh1 beta audit §5.4).
 *
 * `scopeInverseReferenceHits` is the one implementation of "may this caller
 * see this record hit", it checks BOTH halves, and it is the export the
 * AUTHZ-05 tripwire pins. The grid is a user-facing door over an inverse
 * scan that runs unscoped by design (findInverseReferenceLocators), which is
 * exactly what that helper exists for. Re-deciding a security rule per caller
 * is the failure the "tripwire or delete" law is there to prevent — so this
 * function only reshapes the grouping, never the boundary.
 *
 * DELIBERATE DIVERGENCE, DECLARED: WC-2026-08-09-indexation-grid-read-grant-scope.
 * PHP's `get_ar_section_top_tipo()` filters by user PROJECTS only — it has no
 * read-grant check at all — so requiring the grant makes this door STRICTER
 * than the oracle, not equal to it. That is the point (it is the half that
 * defends the projects-exempt tables), but it is a divergence and it carries
 * its entry.
 */
export async function scopeIndexationGroups<T>(
	groups: Map<string, Map<string, T[]>>,
	principal: Principal,
): Promise<Map<string, Map<string, T[]>>> {
	const hits = sectionTopGroupHits(groups);
	const allowed = await scopeInverseReferenceHits(hits, principal);
	const allowedKeys = new Set(allowed.map((hit) => `${hit.section_tipo}|${hit.key}`));

	const scoped = new Map<string, Map<string, T[]>>();
	for (const [topTipo, byId] of groups) {
		const kept = new Map<string, T[]>();
		for (const [topId, locators] of byId) {
			if (allowedKeys.has(`${topTipo}|${topId}`)) kept.set(topId, locators);
		}
		// An emptied section leaves no husk group behind (PHP renders a caption
		// per group, so a husk would leak the section's existence).
		if (kept.size > 0) scoped.set(topTipo, kept);
	}
	return scoped;
}

/**
 * The record each section_top GROUP is scoped as — the page's half of the
 * key the past probe projects in SQL (sectionTopProjection). Exported for
 * the twin's gate (client_page_doors_native), which compares the two shape
 * by shape.
 */
export function sectionTopGroupHits<T>(
	groups: Map<string, Map<string, T[]>>,
): { section_tipo: string; section_id: number; key: string }[] {
	return [...groups].flatMap(([topTipo, byId]) =>
		[...byId.keys()].map((topId) => ({
			section_tipo: topTipo,
			section_id: Number(topId),
			key: topId,
		})),
	);
}

// ---------------------------------------------------------------------------
// main entry (PHP build_indexation_grid :196).
// ---------------------------------------------------------------------------

export interface IndexationGridSqo {
	section_tipo?: unknown;
	filter_by_locators?: { section_tipo?: unknown; section_id?: unknown }[];
	limit?: number;
	offset?: number;
}

/**
 * WHAT the grid lists: the inverse question of the index component it opens for
 * (`source.tipo`), resolved by the door the badge counted with (RDA-589: the TCH
 * icon counts dd151 pointers, and its grid asked for dd96 and opened empty).
 */
async function gridQuestion(args: GridArgs): Promise<IndexQuestion> {
	if ((await getModelByTipo(args.tipo)) !== 'component_relation_index') return INDEXATION_QUESTION;
	return relationIndexQuestion(args.tipo, args.sectionTipo);
}

/** The asked sections the component itself lists ('all' on either side narrows nothing). */
function askedTargetSections(
	asked: string[],
	targets: IndexQuestion['targetSections'],
): string[] | 'all' {
	if (asked.includes('all')) return targets;
	return targets === 'all' ? asked : asked.filter((section) => targets.includes(section));
}

/**
 * The grid's sink question — the inverse locators it asks for and the
 * owning sections it narrows to — or null when the sqo names nothing to show.
 * ONE derivation, shared by the page read and the past-the-window probe, so
 * the probe can never ask a different question than the page it judges.
 */
async function indexationSinkQuery(
	args: GridArgs,
): Promise<{ filterLocators: RelatedLocatorFilter[]; sectionTipos: string[] | 'all' } | null> {
	const { sqo } = args;
	// target sections (string | string[]; empty → nothing to show)
	const rawTarget = sqo.section_tipo;
	const targetSection =
		rawTarget === undefined || rawTarget === null || rawTarget === ''
			? null
			: Array.isArray(rawTarget)
				? (rawTarget as string[])
				: [String(rawTarget)];
	if (targetSection === null || targetSection.length === 0) return null;
	const question = await gridQuestion(args);
	const sectionTipos = askedTargetSections(targetSection, question.targetSections);
	if (sectionTipos.length === 0) return null;
	// inverse locators (PHP get_ar_locators → search_related + parse_data)
	const filterLocators = (sqo.filter_by_locators ?? [])
		.filter((locator) => typeof locator?.section_tipo === 'string')
		.map((locator) => ({
			type: question.relationType,
			section_tipo: String(locator.section_tipo),
			section_id: locator.section_id as string | number,
		}));
	if (filterLocators.length === 0) return null;
	return { filterLocators, sectionTipos };
}

/**
 * The TOTAL of the grid: the POINTERS its pages are cut from — one per row, the page's own
 * question ({@link indexationSinkQuery}) without its window, so ceil(total / limit) pages
 * reach every row. A record pointing three times is three rows and three here (the badge
 * counts the record once). UNSCOPED, as the page's window is and as the badge is: a row the
 * caller may not read keeps its place in a page, counted in that page's `withheld_rows`.
 */
export async function countIndexationRows(args: GridArgs): Promise<number> {
	const query = await indexationSinkQuery(args);
	if (query === null) return 0;
	return countInverseReferenceLocators(query.filterLocators, { sectionTipos: query.sectionTipos });
}

/**
 * Whether ANY group past the served page — the grid's own question and order,
 * from the page's end — is one THIS CALLER may see (READ-4: a DEFAULTED page
 * owes the `search.page_clamped` notice exactly when it cut something the
 * caller could page to). Not only the next window: a hidden window can sit
 * between the page and visible groups.
 *
 * SCOPED, like the page itself (AUTHZ-05), and BOUNDED whatever the tail: the
 * breakdown's rows past the page (findInverseReferenceLocatorsPast — the
 * sink's own question, plan and order) are projected onto their section_top
 * (sectionTopProjection, the SQL twin of groupBySectionTop) and asked ONE question
 * (record_scope anyRowInScope: the section grant, then one EXISTS under the
 * list's own record predicate — the halves scopeIndexationGroups applies). So
 * the notice answers only "is there anything for you past this page" — a
 * question the caller can already ask by paging forward. It is not the total:
 * that one counts every pointer, withheld ones too (countIndexationRows). A
 * probe that READ the tail window by window cost a deep
 * OFFSET read per window for a non-admin whose tail is hidden.
 */
export async function indexationRowsPast(
	args: GridArgs,
	page: ClientPage,
	principal: Principal,
): Promise<boolean> {
	const query = await indexationSinkQuery(args);
	const past = offsetPastPage(page);
	if (query === null || past === null) return false;
	const tail = await findInverseReferenceLocatorsPast(
		query.filterLocators,
		{ sectionTipos: query.sectionTipos, order: 'section_id' },
		past,
	);
	if (tail === null) return false;
	// The page withholds rows whose quote the caller may not read
	// (withholdUnquotableRows); the probe asks about the SAME rows or it would
	// owe a notice for a tail the caller can never page to. Silent gate: a past
	// row is not part of this answer, so it records no refusal.
	const ofReadableTerms = await readableTermsTail(tail, principal);
	const quoted = await quotableTail(ofReadableTerms, indexationQuoteGate(principal, false));
	if (quoted === null) return false;
	// …and the ROW's own record scope (withholdUnquotableRows' third half): a
	// tail row whose indexing record is outside the caller's projects is one
	// the page would withhold, so it owes no notice either. The group leg lists
	// its sections from the UNNARROWED tail's projection, so what the probe reads
	// does not depend on what the row leg kept (READ-4's bound).
	const rowScoped = await scopedRows(quoted, principal);
	return anyRowInScope(sectionTopProjection(rowScoped), principal, sectionTopProjection(quoted));
}

/** The door name of the grid's refusal log line and its posture entry. */
export const INDEXATION_GRID_DOOR = 'dd_core_api.get_indexation_grid';

/**
 * THE QUOTE KEY of the grid (WC-2026-11-10-indexation-grid-read-door, owner
 * decision S12 2026-11-10): a row quotes a fragment of the INDEXING record's
 * text_area, so the caller must hold, on the indexing record's OWN section,
 * the section read grant AND the grant on the component the fragment is
 * quoted from — the human read's pair (security/read_door.ts
 * doorComponentAllowed). A locator naming no tag component (an index with no
 * tagged text) needs the section grant only here; the component the row then
 * reads is still asked by textAreaIndexationCell (ctx.quoteGate).
 *
 * `component` undefined/'' = no tag component. Memoized per (section,
 * component) for the gate's lifetime (one build / one probe), so a refusal is
 * logged once per pair, not once per row. `loud` = record the refusal
 * (noteFrontierRefusal → the request's perm.out_of_scope notice): the page's
 * gate; the past probe's gate is silent.
 */
export type IndexationQuoteGate = (sectionTipo: string, componentTipo?: string) => Promise<boolean>;

export function indexationQuoteGate(principal: Principal, loud: boolean): IndexationQuoteGate {
	const memo = new Map<string, Promise<boolean>>();
	return (sectionTipo, componentTipo) => {
		const component = componentTipo === undefined || componentTipo === '' ? null : componentTipo;
		const key = `${sectionTipo}|${component ?? ''}`;
		let decision = memo.get(key);
		if (decision === undefined) {
			decision = quoteAllowed(principal, sectionTipo, component, loud);
			memo.set(key, decision);
		}
		return decision;
	};
}

async function quoteAllowed(
	principal: Principal,
	sectionTipo: string,
	componentTipo: string | null,
	loud: boolean,
): Promise<boolean> {
	// Dynamic, like record_scope above: the security layer pulls in the assembler.
	const { doorComponentAllowed, doorComponentGranted } = await import('../security/read_door.ts');
	const scope = { principal, door: INDEXATION_GRID_DOOR };
	if (componentTipo !== null) {
		const step = { sectionTipo, componentTipo };
		return loud ? doorComponentAllowed(scope, step) : doorComponentGranted(scope, step);
	}
	const { getPermissions } = await import('../security/permissions.ts');
	const allowed = (await getPermissions(principal, sectionTipo, sectionTipo)) >= 1;
	if (!allowed && loud) {
		noteFrontierRefusal(
			{ principal, surface: 'door', door: INDEXATION_GRID_DOOR },
			{ surface: 'door', door: INDEXATION_GRID_DOOR, sectionTipo, key: 'component' },
		);
	}
	return allowed;
}

/**
 * The SQL twin of indexLocatorOf's `component_tipo`, over a breakdown row
 * `quoted`: absent key → '' (no tag component), JSON null → 'null' (String(null),
 * as the page reads it), else its text.
 */
const TAG_COMPONENT_SQL = `CASE WHEN quoted.locator_data ? 'tag_component_tipo' THEN COALESCE(quoted.locator_data->>'tag_component_tipo', 'null') ELSE '' END`;

/**
 * The tail rows whose quote the gate admits, as a bound SELECT of the tail's
 * own columns — or null when none survives. Bounded whatever the tail: one
 * statement for the DISTINCT (section, tag component) pairs (at most one row
 * per pair), the gate asked per pair, then the filter rides the caller's one
 * statement.
 */
async function quotableTail(
	tail: { sql: string; params: readonly unknown[] },
	gate: IndexationQuoteGate,
): Promise<{ sql: string; params: readonly unknown[] } | null> {
	const pairs = (await sql.unsafe(
		`SELECT DISTINCT quoted.section_tipo, ${TAG_COMPONENT_SQL} AS component_tipo FROM (${tail.sql}) AS quoted`,
		tail.params as (string | number | null)[],
	)) as { section_tipo: string; component_tipo: string }[];
	const params: unknown[] = [...tail.params];
	const allowed: string[] = [];
	for (const pair of pairs) {
		if (!(await gate(pair.section_tipo, pair.component_tipo))) continue;
		params.push(pair.section_tipo, pair.component_tipo);
		allowed.push(`($${params.length - 1}::text, $${params.length}::text)`);
	}
	if (allowed.length === 0) return null;
	return {
		sql: `SELECT quoted.* FROM (${tail.sql}) AS quoted WHERE (quoted.section_tipo, ${TAG_COMPONENT_SQL}) IN (VALUES ${allowed.join(', ')})`,
		params,
	};
}

/**
 * The page's rows whose TERM the caller may read. A branch holds terms the caller did not
 * name (gateIndexationTerms expands it unscoped); a pointer at one they may not read is a
 * withheld row, and nothing of it — nor of the term — is built. Listed terms were gated one
 * by one, so for them this drops nothing.
 */
async function rowsOfReadableTerms(
	hits: readonly InverseReferenceLocatorHit[],
	principal: Principal,
): Promise<InverseReferenceLocatorHit[]> {
	const terms = hits.map((hit) => termOfHit(hit));
	const readable = new LocatorAddressSet(await scopeInverseReferenceHits(terms, principal));
	const kept = hits.filter((_, index) => readable.has(terms[index]));
	noteWithheldRecords(
		terms.filter((at) => !readable.has(at)).map((at) => at.section_tipo),
		principal,
	);
	return kept;
}

/** The term a hit's pointer names (the question's filter admitted it: an address). */
function termOfHit(hit: IndexationHit): { section_tipo: string; section_id: number } {
	const entry = (hit.locator_data ?? {}) as { section_tipo?: unknown; section_id?: unknown };
	return { section_tipo: String(entry.section_tipo), section_id: Number(entry.section_id) };
}

/** The SQL twin of {@link rowsOfReadableTerms} over the tail, its columns kept. */
async function readableTermsTail(tail: BoundTail, principal: Principal): Promise<BoundTail> {
	const byTerm = await scopedRows(
		{
			sql: `SELECT pointer.locator_data->>'section_tipo' AS section_tipo,
				${sectionIdAddressSqlValue("pointer.locator_data->>'section_id'")} AS section_id,
				pointer.section_tipo AS owner_tipo, pointer.section_id AS owner_id,
				pointer.locator_data
			FROM (${tail.sql}) AS pointer`,
			params: tail.params,
		},
		principal,
	);
	return {
		sql: `SELECT owned.owner_tipo AS section_tipo, owned.owner_id AS section_id, owned.locator_data FROM (${byTerm.sql}) AS owned`,
		params: byTerm.params,
	};
}

/** One refusal per section with a withheld record: the log line + the request's perm.out_of_scope notice. */
function noteWithheldRecords(sectionTipos: readonly string[], principal: Principal): void {
	for (const sectionTipo of new Set(sectionTipos)) {
		noteFrontierRefusal(
			{ principal, surface: 'door', door: INDEXATION_GRID_DOOR },
			{ surface: 'door', door: INDEXATION_GRID_DOOR, sectionTipo, key: 'record' },
		);
	}
}

/** A bound SELECT over the breakdown's rows. */
type BoundTail = { sql: string; params: readonly unknown[] };

type IndexGroups = Map<string, Map<string, IndexLocator[]>>;

/**
 * The page half of the row key: every locator of the (already AUTHZ-05
 * scoped) groups whose quote the gate refuses, OR whose indexing record is
 * outside the caller's record scope (the record the fragment is quoted FROM —
 * a group's scope is its section_top's, never its rows'), is withheld,
 * COUNTED, and an emptied group leaves no husk (as scopeIndexationGroups).
 * `withheld` is this step's own count; the page's `withheld_rows` also holds the
 * rows of the groups and terms refused before it (buildGridRows). The past probe (indexationRowsPast) applies the
 * same two halves to the tail.
 */
export async function withholdUnquotableRows(
	groups: IndexGroups,
	gate: IndexationQuoteGate,
	principal: Principal,
): Promise<{ groups: IndexGroups; withheld: number }> {
	const quoted = await keepGroupRows(groups, (locators) => quotableLocators(locators, gate));
	const inScope = await rowRecordsInScope(quoted, principal);
	const scoped = await keepGroupRows(quoted, async (locators) =>
		locators.filter((locator) => inScope.has(rowRecordKey(locator))),
	);
	return { groups: scoped, withheld: groupRowCount(groups) - groupRowCount(scoped) };
}

/** The groups with each row list narrowed by `keep`; emptied groups / sections leave no husk. */
async function keepGroupRows(
	groups: IndexGroups,
	keep: (locators: IndexLocator[]) => Promise<IndexLocator[]>,
): Promise<IndexGroups> {
	const narrowed: IndexGroups = new Map();
	for (const [topTipo, byId] of groups) {
		const kept = new Map<string, IndexLocator[]>();
		for (const [topId, locators] of byId) {
			const keptLocators = await keep(locators);
			if (keptLocators.length > 0) kept.set(topId, keptLocators);
		}
		if (kept.size > 0) narrowed.set(topTipo, kept);
	}
	return narrowed;
}

function groupRowCount(groups: IndexGroups): number {
	let rows = 0;
	for (const byId of groups.values()) {
		for (const locators of byId.values()) rows += locators.length;
	}
	return rows;
}

/** The scope key of a row's OWN record (the IndexLocator's id read as its canonical int). */
const rowRecordKey = (locator: Pick<IndexLocator, 'section_tipo' | 'section_id'>) =>
	`${locator.section_tipo}|${Number(locator.section_id)}`;

/**
 * The indexing records (row owners) of `groups` inside the caller's record
 * scope — ONE batched probe per (section, chunk), the list's own predicate
 * (scopeInverseReferenceHits; a global admin is held to their own dd478 list). Every section with an
 * out-of-scope row records ONE refusal (log line + the request's
 * perm.out_of_scope notice). Only rows the quote key already admitted reach
 * here, so a refusal is never logged twice for one row.
 */
async function rowRecordsInScope(groups: IndexGroups, principal: Principal): Promise<Set<string>> {
	const rows = [...groups.values()].flatMap((byId) =>
		[...byId.values()].flat().map((locator) => ({
			section_tipo: locator.section_tipo,
			section_id: Number(locator.section_id),
		})),
	);
	const visible = new Set((await scopeInverseReferenceHits(rows, principal)).map(rowRecordKey));
	noteWithheldRecords(
		rows.filter((row) => !visible.has(rowRecordKey(row))).map((row) => row.section_tipo),
		principal,
	);
	return visible;
}

/** The locators of one group whose quote the gate admits, in order. */
async function quotableLocators(
	locators: readonly IndexLocator[],
	gate: IndexationQuoteGate,
): Promise<IndexLocator[]> {
	const kept: IndexLocator[] = [];
	for (const locator of locators) {
		if (await gate(locator.section_tipo, locator.component_tipo)) kept.push(locator);
	}
	return kept;
}

/**
 * Breakdown rows (`section_tipo, section_id, locator_data`) projected onto the
 * record their section_top GROUP is scoped as (SECTION_TOP_TIPO_SQL /
 * SECTION_TOP_ID_SQL) — the SQL half of groupBySectionTop + sectionTopGroupHits.
 * A HAND TWIN by necessity (the past probe asks a tail of unbounded length one
 * question in SQL; the page groups the hits it read in JS), so it is gated shape
 * by shape against the JS half: equal, or — only for the stored forms the
 * strict-integer rule refuses — naming no record (client_page_doors_native).
 */
export function sectionTopProjection(breakdown: { sql: string; params: readonly unknown[] }): {
	sql: string;
	params: readonly unknown[];
} {
	return {
		sql: `SELECT ${SECTION_TOP_TIPO_SQL} AS section_tipo, ${SECTION_TOP_ID_SQL} AS section_id FROM (${breakdown.sql}) AS breakdown`,
		params: breakdown.params,
	};
}

/**
 * The SQL twin of groupBySectionTop's key, over a breakdown row `breakdown`:
 * the group a hit belongs to — and is SCOPED by — is its locator's
 * section_top, else its owner.
 *
 * TIPO: present key → its text (`null` for a JSON null, as String(null) reads
 * it in indexLocatorOf), absent → the owner's section_tipo.
 * ID: absent / JSON null → the owner's section_id (`section_top_id ??
 * section_id`); present → the record it names only when it is a STRICT integer
 * (the shared canonical-id rule, concepts/section_id.ts) or an integral JSON
 * number, within the safe-integer range. Anything else names no record here,
 * where the page's Number() would read e.g. '007' as 7: the probe may then
 * MISS a visible group (a notice not owed), never claim a hidden one.
 */
const SECTION_TOP_TIPO_SQL = `CASE WHEN breakdown.locator_data ? 'section_top_tipo' THEN COALESCE(breakdown.locator_data->>'section_top_tipo', 'null') ELSE breakdown.section_tipo END`;
const SECTION_TOP_ID_SQL = `CASE
	WHEN coalesce(jsonb_typeof(breakdown.locator_data->'section_top_id'), 'null') = 'null' THEN breakdown.section_id::bigint
	WHEN jsonb_typeof(breakdown.locator_data->'section_top_id') = 'number'
		AND (breakdown.locator_data->>'section_top_id') ~ '^-?[0-9]{1,15}(\\.0+)?$' THEN trunc((breakdown.locator_data->>'section_top_id')::numeric)::bigint
	WHEN (breakdown.locator_data->>'section_top_id') ~ '^(-?[1-9][0-9]{0,14}|0)$' THEN (breakdown.locator_data->>'section_top_id')::bigint
END`;

/** One breakdown hit as the grid reads it (the matched locator rides `locator_data`). */
export type IndexationHit = { section_tipo: string; section_id: number; locator_data?: unknown };

/**
 * The sink's hits as the grid's IndexLocators, grouped by section_top (PHP
 * get_ar_section_top_tipo) — the unit the grid renders AND scopes. Its SQL
 * twin is sectionTopProjection (exported, with it, for the twin's gate).
 */
export function groupBySectionTop(
	hits: readonly IndexationHit[],
): Map<string, Map<string, IndexLocator[]>> {
	const groups = new Map<string, Map<string, IndexLocator[]>>();
	for (const hit of hits) {
		const locator = indexLocatorOf(hit);
		const topTipo = locator.section_top_tipo ?? locator.section_tipo;
		// The GROUPING key is a string by construction (a Map key, never
		// emitted) — the locators inside keep their canonical typed ids.
		const topId = String(locator.section_top_id ?? locator.section_id);
		const byId = groups.get(topTipo) ?? new Map<string, IndexLocator[]>();
		const list = byId.get(topId) ?? [];
		list.push(locator);
		byId.set(topId, list);
		groups.set(topTipo, byId);
	}
	return groups;
}

/** One sink hit → the IndexLocator the grid carries. */
function indexLocatorOf(hit: IndexationHit): IndexLocator {
	const entry = (hit.locator_data ?? {}) as Record<string, unknown>;
	const locator: IndexLocator = {
		type: typeof entry.type === 'string' ? entry.type : undefined,
		section_tipo: hit.section_tipo,
		// The DB column's own int — no re-stringify
		// (WC-2026-08-10-section-id-int-canonical).
		section_id: hit.section_id,
	};
	if (entry.tag_component_tipo !== undefined)
		locator.component_tipo = String(entry.tag_component_tipo);
	if (entry.tag_id !== undefined) locator.tag_id = String(entry.tag_id);
	// section_top_id is a record address too: canonicalize the stored form
	// rather than stringify it (external refs pass verbatim).
	if (entry.section_top_id !== undefined)
		locator.section_top_id = canonicalizeStoredSectionId(entry.section_top_id) as number | string;
	if (entry.section_top_tipo !== undefined)
		locator.section_top_tipo = String(entry.section_top_tipo);
	if (entry.from_component_tipo !== undefined) {
		locator.from_component_top_tipo = String(entry.from_component_tipo);
	}
	return locator;
}

/** A section the grid cannot show in full: its indexation_list is missing or names no row. */
function reportUnconfigured(
	severity: 'warn' | 'error',
	event: string,
	sectionTipo: string,
	what: string,
): void {
	emit({
		severity,
		subsystem: 'indexation_grid',
		event,
		fields: { section_tipo: sectionTipo, effect: `${what}: configure its indexation_list` },
	});
}

/** The grid of one page, its nested records read (and weighed) once per build. */
export function buildIndexationGrid(
	args: GridArgs,
	principal: Principal,
	report?: { withheldRows: number },
): Promise<GridCell[]> {
	return runWithRecordMemo(() => buildGridRows(args, principal, report));
}

type GridArgs = {
	/** The source term's record. */
	sectionTipo: string;
	sectionId: string | number;
	/** The component the grid opens for: which pointers it lists ({@link gridQuestion}). */
	tipo: string;
	sqo: IndexationGridSqo;
};

/** The page's rows this caller is served, grouped: term, group, quote and record all readable. */
async function servedGroups(
	hits: readonly InverseReferenceLocatorHit[],
	quoteGate: IndexationQuoteGate,
	principal: Principal,
): Promise<IndexGroups> {
	const groups = groupBySectionTop(await rowsOfReadableTerms(hits, principal));
	const authorizedGroups = await scopeIndexationGroups(groups, principal);
	noteWithheldRecords(
		sectionTopGroupHits(groups)
			.filter((top) => !authorizedGroups.get(top.section_tipo)?.has(top.key))
			.map((top) => top.section_tipo),
		principal,
	);
	return (await withholdUnquotableRows(authorizedGroups, quoteGate, principal)).groups;
}

async function buildGridRows(
	args: GridArgs,
	principal: Principal,
	/**
	 * Filled with the rows the quote key withheld (the handler names the count
	 * in the owned `withheld_rows` envelope key — never silent).
	 */
	report?: { withheldRows: number },
): Promise<GridCell[]> {
	const grid: GridCell[] = [];

	const query = await indexationSinkQuery(args);
	if (query === null) return grid;

	const limit = args.sqo.limit ?? 500;
	const offset = args.sqo.offset ?? 0;

	const hits = await findInverseReferenceLocators(query.filterLocators, {
		sectionTipos: query.sectionTipos,
		limit,
		offset,
		order: 'section_id',
	});

	// The quote key per row (WC-2026-11-10-indexation-grid-read-door).
	const quoteGate = indexationQuoteGate(principal, true);
	const scopedGroups = await servedGroups(hits, quoteGate, principal);
	// EVERY pointer of the page that is not served, whatever refused it: the total
	// counts them (countIndexationRows), so the page says them.
	let withheldRows = hits.length - groupRowCount(scopedGroups);

	const ctx: GridContext = {
		dataLang: currentDataLang(),
		applicationLang: currentApplicationLang(),
		uiLabels: await getLabels(currentApplicationLang()),
		activeTlds: new Set((await getActiveTlds()).map((tld: string) => tld.toLowerCase())),
		records: new Map(),
		defaultDdoMaps: new Map(),
		mediaUrlCache: new Map(),
		toolContexts: new Map(),
		quoteGate,
		quoteRefused: false,
		columnGate: indexationColumnGate(principal),
		servedGlyphs: {
			memo: createSvgTagPathMemo(),
			reader: readerTagLocatorAccess(principal, INDEXATION_GRID_GLYPH_DOOR),
		},
		untaggedPreviews: new Map(),
		texts: new Map(),
	};

	// Bun-native: prefetch every top record in one query per matrix table.
	const prefetchTargets: { section_tipo: string; section_id: string }[] = [];
	for (const [topTipo, byId] of scopedGroups) {
		for (const topId of byId.keys()) {
			assertEmissionScoped('indexation_grid.group', topTipo, Number(topId));
			prefetchTargets.push({ section_tipo: topTipo, section_id: topId });
		}
	}
	await prefetchGridRecords(ctx.records, prefetchTargets);

	for (const [topTipo, byId] of scopedGroups) {
		// section caption column
		const sectionNode = await getNode(topTipo);
		const sectionColor = (sectionNode?.properties as { color?: string } | null)?.color;
		const listConfig = await getIndexationListConfig(topTipo);
		if (listConfig === null) {
			reportUnconfigured('error', 'indexation_list_missing', topTipo, 'section ignored');
			continue;
		}
		const sectionGrid = cell({
			type: 'column',
			label: await termByTipo(topTipo, ctx.applicationLang),
			render_label: true,
			class_list:
				listConfig.classList !== null
					? `caption section ${topTipo} ${listConfig.classList}`
					: `caption section ${topTipo}`,
		});
		if (sectionColor !== undefined) sectionGrid.features = { color: sectionColor };

		const headDdoMap =
			listConfig.headDdoMap.length > 0
				? await processDdoMap(listConfig.headDdoMap, topTipo, ctx)
				: null;
		const rowDdoMap =
			listConfig.rowDdoMap.length > 0
				? await processDdoMap(listConfig.rowDdoMap, topTipo, ctx)
				: null;

		const sectionValues: GridCell[] = [];
		const sectionRowCounts: number[] = [];
		let groupsWithheld = 0;
		for (const [, groupLocators] of byId) {
			const rowsMaxCount: number[] = [];
			const groupValues: GridCell[] = [];

			if (headDdoMap !== null) {
				const head = await gridRowCells(ctx, headDdoMap, groupLocators[0] as IndexLocator);
				// A refused quote in a HEAD cell rendered empty; the head is no row.
				ctx.quoteRefused = false;
				const headRowCount = head.rowCounts.length > 0 ? Math.max(...head.rowCounts) : 0;
				pushWeighed(
					groupValues,
					cell({
						type: 'row',
						row_count: headRowCount,
						class_list: listConfig.headClassList,
						render_label: listConfig.headRenderLabel,
						value: head.cells as unknown[],
					}),
				);
				rowsMaxCount.push(headRowCount);
			}

			let rowsKept = 0;
			if (rowDdoMap !== null) {
				for (const locator of groupLocators) {
					ctx.quoteRefused = false;
					const row = await gridRowCells(ctx, rowDdoMap, locator);
					if (ctx.quoteRefused) {
						// The backstop refused the component this row actually quotes.
						ctx.quoteRefused = false;
						withheldRows++;
						continue;
					}
					rowsKept++;
					const rowCount = row.rowCounts.length > 0 ? Math.max(...row.rowCounts) : 0;
					rowsMaxCount.push(rowCount);
					// weighed as it enters the grid: a page of wide quotes is refused while it
					// is built, at the ceiling of every other response (RDA-028 / RDA-044)
					pushWeighed(
						groupValues,
						cell({
							type: 'row',
							row_count: rowCount,
							class_list: listConfig.rowClassList,
							render_label: listConfig.renderLabel,
							value: row.cells as unknown[],
						}),
					);
				}
				// Every row withheld: no husk group (its head would quote nothing).
				if (rowsKept === 0) {
					groupsWithheld++;
					continue;
				}
			} else {
				reportUnconfigured('warn', 'row_ddo_map_missing', topTipo, 'no rows shown');
			}
			sectionValues.push(...groupValues);
			sectionRowCounts.push(rowsMaxCount.reduce((a, b) => a + b, 0));
		}
		// Every group withheld: no husk section caption either.
		if (groupsWithheld === byId.size) continue;

		sectionGrid.value = sectionValues as unknown[];
		grid.push(
			cell({
				type: 'row',
				row_count: sectionRowCounts.reduce((a, b) => a + b, 0),
				value: [sectionGrid] as unknown[],
			}),
		);
	}

	if (report !== undefined) report.withheldRows = withheldRows;
	return grid;
}

/** For indexation_grid_text_prepared_native: what a cell quotes. */
export const __test = { quotedFragment };

/**
 * Time Machine read — SQO mode 'tm' (PHP search_tm + tm_record +
 * section::get_tm_context). Lists a record's change history from
 * matrix_time_machine (flat columns, NOT the jsonb matrix shape) as the
 * standard read wire contract: a dd15 sections envelope whose entries carry
 * matrix_id/timestamp/caller/user facts, plus per-row component items.
 *
 * ONE PIPELINE (WC-2026-08-14-tm-cells-obey-list-emit-policy). This module owns
 * ROW ACQUISITION — the WHERE, the ORDER, the count, the envelope — and nothing
 * else. Every CELL is emitted by the shared `emitDdoData` in LIST mode over the
 * virtual dd15 record that `tm_record.ts` materializes per row, so the dd15 meta
 * columns and the caller section's own columns render through exactly the same
 * component emit hooks as they do in a section's own list: text_area truncation
 * and tag resolution, `fallback_value`, original-language forcing, the portal
 * subdatum. There is no second cell policy here any more; the flat columns are
 * transformed into component-shaped values ONCE, in `buildTmSectionRecord`.
 *
 * The only cell knowledge left in this file is `TM_CELL_DECORATORS` (the rsc329
 * note-navigation keys, which are not properties of any value) and the
 * superuser display name — both named, both small, both enumerable.
 *
 * FILTERS: filter_by_locators (the inspector/tool record-history cases —
 * section_tipo/section_id columns, optional tipo/lang narrowing) or the
 * deleted-records clause (`column_name: 'tipo'`), and the conformed sqo.filter
 * columns (the _tm builder twins) beside either, or alone. Any other
 * `column_name` clause is refused. ORDER: the TM id column only (PHP default).
 *
 * PERMISSIONS: the dispatch read gates apply per SQO target (the CALLER
 * section, level >= 1). dd15's own columns resolve through the ordinary per-ddo
 * authz loop, floored by the §7.4 `time_machine_list` grant on the caller
 * section (WC-2026-08-14-tm-permission-floor); the unscoped browse is
 * global-admin only. The §7.4 grant IS the record scope of a non-admin's
 * history (owner decision 2026-10-22, WC-2026-10-22-tm-scope-whole-request):
 * the rows are the record's changes, so the projects filter does not confine
 * them — the TM tool's own rule. Only the per-(section, component) column check
 * narrows what a grant holder reads.
 */

import { config } from '../../config/config.ts';
import { isLangSlicedKey, isLangSlicedModel, keyLaneLaw } from '../components/registry.ts';
import type { EmitRow } from '../concepts/emit_row.ts';
import type { GoverningDdo } from '../concepts/governing_ddo.ts';
import { compareLocators, type StoredSectionId } from '../concepts/locator.ts';
import type { Rqo } from '../concepts/rqo.ts';
import { type Sqo, tmRecordListClause } from '../concepts/sqo.ts';
import { MATRIX_JSONB_COLUMNS, type MatrixJsonbColumn, type MatrixRecord } from '../db/matrix.ts';
import { sql } from '../db/postgres.ts';
import {
	ensureTmHistoryReady,
	tmHiddenPredicate,
	withTmEpoch,
	withTmHistory,
} from '../db/record_generation.ts';
import type { TimeMachineRow } from '../db/time_machine.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { resolveDataTipo } from '../ontology/alias.ts';
import { createDataCache } from '../ontology/cache_factory.ts';
import { termByTipo } from '../ontology/labels.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getTranslatableByTipo,
	hasLangVersions,
	savesInRequestLang,
	tipoBelongsToSection,
} from '../ontology/resolver.ts';
import { resolveDataframeSlotTipos, splitComposed } from '../relations/dataframe_slots.ts';
import type { ElementNode, ElementNodeRegistry } from '../relations/element_registry.ts';
import { NOLAN } from '../relations/main_lanes.ts';
import { fitsInt4Id } from '../search/int4_id.ts';
import { currentTimeMachineScopeSection } from '../section/list_definitions/tm_scope_context.ts';
import type {
	EmitDdo,
	EmitRowContext,
	SectionReadSource,
	SectionRow,
} from '../section/read_source.ts';
import { loadRecordCached } from '../section/record_loader.ts';
import { injectComponentData } from '../section_record/index.ts';
import { currentSectionDataGeneration, memoizeDataReadAt } from '../section_record/save_event.ts';
import { ddoIsAuthorized, type Principal, SUPERUSER_ID } from '../security/permissions.ts';
import { noteScopeConsulted } from '../security/scope_ledger.ts';
import { readLaneValueAt } from '../tm_record/lane_state.ts';
import { MALFORMED_RELATION_VALUE_ERROR } from '../tm_record/relation_snapshot_shape.ts';
import {
	buildTmSectionRecordWithRefusal,
	TM_COLUMN_BULK_PROCESS_ID as TIPO_BULK_PROCESS,
	TM_COLUMN_TIPO as TIPO_COMPONENT,
	TM_COLUMN_DATA as TIPO_DATA,
	TM_COLUMN_MATRIX_ID as TIPO_MATRIX_ID,
	TM_NOTES_TEXT as TIPO_NOTES,
	TM_COLUMN_SECTION_ID as TIPO_SECTION_ID,
	TM_COLUMN_SECTION_TIPO as TIPO_SECTION_TIPO,
	TM_COLUMN_TIMESTAMP as TIPO_TIMESTAMP,
	TM_COLUMN_USER_ID as TIPO_USER,
	TM_NOTES_SECTION_TIPO,
	type TmRecordRefusal,
} from '../tm_record/tm_record.ts';
import { EmissionContext } from './component_data.ts';
import { chargeHydration, estimatedJsonBytes } from './emission_budget.ts';
import { currentDataLang } from './request_lang.ts';
import type { ContextConfigSource, StructureContextEntry } from './structure_context.ts';
import {
	assertNoTmReferencedBy,
	assertTmColumnClauses,
	comparesTmValue,
	conformTmFilter,
	type ParamSink,
	secretFreeSnapshotValue,
} from './tm_filter.ts';

/** TM virtual section + the users section (the rest come from tm_record.ts). */
const TM_SECTION_TIPO = 'dd15';

/** The two properties that ADDRESS a record — the locator pair, nothing else. */
const LOCATOR_ADDRESS_PROPERTIES = ['section_tipo', 'section_id'] as const;

/**
 * dd15 list-column tipo → the matrix_time_machine FLAT COLUMN its header-click
 * sorts by. dd15's columns ARE the table's own columns, so each maps 1:1 (PHP
 * search_tm orders over the same columns); the raw 'id'/'section_id'
 * pseudo-columns are the service defaults and pass through. A tipo that is not
 * here is uncovered scope and throws loudly in queryTmRows.
 *
 * (!) THIS MAP IS dd15-ONLY. In an ORDINARY section the record's id IS
 * `section_id`, and order_path.ts encodes that for every component_section_id
 * column — untouched by this map. dd15 is the exception: its rows have their own
 * PK (`id`, surfaced as matrix_id), so it has TWO id-ish columns that must not
 * be conflated —
 *   dd1573 "Id"         → `id`          the TM ROW's own id
 *   dd1212 "Section id" → `section_id`  the CALLER record's id (lg-spa term is
 *                                       literally "section_id")
 * dd1573 was absent here while tm_filter already resolved it to `id`, so the Id
 * column could be FILTERED but not SORTED — its header click fell through to the
 * uncovered-scope throw, leaving dd1212 as the only id-ish column that sorted.
 * Exported so tm_sort_policy.test.ts can pin the pair without a DB round-trip.
 */
export const TM_ORDER_COLUMN: Readonly<Record<string, string>> = {
	id: 'id',
	// The client's built-in leading "Id" column sends the `section_id`
	// PSEUDO-column — its descriptor means "the record's OWN id", not the literal
	// column name (view_default_list_section.rebuild_columns_map: `tipo:
	// 'section_id' // used to sort only`, path component_tipo 'section_id'). In an
	// ordinary section those coincide. In dd15 they DO NOT: the envelope addresses
	// each snapshot by the TM row PK (`section_id: row.id`, tmReadSource.getRows),
	// so the Id box DISPLAYS `id` — mapping its sort to the `section_id` column
	// made the column sort by something it does not show (the caller record's id),
	// which is why clicking Id returned 61468923, 4, 38, 28, … . Resolve the
	// pseudo-column to what dd15 actually displays: `id`.
	section_id: 'id',
	[TIPO_MATRIX_ID]: 'id', // dd1573 Id — the PK, the cheapest sort on the table
	// dd1212 is the CALLER record's id — a real, separate column, shown in its own
	// "Section id" column. It keeps ordering by `section_id`.
	[TIPO_SECTION_ID]: 'section_id', // dd1212 Section id — the caller record's id
	[TIPO_SECTION_TIPO]: 'section_tipo', // dd1772 Section tipo
	[TIPO_TIMESTAMP]: 'timestamp', // dd559 When
	[TIPO_COMPONENT]: 'tipo', // dd577 What (section tipo)
	[TIPO_USER]: 'user_id', // dd578 Who
	[TIPO_BULK_PROCESS]: 'bulk_process_id', // dd1371 Process
	[TIPO_DATA]: 'data', // dd1574 record snapshot (jsonb — total-ordered by PG)
};

/**
 * Bare-browse COUNT(*) cache (see tmReadSource.count). Data-event wired: ANY
 * record save/delete may append TM rows, so any section write clears it; the
 * TTL stamp bounds staleness against out-of-band (non-engine) inserts.
 */
const tmBareCountCache = createDataCache<string, { value: number; at: number }>((cache) =>
	cache.clear(),
);
const USERS_SECTION_TIPO = 'dd128';

// The dd128 component shown as the dd578 username SUBDATUM is no longer resolved
// here. It used to be read by hand off dd578's `source.request_config[0].show
// .ddo_map[0].tipo` because the cell was hand-built; hardcoding it as 'dd132' had
// previously reddened three TM gates when the shared ontology moved the ddo to
// dd452 (S2-43 channel 2). The generic portal emission reads that same
// request_config, so the ontology is once again the only place the answer lives.

/**
 * The row shape this reader selects (a superset of the shared TimeMachineRow:
 * it also pulls the record-level snapshot `data` for the list view). The fields
 * consumed by buildTmSectionRecord are exactly TimeMachineRow's.
 */
interface TmRow {
	id: number;
	section_id: number;
	section_tipo: string;
	tipo: string;
	lang: string;
	timestamp: string;
	user_id: number;
	bulk_process_id: number | null;
	/** The record-level snapshot (a full matrix-record jsonb) for the list view. */
	data: Record<string, unknown> | null;
}

/**
 * THE HISTORY OF ONE LANGUAGE of a main (two lanes — relations/main_lanes.ts,
 * WC-2026-09-27-bulk-revert-undo-log addendum "two lanes"): a main records its
 * frames (and its lg-nolan value) in the shared lg-nolan lane, so its timeline
 * in language X is the rows of lane X AND of lane lg-nolan —
 * `lang IN (X, 'lg-nolan')` — for EVERY locator. No slot lookup decides it:
 * the writer files an lg-nolan frame row for any slot holding the main's
 * frames, a declared one or an undeclared live one (dataframe_slots.ts
 * readMainSlots), and a main with no frame lane simply has no lg-nolan row of
 * it to add. An UNSLICED main never reaches this clause: its one lane is every
 * row whatever the tag (timelineScope drops the lang).
 */
function laneClause(param: string): string {
	return `lang IN (${param}, 'lg-nolan')`;
}

/**
 * THE TIMELINE OF A TRANSLITERABLE MAIN (`with_lang_versions`, e.g. rsc85 in
 * rsc197; and a non-translatable component_iri — every main whose saves keep
 * the request lang without being translatable, resolver.ts
 * savesInRequestLang): the tool asks for it in `lg-nolan` (its context lang),
 * but its versions live in their language lanes (Augustus lg-nolan, Αύγουστος
 * lg-ell). Such a locator is read in the request's DATA language — lang IN
 * (data lang, 'lg-nolan'): the base, the frames and the version of the
 * language the curator works in. An alias is read under its target (underDataTipo).
 * A COPY of the scope; the caller's SQO is
 * never mutated.
 */
async function timelineScope(sqo: Record<string, unknown>): Promise<Record<string, unknown>> {
	if (!Array.isArray(sqo.filter_by_locators)) return sqo;
	const dataLang = currentDataLang();
	const locators: unknown[] = [];
	for (const named of sqo.filter_by_locators as Record<string, unknown>[]) {
		const locator = await underDataTipo(named);
		if (await isUnslicedMainLocator(locator)) {
			locators.push(withoutLang(locator));
		} else {
			locators.push((await readsInDataLang(locator)) ? { ...locator, lang: dataLang } : locator);
		}
	}
	return { ...sqo, filter_by_locators: locators };
}

/**
 * The locator under the tipo its history is recorded under: a save through a
 * component_alias audits the TARGET (WC-020), so the alias's own tipo matches no row
 * and its timeline listed empty (RDA-218).
 */
async function underDataTipo(locator: Record<string, unknown>): Promise<Record<string, unknown>> {
	const { tipo } = locator;
	if (typeof tipo !== 'string' || tipo === '') return locator;
	const dataTipo = await resolveDataTipo(tipo);
	return dataTipo === tipo ? locator : { ...locator, tipo: dataTipo };
}

/**
 * Whether a locator names a main whose data is NOT lang-sliced (every relation
 * model, decision 2026-09-29): its history is ONE lane whatever the row tag —
 * a PHP save of a relation flagged translatable was tagged with the data lang
 * and held the WHOLE value, exactly like an lg-nolan row (readRowLaneState
 * reads it so) — so every language's timeline lists ALL its rows: no lang
 * clause at all.
 */
async function isUnslicedMainLocator(locator: Record<string, unknown>): Promise<boolean> {
	const { tipo, lang } = locator;
	if (typeof lang !== 'string' || lang === '' || typeof tipo !== 'string' || tipo === '')
		return false;
	return isUnslicedMain(tipo);
}

/** A main whose key is not lang-sliced (registry.ts isLangSlicedKey): its history is ONE lane, whatever tag or request lang. */
async function isUnslicedMain(tipo: string): Promise<boolean> {
	const model = await getModelByTipo(tipo);
	if (model === null || !isMainValueModel(model)) return false;
	return !isLangSlicedKey(model, await getTranslatableByTipo(tipo));
}

/** A copy of a locator without its lang (the caller's SQO is never mutated). */
function withoutLang(locator: Record<string, unknown>): Record<string, unknown> {
	const { lang: _lang, ...rest } = locator;
	return rest;
}

/**
 * Whether a locator asks, in lg-nolan, for a non-translatable LANG-SLICED main
 * that keeps language versions (an unsliced main's one lane is lg-nolan).
 */
async function readsInDataLang(locator: Record<string, unknown>): Promise<boolean> {
	const { tipo, lang } = locator;
	if (lang !== 'lg-nolan' || typeof tipo !== 'string' || tipo === '') return false;
	if (await getTranslatableByTipo(tipo)) return false;
	return keepsLangVersions(tipo);
}

/** A LANG-SLICED main whose saves keep the request lang (resolver.ts savesInRequestLang). */
async function keepsLangVersions(tipo: string): Promise<boolean> {
	const model = await getModelByTipo(tipo);
	return model !== null && isLangSlicedModel(model) && (await savesInRequestLang(tipo, model));
}

/**
 * THE DELETED-RECORDS LIST (T2 O16-02, FYI-4 owner 2026-11-19;
 * WC-2026-11-22-tm-recover-consumes-deleted-listing): of a section's
 * whole-record snapshot rows (tipo = section_tipo — a delete's snapshot, a
 * recover's or an archive restore's own row), offer ONLY a record's LATEST
 * visible one, and only while the record is NOT LIVE — a DELETE nothing has
 * superseded. A recovered record leaves the list (its recover row supersedes
 * the delete, and it lives); deleted again, it is listed once, by its newest
 * snapshot. NOTHING is deleted: every snapshot stays history, readable by id and
 * through the record's own history (v6 marked the row `recovered`; frozen v7
 * deleted it — this is v6's visible outcome with no state column).
 *
 * Uncorrelated with the OUTER row (the WHERE is spliced under two aliases — the
 * page query's `tm`, and the unaliased count / late-page / barrier selects): the
 * outer `id` is matched against the per-record latest ids, computed over the
 * scratch alias `w` under the same history narrowing, and the live probe rides
 * the HAVING of that grouping. `table` null (the tipo is no section) → no live
 * probe: nothing can be live there.
 */
function deletedListPredicate(param: string, table: string | null): string {
	const live =
		table === null
			? ''
			: ` HAVING NOT EXISTS (SELECT 1 FROM "${table}" r
			                      WHERE r.section_tipo = w.section_tipo AND r.section_id = w.section_id)`;
	return `id IN (SELECT max(w.id) FROM matrix_time_machine w
	               WHERE ${withTmHistory(`w.tipo = ${param}`, 'w')}
	               GROUP BY w.section_tipo, w.section_id${live})`;
}

/**
 * The id of the record's NEWEST visible whole-record Time Machine row in its current
 * generation, or null when it holds none. For a record that is not live it is the state
 * the record had when it was deleted — the row the deleted-records list offers
 * ({@link deletedListPredicate}).
 */
export async function newestWholeRecordRowId(
	sectionTipo: string,
	sectionId: number,
): Promise<number | null> {
	await ensureTmHistoryReady();
	const rows = (await sql.unsafe(
		`SELECT max(id) AS id FROM matrix_time_machine
		  WHERE ${withTmHistory('section_tipo = $1 AND section_id = $2 AND tipo = $1')}`,
		[sectionTipo, sectionId],
	)) as { id: number | string | null }[];
	const id = rows[0]?.id ?? null;
	return id === null ? null : Number(id);
}

/** The WHERE of a TM query, its bound values, and which surface it is. */
interface TmWhere {
	whereSql: string;
	params: unknown[];
	/** The deleted-records list: its rows carry a full-record snapshot whose component columns are the display. */
	isRecordList: boolean;
	/** The where carries a RANGE predicate — see ParamSink.rangePredicate and the
	 * PLANNER BARRIER note in queryTmRows. Only the conformed component filter can
	 * produce one; locator and tipo scopes are pure equality. */
	rangeFilter: boolean;
}

/** One pinned address (`filter_by_locators`): a record, or one component of it, in one lane. */
function locatorClause(locator: Record<string, unknown>, params: unknown[]): string {
	const bind = (value: unknown): string => `$${params.push(value)}`;
	const clauses = [`section_tipo = ${bind(String(locator.section_tipo ?? ''))}`];
	// The int4 law (RCX-180): a pin the int4 column cannot hold matches NO
	// row - never a cast (22P02/22003 aborted the read as a 500).
	const pinned = Number(locator.section_id ?? 0);
	clauses.push(fitsInt4Id(pinned) ? `section_id = ${bind(pinned)}` : 'false');
	if (typeof locator.tipo === 'string' && locator.tipo !== '') {
		clauses.push(`tipo = ${bind(locator.tipo)}`);
	}
	if (typeof locator.lang === 'string' && locator.lang !== '') {
		clauses.push(laneClause(bind(locator.lang)));
	}
	return `(${clauses.join(' AND ')})`;
}

/**
 * Build the WHERE for a TM query: its SCOPE, and the component conditions of
 * `sqo.filter` ANDed to it (RDA-661 — a scoped read dropped them). The scope is
 * `filter_by_locators` → per-component history (OR of locator groups); else the
 * record-list clause (tmRecordListClause) → the record-snapshot LIST (WHERE tipo = q,
 * matching PHP, narrowed to the deleted records — deletedListPredicate). A
 * `column_name` clause neither of them reads is refused (assertTmColumnClauses).
 *
 * NO scope at all — a bare dd15 list (`section_tipo:['dd15']`, no
 * filter_by_locators, no tipo filter), which the client sends when the Time
 * Machine section is opened directly — matches PHP `search_tm` whose
 * build_main_where() is intentionally EMPTY: it returns ALL matrix_time_machine
 * rows (newest-first, paginated), NOT an error and NOT empty. So the where is
 * `true` and it renders as the who/when/where/what history (isRecordList=false).
 */
async function buildTmWhere(sqo: Record<string, unknown>): Promise<TmWhere> {
	assertNoTmReferencedBy(sqo.filter);
	const sink: ParamSink = { params: [] };
	const locators = filterLocatorsOf(sqo);
	const recordList = locators.length > 0 ? null : tmRecordListClause(sqo.filter);
	assertTmColumnClauses(sqo.filter, recordList);
	const clauses: string[] = [];
	if (locators.length > 0) {
		const groups = locators.map((locator) => locatorClause(locator, sink.params));
		clauses.push(`(${groups.join(' OR ')})`);
	}
	if (recordList !== null) {
		const param = `$${sink.params.push(recordList.q)}`;
		const table = await getMatrixTableFromTipo(recordList.q);
		clauses.push(`tipo = ${param} AND ${deletedListPredicate(param, table)}`);
	}
	const componentSql = conformTmFilter(sqo.filter, sink) ?? '';
	// bracketed: a filter that is one bare leaf may be an OR, and must not leave the scope
	if (componentSql !== '') clauses.push(`(${componentSql})`);
	return {
		whereSql: clauses.join(' AND ') || 'true',
		params: sink.params,
		isRecordList: recordList !== null,
		rangeFilter: sink.rangePredicate === true,
	};
}

/**
 * The ORDER BY clause for the plain TM page query, TABLE-QUALIFIED ALWAYS.
 *
 * The select list aliases `timestamp::text AS timestamp`, and in SQL a BARE
 * `ORDER BY timestamp` binds to the OUTPUT COLUMN, not the table column — so the
 * sort silently became "order by this computed text expression", which no index
 * can serve. The planner's only option was a parallel seq scan + top-N sort of
 * all 50.5M rows: the When header click measured 17 863 ms (19 583 ms live).
 * Qualifying as `tm."timestamp"` binds to the COLUMN, and the (timestamp, id
 * DESC) index serves it at 0.359 ms — the SAME rows in the same order, because
 * text and timestamp ordering coincide here (PG renders ISO with trimmed
 * trailing zeros, so fraction digits compare lexicographically exactly as they
 * compare numerically; verified identical over the first 2000 rows despite
 * 49.6M rows carrying fractional seconds).
 *
 * `timestamp` is the ONLY aliased field in that select — id/tipo/data/section_id
 * are emitted unaliased — which is why only the When sort was affected. Every
 * column is qualified anyway so a future alias cannot reintroduce this silently.
 * Extracted + exported so tm_sort_policy.test.ts can pin the qualification.
 */
export function buildTmOrderSql(orderColumn: string, direction: 'ASC' | 'DESC'): string {
	// The Value sort never ranks a secret snapshot (RCY-025 — a jsonb sort over
	// stored hashes is a comparison oracle): such rows sort as NULL, LAST in both
	// directions (PostgreSQL puts NULLs FIRST on DESC, the TM default).
	const col =
		orderColumn === 'data'
			? `${secretFreeSnapshotValue('tm')} ${direction} NULLS LAST`
			: `tm."${orderColumn}" ${direction}`;
	// Stable ORDER BY: the non-unique sort columns (bulk saves share a timestamp,
	// bulk_process_id, section_tipo, …) get the PK `id` as tiebreaker so OFFSET
	// pages don't shuffle under ties. 'id'/'section_id' keep their exact prior
	// single-column SQL (section_id's tie behaviour is byte-gated — don't perturb).
	return orderColumn === 'id' || orderColumn === 'section_id'
		? col
		: `${col}, tm."id" ${direction}`;
}

export interface TmReadData {
	data: Record<string, unknown>[];
	/** Ledger of requested ddos this reader does not model. */
	unhandled: string[];
	/**
	 * The element nodes the emission resolved — every per-row fork shares this
	 * one registry (relations/element_registry.ts), so the context serialiser
	 * and the notices see the whole read. Absent on an answer that emitted
	 * nothing.
	 */
	nodes?: ElementNodeRegistry;
}

/**
 * The SUPERUSER display name in a history Who column (PHP
 * component_input_text::get_list_value, the 'tm' branch).
 *
 * The superuser row (-1) typically stores no display name, so the generic portal
 * emission resolves an empty username slice and the Who column renders blank —
 * on installs where most history was written by root, that is most of the
 * column. PHP hard-resolves it to 'Root'; this keeps that, applied to whichever
 * nested subdatum item the portal emitted rather than to a hand-built cell.
 *
 * Kept as an explicit named step (not folded into a component hook): it is a
 * property of the USERS section's superuser row, not of any component model.
 */
function applySuperuserDisplayName(slice: Record<string, unknown>[], userId: number): void {
	if (Number(userId) !== SUPERUSER_ID) return;
	// The item is ADDRESSED by a locator pair, so it is compared as one: the
	// locator law owns section_id equality (loose-numeric — a stored '-1' matches
	// -1, which an inline === would miss), and S2-04/DEC-21 forbids re-deriving
	// that rule inline anywhere but concepts/locator.ts.
	const superuserLocator = { section_tipo: USERS_SECTION_TIPO, section_id: SUPERUSER_ID };
	for (const item of slice) {
		if (!compareLocators(item as never, superuserLocator as never, LOCATOR_ADDRESS_PROPERTIES)) {
			continue;
		}
		const entries = item.entries;
		const empty =
			entries === null ||
			entries === undefined ||
			(Array.isArray(entries) &&
				(entries.length === 0 ||
					entries.every(
						(entry) =>
							entry === null ||
							typeof entry !== 'object' ||
							(entry as { value?: unknown }).value === undefined ||
							(entry as { value?: unknown }).value === '',
					)));
		if (empty) item.entries = [{ value: 'Root', lang: 'lg-nolan' }];
	}
}

/** The TM row-plus that a SectionRow carries in `raw` for emitTmRow. */
interface TmRawRow {
	row: TmRow;
	isRecordList: boolean;
}

/**
 * COUNT(*) for a TM where-shape, with the bare-browse cache. The BARE browse (no
 * scope, whereSql 'true') is a full-table COUNT(*) on the append-only TM table —
 * the only expensive count surface (the scoped ones are index-served). Serve it
 * from the data-event cache: every save this engine performs clears it (saves are
 * exactly when TM grows), with TM_COUNT_CACHE_TTL_MS as the freshness backstop for
 * out-of-band inserts. 0 disables (exact every time — the parity-environment
 * setting). Shared by the count surface (tmReadSource.count) AND the deep-page
 * ORDER-FLIP in queryTmRows, which needs the row total to fetch a far page from
 * the opposite end.
 */
async function tmCount(whereSql: string, params: unknown[]): Promise<number> {
	const generation = currentSectionDataGeneration(); // before the first await (RCX-271 class)
	await ensureTmHistoryReady();
	const ttl = config.ops.tmCountCacheTtlMs;
	const bare = whereSql === 'true';
	if (bare && ttl > 0) {
		const hit = tmBareCountCache.get('bare');
		if (hit !== undefined && Date.now() - hit.at < ttl) return hit.value;
	}
	const rows = (await sql.unsafe(tmHistoryCountSql(whereSql), params)) as { c: number }[];
	const value = Number(rows[0]?.c ?? 0);
	if (bare && ttl > 0) {
		memoizeDataReadAt(tmBareCountCache, 'bare', { value, at: Date.now() }, generation);
	}
	return value;
}

/**
 * The VISIBLE-history COUNT of a TM where-shape, as TOTAL − HIDDEN in ONE
 * statement (one snapshot, so the two halves can never disagree about a
 * concurrent insert).
 *
 * WHY NOT ONE COUNT UNDER withTmHistory. `tm_role` is in no full index, so
 * the `tm_role IS NULL` half forces the count onto the heap: the bare dd15 count
 * measured 15,020 ms (Parallel Seq Scan + Nested Loop Anti Join) against
 * 3,072 ms index-only before the column existed (29.45M rows, dedalo_mib_v7,
 * TM count TTL 0 = every list open pays it). Here the TOTAL keeps the
 * epoch-narrowed index-only count it always had, and the HIDDEN half
 * (`tm_role IS NOT NULL`) is index-only on the partial
 * matrix_time_machine_tm_role_hidden_idx (migration 0011), which holds only the
 * undo-log rows. Exact: every row is either visible (NULL) or hidden, and both
 * halves carry the same scope and epoch. Plan shape pinned by
 * tm_count_index_only_plan_native.
 *
 * EXPORTED for that gate, which EXPLAINs the exact emitted statement.
 */
export function tmHistoryCountSql(whereSql: string): string {
	return `SELECT ((SELECT COUNT(*) FROM matrix_time_machine WHERE ${withTmEpoch(whereSql)})
	              - (SELECT COUNT(*) FROM matrix_time_machine
	                  WHERE ${withTmEpoch(whereSql)} AND ${tmHiddenPredicate()}))::int AS c`;
}

/**
 * THE ROW BACKSTOP: inside a Time Machine read scope opened for section S (the
 * §7.4 gate admitted S), the SQO this WHERE is built from must address S and
 * only S. The gate and the scope judge the SQO the client SENT; anything that
 * rewrites it later (the session read-back, a future server-side merge) could
 * otherwise point the WHERE at another section's history — or at the bare
 * browse — under S's admission. Principal-agnostic and fail-closed: a mismatch
 * is refused (`perm.denied`), never narrowed. An unscoped open (bare browse,
 * mixed pins) is already admin-only at the gate and the floor; no open at all
 * is a direct server caller (no request principal to judge).
 * WC-2026-10-22-tm-scope-whole-request (review r1 addendum).
 */
async function assertTmWhereInOpenedScope(sqo: Record<string, unknown>): Promise<void> {
	// The §7.4 grant IS a TM read's record scope (owner decision 2026-10-22):
	// every TM row/count read passes here, so this is where the read door's
	// "scope consulted" ledger mark belongs (record_scope_doors, RCX W2).
	noteScopeConsulted();
	const opened = currentTimeMachineScopeSection();
	if (opened === undefined) return;
	const { resolveTimeMachineScopeSection } = await import(
		'../section/list_definitions/time_machine_list.ts'
	);
	const addressed = resolveTimeMachineScopeSection(sqo);
	if (!addressed.mixed && addressed.sectionTipo === opened) return;
	throw new DedaloError('perm.denied', {
		message: 'Time machine read addresses a section other than the one its access was granted for',
		coordinates: { section_tipo: opened },
	});
}

/**
 * The flat column a dd15 order path names. dd15's list columns ARE
 * matrix_time_machine's own flat columns, so a header-click sort maps 1:1 to a
 * real column (PHP search_tm orders over the same columns); the raw 'id'
 * (service default) and 'section_id' pseudo-columns pass through. Read by OWN
 * key only (RCZ-095): an inherited key ('constructor', 'toString',
 * '__proto__') is no column — read off the plain map it was a function that
 * slipped past the refusal into the SQL as a 42703 (a 500). An unmapped tipo is
 * uncovered scope and throws loudly. Exported for tm_sort_policy.test.ts.
 */
export function tmOrderColumnOf(orderCol: unknown): string {
	const key = String(orderCol);
	if (Object.hasOwn(TM_ORDER_COLUMN, key)) return TM_ORDER_COLUMN[key] as string;
	throw new DedaloError('engine.uncovered_scope', {
		message: `TM read: order by '${key}' is uncovered scope`,
		coordinates: { order_column: key },
	});
}

/** The flat columns a TM row sorts by, for a path step that names its `column`. */
const TM_ORDER_FLAT_COLUMNS: ReadonlySet<unknown> = new Set(Object.values(TM_ORDER_COLUMN));

/**
 * The flat column ONE order entry names: its only path step's `component_tipo` (a dd15
 * column, or the `id` / `section_id` pseudo-columns — both the TM row's own id, as the
 * list shows it), else its `column`, the exact table column (`section_id` there is the
 * snapshotted record's id) — the record search's convention (sql_assembler.ts).
 */
function tmOrderColumnOfEntry(entry: unknown): string {
	const { path } = (entry ?? {}) as { path?: unknown };
	const steps = Array.isArray(path) ? path : [];
	const step = (steps[0] ?? {}) as { component_tipo?: unknown; column?: unknown };
	if (steps.length === 1 && step.component_tipo !== undefined) {
		return tmOrderColumnOf(step.component_tipo);
	}
	if (steps.length === 1 && TM_ORDER_FLAT_COLUMNS.has(step.column)) return String(step.column);
	refuseTmOrder('An order entry on the Time Machine needs a path of one step that names a column');
}

function refuseTmOrder(publicMessage: string): never {
	throw new DedaloError('search.invalid_sqo', {
		message: `TM read: ${publicMessage}`,
		publicMessage,
	});
}

/**
 * The flat column a TM read is asked to sort by, `id` when it asks none. ORDERED AS
 * ASKED OR REFUSED (as the record search, RDA-232): every entry is read, and a TM page
 * has ONE sort key — another one is refused unless it could change nothing (a repeat, or
 * anything after `id`, which is unique).
 */
function tmOrderColumnAsked(order: readonly unknown[]): string {
	const [first = 'id', ...rest] = order.map(tmOrderColumnOfEntry);
	if (first !== 'id' && rest.some((column) => column !== first)) {
		refuseTmOrder('The Time Machine sorts by one column');
	}
	return first;
}

/**
 * The ORDER a TM page query runs: the column the client asks
 * ({@link tmOrderColumnAsked}) — unless it is the Value (dd1574) sort
 * and the reader may not compare every value it would rank
 * ({@link tmValueOrderAdmitted}), when it falls back to the `id` default.
 */
async function resolveTmOrder(
	sqo: Record<string, unknown>,
	principal: Principal | undefined,
): Promise<{ orderColumn: string; direction: 'ASC' | 'DESC' }> {
	const order = Array.isArray(sqo.order) ? (sqo.order as Record<string, unknown>[]) : [];
	const direction = String(order[0]?.direction ?? 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
	const orderColumn = tmOrderColumnAsked(order);
	if (orderColumn !== 'data' || (await tmValueOrderAdmitted(sqo, principal))) {
		return { orderColumn, direction };
	}
	return { orderColumn: 'id', direction };
}

/**
 * THE SEC-1 ORDER LAW ON THE TIME MACHINE (RCZ-025). The Value (dd1574) sort
 * ranks each row's raw snapshot — the value of the ONE component it recorded,
 * or every component of a whole-record row. Ranking rows whose value the reader
 * may not read is a comparison oracle: the position of a withheld row against
 * the reader's own probe saves recovers the value the cell withholds
 * (withholdUnreadableRawValue). So, exactly as the search assembler's
 * rootOrderStepAllowed drops an order entry it cannot apply to EVERY row
 * (search/conform.ts), a non-admin's Value sort is honoured only when every row
 * it can rank is readable: every locator names one component the reader holds
 * ≥ 1 on its pair (canReadTimeMachineValue). A locator without a component, or
 * naming the section itself, reaches whole-record snapshots (every component
 * of the record, including ones no longer in the ontology) — and so does the
 * record-snapshot list — so those never rank for a non-admin. A refusal drops
 * the order to the `id` default (rows and count unchanged) and is loud
 * (noteFrontierRefusal → the perm.out_of_scope notice). No principal (an
 * internal resolution) and a global admin are unconditioned.
 */
async function tmValueOrderAdmitted(
	sqo: Record<string, unknown>,
	principal: Principal | undefined,
): Promise<boolean> {
	if (principal === undefined || (await everyValueReadable(sqo, principal))) return true;
	await noteValueOrderRefusal(principal);
	return false;
}

/** Whether the read can only reach rows whose recorded value `principal` may read. */
async function everyValueReadable(
	sqo: Record<string, unknown>,
	principal: Principal,
): Promise<boolean> {
	if (principal.isGlobalAdmin) return true;
	const locators = filterLocatorsOf(sqo);
	return locators.length > 0 && (await everyLocatorValueReadable(locators, principal));
}

/**
 * The same law on the Value FILTER, now that a scoped read applies it (RDA-661): a match on
 * a value the reader may not read tells what the cell withholds. Refused, never dropped.
 */
async function assertValueFilterAdmitted(
	sqo: Record<string, unknown>,
	principal: Principal | undefined,
): Promise<void> {
	if (principal === undefined || !comparesTmValue(sqo.filter)) return;
	if (await everyValueReadable(sqo, principal)) return;
	throw new DedaloError('perm.denied', {
		message:
			'Time machine search: the Value column may be searched only where every row is readable',
		coordinates: { tipo: TIPO_DATA },
	});
}

/** The sqo's `filter_by_locators`, or none. */
function filterLocatorsOf(sqo: Record<string, unknown>): Record<string, unknown>[] {
	return Array.isArray(sqo.filter_by_locators)
		? (sqo.filter_by_locators as Record<string, unknown>[])
		: [];
}

/** The refused Value sort, made loud (the perm.out_of_scope notice). */
async function noteValueOrderRefusal(principal: Principal): Promise<void> {
	const { noteFrontierRefusal } = await import('../security/frontier_scope.ts');
	noteFrontierRefusal(
		{ principal, surface: 'door', door: 'time_machine.order' },
		{
			surface: 'door',
			door: 'time_machine.order',
			sectionTipo: currentTimeMachineScopeSection() ?? '',
			componentTipo: TIPO_DATA,
			key: 'component',
		},
	);
}

/** Whether every locator names ONE component whose past values `principal` may read. */
async function everyLocatorValueReadable(
	locators: readonly Record<string, unknown>[],
	principal: Principal,
): Promise<boolean> {
	const { canReadTimeMachineValue } = await import(
		'../section/list_definitions/time_machine_list.ts'
	);
	for (const locator of locators) {
		const pair = locatorComponentPair(locator);
		if (pair === null) return false;
		if (!(await canReadTimeMachineValue(principal, pair.sectionTipo, pair.tipo))) return false;
	}
	return true;
}

/** The (section, component) a locator names, or null: no component, or the section itself. */
function locatorComponentPair(
	locator: Record<string, unknown>,
): { sectionTipo: string; tipo: string } | null {
	const { section_tipo: sectionTipo, tipo } = locator;
	if (typeof sectionTipo !== 'string' || typeof tipo !== 'string') return null;
	if (tipo === '' || tipo === sectionTipo) return null;
	return { sectionTipo, tipo };
}

/**
 * Query matrix_time_machine for one request (the two scoping surfaces of
 * buildTmWhere) and return the ordered/paginated rows plus which surface it is.
 * The sqo may be raw (direct readTimeMachineData) or sanitized (via the generic
 * readSectionRows) — both carry filter/filter_by_locators/order/limit/offset.
 */
async function queryTmRows(
	sqo: Record<string, unknown>,
	principal?: Principal,
): Promise<{ rows: TmRow[]; isRecordList: boolean }> {
	// Every shape below is narrowed by withTmHistory: the generation epoch AND
	// `tm_role IS NULL`, so a bulk run's undo-log rows (hidden BEFORE images,
	// birth markers, cascade snapshots) never reach the list, the count, the
	// component history or the dd1371 filters. The epoch half names the
	// generation store; ensure it exists first (see record_generation.ts).
	await ensureTmHistoryReady();
	await assertTmWhereInOpenedScope(sqo);
	await assertValueFilterAdmitted(sqo, principal);
	// TWO scoping surfaces (see buildTmWhere): the per-record component HISTORY
	// (filter_by_locators) and the section-record LIST (the tool_time_machine
	// browse: one row per record-level snapshot, tipo = caller section_tipo).
	// The component conditions of sqo.filter narrow either one.
	const {
		whereSql,
		params: scopeParams,
		isRecordList,
		rangeFilter,
	} = await buildTmWhere(await timelineScope(sqo));

	const { orderColumn, direction } = await resolveTmOrder(sqo, principal);
	// TABLE-QUALIFIED, ALWAYS. The select list aliases `timestamp::text AS
	// timestamp`, and in SQL a BARE `ORDER BY timestamp` binds to the OUTPUT
	// COLUMN, not the table column — so the sort silently became "order by this
	// computed text expression", which no index can serve. The planner's only
	// option was a parallel seq scan + top-N sort of all 50.5M rows: the When
	// header click measured 17 863 ms (reported at 19 583 ms live). Qualifying it
	// as `tm."timestamp"` binds to the COLUMN and the (timestamp, id DESC) index
	// serves it — 0.359 ms, the same rows in the same order (text and timestamp
	// ordering are identical here: PG renders ISO with trimmed trailing zeros, so
	// the fraction digits compare lexicographically exactly as they compare
	// numerically; verified equal over the first 2000 rows despite 49.6M rows
	// carrying fractional seconds). `timestamp` is the ONLY aliased field in that
	// select — id/tipo/data/section_id are emitted unaliased, which is why only
	// the When sort was affected — but every column is qualified now so a future
	// alias cannot reintroduce this silently.
	const orderSql = buildTmOrderSql(orderColumn, direction);

	const limit = Number(sqo.limit ?? 10);
	const offset = Number(sqo.offset ?? 0);
	const params = [...scopeParams, limit, offset];

	// Deep-page acquisition on the unique `id` order (bare browse + record-snapshot
	// list, both PK/(tipo,id)-index-served). A plain OFFSET makes Postgres walk and
	// discard every skipped row — ≈3.7 s at offset 50 M on a 50 M-row table, even on
	// an index-only scan. Two compounding rewrites, both EXACT because `id` is the
	// unique, monotonic PK:
	//   1. ORDER-FLIP: a page in the far half is the SAME set of rows fetched from
	//      the OTHER end with a small offset, then reversed in memory. The last page
	//      ("navigate to the last records") becomes OFFSET 0 (≈0.1 ms, ~35000×).
	//      Needs the row total N (cached for the bare browse); paid only once we are
	//      already deep. No worse under concurrent inserts than plain OFFSET already
	//      is (TM is append-only; the count cache clears on every engine save).
	//   2. LATE ROW LOOKUP: find the page of ids on a narrow index scan first, then
	//      join back for the wide `data` jsonb — never reads a skipped row's snapshot.
	// The section_id order path keeps the plain query below: its sort key has ties,
	// and page membership under ties must not be perturbed (byte-gated reads).
	// PLANNER BARRIER (2026-07-26). A RANGE predicate combined with the `id` sort
	// has NO index that carries both — `("timestamp", id DESC)` orders by timestamp
	// across a range, the PK orders by id but cannot scope. The planner resolves
	// that by walking the `id` PK and filtering inline, betting that LIMIT lets it
	// stop early. On this APPEND-ONLY log the bet is exactly backwards: the filtered
	// column correlates with `id`, so every match sits at the far end and the walk
	// discards the whole prefix — a 2026 When-search discarded 45,992,453 PK entries
	// to return 10 rows (48.9 s at offset 1000, and 51.2 s at offset 30 — this is
	// NOT a deep-page problem). `OFFSET 0` in the innermost select is an
	// optimisation barrier: it blocks the LIMIT pushdown, so the range is scanned
	// index-only and top-N sorted — 440 ms / 770 ms, same rows, same order, no
	// correlation assumption. Applied ONLY for (range filter × id order): an
	// EQUALITY filter is served outright by its `(col, id DESC)` index at 2.6 ms and
	// barriering it would make it ~170x slower. Same family as the WC-046 rewrite
	// below, which is about page DEPTH and does not address this.
	const useBarrier = rangeFilter && orderColumn === 'id';
	if (useBarrier) {
		const barrierParams = [...scopeParams, limit, offset];
		const rows = (
			(await sql.unsafe(
				`SELECT tm.id, tm.section_id, tm.section_tipo, tm.tipo, tm.lang, tm.timestamp::text AS timestamp, tm.user_id, tm.bulk_process_id, tm.data
			 FROM matrix_time_machine tm
			 JOIN (SELECT id FROM (SELECT id FROM matrix_time_machine
			                       WHERE ${withTmHistory(whereSql)}
			                       OFFSET 0) scoped
			       ORDER BY id ${direction}
			       LIMIT $${barrierParams.length - 1} OFFSET $${barrierParams.length}) page ON page.id = tm.id
			 ORDER BY tm.id ${direction}`,
				barrierParams,
			)) as RawTmRow[]
		).map(tmRowOf);
		return { rows, isRecordList };
	}

	const lateThreshold = config.ops.searchLateRowLookupOffset;
	if (lateThreshold >= 0 && offset >= lateThreshold && orderColumn === 'id') {
		let effDirection = direction;
		let effOffset = offset;
		let effLimit = limit;
		let reverse = false;
		const total = await tmCount(whereSql, scopeParams);
		// ascOffset = rows to skip from the opposite end for the same page. Flip only
		// when it strictly shortens the walk (offset in the far half) and a page exists.
		const ascOffset = total - offset - limit;
		if (total > offset && ascOffset < offset) {
			effDirection = direction === 'ASC' ? 'DESC' : 'ASC';
			effOffset = Math.max(0, ascOffset); // clamp: last partial page skips 0 from the end
			effLimit = Math.min(limit, total - offset); // last partial page has < limit rows
			reverse = true;
		}
		const lateParams = [...scopeParams, effLimit, effOffset];
		const rows = (
			(await sql.unsafe(
				tmLatePageSql(whereSql, effDirection, lateParams.length),
				lateParams,
			)) as RawTmRow[]
		).map(tmRowOf);
		// The flip fetched the page in the opposite order; restore the requested one.
		if (reverse) rows.reverse();
		return { rows, isRecordList };
	}

	const rows = (
		(await sql.unsafe(
			`SELECT id, section_id, section_tipo, tipo, lang, timestamp::text AS timestamp, user_id, bulk_process_id, data
		 FROM matrix_time_machine tm
		 WHERE ${withTmHistory(whereSql, 'tm')}
		 ORDER BY ${orderSql}
		 LIMIT $${params.length - 1} OFFSET $${params.length}`,
			params,
		)) as RawTmRow[]
	).map(tmRowOf);
	return { rows, isRecordList };
}

/** A TM row as the driver returns it: `id` is a string once the column is int8 (E9). */
type RawTmRow = Omit<TmRow, 'id'> & { id: number | string };

/** One TM row with its id a number (every TM id fits 2^53; the wire emits numbers). */
function tmRowOf(row: RawTmRow): TmRow {
	return { ...row, id: Number(row.id) };
}

/**
 * THE DEEP-PAGE LATE ROW LOOKUP (see queryTmRows): the page of ids found on a
 * narrow index walk, joined back for the wide `data`. `paramCount` is the bind
 * list's length: its last two are LIMIT and OFFSET.
 *
 * The id walk carries `withTmHistory` (`tm_role IS NULL`), which no FULL index
 * holds — it stays index-only on the PARTIAL
 * `matrix_time_machine_history_visible_idx` (migration 0012), whose predicate
 * it implies. Without it the walk read the heap: 8.9-10.0 s vs 4.1 s at OFFSET
 * 5M on 29.06M rows. Pinned by tm_count_index_only_plan_native.
 */
export function tmLatePageSql(whereSql: string, direction: string, paramCount: number): string {
	return `SELECT tm.id, tm.section_id, tm.section_tipo, tm.tipo, tm.lang, tm.timestamp::text AS timestamp, tm.user_id, tm.bulk_process_id, tm.data
			 FROM matrix_time_machine tm
			 JOIN (SELECT id FROM matrix_time_machine
			       WHERE ${withTmHistory(whereSql)}
			       ORDER BY id ${direction}
			       LIMIT $${paramCount - 1} OFFSET $${paramCount}) page ON page.id = tm.id
			 ORDER BY tm.id ${direction}`;
}

/** The envelope-entry extras every dd15 row carries (client-consumed; byte-gated). */
function tmEnvelopeExtra(row: TmRow): Record<string, unknown> {
	return {
		matrix_id: row.id,
		timestamp: row.timestamp,
		caller_section_tipo: row.section_tipo,
		caller_section_id: row.section_id,
		bulk_process_id: row.bulk_process_id ?? 0,
		user_id: Number(row.user_id),
	};
}

/**
 * Per-cell decorations that are NOT derivable from the virtual record — the one
 * place dd15 still needs hand-written cell knowledge after the unification
 * (WC-2026-08-14-tm-cells-obey-list-emit-policy).
 *
 * Exactly one member, and it earns its place: the rsc329 annotation item carries
 * the note-record NAVIGATION keys the client note view consumes
 * (view_note_text_area.js) — `matrix_id` (the TM row id; note creation aborts
 * without it), `parent_section_tipo`/`parent_section_id` (the notes section
 * rsc832 + the existing note record, or null), `tm_user_id` (the TM row's
 * author) and `created_by_user_id` (the note record's dd200 creator, or null).
 * None of those are properties of the VALUE, so no emit hook could produce them.
 *
 * `parent_section_id` (and the note creator, `note_created_by_user_id`) is read
 * off the first STORED item, where tm_record.ts's `tmNoteValue` parked it (PHP component_text_area_json's 'tm' branch did the
 * same lift), and stripped from the emitted entries. It must come from the
 * stored value, not the lang-filtered entries: an empty note (created on the
 * first click, before any text) or one written in another lang has no
 * request-lang item, so the id was dropped and every click minted a NEW note
 * record. The rest of the entry array is ADOPTED STORED TM DATA and is never
 * rewritten — a snapshot must keep the bytes the engine of the day wrote.
 *
 * A dd15 column with no decorator is simply generic. That is the point: the
 * default is the shared pipeline, and every deviation is enumerable here.
 */
const TM_CELL_DECORATORS: Readonly<
	Record<string, (item: Record<string, unknown>, row: TmRow, stored: unknown) => void>
> = {
	[TIPO_NOTES]: (item, row, stored) => {
		const storedFirst = Array.isArray(stored) ? stored[0] : undefined;
		const parked =
			storedFirst !== undefined && storedFirst !== null && typeof storedFirst === 'object'
				? (storedFirst as Record<string, unknown>)
				: {};
		const parentSectionId = (parked.parent_section_id ?? null) as StoredSectionId | null;
		const noteCreator = parked.note_created_by_user_id;
		const entries = Array.isArray(item.entries) ? (item.entries as Record<string, unknown>[]) : [];
		const first = entries[0];
		if (first !== undefined && first !== null && typeof first === 'object') {
			const {
				parent_section_id: _lifted,
				note_created_by_user_id: _liftedCreator,
				...rest
			} = first;
			item.entries = [rest, ...entries.slice(1)];
		}
		item.parent_section_id = parentSectionId;
		item.parent_section_tipo = TM_NOTES_SECTION_TIPO;
		// T0-4 F5 (WC — see the lead's entry): two users, two keys. `tm_user_id` is
		// the TM ROW's author (who made the change — the only user who may create
		// its note, create_tm_note); `created_by_user_id` is the NOTE record's
		// creator (its dd200), null when the row has no note. The key used to carry
		// the row author under the note creator's name.
		item.tm_user_id = Number(row.user_id);
		item.created_by_user_id =
			typeof noteCreator === 'number' && Number.isInteger(noteCreator) ? noteCreator : null;
		item.matrix_id = row.id;
	},
};

/**
 * The dataframe slots of a per-component row's main, for the COMPOSED-row
 * split in buildTmSectionRecord (the main's items under its tipo, each slot's
 * frames under the slot). Only an ARRAY snapshot can carry frames; a
 * whole-record snapshot (an object) has none to attribute.
 */
async function snapshotDeclaredSlots(row: TmRow): Promise<string[]> {
	return Array.isArray(row.data) ? await resolveDataframeSlotTipos(row.tipo) : [];
}

/**
 * THE FRAME CELLS OF A LISTED ROW == ITS PREVIEW'S FRAMES
 * (WC-2026-09-29-tm-preview-frame-children-as-of, "the history list"): a row
 * of a main with declared slots gets, under each slot, the frame state AT the
 * row (frame_as_of.ts rowFrameState — the preview graft's one source), not
 * only the frames its own snapshot carries: a LANGUAGE row carries none, and
 * its list cell showed no frame while its preview showed the frames it stood
 * with. The returned emission carries the row's bound ROOTED at the virtual
 * dd15 record (rootedAt), so the frame emission reads the frame children and a
 * sibling bag as of it, addressed by the row's record (never the dd15 id).
 * Any other row (no declared slot, a row filed under a slot's own tipo —
 * unsupported, previews empty) keeps `emission` untouched; a whole-record
 * snapshot never reaches here (rowCellEmissions: one bound per framed cell).
 */
async function graftRowFrameState(
	record: MatrixRecord,
	row: TmRow,
	viewLang: string,
	declaredSlots: readonly string[],
	emission: EmissionContext,
): Promise<EmissionContext> {
	const model = declaredSlots.length === 0 ? null : await getModelByTipo(row.tipo);
	if (model === null || !isMainValueModel(model)) return emission;
	const { rootedAt, rowFrameState, tmAsOfRow } = await import('../tm_record/frame_as_of.ts');
	const live = { sectionTipo: row.section_tipo, sectionId: Number(row.section_id) };
	const { slots } = await rowFrameState(row, model, live, viewLang);
	for (const [slot, frames] of slots ?? []) {
		injectComponentData(record, slot, 'component_dataframe', frames);
	}
	// ROOTED at the virtual dd15 record: it alone stands for the subject
	// (frame_as_of.ts subjectRowOf, by identity) — the subject's live record met
	// as a portal target inside the row's cells stays live.
	const tmAsOf = rootedAt(await tmAsOfRow({ ...row, section_id: live.sectionId }), record);
	// A FORK of the row's emission: same items, same node registry, its own bound.
	return emission.fork(tmAsOf);
}

/** One cell's emission: the row's shared one, or a per-cell bound (a whole-record snapshot row). */
type CellEmission = (cellTipo: string) => Promise<EmissionContext>;

/**
 * THE EMISSION EACH CELL OF A LISTED ROW EMITS UNDER. A per-component row has
 * ONE subject (its main): graftRowFrameState, one emission for every cell. A
 * WHOLE-RECORD snapshot row (tipo = section_tipo: a delete, an archive
 * restore — the deleted-records / record-snapshot list) stands for EVERY main
 * of the record at once, so each framed cell gets its own (snapshotCellEmission).
 */
async function rowCellEmissions(
	record: MatrixRecord,
	row: TmRow,
	viewLang: string,
	declaredSlots: readonly string[],
	emission: EmissionContext,
): Promise<CellEmission> {
	if (await isWholeRecordRow(row)) {
		return (cellTipo) => snapshotCellEmission(record, row, cellTipo, emission);
	}
	const shared = await graftRowFrameState(record, row, viewLang, declaredSlots, emission);
	return async () => shared;
}

/** A whole-record snapshot row: filed under the section tipo, its data a full record object. */
async function isWholeRecordRow(row: TmRow): Promise<boolean> {
	if (row.data === null || typeof row.data !== 'object' || Array.isArray(row.data)) return false;
	return (await getModelByTipo(row.tipo)) === 'section';
}

/**
 * THE FRAME CELL OF A WHOLE-RECORD SNAPSHOT ROW
 * (WC-2026-09-29-tm-preview-frame-children-as-of, "whole-record rows"): the
 * SAME law as a per-component row, one main at a time. The subject is the
 * snapshot's record (its section + id — never the dd15 row id); the frame bag
 * is the snapshot's own `relation.<slot>` frames, already adopted by
 * buildTmSectionRecord onto the virtual record; the frame children read as of
 * the cell main's bound at the row (frame_as_of.ts tmAsOfWholeRow: a DELETE
 * snapshot ends at the row — its delete_target wipes lie above it; an archive
 * RESTORE holds until the main key's next row or the record's next
 * section-level row, tmAsOfRow, the preview's one bound). Rooted at the
 * virtual dd15 record, so only the root's frames read as of it (confinement).
 * A cell of a main with no declared slot keeps the shared emission.
 */
async function snapshotCellEmission(
	record: MatrixRecord,
	row: TmRow,
	cellTipo: string,
	emission: EmissionContext,
): Promise<EmissionContext> {
	const model = await getModelByTipo(cellTipo);
	if (model === null || !isMainValueModel(model)) return emission;
	if ((await resolveDataframeSlotTipos(cellTipo)).length === 0) return emission;
	const { rootedAt, tmAsOfWholeRow } = await import('../tm_record/frame_as_of.ts');
	const subject = {
		id: row.id,
		section_tipo: row.section_tipo,
		section_id: Number(row.section_id),
	};
	const bound = await tmAsOfWholeRow(
		subject,
		await resolveDataTipo(cellTipo),
		(await loadSubjectRecord(emission, subject)) !== null,
	);
	// A FORK of the row's emission: same items, same node registry, its own bound.
	return emission.fork(rootedAt(bound, record));
}

/** The snapshot's record as it lives now (null: gone, or its section has no matrix table). */
async function loadSubjectRecord(
	emission: EmissionContext,
	subject: { section_tipo: string; section_id: number },
): Promise<MatrixRecord | null> {
	const table = await getMatrixTableFromTipo(subject.section_tipo);
	return table === null
		? null
		: loadRecordCached(emission, table, subject.section_tipo, subject.section_id);
}

/**
 * THE VALUE CELL OF A FRAME ROW (two lanes): a per-component lg-nolan row of a
 * main whose value lives in LANGUAGE lanes (savesInRequestLang — translatable,
 * transliterable, component_iri) and that holds no lg-nolan item carries only
 * frames, so a list read straight from it shows every frame edit as "value
 * emptied". Its value cell is the view lane AS OF the row (readLaneValueAt,
 * under the main's real lane law), the same state the preview shows. Every
 * other row keeps its own snapshot (a transliterable main's lg-nolan base shows
 * as recorded).
 */
async function graftFrameRowValue(
	record: MatrixRecord,
	row: TmRow,
	viewLang: string,
): Promise<void> {
	const model = await frameRowModel(row, viewLang);
	if (model === null) return;
	const law = keyLaneLaw(model, await getTranslatableByTipo(row.tipo));
	const coords = {
		sectionTipo: row.section_tipo,
		sectionId: row.section_id,
		componentTipo: row.tipo,
	};
	const asOf = await readLaneValueAt(coords, viewLang, row.id, law);
	if (asOf.recorded) injectComponentData(record, row.tipo, model, asOf.value ?? emptyKeyOf(law));
}

/**
 * The model of a language-lane main whose frames-only lg-nolan row is viewed
 * in a language; null otherwise. Never an unsliced model: its lg-nolan row IS
 * its whole value (main_lanes.ts laneLaw — a relation is never translatable).
 */
async function frameRowModel(row: TmRow, viewLang: string): Promise<string | null> {
	if (!isFrameRowView(row, viewLang) || holdsNolanItem(row.data)) return null;
	const model = await getModelByTipo(row.tipo);
	if (model === null || !(await isLaneValueKey(row.tipo, model))) return null;
	return (await savesInRequestLang(row.tipo, model)) ? model : null;
}

/** Whether a row's main part holds an item tagged lg-nolan (a value of the lg-nolan lane). */
function holdsNolanItem(data: unknown): boolean {
	const { main } = splitComposed(data);
	return (
		Array.isArray(main) && main.some((item) => (item as { lang?: unknown } | null)?.lang === NOLAN)
	);
}

/**
 * THE CELL LANG OF A LANGUAGE-LANE LITERAL THAT IS NOT TRANSLATABLE — a
 * TRANSLITERABLE (resolver.ts hasLangVersions: every component_iri, and any
 * component declaring `properties.with_lang_versions`): its BASE lives in
 * lg-nolan and its VERSIONS in language lanes (savesInRequestLang), but
 * emitDdoData gives an un-asked transliterable ddo its lg-nolan base
 * (elementLang) — and the client echoes the column context's lg-nolan. An
 * un-pinned cell of an lg-ell row (which holds only lg-ell items) would read
 * that row's EMPTY lg-nolan slice and show the version only as a
 * missing-translation fallback. So the cell is pinned to the LANE THE ROW
 * HOLDS (an explicit ask: elementLang keeps it):
 * - a language row → its own lang (`cellLang`, the audit lang);
 * - an lg-nolan row whose value graftFrameRowValue replaced with the viewed
 *   language's value as of it (a frames-only row: frameRowModel) → `cellLang`,
 *   the request lang the graft read;
 * - any other lg-nolan row (it holds the base) → lg-nolan: the base as it was.
 *   `cellLang` there is the REQUEST lang (snapshotLang never filters by
 *   lg-nolan), and pinning to it read the row's empty language slice.
 * - a lang-less (PHP-era) row → `cellLang`, as before.
 * A translatable keeps the ddo's own lang; a plain non-translatable is lg-nolan
 * whatever is asked.
 */
async function laneCellLang(
	row: TmRow,
	tipo: string,
	model: string,
	cellLang: string,
	viewLang: string,
): Promise<{ lang?: string }> {
	if (!(await hasLangVersions(tipo, model))) return {};
	if (row.lang !== NOLAN) return { lang: cellLang };
	if (row.tipo === tipo && (await frameRowModel(row, viewLang)) !== null) return { lang: cellLang };
	return { lang: NOLAN };
}

/** A per-component (array snapshot) lg-nolan row, read in a language lane. */
function isFrameRowView(row: TmRow, viewLang: string): boolean {
	return row.lang === NOLAN && viewLang !== NOLAN && viewLang !== '' && Array.isArray(row.data);
}

/** A LANG-SLICED main key: its value can live in language lanes (isMainValueModel ∧ isLangSlicedKey). */
async function isLaneValueKey(tipo: string, model: string): Promise<boolean> {
	return isMainValueModel(model) && isLangSlicedKey(model, await getTranslatableByTipo(tipo));
}

/** A main model whose value lands in a jsonb column (never a dataframe slot, never section_id). */
function isMainValueModel(model: string): boolean {
	return model !== 'component_dataframe' && hasJsonbColumn(model);
}

/** The value an emptied key shows with: `[]` for a sliced model, `null` otherwise. */
function emptyKeyOf(law: { sliced: boolean }): unknown {
	return law.sliced ? [] : null;
}

/** The raw stored value of one TM cell (pre lang-filter), read off the snapshot record. */
function storedCellValue(record: MatrixRecord, model: string, tipo: string): unknown {
	const column = getColumnNameByModel(model) as MatrixJsonbColumn | null;
	if (column === null) return undefined;
	return (record.columns[column] as Record<string, unknown> | null | undefined)?.[tipo];
}

/** Whether a model stores into a matrix jsonb column (component_section_id does not). */
function hasJsonbColumn(model: string): boolean {
	const column = getColumnNameByModel(model);
	return column !== null && MATRIX_JSONB_COLUMNS.includes(column as MatrixJsonbColumn);
}

/**
 * The section a dd15 COLUMN's request_config resolves against: the subject
 * section when the column is one of its components, else none (a dd15 meta
 * column — who/when/where — is dd15's own and resolves there). dd15 lists a
 * record's components as its columns; their 'self' / `field_value` / datalist
 * sources describe THAT section, and dd15's table holds no records of it
 * (`field_value` once read `matrix_time_machine` and died on a missing column).
 * Context and data sides both ask this, so a column cannot resolve against two
 * different owners.
 */
async function tmColumnConfigSection(
	tipo: string,
	subjectSectionTipo: string | null,
): Promise<string | undefined> {
	if (subjectSectionTipo === null) return undefined;
	return (await tipoBelongsToSection(tipo, subjectSectionTipo)) ? subjectSectionTipo : undefined;
}

/**
 * The row a dd15 cell is emitted for: it BINDS to the dd15 row, and its
 * component's config resolves against the snapshot's own record when the
 * column is one of that record's components (concepts/emit_row.ts).
 */
async function tmCellRow(row: TmRow, tipo: string): Promise<EmitRow> {
	const binding = { section_tipo: TM_SECTION_TIPO, section_id: row.id };
	const configSection = await tmColumnConfigSection(tipo, row.section_tipo);
	if (configSection === undefined) return binding;
	return {
		...binding,
		config_owner: { section_tipo: configSection, section_id: Number(row.section_id) },
	};
}

/**
 * THE RAW CELL OF A ROW IS ITS COMPONENT'S VALUE (review r2,
 * WC-2026-10-22-tm-scope-whole-request). The dd1574 column is one of dd15's
 * own, so the floor admits it to every §7.4 grant holder — but each CELL holds
 * the snapshot of the ONE component the row recorded (`row.tipo`), a different
 * one per row. A principal who cannot read that component on the live record
 * (canReadTimeMachineValue: the (section, component) pair) gets the cell EMPTY:
 * the row still shows who/when/what, never the value. A whole-record row
 * injects no raw copy (its components land under their own columns, each
 * judged by the floor). No principal = an internal resolution, unfiltered.
 * A credential row's raw cell is never its stored value whatever the principal:
 * tm_record.ts masks a `secretValue` snapshot before it lands here.
 */
async function withholdUnreadableRawValue(
	record: MatrixRecord,
	row: TmRow,
	principal: Principal | undefined,
): Promise<void> {
	if (principal === undefined) return;
	const { canReadTimeMachineValue } = await import(
		'../section/list_definitions/time_machine_list.ts'
	);
	if (await canReadTimeMachineValue(principal, row.section_tipo, row.tipo)) return;
	const model = await getModelByTipo(TIPO_DATA);
	if (model !== null) injectComponentData(record, TIPO_DATA, model, null);
}

/**
 * The flagged cell of a column emitTmRow cannot render, or null when it can.
 * TWO NAMED EXEMPTIONS, both decade-scale TM facts on a long-lived install:
 *
 * - `unresolved_component_tipo` — the column's ontology node no longer
 *   resolves a model (emitDdoData THROWS on one where the old emitScalarCell
 *   silently emitted nothing; a removed node must not 500 the history browse);
 * - `malformed_relation_value` — the dd15 builder refused the row's own
 *   relation value (tm_record/relation_snapshot_shape.ts): not a locator array
 *   (a pre-v6 bare id, label strings, a foreign object). Converting such data
 *   is the v6→v7 upgrade's job, not this reader's. Through the relation readers
 *   it 500'd the read (a bare value reached compareLocators); dropped, it would
 *   hide history. The raw bytes stay in the dd1574 column.
 *
 * Either cell announces itself (error + reason, the reason lives HERE rather
 * than in a ledger only); `entries: []` keeps the client's array contract.
 */
function flaggedTmCell(
	row: TmRow,
	tipo: string,
	model: string | null,
	refusal: TmRecordRefusal | null,
): Record<string, unknown> | null {
	if (model === null || getColumnNameByModel(model) === null) {
		return flaggedCellShape(
			row,
			tipo,
			'unresolved_component_tipo',
			'This Time Machine row references a component whose ontology node no longer resolves a model. The snapshot is kept; the column cannot be rendered.',
		);
	}
	if (refusal === null || refusal.tipo !== tipo) return null;
	return flaggedCellShape(
		row,
		tipo,
		MALFORMED_RELATION_VALUE_ERROR,
		`This Time Machine row stores a malformed relation value that cannot be shown as a record link: ${refusal.reason}. The snapshot is kept unchanged.`,
	);
}

function flaggedCellShape(
	row: TmRow,
	tipo: string,
	error: string,
	reason: string,
): Record<string, unknown> {
	return {
		section_id: row.id,
		section_tipo: TM_SECTION_TIPO,
		tipo,
		mode: 'list',
		lang: 'lg-nolan',
		parent_tipo: TM_SECTION_TIPO,
		row_section_id: row.id,
		entries: [],
		fallback_value: null,
		error,
		reason,
	};
}

/** Page size of a TM row's own (subject) relation cell — WC-2026-11-10-tm-subject-cell-page. */
export const TM_SUBJECT_CELL_LIMIT = 10;

/**
 * The row's SUBJECT relation column pages to TM_SUBJECT_CELL_LIMIT, not the list
 * page of 1: a history row is a version of that field; capped because portals can
 * hold hundreds of locators. Every other column keeps the list policy. A cell
 * page only (models/portal.ts), never the governing `limit`: that one reaches the
 * node and so the column context's sqo.limit, which the WC leaves untouched.
 */
function subjectCellLimit(
	row: TmRow,
	tipo: string,
	isPortalFamily: boolean,
): { tm_subject_limit?: number } {
	return isPortalFamily && tipo === row.tipo ? { tm_subject_limit: TM_SUBJECT_CELL_LIMIT } : {};
}

/**
 * Emit ONE dd15 row's data items — one generic cell per requested ddo, resolved
 * from the virtual dd15 record that `tm_record.ts` materializes for the row.
 *
 * THE UNIFICATION (WC-2026-08-14-tm-cells-obey-list-emit-policy): every cell goes
 * through the shared `emitDdoData` in LIST mode, so every component emit hook
 * fires here exactly as it does in the section's own list — text_area truncation
 * (130 chars) with `addTagImgOnTheFly` and the DOS-01 source cap, the
 * `fallback_value` key, original-language forcing. The old private
 * `emitScalarCell` pushed `readComponentItems()` straight onto `emission.items`
 * and therefore skipped all of it, which is why a transcript column rendered
 * hundreds of characters of raw `[TC_…]` / `[index-…]` markup into a list cell.
 *
 * `emitDdo` is the shared emitDdoData, passed in (read_source.ts seam).
 */
async function emitTmRow(
	row: TmRow,
	ddoMap: GoverningDdo[],
	lang: string,
	emission: EmissionContext,
	emitDdo: EmitDdo,
	principal: Principal | undefined,
): Promise<void> {
	const requestedTipos = ddoMap
		.map((ddo) => ddo.tipo)
		.filter((tipo): tipo is string => typeof tipo === 'string');
	const ddoByTipo = new Map<string, unknown>();
	for (const ddo of ddoMap) {
		if (typeof ddo.tipo === 'string') ddoByTipo.set(ddo.tipo, ddo);
	}
	const clientDdoMap = ddoMap as unknown[];

	// Every cell resolves from the virtual dd15 record materialized by the SINGLE
	// dd15 builder (tm_record.ts) — the meta columns (who/when/where/what/process/
	// note) AND the section's own components in the record-snapshot list. It is
	// built once per row now rather than lazily: every branch needs it.
	// TmRow is TimeMachineRow minus the parity `dataText` twin (unused here).
	const declaredSlots = await snapshotDeclaredSlots(row);
	const { record: tmRecord, refusal } = await buildTmSectionRecordWithRefusal(
		row as unknown as TimeMachineRow,
		lang,
		declaredSlots,
	);
	await graftFrameRowValue(tmRecord, row, lang);
	await withholdUnreadableRawValue(tmRecord, row, principal);
	// A framed main's cells read the row's frames AS THE PREVIEW DOES (the frame
	// state at the row, its frame children and sibling bag as of its bound):
	// one bound per row, so its own emission over the SAME items array.
	const cellEmission = await rowCellEmissions(tmRecord, row, lang, declaredSlots, emission);

	// THE AUDIT-LANG RULE. A snapshot renders in the language it was RECORDED in,
	// never the language the menu happens to be on — `matrix_time_machine` carries
	// its own `lang` column precisely so a historical value can be shown as it was
	// stored. The old emitter applied no lang filter at all ("shows the stored
	// value verbatim"), which was this rule stated as an absence.
	//
	// A row whose lang is lg-nolan is NOT a data lang: whole-record snapshots
	// (delete/duplicate/section saves) are recorded that way and their snapshot
	// holds every language, so those follow the request lang like any list. Using
	// lg-nolan as a filter there would slice a translatable column to nothing and
	// turn this fix from "too much text" into "no text" — on the surface a user
	// reads to decide whether to restore.
	const snapshotLang =
		typeof row.lang === 'string' && row.lang !== '' && row.lang !== 'lg-nolan' ? row.lang : lang;

	const { SELECT_FAMILY_MODELS } = await import('../relations/models/select_family.ts');

	for (const tipo of requestedTipos) {
		const model = await getModelByTipo(tipo);

		// The two NAMED EXEMPTIONS (flaggedTmCell): a column that cannot be
		// rendered emits an explicitly flagged empty cell instead of 500ing the
		// whole history browse — never a silent narrowing.
		const flagged = flaggedTmCell(row, tipo, model, refusal);
		if (flagged !== null || model === null) {
			emission.items.push(flagged as never);
			continue;
		}

		// The NOTE column follows the REQUEST lang, not the snapshot lang: its
		// context lang seeds the note modal's editor, so a note must be written in
		// the same language the read filters by or a saved note never shows again
		// (grey icon over existing text). Every other column follows the audit-lang
		// rule. Plain non-translatable columns are nolan-forced by emitDdoData
		// regardless; a transliterable is pinned to it (laneCellLang).
		const cellLang = tipo === TIPO_NOTES ? lang : snapshotLang;
		const clientDdo = (ddoByTipo.get(tipo) ?? { tipo }) as Record<string, unknown>;
		// PORTAL family pins each nested block's parent to its own record; SELECT
		// family (a flat resolved label) has no nested blocks to pin.
		const isPortalFamily =
			getColumnNameByModel(model) === 'relation' && !SELECT_FAMILY_MODELS.has(model);
		const subjectLimit = subjectCellLimit(row, tipo, isPortalFamily);
		// LIST mode is the whole point: it is what makes every emit hook fire.
		const cellDdo = {
			...clientDdo,
			...subjectLimit,
			tipo,
			mode: 'list',
			...(await laneCellLang(row, tipo, model, cellLang, lang)),
		};

		const rowEmission = await cellEmission(tipo);
		const before = rowEmission.items.length;
		await emitDdo(
			cellDdo as never,
			clientDdoMap as never,
			tmRecord as never,
			await tmCellRow(row, tipo),
			'list',
			cellLang,
			TM_SECTION_TIPO,
			rowEmission,
		);

		for (let i = before; i < rowEmission.items.length; i++) {
			const item = rowEmission.items[i] as Record<string, unknown>;
			if (item.tipo === tipo) {
				// No mode restamp: the cell stays in the LIST mode it was emitted in,
				// matching the column ddo the context now declares
				// (WC-2026-08-14-tm-ddo-mode-retired). Context and data flipped
				// together — the byte-identical client binds a cell to its context by
				// an EXACT (tipo, mode, section_tipo) match and drops the column if the
				// two ever disagree. Nested SUBDATUM items keep their own mode for the
				// same reason (forcing them to 'tm' is what once blanked the dd578 Who
				// column); they need no special handling now that nothing is restamped.
				item.from_component_tipo ??= tipo;
				item.parent_section_id ??= row.id;
				TM_CELL_DECORATORS[tipo]?.(item, row, storedCellValue(tmRecord, model, tipo));
			} else if (isPortalFamily && item.parent_section_id === undefined) {
				item.parent_section_id = item.section_id;
			}
		}

		if (tipo === TIPO_USER) {
			applySuperuserDisplayName(
				rowEmission.items.slice(before) as unknown as Record<string, unknown>[],
				row.user_id,
			);
		}
	}
}

/**
 * One page of snapshots, charged on the request budget: they stay in memory for
 * the whole read, like a page of records (RDA-042). Charged AFTER the one bounded
 * statement: its page order is the query's own, so it cannot go through the
 * weigh-then-load door.
 */
async function loadTmPage(
	sqo: Record<string, unknown>,
	principal?: Principal,
): ReturnType<typeof queryTmRows> {
	const page = await queryTmRows(sqo, principal);
	chargeHydration(estimatedJsonBytes(page.rows));
	return page;
}

/**
 * The dd15 Time Machine read source (PHP search_tm + the per-row
 * tm_record::get_section_record materialization). Plugged into the generic
 * readSectionRows via section/read_source.ts so dd15 is served as a normal
 * section — same envelope/context/count, only row acquisition + cell policy differ.
 */
export const tmReadSource: SectionReadSource = {
	async getRows(sqo: Sqo, principal?: Principal): Promise<SectionRow[]> {
		const { rows, isRecordList } = await loadTmPage(sqo as Record<string, unknown>, principal);
		return rows.map((row) => ({
			// dd15 addresses each snapshot by the TM row PK (its own `id`).
			section_tipo: TM_SECTION_TIPO,
			section_id: row.id,
			envelopeExtra: tmEnvelopeExtra(row),
			raw: { row, isRecordList } satisfies TmRawRow,
		}));
	},

	async count(sqo: Sqo, principal?: Principal): Promise<number> {
		const scope = sqo as Record<string, unknown>;
		await assertTmWhereInOpenedScope(scope);
		await assertValueFilterAdmitted(scope, principal);
		const where = await buildTmWhere(await timelineScope(scope));
		return tmCount(where.whereSql, where.params);
	},

	async emitRow(context: EmitRowContext): Promise<void> {
		const { row } = context.row.raw as TmRawRow;
		await emitTmRow(
			row,
			context.ddoMap,
			context.lang,
			context.emission,
			context.emitDdo,
			context.principal,
		);
	},

	buildContext: buildTmContext,
};

/**
 * THE LANE LAW of a one-component history (decision 2026-09-29), stamped on
 * the dd15 context so the tool never re-derives it: `lang_sliced` false ⇒ the
 * main's history is ONE lane (every relation model, whatever its ontology
 * `translatable` flag) — no language to choose, and a restore replaces the
 * whole value and its frames.
 */
async function tmMainLaneLaw(tipo: string): Promise<{ tipo: string; lang_sliced: boolean }> {
	return { tipo, lang_sliced: !(await isUnslicedMain(tipo)) };
}

/**
 * Build the dd15 structure-context for a TM read (PHP section::get_json context
 * over the virtual dd15 record). dd15's LIST columns are the CLIENT's chosen
 * components (the caller section's fields shown as history columns), so — unlike
 * an ordinary section — its request_config.show.ddo_map is mirrored from
 * rqo.show.ddo_map (with ontology-term labels), NOT derived from the ontology.
 * The generic readSection context builder can't produce this, so the TM source
 * owns it (formerly the dispatch mode:'tm' branch).
 */
async function buildTmContext(
	rqo: Rqo,
	principal: Principal,
	nodes?: ElementNodeRegistry,
): Promise<StructureContextEntry[]> {
	const source = (rqo.source ?? {}) as Record<string, unknown>;
	// The Time Machine (dd15) is consultation-only — cap at read (1) even for
	// admins so no TM column/subdatum renders editable (reverts go through
	// tool_time_machine, never inline edit). buildStructureContext caps the dd15
	// section by section_tipo too; this caps the value threaded to the columns.
	const permissions = 1;
	const { buildStructureContext } = await import('./structure_context.ts');
	const { withListPageLimit } = await import('../section/node_contexts.ts');

	// dd15's LIST columns are DERIVED FROM THE AUTHORISED SCOPE
	// (WC-2026-08-14-tm-scope-server-owned). The scope comes from the SQO the read
	// is executed against, so the columns and the WHERE cannot disagree.
	//
	// The client's own show.ddo_map is still honoured when it sends one, and that
	// is not laziness: a section instance sends the ddo_map the SERVER gave it in
	// the previous context read, so the two agree by construction, and a browser
	// holding a pre-unification client keeps working (tool JS ships with no
	// cachebust). Server-derived wins when the client sends nothing.
	//
	// Nothing renders without one of these: the bare browse falls through to
	// dd15's OWN ontology section_list, exactly like any other section.
	const clientColumns = rqo.show?.ddo_map ?? [];
	let columns: { tipo?: unknown; label?: unknown; view?: unknown; column_id?: unknown }[] =
		clientColumns;
	const { resolveTimeMachineScope, tmListColumns } = await import(
		'../section/list_definitions/time_machine_list.ts'
	);
	const scope = resolveTimeMachineScope(rqo.sqo as Record<string, unknown> | undefined, {
		surface: source.tm_surface,
	});
	if (clientColumns.length === 0) {
		const derived = await tmListColumns(scope);
		if (derived !== null) {
			columns = derived as never;
		} else {
			const { deriveSectionDdoMap } = await import('../section/read.ts');
			columns = (await deriveSectionDdoMap(TM_SECTION_TIPO, TM_SECTION_TIPO, 'list')) as never;
		}
	}
	// The SAME per-column gate the data side runs (readSectionRows → the dd15
	// floor, which judges a replayed component on its (caller section,
	// component) pair): a column whose cells are dropped is not advertised.
	columns = await authorizedTmColumns(columns, principal);

	const tmContext: StructureContextEntry[] = [];
	const sectionCtx = await buildStructureContext({
		tipo: TM_SECTION_TIPO,
		sectionTipo: TM_SECTION_TIPO,
		mode: 'list',
		configFrom: { source: 'own', reason: 'section-root' },
		lang: typeof source.lang === 'string' ? source.lang : currentDataLang(),
		permissions,
	});
	if (sectionCtx !== null) {
		// Mirror the client's show.ddo_map into the section's request_config so the
		// client renders the chosen columns (PHP parity — dd15 columns are client-driven).
		const requestConfig = (sectionCtx as { request_config?: { show?: { ddo_map?: unknown } }[] })
			.request_config?.[0];
		if (requestConfig?.show !== undefined) {
			const headerLang = typeof source.lang === 'string' ? source.lang : currentDataLang();
			requestConfig.show.ddo_map = await Promise.all(
				columns.map(async (d) => {
					const ddo = d as Record<string, unknown>;
					// PHP fills the column label from the ontology TERM when the client
					// didn't send one (dd1371→Proceso, dd559→Cuándo, …).
					const label =
						typeof ddo.label === 'string' && ddo.label !== ''
							? ddo.label
							: await termByTipo(String(ddo.tipo), headerLang);
					return {
						typo: 'ddo',
						tipo: ddo.tipo,
						section_tipo: TM_SECTION_TIPO,
						parent: TM_SECTION_TIPO,
						// LIST, not 'tm' (WC-2026-08-14-tm-ddo-mode-retired). The client
						// binds a cell to its context by an EXACT (tipo, mode, section_tipo)
						// match, so this and the data half flip together or the column
						// silently disappears.
						mode: 'list',
						view: ddo.view ?? null,
						label,
						...(ddo.column_id !== undefined ? { column_id: ddo.column_id } : {}),
					};
				}),
			);
		}
		if (scope.tipo !== undefined) sectionCtx.tm_main = await tmMainLaneLaw(scope.tipo);
		tmContext.push(sectionCtx);
	}
	for (const ddo of columns) {
		if (typeof ddo.tipo !== 'string') continue;
		const columnLang = await tmColumnLang(ddo.tipo, source);
		const configSectionTipo = await tmColumnConfigSection(ddo.tipo, scope.sectionTipo);
		// The column's context comes from the node its cells were emitted from
		// (TM rows: top-level, mode 'list'; children the client's column map
		// declares under the column ARE injected per slot by caller_injection.ts —
		// PHP dd15 get_subdatum injects the rqo's children — while the column's
		// section_list sqo/limit stay its own); an empty page emitted none.
		const columnNode = tmTopLevelColumnNode(nodes, ddo.tipo) ?? null;
		const entry = await buildStructureContext({
			tipo: ddo.tipo,
			sectionTipo: TM_SECTION_TIPO,
			mode: 'list',
			configFrom: tmColumnConfigFrom(columnNode),
			lang: columnLang,
			permissions,
			parent: TM_SECTION_TIPO,
			view: (ddo as { view?: string }).view ?? null,
			...(configSectionTipo !== undefined ? { configSectionTipo } : {}),
		});
		if (entry === null) continue;
		// The context's sqo.limit is the page size the column's LIST cells were
		// cut at (nodeListPageLimit) — the section column pass does the same.
		withListPageLimit(entry, columnNode);
		// keyed under dd15 while a subject-component column's node lives in the
		// SUBJECT section: name the node, so the column's subcontexts (a portal
		// column's target fields) follow it, not every dd15 column (get_subdatum
		// :2779-2786 order — section/node_contexts.ts orderByTraversal)
		if (columnNode !== null) nodes?.placeContext(entry, columnNode);
		tmContext.push(entry);
	}
	return tmContext;
}

/**
 * A dd15 column's context lang — PHP's component lang rule: a TRANSLATABLE
 * column gets the data lang, a non-translatable one lg-nolan. The dd15 meta
 * columns are all non-translatable; rsc329 (the TM annotation) is NOT — its
 * context lang seeds the note modal's editor, so notes must WRITE in the same
 * lang the TM read lang-filters by, or a saved note never shows (grey icon
 * over existing text).
 */
async function tmColumnLang(tipo: string, source: Record<string, unknown>): Promise<string> {
	if (!(await getTranslatableByTipo(tipo))) return 'lg-nolan';
	return typeof source.lang === 'string' ? source.lang : currentDataLang();
}

/** A dd15 column's context source: its emitted node, else its own config (an empty page). */
function tmColumnConfigFrom(node: ElementNode | null): ContextConfigSource {
	return node !== null
		? { source: 'emission', node }
		: { source: 'own', reason: 'tm-column-without-cell' };
}

/**
 * The FIRST node (resolution order) the TM emission resolved for a top-level
 * dd15 column `tipo` — a node whose parent is a root map, in mode 'list' — or
 * undefined when no row emitted that column.
 */
function tmTopLevelColumnNode(
	nodes: ElementNodeRegistry | undefined,
	tipo: string,
): ElementNode | undefined {
	if (nodes === undefined) return undefined;
	return nodes
		.nodes()
		.find(
			(node) =>
				node.tipo === tipo &&
				node.mode === 'list' &&
				node.parentKey !== null &&
				nodes.nodeByKey(node.parentKey)?.configSource === 'root',
		);
}

/** The columns the principal may read, judged as the data side judges them (dd15 floor). */
async function authorizedTmColumns<T extends { tipo?: unknown }>(
	columns: readonly T[],
	principal: Principal,
): Promise<T[]> {
	const kept: T[] = [];
	for (const column of columns) {
		if (typeof column.tipo !== 'string') continue;
		if (await ddoIsAuthorized(principal, TM_SECTION_TIPO, column.tipo)) kept.push(column);
	}
	return kept;
}

/**
 * Count TM rows for a request (pagination parity with the read). Thin wrapper
 * over the read source's count — kept for the count dispatch path / callers.
 */
export async function countTimeMachineData(rqo: Rqo): Promise<number> {
	return tmReadSource.count((rqo.sqo ?? {}) as Sqo);
}

/**
 * Adapter kept for direct callers/tests: run the TM query + build the standard
 * {sections envelope, per-row data} shape by composing the read source with the
 * shared emitDdoData. (The generic readSectionRows path does the same assembly.)
 */
export async function readTimeMachineData(rqo: Rqo): Promise<TmReadData> {
	const sqo = (rqo.sqo ?? {}) as Record<string, unknown>;
	const source = (rqo.source ?? {}) as Record<string, unknown>;
	// Request-scoped data lang backstop (S2-28), never a hardcoded lg-spa.
	const lang = typeof source.lang === 'string' ? source.lang : currentDataLang();
	const ddoMap = rqo.show?.ddo_map ?? [];
	const offset = Number(sqo.offset ?? 0);

	const { rows, isRecordList } = await loadTmPage(sqo);

	// The sections envelope (dd15; section_id = the TM row PK = matrix_id).
	const data: Record<string, unknown>[] = [
		{
			typo: 'sections',
			tipo: TM_SECTION_TIPO,
			section_tipo: [],
			entries: rows.map((row, index) => ({
				section_tipo: TM_SECTION_TIPO,
				section_id: row.id,
				paginated_key: index + offset,
				...tmEnvelopeExtra(row),
			})),
		},
	];

	// Requested column components (client ddo_map tipos, dd15-scoped only).
	const requestedTipos = ddoMap
		.map((ddo) => ddo.tipo)
		.filter((tipo): tipo is string => typeof tipo === 'string');
	const handled = new Set([TIPO_BULK_PROCESS, TIPO_TIMESTAMP, TIPO_USER, TIPO_COMPONENT]);
	// In the record-snapshot list, the section's own components ARE resolved (from
	// each snapshot's data), so only the per-component history reports metadata
	// misses as unhandled.
	const unhandled = isRecordList ? [] : requestedTipos.filter((tipo) => !handled.has(tipo));

	// Compose the shared per-row emission (identical to the generic readSectionRows
	// path — the source's emitRow over emitDdoData).
	const { emitDdoData } = await import('../section/read.ts');
	const emission = new EmissionContext(data as never);
	for (const row of rows) {
		// No principal: this adapter is an internal resolution (its query is
		// unscoped too), the ddoIsAuthorized posture.
		await emitTmRow(row, ddoMap, lang, emission, emitDdoData as EmitDdo, undefined);
	}

	return { data, unhandled, nodes: emission.nodes };
}

/** Reached by the gates only. */
export const __test = { tmOrderColumnAsked };

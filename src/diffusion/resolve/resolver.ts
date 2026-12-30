/**
 * The diffusion RESOLVER — plan × records → RecordIR + ProjectedRows
 * (DIFFUSION_SPEC §4.1 stages C-F, DIFFUSION_PLAN D3-P1).
 *
 * resolvePublication() is an ASYNC GENERATOR yielding one ResolvedBatch per
 * keyset batch: primary records first, then the breadth-first relation
 * frontier drained level by level. It is the native successor of the PHP
 * chain walk + old-engine processor pair; oracle anchors:
 *
 * - publication gate: diffusion_utils::is_publishable (:66-126 — section's
 *   component_publication locator must be dd64/yes; NO component ⇒ always
 *   publishable), resolution priority ontology `is_publishable` → inherited
 *   `publishable_overrides` → live check (dd_diffusion_api::process_datum
 *   :1063-1120), fail-closed: any gate error ⇒ 'unpublish';
 * - chain walk: diffusion_chain_processor::resolve_chain/resolve_ddo_value —
 *   component steps read the stored slice of the records in scope, relation
 *   hops read locators, load their targets (ONE IN query per target section)
 *   and expose them to later steps;
 * - breadth-first frontier: dd_diffusion_api::$datum_unresolved (:270-307) —
 *   linked records of sections WITH a SectionPlan are queued at level-1 while
 *   level > 0, drained FIFO after the primaries, deduped per run by
 *   section_tipo:section_id (the PHP is_used bitmask);
 * - unpublishable-locator value skip: chain_processor :282-314 (structural
 *   parent/children/index hops and value-source select/portal chains keep
 *   their locators, everything else drops them from VALUES — queueing for
 *   deletion is unaffected);
 * - transform+projection: transform.ts (stage E) + project/lang_ladder.ts
 *   (stage F) — nothing here reimplements either.
 *
 * REWRITER RECOVERY (transitional, report-worthy): the P1 plan compiler
 * absorbs rewriter parser steps as 'rewriter:<fn>@<field>' warnings WITHOUT
 * their options. For exactly those fields this module re-reads the field
 * node's properties->process->parser through the SAME virtual-tree index the
 * compiler used, so rewriters run with their REAL ontology options and in
 * their original chain position. Once plan/compile.ts promotes rewriter
 * configs into FieldPlan, this recovery pass deletes.
 *
 * All mutable run state lives in the per-call RunContext — no module state
 * (REWRITE_SPEC §4 / DIFFUSION_SPEC §2.7).
 */

import { config } from '../../config/config.ts';
import { resolveIriTitles } from '../../core/components/component_iri/resolve_title.ts';
import {
	getFlatValueFamily,
	isDerivedModel,
	storesRelationLocators,
} from '../../core/components/registry.ts';
import { locatorSchema } from '../../core/concepts/locator.ts';
import { canonicalizeStoredSectionId, isSectionId } from '../../core/concepts/section_id.ts';
import type { Sqo } from '../../core/concepts/sqo.ts';
import { isDataframeEntry } from '../../core/concepts/subdatum.ts';
import type { MatrixRecord } from '../../core/db/matrix.ts';
import { sql } from '../../core/db/postgres.ts';
import {
	findSectionComponentByModel,
	isFlaggedPublishable,
} from '../../core/diffusion_bridge/publication_flag.ts';
import { DedaloError } from '../../core/errors/index.ts';
import { emit } from '../../core/log/emit.ts';
import { externalImageAddress } from '../../core/media/component_emit.ts';
import { refuseLabelNode } from '../../core/ontology/label_node_guard.ts';
import {
	findRecordTable,
	getAncestorSectionTipo,
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getNode,
	getPropertiesByTipo,
	getSectionTableVerdict,
	hasLangVersions,
	tipoBelongsToSection,
} from '../../core/ontology/resolver.ts';
import { getSectionMapValue } from '../../core/ontology/section_map.ts';
import {
	configChildrenArePerTarget,
	existenceOnlyPointers,
} from '../../core/relations/config_children.ts';
import {
	calculatedLocators,
	componentLocators,
	computedChildrenLocators,
	computedIndexLocators,
	type IndexQuestion,
	locatorSourceOf,
	readsComputedLocators,
	relationIndexQuestion,
} from '../../core/relations/locator_source.ts';
import { getParentsRecursive } from '../../core/relations/parent.ts';
import { externalTargetRecord } from '../../core/relations/relation_core.ts';
import {
	EmissionContext,
	readComponentItems,
	readStoredComponentItems,
} from '../../core/resolve/component_data.ts';
import type { CellFrontier } from '../../core/resolve/relation_list.ts';
import { scanMarks } from '../../core/resolve/tr_mark_scan.ts';
import { deleteMarks, REFERENCE_SHAPE } from '../../core/resolve/tr_marks.ts';
import {
	findInverseReferenceLocators,
	findInverseReferences,
	getRelationTables,
} from '../../core/search/search_related.ts';
import { globalAdminAllowList } from '../../core/security/filter_records.ts';
import {
	type FrontierScope,
	frontierAllowedComponents,
	frontierComponentAllowed,
	frontierRecordAllowed,
	noteFrontierRefusal,
} from '../../core/security/frontier_scope.ts';
import {
	type DisplayedFrame,
	type HostColumnDisplay,
	hostColumnDisplay,
} from '../../core/security/host_component_read.ts';
import type { Principal } from '../../core/security/permissions.ts';
import {
	getDdoValueByLocator,
	getTermByLocator,
	getTermTipos,
} from '../../core/ts_object/term_resolver.ts';
import {
	createExportLinkRun,
	type ExportLink,
	type ExportLinkRun,
	exportLink,
	exportLinkAdmits,
	LINK_TARGET_WITHHELD,
} from '../export/link_reach.ts';
import {
	chargeRecordOutput,
	chargeWalkNode,
	PATH_NODE_CHARS,
	type RecordTally,
} from '../export/record_bound.ts';
import { type FieldOutputCharge, fieldOutputCharges } from '../parsers/field_output_charge.ts';
import {
	MEDIUMTEXT_STORAGE_BYTES,
	type MetaValueIR,
	type ParserContext,
	type ReadLink,
	type ValueMeta,
} from '../parsers/types.ts';
import { isMariadbTargetFormat } from '../plan/formats.ts';
import type {
	FieldPlan,
	ParserStepConfig,
	PublicationPlan,
	ResolveStep,
	SectionPlan,
	ServiceFilterRef,
} from '../plan/types.ts';
import type { VirtualDiffusionTree } from '../plan/virtual_tree.ts';
import { buildVirtualDiffusionTree } from '../plan/virtual_tree.ts';
import type {
	ColumnLangValues,
	FieldProjectionPolicy,
	ProjectedRow,
} from '../project/lang_ladder.ts';
import { NOLAN_KEY, projectRecordRows } from '../project/lang_ladder.ts';
import { reportFailureText } from '../report_line.ts';
import { columnStorageBytes } from '../targets/mariadb/sql_generator.ts';
import {
	applyRdfBatchRecord,
	applyStandardBatchRecord,
	createBatchAccumulator,
	filterFrontierVisibleIds,
	partitionAddressedBatchIds,
	pushUnpublishRecord,
} from './batch_helpers.ts';
import type { IconographyOptions, SvgTagPathMemo } from './ddo_fns.ts';
import {
	buildGeojsonLayers,
	buildGeolocationLayers,
	createSvgTagPathMemo,
	iconographyOptionsOf,
	joinIconographyScenes,
	parseTagValueToHtml,
} from './ddo_fns.ts';
import {
	markupSafeMeta,
	PHP_NUMBER_TYPES_OPTION,
	publicPublicationValue,
} from './default_value.ts';
import { deleteEncodedMarks, withholdMarkAddresses } from './encoded_marks.ts';
import {
	type ExternalPublicationDegradation,
	type ExternalPublicationEnv,
	externalPlaceholderApplies,
	externalPublicationAtoms,
	isExternalOutage,
	isExternalTerminal,
	prefetchHopExternalRows,
} from './external_value.ts';
import {
	frontierKey,
	type ResumeState,
	type RunLedgerEvent,
	recordKey,
} from './frontier_ledger.ts';
import { type InfoPublicationEnv, infoPublicationAtoms } from './info_value.ts';
import { LocatorRunMemo } from './locator_memo.ts';
import { inMainLanguage, labelsInMainLanguage } from './main_language.ts';
import { MISCONFIGURED_FIELD_SUFFIX, MisconfiguredFieldError } from './misconfigured_field.ts';
import { periodWordsOf } from './period_words.ts';
import { phpStripTags } from './php_strip_tags.ts';
import { RDF_SUBJECT_ERROR_FIELD, rdfColumnDocument } from './rdf_column.ts';
import {
	buildRdfRecordGraph,
	type RdfGraphEnv,
	type RdfPropertyError,
	rdfReportSentence,
	servicesRecord,
} from './rdf_graph.ts';
import type { RdfGraph, RdfRecordDocument } from './rdf_graph_ir.ts';
import type { FieldIR, RecordIR, ResolvedLink } from './record_ir.ts';
import type { RewriterEnv } from './rewriters.ts';
import { buildRewriterFns, phpArraySlice } from './rewriters.ts';
import { refuseSecretValuePublication } from './secret_value_refusal.ts';
import { readMatrixRecords, selectRecordBatches } from './selection.ts';
import { keepServiceFiltered } from './service_filter.ts';
import { mapParentToNorder, SiblingOrderMemo } from './sibling_order.ts';
import {
	resolveTermRecord,
	type TermPart,
	type TermRecord,
	type TermTarget,
	type UntranslatedRule,
} from './term_record.ts';
import type { ExtraStepFn, FieldTransformSpec, MergeColumnRef } from './transform.ts';
import { fieldValuesToColumn } from './transform.ts';

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

/** One collected per-field failure (never a silent wrong value). */
export interface FieldResolutionError {
	sectionTipo: string;
	sectionId: number | string;
	fieldId: string;
	columnName: string;
	/**
	 * The report sentence — engine-authored (an outage, an rdf cut) or, for a caught
	 * value, report_line.ts's registered sentence + code: NEVER the thrown text (P2-23).
	 */
	message: string;
}

/**
 * A publishable record whose row this run did NOT produce (owner C49,
 * 2026-11-13, WC-2026-11-13-external-outage-keeps-previous-row): one of its
 * component_external sources reported an OUTAGE (unavailable / timeout /
 * circuit_open), so writing the row would replace published remote values
 * with empty ones. The runner writes nothing and removes nothing for it (the
 * previous publication stays), logs no dd1758 'published' row, and the run
 * report carries its line; the next run retries it like any other record.
 */
export interface SkippedRecord {
	sectionId: number | string;
	/** Why — the outage states and components, authored for the report line. */
	reason: string;
}

/** One yielded unit of work — writers consume rows/records sequentially. */
export interface ResolvedBatch {
	section: SectionPlan;
	/** Frontier level: maxLevels for primaries, decreasing for linked batches. */
	level: number;
	/**
	 * A batch of the PRIMARY selection (the job's SQO), not a frontier drain.
	 * The section tipo cannot tell them apart: a self-linked section (types →
	 * related types) drains frontier batches of the primary's own tipo, holding
	 * records OUTSIDE the selection — counting those as progress overran the
	 * job's estimate before the run finished.
	 */
	primary: boolean;
	records: RecordIR[];
	rows: ProjectedRow[];
	/**
	 * rdf plans only (SectionPlan.rdfClass): one graph per PUBLISHED record —
	 * the document the rdf writer serialises (resolve/rdf_graph.ts). Absent
	 * for every other format.
	 */
	graphs?: RdfRecordDocument[];
	/** Records whose gate said 'unpublish' — writers remove their artifacts. */
	unpublishIds: (number | string)[];
	/**
	 * Publishable records held back this run (an external OUTAGE): no row, no
	 * graph, no unpublish — the previous publication stays (SkippedRecord).
	 */
	skipped: SkippedRecord[];
	/**
	 * The PRIMARY keyset position: the highest primary section_id fully
	 * processed (frontier batches repeat the final primary cursor). It is only
	 * that — the frontier does NOT re-derive from it: a resume restarts the
	 * primaries after it and takes the frontier from the job's run ledger
	 * (`ledger` below, ResolveOptions.resume — DIFF-1).
	 */
	cursor: number;
	errors: FieldResolutionError[];
	/**
	 * The run-state transitions (frontier queue/open, used) since the previous
	 * batch, in order — what the runner appends to the run ledger in this
	 * batch's own transaction (frontier_ledger.ts).
	 */
	ledger: readonly RunLedgerEvent[];
}

export interface ResolveOptions {
	/** The primary section to publish (must have a SectionPlan). */
	sectionTipo: string;
	/**
	 * Run-scoped publish timestamp, epoch SECONDS (parser_global::
	 * publication_unix_timestamp). Captured ONCE per run by the caller and
	 * reused on resume — determinism, never Date.now() per record.
	 */
	runStartedAt: number;
	/** Record selection (sanitized SQO). Default: every record of the section. */
	sqo?: Sqo;
	/** Keyset batch size (DEDALO_DIFFUSION_BATCH_RECORDS default 500). */
	batchSize?: number;
	/** Resume cursor: only primaries with section_id > this are selected. */
	afterSectionId?: number;
	/** PHP skip_publication_state_check: bypass the gate (everything publishes). */
	skipPublicationStateCheck?: boolean;
	/** Override plan.recursion.maxLevels (tests, CLI). */
	maxLevels?: number;
	/** Reuse an already-built virtual tree for the rewriter recovery pass. */
	tree?: VirtualDiffusionTree;
	/**
	 * The enqueuing principal (DIFF-01). When a non-admin, the primary selection
	 * applies their per-record projects filter so a section-wide diffuse publishes
	 * only their in-scope records. Omitted / global-admin ⇒ unscoped selection.
	 */
	principal?: Principal;
	/**
	 * Resume a run (DIFF-1): the frontier / used / publishable state replayed
	 * from the job's run ledger (frontier_ledger.ts replayFrontier). The
	 * primaries restart after `afterSectionId`; a key that was being drained
	 * finishes its remainder first; then the frontier drains on. Copied, never
	 * mutated.
	 */
	resume?: ResumeState;
	/**
	 * The job's cancel probe (RCY-247): asked BETWEEN RECORDS of a batch, at most
	 * once per STOP_PROBE_INTERVAL_MS. A yes throws `diffusion.cancelled` — the
	 * batch in flight is discarded (nothing of it reaches a target, the cursor
	 * stays at the last committed batch). Without it a batch whose records each
	 * cost minutes (an rdf link closure) could not be cancelled until it ended.
	 */
	shouldStop?: () => Promise<boolean> | boolean;
}

/** The least time between two cancel probes inside a batch (one DB read each). */
export const STOP_PROBE_INTERVAL_MS = 1000;

/** A throttled cancel probe: answers the caller's probe at most once per interval. */
export function throttledStopProbe(
	probe: (() => Promise<boolean> | boolean) | undefined,
	intervalMs: number = STOP_PROBE_INTERVAL_MS,
	now: () => number = Date.now,
): () => Promise<boolean> {
	if (probe === undefined) return async () => false;
	let askedAt = Number.NEGATIVE_INFINITY;
	return async () => {
		if (now() - askedAt < intervalMs) return false;
		askedAt = now();
		return await probe();
	};
}

// ---------------------------------------------------------------------------
// Run context — ALL mutable state of one resolvePublication call.
// ---------------------------------------------------------------------------

/** One field, compiled for execution (plan + recovered rewriter chain). */
interface PreparedField {
	field: FieldPlan;
	/** Effective transform chain (recovered full chain when rewriters exist). */
	steps: ParserStepConfig[];
	/**
	 * The ddo tree of the source chain: parent key ('' = root, else a hop
	 * step's tipo) → child steps in ddo_map order. The runtime twin of PHP
	 * resolve_chain's `$item->parent === $parent` filter.
	 */
	childrenByParent: Map<string, ResolveStep[]>;
	/** Leaf source columns (PHP build_datum_context 'columns' :1247-1308). */
	mergeColumns: MergeColumnRef[];
	/** parser_global::publication_unix_timestamp — data-independent constant. */
	isTimestampField: boolean;
	/** parser_global::merge_columns — deferred record-level synthetic value. */
	mergeColumnsOptions: Record<string, unknown> | null;
	/** Hop needs ancestor chains (ddo add_parents or a parents parser step). */
	needsAncestors: boolean;
	/** The `untranslated` option of the field's parents step (term_record.ts). */
	untranslated: UntranslatedRule;
	/** Terminal hop resolves to SECTION LABELS (map_locator_to_section_label). */
	hopEmitsSectionLabels: boolean;
	/** Hop runs get_diffusion_iconography (portal→scene→terms composite). */
	iconography: IconographyOptions | null;
	/** Unported per-hop component fns (relation-hop-fn warnings) — fail loud. */
	unsupportedHopFns: string[];
	/** The field's output ceiling in UTF-8 bytes (RCZ-179, fieldOutputMaxBytes). */
	outputMaxBytes: number;
}

/**
 * A field's output ceiling (RCZ-179): its MariaDB column's storage limit when the element
 * publishes into a MariaDB target and the column's type gives one (TEXT 64 KiB, MEDIUMTEXT
 * 16 MiB, VARCHAR(n) 4n bytes), else MEDIUMTEXT_STORAGE_BYTES — the widest text column the
 * SQL writer declares. A value past it could not be stored anyway.
 */
function fieldOutputMaxBytes(plan: PublicationPlan, field: FieldPlan): number {
	const column = isMariadbTargetFormat(plan.format) ? columnStorageBytes(field) : null;
	return column ?? MEDIUMTEXT_STORAGE_BYTES;
}

export interface RunContext {
	plan: PublicationPlan;
	/** The throttled cancel probe asked between records (RCY-247; throttledStopProbe). */
	stopRequested: () => Promise<boolean>;
	options: Required<Pick<ResolveOptions, 'sectionTipo' | 'runStartedAt'>> & ResolveOptions;
	parserCtx: ParserContext;
	maxLevels: number;
	batchSize: number;
	rewriterFns: ReadonlyMap<string, ExtraStepFn>;
	sectionPlans: Map<string, SectionPlan>;
	/** section_tipo → published table name (map_section_tipo_to_name lookup). */
	planTables: Map<string, string>;
	/** section_tipo → table-node is_publishable override (SectionPlan.publishable). */
	sectionPublishableOverride: Map<string, boolean | null>;
	preparedFields: Map<string, PreparedField>;
	/** section_tipo → matrix table name. */
	tableCache: Map<string, string | null>;
	/** section_tipo → component_publication tipo (null = none, always publishable). */
	publicationTipoCache: Map<string, string | null>;
	/** section_tipo → component_relation_parent tipo (ancestor walking). */
	parentTipoCache: Map<string, string | null>;
	/** `${section_tipo}:${section_id}` → loaded record (bounded, see loadRecords). */
	recordCache: Map<string, MatrixRecord | null>;
	/** `${untranslated rule}|${section_tipo}:${section_id}` → term record (parents chains).
	 * BOUNDED (setBoundedRunMemo, RECORD_CACHE_LIMIT — RCD-35 review): keyed per
	 * distinct target record, so a run over hundreds of thousands of thesaurus
	 * targets would otherwise grow it for the whole run. */
	termCache: Map<string, TermRecord | undefined>;
	/** `${section_tipo}:${section_id}` → ancestor chain (memoized, cycle-safe).
	 * BOUNDED like termCache (per distinct target record). */
	ancestorCache: Map<string, ResolvedLink[]>;
	/** `${record}|${section_filter}|${component_filter}|…|${service_filter}` → inverse-ref locators
	 * (relation_list::get_data — every mint/type column of one coin repeats
	 * the SAME related-mode query, so this cache is load-bearing). BOUNDED in
	 * entries AND total locators (LocatorRunMemo, RCD-35) — like the two below. */
	relationListCache: LocatorRunMemo<StoredLocator>;
	/** `${section_tipo}|${section_id}` → hierarchy1 root-term parent id (null = none).
	 * RUN-SCOPED on purpose: a module-level Map would outlive an edit to the
	 * hierarchy45 root-term portal and serve a stale parent for the process's
	 * whole life (and trips the module-state tripwire, WS-B/DEC-13). BOUNDED
	 * like termCache (per distinct record). */
	rootHierarchyParentCache: Map<string, number | null>;
	/** `${hop_tipo}|${owner_section_tipo}` → resolved inverse-question config
	 * (relation type + target sections). resolveIndexConfig rebuilds the FULL
	 * request_config per call when the component declares one (uncached,
	 * ontology-query heavy) — one resolution per (component, section) per run
	 * is the correct cost; the ontology is immutable for the run's duration. */
	relationIndexConfigCache: Map<string, IndexQuestion>;
	/** `${record}|${hop_tipo}|${relation_type}|${target_sections}` → computed
	 * inverse-index locators (relation_index hops — see relationIndexLocators).
	 * Keyed per hop tipo AND resolved filters: unlike relation_list, the query
	 * depends on the component (a section can carry several index components
	 * with different relation types / target scopes). */
	relationIndexCache: LocatorRunMemo<StoredLocator>;
	/** `${record}|${hop_tipo}` → computed child locators (relation_children
	 * hops — see relationChildrenLocators). Load-bearing, not cosmetic:
	 * getChildren sibling-orders IN PROCESS (one record read per child) when
	 * the section_map declares a thesaurus order. */
	relationChildrenCache: LocatorRunMemo<StoredLocator>;
	/** `${parent_tipo}|${parent_id}` → its ordered child keys (map_parent_to_norder, RCX-201). */
	siblingOrderMemo: SiblingOrderMemo;
	/** The next published-group ordinal (ValueMeta.chainGroup of a `level: group` hop):
	 * a nested hop runs once per parent record, so its own index would repeat. */
	nextGroup: number;
	/** record key → may the run's principal read this hop / link TARGET (RCY-242, bounded). */
	frontierTargetMemo: Map<string, boolean>;
	/** section_tipo → section_map thesaurus 'model' element tipo (typology). */
	typologyElementCache: Map<string, { tipo: string; model: string } | null>;
	/** section_tipo → dd_ontology term translations (section-label hop fn). BOUNDED like
	 * tableCache: the key is a stored locator's, which may name no section at all. */
	sectionLabelCache: Map<string, Record<string, string> | null>;
	/** text_area tipo → PAIRED component_geolocation tipo (get_geojson_data). */
	geoPairCache: Map<string, string | null>;
	/** `portal|section` pairs whose foreign iconography scenes this run already logged (RDA-812). */
	foreignScenesSaid?: Set<string>;
	/** svg tag locator → media-root-relative path (parse_tag_to_html, T0-10).
	 * RUN-SCOPED: the path reads the ontology and an `additional_path` value. */
	svgTagPathMemo: SvgTagPathMemo;
	/** `${section_tipo}|${section_id}|${tipo}` → the LIVE component_info items
	 * (info_value.ts — bounded; every field over one info component computes
	 * its widgets once per record per run). */
	infoItemsCache: Map<string, unknown[] | null>;
	/** The run seen by each embedded RDF plan (PublicationPlan.embeddedRdf), by element tipo. */
	embeddedRdf?: ReadonlyMap<string, RunContext>;
	/** rdf: dd1010 entity record + base IRIs resolved this run (rdf_graph.ts). */
	rdfBaseMemo: Map<string, string | null>;
	/** component_external terminal (external_value.ts): the run's emission —
	 * the remote rows each hop prefetches are parked here (one hop at a time). */
	externalEmission: EmissionContext;
	/** Missing component_external values of the record being processed, with
	 * the field they belong to — drained into its run error lines
	 * (drainExternalDegradations). Records are processed one at a time. */
	externalDegradations: (ExternalPublicationDegradation & {
		fieldId: string;
		columnName: string;
	})[];
	/** PHP is_used bitmask twin: records already emitted top-level this run. */
	usedRecords: Set<string>;
	/** PHP $datum_unresolved: `${level}:${section_tipo}` → queued ids (FIFO). */
	frontier: Map<string, Set<number | string>>;
	/**
	 * Run-state events not yet handed out (flushed into the next yielded batch's
	 * `ledger`). Mutated ONLY through enqueueFrontier / markUsed / the drain's
	 * open — every change to frontier and usedRecords.
	 */
	pendingLedger: RunLedgerEvent[];
}

/** Bound above which the record cache is dropped whole (O(1) eviction). */
const RECORD_CACHE_LIMIT = 8000;

/** The bound of a run's memos: the caller's (a gate's), or the default. */
const runMemoLimit = (ctx: { cacheLimit?: number }): number => ctx.cacheLimit ?? RECORD_CACHE_LIMIT;

/**
 * The default bound of EVERY per-run memo of the export walk (the atom run's
 * record + frontier caches, the export projection's own-children + parents
 * chains in export/atoms.ts). One number, the record cache's: a run is one
 * export, and an export of hundreds of thousands of records fans out over as
 * many distinct targets — an unbounded memo is a memory leak whose size is
 * the archive's. Every one of these maps is a pure memo (a cleared entry is
 * recomputed from the same inputs), so eviction costs re-reads, never output.
 */
export const EXPORT_RUN_CACHE_LIMIT = RECORD_CACHE_LIMIT;

/**
 * Insert into a bounded per-run memo — LEAST-RECENTLY-USED eviction: a NEW key
 * arriving at a full map evicts the OLDEST entry (Map insertion order, O(1)),
 * never the whole map. Clearing the whole map (the earlier posture) made a
 * working set larger than `limit` — one relation column citing 20k thesaurus
 * terms in random order across a 300k-record export — miss ~80% of the time
 * and re-issue a scope SQL probe / an ancestor walk per miss, the hot keys
 * shared by thousands of records included. Re-setting a present key refreshes
 * it (moves it to the young end); read with getBoundedRunMemo so a HIT
 * refreshes it too. The map never holds more than `limit` entries.
 */
export function setBoundedRunMemo<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
	if (map.has(key)) map.delete(key);
	else if (map.size >= limit) {
		const oldest = map.keys().next();
		if (oldest.done !== true) map.delete(oldest.value);
	}
	map.set(key, value);
}

/**
 * Read a bounded per-run memo (setBoundedRunMemo): a HIT moves the key to the
 * young end, so what the walk keeps using survives eviction. `undefined` =
 * absent (a stored `null` is a hit).
 */
export function getBoundedRunMemo<K, V>(map: Map<K, V>, key: K): V | undefined {
	if (!map.has(key)) return undefined;
	const value = map.get(key) as V;
	map.delete(key);
	map.set(key, value);
	return value;
}

const RECORD_KEY = recordKey;

/** The run's component_info env (info_value.ts): main lang, run principal, run memo. */
function infoEnvOf(ctx: RunContext): InfoPublicationEnv {
	return {
		// lang-law-exempt(diffusion.info_env.main_lang): a publication run follows its PLAN's langs, never a request's (the info law below); the install main data lang is the last resort of a plan with no main lang
		lang: ctx.plan.langPolicy.mainLang ?? config.lang.dataLangDefault,
		principal: ctx.options.principal,
		readMemo: (key) => getBoundedRunMemo(ctx.infoItemsCache, key),
		writeMemo: (key, items) =>
			setBoundedRunMemo(ctx.infoItemsCache, key, items, RECORD_CACHE_LIMIT),
	};
}

/**
 * The run's component_external env (external_value.ts) for one field: the
 * fetch lang is the plan's main lang (the info law above — never the trigger's
 * ambient lang), a missing value is recorded against the field.
 */
function externalEnvOf(ctx: RunContext, prepared: PreparedField): ExternalPublicationEnv {
	return {
		// lang-law-exempt(diffusion.external_env.main_lang): the fetch lang is the PLAN's main lang (the info law — never the trigger's ambient lang); the install main data lang is the last resort of a plan with no main lang
		lang: ctx.plan.langPolicy.mainLang ?? config.lang.dataLangDefault,
		emission: ctx.externalEmission,
		report: (degradation) => {
			ctx.externalDegradations.push({
				...degradation,
				fieldId: prepared.field.id,
				columnName: prepared.field.columnName,
			});
		},
	};
}

/** The report suffix of an outage line (the runner prints the line verbatim). */
const OUTAGE_SKIP_SUFFIX = ' — row SKIPPED (previous publication kept; retried by the next run)';

/**
 * Move the missing component_external values recorded while processing
 * `record` into its run error lines — the loud per-field channel the runner
 * reports (T1-42). A configuration state (disabled / misconfigured) publishes
 * the value empty for that locator, the field's other atoms kept. An OUTAGE
 * state (owner C49) returns the SkippedRecord the caller must honour: the
 * record's row is NOT produced this run (the previous publication stays), its
 * line says so, and the next run retries it.
 */
function drainExternalDegradations(
	ctx: RunContext,
	record: MatrixRecord,
	errors: FieldResolutionError[],
): SkippedRecord | null {
	const outages: string[] = [];
	for (const degradation of ctx.externalDegradations.splice(0)) {
		const outage = isExternalOutage(degradation.state);
		const what = `external_source:${degradation.state} ${degradation.tipo} ${degradation.sectionTipo}/${degradation.remoteId}`;
		if (outage) outages.push(what);
		errors.push({
			sectionTipo: record.section_tipo,
			sectionId: record.section_id,
			fieldId: degradation.fieldId,
			columnName: degradation.columnName,
			message: outage ? `${what}${OUTAGE_SKIP_SUFFIX}` : what,
		});
	}
	return outages.length === 0 ? null : { sectionId: record.section_id, reason: outages.join('; ') };
}

/** The report suffix of a field-failure hold-back (RCY-091). */
const FIELD_FAILURE_SKIP_SUFFIX =
	' — row SKIPPED (field could not be resolved; previous publication kept; retried by the next run)';

/**
 * A record whose FIELD failed to resolve is HELD BACK (RCY-091 / RCX-059 —
 * the C49 posture, extended from external outages to every field failure).
 * Writing the row would project the errored field as EMPTY over the value the
 * public site holds (ON DUPLICATE KEY UPDATE NULL): a transient fault — a
 * statement timeout, an unmaintained relation index — would blank a published
 * column for every record of the run while the job reported 'completed'. So
 * nothing is written and nothing removed for it (the previous publication
 * stays, ResolvedBatch.skipped), each failure line says so, and the next run
 * retries it. A DETERMINISTIC failure (an unported fn, a broken definition)
 * holds the record back on every run, loudly, until the definition is fixed.
 * ONE exception, never in `failedFields`: a MisconfiguredFieldError, whose field
 * cannot have held a value (misconfigured_field.ts) — reported, not withheld.
 */
function heldBackOnFieldFailures(
	record: MatrixRecord,
	failedFields: readonly FieldResolutionError[],
): SkippedRecord | null {
	if (failedFields.length === 0) return null;
	for (const failure of failedFields) failure.message += FIELD_FAILURE_SKIP_SUFFIX;
	return {
		sectionId: record.section_id,
		reason: `field resolution failed: ${failedFields.map((failure) => failure.columnName).join(', ')}`,
	};
}

/** The record's hold-back: an external OUTAGE and/or a failed field (both keep the previous publication). */
function heldBack(
	outage: SkippedRecord | null,
	fieldFailure: SkippedRecord | null,
): SkippedRecord | null {
	if (outage === null) return fieldFailure;
	if (fieldFailure === null) return outage;
	return { sectionId: outage.sectionId, reason: `${outage.reason}; ${fieldFailure.reason}` };
}

/**
 * THE run-state mutators (DIFF-1): every change to the frontier and the used
 * set goes through these, and each emits its ledger event only when the state
 * actually changed — so replaying the ledger (frontier_ledger.ts) rebuilds
 * exactly this state.
 *
 * NO queue-time publishable decision is carried (the PHP
 * dd_diffusion_api::$publishable_overrides snapshot is deliberately not
 * ported — WC-2026-09-30-diffusion-run-ledger). What PHP snapshotted is the
 * very gate resolveGate evaluates at drain time (the target section's
 * table-node override, else the record's own publication value), so the
 * snapshot adds nothing but STALENESS. Within one run the drain reads the
 * record through the run's memo anyway (loadRecords) — one run, one view. But a
 * snapshot REPLAYED on resume is days old (a cancelled job's ledger lives until
 * the purge; an admin requeue resumes it), and a stale "publish" fails OPEN: a
 * record a curator unpublished in between would be republished to the public
 * site. So the ledger carries no gate decision and the resumed drain asks the
 * gate against the record as it is NOW. Gate: diffusion_resume_ledger_native
 * ("stale publish").
 */
function enqueueFrontier(
	ctx: RunContext,
	level: number,
	sectionTipo: string,
	sectionId: number | string,
): void {
	const key = frontierKey(level, sectionTipo);
	const bucket = ctx.frontier.get(key);
	if (bucket === undefined) ctx.frontier.set(key, new Set([sectionId]));
	else if (!bucket.has(sectionId)) bucket.add(sectionId);
	else return;
	ctx.pendingLedger.push({ kind: 'queue', level, sectionTipo, sectionId });
}

function markUsed(ctx: RunContext, sectionTipo: string, sectionId: number | string): void {
	const key = RECORD_KEY(sectionTipo, sectionId);
	if (ctx.usedRecords.has(key)) return;
	ctx.usedRecords.add(key);
	ctx.pendingLedger.push({ kind: 'used', sectionTipo, sectionId });
}

/** The events since the previous batch — handed out with the batch being yielded. */
function takeLedger(ctx: RunContext): RunLedgerEvent[] {
	return ctx.pendingLedger.splice(0);
}

// ---------------------------------------------------------------------------
// Ontology lookups (cached per run; per-run maps, not module state)
// ---------------------------------------------------------------------------

async function publicationTipoOf(ctx: RunContext, sectionTipo: string): Promise<string | null> {
	const cached = ctx.publicationTipoCache.get(sectionTipo);
	if (cached !== undefined) return cached;
	const tipo = await findSectionComponentByModel(sectionTipo, 'component_publication');
	ctx.publicationTipoCache.set(sectionTipo, tipo);
	return tipo;
}

async function _parentTipoOf(ctx: RunContext, sectionTipo: string): Promise<string | null> {
	const cached = ctx.parentTipoCache.get(sectionTipo);
	if (cached !== undefined) return cached;
	const tipo = await findSectionComponentByModel(sectionTipo, 'component_relation_parent');
	ctx.parentTipoCache.set(sectionTipo, tipo);
	return tipo;
}

/** The record-loading slice of RunContext (a gate builds only this much of it). */
interface RecordLoadContext {
	tableCache: Map<string, string | null>;
	recordCache: Map<string, MatrixRecord | null>;
	/** The run's memo bound (absent: RECORD_CACHE_LIMIT). */
	cacheLimit?: number;
}

/**
 * section_tipo → matrix table, memoized BOUNDED (RCZ-301): since RCY-063 the key is any
 * section_tipo string an editor writes in a text mark (a dangling address is legal), so the
 * key space grows with the archive's text, not with the ontology — an LRU like every other
 * record/data-keyed memo, a stored null (no such section) included. The CLASSIFYING read
 * (RDA-1535): these are the sections a record LINKS to, and one of them naming a table outside
 * this version's set holds no record — it must not refuse the record that links to it. The
 * section a run publishes is asked through the refusing door (processBatch).
 */
async function matrixTableOf(ctx: RecordLoadContext, sectionTipo: string): Promise<string | null> {
	const cached = getBoundedRunMemo(ctx.tableCache, sectionTipo);
	if (cached !== undefined) return cached;
	const table = await findRecordTable(sectionTipo);
	setBoundedRunMemo(ctx.tableCache, sectionTipo, table, runMemoLimit(ctx));
	return table;
}

/**
 * The table a LINKED or POINTING section's records are read from; null = its ontology names a
 * table this version does not hold (RDA-1535): the section holds no record here, so a link to
 * it is a gone record's — never a refusal of the healthy record that carries the link. A
 * section that declares no table keeps the PHP fallback ('matrix').
 */
async function linkedRecordTable(sectionTipo: string): Promise<string | null> {
	const verdict = await getSectionTableVerdict(sectionTipo);
	return verdict.kind === 'table' ? (verdict.table ?? 'matrix') : null;
}

// ---------------------------------------------------------------------------
// Record loading (batched + memoized)
// ---------------------------------------------------------------------------

/** Load records of ONE section by ids — one IN query for the cache misses. */
async function loadRecords(
	ctx: RunContext,
	sectionTipo: string,
	sectionIds: (number | string)[],
): Promise<Map<string, MatrixRecord | null>> {
	const out = new Map<string, MatrixRecord | null>();
	const missing: number[] = [];
	for (const id of sectionIds) {
		const key = RECORD_KEY(sectionTipo, id);
		if (ctx.recordCache.has(key)) {
			out.set(key, ctx.recordCache.get(key) ?? null);
		} else {
			// A matrix ADDRESS only: Number('010') would load LOCAL record 10 for a
			// padded external remote id (the shared conversion rule).
			const address = canonicalizeStoredSectionId(id);
			if (isSectionId(address)) missing.push(address);
			else out.set(key, null);
		}
	}
	if (missing.length > 0) {
		const table = await matrixTableOf(ctx, sectionTipo);
		if (ctx.recordCache.size > RECORD_CACHE_LIMIT) ctx.recordCache.clear();
		if (table === null) {
			for (const id of missing) {
				const key = RECORD_KEY(sectionTipo, id);
				ctx.recordCache.set(key, null);
				out.set(key, null);
			}
		} else {
			const loaded = await readMatrixRecords(table, sectionTipo, missing);
			const byId = new Map(loaded.map((record) => [Number(record.section_id), record]));
			for (const id of missing) {
				const key = RECORD_KEY(sectionTipo, id);
				const record = byId.get(id) ?? null;
				ctx.recordCache.set(key, record);
				out.set(key, record);
			}
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// Publication gate (fail-closed)
// ---------------------------------------------------------------------------

/**
 * Live gate on a LOADED record: the ONE flag rule (core/diffusion_bridge/
 * publication_flag.ts — shared with the unpublish verdict, record_verdict.ts),
 * with this run's memoized publication-component lookup.
 */
async function isRecordPublishable(ctx: RunContext, record: MatrixRecord): Promise<boolean> {
	return isFlaggedPublishable(record, await publicationTipoOf(ctx, record.section_tipo));
}

/**
 * The synthetic field id a gate-resolution failure is reported under. Not a real
 * field: it exists so a removal caused by an ERROR is legible in the same list
 * the operator already reads for field failures (P2-13 / PUB-07).
 */
const PUBLICATION_GATE_ERROR_FIELD = '(publication gate)';

/**
 * The full gate priority chain (process_datum :1063-1120), fail-closed.
 *
 * A DECIDED 'unpublish' AND A FAILED ONE ARE NOT THE SAME FACT (P2-13 / PUB-07).
 * `'unpublish'` flows to `session.removeRecords` — removal of rows from the
 * PUBLIC heritage website. Failing closed is the right direction and stays; what
 * was wrong is that the catch was bare, so a resolution error was
 * indistinguishable from a curator's decision to unpublish. The operator saw
 * rows disappear with no reason recorded anywhere.
 *
 * So the failure is RETURNED, and the caller puts it in the batch's error list —
 * the job's error list is the operator's only view of a partial publication.
 *
 * EXPORTED for the gate that proves the catch actually runs. The audit's finding
 * was not only that the branch was silent but that it had ZERO EXECUTIONS in a
 * full-suite coverage run: the two tests named "publication gate (fail-closed…)"
 * exercise the decision paths and never force a throw. A branch that decides
 * whether heritage rows leave a public website should not be reachable only in
 * production. Gate: test/unit/diffusion_publication_gate_native.test.ts.
 */
export async function resolveGate(
	ctx: RunContext,
	record: MatrixRecord,
): Promise<{ status: 'publish' | 'unpublish'; failure?: string }> {
	if (ctx.options.skipPublicationStateCheck === true) return { status: 'publish' };
	try {
		const override = ctx.sectionPublishableOverride.get(record.section_tipo);
		if (override === true) return { status: 'publish' };
		if (override === false) return { status: 'unpublish' };
		return { status: (await isRecordPublishable(ctx, record)) ? 'publish' : 'unpublish' };
	} catch (error) {
		// Fail-closed (spec §8.5): a gate resolution error NEVER publishes — but it
		// says so, loudly and once, naming the record it could not decide. The thrown
		// value goes to the log; the run report carries the registered sentence (P2-23).
		const message = reportFailureText(error, {
			subsystem: 'diffusion',
			coordinates: {
				section_tipo: record.section_tipo,
				section_id: record.section_id,
				field: PUBLICATION_GATE_ERROR_FIELD,
			},
		});
		console.warn(
			`[diffusion] publication gate FAILED for ${record.section_tipo}/${record.section_id} — ` +
				`failing closed (the record will be REMOVED from the public site): ${message}`,
		);
		return { status: 'unpublish', failure: message };
	}
}

/**
 * The gate as BOTH record paths ask it (sql rows and rdf documents), a failure already in the
 * errors: the SAME channel a field failure uses, so an operator reading the run report sees
 * "this record was removed because the gate could not be resolved", never a silent disappearance.
 */
async function gateRecord(
	ctx: RunContext,
	record: MatrixRecord,
): Promise<{ status: 'publish' | 'unpublish'; errors: FieldResolutionError[] }> {
	const gate = await resolveGate(ctx, record);
	const errors: FieldResolutionError[] = [];
	if (gate.failure !== undefined) {
		errors.push({
			sectionTipo: record.section_tipo,
			sectionId: record.section_id,
			fieldId: PUBLICATION_GATE_ERROR_FIELD,
			columnName: PUBLICATION_GATE_ERROR_FIELD,
			message: `publication gate unresolved, failing closed (record REMOVED from the public site): ${gate.failure}`,
		});
	}
	return { status: gate.status, errors };
}

// ---------------------------------------------------------------------------
// Terms + ancestors (parents rewriter inputs)
// ---------------------------------------------------------------------------

/**
 * The published term of a record, memoized per run (term_record.ts owns the
 * rules; this wires the run's reads to it).
 */
async function termRecordOf(
	ctx: RunContext,
	sectionTipo: string,
	sectionId: number | string,
	untranslated: UntranslatedRule,
): Promise<TermRecord | undefined> {
	const key = `${untranslated}|${RECORD_KEY(sectionTipo, sectionId)}`;
	// has() first: a stored `undefined` (no term) is a hit.
	if (ctx.termCache.has(key)) return getBoundedRunMemo(ctx.termCache, key);
	const term = await resolveTermRecord(
		{ sectionTipo, sectionId },
		{
			langs: ctx.parserCtx.langs,
			mainLang: ctx.parserCtx.mainLang ?? null,
			untranslated,
			partsOf: (target) => termPartsOf(ctx, target),
			allowed: (target) => frontierTargetAllowed(ctx, target.sectionTipo, target.sectionId),
		},
	);
	setBoundedRunMemo(ctx.termCache, key, term, RECORD_CACHE_LIMIT);
	return term;
}

/** The record's section_map term components, read. Null = no term, or no record. */
async function termPartsOf(ctx: RunContext, target: TermTarget): Promise<TermPart[] | null> {
	const { sectionTipo, sectionId } = target;
	const tipos = await getTermTipos(sectionTipo, 'thesaurus');
	if (tipos.length === 0) return null;
	const record = (await loadRecords(ctx, sectionTipo, [sectionId])).get(
		RECORD_KEY(sectionTipo, sectionId),
	);
	if (record === null || record === undefined) return null;
	const parts: TermPart[] = [];
	for (const tipo of tipos) {
		const model = await getModelByTipo(tipo);
		if (model !== null) parts.push(await termPartOf(ctx, target, record, tipo, model));
	}
	return parts;
}

/** A stored term value as text: component_number stores a number, every other text family a string. */
function storedTermText(value: unknown): string | null {
	if (typeof value === 'number') return String(value);
	return typeof value === 'string' ? value : null;
}

/** One stored item of a term component. */
type TermComponentItem = StoredLocator & { lang?: string | null; value?: unknown };

/** One term component: its stored texts, the records it links, or its flat rendering. */
async function termPartOf(
	ctx: RunContext,
	target: TermTarget,
	record: MatrixRecord,
	tipo: string,
	model: string,
): Promise<TermPart> {
	const items = (readComponentItems(record, tipo, model) ?? []) as TermComponentItem[];
	if (storesRelationLocators(model)) return linkedTermPart(items);
	if (getFlatValueFamily(model) === 'string') return textTermPart(ctx, items);
	return renderedTermPart(ctx, target, tipo);
}

function linkedTermPart(items: readonly TermComponentItem[]): TermPart {
	const targets: TermTarget[] = [];
	for (const item of items) {
		if (typeof item?.section_tipo !== 'string' || item.section_id == null) continue;
		targets.push({ sectionTipo: item.section_tipo, sectionId: item.section_id });
	}
	return { kind: 'targets', targets };
}

/** A term may be a text area: the address of its tag marks is judged as in any public text. */
async function textTermPart(
	ctx: RunContext,
	stored: readonly TermComponentItem[],
): Promise<TermPart> {
	const allowed = textLinkVerdictOf(ctx);
	const items: { lang: string; value: string }[] = [];
	for (const item of stored) {
		const text = storedTermText(item?.value);
		if (text === null) continue;
		items.push({
			lang: item.lang ?? 'lg-nolan',
			value: await withholdMarkAddresses(text, allowed),
		});
	}
	return { kind: 'text', items };
}

/** A component of another family, rendered per language by the core flat reader. */
async function renderedTermPart(
	ctx: RunContext,
	target: TermTarget,
	tipo: string,
): Promise<TermPart> {
	const byLang: Record<string, string> = {};
	for (const lang of ctx.parserCtx.langs) {
		const text = await getDdoValueByLocator(
			{ section_tipo: target.sectionTipo, section_id: target.sectionId },
			[tipo],
			undefined,
			lang,
			{ frontier: runCellFrontier(ctx) },
		);
		byLang[lang] = await withholdMarkAddresses(text, textLinkVerdictOf(ctx));
	}
	return { kind: 'rendered', byLang };
}

/**
 * The dd560 label of each iri item on this record — the RULE lives in
 * component_iri/resolve_title.ts; this supplies the resolver's own record and
 * value seams to it.
 */
async function iriTitlesByItemId(
	ctx: RunContext,
	record: MatrixRecord,
	iriTipo: string,
): Promise<Map<string, string>> {
	return resolveIriTitles(record, iriTipo, iriFrameLabelReader(iriFrameLabelDepsOf(ctx)));
}

/**
 * The run's iri label reads: the frame TARGET judged by the frontier, the label
 * TEXT's addresses by the text-link verdict (RCY-063). Exported so the gate
 * reads the verdict this sink really holds (diffusion_text_link_published).
 */
export function iriFrameLabelDepsOf(ctx: RunContext): IriFrameLabelDeps {
	return {
		allowed: (sectionTipo, sectionId) => frontierTargetAllowed(ctx, sectionTipo, sectionId),
		textAllowed: textLinkVerdictOf(ctx),
		loadRecord: async (sectionTipo, sectionId) =>
			(await loadRecords(ctx, sectionTipo, [sectionId])).get(RECORD_KEY(sectionTipo, sectionId)) ??
			null,
	};
}

/**
 * Stored iri items with their titles.
 *
 * `viaParser` (the field formats its links with parser_iri): the title is the
 * dd560 label and nothing else — an item with no label publishes none, so a
 * stored one is REMOVED (component_iri/resolve_title.ts).
 *
 * Otherwise the field publishes the raw item: a stored title is kept verbatim,
 * and an item holding none takes its label. The title lives in the label frame,
 * no longer beside the iri, so publishing the item alone lost it
 * (WC-2026-12-24-diffusion-raw-iri-title).
 */
function withIriTitles(
	items: readonly unknown[],
	titles: ReadonlyMap<string, string>,
	viaParser: boolean,
): unknown[] {
	return items.map((entry) => {
		if (entry === null || typeof entry !== 'object') return entry;
		const item = entry as Record<string, unknown>;
		const label = titles.get(String(item.id));
		if (!viaParser) {
			return label === undefined || Object.hasOwn(item, 'title') ? item : { ...item, title: label };
		}
		if (label !== undefined) return { ...item, title: label };
		const { title: _dropped, ...withoutTitle } = item;
		return withoutTitle;
	});
}

/** The reads an iri label frame needs (iriTitlesByItemId wires the run's). */
export interface IriFrameLabelDeps {
	/** The DIFF-C frontier for the frame TARGET (a reached record). */
	allowed: (sectionTipo: string, sectionId: number | string) => Promise<boolean>;
	/** The verdict for a record the label TEXT addresses (textLinkVerdictOf — RCY-063). */
	textAllowed: (sectionTipo: string, sectionId: number | string) => Promise<boolean>;
	loadRecord: (sectionTipo: string, sectionId: number | string) => Promise<MatrixRecord | null>;
}

/**
 * The dd560 label reader: the frame's TARGET is another record whose label
 * values are published as the iri title (row and rdf document alike), so it is
 * a REACHED target (RCY-242 class, review S3): one the run's principal may not
 * read yields NO title and is never loaded. Gate: diffusion_reached_target_frontier.
 */
export function iriFrameLabelReader(
	deps: IriFrameLabelDeps,
): (frame: {
	sectionTipo: string;
	sectionId: number | string;
	frameTipo: string;
	labelTipos: readonly string[];
}) => Promise<string | null> {
	return async (frame) => {
		if (!(await deps.allowed(frame.sectionTipo, frame.sectionId))) return null;
		const target = await deps.loadRecord(frame.sectionTipo, frame.sectionId);
		if (target === null) return null;
		const parts: string[] = [];
		for (const labelTipo of frame.labelTipos) {
			const model = (await getNode(labelTipo))?.model;
			if (typeof model !== 'string') continue;
			// A label is NOT a direct read: v6 reaches it through the frame's grid
			// value, which never calls get_valor — so it is NOT trimmed (see the
			// component_input_text branch of defaultPublicationValue).
			const atoms = await publicPublicationValue(
				target,
				labelTipo,
				model,
				{ sourceId: frame.frameTipo, tipo: labelTipo },
				deps.textAllowed,
				{ __via_label: true },
			);
			// v6 loads the frame in DEDALO_DATA_NOLAN (:534), so a nolan value wins
			// over a translated one; the joiner is get_grid_value's default
			// fields_separator.
			const preferred = atoms.find((atom) => atom.lang === null) ?? atoms[0];
			const raw = preferred?.kind === 'scalar' ? preferred.value : null;
			if (typeof raw === 'string' && raw !== '') parts.push(raw);
		}
		return parts.length > 0 ? parts.join(', ') : null;
	};
}

/**
 * The node's typology term id — PHP resolve_map_node_data (:2245-2270): the
 * section_map thesaurus 'model' element (a component_select on the term
 * record) is read and its FIRST stored locator identifies the typology node;
 * "{section_tipo}_{section_id}" of that locator is what the parents
 * rewriter's parent_end_by_typology_term_id truncation compares against.
 */
async function typologyTermIdOf(
	ctx: RunContext,
	sectionTipo: string,
	sectionId: number | string,
): Promise<string | null> {
	let element = ctx.typologyElementCache.get(sectionTipo);
	if (element === undefined) {
		element = null;
		const raw = await getSectionMapValue(sectionTipo, 'thesaurus', 'model');
		const tipo = Array.isArray(raw) ? raw[0] : raw;
		if (typeof tipo === 'string' && tipo !== '') {
			const model = await getModelByTipo(tipo);
			if (model !== null) element = { tipo, model };
		}
		ctx.typologyElementCache.set(sectionTipo, element);
	}
	if (element === null) return null;
	const loaded = await loadRecords(ctx, sectionTipo, [sectionId]);
	const record = loaded.get(RECORD_KEY(sectionTipo, sectionId)) ?? null;
	if (record === null) return null;
	const items = (readComponentItems(record, element.tipo, element.model) ?? []) as StoredLocator[];
	const first = items.find(
		(locator) =>
			locator !== null &&
			typeof locator === 'object' &&
			typeof locator.section_tipo === 'string' &&
			locator.section_id !== undefined &&
			locator.section_id !== null,
	);
	return first === undefined ? null : `${first.section_tipo}_${first.section_id}`;
}

/**
 * [self, parent, grandparent, …, root] with prefetched terms — the TS twin of
 * component_relation_common::add_parents (component_relation_common.php
 * :2124-2202): self node first, then component_relation_parent::
 * get_parents_recursive's unique-ancestor DFS (src/core/relations/parent.ts —
 * the SAME engine the tree uses; diamond-safe, cycle-recording). Memoized per
 * run: thesaurus targets repeat thousands of times per publication.
 */
async function ancestorChainOf(
	ctx: RunContext,
	link: ResolvedLink,
	untranslated: UntranslatedRule,
): Promise<ResolvedLink[]> {
	const selfKey = `${untranslated}|${RECORD_KEY(link.sectionTipo, link.sectionId)}`;
	const cached = getBoundedRunMemo(ctx.ancestorCache, selfKey);
	if (cached !== undefined) return cached;
	const chain = await buildAncestorChain(link, {
		parentsOf: async (sectionTipo, sectionId) =>
			(await getParentsRecursive(sectionId, sectionTipo)).ancestors,
		nodeOf: async (sectionTipo, sectionId) => {
			const node: ResolvedLink = { sectionTipo, sectionId };
			const term = await termRecordOf(ctx, sectionTipo, sectionId, untranslated);
			if (term !== undefined) {
				node.term = term.byLang;
				if (term.targetSections.length > 0) node.termSections = term.targetSections;
			}
			node.typologyTermId = await typologyTermIdOf(ctx, sectionTipo, sectionId);
			return node;
		},
		allowed: (sectionTipo, sectionId) => frontierTargetAllowed(ctx, sectionTipo, sectionId),
	});
	setBoundedRunMemo(ctx.ancestorCache, selfKey, chain, RECORD_CACHE_LIMIT);
	return chain;
}

/** The reads one ancestor chain needs — the run's seams (ancestorChainOf), a test's fakes. */
export interface AncestorChainDeps {
	/** Every unique ancestor of a record (component_relation_parent DFS). */
	parentsOf: (
		sectionTipo: string,
		sectionId: number | string,
	) => Promise<readonly { section_tipo?: unknown; section_id?: unknown }[]>;
	/** One node with its prefetched term — a READ of that record. */
	nodeOf: (sectionTipo: string, sectionId: number | string) => Promise<ResolvedLink>;
	/** The DIFF-C frontier verdict for a reached record (frontierTargetAllowed). */
	allowed: (sectionTipo: string, sectionId: number | string) => Promise<boolean>;
}

/**
 * [self, …ancestors] — an ancestor is a REACHED target (RCY-242): its term is
 * published into the owner's row, so one the run's principal may not read is
 * DROPPED before it is read (nodeOf never called — no term, no typology). The
 * self node is the hop target, already admitted by resolveHop. Gate:
 * diffusion_reached_target_frontier.
 */
export async function buildAncestorChain(
	link: ResolvedLink,
	deps: AncestorChainDeps,
): Promise<ResolvedLink[]> {
	const chain: ResolvedLink[] = [await deps.nodeOf(link.sectionTipo, link.sectionId)];
	for (const ancestor of await deps.parentsOf(link.sectionTipo, link.sectionId)) {
		const sectionTipo = ancestor.section_tipo;
		const sectionId = ancestor.section_id;
		if (
			typeof sectionTipo !== 'string' ||
			(typeof sectionId !== 'number' && typeof sectionId !== 'string')
		) {
			continue;
		}
		if (!(await deps.allowed(sectionTipo, sectionId))) continue;
		chain.push(await deps.nodeOf(sectionTipo, sectionId));
	}
	return chain;
}

// ---------------------------------------------------------------------------
// Custom ddo fns (PHP fn dispatch, component_common :3274-3326)
// ---------------------------------------------------------------------------

/**
 * get_diffusion_data_info (PHP common::get_diffusion_data_info :777-788):
 * the element's identity object wrapped under handle 'a'. Downstream parsers
 * (get_section_tipo / get_term_id) read the locator half, so a one-link chain
 * atom on the CURRENT record is the exact equivalent.
 */
function infoAtomOf(record: MatrixRecord, componentTipo: string): MetaValueIR {
	return {
		kind: 'chain',
		links: [{ sectionTipo: record.section_tipo, sectionId: record.section_id }],
		lang: null,
		meta: { sourceId: 'a', tipo: componentTipo },
	};
}

/**
 * The RUN-STATE a component ddo fn may consult. Narrow on purpose: everything
 * else a fn needs comes from the record and the step, which is what lets this
 * dispatch be exercised without a run (and therefore without a database).
 */
export interface ComponentFnEnv {
	/** The published field's output ceiling (PreparedField.outputMaxBytes; absent = MEDIUMTEXT). */
	outputMaxBytes?: number | undefined;
	/** plan.langPolicy.langs — the diffusion langs a per-lang fn emits for. */
	langs: readonly string[];
	/** text_area tipo → its PAIRED component_geolocation tipo (run-cached). */
	pairedGeolocationTipo: (textAreaTipo: string) => Promise<string | null>;
	/** The run's svg tag path memo (parse_tag_to_html — RunContext.svgTagPathMemo). */
	svgTagPathMemo: SvgTagPathMemo;
	/**
	 * The run's verdict for a record a published TEXT addresses (textLinkVerdictOf:
	 * the DIFF-C frontier AND the record is published — RCY-063): parse_tag_to_html's
	 * svg glyph record, a v5 reference tag's locator target, every address mark.
	 * Refused = contributes nothing. Absent (a bare env: no principal) = allowed.
	 */
	targetAllowed?: (sectionTipo: string, sectionId: number | string) => Promise<boolean>;
	/**
	 * map_target_section_tipo: section tipo → the table name the element
	 * publishes it under (PublicationPlan.targetSectionTables, compiled), null
	 * when the element publishes no table for it.
	 */
	targetSectionTableOf: (sectionTipo: string) => string | null;
	/**
	 * map_parent_to_norder: the run's per-parent ordered-children memo
	 * (RunContext.siblingOrderMemo — RCX-201); a bare env gets a throwaway one.
	 */
	siblingOrderMemo?: SiblingOrderMemo;
}

/**
 * map_section_id_to_subtitles_url (PHP diffusion_fn :311-339 +
 * shared/class.subtitles.php::get_subtitles_url :682-720): the publication
 * server's subtitles ENDPOINT, one URL per diffusion language. This is NOT the
 * media-tree .vtt file URL (core/media/path.ts subtitlesUrl): the published
 * value points at `publication/server_api/v1/subtitles/`, which renders the
 * transcript on demand for the requested language and time code — which is why
 * the field is language-tagged and carries no file extension.
 *
 * The base is the application web root, the same `/dedalo` prefix every other
 * URL this engine builds is rooted at (server.ts APP_ENTRY_PATH,
 * config media webBase `/dedalo/<mediaDir>`), and it reproduces the value the
 * ontology node itself documents in `properties->process->output_sample`
 * (rsc546: '/dedalo/publication/server_api/v1/subtitles/?section_id=1&lang=lg-eng').
 */
const SUBTITLES_ENDPOINT_BASE = '/dedalo/publication/server_api/v1/subtitles/';

export function subtitlesUrlAtoms(
	sectionId: number | string,
	langs: readonly string[],
	meta: ValueMeta,
): MetaValueIR[] {
	return langs.map((lang) => ({
		kind: 'scalar' as const,
		value: `${SUBTITLES_ENDPOINT_BASE}?section_id=${sectionId}&lang=${lang}`,
		lang,
		meta,
	}));
}

/**
 * diffusion_fn::map_target_section_tipo (PHP :75-150): the component's value
 * names a section (hierarchy53 'on1'); the published value is the table name
 * the element publishes that section under ('ts_onomastic'), looked up in the
 * COMPILED map (the resolver never walks dd_ontology). The first non-empty
 * stored string is the value (the component is single-valued); empty value or
 * no table = PHP's null value = no atoms. Lang-neutral.
 * WC: engineering/wire_contract/WC-2026-11-12-diffusion-map-target-section-tipo.md
 */
function targetSectionTableAtoms(
	env: ComponentFnEnv,
	record: MatrixRecord,
	step: Extract<ResolveStep, { kind: 'component' }>,
	meta: ValueMeta,
): MetaValueIR[] {
	const stored = (readComponentItems(record, step.tipo, step.model) ?? []) as { value?: unknown }[];
	const sectionTipo = stored
		.map((item) => item?.value)
		.find((value): value is string => typeof value === 'string' && value !== '');
	if (sectionTipo === undefined) return [];
	const tableName = env.targetSectionTableOf(sectionTipo);
	return tableName === null ? [] : [{ kind: 'scalar', value: tableName, lang: null, meta }];
}

/** Own-key lookup in the compiled map (a stored value is record data: never reach the prototype). */
function targetSectionTableOf(plan: PublicationPlan, sectionTipo: string): string | null {
	const tables = plan.targetSectionTables;
	return tables !== undefined && Object.hasOwn(tables, sectionTipo)
		? (tables[sectionTipo] ?? null)
		: null;
}

/**
 * The run's ComponentFnEnv — the ONE place the run state is wired into the fn
 * dispatch (exported so the wiring is gated against a compiled plan, not a
 * test-written stub: diffusion_compile_degrade_native).
 */
export function componentFnEnvOf(ctx: RunContext, outputMaxBytes?: number): ComponentFnEnv {
	return {
		outputMaxBytes,
		langs: ctx.plan.langPolicy.langs,
		pairedGeolocationTipo: (textAreaTipo) => pairedGeolocationTipoOf(ctx, textAreaTipo),
		svgTagPathMemo: ctx.svgTagPathMemo,
		targetAllowed: textLinkVerdictOf(ctx),
		targetSectionTableOf: (sectionTipo) => targetSectionTableOf(ctx.plan, sectionTipo),
		siblingOrderMemo: ctx.siblingOrderMemo,
	};
}

/**
 * How each value PRODUCER that is not a plain relation hop stands to the DIFF-C
 * frontier (RCY-242 class, review S2 — the carve-out lives NEXT TO THE CODE,
 * not only in the spec). Keys: every `case` of resolveComponentFnAtoms, every
 * ported hop fn, and the component_info door. The gate
 * (diffusion_reached_target_frontier) derives the fn set from this file's
 * source, so a new producer cannot ship unclassified, and it PINS the
 * `ungated` set (shrink-only — closing one edits the pin, adding one is red).
 *
 * - `own`: reads the owner record, the ontology or the plan only — nothing of
 *   another record reaches the public value (the gate RUNS each dispatched one
 *   on an in-memory owner with only the env's pure seams).
 * - `frontier`: its cross-record reads pass frontierTargetAllowed; `gate`
 *   names its end-to-end leg ('<file> › <test title prefix>', checked to exist).
 * - `ungated`: reads another record WITHOUT the frontier; the reason says what
 *   of it can reach the public value and why that is accepted for now.
 *
 * `publication` is the other question, asked of every principal (RDA-117): may a
 * record flagged NOT public lend this value? `checked` = the run's publication
 * judgement is asked of each record it reads; `unchecked` is pinned like `ungated`.
 */
export const FN_PRODUCER_FRONTIER: Readonly<
	Record<
		string,
		{
			reach: 'own' | 'frontier' | 'ungated';
			publication: 'own' | 'checked' | 'unchecked';
			reason: string;
			gate?: string;
		}
	>
> = {
	get_diffusion_data_info: {
		reach: 'own',
		publication: 'own',
		reason: "the owner record's own address",
	},
	map_target_section_tipo: {
		reach: 'own',
		publication: 'own',
		reason: 'the compiled plan table map',
	},
	map_section_id_to_subtitles_url: {
		reach: 'own',
		publication: 'own',
		reason: "the owner's id + plan langs",
	},
	get_plain_text: {
		reach: 'own',
		publication: 'own',
		reason: "the owner's own text, its tags removed",
	},
	get_geojson_data: {
		reach: 'own',
		publication: 'own',
		reason: "the owner's PAIRED geolocation slice",
	},
	get_geolocation_data: {
		reach: 'own',
		publication: 'own',
		reason: "the owner's PAIRED geolocation slice",
	},
	map_locator_to_section_label: {
		reach: 'own',
		publication: 'own',
		reason: "the target SECTION's ontology label — no record is read",
	},
	get_diffusion_iconography: {
		reach: 'frontier',
		publication: 'checked',
		reason:
			'scenes, their terms (an address-less term refused) and every record a term LABEL ' +
			'crosses into pass frontierTargetAllowed (iconographyAtoms, runCellFrontier); a scene or term ' +
			'the run would not publish lends nothing (hopTargetPublishable)',
		gate: 'diffusion_frontier_scope_native.test.ts › LAW 5 — the iconography hop fn: a scene the scoped caller cannot read projects NO value',
	},
	parse_tag_to_html: {
		reach: 'frontier',
		publication: 'checked',
		reason:
			"an svg tag's glyph MEDIA PATH reads the svg RECORD (its additional_path shapes the URL): " +
			'the record is asked of frontierTargetAllowed first (env.targetAllowed = textLinkVerdictOf → core ' +
			'renderTagsWithResolvedSvg `reachable`); refused = never read, src=""; an unpublished one is blanked too (RCY-063).',
		gate: 'diffusion_reached_target_frontier.test.ts › parse_tag_to_html + v5 references: a refused svg glyph record',
	},
	get_diffusion_v5_references_html: {
		reach: 'frontier',
		publication: 'checked',
		reason:
			"re-inlines the owner's stored reference locators: a locator whose TARGET the run may not " +
			'read is not inlined (its tag stays as stored, as one with no locator); then the ' +
			'parse_tag_to_html svg path above, through the same frontier.',
		gate: 'diffusion_reached_target_frontier.test.ts › parse_tag_to_html + v5 references: a refused svg glyph record',
	},
	map_parent_to_norder: {
		reach: 'ungated',
		publication: 'unchecked',
		reason:
			"publishes the owner's own ORDINAL among its parent's children: no sibling value is " +
			'published, but unreadable siblings are counted (the number can reveal they exist).',
	},
	component_info: {
		reach: 'ungated',
		publication: 'unchecked',
		reason:
			'the widget registry computes under the RUN principal (InfoPublicationEnv.principal); what ' +
			'a widget aggregates is scoped by the widget, not by this frontier.',
	},
};

/**
 * Resolve ONE component ddo that declares a custom `fn` (PHP
 * component_common::get_diffusion_data :3270-3326 fn branch).
 *
 * THE RULE (audit 2026-08 §5.3): a fn this engine has not ported is a LOUD
 * per-field error, never an empty emission. PHP logs an ERROR and returns a
 * null-valued dd object; the published artifact is the same empty column
 * either way, but under TS the log had nowhere to go — `validate` reported the
 * element clean and the run reported success. That combination published the
 * AV subtitles column (rsc546, map_section_id_to_subtitles_url) as silently
 * empty on every oral-history run. Throwing here surfaces the field in
 * ResolvedBatch.errors → the job's error list, which is the operator's only
 * view of a partial publication.
 *
 * The throw is the DEFAULT: every ported fn returns before it. Adding a fn
 * means adding a branch — there is no path that quietly yields nothing.
 *
 * Ledger: engineering/wire_contract/WC-2026-08-09-diffusion-degradation-and-loud-ddo-fns.md
 * Gate: test/unit/diffusion_compile_degrade_native.test.ts
 */
export async function resolveComponentFnAtoms(
	env: ComponentFnEnv,
	record: MatrixRecord,
	step: Extract<ResolveStep, { kind: 'component' }>,
): Promise<MetaValueIR[]> {
	// D3 (RCY-319): the fn door reads the stored slice itself — same refusal.
	refuseSecretValuePublication(step.tipo, step.model);
	const meta: ValueMeta = { tipo: step.tipo };
	if (step.ddoId !== undefined) meta.sourceId = step.ddoId;

	switch (step.fn) {
		case 'get_diffusion_data_info':
			return [infoAtomOf(record, step.tipo)];

		case 'map_parent_to_norder':
			return [
				{
					kind: 'scalar',
					value: await mapParentToNorder(record, env.siblingOrderMemo),
					lang: null,
					meta,
				},
			];

		case 'parse_tag_to_html': {
			// diffusion_fn::parse_tag_to_html (:367-404): per stored item with a
			// non-empty value, tags → HTML (+ the text_area override's entity
			// decode). Empty slice = the PHP value-null dd object (no atoms).
			const stored = (readComponentItems(record, step.tipo, step.model) ?? []) as {
				value?: unknown;
				lang?: string | null;
			}[];
			const out: MetaValueIR[] = [];
			const tagOptions = {
				rawSingleQuotes: step.options?.attribute_quotes === 'raw',
				storedEntities: step.options?.entities === 'stored',
			};
			// decodeHtmlEntities output: a plain-text sink completes the decode (RCY-248)
			const htmlMeta = markupSafeMeta(meta);
			for (const item of stored) {
				const raw = item?.value;
				// PHP !empty($current_data->value): '' AND '0' are both skipped.
				if (typeof raw !== 'string' || raw === '' || raw === '0') continue;
				out.push({
					kind: 'scalar',
					value: await parseTagValueToHtml(raw, env.svgTagPathMemo, tagOptions, env.targetAllowed),
					lang: !item.lang || item.lang === 'lg-nolan' ? null : item.lang,
					meta: htmlMeta,
				});
			}
			return out;
		}

		case 'get_plain_text': {
			// v6 component_text_area::get_plain_text: the text without its [tag] marks nor
			// markup, entities and spaces as stored (WC-2026-12-24-diffusion-plain-text-values).
			const stored = (readComponentItems(record, step.tipo, step.model) ?? []) as {
				value?: unknown;
				lang?: string | null;
			}[];
			return stored.flatMap((item): MetaValueIR[] => {
				if (typeof item?.value !== 'string') return [];
				const value = phpStripTags(deleteEncodedMarks(deleteMarks(item.value)));
				if (value === '') return [];
				const lang = !item.lang || item.lang === 'lg-nolan' ? null : item.lang;
				return [{ kind: 'scalar', value, lang, meta }];
			});
		}

		case 'get_geojson_data': {
			// component_text_area::get_geojson_data (:1612-1665): the PAIRED
			// component_geolocation's lib_data layers (point fallback included),
			// published lang-neutral as one json atom. No pair / no layers = the
			// PHP empty outcome (no atoms).
			const geoTipo = await env.pairedGeolocationTipo(step.tipo);
			if (geoTipo === null) return [];
			const layers = buildGeojsonLayers(
				readComponentItems(record, geoTipo, 'component_geolocation'),
				step.options?.point_fallback !== 'omit',
			);
			return layers.length > 0 ? [{ kind: 'json', value: layers, lang: null, meta }] : [];
		}

		case 'get_geolocation_data': {
			// component_text_area::get_geolocation_data (:1670-1673) =
			// build_geolocation_data(false): the SAME paired geolocation, its
			// layers' features flattened to {type, lon, lat}; NO point fallback.
			// Lang-neutral json atom; no pair / no layers = no atoms.
			const geoTipo = await env.pairedGeolocationTipo(step.tipo);
			if (geoTipo === null) return [];
			const layers = buildGeolocationLayers(
				readComponentItems(record, geoTipo, 'component_geolocation'),
				step.options?.geometry === 'coordinates' ? 'coordinates' : 'point',
			);
			return layers.length > 0 ? [{ kind: 'json', value: layers, lang: null, meta }] : [];
		}

		case 'map_target_section_tipo':
			return targetSectionTableAtoms(env, record, step, meta);

		case 'map_section_id_to_subtitles_url':
			return subtitlesUrlAtoms(record.section_id, env.langs, meta);

		case 'get_diffusion_v5_references_html':
			return v5ReferencesHtmlAtoms(record, step, meta, env);

		default:
			throw new DedaloError('diffusion.unported_fn', {
				message:
					`unported ddo fn '${step.fn}' on component '${step.tipo}' — refusing to publish an ` +
					'empty value that would read as success (port the fn or fix the ontology)',
				coordinates: { fn: String(step.fn), tipo: String(step.tipo ?? '') },
			});
	}
}

/** A stored tags_reference locator: the companion portal's saved rows. */
export interface ReferenceTagLocator {
	tag_id?: unknown;
	tag_type?: unknown;
	[extra: string]: unknown;
}

/**
 * get_diffusion_v5_references_html (PHP component_text_area :2328-2421).
 *
 * v5/v6 embedded the reference LOCATOR inside the tag's data field; v7 moved it
 * to a companion `tags_reference` portal. To keep already-published websites
 * reading the same bytes, this re-inlines it: each in-tag is matched to its
 * stored locator by numeric tag_id (tag_type 'reference'), the locator is
 * JSON-encoded with " swapped for ' (the oracle's str_replace — the tag syntax
 * cannot carry double quotes), and BOTH the in and out tag are rewritten to
 * carry it. Only then are the tags rendered to HTML.
 *
 * Faithful to the oracle's shape, including:
 * - EVEN indices only. Matches alternate in/out; the out tag is rewritten as
 *   part of its in tag's iteration, never on its own.
 * - No tags_reference declared → the value is rendered with tags→HTML alone
 *   (the oracle returns exactly that).
 * - An in-tag with no matching stored locator is left untouched, not dropped.
 */
async function v5ReferencesHtmlAtoms(
	record: MatrixRecord,
	step: Extract<ResolveStep, { kind: 'component' }>,
	meta: ValueMeta,
	env: Pick<ComponentFnEnv, 'svgTagPathMemo' | 'targetAllowed' | 'outputMaxBytes'>,
): Promise<MetaValueIR[]> {
	const stored = (readComponentItems(record, step.tipo, step.model) ?? []) as {
		value?: unknown;
		lang?: string | null;
	}[];
	if (stored.length === 0) return [];

	// properties.tags_reference.tipo on the TEXT component's ontology node.
	const properties = (await getPropertiesByTipo(step.tipo)) as {
		tags_reference?: { tipo?: unknown };
	} | null;
	const tagsReferenceTipo =
		typeof properties?.tags_reference?.tipo === 'string' ? properties.tags_reference.tipo : null;

	let locators: ReferenceTagLocator[] = [];
	let withheld: ReadonlySet<number> = new Set();
	if (tagsReferenceTipo !== null) {
		const model = (await getModelByTipo(tagsReferenceTipo)) ?? 'component_portal';
		const reachable = await reachableReferenceLocators(
			(readComponentItems(record, tagsReferenceTipo, model) ?? []) as ReferenceTagLocator[],
			env.targetAllowed,
		);
		locators = reachable.kept;
		withheld = reachable.withheld;
	}

	const out: MetaValueIR[] = [];
	// decodeHtmlEntities output: a plain-text sink completes the decode (RCY-248)
	const htmlMeta = markupSafeMeta(meta);
	const charges = fieldOutputCharges(
		'get_diffusion_v5_references_html',
		'a stored reference is written at every mark that names it',
		env.outputMaxBytes,
	);
	for (const item of stored) {
		const raw = item?.value;
		// PHP !empty($diffusion_value): '' AND '0' are both "no data".
		if (typeof raw !== 'string' || raw === '' || raw === '0') continue;

		const value =
			tagsReferenceTipo === null
				? raw
				: inlineReferenceLocators(raw, locators, withheld, charges(item.lang));
		out.push({
			kind: 'scalar',
			value: await parseTagValueToHtml(value, env.svgTagPathMemo, {}, env.targetAllowed),
			lang: !item.lang || item.lang === 'lg-nolan' ? null : item.lang,
			meta: htmlMeta,
		});
	}
	return out;
}

/**
 * The stored reference locators whose TARGET the run may reach (DIFF-C,
 * RCY-242 class). A refused one is WITHHELD: its tag_id is returned so its tags
 * are published with EMPTY data (inlineReferenceLocators) — its address never
 * reaches the public text, not even from data a legacy stored tag still carries
 * inline. A locator with no readable address names no target: kept.
 */
async function reachableReferenceLocators(
	locators: ReferenceTagLocator[],
	targetAllowed: ComponentFnEnv['targetAllowed'],
): Promise<{ kept: ReferenceTagLocator[]; withheld: Set<number> }> {
	const withheld = new Set<number>();
	if (targetAllowed === undefined) return { kept: locators, withheld };
	const kept: ReferenceTagLocator[] = [];
	for (const locator of locators) {
		const sectionTipo = locator?.section_tipo;
		const sectionId = locator?.section_id;
		const addressed =
			typeof sectionTipo === 'string' &&
			(typeof sectionId === 'number' || typeof sectionId === 'string');
		if (!addressed || (await targetAllowed(sectionTipo, sectionId))) kept.push(locator);
		else if (locator?.tag_type === 'reference') withheld.add(Number(locator.tag_id));
	}
	return { kept, withheld };
}

/** Keys of a v6 locator (class.locator.php) the v7 schema does not model: migrated data still carries them. */
const V6_LOCATOR_KEYS: ReadonlySet<string> = new Set([
	'section_top_id',
	'section_top_tipo',
	'from_component_top_tipo',
]);

/**
 * The published payload of one stored tags_reference locator: NO `id` (v7
 * stores a per-item id; v6 never had one in the tag payload — keeping it would
 * put `'id':1,` into every published reference tag) and section_id as a STRING
 * (v7 stores it int-canonical, WC-2026-08-10-section-id-int-canonical; v6
 * embedded the string form and already-published pages read it as one — the
 * coercion parser_locator::get_v6_section_id makes). JSON with " swapped for '
 * (the oracle's str_replace: the tag syntax cannot carry double quotes).
 * Only the LOCATOR LAW's keys (locatorSchema) are published, in stored order: the save door
 * keeps whatever else a client sent, and that is not the public site's to receive (RDA-504).
 */
function publishedReferenceData(locator: ReferenceTagLocator): string {
	const publishedLocator: ReferenceTagLocator = Object.fromEntries(
		Object.entries(locator).filter(
			([key]) =>
				key !== 'id' && (Object.hasOwn(locatorSchema.shape, key) || V6_LOCATOR_KEYS.has(key)),
		),
	);
	if (publishedLocator.section_id !== undefined && publishedLocator.section_id !== null) {
		publishedLocator.section_id = String(publishedLocator.section_id);
	}
	return JSON.stringify(publishedLocator).replaceAll('"', "'");
}

/** The stored locator of reference tag `tagId` (tag_type 'reference'), if any. */
function referenceLocatorOf(
	locators: ReferenceTagLocator[],
	tagId: string,
): ReferenceTagLocator | undefined {
	return locators.find(
		(candidate) =>
			Number(candidate?.tag_id) === Number(tagId) && candidate?.tag_type === 'reference',
	);
}

/**
 * Re-inline each reference tag's stored locator into its in AND out tag
 * (get_diffusion_v5_references_html). TR::get_mark_pattern('reference', true)
 * matches the IN tag and the OUT tag alike, so matches alternate: match 0 an
 * in-tag, match 1 its out-tag — EVEN indices only, the out tag rewritten as
 * part of its in tag's iteration (an out tag is rewritten only when it IS an
 * out tag). An in-tag with no stored locator is left untouched.
 *
 * ONE PASS over the SOURCE text, spliced at each mark's own offsets
 * (RCY-249). The retired `value.replace(mark, string)` read the REPLACEMENT
 * as a pattern — `$'` / `` $` `` / `$&` in an editor-saved locator value
 * expanded to the text after/before the match, doubling the value per tag
 * (2^N, an OOM'd runner) — and re-searched the RUNNING output, so a later mark
 * could match text an earlier rewrite inserted. A splice inserts the locator
 * JSON literally (PHP str_replace has no special patterns) and never looks at
 * what it wrote. Exported for its gate (diffusion_reference_inline.test.ts).
 */
export function inlineReferenceLocators(
	raw: string,
	locators: ReferenceTagLocator[],
	withheld: ReadonlySet<number> = new Set(),
	charge?: FieldOutputCharge,
): string {
	const matches = scanMarks(raw, REFERENCE_SHAPE);
	const rewrites = new Map<number, string>();
	for (let index = 0; index < matches.length; index += 2) {
		const tagId = matches[index]?.id;
		if (tagId === undefined) continue;
		const locator = referenceLocatorOf(locators, tagId);
		// A withheld target (reachableReferenceLocators): the tag, with NO data.
		const payload =
			locator !== undefined
				? `[${publishedReferenceData(locator)}]`
				: withheld.has(Number(tagId))
					? ''
					: null;
		if (payload === null) continue;
		charge?.(payload, Buffer.byteLength(payload, 'utf8')); // in tag + out tag
		rewrites.set(index, `[reference-n-${tagId}-reference ${tagId}-data:${payload}:data]`);
		if (matches[index + 1]?.mark.startsWith('[/reference') === true) {
			rewrites.set(index + 1, `[/reference-n-${tagId}-reference ${tagId}-data:${payload}:data]`);
		}
	}
	// A withheld target is blanked at EVERY mark of its id, whatever the pairing above
	// reached: with overlapping or unpaired references (in-1, in-2, out-1, out-2) a mark
	// at an odd index is never visited there, and its legacy inline data would survive.
	for (let index = 0; index < matches.length; index++) {
		const tagId = matches[index]?.id;
		if (rewrites.has(index) || tagId === undefined || !withheld.has(Number(tagId))) continue;
		if (referenceLocatorOf(locators, tagId) !== undefined) continue;
		const close = matches[index]?.mark.startsWith('[/reference') === true ? '/' : '';
		rewrites.set(index, `[${close}reference-n-${tagId}-reference ${tagId}-data::data]`);
	}
	if (rewrites.size === 0) return raw;
	const parts: string[] = [];
	let kept = 0;
	for (const [index, text] of [...rewrites].sort(([a], [b]) => a - b)) {
		const match = matches[index] as (typeof matches)[number];
		parts.push(raw.slice(kept, match.start), text);
		kept = match.end;
	}
	parts.push(raw.slice(kept));
	return parts.join('');
}

/**
 * map_locator_to_section_label (PHP diffusion_fn :457-513): each linked
 * locator's SECTION ontology term, one atom per available translation.
 * Term translations come from dd_ontology (cached per run). A model='label'
 * node is refused (refuseLabelNode — dev/test throw, production logs once and
 * the link yields no atom, NOT cached): a by-tipo term read is a guarded home
 * (test/unit/term_by_tipo_label_guard.test.ts census). Exported for that
 * gate's outcome legs only (it needs nothing of the run but the label cache).
 */
export async function sectionLabelAtoms(
	ctx: Pick<RunContext, 'sectionLabelCache'> & { cacheLimit?: number },
	links: ResolvedLink[],
	componentTipo: string,
	ddoId: string | undefined,
): Promise<MetaValueIR[]> {
	const atoms: MetaValueIR[] = [];
	for (const link of links) {
		let term = getBoundedRunMemo(ctx.sectionLabelCache, link.sectionTipo);
		if (term === undefined) {
			const rows = (await sql`
				SELECT term, model FROM dd_ontology WHERE tipo = ${link.sectionTipo} LIMIT 1
			`) as { term: Record<string, string> | null; model: string | null }[];
			if (refuseLabelNode(link.sectionTipo, rows[0]?.model)) continue;
			term = rows[0]?.term ?? null;
			setBoundedRunMemo(ctx.sectionLabelCache, link.sectionTipo, term, runMemoLimit(ctx));
		}
		if (term === null) continue;
		for (const [lang, label] of Object.entries(term)) {
			if (typeof label !== 'string' || label === '') continue;
			atoms.push({
				kind: 'scalar',
				value: label,
				lang,
				// each label is the section node's own: one not translated falls back alone
				meta: { sourceId: ddoId, tipo: componentTipo, leafRecord: link.sectionTipo },
			});
		}
	}
	return atoms;
}

/**
 * The component_geolocation PAIRED to a text_area — PHP common::
 * get_ar_related_by_model('component_geolocation', $tipo, true) (:1413-1465):
 * the first entry of the text_area node's ontology `relations` whose model is
 * component_geolocation. Memoized per run.
 */
async function pairedGeolocationTipoOf(
	ctx: RunContext,
	textAreaTipo: string,
): Promise<string | null> {
	const cached = ctx.geoPairCache.get(textAreaTipo);
	if (cached !== undefined) return cached;
	let pair: string | null = null;
	const rows = (await sql`
		SELECT relations FROM dd_ontology WHERE tipo = ${textAreaTipo} LIMIT 1
	`) as { relations: { tipo?: string }[] | null }[];
	for (const relation of rows[0]?.relations ?? []) {
		const relatedTipo = relation?.tipo;
		if (typeof relatedTipo !== 'string' || relatedTipo === '') continue;
		if ((await getModelByTipo(relatedTipo)) === 'component_geolocation') {
			pair = relatedTipo;
			break;
		}
	}
	ctx.geoPairCache.set(textAreaTipo, pair);
	return pair;
}

/**
 * get_diffusion_iconography (component_portal :477-529): this portal's stored
 * locators are SCENES; each scene record's inner autocomplete_hi holds TERM
 * locators; per diffusion lang, each term resolves through ts_object::
 * get_term_by_locator (from-cache, main-lang fallback) and the three
 * separators join term → scene → value. One scalar atom per lang that
 * produced a value; the atoms' tipo = the portal tipo so the auto merge
 * matches the column slot per lang (the PHP method's own contract note).
 *
 * A scene and a term are hop TARGETS like any other (RDA-117): one the run
 * would not publish contributes nothing (hopTargetPublishable), unless the
 * field declares the is_publishable override that skips the check.
 */
async function iconographyAtoms(
	ctx: RunContext,
	record: MatrixRecord,
	hop: Extract<ResolveStep, { kind: 'relation-hop' }>,
	options: IconographyOptions,
	reached: { isPublishable: boolean; publishableOverride: boolean },
): Promise<MetaValueIR[]> {
	// An unpublishable owner projects no value of a linked record (resolveHop's rule).
	if (!reached.isPublishable && !reached.publishableOverride) return [];
	const rawScenes = (readComponentItems(record, hop.tipo, hop.model) ?? []) as StoredLocator[];
	// PHP: !is_object($scene) || empty($scene->section_tipo) → skipped.
	const scenes = rawScenes.filter(
		(locator): locator is StoredLocator =>
			locator !== null &&
			typeof locator === 'object' &&
			typeof locator.section_tipo === 'string' &&
			locator.section_tipo !== '' &&
			locator.section_id !== undefined &&
			locator.section_id !== null,
	);
	if (scenes.length === 0) return [];

	// DIFF-C (RCY-242, review S2): a scene and each of its terms are REACHED
	// targets — their content is joined into the owner's column — so one the
	// run's principal may not read contributes nothing (never loaded / never
	// looked up), with its `[frontier] REFUSED` line.
	const admitted = new Set<StoredLocator>();
	for (const scene of scenes) {
		if (
			await frontierTargetAllowed(
				ctx,
				scene.section_tipo as string,
				scene.section_id as number | string,
			)
		) {
			admitted.add(scene);
		}
	}

	// Batch-load the scene records (one IN query per scene section).
	const idsBySection = new Map<string, (number | string)[]>();
	for (const scene of admitted) {
		const sectionTipo = scene.section_tipo as string;
		const bucket = idsBySection.get(sectionTipo);
		if (bucket === undefined) idsBySection.set(sectionTipo, [scene.section_id as number | string]);
		else bucket.push(scene.section_id as number | string);
	}
	const loaded = new Map<string, MatrixRecord | null>();
	for (const [sectionTipo, ids] of idsBySection) {
		for (const [key, value] of await loadRecords(ctx, sectionTipo, ids)) loaded.set(key, value);
	}

	const sceneTerms = await termsOfScenes(ctx, { scenes, admitted, loaded }, hop, options, reached);

	const atoms: MetaValueIR[] = [];
	for (const lang of ctx.parserCtx.langs) {
		const sceneTermValues: (string | null)[][] = [];
		for (const terms of sceneTerms) {
			const termValues: (string | null)[] = [];
			for (const term of terms) {
				termValues.push(await publicTermLabel(ctx, term, lang));
			}
			sceneTermValues.push(termValues);
		}
		const value = joinIconographyScenes(sceneTermValues, options);
		if (value !== null) {
			atoms.push({
				kind: 'scalar',
				value,
				lang,
				meta: { sourceId: hop.ddoId, tipo: hop.tipo },
			});
		}
	}
	return atoms;
}

/**
 * A term's label as text for the public tier. It may itself cross into other records (a
 * section_map term naming a relation): the run's frontier rides into that read, so a record
 * the principal may not read lends the label nothing (round-2 S2).
 */
async function publicTermLabel(
	ctx: RunContext,
	term: StoredLocator,
	lang: string,
): Promise<string | null> {
	const label = await getTermByLocator(
		{ section_tipo: term.section_tipo, section_id: term.section_id },
		lang,
		true,
		'thesaurus',
		{ frontier: runCellFrontier(ctx) },
	);
	return label === null ? null : withholdMarkAddresses(label, textLinkVerdictOf(ctx));
}

/**
 * The term locators each scene lends, in scene order (lang-independent; a missing scene record or
 * an empty inner component keeps its slot — the join skips term-less scenes).
 *
 * The ddo_map is judged over the FIELD, not over one scene (RDA-812): a scene of a section the
 * component is not of lends nothing, and is said. Only when no linked section holds it is the
 * definition wrong.
 */
async function termsOfScenes(
	ctx: RunContext,
	linked: {
		scenes: readonly StoredLocator[];
		admitted: ReadonlySet<StoredLocator>;
		loaded: ReadonlyMap<string, MatrixRecord | null>;
	},
	hop: Extract<ResolveStep, { kind: 'relation-hop' }>,
	options: IconographyOptions,
	reached: { publishableOverride: boolean },
): Promise<StoredLocator[][]> {
	const sceneTerms: StoredLocator[][] = [];
	const foreign = new Set<string>();
	let termsRead = 0;
	for (const scene of linked.scenes) {
		const sectionTipo = scene.section_tipo as string;
		const record =
			linked.loaded.get(RECORD_KEY(sectionTipo, scene.section_id as number | string)) ?? null;
		const lends =
			linked.admitted.has(scene) &&
			record !== null &&
			(await iconographyTargetPublishes(ctx, sectionTipo, record, reached));
		const terms = lends ? await iconographyTermsOf(record, options) : [];
		if (terms === null) foreign.add(sectionTipo);
		termsRead += terms?.length ?? 0;
		sceneTerms.push(await readableIconographyTerms(ctx, terms ?? [], reached));
	}
	if (foreign.size > 0) {
		const sections = new Set(linked.scenes.map((scene) => scene.section_tipo as string));
		if (termsRead === 0 && !(await someSectionHolds(options, sections))) {
			throw iconographyMisconfigured(hop, options, [...foreign].join(', '));
		}
		reportForeignScenes(ctx, hop, options, foreign);
	}
	return sceneTerms;
}

/** Is the inner component one of any linked section? */
async function someSectionHolds(
	options: IconographyOptions,
	sections: ReadonlySet<string>,
): Promise<boolean> {
	if (options.inner === 'unreadable') return false;
	for (const sectionTipo of sections) {
		if (await tipoBelongsToSection(options.innerTipo, sectionTipo)) return true;
	}
	return false;
}

/** One log line per portal and foreign section, once a run. */
function reportForeignScenes(
	ctx: RunContext,
	hop: Extract<ResolveStep, { kind: 'relation-hop' }>,
	options: IconographyOptions,
	foreign: ReadonlySet<string>,
): void {
	ctx.foreignScenesSaid ??= new Set();
	for (const sectionTipo of foreign) {
		const key = `${hop.tipo}|${sectionTipo}`;
		if (ctx.foreignScenesSaid.has(key)) continue;
		ctx.foreignScenesSaid.add(key);
		emit({
			severity: 'warn',
			subsystem: 'diffusion',
			event: 'iconography_scene_foreign',
			fields: {
				msg: `get_diffusion_iconography on '${hop.tipo}': the linked section '${sectionTipo}' has no component '${options.innerTipo}' — its records add nothing to the value`,
			},
		});
	}
}

/**
 * The scene's term locators the run may read. PHP: !is_object($term) →
 * skipped. A term the principal may not read is dropped — and so is one with
 * no record ADDRESS (a non-string section_tipo, a section_id that is neither
 * number nor string): it cannot be asked of the frontier, so it is refused,
 * never admitted unasked (fail-closed, round-2 S3).
 */
async function readableIconographyTerms(
	ctx: RunContext,
	terms: readonly StoredLocator[],
	reached: { publishableOverride: boolean },
): Promise<StoredLocator[]> {
	const readable: StoredLocator[] = [];
	for (const term of terms) {
		if (term === null || typeof term !== 'object') continue;
		const sectionId = term.section_id;
		if (typeof term.section_tipo !== 'string' || term.section_tipo === '') continue;
		if (typeof sectionId !== 'number' && typeof sectionId !== 'string') continue;
		if (!(await frontierTargetAllowed(ctx, term.section_tipo, sectionId))) continue;
		const loaded = await loadRecords(ctx, term.section_tipo, [sectionId]);
		const target = loaded.get(RECORD_KEY(term.section_tipo, sectionId)) ?? null;
		if (await iconographyTargetPublishes(ctx, term.section_tipo, target, reached)) {
			readable.push(term);
		}
	}
	return readable;
}

/** Whether an iconography target (scene or term) may lend its content: the hop rule, or the field's override. */
async function iconographyTargetPublishes(
	ctx: RunContext,
	sectionTipo: string,
	target: MatrixRecord | null,
	reached: { publishableOverride: boolean },
): Promise<boolean> {
	return reached.publishableOverride || (await hopTargetPublishable(ctx, sectionTipo, target));
}

/** Why an iconography ddo_map gives no component to read, as the field's error says it. */
const ICONOGRAPHY_CAUSE: Readonly<
	Record<IconographyOptions['inner'], (innerTipo: string) => string>
> = {
	chain: (innerTipo) => `the component below it, '${innerTipo}', is not one of the linked section`,
	default: (innerTipo) =>
		`no component is named below it, and the inherited '${innerTipo}' is not one of the linked section`,
	unreadable: () => 'its ddo_map has other steps than one component below it',
};

/**
 * The scene's stored term locators under the component the ddo_map names below the portal;
 * null when it names none it can read, or one that is not of the scene's section.
 */
async function iconographyTermsOf(
	scene: MatrixRecord,
	{ inner, innerTipo }: IconographyOptions,
): Promise<StoredLocator[] | null> {
	if (inner === 'unreadable') return null;
	const terms = (readComponentItems(scene, innerTipo, 'component_autocomplete_hi') ??
		[]) as StoredLocator[];
	if (terms.length > 0) return terms;
	return (await tipoBelongsToSection(innerTipo, scene.section_tipo)) ? [] : null;
}

/**
 * The LOUD refusal of a ddo_map no linked section can answer (RDA-118). Such a ddo can never
 * resolve anything: publishing its empty answer overwrote the public value with NULL and the run
 * reported success. The throw is a FIELD error in the run result on every run; the record still
 * publishes with the field empty (MisconfiguredFieldError) — the field never held a value, and one
 * wrong ddo must not withhold the rest of the record.
 */
function iconographyMisconfigured(
	hop: Extract<ResolveStep, { kind: 'relation-hop' }>,
	{ inner, innerTipo }: IconographyOptions,
	sectionTipo: string,
): MisconfiguredFieldError {
	const message =
		`get_diffusion_iconography on '${hop.tipo}': ${ICONOGRAPHY_CAUSE[inner](innerTipo)}, so nothing ` +
		`can be read from the linked section '${sectionTipo}'. The field's ddo_map must have ` +
		'exactly one component below the portal: the component of that section that holds the terms, ' +
		`written as { "tipo": "…", "parent": "${hop.tipo}" }`;
	return new MisconfiguredFieldError('diffusion.plan_compile_failed', {
		message,
		publicMessage: message,
		coordinates: { tipo: hop.tipo, inner_tipo: innerTipo, section_tipo: sectionTipo },
	});
}

/**
 * Would this run publish the record a relation hop reaches? The table node's
 * is_publishable override decides a whole section, else the record's own flag;
 * a target with no row has no flag to refuse it. ONE judgement for every hop,
 * the fn hop included (RDA-117: the iconography fn returned before it).
 */
async function hopTargetPublishable(
	ctx: RunContext,
	sectionTipo: string,
	target: MatrixRecord | null,
): Promise<boolean> {
	const override = ctx.sectionPublishableOverride.get(sectionTipo);
	if (override !== null && override !== undefined) return override;
	return target === null || (await isRecordPublishable(ctx, target));
}

// ---------------------------------------------------------------------------
// Field preparation (plan + rewriter recovery)
// ---------------------------------------------------------------------------

/** Normalize a raw ontology parser property to ParserStepConfig[]. */
function normalizeParserSteps(raw: unknown): ParserStepConfig[] {
	if (raw === null || raw === undefined) return [];
	const list = Array.isArray(raw) ? raw : [raw];
	const steps: ParserStepConfig[] = [];
	for (const entry of list) {
		const step = entry as Record<string, unknown>;
		if (typeof step?.fn !== 'string' || step.fn === '') continue;
		steps.push({
			fn: step.fn,
			id: typeof step.id === 'string' ? step.id : undefined,
			options: (step.options as Record<string, unknown> | undefined) ?? {},
		});
	}
	return steps;
}

/**
 * The MODEL a step contributes to its merge column. A `degraded` ddo has none:
 * the oracle's column entry is a clone of the raw ddo_map entry, which never
 * carried a model either (get_ddo_map :1252-1308 stores only tipo/section_tipo/
 * parent/fn/id), so the column slot exists with no model-specific handling.
 */
function stepColumnModel(step: Exclude<ResolveStep, { kind: 'system' }>): string {
	return step.kind === 'degraded' ? '' : step.model;
}

function columnOf(step: Exclude<ResolveStep, { kind: 'system' }>): MergeColumnRef {
	const id = step.kind === 'degraded' ? undefined : step.ddoId;
	return { tipo: step.tipo, model: stepColumnModel(step), ...(id === undefined ? {} : { id }) };
}

/**
 * Leaf steps of a source chain — PHP 'columns' (dd_diffusion_api :1247-1308).
 *
 * EXPORTED for its gate (diffusion_compile_degrade_native.test.ts): this
 * function IS the field's published column topology, and the audit's B3 fix
 * silently re-shaped it once already. A rule that decides what a table's
 * columns are deserves a direct test, not one mediated by a full run.
 */
export function leafMergeColumns(chain: ResolveStep[]): MergeColumnRef[] {
	// PHP leaf rule (:1294): every ddo NOT referenced as another ddo's parent
	// is a target column — PHP computes it over the FULL ddo_map with no
	// ontology lookup, so the oracle counts a dangling ddo as a column too.
	// This engine no longer sees one: the compiler drops a ddo of an uninstalled
	// package (its column with it) and fails on a missing node in an installed
	// one, so the chain reaching here holds only resolvable steps — see
	// WC-2026-08-11-diffusion-uninstalled-package-skip. Steps carry the parent
	// linkage; a legacy chain without it falls back to the positional heuristic.
	// A main-scoped dataframe hop IS parent linkage even with no `parent`: a
	// ROOT main compiles its frame hop at the root (T2-DIF-3), and without this
	// the positional fallback would make a literal main a column again.
	const hasParentInfo = chain.some(
		(step) =>
			step.kind !== 'system' &&
			(step.parent !== undefined ||
				(step.kind === 'relation-hop' && step.mainComponentTipo !== undefined)),
	);
	if (hasParentInfo) {
		const parents = new Set<string>();
		for (const step of chain) {
			if (step.kind !== 'system' && step.parent !== undefined) parents.add(step.parent);
			// A main-scoped dataframe hop is compiled at its main's level, but its
			// ddo NAMES the main as parent — PHP's textual leaf rule counts that.
			if (step.kind === 'relation-hop' && step.mainComponentTipo !== undefined) {
				parents.add(step.mainComponentTipo);
			}
		}
		const leaves: MergeColumnRef[] = [];
		for (const step of chain) {
			if (step.kind === 'system') continue;
			if (!parents.has(step.tipo)) leaves.push(columnOf(step));
		}
		return leaves;
	}
	const leaves: MergeColumnRef[] = [];
	chain.forEach((step, index) => {
		if (step.kind === 'system') return;
		// A terminal ddo (component read or dangling) is always a leaf column.
		if (step.kind === 'component' || step.kind === 'degraded') {
			leaves.push(columnOf(step));
			return;
		}
		// A hop is a leaf only when nothing follows it (its targets feed no
		// later step — the chain ends in locators).
		if (index === chain.length - 1) leaves.push(columnOf(step));
	});
	return leaves;
}

/** The ddo tree index of one source chain (see PreparedField.childrenByParent). */
function chainTreeOf(chain: ResolveStep[]): Map<string, ResolveStep[]> {
	const childrenByParent = new Map<string, ResolveStep[]>();
	for (const step of chain) {
		const key = step.kind === 'system' ? '' : (step.parent ?? '');
		const bucket = childrenByParent.get(key);
		if (bucket === undefined) childrenByParent.set(key, [step]);
		else bucket.push(step);
	}
	return childrenByParent;
}

/**
 * PreparedField key. It MUST carry the section, not just the field id: the same
 * field id appears in EVERY section that publishes the same real table, which is
 * what a table_alias is. mht2 aliases hierarchy65 three times (antropologia/aa1,
 * periodos/hp1, restringidos/rt1) and all three carry fields hierarchy70,
 * hierarchy86, hierarchy87 … Keyed by field id alone, the last section prepared
 * overwrote the others, so aa1 and hp1 resolved with rt1's steps — whose
 * sourceChain is section-scoped to 'rt1'. The child filter in walkChainLevel then
 * skipped EVERY data-bearing step, and both tables published only the columns
 * that need no stored data (norder, dd_tm): 332 rows of nulls where v6 had a full
 * publication.
 */
function preparedFieldKey(sectionTipo: string, fieldId: string): string {
	return `${sectionTipo}|${fieldId}`;
}

/** The parents step's `untranslated` option (its values are judged at compile). */
function untranslatedRuleOf(steps: readonly ParserStepConfig[]): UntranslatedRule {
	const step = steps.find((candidate) => candidate.fn === 'parser_locator::parents');
	return step?.options?.untranslated === 'first' ? 'first' : 'all';
}

/** Prepare every field of the plan once per run (recovery pass included). */
async function prepareFields(
	plan: PublicationPlan,
	tree: VirtualDiffusionTree | null,
): Promise<Map<string, PreparedField>> {
	const rewriterWarnings = new Map<string, string[]>();
	const hopFnWarnings = new Map<string, string[]>();
	for (const warning of plan.warnings) {
		const rewriterMatch = /^rewriter:(.+)@([a-z0-9_]+)$/.exec(warning);
		if (rewriterMatch !== null) {
			const [, fn, fieldId] = rewriterMatch as unknown as [string, string, string];
			const bucket = rewriterWarnings.get(fieldId);
			if (bucket === undefined) rewriterWarnings.set(fieldId, [fn]);
			else bucket.push(fn);
			continue;
		}
		const hopMatch = /^relation-hop-fn:(.+)@([a-z0-9_]+)$/.exec(warning);
		if (hopMatch !== null) {
			const [, fn, fieldId] = hopMatch as unknown as [string, string, string];
			const bucket = hopFnWarnings.get(fieldId);
			if (bucket === undefined) hopFnWarnings.set(fieldId, [fn]);
			else bucket.push(fn);
		}
	}

	const prepared = new Map<string, PreparedField>();
	for (const section of plan.sections) {
		for (const field of section.fields) {
			let steps: ParserStepConfig[] = field.transform;
			const rewriters = rewriterWarnings.get(field.id) ?? [];
			if (rewriters.length > 0) {
				// Recovery: the FULL ontology chain, rewriter options included.
				const node = tree === null ? null : await tree.index.nodeOf(field.id);
				const process = node?.properties?.process as Record<string, unknown> | undefined;
				const recovered = normalizeParserSteps(process?.parser);
				if (recovered.length > 0) {
					steps = recovered;
				} else {
					// No recoverable options — run the rewriters with defaults, in
					// warning order, after the surviving runtime steps.
					steps = [...field.transform, ...rewriters.map((fn) => ({ fn, options: {} }))];
				}
			}

			const timestampIndex = steps.findIndex(
				(step) => step.fn === 'parser_global::publication_unix_timestamp',
			);
			const mergeColumnsStep = steps.find((step) => step.fn === 'parser_global::merge_columns');
			const needsAncestors =
				steps.some((step) => step.fn === 'parser_locator::parents') ||
				field.sourceChain.some((step) => step.kind === 'relation-hop' && step.addParents === true);

			const hopFns = hopFnWarnings.get(field.id) ?? [];
			const hopEmitsSectionLabels = hopFns.includes('map_locator_to_section_label');
			// get_diffusion_iconography (component_portal :477-529): the compiler
			// keeps the fn as a warning; recover what the fn reads (the inner
			// component below the portal, the separators) from the node's ddo_map.
			let iconography: IconographyOptions | null = null;
			if (hopFns.includes('get_diffusion_iconography')) {
				const node = tree === null ? null : await tree.index.nodeOf(field.id);
				const process = node?.properties?.process as Record<string, unknown> | undefined;
				const ddoMap = Array.isArray(process?.ddo_map)
					? (process.ddo_map as Record<string, unknown>[])
					: [];
				iconography = iconographyOptionsOf(ddoMap);
			}
			const PORTED_HOP_FNS = new Set(['map_locator_to_section_label', 'get_diffusion_iconography']);
			prepared.set(preparedFieldKey(section.sectionTipo, field.id), {
				field,
				steps: mergeColumnsStep !== undefined ? [] : steps,
				childrenByParent: chainTreeOf(field.sourceChain),
				// the iconography fn composes the whole value AT the portal, so that is its column
				mergeColumns: leafMergeColumns(
					iconography === null ? field.sourceChain : field.sourceChain.slice(0, 1),
				),
				isTimestampField: timestampIndex !== -1,
				mergeColumnsOptions: mergeColumnsStep !== undefined ? mergeColumnsStep.options : null,
				needsAncestors,
				untranslated: untranslatedRuleOf(steps),
				hopEmitsSectionLabels,
				iconography,
				unsupportedHopFns: hopFns.filter((fn) => !PORTED_HOP_FNS.has(fn)),
				outputMaxBytes: fieldOutputMaxBytes(plan, field),
			});
		}
	}
	return prepared;
}

// ---------------------------------------------------------------------------
// Chain walking (stage D per field)
// ---------------------------------------------------------------------------

/** A stored relation locator as read from the matrix slice. The union is raw-
 * jsonb passthrough: an install not yet swept holds the PHP string form, and an
 * external-service hop carries a remote id verbatim ('001338683') — the chain
 * walker compares loosely and re-emits these bytes into the published (string-
 * shaped) target. WC-2026-08-10-section-id-int-canonical. */
interface StoredLocator {
	section_tipo?: string;
	section_id?: number | string;
	from_component_tipo?: string;
	type?: string;
	[extra: string]: unknown;
}

/** Models whose unpublishable locators stay in VALUES (chain_processor :308-313). */
const STRUCTURAL_HOP_MODELS: ReadonlySet<string> = new Set([
	'component_relation_parent',
	'component_relation_children',
	'component_relation_index',
]);
/**
 * Does a hop of this model keep the locators of unpublishable records? A column
 * declaring `filter_unpublishable` does not, for the two models that list a
 * record's own relatives (WC-2026-12-24-diffusion-filter-unpublishable-relatives);
 * an index is a list of references, not of relatives, and keeps its rule.
 */
function keepsUnpublishable(model: string, filterUnpublishable: boolean): boolean {
	if (!STRUCTURAL_HOP_MODELS.has(model)) return false;
	return !filterUnpublishable || model === 'component_relation_index';
}

/** Value-source models (chain_processor :306-307). */
const VALUE_SOURCE_MODELS: ReadonlySet<string> = new Set([
	'component_select',
	'component_portal',
	'component_autocomplete',
	'component_autocomplete_hi',
]);

/**
 * relation_list locators — the TS twin of PHP relation_list::get_data
 * (class.relation_list.php :1275-1333): the INVERSE references of the host
 * record (records whose relation column points at it), narrowed by the ddo's
 * section_filter (owning sections) and component_filter (relation origin),
 * ordered section_id ASC (PHP related-search default order). section_id is
 * kept as a STRING — the PHP wire carried matrix locator strings, and the
 * json output formats are byte-sensitive to it ('["4649"]' vs '[4649]').
 */
/**
 * ROOT-NODE PARENT (PHP component_relation_parent::get_possible_root_hierarchy,
 * :74-122). A node with no stored parent is not necessarily parentless: if the
 * hierarchy that OWNS its section lists it as a root term, v6 publishes that
 * hierarchy1 record as the parent. That is where antropologia/periodos got
 * ["hierarchy1_246"] / ["hierarchy1_247"] (and the terms "Antropología social"
 * / "Periodos historico-políticos") while v7, reading only stored locators,
 * published nothing at all for parent/parents/parents_term.
 *
 * The two PHP steps, folded into one query: find the hierarchy1 record whose
 * hierarchy53 target IS this section, then confirm its hierarchy45 root-term
 * portal points back at this record. Probed in BOTH id forms because jsonb `@>`
 * is type-strict and stored locators carry section_id as string or int
 * (WC-2026-08-10-section-id-int-canonical). The probes cast `::text::jsonb`,
 * NOT `::jsonb`: bound as untyped parameters the single cast matches NOTHING
 * (silently — no error), which is why every probe in core/search/containment.ts
 * uses the double cast.
 */
async function rootHierarchyParentId(
	ctx: RunContext,
	sectionTipo: string,
	sectionId: number | string,
): Promise<number | null> {
	const key = `${sectionTipo}|${sectionId}`;
	const cached = getBoundedRunMemo(ctx.rootHierarchyParentCache, key);
	if (cached !== undefined) return cached;
	const idInt = Number.parseInt(String(sectionId), 10);
	const probeInt = JSON.stringify([{ section_tipo: sectionTipo, section_id: idInt }]);
	const probeStr = JSON.stringify([{ section_tipo: sectionTipo, section_id: String(sectionId) }]);
	const rows = (await sql.unsafe(
		`SELECT m.section_id
		   FROM matrix_hierarchy_main m
		  WHERE m.section_tipo = 'hierarchy1'
		    AND COALESCE(m.data->'hierarchy53', m.string->'hierarchy53')->0->>'value' = $1
		    AND (m.relation->'hierarchy45' @> $2::text::jsonb OR m.relation->'hierarchy45' @> $3::text::jsonb)
		  ORDER BY m.section_id
		  LIMIT 1`,
		[sectionTipo, probeInt, probeStr],
	)) as { section_id: number }[];
	const found = rows.length > 0 ? Number(rows[0]?.section_id) : null;
	setBoundedRunMemo(ctx.rootHierarchyParentCache, key, found, RECORD_CACHE_LIMIT);
	return found;
}

/** The memo key part of a stored filter: it belongs to the element's publication service. */
function serviceFilterKey(
	ctx: RunContext,
	{ serviceFilter }: { serviceFilter?: ServiceFilterRef },
): string {
	return serviceFilter === undefined
		? ''
		: JSON.stringify([ctx.plan.rdf?.serviceType, serviceFilter]);
}

/** The linking records the element's stored filter keeps; all of them when the ddo names none. */
async function serviceFiltered(
	ctx: RunContext,
	linking: StoredLocator[],
	ref: ServiceFilterRef | undefined,
): Promise<StoredLocator[]> {
	if (ref === undefined || linking.length === 0) return linking;
	return keepServiceFiltered(linking, ref, await servicesRecord(rdfGraphEnvOf(ctx)));
}

async function relationListLocators(
	ctx: RunContext,
	record: MatrixRecord,
	hop: Extract<ResolveStep, { kind: 'relation-hop' }>,
): Promise<StoredLocator[]> {
	// dedupeSections is part of the KEY: it selects grouped-per-section vs
	// one-entry-per-relation, so two hops on the same record with the same
	// filters but different granularity would otherwise share a cache entry and
	// whichever resolved first would win (dd_relations vs a 'dato_full' column
	// both commonly declare no filters).
	const cacheKey = `${RECORD_KEY(record.section_tipo, record.section_id)}|${(hop.sectionFilter ?? []).join(',')}|${(hop.componentFilter ?? []).join(',')}|${hop.dedupeSections === true ? 'dedup' : 'raw'}|${serviceFilterKey(ctx, hop)}`;
	const cached = ctx.relationListCache.get(cacheKey);
	if (cached !== undefined) return cached;

	const host = { section_tipo: record.section_tipo, section_id: Number(record.section_id) };
	const filters =
		hop.componentFilter !== undefined && hop.componentFilter.length > 0
			? hop.componentFilter.map((tipo) => ({ ...host, from_component_tipo: tipo }))
			: [host];
	// v6 ROW GRANULARITY: ONE ENTRY PER STORED RELATION ELEMENT.
	// relation_list::get_diffusion_dato (:238-375) runs the inverse search (one
	// row per OWNER record) and then walks each owner's `relations` array,
	// emitting one pseudo-locator per element that points back here. So an owner
	// citing this record twice yields two entries (games.dd_relations publishes
	// rsc167/84 twice). findInverseReferences GROUPs BY (section_tipo,
	// section_id) and would collapse them; the breakdown keeps the granularity.
	// 'dato_full' nodes are the exception — they publish each referencing
	// SECTION once — which is what hop.dedupeSections selects below.
	const sectionTipos =
		hop.sectionFilter !== undefined && hop.sectionFilter.length > 0 ? hop.sectionFilter : 'all';
	// dedupeSections ('dato_full' nodes) → one entry per referencing SECTION,
	// which is exactly what the GROUPed query returns. Otherwise take the
	// breakdown: one hit per stored relation, v6's own row granularity.
	const hits =
		hop.dedupeSections === true
			? await findInverseReferences(filters, { sectionTipos, limit: false, order: 'section_id' })
			: await findInverseReferenceLocators(filters, {
					sectionTipos,
					limit: false,
					order: 'section_id',
				});
	// OWNER SCOPE. v6 searches the relation-capable matrix tables only — a table
	// whose ontology node sets inverse_relations=false (matrix_projects) is not
	// scanned, so a project never appears as an inverse reference. The index
	// spans every table regardless, so without this filter v7 published dd153
	// project rows that v6 never emits (informant.dd_relations).
	const relationTables = new Set(await getRelationTables());
	const linking: StoredLocator[] = [];
	for (const hit of hits) {
		const table = await linkedRecordTable(hit.section_tipo);
		if (table === null || !relationTables.has(table)) continue;
		linking.push({
			section_tipo: hit.section_tipo,
			section_id: String(hit.section_id),
		});
	}
	const locators = await serviceFiltered(ctx, linking, hop.serviceFilter);
	ctx.relationListCache.set(cacheKey, locators);
	return locators;
}

/**
 * relation_index locators — component_relation_index STORES NOTHING: it is an
 * inverse index computed per read from matrix_relation_index ("who points at
 * me?"), so the stored-slice read yields [] and the field would publish NULL
 * silently. This is the SAME computed flow the read path runs
 * (readRelationIndexData, core/relations/models/relation_index.ts —
 * PHP class.component_relation_index.php get_data :160 /
 * search_related::get_referenced_locators :489), reusing its two engines:
 * resolveIndexConfig for the component's inverse question (relation type =
 * properties.config_relation.relation_type ?? dd96; pointing sections = the
 * request_config sqo targets, else 'all') and findInverseReferenceLocators for
 * the hits — but WITHOUT pagination: a publication takes the FULL inverse set,
 * never an edit page (limit: false; the component's editLimit is an edit-view
 * concern). Hits map through parseInverseEntry (the PHP parse_data field
 * mapping), whose output already satisfies the walker's locator contract:
 * section_tipo (string) + section_id (canonical INT —
 * WC-2026-08-10-section-id-int-canonical; relation_list's String() is a
 * pinned frozen-consumer edge, NOT copied here). parse_data renames
 * from_component_tipo → from_component_top_tipo, so the fallback link stamps
 * hop.tipo — the same stamp relation_list locators take, kept deliberately.
 * On an unmaintained instance requireRelationIndex THROWS (inside the find):
 * that propagates into the per-field error list on purpose — swallowing it
 * into an empty locator list would be silent scope narrowing.
 */
async function relationIndexLocators(
	ctx: RunContext,
	record: MatrixRecord,
	hop: { tipo: string },
): Promise<StoredLocator[]> {
	// The inverse-question config is ontology-derived and query-heavy when the
	// component declares a request_config — resolve once per (hop, section).
	const configKey = `${hop.tipo}|${record.section_tipo}`;
	let config = ctx.relationIndexConfigCache.get(configKey);
	if (config === undefined) {
		config = await relationIndexQuestion(hop.tipo, record.section_tipo);
		ctx.relationIndexConfigCache.set(configKey, config);
	}

	// The key carries EVERY resolved filter the query depends on: hop tipo
	// (per-component question), relation type and target sections.
	const targetsKey = config.targetSections === 'all' ? 'all' : config.targetSections.join(',');
	const cacheKey = `${RECORD_KEY(record.section_tipo, record.section_id)}|${hop.tipo}|${config.relationType}|${targetsKey}`;
	const cached = ctx.relationIndexCache.get(cacheKey);
	if (cached !== undefined) return cached;

	// THE core locator source (relations/locator_source.ts) — one computation
	// for this hop, the export walk and the flat reader; memoized here per run.
	const locators = (await computedIndexLocators(
		record.section_tipo,
		record.section_id,
		hop.tipo,
		config,
	)) as StoredLocator[];
	ctx.relationIndexCache.set(cacheKey, locators);
	return locators;
}

/**
 * relation_children locators — component_relation_children is the OTHER
 * computed relation model: nothing is stored under its tipo; the children are
 * derived from the inverse dd48 parent locators (records whose
 * component_relation_parent points at this record). Reuses getChildren — the
 * SAME engine relationChildrenResolver rides (core/relations/children.ts; PHP
 * class.component_relation_children.php get_dato → get_children) — with
 * limit 0 = ALL (a publication takes the whole set, not an edit page) and the
 * hop's own tipo passed explicitly (else getChildren re-derives it through an
 * ontology walk). ChildLocator already matches the walker's locator contract
 * field-for-field: section_tipo, section_id (canonical INT, WC-2026-08-10),
 * from_component_tipo (= the children tipo) and type ('dd48'); the map below
 * restates the four fields so a future ChildLocator field change cannot leak
 * unvetted extras into published values.
 */
async function relationChildrenLocators(
	ctx: RunContext,
	record: MatrixRecord,
	hop: { tipo: string },
): Promise<StoredLocator[]> {
	// Per-record cache is load-bearing: with a section_map thesaurus order
	// getChildren sibling-orders in process — one target-record read PER CHILD.
	const cacheKey = `${RECORD_KEY(record.section_tipo, record.section_id)}|${hop.tipo}`;
	const cached = ctx.relationChildrenCache.get(cacheKey);
	if (cached !== undefined) return cached;

	// THE core locator source (relations/locator_source.ts), memoized per run.
	const locators = (await computedChildrenLocators(
		record.section_tipo,
		record.section_id,
		hop.tipo,
	)) as StoredLocator[];
	ctx.relationChildrenCache.set(cacheKey, locators);
	return locators;
}

/**
 * A hop's locator source. A hop through a non-component model (a section, a
 * legacy diffusion pseudo-model) keeps the stored-slice read it always had; a
 * COMPONENT model answers through the core contract, which throws for a
 * relation model that declares none.
 */
function hopLocatorSource(model: string): 'stored' | 'relation_children' | 'relation_index' {
	return model.startsWith('component_') && getColumnNameByModel(model) === 'relation'
		? locatorSourceOf(model)
		: 'stored';
}

/** The locators a component holds on one record, from its model's source (hopLocatorSource). */
async function componentLocatorsOf(
	ctx: RunContext,
	record: MatrixRecord,
	component: { tipo: string; model: string },
): Promise<readonly unknown[]> {
	const source = hopLocatorSource(component.model);
	if (source === 'relation_index') return relationIndexLocators(ctx, record, component);
	if (source === 'relation_children') return relationChildrenLocators(ctx, record, component);
	return readComponentItems(record, component.tipo, component.model) ?? [];
}

/**
 * Resolve one field's atoms for one record — the recursive twin of PHP
 * diffusion_chain_processor::resolve_chain: root ddos execute against the
 * record itself; each relation hop reads its locators, queues linked
 * plan-section records, and executes its CHILD ddos against every linked
 * record (per-locator recursion), falling back to the locator itself as the
 * value when no child resolves.
 */
async function resolveFieldAtoms(
	ctx: RunContext,
	prepared: PreparedField,
	primary: MatrixRecord,
	level: number,
	recordPublishable: boolean,
): Promise<MetaValueIR[]> {
	if (prepared.unsupportedHopFns.length > 0) {
		throw new DedaloError('diffusion.unported_fn', {
			message: `unported relation-hop fn(s) ${prepared.unsupportedHopFns.join(', ')} — field skipped (ledgered)`,
			coordinates: { fns: prepared.unsupportedHopFns.join(', ') },
		});
	}
	return walkChainLevel(ctx, prepared, primary, level, recordPublishable, '', []);
}

/**
 * ddo lang pin (component_common :3341-3349): keep the pinned lang's entries
 * (nolan passes) and emit them lang-neutral.
 *
 * PREFER, don't ELIMINATE. v6's component_select_lang::get_valor reads the
 * lang NAMES resolved in DEDALO_DATA_LANG, but when a language has no name in
 * that lang it still resolves one (interview/oh1-31 publishes "English").
 * Filtering to the pinned lang unconditionally emptied the field instead, so
 * the column published NULL where v6 had a value. Keep the pinned subset only
 * when there IS one; otherwise the atoms pass unchanged.
 *
 * A TRANSLITERABLE component (hasLangVersions: with_lang_versions,
 * component_iri) pinned to a lang is v6's instance IN that lang: its version
 * when one exists, the lg-nolan base only when it does not (v6
 * class.diffusion_sql.php:1727 / component_iri get_diffusion_value). Its
 * lang-null atoms ARE that base, so letting them pass beside an existing
 * version would publish base + version joined. Scoped to transliterables: for
 * every other model a lang-null atom is lang-independent data and keeps
 * passing as before.
 *
 * Exported for the gate (with_lang_versions_native) — the walk calls nothing
 * else for a pinned terminal, so testing this IS testing the walk's pin.
 */
export async function applyDdoLangPin(
	stepAtoms: MetaValueIR[],
	pinLang: string,
	tipo: string,
	model: string,
): Promise<MetaValueIR[]> {
	const exact = stepAtoms.filter((atom) => atom.lang === pinLang);
	const pinned =
		exact.length > 0 && (await hasLangVersions(tipo, model))
			? exact
			: stepAtoms.filter((atom) => atom.lang === null || atom.lang === pinLang);
	return pinned.length > 0 ? pinned.map((atom) => ({ ...atom, lang: null })) : stepAtoms;
}

/**
 * One resolve_chain level: the child ddos of `parentKey` executed against
 * ONE record. `visited` is the path-aware ancestor guard (chain_processor
 * :86-96) — sibling references to the same section still resolve, only a
 * true cycle is blocked.
 */
async function walkChainLevel(
	ctx: RunContext,
	prepared: PreparedField,
	record: MatrixRecord,
	level: number,
	isPublishable: boolean,
	parentKey: string,
	visited: string[],
): Promise<MetaValueIR[]> {
	const selfKey = RECORD_KEY(record.section_tipo, record.section_id);
	const path = visited.includes(selfKey) ? visited : [...visited, selfKey];
	const steps = prepared.childrenByParent.get(parentKey) ?? [];
	const atoms: MetaValueIR[] = [];

	for (const step of steps) {
		if (step.kind === 'system') {
			const value =
				step.source === 'publish_timestamp'
					? ctx.options.runStartedAt
					: step.source === 'section_id'
						? record.section_id
						: record.section_tipo;
			atoms.push({ kind: 'scalar', value, lang: null });
			continue;
		}

		// A DEGRADED ddo (tipo absent from the ontology) resolves to zero atoms,
		// which is exactly what the oracle does at this point:
		// resolve_ddo_value :133-152 → component_common::get_instance returns
		// null, PHP logs it and the ddo contributes []. Its COLUMN still exists
		// (leafMergeColumns keeps it) and publishes an empty slot; the compile
		// degradation already named it in the run report.
		if (step.kind === 'degraded') continue;

		// PHP resolve_chain child filter (:97-99): a section-scoped ddo only
		// executes against records of its declared section.
		if (step.sectionTipo !== '' && step.sectionTipo !== record.section_tipo) continue;

		if (step.kind === 'component') {
			// component_info: the LIVE widget compute, PARSED face, async included
			// (PHP component_info::get_diffusion_data overrides the common door —
			// no fn, no stored slice). WC-2026-11-12-info-live-publication-export +
			// WC-2026-11-13-info-parsed-face-published (owner D1/C9).
			if (getFlatValueFamily(step.model) === 'info') {
				atoms.push(
					...(await infoPublicationAtoms(infoEnvOf(ctx), record, step.tipo, {
						sourceId: step.ddoId,
						tipo: step.tipo,
					})),
				);
				continue;
			}
			// component_external: the value is DERIVED from the remote record
			// (PHP component_external::get_data → load_data_from_remote), never a
			// stored slot — external_value.ts (T1-42).
			if (isExternalTerminal(step)) {
				atoms.push(
					...(await externalPublicationAtoms(externalEnvOf(ctx, prepared), record, step.tipo, {
						sourceId: step.ddoId,
						tipo: step.tipo,
					})),
				);
				continue;
			}
			// Custom ddo fn dispatch (component_common :3274-3326). ONE door, and
			// it either resolves or throws — see resolveComponentFnAtoms.
			if (step.fn !== undefined) {
				atoms.push(
					...(await resolveComponentFnAtoms(
						componentFnEnvOf(ctx, prepared.outputMaxBytes),
						record,
						step,
					)),
				);
				continue;
			}
			// Terminal atoms carry NO section identity — the first-ddo relation
			// stamps its locator identity on them (chain_processor :322-341),
			// exactly like the PHP dd objects.
			// WHERE v6 TRIMS. component_input_text::get_valor (:218-229) trims each
			// stored entry, so a component read DIRECTLY as the resolution target is
			// published trimmed. A value reached as somebody else's LABEL is not:
			// a portal ddo carrying `label` resolves through get_locator_value, and a
			// component_select resolves through get_ar_list_of_values — neither calls
			// get_valor. That is the whole rule, and it is why v6 publishes
			// "Magazine article " (select label) and "…Gorka " (portal label) with
			// their spaces intact while trimming "Alba " (direct read of rsc86).
			const parentStep =
				step.parent === undefined
					? undefined
					: prepared.field.sourceChain.find(
							(candidate) => candidate.kind !== 'system' && candidate.tipo === step.parent,
						);
			const viaLabel =
				parentStep !== undefined &&
				parentStep.kind === 'relation-hop' &&
				(parentStep.labelExpansion === true || parentStep.model === 'component_select');
			let stepOptions = viaLabel ? { ...(step.options ?? {}), __via_label: true } : step.options;
			// rdf get_data_number: the stored token's PHP type rides the atom.
			if (prepared.field.leafNumberTypes === true) {
				stepOptions = { ...(stepOptions ?? {}), [PHP_NUMBER_TYPES_OPTION]: true };
			}
			// v6 component_image: an image that lives on another site publishes that address.
			const external =
				step.model === 'component_image' ? await externalImageAddress(record, step.tipo) : null;
			if (external !== null) {
				atoms.push({
					kind: 'scalar',
					value: external,
					lang: null,
					meta: { tipo: step.tipo, ...(step.ddoId === undefined ? {} : { sourceId: step.ddoId }) },
				});
				continue;
			}
			let stepAtoms = await publicPublicationValue(
				record,
				step.tipo,
				step.model,
				{
					sourceId: step.ddoId,
					tipo: step.tipo,
				},
				textLinkVerdictOf(ctx),
				stepOptions,
			);
			if (step.model === 'component_iri' && stepAtoms.length > 0) {
				// With an iri parser the title IS the dd560 label; without one the stored
				// item is published as it is, plus its label when it holds no title.
				const titles = await iriTitlesByItemId(ctx, record, step.tipo);
				const viaParser = prepared.field.transform.some((parserStep) =>
					parserStep.fn.startsWith('parser_iri::'),
				);
				stepAtoms = stepAtoms.map((atom) =>
					atom.kind === 'json' && Array.isArray(atom.value)
						? { ...atom, value: withIriTitles(atom.value, titles, viaParser) }
						: atom,
				);
			}
			if (step.pinLang !== undefined) {
				stepAtoms = await applyDdoLangPin(stepAtoms, step.pinLang, step.tipo, step.model);
			}
			atoms.push(...stepAtoms);
			continue;
		}

		atoms.push(...(await resolveHop(ctx, prepared, step, record, level, isPublishable, path)));
	}

	return atoms;
}

/**
 * Do the ddos under `parentTipo` that apply to a record of `sectionTipo` end in a
 * value component (whose atoms name no record)? A hop's target section is only known
 * at run time, so below the first level every ddo counts ('' = any section).
 */
function endsInValueComponent(
	childrenByParent: ReadonlyMap<string, ResolveStep[]>,
	parentTipo: string,
	sectionTipo: string,
	visited: readonly string[] = [],
): boolean {
	if (visited.includes(parentTipo)) return false;
	const path = [...visited, parentTipo];
	return (childrenByParent.get(parentTipo) ?? []).some((child) => {
		if (child.kind === 'component') return scopeAdmits(child.sectionTipo, sectionTipo);
		if (child.kind !== 'relation-hop') return false;
		return (
			scopeAdmits(child.sectionTipo, sectionTipo) &&
			endsInValueComponent(childrenByParent, child.tipo, '', path)
		);
	});
}

/** A ddo's section scope against a record's section; '' on either side = any. */
function scopeAdmits(scope: string, sectionTipo: string): boolean {
	return scope === '' || sectionTipo === '' || scope === sectionTipo;
}

/**
 * The ddo `empty_value` placeholder (T2-DIF-2; frozen-v7 chain_processor
 * :370-405): a clone of the parent locator whose section_id is the declared
 * value, `from_component_tipo` = the hop. On a nested hop whose chain ends in a
 * value component it names no record: those values name none either, and the FIRST
 * hop stamps its locator on both, so a grouping parser keeps the placeholder in its
 * slot (WC-2026-12-23-diffusion-nested-empty-value-order). Otherwise — a `level: "record"`
 * hop included, whose values name their own target — it names the locator it stands in for.
 */
function emptyValuePlaceholder(
	prepared: PreparedField,
	hop: Extract<ResolveStep, { kind: 'relation-hop' }>,
	sectionTipo: string,
	sectionId: number | string,
): MetaValueIR {
	const ownIdentity =
		prepared.field.sourceChain[0] === hop ||
		hop.level === 'record' ||
		!endsInValueComponent(prepared.childrenByParent, hop.tipo, sectionTipo);
	return {
		kind: 'chain',
		links: [
			{
				sectionTipo,
				sectionId: hop.emptyValue as string,
				fromComponentTipo: hop.tipo,
				model: hop.model,
			},
		],
		lang: null,
		meta: {
			sourceId: hop.ddoId,
			tipo: hop.tipo,
			placeholder: true,
			...(ownIdentity ? { sectionId, sectionTipo } : {}),
		},
	};
}

/**
 * Values read below the first hop keep the record they were read from: the innermost hop stamps it,
 * the outer ones leave it. The first hop needs none — its record is the atom's section identity.
 */
function withLeafRecord(atoms: MetaValueIR[], record: string, isFirstHop: boolean): MetaValueIR[] {
	if (isFirstHop) return atoms;
	return atoms.map((atom) =>
		atom.meta?.leafRecord === undefined
			? { ...atom, meta: { ...atom.meta, leafRecord: record } }
			: atom,
	);
}

/**
 * The link a hop follows. A ddo_map may name one relation twice: each ddo reads the whole list again,
 * so the ddo is the relation, not its component alone.
 */
function readLinkOf(
	prepared: PreparedField,
	hop: Extract<ResolveStep, { kind: 'relation-hop' }>,
	position: number,
	record: string,
): ReadLink {
	return {
		relation: `${prepared.field.sourceChain.indexOf(hop)}#${hop.tipo}`,
		position,
		record,
	};
}

/** The values one link of a relation gives, stamped with that link (ValueMeta.readPath). */
function readThrough(atoms: MetaValueIR[], link: ReadLink): MetaValueIR[] {
	return atoms.map((atom) => ({
		...atom,
		meta: { ...atom.meta, readPath: [link, ...(atom.meta?.readPath ?? [])] },
	}));
}

type RelationHop = Extract<ResolveStep, { kind: 'relation-hop' }>;

/** What every locator of one hop on one record shares. */
interface HopRun {
	ctx: RunContext;
	prepared: PreparedField;
	hop: RelationHop;
	level: number;
	/** Is the record the hop starts from publishable? */
	isPublishable: boolean;
	visited: string[];
	children: readonly ResolveStep[];
	/** The sections the child ddos read (childSectionWhitelist); empty = any. */
	whitelist: ReadonlySet<string>;
	/** Does this hop start the field's chain? */
	isFirstDdo: boolean;
	/** The locators the component derived, not stored (`calculated_references`). */
	calculated: ReadonlySet<StoredLocator>;
}

/** One locator of a hop, with the record it names. */
interface HopTarget {
	locator: StoredLocator;
	sectionTipo: string;
	sectionId: number | string;
	key: string;
	readLink: ReadLink;
	/** The matrix row; null = none. */
	record: MatrixRecord | null;
	isPublishable: boolean;
}

/** What one locator gives: value atoms, or the link whose section label is the value. */
interface HopYield {
	atoms: MetaValueIR[];
	labelLink?: ResolvedLink;
}

const NO_YIELD: Readonly<HopYield> = { atoms: [] };

/** One relation hop on one record (PHP process_relation_component). */
async function resolveHop(
	ctx: RunContext,
	prepared: PreparedField,
	hop: RelationHop,
	record: MatrixRecord,
	level: number,
	isPublishable: boolean,
	visited: string[],
): Promise<MetaValueIR[]> {
	const isFirstDdo = prepared.field.sourceChain[0] === hop;
	// Custom hop fn: get_diffusion_iconography REPLACES the hop's resolution
	// entirely (PHP get_diffusion_data fn dispatch :3274-3326 — the fn result
	// is the value; no child recursion, no frontier queueing: an fn_terminal
	// ddo yields a composed value, not locators the old engine could follow).
	if (prepared.iconography !== null && isFirstDdo) {
		return iconographyAtoms(ctx, record, hop, prepared.iconography, {
			isPublishable,
			publishableOverride: prepared.field.policy.publishableOverride === true,
		});
	}

	const { locators, calculated } = await hopLocators(ctx, hop, record);
	const children = prepared.childrenByParent.get(hop.tipo) ?? [];
	// External children: the hop's remote rows in ONE bounded fan-out (no-op
	// without a component_external child; never throws).
	await prefetchHopExternalRows(externalEnvOf(ctx, prepared), children, locators);
	const run: HopRun = {
		ctx,
		prepared,
		hop,
		level,
		isPublishable,
		visited,
		children,
		whitelist: childSectionWhitelist(children),
		isFirstDdo,
		calculated,
	};

	const groups: MetaValueIR[][] = [];
	const labels: MetaValueIR[] = [];
	for (const [position, locator] of locators.entries()) {
		const { atoms, labelLink } = await resolveHopLocator(run, locator, position);
		groups.push(atoms);
		if (labelLink !== undefined) labels.push(...(await linkLabelAtoms(run, locator, labelLink)));
	}
	// The section labels belong to no source group.
	stampChainGroups(run, groups);
	return [...groups.flat(), ...labels];
}

/** The section label one locator publishes, a derived one in the main language when the ddo says so. */
async function linkLabelAtoms(
	run: HopRun,
	locator: StoredLocator,
	link: ResolvedLink,
): Promise<MetaValueIR[]> {
	const { ctx, hop } = run;
	const labels = await sectionLabelAtoms(ctx, [link], hop.tipo, hop.ddoId);
	if (!publishesMainLanguage(run, locator)) return labels;
	return labelsInMainLanguage(labels, ctx.parserCtx.mainLang, ctx.parserCtx.langs);
}

/**
 * Locator source dispatch: the diffusion node defines the chain, but WHERE
 * a hop's locators come from is the model's storage contract — three models
 * are COMPUTED (they store nothing under their tipo, so a stored-slice read
 * yields [] and the field publishes NULL silently): relation_list = inverse
 * references (ddo-filtered), component_relation_index = the inverse index,
 * component_relation_children = derived dd48 children. Every other relation
 * model reads its stored slice of the record. ONLY the source differs —
 * queueing, gates and child recursion treat all hops identically.
 * The COMPONENT half of the dispatch is the core locator source's
 * (relations/locator_source.ts locatorSourceOf, keyed on the descriptor's
 * resolveData contract); this resolver only memoizes the computed ones per run.
 */
async function sourceLocators(
	ctx: RunContext,
	hop: RelationHop,
	record: MatrixRecord,
): Promise<StoredLocator[]> {
	if (hop.model === 'relation_list') return relationListLocators(ctx, record, hop);
	const items = (await componentLocatorsOf(ctx, record, hop)) as readonly StoredLocator[];
	const locators = items.filter(
		(locator): locator is StoredLocator =>
			locator !== null &&
			typeof locator === 'object' &&
			typeof locator.section_tipo === 'string' &&
			locator.section_id !== undefined &&
			locator.section_id !== null,
	);
	// Root-node parent fallback: only when the component stored nothing, so a
	// real parent always wins.
	if (hop.model === 'component_relation_parent' && locators.length === 0) {
		return rootParentLocators(ctx, hop, record);
	}
	return locators;
}

/** The hierarchy record a root node hangs from (see rootHierarchyParentId), or none. */
async function rootParentLocators(
	ctx: RunContext,
	hop: RelationHop,
	record: MatrixRecord,
): Promise<StoredLocator[]> {
	const rootId = await rootHierarchyParentId(ctx, record.section_tipo, record.section_id);
	if (rootId === null) return [];
	return [
		{
			section_tipo: 'hierarchy1',
			section_id: String(rootId),
			from_component_tipo: hop.tipo,
			type: 'dd47',
		},
	];
}

/** The locators a hop walks, in order, and which of them the component derived. */
async function hopLocators(
	ctx: RunContext,
	hop: RelationHop,
	record: MatrixRecord,
): Promise<{ locators: StoredLocator[]; calculated: ReadonlySet<StoredLocator> }> {
	let locators = await sourceLocators(ctx, hop, record);

	// A main-scoped dataframe hop (T2-DIF-3, frozen-v7 component_dataframe::
	// get_diffusion_data): only the frames of its main component. A non-frame
	// entry in the slot is never a frame of anything.
	const mainTipo = hop.mainComponentTipo;
	if (mainTipo !== undefined) {
		locators = locators.filter(
			(locator) => isDataframeEntry(locator) && locator.main_component_tipo === mainTipo,
		);
	}

	// `calculated_references`: what the component derives, after what it stores.
	let derived: StoredLocator[] = [];
	if (hop.calculatedReferences !== undefined) {
		derived = (await calculatedLocators(
			{ sectionTipo: record.section_tipo, sectionId: record.section_id, columns: record.columns },
			hop.tipo,
			hop.model,
		)) as StoredLocator[];
		locators = [...locators, ...derived];
	}

	// ddo data_slice — array_slice over the hop's LOCATORS before any resolve.
	if (hop.dataSlice !== undefined) {
		locators = phpArraySlice(locators, hop.dataSlice.offset, hop.dataSlice.length);
	}
	return { locators, calculated: new Set(derived) };
}

/** Child section whitelist (chain_processor :237-243). */
function childSectionWhitelist(children: readonly ResolveStep[]): Set<string> {
	const whitelist = new Set<string>();
	for (const child of children) {
		// A degraded child declares no section (it never executes), so it
		// narrows nothing — the oracle's whitelist comes from resolvable ddos.
		if (child.kind === 'system' || child.kind === 'degraded') continue;
		if (child.sectionTipo !== '') whitelist.add(child.sectionTipo);
	}
	return whitelist;
}

/** One locator of the hop: gates, frontier queueing, then its value. */
async function resolveHopLocator(
	run: HopRun,
	locator: StoredLocator,
	position: number,
): Promise<HopYield> {
	const { ctx, prepared, hop } = run;
	const sectionTipo = locator.section_tipo as string;
	const sectionId = locator.section_id as number | string;
	const key = RECORD_KEY(sectionTipo, sectionId);

	// DIFF-C (RCY-242): a target the run's principal may not read is DROPPED
	// before any read — no child value, no fallback locator (a later parser
	// would resolve it to the target's term), no queueing — with the
	// `[frontier] REFUSED` ledger line. The frontier row path's law, applied
	// to the values a hop projects into its OWNER's row.
	if (!(await frontierTargetAllowed(ctx, sectionTipo, sectionId))) return NO_YIELD;
	// Load the target now: the gate and any child ddo both need the record.
	const loaded = await loadRecords(ctx, sectionTipo, [sectionId]);
	const record = loaded.get(key) ?? null;
	const target: HopTarget = {
		locator,
		sectionTipo,
		sectionId,
		key,
		readLink: readLinkOf(prepared, hop, position, key),
		record,
		// Linked-record publishability: section override wins, else live gate.
		isPublishable: await hopTargetPublishable(ctx, sectionTipo, record),
	};

	queueHopTarget(run, target);
	if (!publishesTarget(run, target)) return NO_YIELD;
	if (childrenApply(run, target)) return { atoms: await childValueAtoms(run, target) };
	// No child resolved: a whitelist-scoped hop drops foreign locators
	// (:364-383 — relation_list / end-ddo section filters) — or, with a ddo
	// empty_value, emits its placeholder in their place (T2-DIF-2).
	if (run.whitelist.size > 0 && !run.whitelist.has(sectionTipo)) {
		return { atoms: emptyValueAtoms(run, target) };
	}
	return locatorValue(run, target);
}

/**
 * A. QUEUE for top-level publication (chain_processor :271-280): level
 * budget, section must have a SectionPlan, unpublishable records queue
 * too (writers must delete them). relation_list hops NEVER queue (:274).
 * A calculated reference is an inverse one too: named here, published by its own run.
 */
function queueHopTarget(run: HopRun, target: HopTarget): void {
	const { ctx, hop, level } = run;
	if (level <= 0 || hop.model === 'relation_list') return;
	if (run.calculated.has(target.locator) || !ctx.sectionPlans.has(target.sectionTipo)) return;
	enqueueFrontier(ctx, level - 1, target.sectionTipo, target.sectionId);
}

/** Does the column publish this locator, given both records' publication state? */
function publishesTarget(run: HopRun, target: HopTarget): boolean {
	const { hop } = run;
	const policy = run.prepared.field.policy;
	// FIELD-LEVEL is_publishable OVERRIDE (v6 is_publicable). v6 reads it as
	// `isset($args->is_publicable) ? (bool)$args->is_publicable : get_is_publicable($locator)`
	// (diffusion_sql::resolve_value :5034-5040, count_data_elements :4396-4402): when the
	// column declares it, the per-locator publication check is SKIPPED and every locator
	// counts. v7 honoured is_publishable only on the table node, so the field-level override
	// was dropped — publications.authors_count published 0 where v6 counted 1.
	if (policy.publishableOverride === true) return true;
	// An unpublishable parent leaves TRUE locators untouched (:266-270).
	if (target.isPublishable) return run.isPublishable;

	const filterUnpublishable = policy.filterUnpublishable === true;
	if (keepsUnpublishable(hop.model, filterUnpublishable)) return true;
	return !filterUnpublishable && readsThroughUnpublished(run);
}

/**
 * Is an unpublishable target of this hop read THROUGH to its children
 * (chain_processor :282-314)? Only a value-source select/portal with deeper ddos
 * (or add_parents), and only from a PUBLISHABLE parent: a published book names its
 * unpublished author, an unpublished one names nobody
 * (WC-2026-12-26-diffusion-unpublished-owner-names-nobody).
 * A column declaring filter_unpublishable (migrated from diffusion_sql::resolve_value,
 * which filters unconditionally) never reads through.
 */
function readsThroughUnpublished(run: HopRun): boolean {
	if (!run.isPublishable || !VALUE_SOURCE_MODELS.has(run.hop.model)) return false;
	return run.children.length > 0 || run.hop.addParents === true;
}

/**
 * B. Does the ddo_map define children for this locator's section (:316-341)?
 * Explicit chains are NOT level-gated — depth is bounded by the ddo tree + the
 * visited ancestor guard (PHP note :318).
 *
 * The recursed/fallback split mirrors PHP EXACTLY: resolve_chain returns
 * one wrapper per child ddo MATCHING the locator's section — when a
 * child executed (even to an empty value) the locator contributes its
 * child values ONLY (no fallback, `$relation_values` gains nothing for
 * an empty child); the raw-locator fallback fires only when NO child
 * ddo applied (none defined / section mismatch / cycle-blocked).
 */
function childrenApply(run: HopRun, target: HopTarget): boolean {
	const { whitelist, visited, children } = run;
	if (whitelist.size > 0 && !whitelist.has(target.sectionTipo)) return false;
	if (visited.includes(target.key)) return false;
	return children.some(
		(child) =>
			child.kind !== 'system' &&
			child.kind !== 'degraded' &&
			(child.sectionTipo === '' || child.sectionTipo === target.sectionTipo),
	);
}

/** The child ddos' values on the target, stamped with where they were read. */
async function childValueAtoms(run: HopRun, target: HopTarget): Promise<MetaValueIR[]> {
	const { hop, isFirstDdo } = run;
	let atoms = await walkHopTarget(run, target);
	// ddo empty_value (T2-DIF-2): this parent locator's children resolved
	// nothing — ONE placeholder keeps the per-item alignment.
	if (atoms.length === 0) return emptyValueAtoms(run, target);
	if (publishesMainLanguage(run, target.locator)) {
		atoms = inMainLanguage(atoms, run.ctx.parserCtx.mainLang, run.ctx.parserCtx.langs);
	}
	if (isFirstDdo || hop.level === 'record') atoms = withSectionIdentity(atoms, target);
	return readThrough(withLeafRecord(atoms, target.key, isFirstDdo), target.readLink);
}

/** Is this a derived reference of a ddo that publishes those in the main language? */
function publishesMainLanguage(run: HopRun, locator: StoredLocator): boolean {
	return run.hop.calculatedReferences === 'main_language' && run.calculated.has(locator);
}

/** The child ddos walked on the target's record. */
async function walkHopTarget(run: HopRun, target: HopTarget): Promise<MetaValueIR[]> {
	const { ctx, prepared, hop, level, visited } = run;
	// No matrix row: an EXTERNAL record (a Zenon id has none by
	// construction) is walked on an identity-only placeholder when an
	// owned component_external child derives its value remotely (the
	// read path's law, relation_core resolvePortalTarget — T1-42);
	// otherwise the record is gone: PHP reads empty components (no
	// fallback).
	let walked = target.record;
	if (walked === null && (await externalPlaceholderApplies(run.children, target.sectionTipo))) {
		walked = externalTargetRecord(target.sectionTipo, target.sectionId);
	}
	if (walked === null) return [];
	return walkChainLevel(ctx, prepared, walked, level - 1, target.isPublishable, hop.tipo, visited);
}

/**
 * Stamp the parent locator's identity onto identity-less terminal
 * atoms (:322-341) — merge/pipe grouping runs per FIRST-hop record.
 */
function withSectionIdentity(atoms: MetaValueIR[], target: HopTarget): MetaValueIR[] {
	const { sectionId, sectionTipo } = target;
	return atoms.map((atom) =>
		atom.meta?.sectionTipo === undefined || atom.meta?.sectionTipo === null
			? { ...atom, meta: { ...atom.meta, sectionId, sectionTipo } }
			: atom,
	);
}

/** The ddo's `empty_value` placeholder for a locator that gave nothing; none when undeclared. */
function emptyValueAtoms(run: HopRun, target: HopTarget): MetaValueIR[] {
	const { prepared, hop } = run;
	if (hop.emptyValue === undefined) return [];
	return readThrough(
		[emptyValuePlaceholder(prepared, hop, target.sectionTipo, target.sectionId)],
		target.readLink,
	);
}

/** Fallback: the locator itself is the value (:385-423). */
async function locatorValue(run: HopRun, target: HopTarget): Promise<HopYield> {
	const { ctx, prepared, hop } = run;
	const { sectionId, sectionTipo, readLink } = target;
	const link = linkOfTarget(hop, target);
	// map_locator_to_section_label: section-node terms, one atom per lang.
	if (prepared.hopEmitsSectionLabels) return { atoms: [], labelLink: link };
	const chain = prepared.needsAncestors
		? await ancestorChainOf(ctx, link, prepared.untranslated)
		: [];
	const atom: MetaValueIR = {
		kind: 'chain',
		links: chain.length > 0 ? chain : [link],
		lang: null,
		meta: { sourceId: hop.ddoId, tipo: hop.tipo, sectionId, sectionTipo, readPath: [readLink] },
	};
	if (!publishesMainLanguage(run, target.locator)) return { atoms: [atom] };
	return { atoms: inMainLanguage([atom], ctx.parserCtx.mainLang, ctx.parserCtx.langs) };
}

const isStoredText = (value: unknown): boolean => typeof value === 'string';
const isStoredValue = (value: unknown): boolean => value !== undefined;
const isIdKey = (value: unknown): boolean => typeof value === 'number' || typeof value === 'string';

/** A stored locator key, the link field that carries it, and the values it accepts. */
type LinkExtra = readonly [
	stored: string,
	field: keyof ResolvedLink,
	accepts: (value: unknown) => boolean,
];

/**
 * The inverse-index edge extras parseInverseEntry reconstructed.
 * Without these the index_meta projection can only emit the address half
 * of the edge, and a nine-key v6 indexation cell publishes as five.
 */
const EDGE_EXTRAS: readonly LinkExtra[] = [
	['type', 'type', isStoredText],
	['tag_id', 'tagId', isStoredValue],
	['tag_type', 'tagType', isStoredText],
	['component_tipo', 'componentTipo', isStoredText],
	['section_top_id', 'sectionTopId', isStoredValue],
	['section_top_tipo', 'sectionTopTipo', isStoredText],
	['from_component_top_tipo', 'fromComponentTopTipo', isStoredText],
];

/**
 * A dataframe frame carries its PAIRING (T2-DIF-3): the id_key joins it
 * to the main item it extends, on the consumer side.
 */
const FRAME_EXTRAS: readonly LinkExtra[] = [
	['id_key', 'idKey', isIdKey],
	['main_component_tipo', 'mainComponentTipo', isStoredText],
];

/** The locator as a resolved link, with the extras it stores. */
function linkOfTarget(hop: RelationHop, target: HopTarget): ResolvedLink {
	const { locator, sectionTipo, sectionId } = target;
	const link: ResolvedLink = {
		sectionTipo,
		sectionId,
		fromComponentTipo: locator.from_component_tipo ?? hop.tipo,
		model: hop.model,
	};
	const extras = isDataframeEntry(locator) ? [...EDGE_EXTRAS, ...FRAME_EXTRAS] : EDGE_EXTRAS;
	for (const [stored, field, accepts] of extras) {
		const value = locator[stored];
		if (accepts(value)) Object.assign(link, { [field]: value });
	}
	return link;
}

/**
 * Stamp every atom with the ordinal of the source locator it came from
 * (ValueMeta.chainGroup), when this hop is the one that groups the field.
 *
 * v6 groups a field's output PER SOURCE LOCATOR, and ONLY when the hop resolves
 * something PER SOURCE: resolve_value loops the locator list and reads a TARGET
 * COMPONENT on each (dd636: ww40 -> hierarchy40). A bare relation_list field with
 * no child ddo (dd1756 dd_relations) never goes through resolve_value at all — it
 * is relation_list::get_diffusion_value's `case 'dato'` (:889), a single flat
 * list published as ONE array. Grouping those blew dd_relations up by 1552
 * cells, measured.
 * v6's resolve_value groups per source locator for ANY first component, not
 * just relation_list: ref_publications_typology hops through a PORTAL
 * (rsc368 -> rsc138) and still publishes ["28"] | ["20"].
 * EXCEPT when the node declared output:'merged', which flattens every source
 * into ONE array (:5283-5293) — those carry a merge parser after migration,
 * so their presence is the marker to skip grouping.
 * A chain that declares its group level (`level: 'group'`) groups there instead,
 * numbered across the whole field (ctx.nextGroup).
 */
function stampChainGroups(run: HopRun, groups: readonly MetaValueIR[][]): void {
	const { ctx, prepared, hop } = run;
	const declaresGroups = prepared.field.sourceChain.some(
		(step) => step.kind === 'relation-hop' && step.level === 'group',
	);
	if (!(declaresGroups ? hop.level === 'group' : groupsByFirstHop(run))) return;
	for (const [index, atoms] of groups.entries()) {
		const chainGroup = declaresGroups ? ctx.nextGroup : index;
		for (const atom of atoms) atom.meta = { ...atom.meta, chainGroup };
		if (declaresGroups) ctx.nextGroup += 1;
	}
}

/** Without a declared level, the first hop groups when it reads children and nothing merges them. */
function groupsByFirstHop(run: HopRun): boolean {
	if (!run.isFirstDdo || run.children.length === 0) return false;
	return !run.prepared.steps.some((step) => step.fn === 'parser_helper::merge');
}

// ---------------------------------------------------------------------------
// merge_columns — deferred record-level synthetic value (oracle :626-655)
// ---------------------------------------------------------------------------

/**
 * A field that threw, as its run-report line. The report reaches any reader of the
 * section: the thrown value goes to the log (coordinates = the line's record + column),
 * the line carries the registered sentence (P2-23).
 */
function fieldFailure(
	record: Pick<MatrixRecord, 'section_tipo' | 'section_id'>,
	field: { id: string; columnName: string },
	error: unknown,
): FieldResolutionError {
	const coordinates = { section_tipo: record.section_tipo, section_id: record.section_id };
	return {
		sectionTipo: record.section_tipo,
		sectionId: record.section_id,
		fieldId: field.id,
		columnName: field.columnName,
		message: reportFailureText(error, {
			subsystem: 'diffusion',
			coordinates: { ...coordinates, field: field.id, column: field.columnName },
		}),
	};
}
/**
 * `plain_text`: the merged text of a search column — separators and double spaces
 * become the separator, one pass each and in this order, then the markup goes (v6
 * diffusion_sql merge_columns; WC-2026-12-24-diffusion-plain-text-values).
 */
function plainMergedText(values: readonly string[], separator: string): string {
	let text = values.join(separator);
	for (const mark of ['<br>', ' | ', '  ']) text = text.replaceAll(mark, () => separator);
	return phpStripTags(text);
}

/** What one source column lends a language; `ownOnly` = `untranslated: "empty"`, nothing borrowed. */
function sourceValueForLang(
	langValues: ColumnLangValues,
	lang: string | null,
	mainLang: string | null,
	ownOnly: boolean,
): string | null | undefined {
	const own = (lang !== null ? langValues.get(lang) : undefined) ?? langValues.get(NOLAN_KEY);
	if (ownOnly) return own;
	const main = mainLang !== null ? langValues.get(mainLang) : undefined;
	return own ?? main ?? langValues.values().next().value;
}

/**
 * merge_columns is computed PER PUBLISHED LANGUAGE, not once.
 *
 * The oracle builds this column while SAVING each row, so every row merges its
 * own language's values: the lg-cat row of informant.search_data carries
 * "Espanya"/"Dona", the lg-fra row "Reino de España"/"Femme". Collapsing it to a
 * single nolan string published the MAIN language into every row — 907 cells on
 * informant.search_data alone, and invisible column-by-column because all twelve
 * SOURCE columns matched perfectly; only their merge was wrong.
 *
 * Per lang the ladder is: the lang itself, then nolan (language-independent
 * sources such as dates), then the main lang, then whatever exists — so an
 * untranslated source still contributes its fallback exactly as the oracle's
 * saved row did.
 */
function mergeColumnsValues(
	fieldLangValues: Map<string, ColumnLangValues>,
	options: Record<string, unknown>,
	langs: readonly string[],
	mainLang: string | null,
	untranslatedEmpty: ReadonlySet<string>,
	/** SectionPlan.replacedFields: a source an alias replaced is read from the field that did. */
	replaced: Readonly<Record<string, string>> = {},
): ColumnLangValues {
	const rawColumns = options.columns;
	const columns: string[] = Array.isArray(rawColumns)
		? rawColumns.map((column) => String(column))
		: rawColumns
			? [String(rawColumns)]
			: [];
	const out: ColumnLangValues = new Map();
	if (columns.length === 0) return out;
	const separator = options.fields_separator !== undefined ? String(options.fields_separator) : ' ';

	const plainText = options.plain_text === true;
	const sourceOf = (fieldId: string): string => replaced[fieldId] ?? fieldId;
	// An empty language is then recorded, or the projection would fill it from the main one.
	const keepsEmpty = columns.some((fieldId) => untranslatedEmpty.has(sourceOf(fieldId)));

	const mergeForLang = (lang: string | null): string | null => {
		const merged: string[] = [];
		// COLUMN ORDER is the declared one, not the resolution order the map happens
		// to carry: search_data's twelve sources concatenate in a fixed sequence.
		for (const fieldId of columns) {
			const source = sourceOf(fieldId);
			const langValues = fieldLangValues.get(source);
			if (langValues === undefined) continue;
			const value = sourceValueForLang(langValues, lang, mainLang, untranslatedEmpty.has(source));
			if (value === null || value === undefined || value === '') continue;
			if (plainText && value === '0') continue; // PHP empty()
			merged.push(String(value));
		}
		if (merged.length === 0) return null;
		return plainText ? plainMergedText(merged, separator) : merged.join(separator);
	};

	for (const lang of langs) {
		const value = mergeForLang(lang);
		if (value !== null || keepsEmpty) out.set(lang, value);
	}
	// nolan backstop for any language outside the plan's list.
	const nolan = mergeForLang(null);
	if (nolan !== null) out.set(NOLAN_KEY, nolan);
	return out;
}

// ---------------------------------------------------------------------------
// Record processing (gate → fields → transform → projection)
// ---------------------------------------------------------------------------

/** The two report lists of one record: every line, and the lines that hold its row back. */
interface RecordReport {
	errors: FieldResolutionError[];
	failedFields: FieldResolutionError[];
}

/** A PUBLISHED record's column: its source chain, or the record's document of an RDF element. */
async function columnAtoms(
	ctx: RunContext,
	prepared: PreparedField,
	record: MatrixRecord,
	level: number,
	report: RecordReport,
): Promise<MetaValueIR[]> {
	const { rdfElementTipo } = prepared.field;
	if (rdfElementTipo === undefined) {
		return resolveFieldAtoms(ctx, prepared, record, level, true);
	}
	const xml = await rdfColumnValue(ctx, prepared.field, rdfElementTipo, record, report);
	return xml === null ? [] : [{ kind: 'scalar', value: xml, lang: null }];
}

/**
 * The record's document of an embedded RDF element, null when it has none. The element's class
 * decides with its OWN publication gate, as it does for its file: a record it does not publish
 * leaves the column empty. The report follows the document path's laws (rdfReportLines).
 */
async function rdfColumnValue(
	ctx: RunContext,
	field: FieldPlan,
	elementTipo: string,
	record: MatrixRecord,
	report: RecordReport,
): Promise<string | null> {
	const embedded = ctx.embeddedRdf?.get(elementTipo);
	if (embedded === undefined) {
		throw new DedaloError('internal.invariant', {
			message: `rdf column '${field.id}': the plan holds no compiled element '${elementTipo}'`,
		});
	}
	const gate = await resolveGate(embedded, record);
	if (gate.failure !== undefined) {
		throw new DedaloError('diffusion.run_failed', { message: `rdf column gate: ${gate.failure}` });
	}
	if (gate.status === 'unpublish') return null;
	const { xml, errors } = await rdfColumnDocument(rdfGraphEnvOf(embedded), record);
	const fields = embedded.plan.sections.flatMap((section) => section.fields);
	const { failed, cuts } = rdfReportLines(record, errors, (fieldId) => {
		const property = fields.find((candidate) => candidate.id === fieldId);
		return property === undefined
			? field.columnName
			: `${field.columnName} (${property.columnName})`;
	});
	report.failedFields.push(...failed);
	report.errors.push(...failed, ...cuts);
	return xml;
}

interface ProcessedRecord {
	record: RecordIR;
	rows: ProjectedRow[];
	errors: FieldResolutionError[];
	/** Set when an external OUTAGE held the row back (rows is then []). */
	skipped?: SkippedRecord;
}

async function processRecord(
	ctx: RunContext,
	sectionPlan: SectionPlan,
	record: MatrixRecord,
	level: number,
): Promise<ProcessedRecord> {
	const { status, errors } = await gateRecord(ctx, record);
	const recordIr: RecordIR = {
		sectionTipo: record.section_tipo,
		sectionId: record.section_id,
		status,
		fields: new Map<string, FieldIR>(),
	};
	if (status === 'unpublish') return { record: recordIr, rows: [], errors };

	const columnValues = new Map<string, ColumnLangValues>();
	const fieldLangValues = new Map<string, ColumnLangValues>();
	const fieldPolicies = new Map<string, FieldProjectionPolicy>();
	const untranslatedEmpty = new Set<string>();
	const deferredMergeColumns: PreparedField[] = [];
	const failedFields: FieldResolutionError[] = [];
	const report: RecordReport = { errors, failedFields };

	for (const field of sectionPlan.fields) {
		const prepared = ctx.preparedFields.get(preparedFieldKey(sectionPlan.sectionTipo, field.id));
		if (prepared === undefined) continue;

		if (field.policy.untranslatedEmpty === true) untranslatedEmpty.add(field.id);
		if (
			field.policy.emptyToString !== undefined ||
			field.policy.defaultValue !== undefined ||
			field.policy.untranslatedEmpty === true
		) {
			const policy: FieldProjectionPolicy = {};
			if (field.policy.untranslatedEmpty === true) policy.untranslatedEmpty = true;
			if (field.policy.emptyToString !== undefined)
				policy.emptyToString = field.policy.emptyToString;
			if (field.policy.defaultValue !== undefined) policy.defaultValue = field.policy.defaultValue;
			fieldPolicies.set(field.columnName, policy);
		}

		if (prepared.mergeColumnsOptions !== null) {
			deferredMergeColumns.push(prepared);
			continue;
		}

		if (prepared.isTimestampField) {
			// Data-independent (oracle :387-398): the run-scoped timestamp.
			const langValues: ColumnLangValues = new Map([[NOLAN_KEY, String(ctx.options.runStartedAt)]]);
			recordIr.fields.set(field.id, {
				planFieldId: field.id,
				values: [{ kind: 'scalar', value: ctx.options.runStartedAt, lang: null }],
			});
			fieldLangValues.set(field.id, langValues);
			if (field.excludeColumn !== true) columnValues.set(field.columnName, langValues);
			continue;
		}

		let langValues: ColumnLangValues = new Map();
		try {
			let atoms = await columnAtoms(ctx, prepared, record, level, report);
			if (atoms.length === 0 && field.policy.emptyValue !== undefined) {
				// empty_value placeholder (chain_processor :369-384 intent).
				atoms = [{ kind: 'scalar', value: field.policy.emptyValue, lang: null }];
			}
			recordIr.fields.set(field.id, { planFieldId: field.id, values: atoms });

			const spec: FieldTransformSpec = {
				transform: prepared.steps,
				outputFormat: field.outputFormat,
				extraFns: ctx.rewriterFns,
				singleValued: columnStorageBytes(field) === null,
			};
			if (prepared.mergeColumns.length > 0) spec.mergeColumns = prepared.mergeColumns;
			langValues = fieldValuesToColumn(atoms, spec, {
				...ctx.parserCtx,
				fieldOutputMaxBytes: prepared.outputMaxBytes,
			});
		} catch (error) {
			const failure = fieldFailure(record, field, error);
			errors.push(failure);
			if (error instanceof MisconfiguredFieldError) failure.message += MISCONFIGURED_FIELD_SUFFIX;
			else failedFields.push(failure);
			recordIr.fields.set(field.id, { planFieldId: field.id, values: [] });
		}

		fieldLangValues.set(field.id, langValues);
		if (field.excludeColumn !== true) columnValues.set(field.columnName, langValues);
	}

	// PHASE 1b — deferred merge_columns over the already-resolved columns.
	for (const prepared of deferredMergeColumns) {
		const field = prepared.field;
		const langValues = mergeColumnsValues(
			fieldLangValues,
			prepared.mergeColumnsOptions ?? {},
			ctx.plan.langPolicy.langs,
			ctx.parserCtx.mainLang,
			untranslatedEmpty,
			sectionPlan.replacedFields,
		);
		recordIr.fields.set(field.id, {
			planFieldId: field.id,
			values: [...langValues].map(([lang, value]) => ({
				kind: 'scalar' as const,
				value,
				lang: lang === NOLAN_KEY ? null : lang,
			})),
		});
		fieldLangValues.set(field.id, langValues);
		if (field.excludeColumn !== true) columnValues.set(field.columnName, langValues);
	}

	// Owner C49: an outage holds the row back — nothing written, nothing
	// removed, the previous publication stays until a run can read the source.
	// RCY-091: so does a field that failed to resolve (never projected empty).
	const skipped = heldBack(
		drainExternalDegradations(ctx, record, errors),
		heldBackOnFieldFailures(record, failedFields),
	);
	if (skipped !== null) return { record: recordIr, rows: [], errors, skipped };
	const rows = projectRecordRows(
		record.section_id,
		columnValues,
		ctx.plan.langPolicy,
		fieldPolicies,
	);
	return { record: recordIr, rows, errors };
}

// ---------------------------------------------------------------------------
// rdf — the record GRAPH instead of rows (T1-4, resolve/rdf_graph.ts)
// ---------------------------------------------------------------------------

/**
 * DIFF-C for a record the walk REACHES without queueing it (RCY-242 / RCX-197;
 * T1-4 review for rdf links): a relation hop's target whose child values the
 * chain walker projects into the hop owner's row, and a record an rdf `link`
 * inlines. Both land in the PUBLIC artifact exactly like a frontier row lands
 * in the public table, so they pass the SAME two keys processBatch applies to
 * the frontier (section grant, then record scope; door 'diffusion.frontier')
 * for a principal that is not a global admin. Refused ⇒ the target is never
 * read and contributes NOTHING — no value, no fallback locator (a later parser
 * would resolve a locator to the target's term), no queueing — one `[frontier]
 * REFUSED` ledger line per target per run (DIFFUSION_SPEC §8 item 8). Every
 * cross-record reader of the walk asks it: hop targets, add_parents ancestors,
 * iconography scenes and terms, iri label frames, rdf links; the fn producers
 * that do not are NAMED in FN_PRODUCER_FRONTIER with their reason. Before
 * RCY-242 only queued frontier rows and rdf links asked: a project-scoped
 * editor diffusing A/12 published the name and child values of a portal
 * target B/7 of a project they cannot read.
 *
 * Memoized per run (bounded): one verdict per target, however many hops and
 * columns reach it.
 */
async function frontierTargetAllowed(
	ctx: RunContext,
	sectionTipo: string,
	sectionId: number | string,
): Promise<boolean> {
	const runPrincipal = ctx.options.principal;
	if (runPrincipal === undefined) return true;
	// Only an UNRESTRICTED global admin has nothing to ask. One bound by their own
	// dd478 list (RCY-163) takes the shared path: the locator carve-outs, then the
	// list, then the ledger line (RDA-376, as frontierRecordAllowed itself). THE
	// frontier gate: the one enqueue site (hop atoms) asks it, so processBatch's
	// viaFrontier re-check below is a non-admin second layer only
	if ((await globalAdminAllowList(runPrincipal))?.unrestricted === true) return true;
	const key = RECORD_KEY(sectionTipo, sectionId);
	const known = getBoundedRunMemo(ctx.frontierTargetMemo, key);
	if (known !== undefined) return known;
	const allowed = await frontierTargetVerdict(ctx, runPrincipal, sectionTipo, sectionId);
	setBoundedRunMemo(ctx.frontierTargetMemo, key, allowed, RECORD_CACHE_LIMIT);
	return allowed;
}

/**
 * THE VERDICT FOR A RECORD A PUBLISHED TEXT ADDRESSES (RCY-063; owner 2026-12-13,
 * "Drop the link"). An address mark in a public text sink (svg glyph, reference,
 * person, note) keeps its address only when the run's frontier admits the record
 * (DIFF-C, RCY-242) AND the record is published. An unpublished target is blanked
 * exactly like a refused one (withholdRefusedTagAddresses, the v5 reference
 * withholding): the public page shows nothing for a link it cannot follow. Every
 * public text sink of the run takes its verdict from here: componentFnEnvOf, the
 * value step, the iri label frame, the rdf subject IRI. Gate:
 * diffusion_text_link_published_native.
 */
export function textLinkVerdictOf(
	ctx: RunContext,
): (sectionTipo: string, sectionId: number | string) => Promise<boolean> {
	return async (sectionTipo, sectionId) =>
		(await frontierTargetAllowed(ctx, sectionTipo, sectionId)) &&
		(await linkedRecordPublished(ctx, sectionTipo, sectionId));
}

/**
 * Is the record a published text links to published? A record that does not
 * exist, or an id that is no record address, is not — whatever the options say:
 * no page can exist for it. For a record that exists, the run's own rule in its
 * order: a run that skips the state check publishes every record, so its link
 * stays; the table node's is_publishable override decides a whole section; else
 * the record's own publication flag (isRecordPublishable).
 */
async function linkedRecordPublished(
	ctx: RunContext,
	sectionTipo: string,
	sectionId: number | string,
): Promise<boolean> {
	const loaded = await loadRecords(ctx, sectionTipo, [sectionId]);
	const record = loaded.get(RECORD_KEY(sectionTipo, sectionId)) ?? null;
	if (record === null) return false;
	if (ctx.options.skipPublicationStateCheck === true) return true;
	return (
		ctx.sectionPublishableOverride.get(sectionTipo) ?? (await isRecordPublishable(ctx, record))
	);
}

/**
 * The run's frontier as a {@link CellFrontier}, for a flat read that may cross
 * into other records (a term label naming a relation): every crossing is a
 * reached target (frontierTargetAllowed — refusal skips, ledgered), every
 * implicit child at the target is asked of the component key. No principal /
 * global admin: everything, as frontierTargetAllowed.
 */
function runCellFrontier(ctx: RunContext): CellFrontier {
	return {
		crossRecord: (sectionTipo, sectionId) => frontierTargetAllowed(ctx, sectionTipo, sectionId),
		implicitChildren: async (sectionTipo, componentTipos) => {
			const principal = ctx.options.principal;
			if (principal === undefined || principal.isGlobalAdmin) return new Set(componentTipos);
			const scope: FrontierScope = { principal, surface: 'diffusion', door: 'diffusion.frontier' };
			return frontierAllowedComponents(scope, sectionTipo, componentTipos);
		},
	};
}

/** The frontier's SECTION key: a matrix section the run principal holds a read grant on. */
async function frontierSectionReadable(
	ctx: RunContext,
	scope: FrontierScope,
	sectionTipo: string,
): Promise<boolean> {
	const table = await matrixTableOf(ctx, sectionTipo);
	if (table === null) return false;
	return frontierComponentAllowed(scope, { sectionTipo, componentTipo: sectionTipo, table });
}

/** The two frontier keys for one target; a refusal leaves its ledger line. */
async function frontierTargetVerdict(
	ctx: RunContext,
	principal: Principal,
	sectionTipo: string,
	sectionId: number | string,
): Promise<boolean> {
	const scope: FrontierScope = { principal, surface: 'diffusion', door: 'diffusion.frontier' };
	// a global admin is unscoped by grants: only their list judges them (the record key)
	const sectionReadable =
		principal.isGlobalAdmin || (await frontierSectionReadable(ctx, scope, sectionTipo));
	if (sectionReadable && (await frontierRecordAllowed(scope, sectionTipo, sectionId))) return true;
	noteFrontierRefusal(scope, {
		surface: 'diffusion',
		door: 'diffusion.frontier',
		sectionTipo,
		sectionId,
		key: sectionReadable ? 'record' : 'component',
	});
	return false;
}

/**
 * The builder's view of this run: the ONE walker at level 0 (an rdf run
 * queues no frontier — PHP diffuse_rdf publishes the selection and inlines
 * linked records through `rdf` link nodes), the run's record cache, the
 * publication gate and the DIFF-C frontier a linked record must pass.
 */
export function rdfGraphEnvOf(ctx: RunContext): RdfGraphEnv {
	return {
		plan: ctx.plan,
		sectionPlanOfClass: (classTipo) =>
			ctx.plan.sections.find((section) => section.rdfClass?.classTipo === classTipo),
		resolveField: async (section, fieldId, record) => {
			const prepared = ctx.preparedFields.get(preparedFieldKey(section.sectionTipo, fieldId));
			if (prepared === undefined) {
				throw new DedaloError('internal.invariant', {
					message: `rdf graph: field '${fieldId}' of '${section.sectionTipo}' was not prepared`,
				});
			}
			return resolveFieldAtoms(ctx, prepared, record, 0, true);
		},
		loadRecord: async (sectionTipo, sectionId) =>
			(await loadRecords(ctx, sectionTipo, [sectionId])).get(RECORD_KEY(sectionTipo, sectionId)) ??
			null,
		componentLocators: (record, tipo, model) => componentLocatorsOf(ctx, record, { tipo, model }),
		isPublishable: async (record) => {
			const override = ctx.sectionPublishableOverride.get(record.section_tipo);
			if (override !== null && override !== undefined) return override;
			return isRecordPublishable(ctx, record);
		},
		linkAllowed: (sectionTipo, sectionId) => frontierTargetAllowed(ctx, sectionTipo, sectionId),
		textLinkAllowed: textLinkVerdictOf(ctx),
		iriTitles: (record, iriTipo) => iriTitlesByItemId(ctx, record, iriTipo),
		baseMemo: ctx.rdfBaseMemo,
		maxLinkItems: ctx.maxLevels,
		maxLinkDepth: ctx.maxLevels,
		linkSkipCeiling: config.diffusion.rdfLinkSkipCeiling,
		documentRecordCeiling: config.diffusion.rdfDocumentRecordCeiling,
	};
}

/** The report suffix of an rdf cut: the document lands bounded. */
const RDF_CUT_SUFFIX = ' — the document is published WITHOUT it (a bound of the data, not a fault)';

/**
 * What one built rdf document becomes (RCY-091 × RCY-247, review S2):
 * - an external OUTAGE or a property FAILURE holds it back (`skipped`, no
 *   graph — the previous document stays, the next run retries);
 * - a CUT alone (a link past its ceilings, a linked record without a subject
 *   IRI) PUBLISHES the bounded graph, each cut a loud report line. A cut is
 *   deterministic: holding it back would keep the record unpublished on every
 *   run, for data volume the operator cannot "fix".
 * - a property its DEFINITION cannot resolve (MisconfiguredFieldError) publishes the
 *   document without it, reported, as the row path does.
 * Gate: diffusion_rdf_link_depth (cut → published, failure → held back).
 */
export function rdfRecordOutcome(
	record: MatrixRecord,
	built: { graph: RdfGraph; errors: readonly RdfPropertyError[] },
	outage: SkippedRecord | null,
	columnOf: (fieldId: string) => string,
): { graph: RdfGraph | null; errors: FieldResolutionError[]; skipped?: SkippedRecord } {
	const { failed, cuts } = rdfReportLines(record, built.errors, columnOf);
	const skipped = heldBack(outage, heldBackOnFieldFailures(record, failed));
	const errors = [...failed, ...cuts];
	return skipped === null ? { graph: built.graph, errors } : { graph: null, errors, skipped };
}

/** A document's property reports as run lines: the failures (they hold it back) and the cuts. */
function rdfReportLines(
	record: MatrixRecord,
	reports: readonly RdfPropertyError[],
	columnOf: (fieldId: string) => string,
): { failed: FieldResolutionError[]; cuts: FieldResolutionError[] } {
	const lineOf = (
		failure: { fieldId: string; message: string },
		suffix = '',
	): FieldResolutionError => ({
		sectionTipo: record.section_tipo,
		sectionId: record.section_id,
		fieldId: failure.fieldId,
		columnName: columnOf(failure.fieldId),
		message: failure.message + suffix,
	});
	const failed = reports
		.filter((report) => report.cut === undefined)
		.map((report) => lineOf(report));
	const cuts = reports
		.filter((report) => report.cut !== undefined)
		.map((report) =>
			lineOf(report, report.cut === 'definition' ? MISCONFIGURED_FIELD_SUFFIX : RDF_CUT_SUFFIX),
		);
	return { failed, cuts };
}

/** One rdf record: gate, then its graph (or the reason it has none). */
async function processRdfRecord(
	ctx: RunContext,
	sectionPlan: SectionPlan,
	record: MatrixRecord,
): Promise<{
	record: RecordIR;
	graph: RdfGraph | null;
	errors: FieldResolutionError[];
	skipped?: SkippedRecord;
}> {
	const { status, errors } = await gateRecord(ctx, record);
	const recordIr: RecordIR = {
		sectionTipo: record.section_tipo,
		sectionId: record.section_id,
		status,
		fields: new Map<string, FieldIR>(),
	};
	if (status === 'unpublish') return { record: recordIr, graph: null, errors };
	const columnOf = (fieldId: string): string =>
		sectionPlan.fields.find((field) => field.id === fieldId)?.columnName ?? fieldId;
	try {
		const built = await buildRdfRecordGraph(rdfGraphEnvOf(ctx), sectionPlan, record);
		const outage = drainExternalDegradations(ctx, record, errors);
		const outcome = rdfRecordOutcome(record, built, outage, columnOf);
		errors.push(...outcome.errors);
		if (outcome.skipped !== undefined) {
			return { record: recordIr, graph: null, errors, skipped: outcome.skipped };
		}
		return { record: recordIr, graph: outcome.graph, errors };
	} catch (error) {
		// No subject IRI: the record is NOT written (a document without a valid
		// identity is worse than none) — named in the run report — and FAILS
		// CLOSED like the gate failure above (T1-4 review): status 'unpublish',
		// so the runner WITHDRAWS its previous public document (removeRecords)
		// and writes no dd1758 'published' row for a record it did not publish.
		// Keeping the old file would serve content the record may no longer
		// carry, at a deterministic URL, outside the run's own manifest.
		drainExternalDegradations(ctx, record, errors);
		errors.push({
			sectionTipo: record.section_tipo,
			sectionId: record.section_id,
			fieldId: RDF_SUBJECT_ERROR_FIELD,
			columnName: RDF_SUBJECT_ERROR_FIELD,
			message: `record NOT written (REMOVED from the public site): ${rdfReportSentence(error, `rdf subject of ${record.section_tipo}/${record.section_id}`)}`,
		});
		recordIr.status = 'unpublish';
		return { record: recordIr, graph: null, errors };
	}
}

// ---------------------------------------------------------------------------
// The run generator
// ---------------------------------------------------------------------------

/** Process a loaded id batch of one section into a ResolvedBatch. */
async function processBatch(
	ctx: RunContext,
	sectionPlan: SectionPlan,
	sectionIds: (number | string)[],
	level: number,
	cursor: number,
	viaFrontier = false,
): Promise<ResolvedBatch> {
	// The REFUSING door: the section being published itself, never a linked one.
	const table = await getMatrixTableFromTipo(sectionPlan.sectionTipo);
	if (table === null) {
		throw new Error(`diffusion resolver: no matrix table for section '${sectionPlan.sectionTipo}'`);
	}
	// DIFF-C + matrix addresses only: non-addresses and unreadable frontier records are dropped
	// with a ledger line (never read, never unpublished — see batch_helpers.ts).
	const { addressedIds, invalidIds } = partitionAddressedBatchIds(sectionIds);
	for (const rawId of invalidIds) {
		console.warn(
			`[diffusion] ${sectionPlan.sectionTipo} id '${String(rawId)}' is not a record address — dropped: no local record to publish, never read, never unpublished`,
		);
		markUsed(ctx, sectionPlan.sectionTipo, rawId);
	}
	const visibleIds = await filterFrontierVisibleIds({
		addressedIds,
		viaFrontier,
		principal: ctx.options.principal,
		sectionTipo: sectionPlan.sectionTipo,
		table,
		onRefused: (sectionId) => markUsed(ctx, sectionPlan.sectionTipo, sectionId),
	});
	const records = await readMatrixRecords(table, sectionPlan.sectionTipo, visibleIds);
	const byId = new Map(records.map((record) => [String(record.section_id), record]));
	const state = createBatchAccumulator<
		ProjectedRow,
		RdfRecordDocument,
		SkippedRecord,
		FieldResolutionError
	>();

	for (const sectionId of visibleIds) {
		if (await ctx.stopRequested()) {
			throw new DedaloError('diffusion.cancelled', {
				message: `diffusion resolver: cancelled between records of a ${sectionPlan.sectionTipo} batch — the batch is discarded`,
			});
		}
		const record = byId.get(String(sectionId));
		markUsed(ctx, sectionPlan.sectionTipo, sectionId);
		if (record === undefined) {
			// Selected/queued but no longer present → unpublish (fail-closed).
			pushUnpublishRecord(state, sectionPlan.sectionTipo, sectionId);
			continue;
		}
		if (sectionPlan.rdfClass !== undefined) {
			applyRdfBatchRecord(
				state,
				record.section_id,
				await processRdfRecord(ctx, sectionPlan, record),
			);
			continue;
		}
		applyStandardBatchRecord(
			state,
			record.section_id,
			await processRecord(ctx, sectionPlan, record, level),
		);
	}

	return {
		section: sectionPlan,
		level,
		primary: !viaFrontier,
		records: state.outRecords,
		rows: state.outRows,
		...(sectionPlan.rdfClass !== undefined ? { graphs: state.outGraphs } : {}),
		unpublishIds: state.unpublishIds,
		skipped: state.skipped,
		cursor,
		errors: state.errors,
		ledger: takeLedger(ctx),
	};
}

/** A linked section this version cannot read owes no row: named in the log, never a dead run (RDA-1535). */
function reportUnreadableFrontier(sectionTipo: string): void {
	emit({
		severity: 'warn',
		subsystem: 'diffusion',
		event: 'frontier_section_unreadable',
		fields: {
			msg: `linked section '${sectionTipo}' names a record table this version does not hold — its linked records are not published; correct the section's matrix_table in the ontology`,
		},
	});
}

/**
 * Drain ONE frontier key: its ids not yet used, in batches. Extracted so a
 * resumed run can finish the remainder of the key a dead run was draining
 * (ResolveOptions.resume.draining) before the frontier loop continues.
 */
async function* drainKey(
	ctx: RunContext,
	level: number,
	sectionTipo: string,
	queued: Iterable<number | string>,
	cursor: number,
): AsyncGenerator<ResolvedBatch> {
	const sectionPlan = ctx.sectionPlans.get(sectionTipo);
	if (sectionPlan === undefined) return;
	if ((await linkedRecordTable(sectionTipo)) === null) {
		reportUnreadableFrontier(sectionTipo);
		return;
	}
	const pendingIds = [...queued].filter(
		(sectionId) => !ctx.usedRecords.has(RECORD_KEY(sectionTipo, sectionId)),
	);
	for (let offset = 0; offset < pendingIds.length; offset += ctx.batchSize) {
		const slice = pendingIds.slice(offset, offset + ctx.batchSize);
		yield await processBatch(ctx, sectionPlan, slice, level, cursor, true);
	}
}

/**
 * Rewriter recovery needs the ontology tree (transitional — see module doc); the section
 * publishable override does NOT (it is a plan fact). get_diffusion_iconography fields also read
 * the tree: the compiler keeps hop fns as warnings, so the fn ddo's OPTIONS live only in the
 * ontology.
 */
function readsOntologyTree(plan: PublicationPlan): boolean {
	return plan.warnings.some(
		(warning) =>
			warning.startsWith('rewriter:') ||
			warning.startsWith('relation-hop-fn:get_diffusion_iconography@'),
	);
}

const embeddedPlansOf = (plan: PublicationPlan): PublicationPlan[] =>
	Object.values(plan.embeddedRdf ?? {});

/**
 * The run as each embedded RDF plan sees it: the same records and caches, its own plan facts. Its
 * links go as deep as the installation says, never as this run's levels (they queue records): a
 * shallow run must not replace a column's document with a smaller one.
 */
async function embeddedRunsOf(
	ctx: RunContext,
	tree: VirtualDiffusionTree | null,
): Promise<Map<string, RunContext>> {
	const runs = new Map<string, RunContext>();
	for (const plan of embeddedPlansOf(ctx.plan)) {
		const state = await planRunState(plan, tree, ctx.options.runStartedAt);
		runs.set(plan.elementTipo, { ...ctx, ...state, plan, maxLevels: plan.recursion.maxLevels });
	}
	return runs;
}

/** The part of a run's context that is the PLAN's: everything else is the run's. */
async function planRunState(
	plan: PublicationPlan,
	tree: VirtualDiffusionTree | null,
	runStartedAt: number,
): Promise<
	Pick<
		RunContext,
		| 'sectionPlans'
		| 'planTables'
		| 'sectionPublishableOverride'
		| 'preparedFields'
		| 'rewriterFns'
		| 'rdfBaseMemo'
	>
> {
	const { sections } = plan;
	const planTables = new Map(sections.map((section) => [section.sectionTipo, section.tableName]));
	const rewriterEnv: RewriterEnv = { planTables, runStartedAt };
	return {
		sectionPlans: new Map(sections.map((section) => [section.sectionTipo, section])),
		planTables,
		// Table-level is_publishable is COMPILED into the SectionPlan (T2-DIF-1):
		// read from the plan, never from the (often absent) tree.
		sectionPublishableOverride: new Map(
			sections.map((section) => [section.sectionTipo, section.publishable ?? null]),
		),
		preparedFields: await prepareFields(plan, tree),
		rewriterFns: buildRewriterFns(rewriterEnv),
		rdfBaseMemo: new Map(),
	};
}

/**
 * Resolve one publication run: primary keyset batches of options.sectionTipo,
 * then the breadth-first frontier (linked plan-section records) level by
 * level. See the module doc for the full contract; every yield is a durable
 * unit (cursor = primary checkpoint).
 */
export async function* resolvePublication(
	plan: PublicationPlan,
	options: ResolveOptions,
): AsyncGenerator<ResolvedBatch> {
	const primaryPlan = plan.sections.find((section) => section.sectionTipo === options.sectionTipo);
	if (primaryPlan === undefined) {
		throw new Error(
			`diffusion resolver: section '${options.sectionTipo}' has no SectionPlan in element '${plan.elementTipo}'`,
		);
	}
	if (!Number.isFinite(options.runStartedAt)) {
		throw new Error('diffusion resolver: options.runStartedAt (epoch seconds) is required');
	}

	const needsRecovery = [plan, ...embeddedPlansOf(plan)].some(readsOntologyTree);
	const tree = options.tree ?? (needsRecovery ? await buildVirtualDiffusionTree() : null);
	const { runStartedAt } = options;
	const ctx: RunContext = {
		plan,
		stopRequested: throttledStopProbe(options.shouldStop),
		options: { ...options },
		parserCtx: {
			langs: plan.langPolicy.langs,
			mainLang: plan.langPolicy.mainLang,
			periodWords: await periodWordsOf(plan.langPolicy.langs),
		},
		maxLevels: options.maxLevels ?? plan.recursion.maxLevels,
		batchSize: options.batchSize ?? 500,
		...(await planRunState(plan, tree, runStartedAt)),
		tableCache: new Map(),
		publicationTipoCache: new Map(),
		parentTipoCache: new Map(),
		recordCache: new Map(),
		termCache: new Map(),
		ancestorCache: new Map(),
		relationListCache: new LocatorRunMemo(),
		rootHierarchyParentCache: new Map(),
		relationIndexConfigCache: new Map(),
		relationIndexCache: new LocatorRunMemo(),
		relationChildrenCache: new LocatorRunMemo(),
		siblingOrderMemo: new SiblingOrderMemo(),
		nextGroup: 0,
		frontierTargetMemo: new Map(),
		typologyElementCache: new Map(),
		sectionLabelCache: new Map(),
		geoPairCache: new Map(),
		svgTagPathMemo: createSvgTagPathMemo(),
		infoItemsCache: new Map(),
		externalEmission: new EmissionContext(),
		externalDegradations: [],
		// A resumed run starts from the replayed ledger state (copies — the
		// caller's ResumeState is never mutated).
		usedRecords: new Set(options.resume?.used ?? []),
		frontier: new Map(
			[...(options.resume?.frontier ?? new Map<string, Set<number | string>>())].map(
				([key, ids]) => [key, new Set(ids)],
			),
		),
		pendingLedger: [],
	};
	ctx.embeddedRdf = await embeddedRunsOf(ctx, tree);

	// Stage C: primary selection, keyset-batched.
	const sqo: Sqo = options.sqo ?? { section_tipo: options.sectionTipo };
	let primaryCursor = options.afterSectionId ?? 0;
	for await (const batch of selectRecordBatches(
		sqo,
		options.sectionTipo,
		ctx.batchSize,
		primaryCursor,
		options.principal,
	)) {
		primaryCursor = batch.cursor;
		yield await processBatch(ctx, primaryPlan, batch.sectionIds, ctx.maxLevels, batch.cursor);
	}

	// A resumed run first finishes the key the dead run was draining (its
	// replayed remainder — the ids not yet used), exactly where it stopped.
	const draining = options.resume?.draining ?? null;
	if (draining !== null) {
		yield* drainKey(ctx, draining.level, draining.sectionTipo, draining.ids, primaryCursor);
	}

	// Frontier drain — FIFO over `${level}:${section_tipo}` keys (PHP
	// dd_diffusion_api :270-307), per-run dedup via usedRecords. Opening a key
	// is a ledger event: from here its ids are the DRAINING set.
	while (ctx.frontier.size > 0) {
		const [openedKey, queued] = ctx.frontier.entries().next().value as [
			string,
			Set<number | string>,
		];
		ctx.frontier.delete(openedKey);
		const separatorIndex = openedKey.indexOf(':');
		const level = Number(openedKey.slice(0, separatorIndex));
		const sectionTipo = openedKey.slice(separatorIndex + 1);
		ctx.pendingLedger.push({ kind: 'open', level, sectionTipo });
		yield* drainKey(ctx, level, sectionTipo, queued, primaryCursor);
	}
}

// ---------------------------------------------------------------------------
// P6 export atom entry point — the shared walk at ITEM granularity
// ---------------------------------------------------------------------------
//
// tool_export needs pre-projection atoms (owner record + leaf step + locator
// index provenance), NOT the lang-laddered publication values. This is the
// sanctioned atom-level entry point of the SAME engine (DIFFUSION_PLAN D8/P6):
// it rides linkedRecordTable/readMatrixRecords and the RunContext-shaped caches
// above, so no third resolution walker exists. It deliberately DIFFERS from
// walkChainLevel in the ways the export contract requires (all PHP
// get_export_value semantics, byte-gated by the A/B suite):
// - export chains are LINEAR (compile_columns.ts), so the walk is positional;
// - NO publication gate, NO section whitelist, NO frontier queueing — export
//   serializes whatever the stored locators reference;
// - relation hops read the RAW stored 'relation' slice (array positions ARE
//   the index vector; holes/invalid entries consume a position — the legacy
//   walker indexed the raw array, and grid_value '|n' suffixes depend on it);
// - a missing matrix-table mapping falls back to the 'matrix' table (the
//   legacy `?? 'matrix'` read), instead of resolving to "no record"; a mapping
//   this version does not hold IS "no record" (linkedRecordTable).

/**
 * A chain step that reads data. Export chains are compiled by
 * export/compile_columns.ts from the user's own column path, so they never
 * contain a 'system' step nor a 'degraded' one (the export front-end resolves
 * its own tipos); both kinds are excluded here and filtered at the entry point.
 */
export type ExportChainStep = Exclude<ResolveStep, { kind: 'system' } | { kind: 'degraded' }>;

/** The per-request state of one export resolution run (caches + the ACL scope). */
export interface ExportAtomRun {
	/**
	 * The export record being walked's running output tally (RCY-047,
	 * export/record_bound.ts): set by the export grid per record, charged per
	 * path node by {@link resolveRecordAtoms} — acyclic chains over shared
	 * target sets grow N^depth nodes, and each is refused before it is walked.
	 */
	recordTally?: RecordTally;
	recordCache: Map<string, MatrixRecord | null>;
	/**
	 * THE EXPORT FRONTIER (SEC-01's larger half, named 2026-08-28).
	 *
	 * {@link resolveRecordAtoms} follows STORED LOCATORS out of the selected
	 * record into other sections' records and serializes their values. Until
	 * this field existed it did so with NO principal: the selection was
	 * principal-scoped (grid.ts passes the caller to buildSearchSql), and Gate B
	 * authorized the DECLARED ddo path segments — but nothing authorized the
	 * RUNTIME record a locator actually names, and a stored locator may name a
	 * different section than the segment declares. So a non-admin's export
	 * emitted the field values of records they cannot read.
	 *
	 * Set by the door that has a caller (tool_export). ABSENT = an internal
	 * resolution with nothing to gate — the same posture buildSearchSql takes
	 * for a caller-less read, so every existing internal user of this walk is
	 * byte-unchanged.
	 */
	frontier?: FrontierScope;
	/** `${section_tipo}:${section_id}` → the frontier RECORD answer. One probe
	 * per crossed record per run: the probe is a real principal-scoped search
	 * (record_scope.ts), and an export fans out over the same targets endlessly. */
	frontierRecordCache: Map<string, boolean>;
	/** Same key → is a computed inverse's pointer there EXISTENCE ONLY
	 * ({@link exportExistenceOnly}): asked once per record and run, a bag at a time. */
	existenceCache: Map<string, boolean>;
	/**
	 * Every RUNTIME (section, component) pair whose COMPONENT key the frontier
	 * ALLOWED on this run, keyed `${section_tipo}\u0000${component_tipo}` —
	 * the grants the emitted values were read under that no DECLARED segment
	 * names (a locator may land in a section the ddo path never declares). A
	 * finished export records them (tool_export manifest `frontier_grants`) and
	 * every later read of it re-asks each one (access.ts exportStillReadable):
	 * a grant revoked on a runtime-reached section closes the export exactly as
	 * a revoked declared column does. Bounded by the ontology (distinct pairs),
	 * not by the selection, so it is not capped.
	 */
	frontierGrants: Map<string, ExportFrontierGrant>;
	/**
	 * `${section_tipo}\u0000${component_tipo}` → the frontier COMPONENT answer
	 * for an IMPLICIT config child read at that section (T0-1 / S03,
	 * {@link exportImplicitChildren}). Bounded like the record memo: a pure
	 * memo of the run's own principal, so an overflow only re-asks.
	 */
	frontierChildCache: Map<string, boolean>;
	/**
	 * THE RELATION COLUMN WHOSE DISPLAY the walk is resolving right now (owner
	 * decision D4, WC-2026-11-09-export-relation-display) — set by the door
	 * (grid.ts) for ONE plain relation column of ONE host record, cleared after.
	 * Absent = no display carve-out: every crossing takes the full law.
	 */
	displayColumn?: ExportDisplayColumn;
	/**
	 * What the run remembers about the LINKS it walks through (owner ruling
	 * 2026-12-30, WC-2026-12-30-link-targets-not-project-scoped — export/link_reach.ts):
	 * the fields each link shows, the reader's hold on it and the dd478 verdict of
	 * each target, each asked once per run.
	 */
	links: ExportLinkRun;
	/** Bound of this run's growing memos (record + frontier caches here, the
	 * projection's caches in export/atoms.ts). Defaults to
	 * {@link EXPORT_RUN_CACHE_LIMIT}; a gate injects a small one to prove the
	 * bound holds and the output does not move. */
	cacheLimit: number;
}

/**
 * One plain relation column of one host record (ExportAtomRun.displayColumn).
 * `display` is the host read's answer, asked LAZILY — only when a crossing
 * under this column is refused by the record key — and once per column per
 * record.
 */
export interface ExportDisplayColumn {
	readonly hostSectionTipo: string;
	readonly hostSectionId: number;
	readonly columnTipo: string;
	readonly lang: string;
	display?: Promise<HostColumnDisplay | null>;
}

/**
 * How far a crossing may lean on the column's display (owner decision D4):
 *   'strict'  the full frontier law — a declared hop, a parents-chain
 *             ancestor, the media walk, any look-ahead;
 *   reads     a crossing INSIDE the column's display walk: a record the record
 *             key refuses still passes when the host read DISPLAYS it AND
 *             every component the walk reads there (`reads`) is one the read
 *             displayed AT that record, and every dataframe entry it reads
 *             there (`frames`, the record being the frames' OWNER) is one the
 *             read emitted there. `[]` = the bare target identity (the leaf
 *             crossing; its reads are asked again by the projection).
 *   existenceOf  (T0-9 D8, WC-2026-11-09-export-frontier-fanout addendum) the
 *             crossing of an EXISTENCE-ONLY relation_index pointer (a section
 *             the requester may not read — config_children.ts
 *             pointerIsExistenceOnly): the walk reads NOTHING there and exports
 *             only the pointer's address (section name + id). A record the
 *             record key refuses passes iff the host read lists that pointer
 *             among the entries of the index `existenceOf` (the edit form shows
 *             every pointer, D6). Narrow by construction: it admits no read —
 *             `reads` and `frames` must be empty, or nothing is admitted.
 *   link      (owner ruling 2026-12-30, WC-2026-12-30-link-targets-not-project-scoped)
 *             the link the crossing was reached THROUGH. A record the record key
 *             refuses passes when that link shows every component (and frame
 *             slot) the walk reads there — export/link_reach.ts: the reader's
 *             dd478 list, the Users section and private presets still bind.
 *             Asked before the display. Absent = no link rule (a strict walk,
 *             a computed-inverse address, a cell that cannot name its link).
 *   declaredHop  a hop of the DECLARED column path: only the hop component's own
 *             shown set counts, and the column's display never applies (a path
 *             into the target is beyond the display).
 */
export type ExportCrossingReach =
	| 'strict'
	| {
			readonly reads: readonly string[];
			readonly frames?: readonly DisplayedFrame[];
			readonly existenceOf?: string;
			readonly link?: ExportLink;
			readonly declaredHop?: true;
	  };

/** One runtime (section, component) grant the export frontier allowed. */
export interface ExportFrontierGrant {
	section_tipo: string;
	component_tipo: string;
}

/** Fresh per-request run state (never module-scoped — request isolation). */
export function createExportAtomRun(options: { cacheLimit?: number } = {}): ExportAtomRun {
	// Floor at 1: a zero/negative/NaN bound would clear on every insert (a
	// memo that remembers nothing), never an unbounded one.
	const requested = Math.floor(options.cacheLimit ?? EXPORT_RUN_CACHE_LIMIT);
	// biome-ignore lint/complexity/useMathMinMax: NaN-absorbing clamp: Math.max(NaN, x) is NaN, this ternary yields the floor. (the NaN case above)
	const cacheLimit = requested >= 1 ? requested : 1;
	return {
		recordCache: new Map(),
		frontierRecordCache: new Map(),
		existenceCache: new Map(),
		frontierGrants: new Map(),
		frontierChildCache: new Map(),
		links: createExportLinkRun(cacheLimit),
		cacheLimit,
	};
}

/**
 * ONE frontier crossing of the export walk, under the EXPORT refusal law
 * (security/frontier_scope.ts property 3): a record or component the caller may
 * not read makes the whole export THROW `perm.denied`. An export is a
 * deliverable — a silently short cell is a corrupted one, and a heritage
 * archive must never hold a column that is complete for one operator and
 * quietly truncated for another. The refusal is loud on both channels
 * (noteFrontierRefusal) before the throw.
 *
 * Both frontier keys, on the RUNTIME identity the locator actually names — not
 * on the declared segment Gate B already authorized. The record key has two
 * admissions after it, in this order ({@link exportCrossingRefusal}): the link
 * the crossing came through (WC-2026-12-30-link-targets-not-project-scoped) and
 * the column's display (D4). The component key has none.
 */
async function assertExportCrossing(
	run: ExportAtomRun,
	sectionTipo: string,
	sectionId: number | string,
	componentTipo: string | undefined,
	reach: ExportCrossingReach = 'strict',
): Promise<'crossed' | typeof LINK_TARGET_WITHHELD> {
	const scope = run.frontier;
	if (scope === undefined || scope.principal === undefined) return 'crossed';
	const leanedLinks: ExportLink[] = [];
	const refused = await exportCrossingRefusal(
		run,
		sectionTipo,
		sectionId,
		componentTipo,
		reach,
		leanedLinks,
	);
	if (refused !== null) {
		noteFrontierRefusal(scope, {
			surface: scope.surface,
			door: scope.door,
			sectionTipo,
			...(componentTipo === undefined ? {} : { componentTipo }),
			sectionId,
			key: refusedKey(refused),
		});
		// WITHHELD, not refused: the walk reads nothing there and exports the
		// `restricted` marker in the target's place. Nothing was read under a
		// grant, so no grant is recorded; the note above makes the export `narrowed`.
		if (refused === LINK_TARGET_WITHHELD) return LINK_TARGET_WITHHELD;
		throw new DedaloError('perm.denied', {
			message: `export frontier: no ${refused} access to ${sectionTipo}${componentTipo === undefined ? '' : `.${componentTipo}`} (record ${sectionId}) — the export would have emitted a value the caller cannot read`,
			coordinates: {
				tool: scope.door,
				section_tipo: sectionTipo,
				tipo: componentTipo ?? '',
				// coordinates accept string | number; the canonical INT form travels as-is
				// (WC-2026-08-10-section-id-int-canonical — no String() minting here).
				section_id: sectionId,
			},
		});
	}
	recordCrossingGrants(run, sectionTipo, componentTipo, leanedLinks);
	return 'crossed';
}

/** The frontier key a noted refusal names: a withheld target is a RECORD the caller may not read. */
function refusedKey(
	refused: 'component' | 'record' | typeof LINK_TARGET_WITHHELD,
): 'component' | 'record' {
	return refused === LINK_TARGET_WITHHELD ? 'record' : refused;
}

/**
 * What an ALLOWED crossing leaned on, remembered so a later read of the finished
 * export can re-ask it (ExportAtomRun.frontierGrants): the component pair (a
 * crossing with no component consulted no component grant), and the reader's own
 * grant on each LINK that admitted it — a declared path step is re-asked by
 * Gate B, any other is recorded here.
 */
function recordCrossingGrants(
	run: ExportAtomRun,
	sectionTipo: string,
	componentTipo: string | undefined,
	leanedLinks: readonly ExportLink[],
): void {
	if (componentTipo !== undefined && componentTipo !== '') {
		recordFrontierGrant(run, sectionTipo, componentTipo);
	}
	for (const link of leanedLinks) {
		if (!link.declared) recordFrontierGrant(run, link.sectionTipo, link.tipo);
	}
}

/** One runtime (section, component) grant the walk leaned on (ExportAtomRun.frontierGrants). */
function recordFrontierGrant(run: ExportAtomRun, sectionTipo: string, componentTipo: string): void {
	const grantKey = `${sectionTipo}\u0000${componentTipo}`;
	if (run.frontierGrants.has(grantKey)) return;
	run.frontierGrants.set(grantKey, { section_tipo: sectionTipo, component_tipo: componentTipo });
}

/**
 * The frontier's ANSWER for one crossing — which key refuses it, or null when
 * the caller may cross — with NO side effect beyond the run's record-answer memo:
 * no refusal logged, no grant recorded, nothing thrown. The one predicate behind
 * {@link assertExportCrossing} (the walk's law) and {@link exportCrossingAllowed}
 * (a look-ahead that must not act on what the walk would refuse).
 */
async function exportCrossingRefusal(
	run: ExportAtomRun,
	sectionTipo: string,
	sectionId: number | string,
	componentTipo: string | undefined,
	reach: ExportCrossingReach = 'strict',
	/** Receives the links an admitted crossing leaned on (the walk records them). */
	leanedLinks?: ExportLink[],
): Promise<'component' | 'record' | typeof LINK_TARGET_WITHHELD | null> {
	const scope = run.frontier;
	if (scope === undefined || scope.principal === undefined) return null;
	if (
		!(await frontierComponentAllowed(scope, {
			sectionTipo,
			...(componentTipo === undefined ? {} : { componentTipo }),
		}))
	) {
		return 'component';
	}
	const key = RECORD_KEY(sectionTipo, sectionId);
	let allowed = getBoundedRunMemo(run.frontierRecordCache, key);
	if (allowed === undefined) {
		allowed = await exportRecordKeyAdmits(run, scope, sectionTipo, sectionId);
		setBoundedRunMemo(run.frontierRecordCache, key, allowed, run.cacheLimit);
	}
	if (allowed || reach === 'strict') return allowed ? null : 'record';
	return beyondRecordKey(run, scope.principal, { sectionTipo, sectionId }, reach, leanedLinks);
}

/**
 * The two admissions AFTER the record key refused, in order — never memoized
 * with it: the record answer is the principal's, these are one path's.
 *  1. THE LINK (owner ruling 2026-12-30). When it shows every read and ONLY the
 *     reader's dd478 list keeps the record back, the answer is neither crossed
 *     nor refused (LINK_TARGET_WITHHELD) — decided before the display, which
 *     withholds such a target too (it draws the same marker).
 *  2. THE DISPLAY CARVE-OUT (D4): one host record's column. Never for a declared
 *     hop (a path into the target is beyond the display).
 */
async function beyondRecordKey(
	run: ExportAtomRun,
	principal: Principal,
	target: { sectionTipo: string; sectionId: number | string },
	reach: Exclude<ExportCrossingReach, 'strict'>,
	leanedLinks: ExportLink[] | undefined,
): Promise<'record' | typeof LINK_TARGET_WITHHELD | null> {
	const { sectionTipo, sectionId } = target;
	const leaned = await linkAdmits(run, principal, sectionTipo, sectionId, reach);
	if (leaned === LINK_TARGET_WITHHELD) return LINK_TARGET_WITHHELD;
	if (leaned !== null) {
		leanedLinks?.push(...leaned);
		return null;
	}
	if (reach.declaredHop === true) return 'record';
	return (await displayAdmits(run, sectionTipo, sectionId, reach)) ? null : 'record';
}

/**
 * Owner ruling 2026-12-30 (WC-2026-12-30-link-targets-not-project-scoped): a record
 * reached through a link the reader holds is exported whatever project it is in, for
 * the fields that link shows (export/link_reach.ts — the reader's dd478 list, the
 * Users section and private presets still bind). The links the answer leans on;
 * LINK_TARGET_WITHHELD when only the reader's dd478 list keeps the record back (a
 * global admin's only possible answer here: their record key IS that list); or
 * null: no link under this crossing, a computed inverse's address, a link that
 * does not show what is read.
 */
async function linkAdmits(
	run: ExportAtomRun,
	principal: Principal,
	sectionTipo: string,
	sectionId: number | string,
	reach: Exclude<ExportCrossingReach, 'strict'>,
): Promise<readonly ExportLink[] | typeof LINK_TARGET_WITHHELD | null> {
	if (reach.link === undefined || reach.existenceOf !== undefined) return null;
	return exportLinkAdmits(run.links, principal, {
		link: reach.link,
		sectionTipo,
		sectionId,
		reads: [...reach.reads, ...(reach.frames ?? []).map((frame) => frame.frameTipo)],
		hopOnly: reach.declaredHop === true,
	});
}

/** The frontier's RECORD key for one crossing: a record the caller may read, or one that is not there. */
async function exportRecordKeyAdmits(
	run: ExportAtomRun,
	scope: FrontierScope,
	sectionTipo: string,
	sectionId: number | string,
): Promise<boolean> {
	// Asked first: the record key is a search over the section, and a section whose table this
	// version does not hold refuses every search (RDA-1535). It holds no record to disclose.
	if ((await linkedRecordTable(sectionTipo)) === null) return true;
	if (await frontierRecordAllowed(scope, sectionTipo, sectionId)) return true;
	// A locator whose TARGET DOES NOT EXIST leaks nothing, and a dangling
	// locator is ordinary in heritage data (the target was deleted after
	// the reference was stored). Refusing one would kill the whole export
	// over a row that has no value to disclose — a guard that refuses
	// lawful traffic. The unscoped read is the run's own cached loader, so
	// this costs nothing the walk was not about to spend anyway.
	return (await loadExportRecord(run, sectionTipo, sectionId)) === null;
}

/**
 * Owner decision D4 (frontier_scope.ts, WC-2026-11-09-export-relation-display):
 * a relation column exports EXACTLY what the host record's section read shows
 * for it, so a record the read DISPLAYS under the column is not a crossing for
 * the record key — provided every component the walk reads there is one the
 * read displayed AT THAT RECORD (per record, never per section: a record shown
 * in one position is not shown with what the read shows only at its siblings)
 * or one that holds NO data there (the read emits no item for an empty
 * relation; reading an empty slot exports nothing). The display is the read's own answer
 * (security/host_component_read.ts hostColumnDisplay: the same admission and
 * emission the host-component get_data runs), never a second notion of it.
 * No column under walk, no principal, or no display (the host map shows the
 * principal no such column) → false: the full law applies.
 */
async function displayAdmits(
	run: ExportAtomRun,
	sectionTipo: string,
	sectionId: number | string,
	reach: Exclude<ExportCrossingReach, 'strict'>,
): Promise<boolean> {
	const column = run.displayColumn;
	const principal = run.frontier?.principal;
	if (column === undefined || principal === undefined) return false;
	column.display ??= hostColumnDisplay(principal, {
		sectionTipo: column.hostSectionTipo,
		sectionId: column.hostSectionId,
		tipo: column.columnTipo,
		lang: column.lang,
	});
	const display = await column.display;
	if (display === null) return false;
	// D8: an existence-only pointer reads nothing — its address is displayed
	// when the read lists it among the index's own entries. Never with a read.
	if (reach.existenceOf !== undefined) {
		return (
			reach.reads.length === 0 &&
			(reach.frames ?? []).length === 0 &&
			display.hasEntry(reach.existenceOf, sectionTipo, sectionId)
		);
	}
	if (!display.hasRecord(sectionTipo, sectionId)) return false;
	for (const componentTipo of reach.reads) {
		if (display.hasComponent(sectionTipo, sectionId, componentTipo)) continue;
		if (!(await holdsNoData(run, sectionTipo, sectionId, componentTipo))) return false;
	}
	return (reach.frames ?? []).every((frame) => display.hasFrame(sectionTipo, sectionId, frame));
}

/**
 * True when `componentTipo` stores nothing on (section, record): the read
 * emits no item for an empty relation, and the walk reading it exports
 * nothing — so its absence from the display is not a refusal. Anything not
 * provably empty (no matrix record, no storage column) is NOT empty — nor is
 * a model that READS COMPUTED locators (component_relation_index / _children:
 * locator_source.ts readsComputedLocators): it stores nothing under its tipo
 * by definition, so an empty slot proves nothing about what it resolves.
 */
async function holdsNoData(
	run: ExportAtomRun,
	sectionTipo: string,
	sectionId: number | string,
	componentTipo: string,
): Promise<boolean> {
	const model = await getModelByTipo(componentTipo);
	if (model === null || getColumnNameByModel(model) === null) return false;
	if (readsComputedLocators(model)) return false;
	// A DERIVED model (component_inverse's backlinks, …) stores nothing under
	// its tipo: its value is computed, so an empty slot proves nothing. Nor
	// does component_info's `misc` slot (its value is the live widget compute,
	// WC-2026-09-03 — keyed on the family: its derived facet is owner decision
	// T1-2 D3).
	if (isDerivedModel(model) || getFlatValueFamily(model) === 'info') return false;
	const record = await loadExportRecord(run, sectionTipo, sectionId);
	if (record === null) return false;
	// the value read's OWN door (alias data key included) — never a second
	// copy of the storage rules
	const items = await readStoredComponentItems(record, componentTipo, model);
	return items === null || items.length === 0;
}

/**
 * May the export walk cross into (section, record) reading `componentTipo`? The
 * SAME answer {@link assertExportCrossing} acts on, without acting: for code
 * that looks AHEAD of the walk (the external-row prefetch,
 * export/external_prefetch.ts) and must not read or send anything behind a
 * crossing the walk will refuse. A refusal here is not reported — the walk
 * reaches the same crossing and applies the law itself.
 */
export async function exportCrossingAllowed(
	run: ExportAtomRun,
	sectionTipo: string,
	sectionId: number | string,
	componentTipo: string | undefined,
): Promise<boolean> {
	return (await exportCrossingRefusal(run, sectionTipo, sectionId, componentTipo)) === null;
}

/**
 * THE WALK'S RECORD CROSSING BEYOND THE DECLARED CHAIN (T0-1 / S02): a target
 * the walk reaches by fan-out, by a nested value / compact cell, as a dataframe
 * frame target, a parents-chain ancestor or a media-walk target. The SAME law
 * as {@link assertExportCrossing} (record key on the runtime identity; a
 * dangling target passes; THROW otherwise) — no component is named: the
 * component a crossing reads is decided by the config it came from (explicit =
 * subdatum floor, implicit = {@link exportImplicitChildren}).
 * `reach` (D4): a crossing of a plain relation column's display walk passes
 * the components it will read there, so a record the read displays may be
 * crossed; the parents chain and the media walk pass 'strict'. A fan-out
 * crossing also passes the LINK it is expanding (owner ruling 2026-12-30): a
 * record that link shows the read fields of is crossed whatever its project.
 *
 * Returns true when crossed. FALSE only under a link (`reach.link`): the link
 * shows every read and the reader's own dd478 list withholds the record — the
 * caller reads nothing there and exports the `restricted` marker in its place
 * (atoms.ts emitWithheldAtom). Every other refusal THROWS: the export law never
 * skips silently.
 */
export async function exportCrossRecord(
	run: ExportAtomRun,
	sectionTipo: string,
	sectionId: number | string,
	reach: ExportCrossingReach,
): Promise<boolean> {
	return (await assertExportCrossing(run, sectionTipo, sectionId, undefined, reach)) === 'crossed';
}

/**
 * THE IMPLICIT CHILD SET a caller may read at `sectionTipo` (T0-1 / S03,
 * owner decision D1): an implicit relation config's label components, each
 * asked through the frontier's component key (frontier_scope.ts — the same
 * predicate implicit.ts filterAuthorizedRelated asks for the edit form). An
 * ungranted child is DROPPED, never thrown — it is the relation's display as
 * this caller is shown it — and the drop is LOUD: noted once per run per pair
 * (the memo answers every later ask). An allowed pair is recorded as a runtime
 * grant, so a later read of the finished export re-asks it.
 *
 * No frontier (internal / global admin): every child.
 */
export async function exportImplicitChildren(
	run: ExportAtomRun,
	sectionTipo: string,
	componentTipos: readonly string[],
): Promise<Set<string>> {
	const scope = run.frontier;
	if (scope === undefined || scope.principal === undefined) return new Set(componentTipos);
	const allowed = new Set<string>();
	for (const componentTipo of componentTipos) {
		if (await implicitChildAnswer(run, sectionTipo, componentTipo, true))
			allowed.add(componentTipo);
	}
	return allowed;
}

/**
 * {@link exportImplicitChildren}'s answer for ONE child WITHOUT acting on it
 * (no note, no grant): for the look-ahead that must not prefetch what the walk
 * will drop (export/external_prefetch.ts).
 */
export async function exportImplicitChildAllowed(
	run: ExportAtomRun,
	sectionTipo: string,
	componentTipo: string,
): Promise<boolean> {
	const scope = run.frontier;
	if (scope === undefined || scope.principal === undefined) return true;
	return implicitChildAnswer(run, sectionTipo, componentTipo, false);
}

async function implicitChildAnswer(
	run: ExportAtomRun,
	sectionTipo: string,
	componentTipo: string,
	act: boolean,
): Promise<boolean> {
	const scope = run.frontier as FrontierScope;
	const key = `${sectionTipo}\u0000${componentTipo}`;
	const known = getBoundedRunMemo(run.frontierChildCache, key);
	if (known !== undefined) return known;
	const allowed = await frontierComponentAllowed(scope, { sectionTipo, componentTipo });
	// A look-ahead never memoizes: the walk's first ask must still note / record.
	if (!act) return allowed;
	setBoundedRunMemo(run.frontierChildCache, key, allowed, run.cacheLimit);
	if (allowed) {
		if (!run.frontierGrants.has(key)) {
			run.frontierGrants.set(key, { section_tipo: sectionTipo, component_tipo: componentTipo });
		}
	} else {
		noteFrontierRefusal(scope, {
			surface: scope.surface,
			door: scope.door,
			sectionTipo,
			componentTipo,
			key: 'component',
		});
	}
	return allowed;
}

/**
 * Load ONE record through the export run's caches — the legacy reader twin:
 * unknown section tipos fall back to the 'matrix' table (PHP/legacy
 * `getMatrixTableFromTipo(...) ?? 'matrix'`), non-integer ids and a section whose
 * declared table this version does not hold (linkedRecordTable) resolve to null.
 */
export async function loadExportRecord(
	run: ExportAtomRun,
	sectionTipo: string,
	sectionId: number | string,
): Promise<MatrixRecord | null> {
	// A matrix ADDRESS only (the shared conversion rule): Number() would read a
	// zero-padded external remote id ('000065686') as record 65686.
	const numeric = canonicalizeStoredSectionId(sectionId);
	if (!isSectionId(numeric)) {
		setBoundedRunMemo(run.recordCache, RECORD_KEY(sectionTipo, sectionId), null, run.cacheLimit);
		return null;
	}
	const table = await linkedRecordTable(sectionTipo);
	if (table === null) return null;
	return loadExportRecordFromTable(run, table, sectionTipo, numeric);
}

/**
 * The cache/eviction core of loadExportRecord with the table already resolved.
 * Also the export run's CellValueResolveOptions.loadRecord seam (the flat-value
 * resolvers resolve their own table and must never hit the `?? 'matrix'`
 * fallback — they early-return on a null table before consulting this). Both
 * callers key by (sectionTipo, sectionId) and derive the identical table for
 * every tipo the resolvers accept, so the shared map can never cross-poison.
 */
export async function loadExportRecordFromTable(
	run: ExportAtomRun,
	tableName: string,
	sectionTipo: string,
	sectionId: number,
): Promise<MatrixRecord | null> {
	const key = RECORD_KEY(sectionTipo, sectionId);
	const cached = getBoundedRunMemo(run.recordCache, key);
	if (cached !== undefined) return cached;
	const loaded = await readMatrixRecords(tableName, sectionTipo, [sectionId]);
	const record = loaded[0] ?? null;
	setBoundedRunMemo(run.recordCache, key, record, run.cacheLimit);
	return record;
}

/**
 * Bulk-hydrate the run's record cache for one section's id batch — ONE
 * `= ANY(int[])` query instead of one lazy single-row read per exported
 * record. Ids absent from the table seed null (a definitive miss, so the
 * lazy loader does not re-query them one by one).
 */
export async function prefetchExportRecords(
	run: ExportAtomRun,
	sectionTipo: string,
	sectionIds: (number | string)[],
): Promise<void> {
	// Matrix ADDRESSES only — a zero-padded external remote id is not one.
	const wanted = sectionIds
		.map((id) => canonicalizeStoredSectionId(id))
		.filter(
			(id): id is number => isSectionId(id) && !run.recordCache.has(RECORD_KEY(sectionTipo, id)),
		);
	if (wanted.length === 0) return;
	const table = await linkedRecordTable(sectionTipo);
	if (table === null) return; // the lazy loader answers null for it too
	// Evict BEFORE seeding so a whole freshly-read chunk is never dropped — and
	// evict when the chunk would not FIT, so the map stays <= cacheLimit for
	// any chunk no larger than the bound (a larger chunk is kept whole: it is
	// about to be read, and dropping it would re-query every record). Eviction
	// is LRU like setBoundedRunMemo: only the OLDEST entries make room, the
	// recently used targets stay.
	const overflow = run.recordCache.size + wanted.length - run.cacheLimit;
	if (overflow > 0) {
		if (wanted.length >= run.cacheLimit) run.recordCache.clear();
		else {
			let evict = overflow;
			for (const key of run.recordCache.keys()) {
				if (evict-- <= 0) break;
				run.recordCache.delete(key);
			}
		}
	}
	const loaded = await readMatrixRecords(table, sectionTipo, wanted);
	const bySectionId = new Map(loaded.map((record) => [Number(record.section_id), record]));
	for (const id of wanted) {
		run.recordCache.set(RECORD_KEY(sectionTipo, id), bySectionId.get(id) ?? null);
	}
}

/**
 * The locators one export step reads on its owner record — THE core locator
 * source (relations/locator_source.ts componentLocators): the RAW stored slice
 * (positions kept), or the computed set of a model that stores nothing
 * (relation_children / relation_index). A missing owner has none.
 */
async function exportStepLocators(
	owner: MatrixRecord | null,
	ownerTipo: string,
	ownerId: number | string,
	step: ExportChainStep,
): Promise<StoredLocator[]> {
	if (owner === null) return [];
	return (await componentLocators(
		{
			sectionTipo: ownerTipo,
			sectionId: ownerId,
			columns: owner.columns as Record<string, unknown>,
		},
		step.tipo,
		step.model,
	)) as StoredLocator[];
}

/**
 * May a hop's target section hold `componentTipo` — false ONLY when the
 * component is owned by a section (its ontology ancestry reaches one) and the
 * target is outside that section's family (neither it nor a virtual of it).
 * A component owned by no section (the section-info group's, shared by every
 * section) or an empty tipo answers true: the walk keeps its old behaviour.
 * Ontology-only (cached by the resolver), no record or principal read.
 */
async function exportTargetHoldsComponent(
	targetSectionTipo: string,
	componentTipo: string,
): Promise<boolean> {
	if (componentTipo === '') return true;
	if ((await getAncestorSectionTipo(componentTipo)) === null) return true;
	return tipoBelongsToSection(componentTipo, targetSectionTipo);
}

/** One pre-projection export atom: a leaf resolution site with provenance. */
export interface ExportLeafAtom {
	/** The compiled leaf step (tipo/model/declared section). */
	step: ExportChainStep;
	/** The runtime record the leaf reads from. */
	ownerSectionTipo: string;
	ownerSectionId: number | string;
	/** Stored-locator array position per traversed hop (raw positions). */
	indexVector: number[];
	/** Runtime owner record identity at EVERY chain position (leaf included) —
	 * the projection's key-fallback source (`step.section_tipo ?? owner`). */
	hopOwners: { sectionTipo: string; sectionId: number | string }[];
	/** For leaves stored in the relation column: the valid stored locators
	 * with their RAW array positions (grid_value per-target expansion) plus
	 * the stored `id`/`main_component_tipo` (the dataframe pairing key). */
	locators?: {
		sectionTipo: string;
		sectionId: number | string;
		index: number;
		id?: number | string;
		mainComponentTipo?: string;
		/** The reader's dd478 list keeps this target back: nothing is read there, the marker is exported. */
		withheld?: boolean;
	}[];
	/**
	 * A DECLARED HOP stopped at a target the reader's dd478 list keeps back (the
	 * link shows the next step there): the raw position of that locator on this
	 * event's owner. The event carries no value — the column shows the
	 * `restricted` marker at that position (atoms.ts walkFieldAtoms).
	 */
	withheldAt?: number;
	/**
	 * A relation leaf's own LINK on the walk's path (export/link_reach.ts): what the
	 * projection's fan-out continues from. Absent when the walk lifts nothing
	 * (a strict walk) or the leaf stores no locators.
	 */
	link?: ExportLink;
}

/**
 * Resolve one export field's atom events for one record — DFS over the linear
 * compiled chain, in stored-locator order (the legacy walker's event order,
 * which the grid placement and the value-format joins are byte-sensitive to).
 */
export async function resolveRecordAtoms(
	run: ExportAtomRun,
	field: FieldPlan,
	sectionTipo: string,
	sectionId: number | string,
	/** What an existence-only pointer of the leaf gives: its address, or — a walk
	 * that reads files, not text — nothing, uncrossed (D8, RDA-364). */
	existenceOnly: 'address' | 'skip' = 'address',
	/** Whether a record reached through a link the reader holds may be crossed for
	 * the fields that link shows (owner ruling 2026-12-30). Never for a strict walk. */
	throughLinks = false,
): Promise<ExportLeafAtom[]> {
	const chain = field.sourceChain.filter(
		(step): step is ExportChainStep => step.kind !== 'system' && step.kind !== 'degraded',
	);
	const out: ExportLeafAtom[] = [];
	if (chain.length === 0) return out;

	const walk = async (
		position: number,
		ownerTipo: string,
		ownerId: number | string,
		previous: HopLink | null,
		reachedBy: number,
		/** The link the walk came through to reach this owner (null at the root). */
		cameThrough: ExportLink | null,
	): Promise<void> => {
		const step = chain[position] as ExportChainStep;
		// Legacy guard: an empty component_tipo ends the subtree (no atoms).
		if (step.tipo === '') return;
		// RCZ-042: a node costs O(1) — its owner is ONE parent-linked frame, never
		// a copy of the whole path so far — and is charged before its work.
		await chargeWalkNode(run.recordTally);
		const here: HopLink = {
			sectionTipo: ownerTipo,
			sectionId: ownerId,
			reachedBy,
			parent: previous,
		};
		// This step AS A LINK: a declared hop, or the leaf the fan-out starts from.
		const link = throughLinks ? exportLink(cameThrough, step.tipo, ownerTipo, true) : undefined;

		if (position < chain.length - 1) {
			// Relation HOP: the step's locators (stored slice or computed), recurse
			// per valid locator, RAW index.
			const owner = await loadExportRecord(run, ownerTipo, ownerId);
			const bag = await exportStepLocators(owner, ownerTipo, ownerId, step);
			const nextTipo = (chain[position + 1] as ExportChainStep | undefined)?.tipo;
			for (let index = 0; index < bag.length; index++) {
				const locator = bag[index];
				if (typeof locator?.section_tipo !== 'string' || locator.section_id === undefined) {
					continue;
				}
				// A MULTI-TARGET relation (tch199 → toponymies + tchi1) points into
				// sections that do not all HOLD the next step's component: a column
				// picked in es1 (hierarchy25) meets tchi1 locators. Such a target has
				// nothing to emit for it, and crossing it would ask the frontier for
				// a `tchi1/hierarchy25` grant no profile can hold — refusing the whole
				// export for a value that does not exist. It is SKIPPED, not crossed.
				// Only a component OWNED by a section is tested: the shared
				// section-info components (dd196's children) belong to no section and
				// live in every one, so they keep crossing. A target that DOES hold
				// the component is crossed and authorized as before (a missing grant
				// there still refuses — WC-2026-11-11-section-elements-target-groups).
				if (
					nextTipo !== undefined &&
					!(await exportTargetHoldsComponent(locator.section_tipo, nextTipo))
				) {
					continue;
				}
				// THE FRONTIER: this locator leaves the record the caller selected.
				// Authorized on the RUNTIME identity (the locator's own section) and
				// on the component the NEXT step will read through it.
				// The NEXT owner's id in its canonical stored form: a matrix address
				// becomes the int, an EXTERNAL remote id stays VERBATIM ('000065686' —
				// Number() made it 65686, and the leaf then asked the service for a
				// different record). WC-2026-08-10-section-id-int-canonical.
				const nextOwnerId = canonicalizeStoredSectionId(locator.section_id) as number | string;
				// Through a link that SHOWS the next step's component there, the record
				// is crossed whatever project it is in (owner ruling 2026-12-30).
				const crossing = await assertExportCrossing(
					run,
					locator.section_tipo,
					nextOwnerId,
					nextTipo,
					hopReach(link, nextTipo),
				);
				if (crossing === LINK_TARGET_WITHHELD) {
					// the reader's dd478 list keeps this target back: the walk stops
					// here and the column shows the marker at this locator's position
					out.push({
						step: chain[chain.length - 1] as ExportChainStep,
						ownerSectionTipo: ownerTipo,
						ownerSectionId: ownerId,
						...materializeHopPath(here),
						withheldAt: index,
					});
					continue;
				}
				await walk(position + 1, locator.section_tipo, nextOwnerId, here, index, link ?? null);
			}
			return;
		}

		// LEAF: emit the event; relation-column leaves carry their stored
		// locators (raw positions) for the grid_value per-target expansion. The
		// event KEEPS its path (owners + positions, position+1 entries each, and
		// the projection builds one segment per step from them): charged by that
		// weight BEFORE it is materialized (RCZ-042), so a long declared path is
		// refused at the record bound, never held leaf after leaf.
		chargeRecordOutput(run.recordTally, (position + 1) * PATH_NODE_CHARS, 'record output');
		const atom: ExportLeafAtom = {
			step,
			ownerSectionTipo: ownerTipo,
			ownerSectionId: ownerId,
			...materializeHopPath(here),
		};
		if (getColumnNameByModel(step.model) === 'relation') {
			atom.locators = await crossLeafTargets(
				run,
				step,
				{ sectionTipo: ownerTipo, sectionId: ownerId },
				existenceOnly,
				link,
			);
			if (link !== undefined) atom.link = link;
		}
		out.push(atom);
	};

	await walk(0, sectionTipo, sectionId, null, -1, null);
	return out;
}

/**
 * A relation LEAF's targets on its owner record, each CROSSED: the valid stored
 * locators with their RAW positions (resolveRecordAtoms, the leaf branch).
 */
async function crossLeafTargets(
	run: ExportAtomRun,
	step: ExportChainStep,
	ownerAddress: { sectionTipo: string; sectionId: number | string },
	existenceOnly: 'address' | 'skip',
	link: ExportLink | undefined,
): Promise<NonNullable<ExportLeafAtom['locators']>> {
	const { sectionTipo: ownerTipo, sectionId: ownerId } = ownerAddress;
	const owner = await loadExportRecord(run, ownerTipo, ownerId);
	const bag = await exportStepLocators(owner, ownerTipo, ownerId, step);
	const locators: NonNullable<ExportLeafAtom['locators']> = [];
	const pointers = await leafPointers(run, bag);
	const existence = await exportExistenceOnly(run, step.tipo, pointers);
	for (const [position, pointer] of pointers.entries()) {
		const { locator, index, sectionTipo: targetTipo, sectionId: targetId } = pointer;
		const isExistenceOnly = existence[position] === true;
		if (isExistenceOnly && existenceOnly === 'skip') continue;
		// A relation LEAF is a frontier crossing too: the projection resolves
		// each of these targets into a label (atoms.ts → cellOpts.loadRecord),
		// so the target record's data reaches the deliverable exactly as a
		// hop's would. The component key names no component — the leaf reads
		// the TARGET's label through its own ontology, not a declared tipo.
		// The bare target identity leans first on the leaf's own LINK (owner
		// ruling 2026-12-30), then — inside a plain relation column's display
		// walk (D4) — on the display; what is READ there is asked again, per
		// component, by the projection's own crossing.
		// An EXISTENCE-ONLY relation_index pointer (D8) is crossed for its
		// address alone — the projection emits it as name + id and reads
		// nothing there (atoms.ts emitExistenceAtom).
		const crossing = await assertExportCrossing(
			run,
			targetTipo,
			targetId,
			undefined,
			leafReach(step.tipo, isExistenceOnly, link),
		);
		locators.push({
			sectionTipo: targetTipo,
			sectionId: targetId,
			index,
			// the reader's dd478 list keeps it back: the projection reads nothing
			// there and exports the marker (atoms.ts fanOutRelation)
			...(crossing === LINK_TARGET_WITHHELD ? { withheld: true } : {}),
			// The dataframe pairing key travels with the locator (PHP :871-79:
			// id_key = $locator->id, main = $locator->main_component_tipo ?? tipo).
			id: (locator as { id?: number | string }).id,
			mainComponentTipo: (locator as { main_component_tipo?: string }).main_component_tipo,
		});
	}
	return locators;
}

/** One valid stored locator of a relation leaf, with its RAW position. */
interface LeafPointer {
	locator: StoredLocator;
	index: number;
	sectionTipo: string;
	sectionId: number | string;
}

/** The valid locators of a leaf's bag, each charged before its scope is asked (RDA-365). */
async function leafPointers(
	run: ExportAtomRun,
	bag: readonly StoredLocator[],
): Promise<LeafPointer[]> {
	const pointers: LeafPointer[] = [];
	for (const [index, locator] of bag.entries()) {
		if (typeof locator?.section_tipo !== 'string' || locator.section_id === undefined) {
			continue;
		}
		await chargeWalkNode(run.recordTally);
		pointers.push({
			locator,
			index,
			sectionTipo: locator.section_tipo,
			sectionId: locator.section_id,
		});
	}
	return pointers;
}

/** The reach of a relation LEAF's bare target: an existence-only pointer's address, the leaf's link. */
function leafReach(
	leafTipo: string,
	isExistenceOnly: boolean,
	link: ExportLink | undefined,
): ExportCrossingReach {
	return {
		reads: [],
		...(isExistenceOnly ? { existenceOf: leafTipo } : {}),
		...(link === undefined ? {} : { link }),
	};
}

/** The reach of a DECLARED hop: the full law, or — through a link — the hop's own shown set. */
function hopReach(link: ExportLink | undefined, nextTipo: string | undefined): ExportCrossingReach {
	if (link === undefined || nextTipo === undefined) return 'strict';
	return { reads: [nextTipo], link, declaredHop: true };
}

/**
 * Which of a relation bag's pointers are EXISTENCE ONLY for the run's requester
 * (config_children.ts — the edit form's predicate), aligned with `pointers`. The
 * record scope is asked for the bag at once, never per pointer, and each verdict is
 * kept for the run (RDA-365: a node with 10,000 children cost 20,000 statements). A
 * record the scope admits is one the frontier's record key admits too: remembered, so
 * its crossing asks nothing more.
 */
export async function exportExistenceOnly(
	run: ExportAtomRun,
	relationTipo: string,
	pointers: readonly { sectionTipo: string; sectionId: number | string }[],
): Promise<boolean[]> {
	if (pointers.length === 0 || !(await configChildrenArePerTarget(relationTipo))) {
		return pointers.map(() => false);
	}
	const verdicts = new Map<string, boolean>();
	const asked = new Map<string, { section_tipo: string; section_id: number | string }>();
	for (const { sectionTipo, sectionId } of pointers) {
		const key = RECORD_KEY(sectionTipo, sectionId);
		const known = getBoundedRunMemo(run.existenceCache, key);
		if (known !== undefined) verdicts.set(key, known);
		else asked.set(key, { section_tipo: sectionTipo, section_id: sectionId });
	}
	const only = await existenceOnlyPointers([...asked.values()]);
	for (const [key, pointer] of asked) {
		const isExistenceOnly = only.has(pointer);
		verdicts.set(key, isExistenceOnly);
		setBoundedRunMemo(run.existenceCache, key, isExistenceOnly, run.cacheLimit);
		if (!isExistenceOnly) setBoundedRunMemo(run.frontierRecordCache, key, true, run.cacheLimit);
	}
	return pointers.map(
		({ sectionTipo, sectionId }) => verdicts.get(RECORD_KEY(sectionTipo, sectionId)) === true,
	);
}

/** One owner on the export walk's CURRENT path, linked to the one before it. */
interface HopLink {
	sectionTipo: string;
	sectionId: number | string;
	/** The stored-locator position that reached this owner (-1 at the root). */
	reachedBy: number;
	parent: HopLink | null;
}

/** The path of `leaf` as the event carries it: owners root→leaf and the positions between them. */
function materializeHopPath(leaf: HopLink): Pick<ExportLeafAtom, 'hopOwners' | 'indexVector'> {
	const hopOwners: ExportLeafAtom['hopOwners'] = [];
	const indexVector: number[] = [];
	for (let link: HopLink | null = leaf; link !== null; link = link.parent) {
		hopOwners.push({ sectionTipo: link.sectionTipo, sectionId: link.sectionId });
		if (link.parent !== null) indexVector.push(link.reachedBy);
	}
	return { hopOwners: hopOwners.reverse(), indexVector: indexVector.reverse() };
}

/** For the gates only: the two record paths, each driven whole, and the relatives rule. */
export const __test = { processRecord, processRdfRecord, keepsUnpublishable };

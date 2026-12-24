/**
 * STRUCTURE-CONTEXT builder — the ontology-derived "Context" half of the
 * context/data duality (spec §3.7).
 *
 * PHP references: common::build_structure_context_core (class.common.php:1739,
 * cached core), build_structure_context (:1624, per-call stamping),
 * get_view (:4464), resolve_view (:4520).
 *
 * Architecture (the PHP core/stamp split, kept verbatim; header re-dated
 * 2026-07-07, S2-45 — the old "v0 defers tools/buttons/columns_map/
 * request_config/section_map" UNCOVERED list described a state that no
 * longer exists; coverage-state lists live in rewrite/STATUS.md, never here):
 * - the CORE holds only structural identity (same for every request):
 *   label, tipo, section_tipo, model, legacy_model, parent_grouper, mode,
 *   translatable, properties, css. Cached by (tipo, section_tipo, mode) and
 *   hub-registered for ontology invalidation. The core deliberately carries
 *   NO user-dependent values: tools, buttons, section_map, request_config and
 *   columns_map are all filled at STAMP time per call (tools via
 *   tools/registry getElementTools; section extras — buttons, section_map,
 *   matrix_table — via section/context.ts stampSectionContext; request_config
 *   + columns_map via relations/request_config/build.ts), so the cache key
 *   needs no user dimension.
 * - the STAMP is applied on a CLONE per call: permissions, parent, lang, view.
 *   The cache entry is never handed out by reference (PHP :1644 rule); the
 *   clone is deep for `properties` (callers mutate nested show_interface).
 */

import { config } from '../../config/config.ts';
import { publishApiConfig } from '../../external/api/publish.ts';
import { getComponentModel, getForbidsAddButton, getRenderClass } from '../components/registry.ts';
import type { RenderClass } from '../components/types.ts';
import { isAreaModel } from '../concepts/area.ts';
import {
	isConsultationOnlySection,
	isGrouperModel,
	logSectionColumnIsSortable,
} from '../concepts/section.ts';
import { mapSourcePickerEntries, parseMapSourceDefaults } from '../geo/map_source_defaults.ts';
import { directBuiltinIds } from '../geo/tile_proxy/direct_tiles.ts';
import { resolveDataTipo } from '../ontology/alias.ts';
import { createOntologyCache } from '../ontology/cache_factory.ts';
import {
	currentOntologyGeneration,
	memoizeAtGeneration,
	registerOntologyCacheClearer,
} from '../ontology/cache_invalidation.ts';
import { labelByTipo, resolveLabel, termByTipo } from '../ontology/labels.ts';
import { ONTOLOGY_TLD } from '../ontology/ontology_tipos.ts';
import {
	elementLang,
	findRecordTable,
	getColumnNameByModel,
	getModelByTipo,
	getNode,
	getTranslatableByTipo,
} from '../ontology/resolver.ts';
import { requiredOntologyTld } from '../ontology/tld.ts';
import { type DataframeDeletePolicy, dataframeDeletePolicyOf } from '../relations/dataframe.ts';
import type { ElementNode } from '../relations/element_registry.ts';
import { declaredOrderOf } from '../relations/order_locators.ts';
import type { JudgedConfig } from '../relations/request_config/client_config.ts';
import type { ParsedRequestConfigItem } from '../relations/request_config/explicit.ts';
import type { RqoRequestConfigItem } from '../relations/request_config/from_rqo.ts';
import { sectionButtonRows } from '../section/buttons.ts';
import { stampSectionContext } from '../section/context.ts';
import {
	getPermissions,
	getSectionPermissions,
	type Principal,
	SUPERUSER_ID,
} from '../security/permissions.ts';
import { currentPrincipal } from '../security/request_context.ts';
import { currentApplicationLang } from './request_lang.ts';

/** The cached structural CORE (request-invariant fields). */
export interface StructureContextCore {
	label: string | null;
	tipo: string;
	section_tipo: string;
	model: string;
	legacy_model: string | null;
	parent_grouper: string | null;
	mode: string;
	translatable: boolean;
	properties: unknown;
	css: unknown;
	tools: unknown[];
	buttons: unknown[];
	sortable: boolean;
	/**
	 * The value's render class at the client DOM boundary (descriptor `render`
	 * facet, WC-2026-09-04-context-render-class) — ADDITIVE wire key, present
	 * on COMPONENT entries only (sections/groupers/areas carry no value). The
	 * client's ONE escaper (render_escape.js render_value) switches on it.
	 */
	render_class?: RenderClass;
	/**
	 * The slot's resolved delete policy (dataframeDeletePolicyOf, ONE reader —
	 * WC-2026-09-06-dataframe-delete-policy-on-slot, hard value retired by
	 * WC-2026-09-29-dataframe-hard-delete-retired) — ADDITIVE wire key,
	 * `'unlink' | 'delete_target'`, present on `component_dataframe` entries
	 * only. The client never re-reads the ontology properties, so the two
	 * sides cannot disagree on what a spelling means.
	 */
	delete_policy?: DataframeDeletePolicy;
	/**
	 * The component's DECLARED column order (portal order model,
	 * WC-2026-10-31-portal-order-model) — ADDITIVE wire key, `[{tipo, direction}]`
	 * in priority order, present only when a `show.ddo_map` column of its edit
	 * config declares `order`. The client's ONE authority for "declared-order
	 * portal" (no client mirror of the predicate): no drag source, no "save
	 * current order", the permanent-order indicator. Ontology-derived and
	 * request-invariant, so it lives in the cached core.
	 */
	declared_order?: { tipo: string; direction: 'ASC' | 'DESC' }[];
	/**
	 * Grouper label switch (PHP section_group_json.php:92-107, v6 :29-34) —
	 * present on `section_group` entries ONLY: `false` iff the STORED model is
	 * `section_group_div` (aliased to section_group at runtime, GROUPER_MODEL_ALIASES),
	 * `true` otherwise. The client (render_section_group.js) keys `=== false` →
	 * unlabelled `no_margin` div, no collapse header. Absent on every other
	 * model and stripped from the search-panel element list (PHP builds those
	 * via get_structure_context_simple, never the json controller).
	 */
	add_label?: boolean;
}

/**
 * Core + build-time internals that must NEVER be emitted on the wire. The stamp
 * step destructures the internal fields OUT before spreading the core into the
 * wire entry (a plain `{...core}` spread would leak them).
 */
interface StructureContextCoreInternal extends StructureContextCore {
	/**
	 * The request_config SOURCE properties (PHP trait resolve_source_properties,
	 * trait.request_config_utils.php:264-309 — "Site B"): the list/tm/
	 * list_thesaurus section_list swap that feeds ONLY the request_config /
	 * columns_map build at stamp time. DISTINCT from the EMITTED `properties`
	 * (PHP build_structure_context_core :1801-1846 — "Site A",
	 * resolveEmittedPropertiesAndCss): PHP resolves the two independently and
	 * they disagree — e.g. a tm-mode section emits its OWN properties/css while
	 * its request_config still comes from the section_list child.
	 */
	configSourceProperties: unknown;
	/**
	 * The element's OWN (alias-resolved) properties, pre-Site-B swap. PHP
	 * common::get_columns_map (class.common.php:4339-4374) reads
	 * `$this->get_properties()` and does its OWN section_list lookup for
	 * list/tm — it never sees resolve_source_properties' output. Feeding it the
	 * SWAPPED properties instead makes list_thesaurus (and any other swapped
	 * mode PHP leaves alone) inherit the section_list_thesaurus child's
	 * source.columns_map, which collapses distinct list columns into the
	 * configured ones and leaves the header row short of the rendered cells
	 * (rsc197: Nombre+Apellidos share column 'a' → no Apellidos header).
	 * INTERNAL: destructured out at stamp, never on the wire.
	 */
	ownConfigProperties: unknown;
	/**
	 * PHP common::get_view minus the per-call ddo_map injection (:4464-4506):
	 * list-mode section_list-child view preference, then the element's OWN
	 * properties.view — resolved against the ontology, NOT the Site-A swapped
	 * properties. Consumed by the stamp's `view` field; never emitted itself.
	 */
	structuralView: string | null;
	/**
	 * The list-mode section_list CHILD's properties.view alone (get_view's
	 * second rung), so a governing properties.view can be slotted under it
	 * (governedView). INTERNAL, never emitted.
	 */
	sectionListChildView: string | null;
}

/** A stamped context entry as the API emits it (core + per-call stamps). */
export interface StructureContextEntry extends StructureContextCore {
	/** Wire-object marker (PHP dd_object) — every context entry is a 'ddo'. */
	typo: 'ddo';
	/** Element family — the client keys wrapper classes/behavior on it. */
	type: string;
	permissions: number;
	parent: string | null;
	lang: string;
	view: string | null;
	/** View imposed on the section_record children this element builds (PHP
	 * get_children_view) — null when the element imposes none. */
	children_view: string | null;
	/** Parsed request_config items — ABSENT when addRequestConfig=false (PHP omits). */
	request_config?: unknown[] | null;
	/**
	 * PER-OCCURRENCE key (owner decision (b), 2026-11-03 — a TS divergence from
	 * PHP's first-wins): present ONLY when the same tipo_section_tipo_mode occurs
	 * under different parents with DIFFERENT effective configs in one response.
	 * Each occurrence then ships its own entry, and this key — the ancestor tipo
	 * chain from the read's top level down to the element's parent, joined by
	 * '>' (`'tch197'`, `'tch197>rsc1400'`; `''` for a top-level element) — is
	 * stamped on the entry AND on every data item of that occurrence, so the
	 * client picks per cell (section/node_contexts.ts). ONE entry per chain:
	 * two different configs under the SAME chain (a record-dependent config on
	 * every row under one parent) dedupe first-wins, as PHP — no suffix is
	 * ever appended, so (tipo, section_tipo, mode, caller_chain) names exactly
	 * one entry. A key with one entry stamps nothing.
	 */
	caller_chain?: string;
	/** The sections a relation component links to; a component_filter's is the fixed
	 * projects target (PHP component_filter_json :117-123 — [{tipo:'dd153', label}]). */
	target_sections?: {
		tipo: string;
		label: string | null;
		/** component_select only: the reader's create level in the target — the client
		 * draws "+" on the first target's level >= 2 (view_default_edit_select.js). */
		permissions_new?: number;
	}[];
	/** Base columns_map (PHP :1679) — present only alongside a request_config. */
	columns_map?: unknown[];
	/** Section-only extras (PHP :2056-2100). */
	matrix_table?: string | null;
	/** Section-only principal-gated relation_list_tipo (PHP :2056-2100,
	 * WC-2026-10-27-relation-list-grant-stamp) and time_machine_list trigger
	 * (WC-2026-10-22-tm-scope-whole-request); search-mode
	 * parent_grouper_label on any element with a parent grouper (PHP :1700). */
	config?: {
		relation_list_tipo?: string | null;
		time_machine_list?: string | null;
		parent_grouper_label?: string | null;
	};
	/** Section-only: the section_map node's properties (PHP :2075). */
	section_map?: unknown;
	/** Section-only: the session-stored navigation SQO (PHP :1695-98, stamped
	 * per call — null when the session holds none). */
	sqo_session?: unknown;
	/** Media components only: the upload/quality descriptor (PHP context->features). */
	features?: unknown;
	/** component_text_area edit only (PHP component_text_area_json.php:36-81):
	 * the server-gated CKEditor toolbar extras (button_person/button_note/
	 * reference/button_draw/button_geo) the client appends to the base toolbar.
	 * Property-gated (tags_persons/tags_notes/…); `[]` when none apply — PHP
	 * emits the empty array in edit mode too. See WC-066 for the note-gating
	 * divergence. */
	toolbar_buttons?: string[];
	/** component_section_id only: the parent section's display colour (PHP
	 * component_section_id_json.php default branch, ontology_node::get_color →
	 * section properties.color ?? '#b9b9b9'). The client paints it as the wrapper
	 * background on both idle and .active states.
	 * section: the section node's explicit properties.color only (no fallback),
	 * every mode — the list Id-column stripe (WC-2026-11-25-section-context-color). */
	color?: string;
	/** Search-mode components only (PHP class.common.php:2010-2013): the operator
	 * tooltip the client renders under a selected search component. Both are
	 * stamped for EVERY component built in 'search' mode — `search_operators_info`
	 * is the ordered {operator → label-key} map (or `[]` when the model has none)
	 * and `search_options_title` is the rendered tooltip HTML (or ''). The client
	 * only reads the title (common/js/ui.js build_wrapper_search). */
	search_operators_info?: Record<string, string> | never[];
	search_options_title?: string;
	/** Sortable component ddos only (PHP build_structure_context :1683): the
	 * ORDER-BY descriptor the client turns into an sqo.order on a list-header
	 * click. Present only when `sortable === true` and the entry carries a
	 * request_config context (else PHP emits []). */
	path?: unknown[];
	/** section_tab groupers only (no PHP oracle — v7-native element): the ordered
	 * tab descriptors the client turns into the tab-label bar
	 * (render_section_tab.js:139-172 reads `context.children`, one clickable label
	 * per entry). Derived in section/read.ts from the sibling entries parented to
	 * this grouper, so the tabs exactly match the panels that will render. ABSENT
	 * for every other model; the client only reads it in the section_tab view. */
	children?: { tipo: string; label: string | null }[];
	/** dd15 only, on a ONE-COMPONENT history read (read_tm.ts tmMainLaneLaw):
	 * the scoped main's lane law — `lang_sliced` false ⇒ one lg-nolan lane
	 * (every relation model, whatever its `translatable` flag). The
	 * tool_time_machine client hides its language selector and words its
	 * restore confirm from it. ABSENT on every other read. */
	tm_main?: { tipo: string; lang_sliced: boolean };
	/** PER-RECORD context options (PHP context->options). Today one producer:
	 * component_text_area edit contexts carry `related_component_lang` — the
	 * record's original language resolved from its related component_select_lang
	 * (rsc263 "Original language") — which the transcription/indexation/lang
	 * tools use to open the component in the interview's own language. STAMPED
	 * per call in section/read.ts (buildGetDataContext / the readSection ddo
	 * loop), NEVER in the cached structural core: the value is record data, and
	 * the core is shared across records. ABSENT when the ontology declares no
	 * related select_lang or the record holds no value (the PHP wire shape). */
	options?: Record<string, unknown>;
}

/**
 * Cached structural cores, keyed `applicationLang_tipo_sectionTipo_coreMode` —
 * the mode CLASS (structureCoreModeOf), never the client's mode text. The
 * core bakes the localized `label`, so lang is in the key (see buildCore). The
 * core is USER-INDEPENDENT: per-user data (`permissions`) is applied on the
 * per-call stamp (`StructureContextEntry`), never cached here.
 *
 * INVARIANT (spec §4 request isolation): if any field on `StructureContextCore`
 * ever becomes user/permission-dependent — `tools`/`buttons` are empty here and
 * filled per call for that reason — this key MUST gain a user dimension, or one
 * user's core would bleed to another in the long-lived process. The concurrency
 * interleave test builds the core cold under two users and compares it, and pins
 * the per-user level and tools stamped over a warm one.
 */
const coreCache = createOntologyCache<string, StructureContextCoreInternal>();

export function clearStructureContextCache(): void {
	coreCache.clear();
}
registerOntologyCacheClearer(clearStructureContextCache);

/**
 * Element family for the context `type` marker (PHP dd_object::
 * resolve_type_from_model, class.dd_object.php:2162). The CLIENT keys wrapper
 * CSS and structural behavior on this — notably groupers must be type 'grouper'
 * (the edit view nests components into a grouper only when
 * parent_instance.type === 'grouper', view_default_edit_section_record.js:218).
 */
/** PHP DEDALO_NOTES_TEXT_TIPO (dd_tipos.php:218) — the TM notes-text component;
 * the ONE per-tipo exception to component_common::get_sortable() (returns false
 * regardless of model, class.component_common.php:4716). */
const NOTES_TEXT_TIPO = 'rsc329';

/**
 * PHP get_sortable() resolved for a structure-context element (whether a list
 * column of this element may carry a sort icon). Non-component models are never
 * sortable (dd_object::get_sortable() → null → false). For components the base
 * (component_common) is TRUE; the descriptor's `sortable:false` marks the
 * canonical models that override to false (media/relation_common/geolocation/
 * info/security_access). `model` here is already the CANONICAL model
 * (getModelByTipo followed the alias), so state/calculation resolve to
 * component_info (false) and autocomplete/security_tools to their sortable
 * targets. The single per-TIPO exception is the notes-text tipo.
 */
function resolveSortable(model: string, tipo: string, sectionTipo: string): boolean {
	if (!model.startsWith('component_')) return false;
	if (tipo === NOTES_TEXT_TIPO) return false;
	// APPEND-ONLY LOGS (dd542 Activity, dd15 Time Machine): only the columns an
	// index actually serves may advertise a sort. The two have DIFFERENT causes —
	// dd542's values are jsonb (WC-044), dd15's are physical columns whose sort
	// loses to index DIRECTION (WC-053) — and both, with their measurements, are
	// declared in ONE place: concepts/section.ts LOG_SECTION_POLICY. Columns
	// outside dd15's TM_ORDER_COLUMN entirely (the section's own components in
	// the record-snapshot list) land here too; they used to THROW on click.
	if (!logSectionColumnIsSortable(sectionTipo, tipo)) return false;
	return getComponentModel(model)?.sortable ?? true;
}

function elementTypeOf(model: string): string {
	if (model.startsWith('component_') || model.startsWith('field_')) return 'component';
	if (model === 'section') return 'section';
	if (model === 'relation_list') return 'relation_list';
	if (isGrouperModel(model)) return 'grouper';
	if (model.startsWith('button')) return 'button';
	if (isAreaModel(model)) return 'area';
	if (model.startsWith('tool_')) return 'tool';
	// login / menu / installer / dd_grid resolve to the model name itself (PHP).
	return model;
}

/** PHP resolve_view legacy-model defaults (class.common.php:4520). Exported
 * for the implicit edit ddo_map builder (request_config/implicit.ts). */
export function resolveDefaultView(model: string, legacyModel: string | null): string | null {
	const effective = legacyModel ?? model;
	switch (effective) {
		case 'component_portal':
			return 'default';
		case 'component_relation_children':
		case 'component_relation_parent':
		case 'component_relation_index':
		case 'component_relation_related':
		case 'component_autocomplete':
		case 'component_autocomplete_hi':
			return 'line';
		case 'component_html_text':
			return 'html_text';
		// section_tab family (v7-native, no PHP oracle): the OUTER container renders
		// the tab-label bar ('section_tab' view), each INNER tab node renders as a
		// hidden panel toggled by its label ('tab' view). The stored ontology model
		// distinguishes them — a 'tab' node canonicalizes to section_tab but keeps
		// legacy_model 'tab'. Without these the client (render_section_tab.js) gets
		// view null → default 'section_tab' branch → an inner tab wrongly builds its
		// OWN nested tab bar from its component children instead of showing them.
		case 'section_tab':
			return 'section_tab';
		case 'tab':
			return 'tab';
		default:
			return null;
	}
}

/**
 * PHP get_children_view legacy-model defaults (class.common.php:5286-5316).
 * The view a component imposes on the section_record children it builds — the
 * relation family renders its children as a joined PHRASE (`view_text`), not as
 * the grid the child's own view would give. The client reads it in
 * `view_line_edit_portal.js:146` (`context.children_view || context.view`), so
 * a missing value silently degrades to the parent's own view.
 */
export function resolveDefaultChildrenView(
	model: string,
	legacyModel: string | null,
): string | null {
	const effective = legacyModel ?? model;
	switch (effective) {
		case 'component_relation_children':
		case 'component_relation_parent':
		case 'component_relation_index':
		case 'component_relation_related':
		case 'component_autocomplete':
		case 'component_autocomplete_hi':
			return 'text';
		default:
			return null;
	}
}

/**
 * The modes the structural core TELLS APART — every `mode` decision the core
 * build makes (the Site-A list swap and list view, the list_thesaurus
 * section_list_thesaurus swap, the list/search css keys) asks one of these;
 * every other mode (edit, mini, solved, related_list, a stale client's 'tm' …)
 * builds the same core as 'edit'. The core is built and cached by this CLASS,
 * never by the request's mode text: the mode is the client's string, and keying
 * by it let a caller mint a cache entry per invented mode (the RCX-162 /
 * RCY-223 class — request input growing, or at the cap evicting, a process
 * cache). The caller's own mode is stamped back on the entry, so the wire is
 * unchanged. Typed closed: a core decision on another mode literal is a type
 * error (no overlap), so this set and the build cannot drift apart.
 */
export type StructureCoreMode = 'list' | 'list_thesaurus' | 'search' | 'edit';

export function structureCoreModeOf(mode: string): StructureCoreMode {
	return mode === 'list' || mode === 'list_thesaurus' || mode === 'search' ? mode : 'edit';
}

/** Build (or fetch) the cached structural core for one element. */
async function buildCore(
	tipo: string,
	sectionTipo: string,
	mode: StructureCoreMode,
): Promise<StructureContextCoreInternal | null> {
	// The application language is part of the key: the core bakes the resolved
	// `label` (ontology term in the caller's interface language), so two users on
	// different interface languages must not share one cached core (spec §4).
	const cacheKey = `${currentApplicationLang()}_${tipo}_${sectionTipo}_${mode}`;
	const cached = coreCache.get(cacheKey);
	if (cached !== undefined) return cached;
	const generation = currentOntologyGeneration();

	const node = await getNode(tipo);
	if (node === null) return null;
	const model = await getModelByTipo(tipo);
	if (model === null) return null;

	// component_alias (WC-020): the context emits from the alias-MERGED
	// effective properties (Site A/B, view), the TARGET's stored model as
	// legacy_model and the target's translatable flag — while tipo/label stay
	// the alias's own. All ontology-derived, so it lives inside the cached
	// core. Non-aliases: effectiveProperties === node.properties (pass-through).
	const { getEffectivePropertiesByTipo, getTargetStoredModel } = await import(
		'../ontology/alias.ts'
	);
	const effectiveProperties = await getEffectivePropertiesByTipo(tipo);
	const storedModel = await getTargetStoredModel(tipo);
	const translatable =
		node.model === 'component_alias' ? await getTranslatableByTipo(tipo) : node.translatable;

	// EMITTED properties/css (PHP build_structure_context_core :1801-1846,
	// "Site A"): (section|component_portal)+list swap to the section_list child
	// (plain-parent, first by order_number — this is what gives the list view
	// the correct column css, e.g. numisdata122's .column_numisdata77 width,
	// instead of the section's edit-form .list_body grid), the edit-css strip
	// for every other element in list mode, and the section-node css override
	// for components. Only the ontology lookups happen here — the decision
	// table itself is the pure resolveEmittedPropertiesAndCss.
	// The section_list child lookup serves TWO PHP consumers with different
	// model scopes: the Site-A properties/css swap (section|component_portal
	// only, :1806) and get_view's list-mode view preference (:4471-4490 — ANY
	// component_* or section). Fetch once for the union.
	let sectionListChildProperties: unknown | null = null;
	if ((model === 'section' || model.startsWith('component_')) && mode === 'list') {
		const { findSectionListChild } = await import('../relations/request_config/build.ts');
		const childTipo = await findSectionListChild(tipo);
		if (childTipo !== null) {
			// PHP get_properties() ?? new stdClass() (:1816): a config-less child
			// still counts as FOUND — css becomes the child's (null), not the
			// element's edit css.
			sectionListChildProperties = (await getNode(childTipo))?.properties ?? {};
		}
	}
	const sectionProperties = model.startsWith('component_')
		? ((await getNode(sectionTipo))?.properties ?? null)
		: null;
	const { properties, css } = resolveEmittedPropertiesAndCss({
		model,
		mode,
		tipo,
		ownProperties: effectiveProperties,
		// Site A swaps only for section|component_portal (PHP :1806).
		sectionListChildProperties:
			model === 'section' || model === 'component_portal' ? sectionListChildProperties : null,
		sectionProperties,
	});

	// STRUCTURAL VIEW (PHP common::get_view, class.common.php:4464-4506; the
	// ddo_map-injected view still wins per-call at stamp time): in list mode a
	// component_*/section prefers its section_list CHILD's properties.view, then
	// FALLS BACK to the element's OWN properties.view — NOT the Site-A swapped
	// object's (16 live mosaic portals, e.g. tch66/oh17, carry their view on the
	// portal node while their child has none). resolveDefaultView applies last,
	// at stamp.
	const childView = (sectionListChildProperties as { view?: unknown } | null)?.view;
	const ownView = (effectiveProperties as { view?: unknown } | null)?.view;
	const sectionListChildView = typeof childView === 'string' ? childView : null;
	const structuralView = sectionListChildView ?? (typeof ownView === 'string' ? ownView : null);

	// request_config SOURCE properties (PHP trait resolve_source_properties,
	// "Site B") — the stamp-time config/columns_map feed. INTERNAL: the stamp
	// destructures it out before the entry spread; it never reaches the wire.
	const { resolveSourceProperties } = await import('../relations/request_config/own_config.ts');
	const configSource = await resolveSourceProperties(tipo, mode, model, effectiveProperties);
	const configSourceProperties =
		configSource !== null && configSource !== undefined ? structuredClone(configSource) : null;

	// legacy_model: the ontology's STORED (pre-replacement) model name, emitted
	// UNCONDITIONALLY (PHP get_legacy_model_by_tipo resolves the raw model term
	// with no replacement map and common.php:1962 stamps it even when it equals
	// the runtime model — the client keys behavior on values like
	// 'component_html_text', so equality must not null it out).
	const legacyModel = storedModel ?? node.model;

	// term/label from a fresh node read (term column not on ResolvedNode; the
	// resolver keeps nodes lean — label resolution queries dd_ontology term).
	const label = await labelByTipo(tipo);

	// DECLARED ORDER: the same columns the record-write chokepoint sorts by
	// (order_locators.ts — one function), asked by the DATA tipo inside
	// declaredOrderOf (an alias answers as its target, whatever its own `source`
	// override says — the chokepoint only ever sees the target). Its own cheap
	// raw scan gates the config build, so a component without `order` pays nothing.
	const declaredOrder = model.startsWith('component_')
		? await declaredOrderOf(tipo, sectionTipo)
		: null;

	const core = {
		label,
		tipo,
		section_tipo: sectionTipo,
		model,
		legacy_model: legacyModel,
		parent_grouper: node.parent,
		mode,
		translatable,
		properties,
		css,
		tools: [] as unknown[], // filled at STAMP time (user-gated — never cached)
		buttons: [] as unknown[], // filled at STAMP time by stampSectionContext (sections)
		// list-column sortability (PHP build_structure_context_core :1752) — a
		// request-invariant function of model+tipo+section (the cache key carries
		// section_tipo), so it lives in the cached core.
		sortable: resolveSortable(model, tipo, sectionTipo),
		// dataframe delete policy: the slot's ONE resolved answer, stamped on
		// every component_dataframe entry (request-invariant — cached core).
		...(model === 'component_dataframe'
			? { delete_policy: dataframeDeletePolicyOf(node.properties) }
			: {}),
		// render class (P2-6 / CARRY-01): the client escapes every component
		// value by THIS key, so it is stamped from the descriptor on every
		// component entry — request-invariant, so it lives in the cached core.
		...(getComponentModel(model) !== undefined ? { render_class: getRenderClass(model) } : {}),
		...(declaredOrder !== null ? { declared_order: declaredOrder } : {}),
		// grouper label switch (PHP section_group_json.php:92-107): a pure
		// function of the stored model, so it lives in the cached core.
		...(model === 'section_group' ? { add_label: legacyModel !== 'section_group_div' } : {}),
		configSourceProperties,
		ownConfigProperties: effectiveProperties,
		structuralView,
		sectionListChildView,
	};
	// skip memoizing a core built across an ontology write (it may hold the
	// pre-edit css/properties) or inside a transaction (S1-14): the caller
	// still gets it
	await memoizeCore(cacheKey, core, generation, sectionTipo);
	return core;
}

/**
 * The structural-core cache's bound (RCX-162): its key carries the CLIENT's
 * section_tipo and mode, so an unbounded Map grew the heap per distinct pair a
 * caller invented. THE memo door bounds it (MAX_MEMOIZED_ENTRIES, oldest tenth
 * dropped — the resolver's node-cache rule) and serves, never memoizes, a core
 * for a section tipo that names no ontology node (MemoSubject); both behind the
 * in-tx/generation guards, so a raced or in-tx build evicts nothing. buildCore
 * answers null for an element tipo with no node: it never reaches here.
 */
async function memoizeCore(
	cacheKey: string,
	core: StructureContextCoreInternal,
	generation: number,
	sectionTipo: string,
): Promise<void> {
	await memoizeAtGeneration(coreCache, cacheKey, core, generation, sectionTipo);
}

/** The structural-core cache's size (the RCX-162 bound gate). */
export function structureContextCacheSize(): number {
	return coreCache.size;
}

/**
 * The EMITTED `properties`/`css` of a structure-context entry (PHP
 * build_structure_context_core, class.common.php:1801-1846 — "Site A"). PURE:
 * every ontology lookup happens in buildCore; this is the verbatim decision
 * table, unit-gated DB-free (test/unit/structure_context_css.test.ts).
 *
 * PHP decision table:
 * - (section|component_portal) + list + section_list child found → the CHILD's
 *   properties/css (:1806-1817) — list grid/column css is authored there.
 * - (section|component_portal) + list, NO child → own properties, css null
 *   (:1818-1822, remove_edit_css).
 * - every other model + list → own properties, css null (:1823-1830) — edit
 *   css add-ons NEVER leak into list mode. EXCEPT areas (TS-only,
 *   WC-2026-11-07-area-css-list-mode): one render for both modes, css kept.
 * - any other mode (edit/search/tm/list_thesaurus) → own properties, own css.
 * - `properties.css` is ALWAYS stripped from the emitted properties (:1834) —
 *   css travels only as the top-level context field.
 * - component_* override (:1840-1846): the SECTION node's own
 *   properties.css[tipo] REPLACES the css when present — any mode, even over a
 *   list-stripped null (isset semantics: a null value does not override).
 *
 * TS-only extension (engineering/wire_contract/ WC-016): the winning css object may
 * scope rules per mode via the RESERVED top-level keys `list` / `search`
 * (selector-fragment maps, resolved by resolveCssModeKeys). Bare keys keep PHP
 * semantics exactly — measured: no existing ontology css uses the reserved
 * keys, so all current data emits byte-identically to PHP.
 */
/**
 * THE SECOND PUBLICATION PATH of `api_config`, and the only door of
 * `map_sources`.
 *
 * The emitted `properties` of a context entry are a near-verbatim ontology
 * echo, and for the external SECTIONS (zenon1, test3 — and rsc205, whose copy
 * is a stale 2024 duplicate) that echo carries `properties.api_config`. That
 * object names an endpoint the browser is invited to call and a `ui_base_url`
 * the portal concatenates into an `open_window` URL
 * (client/dedalo/core/component_portal/js/component_portal.js:2054), so it is
 * shaped by exactly the same publication rules as the request_config copy —
 * one shaper, two paths, no way to fix one and forget the other.
 *
 * A refused api_config is DROPPED from the echo (not nulled): the echo's
 * contract is "what the ontology says", and a key that could not be published
 * is better absent than present-and-false. Nothing in the client reads
 * `context.properties.api_config` (measured over client/**), so no render
 * depends on it either way.
 *
 * `map_sources` (a geolocation node's ontology DEFAULT map sources,
 * WC-2026-11-06-geolocation-map-sources-legend) is shaped here for a stronger
 * reason: each default carries a full upstream `url` and `params`, which may
 * hold a provider token the administrator chose to keep SERVER-SIDE (that is the
 * point of an ontology default; a template stored in a record is readable by
 * everyone who reads the record). The browser is told what a picker needs — id,
 * label, type — and never an address: the key is REPLACED by
 * `mapSourcePickerEntries` of the valid defaults (a rejected entry is not
 * offered, so not echoed either). A node without the key is left alone. Gate:
 * test/unit/geo_map_source_lookup_native.test.ts ("the structure context").
 *
 * Returns the SAME object when there is nothing to shape (the overwhelming
 * case — one section in a hundred is external), a rebuilt one when the key has
 * to go, so the caller never has to wonder which it got. The caller owns the
 * object (both callers deep-clone first), so `map_sources` is replaced in place
 * exactly as `api_config` is.
 */
export function sanitizeEmittedProperties(
	properties: Record<string, unknown>,
	tipo: string,
): Record<string, unknown> {
	if ('map_sources' in properties) {
		properties.map_sources = mapSourcePickerEntries(parseMapSourceDefaults(properties).defaults);
	}
	if (!('api_config' in properties)) return properties;
	const published = publishApiConfig(properties.api_config, { sectionTipo: tipo });
	if (published === null) {
		// Rebuilt without the key — an `undefined` value would still answer true
		// to `'api_config' in properties`, which is the shape the gates read.
		const { api_config: _refused, ...withoutBinding } = properties;
		return withoutBinding;
	}
	properties.api_config = published;
	return properties;
}

export function resolveEmittedPropertiesAndCss(input: {
	model: string;
	mode: string;
	tipo: string;
	ownProperties: unknown;
	/** The section_list child's properties; null = NO child (fetched only for (section|portal)+list). */
	sectionListChildProperties: unknown | null;
	/** The section node's properties (override source); fetched only for component_* models. */
	sectionProperties: unknown | null;
}): { properties: Record<string, unknown>; css: unknown } {
	const { model, mode, tipo } = input;

	// PHP :1801-1826 — source swap / remove_edit_css.
	let removeEditCss = false;
	let source: unknown = input.ownProperties;
	if ((model === 'section' || model === 'component_portal') && mode === 'list') {
		if (input.sectionListChildProperties !== null) {
			source = input.sectionListChildProperties;
		} else {
			removeEditCss = true;
		}
	} else if (!isAreaModel(model)) {
		// Areas are exempt (WC-2026-11-07-area-css-list-mode): an area has ONE
		// render (client render_area.list === edit) and the menu opens it in
		// 'list', so the strip made every area css dead.
		removeEditCss = true;
	}

	// Deep-clone (PHP SEC-023): the sources come from the resolver cache and the
	// emitted objects get mutated by stamp-time callers. The destructure IS the
	// css lift (PHP :1829) + the unconditional properties strip (:1834). The
	// :1830 list-mode null-out folds into resolveCssModeKeys — applied LAST so
	// the strip cannot swallow a css.list opt-in or the :1840 override.
	const { css: liftedCss, ...rawProperties } = (
		source !== null && source !== undefined ? structuredClone(source) : {}
	) as Record<string, unknown>;
	const properties = sanitizeEmittedProperties(rawProperties, tipo);
	let css: unknown = liftedCss ?? null;

	// PHP :1840-1846 — the section-node css override for components. An override
	// is intentional per-element styling in WHATEVER mode the section author
	// scoped it for: the list strip does not apply to it (PHP replaces the
	// already-nulled css).
	let overridden = false;
	if (model.startsWith('component_')) {
		const sectionCss = (input.sectionProperties as { css?: unknown } | null)?.css;
		const override =
			sectionCss !== null && typeof sectionCss === 'object' && !Array.isArray(sectionCss)
				? (sectionCss as Record<string, unknown>)[tipo]
				: undefined;
		if (override !== null && override !== undefined) {
			css = structuredClone(override);
			overridden = true;
		}
	}

	return { properties, css: resolveCssModeKeys(css, mode, removeEditCss && !overridden) };
}

/**
 * Mode-scope a winning css object (WC-016) + the PHP :1830 list strip. A BARE
 * css object (no reserved keys — every css in current installs) follows PHP
 * verbatim: emitted as-is in edit/search/tm/…, nulled in list when the element
 * is not a list-css carrier (removeEditCss). The reserved keys `list`/`search`
 * override the bare set for their mode (`css.list` opts a component into
 * list-mode css despite the strip) and are never emitted inside another mode's
 * css. An object whose bare set is emptied by the reserved-key removal emits
 * null, not `{}`.
 */
function resolveCssModeKeys(css: unknown, mode: string, removeEditCss: boolean): unknown {
	if (css === null || typeof css !== 'object' || Array.isArray(css)) {
		// Non-object css: the plain PHP rule (:1830).
		return removeEditCss && mode === 'list' ? null : css;
	}
	const cssObject = css as Record<string, unknown>;
	const hasReservedKeys = 'list' in cssObject || 'search' in cssObject;
	if (!hasReservedKeys) {
		// PHP-era bare object: byte-identical pass-through (`{}` stays `{}`).
		return removeEditCss && mode === 'list' ? null : cssObject;
	}
	const { list, search, ...base } = cssObject;
	const baseOrNull = Object.keys(base).length > 0 ? base : null;
	if (mode === 'list') return list ?? (removeEditCss ? null : baseOrNull);
	if (mode === 'search') return search ?? baseOrNull;
	return baseOrNull;
}

/** Label lookup (dd_ontology.term), re-exported for the request_config ddo
 * enrichment (PHP enrich_ddo_label). Canonical home: ontology/labels.ts. */
export const contextLabelOf = labelByTipo;

/**
 * Build one stamped context entry (PHP build_structure_context): clone the
 * cached core, deep-clone properties, stamp the per-call variant fields.
 */
/**
 * The columns_map feed for a stamped entry: the caller's properties override
 * when given, else the element's OWN (pre-Site-B) properties — see
 * ownConfigProperties for why the swapped ones must NOT be used. Extracted
 * from buildStructureContext to keep its cyclomatic count under the ratchet.
 */
async function resolveEntryColumnsMap(
	tipo: string,
	propertiesOverride: JudgedConfig | undefined,
	ownConfigProperties: unknown,
	mode: string,
): Promise<unknown[]> {
	const { getElementColumnsMap } = await import('../relations/request_config/build.ts');
	const feed = propertiesOverride !== undefined ? propertiesOverride : ownConfigProperties;
	return (await getElementColumnsMap(tipo, feed, mode)) ?? [];
}

/**
 * Search mode: stamp the parent grouper's term as
 * `config.parent_grouper_label`, so the search panel can say WHICH "Id" /
 * "Name" a field is when several groupers carry one (the client renders it as
 * the `[Identification]` suffix — ui.js label_info). PHP
 * class.common.php:1700-1707 stamps it on a CLONE of config (the core config
 * is shared with the cache entry); `entry` is already per-call here. Extracted
 * from buildStructureContext to keep its cyclomatic count under the ratchet.
 */
async function stampSearchParentGrouperLabel(
	entry: StructureContextEntry,
	mode: string,
): Promise<void> {
	if (mode !== 'search' || !entry.parent_grouper) return;
	entry.config = {
		...(entry.config ?? {}),
		parent_grouper_label: await labelByTipo(entry.parent_grouper),
	};
}

/** The section an element's request_config resolves against (see `configSectionTipo`). */
function requestConfigSectionTipo(options: {
	sectionTipo: string;
	configSectionTipo?: string;
}): string {
	return options.configSectionTipo ?? options.sectionTipo;
}

/**
 * The entry's `lang` when no `langOverride` applies. PHP get_lang():
 * non-translatable elements resolve to lg-nolan, not the request lang
 * (sections, relation components, …). AREAS are the exception — their
 * instances are constructed with the request lang and no nolan forcing applies
 * (that forcing lives in component instantiation), verified differentially
 * across every area model. A TRANSLITERABLE component (with_lang_versions /
 * component_iri) keeps an EXPLICITLY requested lang and is lg-nolan otherwise —
 * the one instance-lang rule, resolver.ts elementLang (the client copies this
 * lang into the instance: instances.js / section_record.js).
 */
async function entryLang(
	options: { tipo: string; lang: string; requestedLang?: string | null },
	core: { translatable: boolean; model: string },
): Promise<string> {
	if (core.translatable || isAreaModel(core.model)) return options.lang;
	if (!core.model.startsWith('component_')) return 'lg-nolan';
	return elementLang(options.tipo, core.model, {
		requested: options.requestedLang ?? null,
		ambient: options.lang,
	});
}

/**
 * Why a context door builds an element's request_config from its OWN
 * definition instead of from an emission node — the CLOSED list of opt-outs
 * (census: test/unit/structure_context_own_census.test.ts — a new `own` call
 * site, or a reason not listed here, fails it). Every other door hands the node
 * the data path resolved (ContextConfigSource 'emission'), so data and context
 * are two projections of one config (PHP's one request_config object per
 * element instance).
 */
export const OWN_CONTEXT_REASONS = {
	'section-root':
		'the READ TARGET section itself when the client sent NO show for it (or a Time Machine dd15 read, whose client columns the dd15 floor judges, never stage 1): the root map, never an element under a caller — a client show builds it from stage 1 (ContextConfigSource stage1)',
	'component-sourced-root':
		"a COMPONENT-sourced rows read (service_autocomplete picker, input_text find_equal probe): the caller component's own entry stands as the read root; its client show reaches the rows through each target section's stage 1 and the entry's show map through the caller-show narrowing",
	'area-or-menu': 'an area / menu / start element: no caller, no data emission',
	'non-component-element':
		'a grouper / button / section_tab in a column map: emits no data, carries no request_config of its own',
	'element-context-request':
		'get_element_context: ONE element built in isolation for the client (no read, no caller)',
	'search-panel-element': 'the search-filter panel: simple contexts of a section map, no data',
	'iri-label-dataframe':
		'component_iri dd560 when the read emitted NO frame item (search mode): a synthetic system frame with no data item to derive from — an emitted frame builds from its node',
	'tm-column-without-cell':
		'a Time Machine dd15 column no row emitted (an empty page): flat by design, no caller children',
	'one-level-expansion':
		'a one-level expansion node (related_list / filter): its emptied slots are a data device, the context keeps the own config',
	'item-mode-restamped':
		'an item whose mode was re-stamped after emission (related_list cells): the node was resolved in another mode',
	'item-without-node':
		'an emitted item no element node bound (defensive: logged; every emitter binds today)',
	'unit-test': 'a unit gate building one context in isolation (test/ only — never in src/)',
} as const;

/** One OWN_CONTEXT_REASONS key. */
export type OwnContextReason = keyof typeof OWN_CONTEXT_REASONS;

/**
 * Where an element context's request_config comes from — a REQUIRED choice at
 * every call (buildStructureContext `configFrom`):
 *  - `emission`: the element NODE the data path resolved (relations/
 *    element_node.ts resolveElement): its effective config IS the context's
 *    request_config (caller children injected per engine and slot, stage 1,
 *    the governing limit on sqo.limit), and the governing ddo's view /
 *    parent_grouper / properties come from it too;
 *  - `stage1`: a section READ TARGET's stage-1 config (PHP
 *    build_request_config_from_rqo — the client's consolidated show / search
 *    maps and validated sqo), the same build the data half read its columns
 *    from (section/read.ts stageOneSectionMap);
 *  - `own`: the element's own definition (request_config/own_config.ts), for
 *    the closed list of doors where no node exists (OWN_CONTEXT_REASONS).
 */
export type ContextConfigSource =
	| { readonly source: 'emission'; readonly node: ElementNode }
	| { readonly source: 'stage1'; readonly config: readonly RqoRequestConfigItem[] }
	| { readonly source: 'own'; readonly reason: OwnContextReason };

/**
 * The governing ddo's per-occurrence `view` / `parent_grouper` onto a fresh
 * entry (PHP get_subdatum :2758-2770 + get_view): the caller-passed `view`
 * wins, then the node's governing view; a governing `parent_grouper` replaces
 * the structural one. Its `properties` are NOT merged here — they go through
 * the Site-A emission like any instance properties (governingOwnProperties).
 */
function applyGoverningFields(
	entry: StructureContextEntry,
	configFrom: ContextConfigSource,
	callerView: string | null | undefined,
): void {
	if (configFrom.source !== 'emission') return;
	const { node } = configFrom;
	if ((callerView === undefined || callerView === null) && node.view !== null) {
		entry.view = node.view;
	}
	if (node.parent_grouper !== null) entry.parent_grouper = node.parent_grouper;
}

/**
 * The element's own properties with the governing ddo's `properties` merged
 * key by key over them, or undefined when the node governs none. PHP
 * get_subdatum (:2762-2769) set_properties()es the merge onto the instance
 * BEFORE get_json, so build_structure_context_core (:1790-1835) runs on it:
 * a governing `css` is lifted into the context `css` (null in list for a non
 * list-css carrier) and never ships inside `properties`, and a section /
 * component_portal in list swaps to its section_list child's properties
 * (dropping the merged keys). The CONTEXT properties only — the request_config
 * was built before the merge (PHP), so the config never sees them.
 *
 *   own {css:{…edit}}, governing {css:{".x":{…}}, label_mode: 'mini'}, edit
 *     → properties {label_mode: 'mini'}, css {".x":{…}}
 */
function governingOwnProperties(
	configFrom: ContextConfigSource,
	ownProperties: unknown,
): Record<string, unknown> | undefined {
	if (configFrom.source !== 'emission' || configFrom.node.properties === null) return undefined;
	return {
		...((ownProperties as Record<string, unknown> | null | undefined) ?? {}),
		...structuredClone(configFrom.node.properties),
	};
}

/**
 * The governing ddo's `properties.view` / `properties.children_view` onto the
 * entry (PHP get_view :4464-4494 / get_children_view :4572-4583 read the
 * MERGED instance properties get_subdatum set_properties()ed): view =
 * caller-passed → the ddo's own `view` → the list-mode section_list child's
 * view → the merged properties.view; children_view = caller-passed → the
 * merged properties.children_view. Only a key the GOVERNING properties carry
 * moves (else the merge equals the element's own and the stamp stands, so the
 * merged value of a moved key IS the governing one).
 *
 *   governing {properties: {view: 'mini'}}, edit → view 'mini'
 */
function applyGovernedViews(
	entry: StructureContextEntry,
	options: {
		readonly view?: string | null;
		readonly childrenView?: string | null;
		readonly configFrom: ContextConfigSource;
	},
	sectionListChildView: string | null,
): void {
	if (options.configFrom.source !== 'emission') return;
	const { node } = options.configFrom;
	const view = governedView(node, options.view ?? null, sectionListChildView);
	if (view !== null) entry.view = view;
	const childrenView = node.properties?.children_view;
	if (typeof childrenView === 'string') {
		entry.children_view = options.childrenView ?? childrenView;
	}
}

/** applyGovernedViews' view: null when the governing properties declare none (the stamp stands). */
function governedView(
	node: ElementNode,
	callerView: string | null,
	sectionListChildView: string | null,
): string | null {
	const declared = node.properties?.view;
	if (typeof declared !== 'string') return null;
	return callerView ?? node.view ?? sectionListChildView ?? declared;
}

/**
 * Re-run the Site-A emission table (resolveEmittedPropertiesAndCss) on
 * REPLACED instance properties — the rqo override (PHP dd_core_api
 * set_properties :2305-2308) or the governing merge (governingOwnProperties):
 * the emitted properties (css stripped), the top-level css and the
 * section_list swap all follow the replacement, exactly as PHP's context build
 * runs on the replaced properties.
 */
async function reemitReplacedProperties(
	entry: StructureContextEntry,
	model: string,
	options: { readonly tipo: string; readonly sectionTipo: string; readonly mode: string },
	replaced: Record<string, unknown>,
): Promise<void> {
	const emitted = resolveEmittedPropertiesAndCss({
		model,
		mode: options.mode,
		tipo: options.tipo,
		ownProperties: replaced,
		sectionListChildProperties: await siteASwapProperties(model, options.tipo, options.mode),
		sectionProperties: await componentSectionProperties(model, options.sectionTipo),
	});
	entry.properties = emitted.properties;
	entry.css = emitted.css;
}

/**
 * The section_list child's properties Site A swaps to (PHP :1806 — a section /
 * component_portal in list mode with such a child; a config-less child still
 * counts, as `{}`), else null.
 */
async function siteASwapProperties(
	model: string,
	tipo: string,
	mode: string,
): Promise<unknown | null> {
	if ((model !== 'section' && model !== 'component_portal') || mode !== 'list') return null;
	const { findSectionListChild } = await import('../relations/request_config/build.ts');
	const childTipo = await findSectionListChild(tipo);
	if (childTipo === null) return null;
	return (await getNode(childTipo))?.properties ?? {};
}

/** A component's section-node properties (the Site-A css override source), else null. */
async function componentSectionProperties(model: string, sectionTipo: string): Promise<unknown> {
	if (!model.startsWith('component_')) return null;
	return (await getNode(sectionTipo))?.properties ?? null;
}

/**
 * Whether a node carries a config the element's own definition would not
 * (a caller-only config, or stage 1's client config): such an element gets a
 * request_config even when its model would not declare one on its own — the
 * context must say what its data resolved.
 */
function carriesNodeConfig(configFrom: ContextConfigSource): boolean {
	return (
		configFrom.source === 'emission' &&
		configFrom.node.configSource !== 'own' &&
		configFrom.node.effectiveConfig.length > 0
	);
}

/**
 * The entry's request_config: the NODE's effective config (a fresh clone — the
 * entry is mutated downstream: the get_data pagination sync, the tool stamps),
 * or, for an `own` door, THE one base own-config resolver
 * (relations/request_config/own_config.ts — the same function the data path
 * resolves through, so the two cannot build it differently).
 */
async function contextRequestConfig(
	options: {
		tipo: string;
		sectionTipo: string;
		configSectionTipo?: string;
		mode: string;
		lang: string;
		propertiesOverride?: JudgedConfig;
		configFrom: ContextConfigSource;
	},
	model: string,
): Promise<ParsedRequestConfigItem[]> {
	if (options.configFrom.source === 'emission') {
		return structuredClone(
			options.configFrom.node.effectiveConfig,
		) as unknown as ParsedRequestConfigItem[];
	}
	if (options.configFrom.source === 'stage1') {
		return structuredClone(options.configFrom.config) as unknown as ParsedRequestConfigItem[];
	}
	const { resolveOwnRequestConfig } = await import('../relations/request_config/own_config.ts');
	return resolveOwnRequestConfig({
		tipo: options.tipo,
		sectionTipo: requestConfigSectionTipo(options),
		mode: options.mode,
		model,
		lang: options.lang,
		// undefined = no override (own_config.ts basePropertiesOf tests it).
		propertiesOverride: options.propertiesOverride,
	});
}

/**
 * The cached, user-independent core of an element's context (the object every
 * entry is stamped from). Exported for the generation-guard gate
 * (test/unit/ontology_generation_guard_native.test.ts): the identity of the
 * returned object tells a memoized core from a rebuilt one.
 */
export const buildStructureContextCore = buildCore;

export async function buildStructureContext(options: {
	tipo: string;
	sectionTipo: string;
	mode: string;
	lang: string;
	permissions: number;
	/** Context parent (ddo/session resolution deferred — caller supplies). */
	parent?: string | null;
	/** View injected from the ddo_map (top precedence, PHP get_view). */
	view?: string | null;
	/**
	 * children_view injected from the ddo_map (top precedence, PHP
	 * get_children_view :5289 — the `isset($this->children_view)` branch, set
	 * when the ddo_map carries one).
	 */
	childrenView?: string | null;
	/**
	 * Where the request_config comes from (ContextConfigSource) — REQUIRED, so
	 * no door can silently rebuild an element's config apart from its data.
	 * The retired `rqoChildrenDdos` narrowing (show slot only, re-processed
	 * ddos, a capability-negotiated item pick that could throw) is gone: caller
	 * children reach the context through the node's effective config
	 * (request_config/caller_injection.ts — every slot, per engine).
	 */
	configFrom: ContextConfigSource;
	/**
	 * Whether to stamp the resolved request_config onto the entry (PHP
	 * add_request_config). The `start` action builds contexts WITHOUT it —
	 * the config stays only in properties.source. Default true.
	 */
	addRequestConfig?: boolean;
	/**
	 * Stamp this lang VERBATIM, skipping the nolan-forcing rule. The PHP
	 * `start` path instantiates its page elements with DEDALO_DATA_LANG and
	 * never nolan-forces them (differentially verified: the start section and
	 * menu contexts carry lg-spa) — the client's element instances INHERIT
	 * this lang and thread it into every component read/save, so getting it
	 * wrong makes the whole edit form operate in lg-nolan.
	 */
	langOverride?: string;
	/**
	 * The lang the caller EXPLICITLY asked this element to run in — a
	 * component read's own `source.lang`, a ddo's declared `lang`, an
	 * element-context request's `source.lang` — as opposed to `lang`, which may
	 * be the ambient page data lang a section/portal read carries for its
	 * children. A TRANSLITERABLE component (with_lang_versions, component_iri)
	 * keeps only this one and otherwise stamps its lg-nolan base (the one rule,
	 * ontology/resolver.ts elementLang): the tool_lang target instance must run
	 * in lg-spa, the normal edit form in lg-nolan. Ignored by translatable
	 * elements (they take `lang`) and by every other one (nolan-forced).
	 */
	requestedLang?: string | null;
	/**
	 * The requesting principal. When supplied, the section button context uses
	 * the real per-button ACL (get_permissions(sectionTipo, buttonTipo)) instead
	 * of the caller-level permission cap (SECTION_SPEC §9). Optional so the
	 * legacy admin-path callers stay behavior-identical until threaded (Phase B).
	 */
	principal?: Principal;
	/**
	 * The PARENT-PORTAL of a SUBDATUM ddo (a component surfaced inside a portal
	 * cell). When set and its section differs from this ddo's, the order `path`
	 * is prepended with the parent-portal step so a column sort join starts at
	 * the listed section (PHP get_order_path from_component/from_section). Unset
	 * for top-level section columns (their parent is the section, not a portal).
	 */
	orderPathFrom?: { componentTipo: string; sectionTipo: string };
	/**
	 * RQO source.properties override (PHP dd_core_api read :2305-2308,
	 * `$element->set_properties`): the client ships a TOOL ddo_map entry's
	 * declared properties with its component reads (create_source) and PHP
	 * REPLACES the element's ontology properties before emitting context —
	 * the properties echo, css, view and request_config ALL derive from the
	 * override (epigraphy coins portal: the override's sqo_config.limit 1
	 * beats the ontology's 9). Applied at STAMP time only; the cached core
	 * is never touched. Threaded by the get_data context build. Only the
	 * client-config door's output is accepted (request_config/client_config.ts,
	 * owner ruling D1): a raw `source.properties` does not type-check.
	 */
	propertiesOverride?: JudgedConfig;
	/**
	 * TEMPORAL instance (WC-059/WC-079): suppress the component TOOLBAR. Every
	 * tool on that strip acts on a RECORD — time machine history, propagate this
	 * value across a search result set, per-language editing of a stored datum —
	 * and a temporal clone addresses no record, so each one is either inert or
	 * actively wrong on it. PHP shipped the strip here too; this is a deliberate
	 * TS divergence, and a small one: the client renders from `self.tools || []`
	 * (ui.add_tools), so an empty array needs no client change.
	 */
	isTemporal?: boolean;
	/**
	 * The section the element's request_config resolves against, when it is NOT
	 * `sectionTipo`: a HOST section listing another section's component (the
	 * Time Machine dd15 lists a record's components as its columns). The entry
	 * still binds to `sectionTipo`; only 'self', `field_value` and the other
	 * owner-derived sources move. Default `sectionTipo`. Data-side twin:
	 * `concepts/emit_row.ts` (`config_owner`).
	 */
	configSectionTipo?: string;
}): Promise<StructureContextEntry | null> {
	const core = await buildCore(
		options.tipo,
		options.sectionTipo,
		structureCoreModeOf(options.mode),
	);
	if (core === null) return null;

	// CONSULTATION-ONLY CAP (single chokepoint for client editability): every
	// element emitted for a read-only section (Activity dd542, Time Machine dd15,
	// …) is capped at read (1), so the client renders EVERY component of that
	// section non-editable (its `disabled_component` path fires at permission < 2)
	// and never surfaces admin-only affordances (perm >= 3 gate below). This is
	// what actually makes the section read-only in the UI — the coarse per-request
	// stamp in section/read.ts and read_tm.ts hands 3 to admins. Mirrors PHP
	// section::get_section_permissions:1929 (the value the PHP client receives).
	// ONT-TLD CAP, same chokepoint, same reason. `ontology7` on an ontology node
	// section (`<tld>0`) is DERIVED from the section it sits in — `actv0` can only
	// ever hold `actv` — so there is nothing for an administrator to decide, and
	// every other value they could type loses the record: a different tld files it
	// under another namespace, an empty one makes it unparseable and invisible in
	// the ontology tree. Capped at read so component_input_text renders a static
	// `div.content_value.read_only` (that model honours `permissions === 1`, and
	// NOT `properties.show_interface.read_only`).
	//
	// It has to be HERE, not in resolveComponentContextPermission: that one
	// computes only the MAIN element's level for the get_data door, while a
	// section's component elements are stamped in section/read.ts's subdatum loop
	// via getPermissions + inheritSubdatumPermission, which never consults it. The
	// edit form is built from the latter, so a rule stated only there would leave
	// the field editable in the one place it is actually shown.
	//
	// DISPLAY only: the save door computes its own level, so the write half lives
	// in section/record/save_component.ts (ontologyTldRefusal) and covers the
	// import/API/MCP doors that never render a form.
	// The ALIAS hop matters here: `core.tipo` stays the alias's own by design
	// (WC-020) while saveComponentData resolves it to the DATA tipo before the
	// ONT-TLD refusal runs. Comparing the raw tipo made the two disagree — an
	// alias onto ontology7 rendered an editable input whose every save was
	// refused. The cap must ask the same question the writer asks.
	const dataTipo = await resolveDataTipo(options.tipo);
	const ontologyTldCapped =
		options.permissions > 1 &&
		dataTipo === ONTOLOGY_TLD &&
		requiredOntologyTld(options.sectionTipo) !== null;
	const permissions =
		options.permissions > 1 && isConsultationOnlySection(options.sectionTipo)
			? 1
			: ontologyTldCapped
				? 1
				: options.permissions;

	// Clone-before-stamp: shallow clone + deep-cloned properties (PHP :1644/:1653).
	// The Site-B config feed + structural view are INTERNAL — destructured out
	// so the spread cannot leak them onto the wire entry.
	const {
		configSourceProperties,
		ownConfigProperties,
		structuralView,
		sectionListChildView,
		...coreFields
	} = core;
	// the core is cached by mode CLASS (structureCoreModeOf): the wire carries the
	// caller's own mode, in the core's key position
	coreFields.mode = options.mode;
	const entry: StructureContextEntry = {
		...coreFields,
		// Wire markers (PHP dd_object): the client keys its wrapper CSS classes
		// and behavior on `type` (wrapper_component/wrapper_section/…).
		typo: 'ddo',
		type: elementTypeOf(core.model),
		properties: structuredClone(core.properties),
		permissions,
		parent: options.parent ?? options.sectionTipo, // PHP structure fallback (:2186)
		lang: options.langOverride ?? (await entryLang(options, core)),
		// PHP get_view (:4464): ddo_map-injected view → structural view (list-mode
		// section_list child preference, then the element's OWN properties.view —
		// NOT the Site-A swapped object's) → model default.
		view: options.view ?? structuralView ?? resolveDefaultView(core.model, core.legacy_model),
		// PHP get_children_view (:5286): ddo_map-injected → the element's OWN
		// properties.children_view → the relation-family legacy default. Without
		// it the client falls back to the parent's own view and a relation cell
		// renders as a column grid instead of a `fields_separator`-joined phrase.
		children_view:
			options.childrenView ??
			(typeof (core.properties as { children_view?: unknown }).children_view === 'string'
				? (core.properties as { children_view: string }).children_view
				: null) ??
			resolveDefaultChildrenView(core.model, core.legacy_model),
	};
	applyGoverningFields(entry, options.configFrom, options.view);

	// RQO properties override (PHP $element->set_properties, dd_core_api read
	// :2305-2308): re-run the Site-A emission table with the OVERRIDE as the
	// element's own properties — the emitted properties echo (css stripped),
	// the top-level css and the view all follow the override, exactly as PHP's
	// context build runs on the replaced properties.
	if (options.propertiesOverride !== undefined) {
		const override = structuredClone(options.propertiesOverride) as Record<string, unknown>;
		await reemitReplacedProperties(entry, core.model, options, override);
		// PHP get_view on the REPLACED properties: the ddo-injected view still
		// wins, then the override's own view, then the model default.
		const overrideView = (override as { view?: unknown }).view;
		entry.view =
			options.view ??
			(typeof overrideView === 'string' ? overrideView : null) ??
			resolveDefaultView(core.model, core.legacy_model);
	} else {
		// GOVERNING properties (the node's ddo): the same Site-A emission on the
		// merged instance properties (governingOwnProperties).
		const governed = governingOwnProperties(options.configFrom, ownConfigProperties);
		if (governed !== undefined) {
			await reemitReplacedProperties(entry, core.model, options, governed);
			applyGovernedViews(entry, options, sectionListChildView);
		}
	}

	// `forbidsAddButton` models (relation_related, relation_parent): the json
	// controllers force properties.show_interface.button_add = false, creating
	// show_interface if the ontology omits it (component_relation_related_json.php:77,
	// component_relation_parent_json.php:77). Stamped AFTER the override/governed
	// re-emission so neither an RQO override nor a ddo can re-open it; merged so
	// sibling keys survive. The client suites assert it.
	if (getForbidsAddButton(core.model)) {
		const props = (entry.properties ?? {}) as Record<string, unknown>;
		props.show_interface = {
			...((props.show_interface as Record<string, unknown> | undefined) ?? {}),
			button_add: false,
		};
		entry.properties = props;
	}

	// component_section_id: the FULL json-controller context appends the parent
	// section's display colour (PHP component_section_id_json.php default branch:
	// `$this->context->color = ontology_node::get_color($this->section_tipo)`).
	// ontology_node::get_color reads the SECTION node's properties.color, falling
	// back to '#b9b9b9' grey. view_default_edit_section_id.js injects it as the
	// wrapper background on BOTH idle and .active states (so activation never
	// changes the colour) — without it the client falls to the LESS default grey
	// and the .active state visibly shifts. The 'simple' context
	// (addRequestConfig:false, list/portal callers) omits it, matching PHP.
	if (core.model === 'component_section_id' && options.addRequestConfig !== false) {
		const sectionNode = await getNode(core.section_tipo);
		entry.color = (sectionNode?.properties as { color?: string } | null)?.color ?? '#b9b9b9';
	}

	await stampSearchParentGrouperLabel(entry, options.mode);

	// Section-only context extras (PHP class.common.php :2056-2100) — the
	// section module owns this stamping (matrix_table, relation_list_tipo,
	// buttons, tools, section_map, sqo_session).
	if (core.model === 'section') {
		await stampSectionContext(entry, {
			tipo: options.tipo,
			mode: options.mode,
			permissions,
			properties: core.properties,
			principal: options.principal,
			// PHP's $simple flag (get_structure_context_simple): the start action
			// and the search-filter panel build sections WITHOUT tools/buttons.
			// addRequestConfig:false is this codebase's established marker for it.
			simple: options.addRequestConfig === false,
		});
	}

	// Component/area/menu tools (PHP common::get_tools): components get the
	// 'all_components' catch-all + affected_models/tipos + requirement_translatable
	// (gated by the component's translatable flag); areas match via
	// affected_models('area') or an affected_tipos entry (e.g.
	// tool_ontology_parser → dd5). getElementTools applies the per-user
	// user_tools membership filter itself (PHP get_tools iterates
	// get_user_tools), so a tool the actor's profile denies never gets here.
	//
	// THE GATE IS **MODE**, NEVER PERMISSIONS (PHP build_structure_context
	// :1865): a component gets its toolbar in every mode EXCEPT list; a
	// section/area gets one in list too. `common::get_tools()` (:4023) holds no
	// permission check whatsoever — authorization is the per-user user_tools
	// list it iterates, not the element's level. A `permissions >= 3` gate here
	// would mean SUPERUSER-ONLY, because only userId -1 reaches 3 (the profile
	// matrix tops out at 2, global admins included), and it would silently
	// empty every toolbar for every real user — the tool_user_admin avatar
	// (dd522, uploaded FROM its toolbar) is the visible casualty. The frozen
	// oracle refutes such a gate outright: PHP shipped tools at permissions 2
	// (sqo_differential dd560 dataframe/edit) and at 1 (tm_component_history
	// dd452/tm), and never for a component in list mode.
	//
	// The MENU is the third stamping site and takes NO gate at all: PHP
	// overrides the builder in class.menu.php (menu::get_structure_context :461)
	// and always populates tools, so the list-mode exclusion above must not
	// reach it (readMenu renders at mode 'list'). Its one ontology-bound tool is
	// tool_user_admin (dd1324 affected_tipos = ['dd85'], always_active), which
	// the client opens from context.tools when the user clicks their name in the
	// header (menu.js open_tool_user_admin_handler) — an empty array makes that
	// link inert.
	//
	// The other half of PHP's condition is `$simple===false`: the start action
	// and the search-filter panel build their elements through
	// get_structure_context_simple, which skips tools entirely (the frozen start
	// fixture ships `tools: []` on its section context). addRequestConfig:false
	// is this codebase's marker for that simple build — but it does NOT apply to
	// the menu, which PHP start builds with the FULL override
	// (dd_core_api.php:379 `$menu->get_structure_context()`).
	//
	// Gated by test/unit/component_tools_stamp.test.ts + test/unit/menu_tools.test.ts.
	const isComponentModel = core.model.startsWith('component_');
	const isAreaElement = isAreaModel(core.model);
	const isMenuModel = core.model === 'menu';
	const simple = options.addRequestConfig === false;
	// A TEMPORAL clone gets NO toolbar (WC-079): every tool on the strip acts on a
	// record and this element addresses none. Same shape as the list-mode
	// exclusion above — a MODE-like gate, never a permissions one.
	const isTemporalElement = options.isTemporal === true;
	if (
		isMenuModel ||
		(!simple &&
			!isTemporalElement &&
			(isAreaElement || (isComponentModel && options.mode !== 'list')))
	) {
		const { getElementTools } = await import('../tools/registry.ts');
		// The tool APPLIES gate reads the EFFECTIVE properties (an rqo override
		// replaces the ontology's, PHP set_properties before get_tools).
		const toolConfigBag =
			(
				(options.propertiesOverride ?? core.properties) as {
					tool_config?: Record<string, unknown>;
				} | null
			)?.tool_config ?? {};
		const toolConfigKeys = Object.keys(toolConfigBag);
		const elementTools = await getElementTools({
			model: core.model,
			tipo: options.tipo,
			sectionTipo: options.sectionTipo,
			mode: options.mode,
			isComponent: isComponentModel,
			translatable: isComponentModel ? core.translatable : false,
			toolConfigKeys,
		});
		// PHP get_tools stamping (class.common.php:1868-1916) through the ONE
		// element stamp: the `properties.mode` filter, then each tool's config
		// (ontology tool_config, the Tools-configuration / register override
		// ddo_map, 'self' resolved, entries enriched — stampElementToolConfigs,
		// T1-43 / T2-O11-1).
		const { stampElementToolConfigs } = await import('../tools/section_tool_context.ts');
		entry.tools = await stampElementToolConfigs(entry, elementTools.tools, toolConfigBag, {
			tipo: options.tipo,
			sectionTipo: options.sectionTipo,
			mode: options.mode,
		});
	}

	// request_config (spec §3.6): explicit from the Site-B SOURCE properties (with
	// the LIST-mode section_list substitution) or the implicit relation_nodes
	// fallback — only for elements that declare/inherit a config (relation
	// components, sections). NOT the emitted properties: PHP feeds the config
	// build from resolve_source_properties output, independent of the css block.
	// An rqo properties override replaces the feed (PHP set_properties runs
	// BEFORE the context build, so Site B resolves over the override).
	const { resolveSourceProperties } = await import('../relations/request_config/own_config.ts');
	const effectiveConfigSource =
		options.propertiesOverride !== undefined
			? structuredClone(
					await resolveSourceProperties(
						options.tipo,
						options.mode,
						core.model,
						options.propertiesOverride,
					),
				)
			: configSourceProperties;
	const hasOwnExplicitConfig = Array.isArray(
		(effectiveConfigSource as { source?: { request_config?: unknown } } | null)?.source
			?.request_config,
	);
	if (options.addRequestConfig === false) {
		// PHP omits the key entirely when add_request_config=false (start) — the
		// entry simply never gets a request_config property.
	} else if (
		hasOwnExplicitConfig ||
		carriesNodeConfig(options.configFrom) ||
		core.model === 'section' ||
		// The WHOLE relation family declares/inherits a config: implicit no-source
		// components (select/radio graph walks) included — PHP stamps
		// request_config for them all (corpus gate: numisdata967/1562/55).
		getColumnNameByModel(core.model ?? '') === 'relation'
	) {
		// Sections without their own explicit config STILL get a request_config: the
		// LIST-mode section_list child substitution / implicit relation_nodes fallback
		// (PHP resolve_source_properties). The client derives its list-table
		// COLUMNS from this show.ddo_map (common.js get_columns_map), so a
		// section entry without it renders an Id-only table.
		const parsedConfig = await contextRequestConfig(options, core.model);
		// A relation column in a picker's search map is searched through what it
		// DISPLAYS: its display ddos are written under it in the item's own
		// `search_paths` key, so the client mints explicit deep filter paths
		// instead of sending a word to a locator column; show/search/choose stay
		// untouched (WC-2026-10-01-relation-search-display-paths).
		const { withSearchDisplayPaths } = await import(
			'../relations/request_config/search_display_paths.ts'
		);
		entry.request_config = await withSearchDisplayPaths(parsedConfig, options.tipo, core.model);

		// columns_map exposure (PHP :1679): the base ontology value (section_list
		// child in list mode) when a request_config exists, [] fallback. The
		// client completes the final grid columns in JS (common.js get_columns_map).
		// (!) The feed is the element's OWN properties, NOT the Site-B swap:
		// PHP get_columns_map (:4339) reads $this->get_properties() and resolves
		// the section_list child itself for list/tm. Handing it the swapped
		// properties leaked a section_list_thesaurus columns_map into
		// list_thesaurus mode — see ownConfigProperties.
		if (parsedConfig.length > 0) {
			entry.columns_map = await resolveEntryColumnsMap(
				options.tipo,
				options.propertiesOverride,
				ownConfigProperties,
				options.mode,
			);
		}
	}

	// component_iri: PHP class.component_iri::get_properties (:252) ALWAYS injects a
	// label-dataframe slot into source.request_config (dd560 =
	// DEDALO_COMPONENT_IRI_LABEL_DATAFRAME). The human-readable title is stored in the
	// paired dataframe, and the client list/text view (view_text_list_iri.js:114-121)
	// resolves it through get_dataframe, which reads
	// self.context.request_config[0].show.ddo_map for a component_dataframe ddo. The iri
	// ontology carries no request_config of its own, so synthesize the slot here (a
	// verbatim mirror of the PHP injection) — without it get_dataframe returns null and
	// the render crashes on component_dataframe.render() of null.
	if (options.addRequestConfig !== false && core.model === 'component_iri') {
		entry.request_config = [
			{
				sqo: {
					section_tipo: [{ value: [options.sectionTipo], source: 'section' }],
				},
				show: {
					ddo_map: [
						{
							tipo: 'dd560', // DEDALO_COMPONENT_IRI_LABEL_DATAFRAME
							model: 'component_dataframe',
							section_tipo: options.sectionTipo,
							parent: 'self',
							mode: 'edit',
							view: 'line',
							label: 'Title dataframe',
						},
					],
					fields_separator: ' | ',
				},
			},
		];
	}

	// AREA request_config skeleton (PHP get_ar_request_config for an area model):
	// a single 'main' dedalo entry whose sqo.section_tipo carries the area's own
	// ddo, an empty show.ddo_map, and a list sqo_config. The client REQUIRES
	// request_config to be an ARRAY — area.js / area_thesaurus.js /
	// area_maintenance.js call `context.request_config.find(el => el.type==='main')`
	// guarded only on context, so a MISSING request_config throws
	// (undefined.find) and the whole area renders blank. Only when add_rqo is on
	// (read / get_element_context; NOT the `start` path, which omits it).
	if (
		options.addRequestConfig !== false &&
		isAreaModel(core.model) &&
		entry.request_config === undefined
	) {
		const { buildSqoSectionTipoDdos } = await import('../relations/request_config/explicit.ts');
		const areaSectionTipoDdos = await buildSqoSectionTipoDdos([options.tipo]);
		// PHP omits matrix_table on the area ddo (areas have no table);
		// buildSqoSectionTipoDdos always includes it — drop the null to match.
		for (const ddo of areaSectionTipoDdos) {
			if ((ddo as { matrix_table?: unknown }).matrix_table === null) {
				(ddo as { matrix_table?: unknown }).matrix_table = undefined;
			}
		}
		entry.request_config = [
			{
				api_engine: 'dedalo',
				type: 'main',
				sqo: {
					id: null,
					section_tipo: areaSectionTipoDdos,
					mode: null,
					filter: null,
					limit: null,
					offset: null,
					total: null,
					full_count: null,
					group_by: null,
					order: null,
					filter_by_locators: null,
					filter_by_locators_op: null,
					allow_sub_select_by_id: null,
					children_recursive: null,
					remove_distinct: null,
					skip_projects_filter: null,
					parsed: null,
					breakdown: null,
					tables: null,
					select: null,
					generated_time: null,
				},
				show: {
					ddo_map: [],
					sqo_config: { full_count: false, limit: 1, offset: 0, mode: 'list', operator: '$or' },
				},
				search: null,
				choose: null,
				hide: null,
				api_config: null,
			},
		];
		entry.columns_map = [];
	}

	// Media components: the `features` upload/quality descriptor (PHP
	// component_<media>_json default branch). The client reads
	// context.features.quality/allowed_extensions to render the edit view — a
	// missing features object crashes any media section's edit form.
	const { buildUploadFeatures } = await import('../section/media_features.ts');
	const uploadFeatures = buildUploadFeatures(core.model, options.tipo, options.sectionTipo);
	if (uploadFeatures !== null) entry.features = uploadFeatures;

	// component_geolocation: the FULL context carries default_view, EVERY
	// context carries tile_direct (geolocationFeatures, at the end of this file, says why).
	if (core.model === 'component_geolocation') {
		entry.features = geolocationFeatures(entry.properties, options.addRequestConfig !== false);
	}

	// component_text_area: the EDIT-mode context carries the notes/references/
	// av_player feature bag (PHP component_text_area_json.php:145-171, inside
	// `case 'edit'`). The client edit view binds features.av_player.av_insert_tc_code
	// ('F2') to build_tag; without features F2 is inert and the draw/geo
	// layer_selector never opens. Only the FULL context (addRequestConfig!==false)
	// and edit mode build it — the simple/list contexts omit it.
	if (
		core.model === 'component_text_area' &&
		options.mode === 'edit' &&
		options.addRequestConfig !== false
	) {
		const { buildTextAreaFeatures } = await import('../section/text_area_features.ts');
		entry.features = await buildTextAreaFeatures();

		// toolbar_buttons (PHP component_text_area_json.php:36-81): the client
		// edit view appends context.toolbar_buttons to the CKEditor toolbar
		// (view_default_edit_text_area.js:446-455; button_lang is client-always).
		// Property-gated, PHP order (person, note, reference, draw, geo).
		// DELIBERATE divergence (WC-066): button_note gates on
		// properties.tags_notes — the config create_note_tag actually needs —
		// not on tags_persons (the v6 gating quirk), and the list is deduped
		// (PHP could push button_note twice). Identical output on the shipped
		// ontology (rsc36 → ['button_person','button_note']).
		// Per-(tipo,mode), record-independent → cache-safe: stamped on the
		// fresh entry like `features`, never on the cached core.
		const tagProps = entry.properties as {
			tags_persons?: unknown;
			tags_notes?: unknown;
			tags_reference?: unknown;
			tags_draw?: unknown;
		} | null;
		const toolbarButtons: string[] = [];
		if (tagProps?.tags_persons !== undefined && tagProps.tags_persons !== null) {
			toolbarButtons.push('button_person');
		}
		if (tagProps?.tags_notes !== undefined && tagProps.tags_notes !== null) {
			toolbarButtons.push('button_note');
		}
		if (tagProps?.tags_reference !== undefined && tagProps.tags_reference !== null) {
			toolbarButtons.push('reference');
		}
		if (tagProps?.tags_draw !== undefined && tagProps.tags_draw !== null) {
			toolbarButtons.push('button_draw');
		}
		// A related component_geolocation adds the geo tag button (PHP :72-81)
		// and note-taking with it (deduped here).
		const { relatedTipoByModel } = await import('../ontology/resolver.ts');
		if ((await relatedTipoByModel(options.tipo, 'component_geolocation')) !== null) {
			toolbarButtons.push('button_geo');
			if (!toolbarButtons.includes('button_note')) toolbarButtons.push('button_note');
		}
		entry.toolbar_buttons = toolbarButtons;
	}

	// target_sections (PHP component_<relation>_json set_target_sections, e.g.
	// component_check_box_json.php:96-109): the sections this relation links to,
	// [{tipo, label}]. The client's relation edit view iterates
	// context.target_sections for its "go to target section" buttons
	// (show_interface.button_list) — a missing array crashes the edit render.
	if (
		(core.model === 'component_filter' || core.model === 'component_filter_master') &&
		options.addRequestConfig !== false
	) {
		// component_filter's fixed projects target (PHP component_filter_json :100-124).
		// Only the FULL json-controller context carries it — get_structure_context_simple
		// (the search-filter panel, addRequestConfig:false) omits it. The label uses the
		// install DATA lang (PHP DEDALO_DATA_LANG at :120), not the request lang.
		const { termByTipo } = await import('../ontology/labels.ts');
		const { currentDataLang } = await import('./request_lang.ts');
		const projectsTipo = 'dd153'; // DEDALO_SECTION_PROJECTS_TIPO
		entry.target_sections = [
			{ tipo: projectsTipo, label: await termByTipo(projectsTipo, currentDataLang()) },
		];
	} else if (
		getColumnNameByModel(core.model ?? '') === 'relation' &&
		Array.isArray(entry.request_config)
	) {
		// Other relation components: the target sections from the resolved
		// request_config (PHP get_ar_target_section_tipo → the config sqo
		// targets). Per-config dedup lives in extractSqoSectionTipos; across
		// configs PHP CONCATENATES without dedup (get_ar_target_section_ddo,
		// class.component_common.php:3070-77) — mirror it.
		const { extractSqoSectionTipos } = await import('../relations/request_config/explicit.ts');
		const targetTipos: string[] = [];
		for (const item of entry.request_config as Parameters<typeof extractSqoSectionTipos>[0][]) {
			targetTipos.push(...extractSqoSectionTipos(item));
		}
		entry.target_sections = await Promise.all(
			targetTipos.map((tipo) => targetSectionEntry(tipo, core.model, options.principal)),
		);
	}

	// SEARCH TOOLTIP (PHP build_structure_context :2010-2013): a component built
	// in 'search' mode carries the available-operators tooltip the client shows
	// under it (common/js/ui.js build_wrapper_search adds the .hidden_tooltip div
	// ONLY when context.search_options_title is set). Both fields are stamped for
	// EVERY search-mode component — empty-operator models (media/info/inverse/…)
	// emit `[]` and '' so the wire shape matches PHP exactly. The operator LABELS
	// resolve through the UI label dictionary in the APPLICATION lang (PHP
	// label::get_label default), independent of the entry's data lang.
	if (core.model.startsWith('component_') && options.mode === 'search') {
		const { searchOperatorsInfoWire, buildSearchOptionsTitle } = await import(
			'../search/search_operators.ts'
		);
		const { getLabels } = await import('../labels/catalog.ts');
		const labels = await getLabels(currentApplicationLang());
		entry.search_operators_info = searchOperatorsInfoWire(core.model);
		entry.search_options_title = buildSearchOptionsTitle(core.model, labels);
	}

	// ORDER PATH (PHP build_structure_context :1683-1688): a sortable component
	// ddo carries the ORDER-BY descriptor the client's list header turns into an
	// sqo.order. PHP emits get_order_path when the element has a request_config
	// context, else [] (the simple/start contexts, addRequestConfig:false). The
	// client force-disables the sort icon on an empty path, so the [] fallback
	// keeps non-search contexts non-sortable, matching PHP. The STAMPED config is
	// handed down so the portal sort leaf reads the caller-children-NARROWED show
	// map (PHP portal get_order_path consumes the get_subdatum-injected
	// $this->request_config, class.component_portal.php:404), not a rebuild from
	// the element's own ontology properties.
	if (core.model.startsWith('component_') && entry.sortable === true) {
		if (options.addRequestConfig === false) {
			entry.path = [];
		} else {
			const { buildOrderPath } = await import('../search/order_path.ts');
			const stampedConfig = Array.isArray(entry.request_config)
				? (entry.request_config as import('../search/order_path.ts').OrderPathResolvedConfig)
				: undefined;
			entry.path = await buildOrderPath(
				options.tipo,
				options.sectionTipo,
				options.orderPathFrom,
				stampedConfig,
			);
		}
	}

	await stampPostEmission(entry, core.model, options);
	return entry;
}

/**
 * POST-EMISSION STAMPS (T2-SC-1/2/3) — ONE ordered block, run LAST: after every
 * properties source has spoken (the ontology, an RQO override, a governing ddo
 * — the re-emissions above) and the request_config is stamped, so none of them
 * can ship around it. Each stamp reads and writes the EMITTED clone only:
 *   1. the `properties.label` OBJECT override (SC-2);
 *   2. `state_of_component` messages resolved (SC-1, components);
 *   3. shared (matrix_dd) targets close button_edit/button_list for non-root
 *      (SC-3, components with a request_config).
 * Per call, per request lang and per principal — never cached.
 */
async function stampPostEmission(
	entry: StructureContextEntry,
	model: string,
	options: { readonly tipo: string; readonly principal?: Principal },
): Promise<void> {
	const properties = entry.properties as Record<string, unknown> | null | undefined;
	if (properties === null || typeof properties !== 'object') return;
	applyLabelOverride(entry, properties);
	if (!model.startsWith('component_')) return;
	await resolveStateOfComponent(properties, options.tipo);
	await closeSharedTargetButtons(entry, properties, options.principal);
}

/**
 * SC-2 (PHP build_structure_context :1928-1941, v6 identical): an OBJECT
 * `properties.label` — a lang map, `{"lg-spa": "…", "lg-eng": "…"}` — replaces
 * the element's label, resolved through the engine's ONE ontology label chain
 * (ontology/labels.ts resolveLabel: requested lang → declared equivalent →
 * structure lang → first non-empty), not PHP's "requested lang, else first in
 * stored order" (WC-2026-11-22-properties-label-override-chain). A STRING (or an
 * array) never overrides — PHP reads only an object; a map with no non-empty
 * value leaves the ontology label.
 */
function applyLabelOverride(
	entry: StructureContextEntry,
	properties: Record<string, unknown>,
): void {
	const label = properties.label;
	if (label === null || typeof label !== 'object' || Array.isArray(label)) return;
	const resolved = resolveLabel(label, currentApplicationLang());
	if (resolved !== null) entry.label = resolved;
}

/**
 * SC-1 (PHP :1994-2005, v6 :1788-1799): each `state_of_component.<key>.msg` is
 * a UI-label KEY; the wire carries its text in the request's APPLICATION lang,
 * `%s` filled with the term of `target_component` (`component_alternative` →
 * "Alternative field … Use instead: Title"). A msg that is not a label key —
 * or whose text keeps an unfilled `%s` (no target to name) — is REFUSED: the
 * msg is dropped and the defect logged, so no raw key reaches the client (PHP
 * shipped `<i>key</i>`, or the bare key when no target was declared).
 */
async function resolveStateOfComponent(
	properties: Record<string, unknown>,
	tipo: string,
): Promise<void> {
	const state = properties.state_of_component;
	if (state === null || typeof state !== 'object' || Array.isArray(state)) return;
	const lang = currentApplicationLang();
	const { getLabels } = await import('../labels/catalog.ts');
	const labels = await getLabels(lang);
	const resolved: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(state as Record<string, unknown>)) {
		resolved[key] = await resolveStateEntry(
			value,
			labels,
			lang,
			`${tipo} state_of_component.${key}`,
		);
	}
	properties.state_of_component = resolved;
}

/** One state entry with its msg resolved, or without it when it cannot be. */
async function resolveStateEntry(
	value: unknown,
	labels: Readonly<Record<string, string>>,
	lang: string,
	where: string,
): Promise<unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
	const entry = { ...(value as Record<string, unknown>) };
	if (!('msg' in entry)) return entry;
	const text = await stateMessageText(entry.msg, entry.target_component, labels, lang);
	if (text !== null) {
		entry.msg = text;
		return entry;
	}
	console.warn(
		`[structure_context] ${where}.msg ${JSON.stringify(entry.msg)} refused: not a UI label key, or its %s names no target_component (msg not shipped)`,
	);
	const { msg: _refused, ...withoutMsg } = entry;
	return withoutMsg;
}

/** The label text of `msg` with `%s` = the target's term, or null when unresolvable. */
async function stateMessageText(
	msg: unknown,
	targetComponent: unknown,
	labels: Readonly<Record<string, string>>,
	lang: string,
): Promise<string | null> {
	if (typeof msg !== 'string' || !Object.hasOwn(labels, msg)) return null;
	let text = labels[msg] as string;
	if (typeof targetComponent === 'string' && targetComponent !== '') {
		const term = await termByTipo(targetComponent, lang);
		// function replacer: the term is inserted literally (`$&`, `$'` … in an
		// ontology term are not replacement patterns).
		text = text.replace('%s', () => term);
	}
	return text.includes('%s') ? null : text;
}

/**
 * SC-3 (PHP :2033-2054, v6 identical): a component whose request_config targets
 * a SHARED section — one stored in matrix_dd, the yes/no-style lists shared
 * between installations — gets `show_interface.button_edit` and `button_list`
 * forced false for everyone but root: nobody else may open or edit those
 * records. Per call and per principal (no principal = not root, fail closed);
 * stamped after the override/governed re-emission, so neither can re-open it;
 * merged, so sibling keys survive.
 */
async function closeSharedTargetButtons(
	entry: StructureContextEntry,
	properties: Record<string, unknown>,
	principal: Principal | undefined,
): Promise<void> {
	if (!Array.isArray(entry.request_config)) return;
	if ((principal ?? currentPrincipal())?.userId === SUPERUSER_ID) return;
	if (!(await targetsSharedSection(entry.request_config))) return;
	properties.show_interface = {
		...((properties.show_interface as Record<string, unknown> | undefined) ?? {}),
		button_edit: false,
		button_list: false,
	};
}

/** One target of a relation component; the select's "+" is offered on the first one's create level. */
async function targetSectionEntry(tipo: string, model: string, principal: Principal | undefined) {
	const target = { tipo, label: await labelByTipo(tipo) };
	return model === 'component_select'
		? { ...target, permissions_new: await createLevelIn(tipo, principal) }
		: target;
}

/**
 * The reader's level for creating a record in `sectionTipo`: the New-button rule of
 * security/write_door.ts authorizeRecordCreate (the capped section level AND the first
 * button_new at 2 or more), as a level instead of a refusal — 0 when it would refuse, so
 * a "+" is offered iff the save door admits it. Pinned against that door by
 * add_new_element_create_gate_native. No principal in the process = 3, like the sibling
 * stamps of a target section (request_config/explicit.ts).
 */
async function createLevelIn(
	sectionTipo: string,
	principal: Principal | undefined,
): Promise<number> {
	const reader = principal ?? currentPrincipal();
	if (reader === undefined) return 3;
	if ((await getSectionPermissions(reader, sectionTipo)) < 2) return 0;
	const buttonNew = (await sectionButtonRows(sectionTipo)).find(
		(row) => row.model === 'button_new',
	);
	if (buttonNew === undefined) return 0;
	const level = await getPermissions(reader, sectionTipo, buttonNew.tipo);
	return level < 2 ? 0 : level;
}

/** The table of the sections shared between installations (PHP `matrix_table==='matrix_dd'`). */
const SHARED_SECTION_TABLE = 'matrix_dd';

/** Does any request_config item target a section stored in matrix_dd? */
async function targetsSharedSection(requestConfig: unknown[]): Promise<boolean> {
	const { extractSqoSectionTipos } = await import('../relations/request_config/explicit.ts');
	for (const item of requestConfig as ParsedRequestConfigItem[]) {
		for (const target of extractSqoSectionTipos(item)) {
			if ((await findRecordTable(target)) === SHARED_SECTION_TABLE) return true;
		}
	}
	return false;
}

/** PHP common::context_key — dedup identity for merged context arrays. */
export function contextKey(entry: { tipo: string; section_tipo: string; mode: string }): string {
	return `${entry.tipo}_${entry.section_tipo}_${entry.mode}`;
}

/** A number (or numeric string) within [min, max], else null — the client's fn_finite_number agrees. */
function boundedNumber(value: unknown, min: number, max: number): number | null {
	const n =
		typeof value === 'number'
			? value
			: typeof value === 'string' && value.trim() !== ''
				? Number(value)
				: Number.NaN;
	return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

/** The map's opening camera: the instance `properties.default_view`, all-or-nothing, else the config's. */
function resolveMapCamera(propView: { lat?: unknown; lon?: unknown; zoom?: unknown } | undefined): {
	lat: number;
	lon: number;
	zoom: number;
} {
	const lat = boundedNumber(propView?.lat, -90, 90);
	const lon = boundedNumber(propView?.lon, -180, 180);
	const zoom = boundedNumber(propView?.zoom, 0, 22);
	return lat !== null && lon !== null && zoom !== null
		? { lat, lon, zoom }
		: { ...config.geoDefaultView };
}

/**
 * `features` of a component_geolocation context entry. Cache-safe: per-tipo and
 * record-independent, stamped on the FRESH entry, never on the cached core.
 *
 *   - tile_direct (EVERY context): the built-ins this installation's BROWSERS load directly,
 *     because the tile proxy may not relay them without the installation's own identity (no
 *     public origin: geo/tile_proxy/direct_tiles.ts, the ONE rule the route refuses by). Read per
 *     call from the configuration, so a DEDALO_HOST change is seen by the next context. Always
 *     an array (usually empty). The SIMPLE context carries it too: the search panel builds its
 *     components without request config and still draws a map, whose base layer must not ask
 *     the proxy for a tile the route will refuse.
 *   - default_view (FULL context only): the opening CAMERA when the record stores no
 *     coordinate (DEDALO_GEO_DEFAULT_LAT/LON/ZOOM; a view, never data: the
 *     client never seeds current_value from it). Instance `properties.default_view`
 *     ({lat,lon,zoom}) overrides it all-or-nothing; numbers AND numeric strings are accepted
 *     (dd_ontology property JSON quotes numbers routinely), range-checked so a typo cannot open
 *     the map off-planet.
 */
function geolocationFeatures(properties: unknown, full: boolean): Record<string, unknown> {
	const tileDirect = directBuiltinIds();
	if (!full) return { tile_direct: tileDirect };
	const props = properties as
		| { default_view?: { lat?: unknown; lon?: unknown; zoom?: unknown } }
		| undefined;
	return {
		default_view: resolveMapCamera(props?.default_view),
		tile_direct: tileDirect,
	};
}

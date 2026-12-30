/**
 * RELATION CORE — the shared engine of the relation family
 * (RELATIONS_SPEC.md §2/§5): stored-locator paging, per-locator target
 * expansion through the child ddos, nested recursion, dataframe slot
 * emission, the batched EXTERNAL-target prepass (a locator may point at a
 * section whose records live in a third-party service — see
 * prefetchExternalTargets), and the outer-subdatum re-stamp bookkeeping. Every
 * model resolver (relations/models/*) builds its particularity on these. The
 * emission protocol (items array + nested-stamp ledger) is the EXPLICIT
 * per-read EmissionContext (resolve/component_data.ts, S2-29) — no module
 * state.
 *
 * PHP references: component_portal_json.php + common::get_subdatum
 * (class.common.php:2254, child re-stamp :2792-2799), dataframe branch +
 * frame json (trait.dataframe_common.php:395).
 *
 * The code here is the strangler-fig extraction of section/read.ts'
 * expandPortal/emitDataframeItem — semantics unchanged, dispatch inverted:
 * child recursion goes through the `emitDdo` callback (the generic emission
 * path) handed in by the caller, so this module never imports read_rows.
 */

import { config as dedaloConfig } from '../../config/config.ts';
import { configOwnerOf, type EmitRow } from '../concepts/emit_row.ts';
import type { GoverningDdo } from '../concepts/governing_ddo.ts';
import { canonicalizeStoredSectionId, isSectionId } from '../concepts/section_id.ts';
import { dataframeEntryMatches } from '../concepts/subdatum.ts';
import type { MatrixRecord } from '../db/matrix.ts';
import { resolveDataTipo } from '../ontology/alias.ts';
import { findRecordTable, getModelByTipo } from '../ontology/resolver.ts';
import {
	buildDataItem,
	type DataItem,
	type EmissionContext,
	type TmAsOf,
} from '../resolve/component_data.ts';
import { buildDdInfoChain, ddInfoMemoOf, servesRecord } from '../resolve/dd_info.ts';
import { isTimeMachineRead } from '../section/list_definitions/tm_scope_context.ts';
import { loadRecordCached } from '../section/record_loader.ts';
import { recordAllowList } from '../security/filter_records.ts';
import type { Principal } from '../security/permissions.ts';
import { scopeRecords } from '../security/record_scope.ts';
import { currentPrincipal as requestPrincipal } from '../security/request_context.ts';
import { assertEmissionScoped } from '../security/scope_ledger.ts';
import {
	depthBoundNotice,
	MAX_DDO_DEPTH,
	nodeListPageLimit,
	resolveElement,
	rootNodeFor,
} from './element_node.ts';
import type { ElementNode, EmitScope } from './element_registry.ts';
import { admitFrameAtMain, admitNestedChild, frameWithheldFromActor } from './nested_admission.ts';
import {
	assertViewOrder,
	rankByViewColumn,
	storedIndexOf,
	type ViewOrder,
} from './order_locators.ts';
import type { EmitDdoFn } from './registry.ts';
import { serverShowsChild } from './server_shown_child.ts';

/** List-cell locator page size (PHP portal list mode paginates the cell to 1). */
export const PORTAL_LIST_LIMIT = 1;

// ---------------------------------------------------------------------------
// EXTERNAL TARGETS — the batched prepass
// ---------------------------------------------------------------------------

/**
 * A portal's locators may point at an EXTERNAL section (rsc368's second config
 * item targets zenon1, whose records live in the DAI catalogue). Such a section
 * has no matrix row anywhere — zenon1 has zero rows in any table and no
 * `matrix_zenon` — so the per-locator `loadRecordCached` below returns null and
 * the locator used to vanish silently, which is the whole rsc368 bug.
 *
 * The expansion still needs SOMETHING in the `record` slot: `emitDdo` is the
 * generic path and takes a MatrixRecord. This is that placeholder — identity
 * only, columns deliberately EMPTY. A component_external's value is DERIVED
 * (components/component_external/value.ts) and never reads it; any other model
 * at an external target is refused loudly in the child loop rather than served
 * this empty record, because "no stored columns" would render as a blank field
 * indistinguishable from a genuinely empty one.
 */
export function externalTargetRecord(
	sectionTipo: string,
	sectionId: number | string,
): MatrixRecord {
	return {
		id: 0,
		// The locator's RAW id type survives (a zero-padded '001338683' stays a
		// string) — the cast keeps the shared MatrixRecord shape honest without
		// rewriting the value, exactly as the dedalo path does for targetRow.
		section_id: sectionId as number,
		section_tipo: sectionTipo,
		columns: {},
		rawText: {},
	};
}

/** How a target section's compatible child ddos are made up, per section tipo. */
interface TargetChildShape {
	/** At least one compatible child derives its value from a remote service. */
	readonly hasDerived: boolean;
	/** At least one compatible child reads the STORED record. */
	readonly hasStored: boolean;
}

/**
 * The child-model shape of each of a page's target sections, answered ONCE per
 * expansion over the DISTINCT section tipos rather than per locator.
 *
 * THE DISCRIMINATOR IS THE CHILD DDO SET, NOT `properties.api_config`. An
 * earlier cut asked the facade "is this section external?", which answers "does
 * the node carry an api_config" — and that is NOT the same question. `test3` is
 * an ordinary playground section with 7 stored rows and ~30 children of every
 * model that merely also carries an api_config; `rsc205` (bibliography, ~21.7k
 * rows) carries a stale duplicate left by a 2024 edit. Classifying either as
 * external refuses all of its ordinary children and blanks every citation.
 *
 * `getMatrixTableFromTipo(...) === null` is equally wrong as a discriminator:
 * `zenon1` IS `model:'section'` with no `matrix_table` relation, so it resolves
 * to the DEFAULT 'matrix' table, not to null.
 *
 * What actually matters at this call site is per-target and already in hand: a
 * target is external when every compatible child derives its value remotely.
 * A MIXED target (test3: `test52` stored + `test215` derived) takes the dedalo
 * path and still renders its derived children — the emit hook resolves those
 * through the facade on its own. So nothing is refused and nothing is blanked.
 */
async function targetChildShapes(
	page: readonly Record<string, unknown>[],
	childDdos: readonly GoverningDdo[],
): Promise<ReadonlyMap<string, TargetChildShape>> {
	const shapes = new Map<string, TargetChildShape>();
	const distinct = new Set<string>();
	for (const locator of page) {
		const sectionTipo = locator.section_tipo;
		if (typeof sectionTipo === 'string' && sectionTipo !== '') distinct.add(sectionTipo);
	}
	for (const sectionTipo of distinct) {
		let hasDerived = false;
		let hasStored = false;
		for (const childDdo of childDdos) {
			if (!ddoTargetsSection(childDdo, sectionTipo)) continue;
			const childModel = await getModelByTipo(childDdo.tipo);
			if (childModel === 'component_external') {
				// THE OWNERSHIP RULE (value.ts externalComponentAppliesTo), not the
				// ddo's declaration: a ddo with NO section_tipo passes
				// ddoTargetsSection for every target, and a component_external owned
				// by zenon1 says nothing about a local rsc205 target — it resolves to
				// nothing there, so it neither derives nor reads the stored row.
				// Counting it as derived would send the LOCAL id to the service.
				// An 'orphan' still counts: its own derivation renders it
				// 'misconfigured' instead of letting the target vanish.
				if ((await externalComponentApplies(childDdo.tipo, sectionTipo)) !== 'foreign') {
					hasDerived = true;
				}
			} else if (childModel !== 'component_dataframe') {
				// A dataframe pairs with the CALLER's record, never the locator
				// target, so it says nothing about where the target is stored.
				hasStored = true;
			}
		}
		shapes.set(sectionTipo, { hasDerived, hasStored });
	}
	return shapes;
}

/**
 * The stored row a target id ADDRESSES, or null. Only a matrix address
 * (`isSectionId`) has one; an external remote id ('000012281', verbatim) is
 * never Number()-ed into a different local record (12281).
 */
async function loadAddressedRecord(
	emission: EmissionContext,
	table: string,
	sectionTipo: string,
	sectionId: number | string,
): Promise<MatrixRecord | null> {
	return isSectionId(sectionId) ? loadRecordCached(emission, table, sectionTipo, sectionId) : null;
}

/**
 * A portal target's record: loadAddressedRecord — or, for a DIRECT dataframe
 * read inside a TM preview (`targetsAsOf`: the locators are frames), the target
 * AS OF the preview's bound with its compatible children grafted
 * (tm_record/frame_as_of.ts) — only a frame of the bound's own main
 * (`locator.main_component_tipo`, isSubjectMain). Called BEFORE the null-record fallback, so a
 * target gone live that has history still renders. Cold path: dynamic import.
 */
async function loadPortalTarget(
	emission: EmissionContext,
	targetsAsOf: TmAsOf | undefined,
	locator: Record<string, unknown>,
	table: string,
	sectionTipo: string,
	sectionId: number | string,
	childDdos: readonly GoverningDdo[],
): Promise<MatrixRecord | null> {
	if (targetsAsOf === undefined || !isSectionId(sectionId)) {
		return loadAddressedRecord(emission, table, sectionTipo, sectionId);
	}
	const { isSubjectMain, loadFrameTargetAsOf } = await import('../tm_record/frame_as_of.ts');
	// CONFINEMENT per frame: only the previewed main's frames read as of the
	// bound — another main's frame in a shared slot stays LIVE, children too.
	if (!(await isSubjectMain(targetsAsOf, locator.main_component_tipo))) {
		return loadAddressedRecord(emission, table, sectionTipo, sectionId);
	}
	return loadFrameTargetAsOf(
		emission,
		table,
		sectionTipo,
		sectionId,
		targetsAsOf,
		childDdos
			.filter((childDdo) => ddoTargetsSection(childDdo, sectionTipo))
			.map((childDdo) => childDdo.tipo),
	);
}

/** value.ts externalComponentAppliesTo, reached lazily (core → component module, no static edge). */
async function externalComponentApplies(
	componentTipo: string,
	targetSectionTipo: string,
): Promise<'owner' | 'foreign' | 'orphan'> {
	const { externalComponentAppliesTo } = await import('../components/component_external/value.ts');
	return externalComponentAppliesTo(componentTipo, targetSectionTipo);
}

/**
 * The remote FIELD NAMES one external target section needs: the union of
 * `fields_map[].remote` over THE DDOS ACTUALLY IN THIS MAP that are compatible
 * with that section and are component_external.
 *
 * This is only what THIS map needs (it decides whether the target is worth
 * prefetching at all). The REQUEST is wider: the row layer asks for the
 * section's whole record field set (src/external/record_fields.ts — the id
 * field + every field any of the section's component_external nodes maps), so
 * a record is ONE request and ONE cache entry whichever map, cell or export
 * asks first (2026-09-24, WC-2026-09-24-external-record-field-set — the v6
 * shape, restored: asking per map dropped the row's own `id` and the identity
 * check then refused every row).
 */
async function collectRemoteFields(
	childDdos: readonly GoverningDdo[],
	targetSectionTipo: string,
): Promise<string[]> {
	const { parseFieldsMap, remoteFieldsOf } = await import('../../external/api/index.ts');
	const { getPropertiesByTipo } = await import('../ontology/resolver.ts');
	const seen = new Set<string>();
	const fields: string[] = [];
	for (const childDdo of childDdos) {
		if (!ddoTargetsSection(childDdo, targetSectionTipo)) continue;
		if ((await getModelByTipo(childDdo.tipo)) !== 'component_external') continue;
		// Only a component the target section OWNS asks the service anything
		// (a foreign one resolves to nothing; an orphan has no service to ask).
		if ((await externalComponentApplies(childDdo.tipo, targetSectionTipo)) !== 'owner') continue;
		const properties = (await getPropertiesByTipo(childDdo.tipo)) as {
			fields_map?: unknown;
		} | null;
		let entries: ReturnType<typeof parseFieldsMap>;
		try {
			entries = parseFieldsMap(properties?.fields_map, { tipo: childDdo.tipo });
		} catch {
			// A malformed mapping is reported per component by the value derivation
			// (source_status: 'misconfigured'); here it simply contributes no fields.
			continue;
		}
		for (const field of remoteFieldsOf(entries)) {
			if (seen.has(field)) continue;
			seen.add(field);
			fields.push(field);
		}
	}
	return fields;
}

/**
 * The per-locator child compatibility rule, in one place: 'self' and an
 * undeclared section_tipo match every target; an array matches by membership
 * (numisdata20's hierarchy25 spans 26 sections — never flatten it to [0]).
 */
function ddoTargetsSection(ddo: GoverningDdo, targetSectionTipo: string): boolean {
	const declared = ddo.section_tipo;
	if (declared === undefined || declared === 'self') return true;
	return Array.isArray(declared)
		? declared.includes(targetSectionTipo)
		: declared === targetSectionTipo;
}

/**
 * Resolve EVERY external target of this page in ONE bounded fan-out and park
 * the rows on the emission context for the component_external emit hook.
 *
 * The batching is the point. v6 fetched inside the per-locator loop, so a
 * 10-locator page cost 10 × the 4 s timeout in series when the service was
 * unreachable; here the whole page is one `fetchExternalRows` call, whose
 * targets are deduped by `${sectionTipo}|${remoteId}`, field sets unioned, and
 * parallelism capped at `DEDALO_EXTERNAL_MAX_CONCURRENCY` at the transport door.
 *
 * NEVER THROWS. `fetchExternalRows` degrades per record, and anything it does
 * raise is a wiring error that must not blank the DEDALO rows sharing this page
 * — the prepass is an optimisation, and each component_external falls back to
 * fetching its own row when its view is absent.
 */
async function prefetchExternalTargets(
	page: readonly Record<string, unknown>[],
	childDdos: readonly GoverningDdo[],
	childShapes: ReadonlyMap<string, TargetChildShape>,
	emission: EmissionContext,
): Promise<void> {
	// Prefetch keyed on hasDerived, NOT on "fully external": a MIXED target
	// (test3's test215 alongside its stored children) has remote values to batch
	// too. Without this it would fall back to one fetch per component.
	let anyDerived = false;
	for (const shape of childShapes.values()) {
		if (shape.hasDerived) {
			anyDerived = true;
			break;
		}
	}
	if (!anyDerived) return;
	const api = await import('../../external/api/index.ts');
	const { externalTransportDepsForRead, mergePrefetchedExternalRows } = await import(
		'../components/component_external/value.ts'
	);

	const fieldsBySection = new Map<string, string[]>();
	const targets: { sectionTipo: string; remoteId: string; remoteFields: string[] }[] = [];
	const seenTargets = new Set<string>();
	for (const locator of page) {
		const sectionTipo = locator.section_tipo;
		if (typeof sectionTipo !== 'string' || childShapes.get(sectionTipo)?.hasDerived !== true) {
			continue;
		}
		// STORAGE FORM, verbatim: the remote id IS the section_id and it is a
		// zero-padded string ('001338683'). Number() would drop the padding and
		// ask the service for a different record.
		const rawId = locator.section_id;
		const remoteId = rawId === null || rawId === undefined ? '' : String(rawId);
		if (remoteId === '') continue;
		const key = api.externalRowViewKey(sectionTipo, remoteId);
		if (seenTargets.has(key)) continue;
		seenTargets.add(key);
		let remoteFields = fieldsBySection.get(sectionTipo);
		if (remoteFields === undefined) {
			remoteFields = await collectRemoteFields(childDdos, sectionTipo);
			fieldsBySection.set(sectionTipo, remoteFields);
		}
		if (remoteFields.length === 0) continue; // nothing to ask for
		targets.push({ sectionTipo, remoteId, remoteFields });
	}
	if (targets.length === 0) return;

	const deps = externalTransportDepsForRead(emission);
	try {
		const views = await api.fetchExternalRows(targets, deps === undefined ? {} : { deps });
		mergePrefetchedExternalRows(emission, views);
	} catch (error) {
		// Loud (CONVENTIONS §1) and non-fatal: the dedalo rows of this page must
		// render regardless, and each external component re-derives on its own.
		console.error(
			'[relations/relation_core] external prepass failed; falling back per component',
			error,
		);
	}
}

/**
 * Whether the own-config child ddos ask for the target's breadcrumb: a child
 * with `value_with_parents: true` compatible with the target section (same
 * compatibility rule as the child-expansion loop — 'self'/undeclared pass).
 * PHP emits dd_info per vwp ddo (common::get_subdatum), so this is the
 * config-driven trigger; the thesaurus-TABLE check alone misses user-defined
 * thesauri living in the generic `matrix` table (`tch555`'s `tchi1`).
 */
export function portalCellEmitsDdinfo(
	childDdos: GoverningDdo[],
	targetSectionTipo: string,
): boolean {
	return childDdos.some(
		(childDdo) =>
			(childDdo as { value_with_parents?: unknown }).value_with_parents === true &&
			ddoTargetsSection(childDdo, targetSectionTipo),
	);
}

/** Options steering one portal expansion (see call sites for the flow rules). */
export interface ExpandPortalOptions {
	childRowFromTarget?: boolean;
	/** resolve_data only: stamp parent_section_id on entry-carrying children. */
	stampParentSectionId?: boolean;
	/**
	 * The portal's resolved node (relations/element_node.ts resolveElement):
	 * its effective config is what every NESTED element collects its caller
	 * children from. Absent (a caller that resolved no node): the direct
	 * `childDdos` stand in as the caller map, so nested elements see no
	 * grandchildren from it.
	 */
	node?: ElementNode;
	/**
	 * The record-occurrence path INCLUDING this portal's own occurrence
	 * (element_registry.ts EmitScope.path) — handed down so a nested element can
	 * see a record cycle (owner decision (e), models/portal.ts).
	 */
	path?: readonly string[];
	/** The REQUEST lang for translatable children (portals are nolan). */
	childrenLang?: string;
	/** Effective list-config page limit (show.sqo_config.limit ?? sqo.limit). */
	cellLimit?: number | null;
	/**
	 * The children are the element's OWN config, untouched by a caller (node
	 * configSource 'own' and no DATA slot — show / hide — injected; a
	 * search/choose-only caller leaves them own). Keeps the pre-existing thesaurus-
	 * TABLE ddinfo branch exactly where it applied (see the ddinfo block).
	 */
	childrenFromOwnConfig?: boolean;
	/** Nesting depth (bounded by MAX_DDO_DEPTH in section/read.ts emitDdoData). */
	depth?: number;
	/** Page offset (the get_data pagination rqo's sqo.offset). */
	offset?: number;
	/**
	 * The TEMPORARY client view order (the get_data rqo's sqo.view_order — a
	 * header click on a `sort_by_column` column, WC-2026-10-31-portal-order-model):
	 * orders the full list before paginating; never written. Top-level portal
	 * get_data only (read.ts readComponentData); never passed to a nested
	 * expansion.
	 */
	viewOrder?: ViewOrder | null | undefined;
	/**
	 * Component get_data / save-echo ddinfo shape (PHP component get_json):
	 * bare {tipo,section_id,section_tipo,value,parent} — no row stamps, chain
	 * ends at the root term (no trailing hierarchy label). Byte-diffed vs the
	 * oracle on rsc92/fr1 (2026-07-09).
	 */
	ddinfoBare?: boolean;
	/**
	 * The tool_time_machine preview's bound, set ONLY on the top-level
	 * expansion of a DIRECT dataframe read (section/read.ts readComponentData,
	 * model component_dataframe): its locators are frames, so each target
	 * record reads its compatible children AS OF the bound
	 * (tm_record/frame_as_of.ts). Never passed to a nested expansion.
	 */
	targetsAsOf?: TmAsOf;
	/**
	 * Target sections whose locators stay in the item's entries but are NOT
	 * expanded — no child cell is emitted for them (T0-9 D9: a
	 * component_relation_index pointer in a section the requester may not
	 * read shows name + id only; RelationEmitContext.existenceOnlyTargets).
	 */
	existenceOnlyTargets?: ReadonlySet<string>;
	/**
	 * THE RECORD-SCOPE BOUNDARY of an inverse engine (RCX-274 class,
	 * RelationEmitContext.withheldRecords): which of the given locators' records
	 * the viewer's scope withholds. expandPortal asks it of the PAGE only
	 * (RCY-151) — of the whole list only under a client view order, which never
	 * ranks a withheld record by its content (RCY-149).
	 */
	withheldRecords?: RecordWithholding;
	/**
	 * Target records (`<section_tipo>/<section_id>`) kept as entries, never
	 * expanded — set by expandPortal from `withheldRecords` for its own page.
	 */
	existenceOnlyRecords?: ReadonlySet<string>;
}

/**
 * The record-scope withholding of an inverse expansion: the existenceRecordKey
 * of every locator (of those given) whose record the viewer may not read.
 */
export type RecordWithholding = (
	locators: readonly Record<string, unknown>[],
) => Promise<ReadonlySet<string>>;

/** Nothing withheld. */
const NONE_WITHHELD: ReadonlySet<string> = new Set();

/**
 * The CURRENT principal's record withholding (security/record_scope.ts
 * scopeRecords: section grant + projects + record ACL; a global admin's own dd478
 * list), or undefined for an unrestricted global admin and an internal read (no
 * principal) — both unscoped. Shared by
 * every inverse engine that withholds records: one boundary, never re-derived.
 */
export async function currentRecordWithholding(): Promise<RecordWithholding | undefined> {
	const { currentPrincipal } = await import('../security/request_context.ts');
	const principal = currentPrincipal();
	if (principal === undefined) return undefined;
	// a global admin is unscoped EXCEPT by their own dd478 list (RCY-163): with one,
	// scopeRecords applies it
	const { globalAdminAllowList } = await import('../security/filter_records.ts');
	if ((await globalAdminAllowList(principal))?.unrestricted === true) return undefined;
	return async (locators) => {
		if (locators.length === 0) return NONE_WITHHELD;
		// CONVENTIONS §2 rationale 1 (cycle): record_scope reaches the search
		// assembler, which reaches this relation family.
		const { scopeRecords } = await import('../security/record_scope.ts');
		const admitted = new Set(
			(await scopeRecords(principal, locators as never)).map((hit) =>
				existenceRecordKey(hit.section_tipo, hit.section_id),
			),
		);
		const keys = locators.map((locator) =>
			existenceRecordKey(String(locator.section_tipo), locator.section_id),
		);
		return new Set(keys.filter((key) => !admitted.has(key)));
	};
}

/**
 * THE dd478 LIMIT OF A LINK (owner ruling 2026-12-30,
 * WC-2026-12-30-link-targets-not-project-scoped): the CURRENT reader's own record
 * list (security/filter_records.ts recordAllowList) withholds a linked record
 * everywhere a link is read — a portal page, a nested portal, a frame — for a
 * global admin too. Projects never do: a link the reader may read shows its
 * targets whatever project they are in.
 *
 * Undefined for an internal read (no principal) and for a reader with no list —
 * the normal case, which then pays one cached lookup and no per-row work. The
 * list is one cached read per user (never a statement per locator): the verdict
 * of a page is computed in memory.
 *
 * A locator in a section the list names is withheld unless its id is one of the
 * listed records — whether or not such a record exists, so the answer is no
 * existence oracle.
 */
async function currentListWithholding(): Promise<RecordWithholding | undefined> {
	const principal = requestPrincipal();
	if (principal === undefined) return undefined;
	const list = await recordAllowList(principal);
	if (list.unrestricted) return undefined;
	return async (locators) => {
		const withheld = new Set<string>();
		for (const locator of locators) {
			const sectionTipo = String(locator.section_tipo);
			const sectionId = canonicalizeStoredSectionId(locator.section_id);
			if (list.admits(sectionTipo, Number(sectionId))) continue;
			withheld.add(existenceRecordKey(sectionTipo, sectionId));
		}
		return withheld;
	};
}

/** Both withholdings as one (either may be absent): a record either withholds is withheld. */
function eitherWithholding(
	first: RecordWithholding | undefined,
	second: RecordWithholding | undefined,
): RecordWithholding | undefined {
	if (first === undefined) return second;
	if (second === undefined) return first;
	return async (locators) => new Set([...(await first(locators)), ...(await second(locators))]);
}

/**
 * THE OPEN MARKER (WC-2026-12-30-link-targets-not-project-scoped) — the wire
 * field `target_openable: false` on a served locator of an EDIT read: this
 * reader sees the row (a link shows its targets whatever project they are in)
 * but may not OPEN the linked record, so the client offers no pencil for it.
 * Absent on every other entry; never `true`.
 *
 * Judged with the full record scope (security/record_scope.ts scopeRecords:
 * section grant + projects + record ACL + the reader's dd478 list — an admin is
 * answered by it too, bound by their own list alone), the page at once, and
 * each record ONCE PER EMISSION when the caller hands its emission in
 * (openVerdicts): the frames of a hundred main rows point at the same few
 * records, and they are asked about once. Not judged for:
 *  - an internal read (no reader);
 *  - a row that is existence only (its content is withheld: no opener anyway);
 *  - a target that is no record of ours (a section without a table, a remote id):
 *    the client's own engine rule decides those.
 *
 * READ-ONLY STATE, never data: the save door strips it (relations/save.ts
 * CLIENT_ONLY_LOCATOR_KEYS) however the client returns the entry.
 */
export async function markedUnopenableEntries<T extends Record<string, unknown>>(
	entries: readonly T[],
	mode: string,
	emission?: EmissionContext,
): Promise<Record<string, unknown>[]> {
	if (mode !== 'edit' || entries.length === 0) return [...entries];
	const principal = requestPrincipal();
	if (principal === undefined) return [...entries];
	const keys = await openableKeysOf(entries);
	const verdicts = openVerdicts(emission);
	await judgeUnknownTargets(principal, keys, verdicts);
	return entries.map((entry, index) =>
		verdicts.get(keys[index] ?? '') === false ? { ...entry, target_openable: false } : entry,
	);
}

/** The emission scratch slot of the open verdicts (EmissionContext.scratch). */
const OPEN_VERDICTS = Symbol('relation_core.open_verdicts');

/** One emission's open verdicts, by existenceRecordKey (one reader per emission); a fresh book without one. */
function openVerdicts(emission: EmissionContext | undefined): Map<string, boolean> {
	const held = emission?.scratch.get(OPEN_VERDICTS) as Map<string, boolean> | undefined;
	if (held !== undefined) return held;
	const book = new Map<string, boolean>();
	emission?.scratch.set(OPEN_VERDICTS, book);
	return book;
}

/** Each entry's record key, or null where nothing is judged (openableAddressOf). */
async function openableKeysOf(
	entries: readonly Record<string, unknown>[],
): Promise<(string | null)[]> {
	const keys: (string | null)[] = [];
	for (const entry of entries) {
		const address = await openableAddressOf(entry);
		keys.push(
			address === null ? null : existenceRecordKey(address.section_tipo, address.section_id),
		);
	}
	return keys;
}

/** Asks the record scope about the keys the book does not hold yet — one probe, none when all are known. */
async function judgeUnknownTargets(
	principal: Principal,
	keys: readonly (string | null)[],
	verdicts: Map<string, boolean>,
): Promise<void> {
	const unknown = [...new Set(keys)].filter(
		(key): key is string => key !== null && !verdicts.has(key),
	);
	if (unknown.length === 0) return;
	const addresses = unknown.map((key) => {
		const slash = key.indexOf('/');
		return { key, section_tipo: key.slice(0, slash), section_id: Number(key.slice(slash + 1)) };
	});
	const openable = new Set((await scopeRecords(principal, addresses)).map((hit) => hit.key));
	for (const key of unknown) verdicts.set(key, openable.has(key));
}

/** The local record an entry's opener would open, or null: existence only, or no record of ours. */
async function openableAddressOf(
	entry: Record<string, unknown>,
): Promise<{ section_tipo: string; section_id: number } | null> {
	if (entry.existence_only === true || typeof entry.section_tipo !== 'string') return null;
	const sectionId = canonicalizeStoredSectionId(entry.section_id);
	if (!isSectionId(sectionId)) return null;
	if ((await findRecordTable(entry.section_tipo)) === null) return null;
	return { section_tipo: entry.section_tipo, section_id: sectionId as number };
}

/**
 * The emitted page and the records of it the viewer's scope withholds
 * (RCX-274 class). Without a view order only the PAGE is scoped — one scope
 * probe per page, never per child set (RCY-151). Under a client view order the
 * withheld are never ranked by their content (RCY-149): the admitted locators
 * are ranked, the withheld follow them in stored order.
 */
export async function scopedPortalPage(
	locators: Record<string, unknown>[],
	viewOrder: ValidViewOrder | null,
	pageOffset: number,
	limit: number,
	withhold: RecordWithholding | undefined,
	/** The view ranker — rankedForView; injectable so a gate observes what is ranked. */
	rank: ViewRanker = rankedForView,
): Promise<{ page: Record<string, unknown>[]; withheld: ReadonlySet<string> }> {
	if (withhold === undefined) {
		const ordered = await rank(locators, viewOrder);
		return {
			page: paginateLocators(locators, ordered, pageOffset, limit),
			withheld: NONE_WITHHELD,
		};
	}
	if (viewOrder === null) {
		const page = paginateLocators(locators, locators, pageOffset, limit);
		return { page, withheld: await withhold(page) };
	}
	const withheld = await withhold(locators);
	const ordered = await rankedAdmittedFirst(locators, viewOrder, withheld, rank);
	return { page: paginateLocators(locators, ordered, pageOffset, limit), withheld };
}

/** The view order over the ADMITTED locators, the withheld appended in stored order. */
async function rankedAdmittedFirst(
	locators: Record<string, unknown>[],
	viewOrder: ValidViewOrder,
	withheld: ReadonlySet<string>,
	rank: ViewRanker,
): Promise<Record<string, unknown>[]> {
	if (withheld.size === 0) return rank(locators, viewOrder);
	const isWithheld = (locator: Record<string, unknown>) =>
		withheld.has(existenceRecordKey(String(locator.section_tipo), locator.section_id));
	const admitted = locators.filter((locator) => !isWithheld(locator));
	return [...(await rank(admitted, viewOrder)), ...locators.filter(isWithheld)];
}

/** Ranks locators by a validated view order (rankedForView's shape). */
type ViewRanker = (
	locators: Record<string, unknown>[],
	viewOrder: ValidViewOrder | null,
) => Promise<Record<string, unknown>[]>;

/** A validated view order: the request's column + its wire direction. */
export interface ValidViewOrder {
	tipo: string;
	direction: 'ASC' | 'DESC';
}

/**
 * The request's `sqo.view_order`, VALIDATED (order_locators.ts assertViewOrder:
 * column offered, column readable), or null when none was sent. Asked whatever
 * the record holds — expandPortal calls it BEFORE its empty short-circuit.
 */
async function validatedViewOrder(
	viewOrder: ViewOrder | null | undefined,
	locators: readonly unknown[],
	portalTipo: string,
	ownerSectionTipo: string,
	effectivePropertiesOf: (tipo: string) => Promise<unknown>,
): Promise<ValidViewOrder | null> {
	if (viewOrder === null || viewOrder === undefined) return null;
	const direction = await assertViewOrder(
		viewOrder,
		locators,
		await effectivePropertiesOf(portalTipo),
		portalTipo,
		ownerSectionTipo,
	);
	return { tipo: viewOrder.tipo, direction };
}

/** The FULL locator list in the view order (the stored array itself when none applies). */
async function rankedForView<T>(locators: T[], viewOrder: ValidViewOrder | null): Promise<T[]> {
	if (viewOrder === null || locators.length < 2) return locators;
	const reordered = await rankByViewColumn(locators, viewOrder.tipo, viewOrder.direction);
	return reordered === null ? locators : (reordered as T[]);
}

/**
 * One page of the (possibly view-ordered) list, each item stamped
 * `paginated_key` (PHP get_data_paginated: index + offset). Under a READ order
 * the key is the locator's STORED index (WC-2026-10-31-portal-order-model): it
 * is what a later persisted reorder (sort_data source_key/target_key)
 * addresses, and the display position is not. Without one the two coincide.
 */
function paginateLocators(
	locators: readonly Record<string, unknown>[],
	ordered: readonly Record<string, unknown>[],
	pageOffset: number,
	limit: number,
): Record<string, unknown>[] {
	const storedIndex = ordered === locators ? null : storedIndexOf(locators);
	return ordered
		.slice(pageOffset, limit > 0 ? pageOffset + limit : undefined)
		.map((locator, index) => ({
			...locator,
			paginated_key: storedIndex?.get(locator) ?? index + pageOffset,
		}));
}

/**
 * A frame's page as it is emitted. A frame's target is a record like any
 * link's: the reader's dd478 list withholds it (existence only, never
 * expanded), and an edit read says which targets the reader may not open.
 */
async function judgedFramePage<T extends Record<string, unknown>>(
	page: readonly T[],
	frameMode: string,
	emission: EmissionContext,
): Promise<{ entries: Record<string, unknown>[]; expandable: readonly T[] }> {
	const withheld = (await (await currentListWithholding())?.([...page])) ?? NONE_WITHHELD;
	// A frame IS a portal on the client (component_dataframe = component_portal):
	// its edit views draw the same pencil, so its rows carry the open marker too.
	const marked = markedExistenceEntries(page, withheld);
	const entries = await markedUnopenableEntries(marked, frameMode, emission);
	const expandable = page.filter(
		(entry) => !withheld.has(existenceRecordKey(String(entry.section_tipo), entry.section_id)),
	);
	return { entries, expandable };
}

/**
 * What withholds a linked record of a portal page: the reader's dd478 list — in
 * EVERY portal, a hard limit, admins included (currentListWithholding) — beside
 * the record scope an inverse engine hands in. A withheld locator STAYS in the
 * entries, marked existence only: dropping it would let the next save remove
 * the link.
 */
async function portalWithholding(
	options: ExpandPortalOptions,
): Promise<RecordWithholding | undefined> {
	return eitherWithholding(options.withheldRecords, await currentListWithholding());
}

/** Bind an item to its node when the caller resolved one (first bind wins). */
function bindToNode(
	emission: EmissionContext,
	item: DataItem,
	node: ElementNode | undefined,
): void {
	if (node !== undefined) emission.nodes.bindItem(item, node);
}

/**
 * Portal subdatum expansion (PHP component_portal_json.php + get_subdatum):
 * emit the portal's own item (paginated locator slice + pagination stamp),
 * then expand each paginated locator's target record through the child ddos.
 * Child items are stamped row_section_id = locator.section_id and
 * parent_tipo = the portal tipo (class.common.php :2792-2799).
 */
export async function expandPortal(
	record: MatrixRecord,
	portalDdo: GoverningDdo,
	model: string,
	childDdos: GoverningDdo[],
	portalMode: string,
	portalLang: string,
	row: EmitRow,
	callerTipo: string,
	emission: EmissionContext,
	emitDdo: EmitDdoFn,
	options: ExpandPortalOptions = {},
): Promise<void> {
	// component_alias data key (WC-020): an alias's locators live in the
	// TARGET's relation slot; its stored model + effective config come from
	// the alias module (merged properties).
	const { resolveDataTipo, getEffectivePropertiesByTipo, getTargetStoredModel } = await import(
		'../ontology/alias.ts'
	);
	const portalDataTipo = await resolveDataTipo(portalDdo.tipo);
	const locators =
		((record.columns.relation as Record<string, unknown[]> | null)?.[portalDataTipo] as Record<
			string,
			unknown
		>[]) ?? [];

	// A present `sqo.view_order` is VALIDATED whatever the record holds —
	// column offered, column readable (order_locators.ts assertViewOrder) —
	// BEFORE the empty short-circuit: the same RQO is never refused on a record
	// with three locators and silently ignored on one with none
	// (WC-2026-10-31-portal-order-model item 4). Only the RANKING needs two.
	const viewOrder = await validatedViewOrder(
		options.viewOrder,
		locators,
		portalDdo.tipo,
		configOwnerOf(row).section_tipo,
		getEffectivePropertiesByTipo,
	);

	// EMPTY relation components emit NO data item at all (PHP portal_json:
	// the item push sits inside the `if data_value non-empty` guard :163).
	if (locators.length === 0) return;

	// LIST/TM cell page size: the ddo-declared limit (rsc139→5 in rsc368's
	// map) wins, then the component's EFFECTIVE list-config limit
	// (numisdata161→15, rsc860→1000, numisdata20→30, section_list-substituted
	// numisdata163→1), then the 1-locator cell (autocomplete_hi with no config
	// shows all its locators inline). Edit uses the ddo limit or default 10.
	const storedModel = (await getTargetStoredModel(portalDdo.tipo)) ?? model;
	const effectiveProperties = await getEffectivePropertiesByTipo(portalDdo.tipo);
	const limit = portalPageLimit(
		portalDdo,
		portalMode,
		options,
		storedModel,
		locators.length,
		effectiveProperties,
	);
	// READ ORDER (WC-2026-10-31-portal-order-model — the stored array is the
	// only real order; no PHP oracle, no frozen fixture declares either key, so
	// parity is unchanged). A declared `order` is NOT applied here: the
	// record-write chokepoint stores a declared-order key sorted, so the read
	// serves it as stored (an array stored before the order was declared is the
	// `portal_declared_order` reconcile's to sort). The ONE read-time order is a
	// TEMPORARY client `view_order` (sqo.view_order, the header click on a
	// `sort_by_column` column — honoured on a declared-order portal too): over
	// the FULL locator list before paginating, never written, through the same
	// ranking function (order_locators.ts) the write uses.
	// (validated above, before the empty short-circuit; ranked here — the
	// record-scope boundary applied to what is ranked and paged, scopedPortalPage).
	// The get_data pagination rqo pages with sqo.offset (paginated_key: paginateLocators).
	const pageOffset = options.offset ?? 0;
	const withhold = await portalWithholding(options);
	const scoped = await scopedPortalPage(locators, viewOrder, pageOffset, limit, withhold);
	const page = scoped.page;
	const pageOptions: ExpandPortalOptions =
		scoped.withheld.size > 0 ? { ...options, existenceOnlyRecords: scoped.withheld } : options;

	// The portal's own data item: paginated locators + pagination info.
	// PHP re-stamps portal-descendant items in the OUTER section subdatum
	// (class.common.php :2792-2799 runs on the portal's whole element_json):
	// parent_tipo = the SECTION tipo and row_section_id = the outer record.
	const portalItem = buildDataItem(
		portalDdo.tipo,
		row.section_tipo,
		row.section_id,
		portalMode,
		'lg-nolan', // relation components are not translatable
		await portalItemEntries(page, pageOptions, portalMode, emission),
	);
	portalItem.pagination = { total: locators.length, limit, offset: pageOffset };
	portalItem.parent_tipo = callerTipo;
	portalItem.parent_section_id = row.section_id;
	portalItem.row_section_id = row.section_id;
	// The portal's own item IS a projection of its node: bind it here, where the
	// exact occurrence is known (element_registry.ts bindItem — first bind wins),
	// so its context is serialised from this node's effective config.
	bindToNode(emission, portalItem, options.node);
	emission.items.push(portalItem);

	// EXTERNAL targets of this page, resolved in ONE bounded fan-out before the
	// emit loop (see prefetchExternalTargets). Nothing about the dedalo path
	// changes: `externalSections` is empty for every portal in the installation
	// that does not point at an external section, and the two calls below return
	// immediately.
	const childShapes = await targetChildShapes(page, childDdos);
	await prefetchExternalTargets(page, childDdos, childShapes, emission);

	const expansion: PortalExpansion = {
		record,
		portalDdo,
		childDdos,
		portalMode,
		row,
		callerTipo,
		emission,
		emitDdo,
		options: pageOptions,
		storedModel,
		childrenLang: options.childrenLang ?? portalLang,
		depth: options.depth ?? 0,
		page,
	};
	// Expand each paginated locator through the child ddos (record-major).
	for (const locator of page) {
		await expandPortalLocator(expansion, locator, childShapes);
	}
}

/** Everything one portal expansion threads through its per-locator helpers. */
interface PortalExpansion {
	record: MatrixRecord;
	portalDdo: GoverningDdo;
	childDdos: GoverningDdo[];
	portalMode: string;
	row: EmitRow;
	callerTipo: string;
	emission: EmissionContext;
	emitDdo: EmitDdoFn;
	options: ExpandPortalOptions;
	/** The portal's stored model (an alias resolves to its target's). */
	storedModel: string;
	/** The lang every child resolves in (`options.childrenLang ?? portalLang`). */
	childrenLang: string;
	/** This portal's nesting depth (`options.depth ?? 0`). */
	depth: number;
	/** The emitted page (the locators the children are expanded at). */
	page: readonly Record<string, unknown>[];
	/** The page's records outside the reader's record scope (pageOutOfScope — asked at most once). */
	outOfScope?: Promise<ReadonlySet<string>>;
}

/**
 * The records of an expansion's page that are OUTSIDE the reader's whole record
 * scope (projects + record list), as existenceRecordKey keys. ONE scope probe per
 * expansion, and only when a child the client alone named is met
 * (clientOnlyChildWithheld) — a read of the server's own map never asks.
 */
function pageOutOfScope(expansion: PortalExpansion): Promise<ReadonlySet<string>> {
	expansion.outOfScope ??= recordsOutOfScope(expansion.page);
	return expansion.outOfScope;
}

/** The local records of `page` the current reader's record scope does not admit (none without a reader). */
async function recordsOutOfScope(
	page: readonly Record<string, unknown>[],
): Promise<ReadonlySet<string>> {
	const principal = requestPrincipal();
	if (principal === undefined) return new Set();
	const judged: { section_tipo: string; section_id: number }[] = [];
	for (const locator of page) {
		const address = await openableAddressOf(locator);
		if (address !== null) judged.push(address);
	}
	if (judged.length === 0) return new Set();
	// The child's own grant was judged by the nested-emission door: the RECORD
	// legs alone are asked here (the section leg is the door's, admittedSections).
	const admittedSections = new Set(judged.map((address) => address.section_tipo));
	const inScope = await scopeRecords(principal, judged, { admittedSections });
	const keyOf = (address: { section_tipo: string; section_id: number }) =>
		existenceRecordKey(address.section_tipo, address.section_id);
	const admitted = new Set(inScope.map(keyOf));
	return new Set(judged.map(keyOf).filter((key) => !admitted.has(key)));
}

/**
 * Is this child withheld at this target because ONLY THE CLIENT named it
 * (relations/server_shown_child.ts)? A link shows what its server-side
 * configuration names for any record it links; a field the request added is
 * served only for a record inside the reader's whole record scope.
 */
async function clientOnlyChildWithheld(
	expansion: PortalExpansion,
	parentNode: ElementNode,
	childDdo: GoverningDdo,
	targetRow: { section_tipo: string; section_id: number },
): Promise<boolean> {
	if (parentNode.childOrigin !== 'client') return false;
	const { emission } = expansion;
	if (await serverShowsChild(emission, parentNode, childDdo.tipo, targetRow.section_tipo)) {
		return false;
	}
	const outside = await pageOutOfScope(expansion);
	return outside.has(existenceRecordKey(targetRow.section_tipo, targetRow.section_id));
}

/** A resolved portal target: its record, and whether that record is a placeholder (no stored row). */
interface PortalTarget {
	record: MatrixRecord;
	derivedOnly: boolean;
}

/**
 * EDIT limit chain (PHP calculate_default_limit + sync_pagination_from_config):
 * own request_config sqo.limit ?? show.sqo_config.limit (LAST config item wins).
 * Decides the portal's own configured edit page size; undefined = none declared.
 */
function ownRequestConfigLimit(effectiveProperties: unknown): number | undefined {
	const rawConfig = (
		effectiveProperties as {
			source?: {
				request_config?: {
					sqo?: { limit?: unknown };
					show?: { sqo_config?: { limit?: unknown } };
				}[];
			};
		} | null
	)?.source?.request_config;
	if (!Array.isArray(rawConfig)) return undefined;
	let resolved: number | undefined;
	for (const item of rawConfig) {
		const candidate = item?.sqo?.limit ?? item?.show?.sqo_config?.limit;
		if (typeof candidate === 'number') resolved = candidate;
	}
	return resolved;
}

/**
 * Decides the LIST/TM cell page size: ddo limit → effective list-config limit
 * → every locator for the hierarchy widget, else the fixed list default.
 */
function listCellLimit(
	portalDdo: GoverningDdo,
	options: ExpandPortalOptions,
	storedModel: string,
	locatorCount: number,
): number {
	return (
		portalDdo.limit ??
		options.cellLimit ??
		(storedModel === 'component_autocomplete_hi' ? locatorCount : PORTAL_LIST_LIMIT)
	);
}

/**
 * Decides the portal's page size for its mode. EDIT: ddo/rqo limit → own
 * request_config limit → the component+edit default (maxRowsPerPage, the same
 * value request_config/build.ts stamps for the client paginator).
 */
function portalPageLimit(
	portalDdo: GoverningDdo,
	portalMode: string,
	options: ExpandPortalOptions,
	storedModel: string,
	locatorCount: number,
	effectiveProperties: unknown,
): number {
	if (portalMode === 'list') return listCellLimit(portalDdo, options, storedModel, locatorCount);
	return (
		portalDdo.limit ??
		ownRequestConfigLimit(effectiveProperties) ??
		dedaloConfig.features.maxRowsPerPage
	);
}

/** The `existenceOnlyRecords` key of a locator: `<section_tipo>/<canonical section_id>`. */
export function existenceRecordKey(sectionTipo: string, sectionId: unknown): string {
	return `${sectionTipo}/${String(canonicalizeStoredSectionId(sectionId))}`;
}

/**
 * The page as ENTRIES (RCX-274 fold): a locator whose RECORD is withheld
 * (existenceOnlyRecords — a readable section, a record outside the viewer's
 * record scope) carries `existence_only: true` on itself, so the client draws
 * the existence cell and no opener (render_edit_component_portal.js
 * unreadable_target). A whole unreadable SECTION keeps its sqo marker (D9).
 * The expansion loop keeps the unmarked page.
 */
export function markedExistenceEntries(
	page: readonly Record<string, unknown>[],
	withheld: ReadonlySet<string> | undefined,
): Record<string, unknown>[] {
	if (withheld === undefined || withheld.size === 0) return [...page];
	return page.map((locator) =>
		withheld.has(existenceRecordKey(String(locator.section_tipo), locator.section_id))
			? { ...locator, existence_only: true }
			: locator,
	);
}

/**
 * A portal item's entries: the page with its withheld records marked existence
 * only, and — on a FORWARD link's edit read — the rows the reader may not open
 * marked too (markedUnopenableEntries). An inverse engine's page is already
 * record-scoped (`withheldRecords`): every row it keeps whole is one the reader
 * may open, so nothing is asked again.
 */
async function portalItemEntries(
	page: readonly Record<string, unknown>[],
	options: ExpandPortalOptions,
	portalMode: string,
	emission: EmissionContext,
): Promise<Record<string, unknown>[]> {
	const entries = markedExistenceEntries(page, options.existenceOnlyRecords);
	if (options.withheldRecords !== undefined) return entries;
	return markedUnopenableEntries(entries, portalMode, emission);
}

/** The locator is an existence-only entry: its section (D9) or its record (RCX-274) is withheld. */
function isExistenceOnly(
	options: ExpandPortalOptions,
	targetSectionTipo: string,
	sectionId: unknown,
): boolean {
	if (options.existenceOnlyTargets?.has(targetSectionTipo) === true) return true;
	return (
		options.existenceOnlyRecords?.has(existenceRecordKey(targetSectionTipo, sectionId)) === true
	);
}

/** Expands ONE paginated locator: its target record through the child ddos, the ddinfo breadcrumb, then the outer-subdatum re-stamp. */
async function expandPortalLocator(
	expansion: PortalExpansion,
	locator: Record<string, unknown>,
	childShapes: ReadonlyMap<string, TargetChildShape>,
): Promise<void> {
	const { emission, options } = expansion;
	const targetSectionTipo = locator.section_tipo as string;
	if (isExistenceOnly(options, targetSectionTipo, locator.section_id)) return;
	// under a WITHHOLDING regime the page was record-scoped: content only for an admitted record (RCY-429)
	if (options.withheldRecords !== undefined) {
		assertEmissionScoped(
			'relation_core.expandPortalLocator',
			targetSectionTipo,
			locator.section_id,
		);
	}
	// CANONICAL address for every emission below (the child items, their
	// row anchor and parent_section_id): the stored locator may still hold
	// the legacy string form, so canonicalize ONCE here rather than pass
	// the raw type through. External-service targets ('001338683', 'Q42')
	// are not convertible and keep their own bytes — which is why this is
	// canonicalizeStoredSectionId and not Number()
	// (WC-2026-08-10-section-id-int-canonical; repeals "PHP keeps the
	// locator's raw section_id type").
	const targetSectionId = canonicalizeStoredSectionId(locator.section_id) as number | string;
	const target = await resolvePortalTarget(
		expansion,
		locator,
		targetSectionTipo,
		targetSectionId,
		childShapes.get(targetSectionTipo),
	);
	if (target === null) return;

	// Resolve each child through the SHARED emission path (full model-family
	// logic — relations/media/selects inside a portal render correctly). The
	// items are collected here so the outer-subdatum re-stamp (PHP
	// :2792-2799) can rewrite from_component_tipo/parent_tipo/row_section_id.
	const before = emission.items.length;
	// Keep the locator's RAW id type — components instantiated from a
	// locator inherit its string form (PHP get_subdatum passes it as-is;
	// the dd560 frame's section_id "17976" is the pinned case).
	const targetRow = {
		section_tipo: targetSectionTipo,
		section_id: targetSectionId as number,
	};
	const childScope = portalChildScope(expansion);
	for (const childDdo of expansion.childDdos) {
		await emitPortalChild(expansion, childDdo, locator, target, targetRow, childScope);
	}
	await emitPortalDdinfo(expansion, targetSectionTipo, targetSectionId, before);
	restampPortalChildren(expansion, before, targetSectionId);
}

/**
 * Decides the record a locator's children resolve against: the stored row, or
 * a placeholder when the target has none but its children derive their value.
 * null = skip this locator (no table, or no row and nothing derived).
 */
async function resolvePortalTarget(
	expansion: PortalExpansion,
	locator: Record<string, unknown>,
	targetSectionTipo: string,
	targetSectionId: number | string,
	shape: TargetChildShape | undefined,
): Promise<PortalTarget | null> {
	// A target every one of whose compatible children DERIVES has no stored
	// row to look for — skip the pointless matrix query. Purely an
	// optimisation: the null-record fallback below is what carries
	// correctness, so a mis-declared over-broad ddo costs a query, not a
	// blank cell.
	// `derivedOnly` is true when the target has NO stored row and we are
	// rendering it from a placeholder — the only situation in which a
	// stored-value child cannot resolve. A target that HAS a record (test3,
	// rsc205) never sets it, so no ordinary child is ever refused.
	if (shape?.hasDerived === true && !shape.hasStored) {
		return { record: externalTargetRecord(targetSectionTipo, targetSectionId), derivedOnly: true };
	}
	// No table HERE — a remote section, or one whose declared table this version does
	// not hold: the link shows nothing, and the HOST record still opens (RDA-359).
	const targetTable = await findRecordTable(targetSectionTipo);
	if (targetTable === null) return null;
	// Per-read cached read (targets repeat across a page's rows and nested
	// expansions) — consulted AFTER the null-table early-return, same
	// contract as the bare read it replaces.
	// Only a matrix ADDRESS has a stored row. A non-address id (an external
	// remote id '000012281', verbatim) is never Number()-ed into one — that
	// read local record 12281 and rendered it as the remote record.
	const stored = await loadPortalTarget(
		expansion.emission,
		expansion.options.targetsAsOf,
		locator,
		targetTable,
		targetSectionTipo,
		targetSectionId,
		expansion.childDdos,
	);
	if (stored !== null) return { record: stored, derivedOnly: false };
	// NO STORED ROW. v6 dispatches purely by component MODEL —
	// component_external::get_dato() never reads the record — so a
	// target whose compatible children derive their value still
	// renders; the record was never their source. Every other target
	// keeps the original skip, byte for byte.
	if (shape?.hasDerived !== true) return null;
	return { record: externalTargetRecord(targetSectionTipo, targetSectionId), derivedOnly: true };
}

/**
 * Decides the NESTED scope every child resolves under: this portal's node (whose
 * effective config supplies each child's caller children — the whole
 * injected chain travels in it, so a grandchild declared in the CALLER's
 * map resolves: the numisdata3 list's numisdata77 → numisdata164 → rsc29)
 * and the record-occurrence path (the cycle guard, models/portal.ts).
 * PHP recursion is STRUCTURAL: every child element re-enters its own
 * get_subdatum in EVERY mode but 'solved', so the retired
 * `depth < 4 && (edit || list && ownConfig)` gate is gone (plan E2 — a
 * nested portal in a LIST cell now falls back to its own config). The
 * bounds are MAX_DDO_DEPTH (section/read.ts emitDdoData, the one place
 * every hop passes through) and the per-path record-cycle guard.
 */
function portalChildScope(expansion: PortalExpansion): EmitScope {
	const { emission, portalDdo, row, portalMode, childDdos, options } = expansion;
	return {
		parentNode:
			options.node ??
			rootNodeFor(emission.nodes, portalDdo.tipo, row.section_tipo, portalMode, childDdos),
		path: options.path ?? [],
	};
}

/**
 * Decides whether a child ddo is SKIPPED at this target. PHP get_subdatum
 * groups child ddos BY section_tipo and expands only the ones compatible with
 * the current locator's target (numisdata97 declares numisdata33 → skipped at
 * an object1 target). 'self' and undeclared section_tipos pass (they resolve
 * to the portal targets); a component_dataframe always passes.
 */
function skipsPortalChild(
	childDdo: GoverningDdo,
	childModel: string | null | undefined,
	targetSectionTipo: string,
	targetSectionId: number | string,
	targetIsDerivedOnly: boolean,
): boolean {
	if (!ddoTargetsSection(childDdo, targetSectionTipo) && childModel !== 'component_dataframe') {
		return true;
	}
	// THIS filter is what makes a multi-engine child map safe, and why no
	// api_engine branch is needed anywhere in the read path: a zenon1
	// locator only ever sees the ddos declared at zenon1, an rsc205
	// locator only the dedalo ones. Dispatch stays model-polymorphic.
	//
	// The gate is RECORD ABSENCE, never `properties.api_config`: test3 and
	// rsc205 both carry an api_config and are ordinary sections with rows,
	// so they never reach it and never lose a child.
	if (!targetIsDerivedOnly) return false;
	// With no stored row, only a DERIVED-value model can render.
	// Anything else would be handed the empty placeholder and emit a
	// blank that looks exactly like a genuinely empty field — refuse it
	// loudly instead (a component_dataframe pairs with the MAIN record
	// and is handled by the caller).
	if (childModel === 'component_external' || childModel === 'component_dataframe') return false;
	console.warn(
		`[relations/relation_core] ddo '${childDdo.tipo}' (model ${childModel}) cannot resolve at target '${targetSectionTipo}' id '${String(targetSectionId)}' — that target has no stored record; only a derived model renders there`,
	);
	return true;
}

/**
 * Is a frame child emitted at its paired target? Only a DERIVED child
 * (component_external) on a non-address target (no stored row), and — the
 * nested-emission door (relations/nested_admission.ts) — only when admitted at
 * the TARGET's section, where its value is read from.
 */
async function frameChildEmits(
	emission: EmissionContext,
	frameScope: EmitScope,
	child: GoverningDdo,
	targetSection: string,
	isAddress: boolean,
): Promise<boolean> {
	if (!isAddress && (await getModelByTipo(child.tipo)) !== 'component_external') return false;
	return admitNestedChild(emission, frameScope.parentNode, child, targetSection);
}

/**
 * THE NESTED-EMISSION DOOR at the ONE frame emitter (review fold of RCY-005): a
 * frame is read from the MAIN record, so it is judged at the main's section — for
 * every main (portal, select family, literal). The select family's frames skipped
 * the door: a wrong-section grant (the select's TARGET) read the host's frame.
 * No scope = no element above (nothing to judge against).
 * The actor's own access to the SLOT comes first, whoever named it (permissions.ts
 * isFrameWithheld, at the section its frames are read from): a literal's declared slots reach here without a config line.
 */
async function frameAdmitted(
	emission: EmissionContext,
	scope: EmitScope | undefined,
	frameDdo: GoverningDdo,
	main: { readonly componentTipo: string; readonly section: string },
): Promise<boolean> {
	if (await frameWithheldFromActor(frameDdo, main)) return false;
	return scope === undefined || admitFrameAtMain(emission, scope.parentNode, frameDdo, main);
}

/**
 * The key a frame pairs with on a RELATION main (PHP get_subdatum dataframe
 * branch, class.common.php ~2425-2440: `$locator->id ?? $locator->section_id`):
 * the stored item's `id`, the legacy target section_id for an id-less item.
 * ONE rule for every relation main — the portal expansion and the select
 * family (models/select_family.ts) both pair through it.
 */
export function mainItemPairId(locator: { id?: unknown; section_id?: unknown }): number | string {
	return (locator.id as number | string | undefined) ?? (locator.section_id as number | string);
}

/**
 * THE NESTED-EMISSION DOOR (relations/nested_admission.ts, RCY-005/007/009) for
 * one portal child: it is judged at the section its value is READ from — a
 * frame at the MAIN record's, every other child at the locator target's — never
 * at a section a builder judged it on. And a field ONLY THE CLIENT named is not
 * the link's to show for a record outside the reader's projects
 * (clientOnlyChildWithheld; a frame is the MAIN record's: not judged).
 */
async function portalChildAdmitted(
	expansion: PortalExpansion,
	childScope: EmitScope,
	childDdo: GoverningDdo,
	targetRow: { section_tipo: string; section_id: number },
	isFrame: boolean,
): Promise<boolean> {
	const { emission, row } = expansion;
	const { parentNode } = childScope;
	const readFrom = isFrame ? row.section_tipo : targetRow.section_tipo;
	if (!(await admitNestedChild(emission, parentNode, childDdo, readFrom))) return false;
	return isFrame || !(await clientOnlyChildWithheld(expansion, parentNode, childDdo, targetRow));
}

/** Emits ONE child ddo at a locator's target: a dataframe pairs with the MAIN record, every other model resolves at the target record. */
async function emitPortalChild(
	expansion: PortalExpansion,
	childDdo: GoverningDdo,
	locator: Record<string, unknown>,
	target: PortalTarget,
	targetRow: { section_tipo: string; section_id: number },
	childScope: EmitScope,
): Promise<void> {
	const childModel = await getModelByTipo(childDdo.tipo);
	const targetSectionTipo = targetRow.section_tipo;
	if (
		skipsPortalChild(
			childDdo,
			childModel,
			targetSectionTipo,
			targetRow.section_id,
			target.derivedOnly,
		)
	) {
		return;
	}
	const { emission, portalDdo, portalMode, row, callerTipo, childrenLang, depth } = expansion;
	const isFrame = childModel === 'component_dataframe';
	if (!(await portalChildAdmitted(expansion, childScope, childDdo, targetRow, isFrame))) return;
	// component_dataframe ddos pair with the MAIN record (never the
	// locator target): route to the frame emitter (PHP get_subdatum's
	// dataframe branch — section_id = the caller's record, id_key = the
	// locator's item id).
	if (isFrame) {
		await emitDataframeItem(
			childDdo,
			expansion.record,
			portalDdo.tipo,
			mainItemPairId(locator),
			childDdo.mode ?? portalMode,
			row,
			childrenLang,
			callerTipo,
			emission,
			depth,
			expansion.emitDdo,
			childScope, // the frame resolves its node under this portal's
		);
		return;
	}
	await expansion.emitDdo(
		childDdo,
		expansion.childDdos,
		target.record,
		targetRow,
		'list',
		childrenLang,
		callerTipo,
		emission,
		true,
		depth + 1,
		childScope, // the parent node → grandchildren resolve by the injected chain
	);
}

/**
 * Decides whether this portal cell emits a ddinfo breadcrumb for the target.
 *
 * ddinfo: the HIERARCHY widget (component_autocomplete_hi) appends each
 * thesaurus target's ancestor-breadcrumb item after the term children
 * (PHP dd_info — parent chain + hierarchy label). Plain autocompletes
 * with thesaurus targets (numisdata34 → object1) do NOT emit it.
 * The TM record-snapshot list renders the flat term subdatum only — PHP's
 * service_time_machine cell emits no ddinfo breadcrumb (verified against
 * the live oracle), unlike the edit widget.
 *
 * THE TRIGGER (owner decision (g), 2026-11-03 — the TS gates above are
 * kept, only the trigger moved): the GOVERNING children — the node's
 * effective config, whoever supplied it — declaring `value_with_parents`
 * on a child ddo compatible with the target (portalCellEmitsDdinfo).
 * PHP emits dd_info per vwp ddo, and USER-DEFINED thesauri live in the
 * generic `matrix` table (`tch555`'s `tchi1`), so the vwp test is what
 * reaches them. The pre-existing thesaurus-TABLE branch (a target in a
 * thesaurus table qualifies without a vwp ddo) stays exactly where it
 * applied: children that are the element's OWN, uninjected config — it
 * is not widened to caller-supplied children.
 * The TM check is the READ's data source, not the cell's render mode:
 * dd15 cells now emit mode 'list' like every other list cell
 * (WC-2026-08-14-tm-ddo-mode-retired), so `portalMode !== 'tm'` stopped
 * being able to see a Time Machine cell. This is one of the two sites where
 * 'tm' was a real branch rather than a synonym of 'list'; the suppression
 * itself is unchanged and still oracle-verified.
 */
async function portalEmitsDdinfo(
	expansion: PortalExpansion,
	targetSectionTipo: string,
): Promise<boolean> {
	if (expansion.storedModel !== 'component_autocomplete_hi' || isTimeMachineRead()) return false;
	if (portalCellEmitsDdinfo(expansion.childDdos, targetSectionTipo)) return true;
	if (expansion.options.childrenFromOwnConfig !== true) return false;
	const { isThesaurusTarget } = await import('../resolve/dd_info.ts');
	return isThesaurusTarget(targetSectionTipo);
}

/**
 * Emits the target's ddinfo breadcrumb item when the cell qualifies (portalEmitsDdinfo).
 * `before`: where the emission of this target began (what the reader was served of it).
 */
async function emitPortalDdinfo(
	expansion: PortalExpansion,
	targetSectionTipo: string,
	targetSectionId: number | string,
	before: number,
): Promise<void> {
	if (!(await portalEmitsDdinfo(expansion, targetSectionTipo))) return;
	const stamped = expansion.options.ddinfoBare !== true;
	// ddinfoBare (the component get_data / save-echo surface, PHP
	// component get_json → get_subdatum → get_ddinfo_parents): the item
	// carries ONLY {tipo, section_id, section_tipo, value, parent} — no
	// row stamps — and the chain ends at the ROOT TERM (no trailing
	// hierarchy label). Byte-diffed vs the oracle on rsc92/fr1
	// (2026-07-09). The section-read portal cell keeps the stamped,
	// label-terminated shape.
	const ddInfoItem: Partial<DataItem> = {
		tipo: 'ddinfo',
		section_id: targetSectionId,
		section_tipo: targetSectionTipo,
		value: await buildDdInfoChain(targetSectionTipo, targetSectionId, expansion.childrenLang, {
			withHierarchyLabel: stamped,
			targetServed: servesRecord(
				expansion.emission.items.slice(before),
				targetSectionTipo,
				targetSectionId,
			),
			memo: ddInfoMemoOf(expansion.emission),
		}),
		parent: expansion.portalDdo.tipo,
	};
	if (stamped) {
		ddInfoItem.row_section_id = expansion.row.section_id;
		ddInfoItem.parent_tipo = expansion.callerTipo;
	}
	// A breadcrumb carries none of a value item's own keys (mode, lang, entries).
	const item = ddInfoItem as DataItem;
	expansion.emission.markStamped(item);
	expansion.emission.items.push(item);
}

/** The outer-subdatum re-stamp (PHP :2792-2799) of every item this locator emitted from index `before` on. */
function restampPortalChildren(
	expansion: PortalExpansion,
	before: number,
	targetSectionId: number | string,
): void {
	const { emission } = expansion;
	for (let i = before; i < emission.items.length; i++) {
		const childItem = emission.items[i] as DataItem;
		if (emission.isStamped(childItem)) {
			restampNestedChild(expansion, childItem);
			continue;
		}
		stampPortalChild(expansion, childItem, targetSectionId);
	}
}

/** Re-anchors an item a deeper expansion already stamped: only its row anchor and outward parent move. */
function restampNestedChild(expansion: PortalExpansion, childItem: DataItem): void {
	const { options } = expansion;
	// The BARE ddinfo (component get_data / save echo) carries no row
	// stamps at all — PHP get_ddinfo_parents emits exactly
	// {tipo, section_id, section_tipo, value, parent} (byte-diffed
	// 2026-07-09); skip the anchor/parent rewrite entirely.
	if (options.ddinfoBare === true && childItem.tipo === 'ddinfo') return;
	// A deeper expansion already fixed this item's identity — PHP keeps
	// the NESTED creating portal's from_component_tipo; only the row
	// anchor and outward parent rewrite.
	childItem.row_section_id = options.childRowFromTarget
		? childItem.row_section_id
		: expansion.row.section_id;
	childItem.parent_tipo = expansion.callerTipo;
}

/** Stamps a fresh child item with this portal's identity and the row it belongs to. */
function stampPortalChild(
	expansion: PortalExpansion,
	childItem: DataItem,
	targetSectionId: number | string,
): void {
	const { options } = expansion;
	childItem.from_component_tipo = expansion.portalDdo.tipo; // the CREATING portal (PHP :2684)
	childItem.section_id = targetSectionId; // canonical (see the expansion head)
	// get_data children belong to the OUTER record; resolve_data children
	// (injected locators, no outer record) belong to their TARGET.
	childItem.row_section_id = options.childRowFromTarget
		? targetSectionId
		: expansion.row.section_id;
	// parent_section_id on children is FLOW-specific (both pinned live):
	// resolve_data (search chips) stamps it on ENTRY-CARRYING children —
	// PHP's !empty($value) test, i.e. a non-empty entries array (since
	// WC-001 unified empty entries on [], a null check would stamp
	// every child); get_data does NOT — there it is portal-item
	// decoration only (nested portal items carry it from their OWN
	// expansion). The authentic-capture replay + resolve_data gates pin
	// both sides.
	if (
		options.stampParentSectionId === true &&
		Array.isArray(childItem.entries) &&
		childItem.entries.length > 0
	) {
		childItem.parent_section_id = targetSectionId;
	}
	childItem.parent_tipo = expansion.callerTipo;
	expansion.emission.markStamped(childItem);
}

/**
 * The record a frame bag is read from (emitDataframeItem). It lives on the
 * record of the ddo's DECLARED section_tipo (PHP builds the component_dataframe
 * instance with the ddo's scalar section_tipo + the caller's section_id).
 * Components shared across sections may anchor their frames on a SIBLING
 * record: numisdata75 in a numisdata3 read stores its numisdata1531/1532 frames
 * on the numisdata4 record with the SAME section_id. 'self'/undeclared reads
 * the main record.
 *
 * Under a TM bound (`asOf`, the subject's own frames only: `mainRecord` is
 * the emission ROOT) the record is addressed by the SUBJECT (frame_as_of.ts
 * subjectRowOf): in the dd15 history list `mainRecord` is the virtual row
 * record standing in for it, whose own section/id address nothing. A sibling bag is then read AS OF the bound (the
 * main's own slots are already grafted into `mainRecord`: applyTmGraft on a
 * preview, the list's row frame state).
 */
async function frameBagRecord(
	emission: EmissionContext,
	frameDdo: GoverningDdo,
	mainRecord: MatrixRecord,
	mainComponentTipo: string,
	row: { section_tipo: string; section_id: number },
	bound: FrameBound | null,
): Promise<MatrixRecord | null> {
	const subject = bound?.module.subjectRowOf(bound.asOf, mainRecord) ?? {
		section_tipo: mainRecord.section_tipo,
		section_id: row.section_id,
	};
	// The main record itself (a literal main's undeclared slot names it) or the
	// subject it stands for holds the bag; any other section is a sibling.
	const declared = siblingFrameSection(frameDdo, [subject.section_tipo, mainRecord.section_tipo]);
	if (declared === null) return mainRecord;
	const frameTable = await findRecordTable(declared);
	if (frameTable === null) return null;
	const anchor = { sectionTipo: declared, sectionId: Number(subject.section_id) };
	// A SIBLING bag is ANOTHER record's content (RCZ-026): the frame door judged
	// the main section, the column gate the component grant at the sibling —
	// neither asked whether the caller may read <sibling>/<id>. Out of scope →
	// no bag (the frame emits empty, like a record with no frames).
	if (!(await siblingBagReadable(emission, anchor))) return null;
	assertEmissionScoped('relation_core.frameBagRecord', anchor.sectionTipo, anchor.sectionId);
	const live = await loadRecordCached(emission, frameTable, declared, anchor.sectionId);
	if (bound === null) return live;
	return bound.module.frameBagAsOf(
		emission,
		anchor,
		live,
		mainComponentTipo,
		frameDdo.tipo,
		bound.asOf,
	);
}

/** Per-emission verdicts of the sibling-bag scope (one probe per sibling record). */
const SIBLING_BAG_SCOPE = Symbol('relation_core.sibling_bag_scope');

/**
 * May the current principal read the sibling record holding a frame bag? The
 * ONE withholding boundary (currentRecordWithholding: unscoped for internal
 * reads and an unrestricted global admin), memoised per emission so a page of
 * rows × locators asks each sibling record once.
 */
async function siblingBagReadable(
	emission: EmissionContext,
	anchor: { sectionTipo: string; sectionId: number },
): Promise<boolean> {
	let verdicts = emission.scratch.get(SIBLING_BAG_SCOPE) as
		| Map<string, Promise<boolean>>
		| undefined;
	if (verdicts === undefined) {
		verdicts = new Map();
		emission.scratch.set(SIBLING_BAG_SCOPE, verdicts);
	}
	const key = `${anchor.sectionTipo}/${anchor.sectionId}`;
	let verdict = verdicts.get(key);
	if (verdict === undefined) {
		verdict = currentRecordWithholding().then(async (withhold) => {
			if (withhold === undefined) return true;
			const locator = { section_tipo: anchor.sectionTipo, section_id: anchor.sectionId };
			return (await withhold([locator])).size === 0;
		});
		verdicts.set(key, verdict);
	}
	return verdict;
}

/** A frame emission's TM bound and the (lazily loaded) module that reads it. */
interface FrameBound {
	asOf: TmAsOf;
	module: typeof import('../tm_record/frame_as_of.ts');
}

/** The frame ddo's declared section when it is a SIBLING (none of `ownSections`); null = the main record holds the bag. */
function siblingFrameSection(
	frameDdo: GoverningDdo,
	ownSections: readonly string[],
): string | null {
	const declared = Array.isArray(frameDdo.section_tipo)
		? frameDdo.section_tipo[0]
		: frameDdo.section_tipo;
	if (typeof declared !== 'string' || declared === 'self' || ownSections.includes(declared)) {
		return null;
	}
	return declared;
}

/** A frame that declares no page size pairs ONE entry per main item (the engine's frame default, kept as it was). */
const FRAME_DEFAULT_PAGE_LIMIT = 1;

/**
 * The frames of `bag` paired to one item of `mainTipo`. Stored frames name the DATA tipo of
 * their main; the wire names the main the client holds — a component_alias's own tipo
 * (RDA-644): its editor pairs by it.
 */
async function framesOfMain<Entry extends object>(
	bag: readonly Entry[],
	mainTipo: string,
	pairId: number | string,
): Promise<Entry[]> {
	const dataTipo = await resolveDataTipo(mainTipo);
	return bag
		.filter((entry) => dataframeEntryMatches(entry, dataTipo, pairId))
		.map((entry) => ({ ...entry, main_component_tipo: mainTipo }));
}

/**
 * component_dataframe slot (PHP get_subdatum's dataframe branch + the frame's
 * own json): the frame pairs with the MAIN record — entries are the main
 * record's relation[frameTipo] dd490 locators matching this main component
 * and the paired item id (id_key), paged by the frame's OWN config limit.
 * Emitted even when empty (entries [], total 0 — numisdata1447). The frame's
 * config children (rsc1246 mode edit) resolve at each paired entry's target,
 * stamped from_component_tipo = the frame.
 */
export async function emitDataframeItem(
	frameDdo: GoverningDdo,
	mainRecord: MatrixRecord,
	mainComponentTipo: string,
	pairId: number | string,
	frameModeIn: string,
	row: { section_tipo: string; section_id: number },
	requestLang: string,
	callerTipo: string,
	emission: EmissionContext,
	depth: number,
	emitDdo: EmitDdoFn,
	scope?: EmitScope,
): Promise<void> {
	const main = { componentTipo: mainComponentTipo, section: row.section_tipo };
	if (!(await frameAdmitted(emission, scope, frameDdo, main))) return;
	// THE FRAME'S NODE (element_node.ts resolveElement) — a component_dataframe
	// is an element like any other in PHP get_subdatum (class.common.php
	// :2512-2681): its governing ddo's `limit` is its page size (:2592-2596)
	// and its caller's children are injected per engine and slot (:2603-2681).
	// The parent is the node of the element the frame pairs with: the portal's
	// node under a relation main, the literal's node under a literal main
	// (section/read.ts emitDdoData resolves it under ITS caller, so a caller map
	// naming the frame's children under the literal reaches the frame too).
	// Null only where there is no element above at all.
	const frameSectionTipo =
		(Array.isArray(frameDdo.section_tipo) ? frameDdo.section_tipo[0] : frameDdo.section_tipo) ??
		row.section_tipo;
	const frameNode = await resolveElement({
		ddo: frameDdo,
		parentNode: scope?.parentNode ?? null,
		ownerSectionTipo: frameSectionTipo,
		ownerSectionId: row.section_id,
		mode: frameModeIn,
		lang: requestLang,
		registry: emission.nodes,
		model: 'component_dataframe',
	});
	// Children: the frame NODE's direct data children — flatten(show + hide) of
	// its effectiveConfig (element_node.ts nodeDataChildren), the SAME build its
	// context serialises from (node_contexts.ts). Caller-injected or own, one
	// source: never a second raw read of the frame's properties.
	// A child is carried WHOLE (element_node.ts dataChildDdo: limit, view,
	// parent_grouper, properties, value_with_parents) — it is the child's
	// GOVERNING ddo, and the child's own node reads its page size and governing
	// fields from it (a caller `limit: 2` on a frame child portal is that
	// portal's page).
	const frameChildren: GoverningDdo[] = frameNode.children.map((child) => {
		const { mode, lang, ...rest } = child;
		return {
			...rest,
			tipo: child.tipo,
			...(typeof mode === 'string' ? { mode } : {}),
			...(typeof lang === 'string' ? { lang } : {}),
		};
	});
	// Page size: the node's list page (governing limit, else its own
	// show.sqo_config.limit ?? sqo.limit), else the frame default of ONE entry.
	const frameLimit = nodeListPageLimit(frameNode) ?? FRAME_DEFAULT_PAGE_LIMIT;
	const frameScope: EmitScope = { parentNode: frameNode, path: scope?.path ?? [] };
	// DEPTH BOUND (element_node.ts MAX_DDO_DEPTH) — the frame's children sit one
	// hop deeper. The portal resolver is not on this hop, so the frame applies
	// the same rule itself: an ONTOLOGY-driven chain stops here with a typed
	// notice (the frame item still emits, the rest of the read completes); a
	// CLIENT-map-driven one goes on to emitDdoData's loud refusal.
	const atDepthBound = depth + 1 > MAX_DDO_DEPTH && frameNode.childOrigin !== 'client';
	// TM PREVIEW / HISTORY-LIST ROW: the subject's own frames read AS OF the
	// row (WC-2026-09-29-tm-preview-frame-children-as-of) — the sibling bag and
	// the frame children. Null for every other read, and for every NESTED
	// dataframe (a main record other than the emission root — the subject's own
	// record met again nested included; confinement: frameTargetsAsOf).
	const asOfModule = emission.tmAsOf === null ? null : await import('../tm_record/frame_as_of.ts');
	const asOf =
		asOfModule === null
			? null
			: await asOfModule.frameTargetsAsOf(emission, mainComponentTipo, mainRecord);
	const bound: FrameBound | null =
		asOf !== null && asOfModule !== null ? { asOf, module: asOfModule } : null;
	const bagRecord = await frameBagRecord(
		emission,
		frameDdo,
		mainRecord,
		mainComponentTipo,
		row,
		bound,
	);
	// component_alias data key (WC-020) — uniformity; no live alias targets a frame.
	// KEPT UNION below: the raw stored dataframe bag — unswept rows still hold
	// the legacy string id, and a frame paired to an external target holds that
	// service's non-convertible remote id. Entries are re-emitted VERBATIM.
	const bag =
		((bagRecord?.columns.relation as Record<string, unknown[]> | null)?.[
			await resolveDataTipo(frameDdo.tipo)
		] as
			| {
					id_key?: number | string;
					main_component_tipo?: string;
					section_tipo?: string;
					section_id?: number | string;
			  }[]
			| undefined) ?? [];
	const matched = await framesOfMain(bag, mainComponentTipo, pairId);
	const page = matched.slice(0, frameLimit).map((entry, index) => ({
		...entry,
		paginated_key: index,
	}));
	const frames = await judgedFramePage(page, frameModeIn, emission);
	const item = buildDataItem(
		frameDdo.tipo,
		// Frame ddos are caller-scoped: a single declared section (never a
		// multi-target array) or the host row's section.
		(Array.isArray(frameDdo.section_tipo) ? frameDdo.section_tipo[0] : frameDdo.section_tipo) ??
			row.section_tipo,
		row.section_id,
		frameModeIn,
		'lg-nolan',
		frames.entries, // [] when empty — the frame item ALWAYS emits
	);
	item.pagination = { total: matched.length, limit: frameLimit, offset: 0 };
	item.from_component_tipo = mainComponentTipo;
	// The pairing context rides ON the frame item (PHP: the caller-aware
	// component_dataframe instance stamps its dataframe_caller onto the data
	// item — id_key as INT + the main component; the resolve_data empty-slot
	// items pinned the same shape).
	item.id_key = Number(pairId);
	item.main_component_tipo = mainComponentTipo;
	item.row_section_id = row.section_id;
	item.parent_tipo = callerTipo;
	emission.markStamped(item);
	// The frame item projects the frame's node (its context reads this config).
	emission.nodes.bindItem(item, frameNode);
	emission.items.push(item);

	if (atDepthBound) {
		if (page.length > 0 && frameChildren.length > 0) {
			emission.nodes.addNotices([await depthBoundNotice(row, frameDdo.tipo, depth)]);
		}
		return;
	}
	// Frame children at each paired target (frame config modes AS DECLARED).
	for (const entry of frames.expandable) {
		const targetSection = entry.section_tipo;
		const targetId = entry.section_id;
		if (typeof targetSection !== 'string' || targetId === undefined) continue;
		const table = await findRecordTable(targetSection);
		if (table === null) continue;
		// A matrix ADDRESS reads its stored row; anything else (an external remote
		// id, verbatim — never Number()-ed into a different local record) has none,
		// and only a DERIVED child (component_external) can render there, on the
		// identity-only placeholder — the portal expansion's rule.
		const frameTargetId = canonicalizeStoredSectionId(targetId) as number | string;
		const isAddress = isSectionId(frameTargetId);
		// TM preview: an addressed target reads its frame children AS OF the bound.
		const targetRecord = !isAddress
			? externalTargetRecord(targetSection, frameTargetId)
			: asOf !== null && asOfModule !== null
				? await asOfModule.loadFrameTargetAsOf(
						emission,
						table,
						targetSection,
						frameTargetId as number,
						asOf,
						frameChildren.map((child) => child.tipo),
					)
				: await loadRecordCached(emission, table, targetSection, frameTargetId as number);
		if (targetRecord === null) continue;
		for (const child of frameChildren) {
			if (!(await frameChildEmits(emission, frameScope, child, targetSection, isAddress))) {
				continue;
			}
			// Frame config children default to LIST mode (dd1715); declared modes
			// pass through (rsc1246 edit).
			const childMode = child.mode ?? 'list';
			const before = emission.items.length;
			await emitDdo(
				{
					...child,
					tipo: child.tipo,
					section_tipo: targetSection,
					parent: frameDdo.tipo,
					mode: childMode,
					lang: child.lang,
				},
				[],
				targetRecord,
				{ section_tipo: targetSection, section_id: frameTargetId as number },
				childMode,
				requestLang,
				callerTipo,
				emission,
				// A frame child resolves its node like every other element: its OWN
				// config with the frame's children injected per slot (PHP
				// component_dataframe_json.php:221 → get_subdatum :2603-2681 keeps a
				// child's own slots wherever the caller supplied none) — a frame
				// child portal expands its own children. Bounded by MAX_DDO_DEPTH
				// and the per-path record-cycle guard like any portal.
				true,
				depth + 1,
				frameScope, // a frame child resolves its node under the frame's
			);
			for (let i = before; i < emission.items.length; i++) {
				const childItem = emission.items[i] as DataItem;
				if (emission.isStamped(childItem)) {
					// A DEEPER expansion (a frame child portal's own children, a nested
					// frame) already fixed this item's identity — keep its creating
					// element and record (PHP keeps the NESTED creator's
					// from_component_tipo, as expandPortal's re-stamp does); only the
					// row anchor and the outward parent rewrite.
					childItem.row_section_id = row.section_id;
					childItem.parent_tipo = callerTipo;
					continue;
				}
				childItem.from_component_tipo = frameDdo.tipo;
				childItem.section_id = targetId; // keep the entry's raw id type
				childItem.row_section_id = row.section_id;
				childItem.parent_tipo = callerTipo;
				(childItem as DataItem & { parent?: string }).parent = frameDdo.tipo;
				emission.markStamped(childItem);
			}
		}
	}
}

/**
 * RELATION SAVE HOOKS (RELATIONS_SPEC.md §2/§8.7) — the write-side
 * particularities of the relation family, consumed by the generic component
 * save pipeline (section/record/save_component.ts):
 *
 * - sort_data: absolute-position locator move, validated against the stored
 *   item (PHP component_common::update_data_value 'sort_data');
 * - sort_by_column: property-gated reorder of the stored locators by a
 *   target-section column search (PHP
 *   component_relation_common::sort_data_by_column, :3310);
 * - add_new_element: create a target record inheriting the HOST's projects
 *   filter, then append the link locator (PHP
 *   component_relation_common::add_new_element, :3770 — the §8.7
 *   filter-inheritance security carry-over);
 * - the relation_search ancestor-index DERIVATION for the legacy
 *   component_autocomplete_hi model (hierarchical 'search Spain matches
 *   Madrid' index) — derived here, WRITTEN by the record-write chokepoint;
 * - delete_locator: the dd_component_portal_api partial-locator removal.
 *
 * Phase A: verbatim strangler extraction — semantics unchanged. Phase C adds
 * dataframe saves (id_key stamping + test_equal_properties dedup); Phase D
 * adds the children write-redirect-to-parent.
 *
 * The sort matcher runs the LOCATOR LAW (S2-03/S2-04 per DEC-21):
 * locator::compare_locators over PHP's exact 4-property list
 * (class.component_common.php:4424-4428) — section_id loose-numeric, every
 * other property strict AND present-on-both — so TS rejects exactly the
 * stale-drag/type-drift reorders the PHP oracle rejects. The item moved is the
 * STORED one, whole (PHP persists the bare client value after the same
 * validation): the client's copy only names it, so it can neither strip nor
 * replace a stored property, which protects id_key dataframe pairing, the item
 * laws and inverse-ref cleanup.
 * delete_locator was ALIGNED to compareLocators earlier (S1-06): the loose
 * matcher over-deleted (stored '7' vs sent 7) against the oracle.
 */

import { getComponentModel, isLangSlicedKey, isMonovalueModel } from '../components/registry.ts';
import { isObjectLike } from '../concepts/guards.ts';
import {
	compareLocators,
	isLocatorInArray,
	type Locator,
	locatorAddressKey,
	locatorSchema,
	noLongerLinked,
	READ_TIME_LOCATOR_KEYS,
} from '../concepts/locator.ts';
import { canonicalizeStoredSectionId } from '../concepts/section_id.ts';
import {
	type DataframePairing,
	dataframeEntriesEqual,
	dataframeEntryKey,
	dataframeEntryMatches,
	isDataframeEntry,
	normalizeDataframeEntry,
} from '../concepts/subdatum.ts';
import type { MatrixJsonbColumn } from '../db/matrix.ts';
import { sql, withTransaction } from '../db/postgres.ts';
import { DedaloError } from '../errors/index.ts';
import { resolveDataTipo } from '../ontology/alias.ts';
import { getNode } from '../ontology/resolver.ts';
import { parentChainsOf } from '../resolve/dd_info.ts';
import { refuseAddedRelationLocator } from '../security/added_relation_locators.ts';
import { recordAllowList } from '../security/filter_records.ts';
import { type Principal, resolvePrincipal } from '../security/permissions.ts';
import type { RecordGrant } from '../security/write_door.ts';
import {
	applyDataframeDeletePolicy,
	type DataframeTarget,
	dataframeDeletePolicyOf,
	dataframeTargetsOf,
	frameMainLevel,
} from './dataframe.ts';
import {
	historyStamp,
	isFrameEntry,
	mainsOfSlotChange,
	readMainSlots,
	recordKeyChangeRows,
} from './dataframe_slots.ts';
import { componentDeclaresOrder } from './order_locators.ts';
import {
	inCapScope,
	isTargetAllowed,
	isTermSelectable,
	type PickerConstraint,
	type PickerConstraintReader,
	pickerConstraintReader,
} from './picker_constraint.ts';

export interface SortDataChange {
	value: Record<string, unknown> | null;
	/** Wire-typed `unknown` on purpose: the server range-checks, never trusts (see sortDataKeyRefusal). */
	source_key: unknown;
	target_key: unknown;
}

/** Can `key` address one of `length` stored items? JSON number, integer, in [0, length-1]. */
function isItemIndex(key: unknown, length: number): key is number {
	return typeof key === 'number' && Number.isInteger(key) && key >= 0 && key < length;
}

/**
 * Which key of a sort_data change cannot address the `length` stored items —
 * `'source_key'`, `'target_key'` — or null when both can.
 *
 * STRICT on purpose: every client door (drag_and_drop on_drop, the dblclick
 * position input in render_edit_component_portal, component_portal.sort_data)
 * sends JSON numbers, so NO coercion is applied — `'2'`, `''`, `null`, `true`
 * are refused, not read as 2 / 0 / 0 / 1 (Number() coercion let a malformed
 * payload pass the locator gate at index 0/1). An out-of-range, negative,
 * fractional or NaN target used to never match in the rebuild loop: the moved
 * locator was dropped and the relation SILENTLY DELETED with ok:true
 * (WC-2026-10-30-sort-data-key-range).
 */
export function sortDataKeyRefusal(
	length: number,
	change: { source_key?: unknown; target_key?: unknown },
): 'source_key' | 'target_key' | null {
	if (!isItemIndex(change.source_key, length)) return 'source_key';
	if (!isItemIndex(change.target_key, length)) return 'target_key';
	return null;
}

/**
 * The save door's typed refusal for a malformed sort_data key: a CALLER fault
 * (`request.invalid_data`, 400 — the code every malformed `changed_data` change
 * answers), distinct from the locator-mismatch refusal (stale drag), which
 * stays the `applySortData` null channel. Called by saveComponentData BEFORE
 * applySortData; throwing inside the save transaction rolls it back (nothing
 * absorbed, ERRORS_SPEC §8).
 */
export function assertSortDataKeys(
	length: number,
	change: { source_key?: unknown; target_key?: unknown },
	coordinates: { tipo: string; section_tipo: string; section_id: number },
): void {
	const refused = sortDataKeyRefusal(length, change);
	if (refused === null) return;
	throw new DedaloError('request.invalid_data', {
		message: `saveComponentData: sort_data ${refused} must be an integer in [0, ${length - 1}] for component '${coordinates.tipo}' (got ${typeof change[refused]})`,
		coordinates: { ...coordinates, action: 'sort_data', key: refused, items_length: length },
	});
}

/**
 * PHP update_data_value 'sort_data': range-check both keys (sortDataKeyRefusal
 * — strict JSON integers inside the stored array), validate the client's
 * locator against the stored item at source_key (locator law — see the module
 * header), then rebuild the array with the STORED item moved, never the client's
 * copy of it (change_items.ts: sort_data carries no item) — it lands BEFORE the target
 * when moving up, AFTER it when moving down; source == target is a no-op copy.
 * Returns null on any validation failure (PHP returns false) and, as
 * defence-in-depth, when the rebuilt array would not hold exactly as many items
 * as the stored one — a reorder can never add or drop a locator.
 */
export function applySortData(items: unknown[], change: SortDataChange): unknown[] | null {
	if (sortDataKeyRefusal(items.length, change) !== null) return null;
	const sourceKey = change.source_key as number;
	const targetKey = change.target_key as number;
	const value = change.value;
	const source = items[sourceKey] as Record<string, unknown> | undefined;
	if (source === undefined || source === null || value === null) return null;
	// PHP :4424: locator::compare_locators($db_value, $client_value,
	// ['section_id','section_tipo','from_component_tipo','tag_id']).
	if (
		!compareLocators(source as never, value as never, [
			'section_id',
			'section_tipo',
			'from_component_tipo',
			'tag_id',
		])
	) {
		return null;
	}
	// A reorder MOVES the stored item; the client value only named it, in the gate
	// above. It used to be spread over the stored item, so its `id`, `type`, `lang`
	// or `value` was written past every item law (RDA-022): an id at the int4
	// ceiling left the component unable to mint another item.
	const { paginated_key: _paginatedKey, ...moved } = source;
	if (sourceKey === targetKey) return [...items];
	const rebuilt: unknown[] = [];
	items.forEach((current, key) => {
		if (key === sourceKey) return;
		if (key === targetKey && targetKey < sourceKey) {
			rebuilt.push(moved, current);
			return;
		}
		if (key === targetKey && targetKey > sourceKey) {
			rebuilt.push(current, moved);
			return;
		}
		rebuilt.push(current);
	});
	return rebuilt.length === items.length ? rebuilt : null;
}

/**
 * portal order model (WC-2026-10-31-portal-order-model; WC-048 addendum): a portal
 * whose columns declare `order` stores THAT order — the record-write chokepoint
 * sorts it on every write (section_record/record_write.ts applyKeySaveRules), so
 * a user reorder (`sort_data` drag, `sort_by_column` "save current order") would
 * answer ok and change nothing. Refused typed instead, BEFORE anything moves:
 * `request.invalid_data`, reason `declared_order`. A TEMPORARY `view_order`
 * read stays allowed (order_locators.ts orderLocatorsByViewOrder).
 *
 * CLIENT HALF NOT SHIPPED YET (OPEN — WC-2026-10-31-portal-order-model, "Client
 * status"): the client gating is stage O2, landing in the same release before
 * any push. Until then the shipped client does not read `context.declared_order`
 * on these paths — the header sort button still sends the persisted
 * `sort_by_column`, the drag handle's double-click change-order modal still
 * sends `sort_data`, and nothing sends `sqo.view_order` — so a header-click save
 * or a drag-handle double-click on a declared-order portal gets THIS
 * `declared_order` refusal (an error toast on a control the UI offers; nothing
 * moves, nothing is lost): the contract, not only a backstop.
 */
export async function assertNoDeclaredOrder(
	componentTipo: string,
	action: string,
	coordinates: { tipo: string; section_tipo: string; section_id: number },
): Promise<void> {
	if (!(await componentDeclaresOrder(componentTipo, coordinates.section_tipo))) return;
	throw new DedaloError('request.invalid_data', {
		message: `saveComponentData: ${action} refused for component '${componentTipo}' — it declares a column order (the stored order is the declared one)`,
		coordinates: { ...coordinates, action, reason: 'declared_order' },
	});
}

export interface SortByColumnChange {
	component_tipo: string;
	direction: string;
}

/**
 * Persistent user reorder of the stored locators by a column (v7 per-ddo model,
 * WC-048): gated by the COLUMN ddo's own `sort_by_column: true` — the top-level
 * `properties.sort_by_column` (true | allowlist array) is GONE, the capability
 * is declared on the `show.ddo_map` entry itself. The column must be a show
 * ddo_map entry of the component's own edit config; the stored locators reorder
 * by a target-section search ordered on that column (unranked locators keep
 * relative order at the END). PHP ancestor: component_relation_common::
 * sort_data_by_column (reference only — TS diverges to the ddo-level gate).
 */
export async function applySortByColumn(
	items: unknown[],
	change: SortByColumnChange,
	componentTipo: string,
	sectionTipo: string,
): Promise<unknown[] | null> {
	const { getNode } = await import('../ontology/resolver.ts');
	const node = await getNode(componentTipo);

	const direction = String(change.direction ?? '').toUpperCase();
	if (direction !== 'ASC' && direction !== 'DESC') return null;

	const columnTipo = String(change.component_tipo ?? '');
	const { buildRequestConfigForElement } = await import('./request_config/build.ts');
	const config = await buildRequestConfigForElement(node?.properties ?? null, {
		ownerTipo: componentTipo,
		ownerSectionTipo: sectionTipo,
		mode: 'edit',
		ownerIsSection: false,
	});
	const ddo = (config[0]?.show?.ddo_map ?? []).find((entry) => entry.tipo === columnTipo);
	if (ddo === undefined) return null;
	// Per-ddo opt-in: the column must declare `sort_by_column: true`.
	if ((ddo as { sort_by_column?: unknown }).sort_by_column !== true) return null;

	// The ranking scope is the TARGET section(s) — where the linked records
	// live — read from the locators, NOT the caller `sectionTipo`. A portal
	// column's `section_tipo: 'self'` means its target; resolving 'self' to the
	// caller searched the wrong table and ranked nothing.
	const { rankLocatorsByColumns, locatorTargetSections, buildOrderEntries } = await import(
		'./order_locators.ts'
	);
	const targets = locatorTargetSections(items);
	const firstTarget = targets[0];
	if (firstTarget === undefined) return null;

	// Resolve the per-MODEL order path (relation columns join to the linked
	// leaf, not a non-existent `.value` on the locator).
	const order = await buildOrderEntries([{ componentTipo: columnTipo, direction }], firstTarget);
	if (order.length === 0) return null;
	return rankLocatorsByColumns(items, targets, order);
}

/**
 * The project locators a portal "+" hands its new target record (PHP
 * component_common::get_current_section_filter_data, :5141-5212):
 *
 *  - the host section IS the projects section (dd153) → the host RECORD is the
 *    project ("project of projects": a sub-project inherits its parent);
 *  - otherwise the host's own component_filter locators, INTERSECTED with the
 *    caller's authorized projects ("only intersections are accepted") — a
 *    cataloguer must never mint a record into a project they cannot see;
 *  - nothing left → [], and add_new_element's OWN empty branch takes over.
 *
 * The intersection is the half TS was missing; the fallback used to be a
 * HARDCODED `dd153/1` that ignored DEDALO_DEFAULT_PROJECT entirely.
 *
 * THE EMPTY CASE IS NOT THE CREATE DOOR'S CASCADE. PHP add_new_element
 * (component_relation_common.php:3798-3813) handles it inline with
 * DEDALO_SECTION_PROJECTS_TIPO / DEDALO_DEFAULT_PROJECT / the filter relation
 * type; it never calls component_filter::get_default_data_for_user, so the
 * caller's own FIRST project — which IS the create door's answer for a
 * non-admin — is deliberately not used here. Falling through to
 * resolveDefaultFilterData was an undeclared divergence (a non-admin's
 * unreachable-host "+" silently landed in their first project instead of the
 * default one). See defaultProjectFilterData below.
 *
 * NOTE the further asymmetry, also PHP's: `get_current_section_filter_data` has
 * NO global-admin exemption, while `get_default_data_for_user` does. An admin
 * carries no dd170 locators, so the intersection empties and the new record
 * lands in DEDALO_DEFAULT_PROJECT rather than the host's project — pinned by
 * portal_edit_writes_native.test.ts. Do not "fix" it without a WC entry.
 */
async function inheritedHostFilterData(
	sectionTipo: string,
	sectionId: number,
	userId: number,
): Promise<Record<string, unknown>[]> {
	const { config } = await import('../../config/config.ts');
	const { getComponentFilterTipo, getMatrixTableFromTipo } = await import(
		'../ontology/resolver.ts'
	);

	if (sectionTipo === config.features.filterSectionTipo) {
		// PHP :5150-5158 — the host record itself is the project.
		return [
			{
				section_tipo: config.features.filterSectionTipo,
				// int-canonical stored address (WC-2026-08-10-section-id-int-canonical).
				section_id: sectionId,
				type: 'dd675',
			},
		];
	}

	const hostFilterTipo = await getComponentFilterTipo(sectionTipo);
	if (hostFilterTipo === null) return [];
	const hostTable = await getMatrixTableFromTipo(sectionTipo);
	if (hostTable === null) return [];
	const { readMatrixRecord } = await import('../db/matrix.ts');
	const hostRecord = await readMatrixRecord(hostTable, sectionTipo, sectionId);
	const stored =
		((hostRecord?.columns.relation as Record<string, unknown[]> | null)?.[hostFilterTipo] as Record<
			string,
			unknown
		>[]) ?? [];
	if (stored.length === 0) return [];

	// Intersect with the CALLER's projects (PHP :5199-5205, in_array_locator
	// over [section_tipo, section_id] — the locator law, loose section_id).
	const { getUserProjects } = await import('../security/permissions.ts');
	const userProjects = (await getUserProjects(userId)).map((projectId) => ({
		section_tipo: config.features.filterSectionTipo,
		// Canonical int form; the compare itself is loose on section_id anyway.
		section_id: projectId,
	}));
	return stored.filter((locator) =>
		isLocatorInArray(locator as never, userProjects as never[], ['section_tipo', 'section_id']),
	);
}

/**
 * PHP add_new_element's own empty-filter branch (:3798-3813): when
 * get_current_section_filter_data yields nothing — an empty intersection, a
 * host with no projects, a host section with no component_filter, or a TEMPORAL
 * instance (`is_temporal===true` short-circuits it to null) — the new record
 * gets the CONFIGURED default project, built from
 * DEDALO_SECTION_PROJECTS_TIPO / DEDALO_DEFAULT_PROJECT /
 * DEDALO_RELATION_TYPE_FILTER. `from_component_tipo` and `id` are stamped by
 * the create door (stampFilterData), exactly as PHP re-stamps them at :3833.
 */
async function defaultProjectFilterData(): Promise<Record<string, unknown>[]> {
	const { config } = await import('../../config/config.ts');
	const { RELATION_TYPE_FILTER } = await import('../section/record/record_defaults.ts');
	return [
		{
			section_tipo: config.features.filterSectionTipo,
			// int-canonical stored address (WC-2026-08-10-section-id-int-canonical).
			section_id: config.features.defaultProject,
			type: RELATION_TYPE_FILTER,
		},
	];
}

/**
 * How an add_new_element is authorized (applyAddNewElement's `access`):
 * - `create` — a USER door (portal / select save, temporal, children "+"): the
 *   NEW-BUTTON predicate on the target (write_door.ts authorizeRecordCreate),
 *   then the membership the door declares ('target_sections' for a
 *   portal/select and the temporal door; 'structural' for a door that proved
 *   the target itself — the children write-through's assertChildSection).
 *   `principal` absent → the request scope's, else the superuser (D5 (a)).
 * - `tool` — a TOOL's server code driving a portal create (tool_import_files,
 *   tool_posterframe, tool_numisdata_acquisition — D3 REVISED 2026-11-10): the
 *   SECTION-LEVEL create (write_door.ts authorizeSectionCreate), then the
 *   target_sections membership — NO New-button half (an import creates media
 *   records the way the tool's own create doors do). UNFORGEABLE: the value
 *   carries a module-private symbol brand only {@link toolAddNewElementAccess}
 *   mints, so a JSON payload — which cannot carry a symbol — can never select
 *   it, and applyAddNewElement refuses an unbranded `tool` access loudly. The
 *   census (create_door_census_tripwire) pins WHO mints it: tool server code only.
 * - `system` — an engine convergence minting a record no user chose; the
 *   reason is required so the census can read it.
 */
const TOOL_ACCESS_BRAND: unique symbol = Symbol('dedalo.add_new_element.tool_access');

/** The server-minted tool access (see {@link AddNewElementAccess}). */
export type ToolAddNewElementAccess = Readonly<{
	[TOOL_ACCESS_BRAND]: true;
	mode: 'tool';
	principal: Principal;
	/** The tool whose server code drives the create (log + refusal door name). */
	tool: string;
	membership: 'target_sections';
}>;

type AddNewElementAccess =
	| {
			readonly mode: 'create';
			readonly principal?: Principal | null;
			readonly membership: 'target_sections' | 'structural';
	  }
	| ToolAddNewElementAccess
	| { readonly mode: 'system'; readonly reason: string };

/**
 * MINT the tool access for an add_new_element a TOOL's server code drives
 * (passed as `SaveRequest.toolCreateAccess`). Server-only by construction: the
 * brand is a symbol no wire payload can carry. Callers are censused
 * (create_door_census_tripwire — tool server code only, never a user door).
 */
export function toolAddNewElementAccess(
	principal: Principal,
	tool: string,
): ToolAddNewElementAccess {
	if (!/^tool_[a-z0-9_]+$/.test(tool)) {
		throw new DedaloError('internal.invariant', {
			message: `toolAddNewElementAccess: '${tool}' is not a tool name`,
		});
	}
	return Object.freeze({
		[TOOL_ACCESS_BRAND]: true as const,
		mode: 'tool' as const,
		principal,
		tool,
		membership: 'target_sections' as const,
	});
}

/** A `tool` access that was not minted by {@link toolAddNewElementAccess} is refused, loudly. */
function assertMintedToolAccess(access: {
	mode: 'tool';
}): asserts access is ToolAddNewElementAccess {
	if ((access as Partial<ToolAddNewElementAccess>)[TOOL_ACCESS_BRAND] !== true) {
		throw new DedaloError('internal.invariant', {
			message: 'add_new_element: a tool access that toolAddNewElementAccess did not mint',
		});
	}
}

/** The principal an add_new_element runs as: the door's, the request scope's, else the superuser. */
async function addNewElementActor(access: AddNewElementAccess): Promise<Principal> {
	const { currentPrincipal } = await import('../security/request_context.ts');
	const { SUPERUSER_ID } = await import('../security/permissions.ts');
	const explicit =
		access.mode === 'create' || access.mode === 'tool' ? access.principal : undefined;
	return explicit ?? currentPrincipal() ?? (await resolvePrincipal(SUPERUSER_ID));
}

/**
 * D2: the target must be one of the component's declared target sections —
 * resolved by the same request_config builder the client's target list comes
 * from (dynamic targets included). Outside them the caller named a section the
 * component does not link to: a caller fault, request.invalid_source 400. The
 * target is LOG-ONLY in the message (as at the temporal door's own 400).
 */
async function assertDeclaredTargetSection(
	targetSectionTipo: string,
	componentTipo: string,
	sectionTipo: string,
): Promise<void> {
	const { getElementTargetSectionTipos } = await import('./request_config/build.ts');
	const declared = await getElementTargetSectionTipos(componentTipo, sectionTipo);
	if (declared.includes(targetSectionTipo)) return;
	throw new DedaloError('request.invalid_source', {
		message: `add_new_element: '${targetSectionTipo}' is not a target section of ${componentTipo}`,
		coordinates: { tipo: componentTipo, section_tipo: sectionTipo },
	});
}

/**
 * PHP add_new_element (component_relation_common.php:3770-3860): create a
 * record in the target section — inheriting the HOST record's project filter
 * (or the create-door default) into the target's component_filter — then
 * append the link locator to the portal.
 *
 * THE ACTOR IS THE REAL CALLER. This path used to hardcode user -1, so every
 * record born from a portal "+" was attributed to the superuser and left no
 * NEW activity row (audit §5.1). The principal is passed EXPLICITLY by the
 * door (`access.principal` — the request's own, `request.principal ??
 * currentPrincipal()`); absent, the request scope's (security/request_context.ts),
 * and outside any request scope (unit harnesses) the superuser, exactly as the
 * rest of the engine does (T0-2 owner decision D5 (a)).
 *
 * THE CREATE GATE (T0-2, WC-2026-11-10-add-new-element-create-gate). The
 * target section is CALLER-NAMED, so the host's authorization (the portal
 * component ≥ 2 + the host record scope) says nothing about it. This is the
 * ONE gate site every add_new_element reaches, BEFORE the host-filter read and
 * the insert; WHICH rule it asks is the `access` the caller states:
 *   `create` (the user doors — portal/select save, temporal, children):
 *     1. authorizeRecordCreate(principal, target) — the NEW-BUTTON predicate:
 *        section ≥ 2 AND the target's first button_new ≥ 2; no button_new
 *        refuses (perm.denied 403);
 *     2. then the MEMBERSHIP the door declares: 'target_sections' — the target
 *        must be one of the component's request_config target sections
 *        (getElementTargetSectionTipos, the same resolver the client's
 *        target_section list comes from), else request.invalid_source 400 (D2 —
 *        stricter than PHP); 'structural' — the door already proved the target
 *        (the children door's assertChildSection), nothing re-checked here.
 *   `tool` (tool_import_files, tool_posterframe, tool_numisdata_acquisition,
 *     through saveComponentData's server-only `toolCreateAccess` — D3 REVISED):
 *     authorizeSectionCreate (section ≥ 2, consultation-capped) then the
 *     target_sections membership. No New-button half.
 *   `system` (with a written reason): neither — an engine convergence minting a
 *     structural record no user chose (the hierarchy invariant's root term in
 *     the hierarchy's own provisioned section, ontology/hierarchy_state.ts).
 *     Never for a request door.
 * The create rule runs FIRST: a target the caller may not create in answers the
 * permission refusal whatever the portal declares.
 */
interface ApplyAddNewElementOptions {
	/**
	 * Skip the HOST record read that seeds the new target's project filter.
	 * Set by the TEMPORAL door (section/record/temporal.ts): a temporal
	 * instance addresses no record, so there is no host to inherit from and
	 * `sectionId` is a sentinel — reading it would read a stranger's record.
	 * The filter then falls through to the default project locator below,
	 * which is the same fallback a host with an empty filter already takes.
	 */
	skipHostFilterRead?: boolean;
	/**
	 * Who creates, and which membership the door asks of the target (see the
	 * header). Absent = `{ mode: 'create', membership: 'target_sections' }`
	 * with the request-scope principal — the STRICTER membership, so a door
	 * that forgets to state it can only be refused more, never less.
	 */
	access?: AddNewElementAccess;
	/**
	 * The dd800 run the SAVE belongs to (saveComponentData's
	 * `bulkProcessId`): the new target record is born INTO it (a run BIRTH
	 * marker), so a bulk revert of the run deletes it like the host's other
	 * creations — it never stays behind as an orphan.
	 */
	bulkProcessId?: number | null;
	/**
	 * The data lang of the SAVE (saveComponentData's effective lang): what a
	 * TRANSLATABLE relation stamps on the new link, exactly as its insert
	 * does. Absent = the request's data lang.
	 */
	lang?: string;
	/**
	 * The host is a TEMPORAL instance (section/record/temporal.ts): its
	 * `sectionId` is a sentinel, never a record, so a link to the new record
	 * can never be an autoreference (RCZ-103 — a self-targeting portal's
	 * fresh id colliding with the sentinel was refused AFTER the create).
	 */
	temporalHost?: boolean;
	/**
	 * The save's DATAFRAME pairing (saveComponentData's `dataframePairing`,
	 * from source.caller_dataframe): the link to the new record IS a frame —
	 * normalized like every frame insert (forced dd490, id_key and
	 * main_component_tipo stamped by the server), capped per main item, in the
	 * SAME transaction as the create. A refused pairing therefore creates
	 * nothing (P1-3, WC-2026-12-20-dataframe-new-frame-one-save). Absent for
	 * every other host.
	 */
	pairing?: DataframePairing | null;
}

export async function applyAddNewElement(
	items: unknown[],
	targetSectionTipo: string,
	componentTipo: string,
	sectionTipo: string,
	sectionId: number,
	options?: ApplyAddNewElementOptions,
): Promise<{ items: unknown[]; sectionId: number } | null> {
	if (targetSectionTipo === '') return null;
	const access: AddNewElementAccess = options?.access ?? {
		mode: 'create',
		membership: 'target_sections',
	};
	const principal = await addNewElementActor(access);
	await authorizeAddNewElement(access, principal, {
		targetSectionTipo,
		componentTipo,
		sectionTipo,
	});

	// THE LINK LAW (RCY-045), judged BEFORE the create: a refused link must not
	// leave a record behind. The temporal door also wraps its creates in ONE
	// transaction (RCZ-103), so a later refusal of the batch drops them all.
	const link = await addNewElementLinkLaw(
		items,
		{ targetSectionTipo, componentTipo, sectionTipo, sectionId },
		{
			principal,
			lang: options?.lang,
			temporalHost: options?.temporalHost === true,
			pairing: options?.pairing ?? null,
		},
	);

	// ONE insert carries the host's project filter (PHP passes it as
	// create_record's `values`), so the record is never momentarily outside the
	// projects ACL.
	const { createSectionRecord } = await import('../section/record/create_record.ts');
	const filterData = await addedTargetFilter(sectionTipo, sectionId, {
		userId: principal.userId,
		skipHostFilterRead: options?.skipHostFilterRead === true,
	});
	const newSectionId = await createSectionRecord(
		targetSectionTipo,
		principal.userId,
		new Date(),
		undefined,
		{ filterData, bulkProcessId: options?.bulkProcessId ?? null },
	);
	if (!newSectionId) return null;

	// The 'NEW' activity row is appended by createSectionRecord itself (P1-8 /
	// DATA-19, 2026-09-03 — PHP logged it at the engine, section::create_record
	// step 7, which add_new_element reaches like every other create door).
	return {
		items: await link.withLinkTo(newSectionId),
		sectionId: newSectionId,
	};
}

/**
 * THE CREATE GATE of {@link applyAddNewElement} (see its header): the rule the
 * `access` names, then the membership it declares. `system` asks neither.
 */
async function authorizeAddNewElement(
	access: AddNewElementAccess,
	principal: Principal,
	where: { targetSectionTipo: string; componentTipo: string; sectionTipo: string },
): Promise<void> {
	const { targetSectionTipo, componentTipo, sectionTipo } = where;
	if (access.mode === 'create') {
		// 1. THE NEW-BUTTON PREDICATE on the TARGET (perm.denied 403) — first.
		const { authorizeRecordCreate } = await import('../security/write_door.ts');
		await authorizeRecordCreate(principal, targetSectionTipo, { door: 'add_new_element' });
		// 2. THE MEMBERSHIP the door declared (request.invalid_source 400).
		if (access.membership === 'target_sections') {
			await assertDeclaredTargetSection(targetSectionTipo, componentTipo, sectionTipo);
		}
		return;
	}
	if (access.mode !== 'tool') return;
	// A TOOL's server code (D3 REVISED): the SECTION-LEVEL create, then the
	// target_sections membership — no New-button half. Minted server-side only.
	assertMintedToolAccess(access);
	const { authorizeSectionCreate } = await import('../security/write_door.ts');
	await authorizeSectionCreate(principal, targetSectionTipo, {
		door: `${access.tool}.add_new_element`,
	});
	await assertDeclaredTargetSection(targetSectionTipo, componentTipo, sectionTipo);
}

/**
 * The project filter of an add_new_element's target: the host's. EMPTY (no
 * intersection, no host filter, or the temporal door) → PHP's own
 * DEDALO_DEFAULT_PROJECT branch, NOT the create door's per-user cascade
 * (:3798-3813 — see defaultProjectFilterData).
 */
async function addedTargetFilter(
	sectionTipo: string,
	sectionId: number,
	options: { userId: number; skipHostFilterRead: boolean },
): Promise<Record<string, unknown>[]> {
	const inherited = options.skipHostFilterRead
		? []
		: await inheritedHostFilterData(sectionTipo, sectionId, options.userId);
	return inherited.length > 0 ? inherited : await defaultProjectFilterData();
}

/**
 * THE LINK an add_new_element appends is a relation insert like any other
 * (RCY-045). It used to be built by hand as `{type: 'dd151', …}`: on a
 * component whose `config_relation.relation_type` names another type (the dd96
 * indexation portals) the '+' link was invisible to every type-keyed reader
 * (relation_index, the tree's indexation badge, the 'indexed' search), was not
 * matched by the type-keyed removal and id-adoption doors, and a translatable
 * relation's link carried no `lang`. Now:
 *
 *  - SHAPE: the ONE normalizer, {@link normalizeRelationInsert} — `type` from
 *    the component (getRelationTypeByTipo), `type_rel` for
 *    component_relation_related, forced `from_component_tipo`, `lang` on a
 *    translatable relation, the int address, and the dedup over the held set.
 *  - MONOVALUE (the `monovalue` descriptor facet, isMonovalueModel): the link
 *    REPLACES the held one, exactly as the save door's monovalue insert does:
 *    other lang lanes are kept only for a LANE-SLICED key (isLangSlicedKey —
 *    never a relation model today), so a translatable select's '+' replaces
 *    every held link and the new one is element 0, the one that is read.
 *    The replaced link's paired frames cascade through the save door's one
 *    release rule (save_component.ts, RCZ-092): held before, held nowhere after.
 *  - THE SELECTION CAP (`properties.data_limit`, gate 4's law, one helper
 *    {@link selectionLimitRefusal}) — judged on the held set IN HAND, before
 *    the create; `relation.insert_refused` 400 when the link would grow the
 *    component past it. A monovalue link never grows the set.
 *
 * Gates 1–3 (target, project membership, term selectability) judge a record
 * the caller PICKED; this record is minted by the door under the create rule
 * its `access` names (the target membership included), so there is nothing
 * else to judge on it.
 *
 * NO item id (RCX-306, item_id_law.ts): the save door's safety net mints it
 * from the component's counter, which never goes back.
 */
async function addNewElementLinkLaw(
	items: unknown[],
	where: AddNewElementSite,
	options: AddNewElementLinkOptions,
): Promise<{ withLinkTo: (newSectionId: number) => Promise<unknown[]> }> {
	const context = await addNewElementInsertContext(items, where, options);
	const monovalue = isMonovalueModel(context.model);
	if (!monovalue) await assertLinkWithinCap(items, context, where.targetSectionTipo);
	return {
		withLinkTo: async (newSectionId) => {
			const normalized = await normalizeRelationInsert(
				{ section_id: newSectionId, section_tipo: where.targetSectionTipo },
				context,
				new RelationLinkIndex(
					context.translatable,
					context.existingItems,
					await linksWithType(context.existingItems, context.componentTipo),
				),
			);
			// A duplicate: the held set already links it (a dangling locator to the
			// fresh id) — unchanged. Any other refusal must not leave the new record
			// silently unlinked — it throws, and the save's transaction drops the
			// record (the temporal door's too, RCZ-103). The temporal sentinel is
			// never an autoreference host (context.hostIsTemporal).
			if (normalized.value === undefined) {
				if (normalized.code === 'duplicate') return [...items];
				throw new DedaloError('internal.invariant', {
					message: `add_new_element: the link to the new record was refused (${normalized.code})`,
				});
			}
			return monovalue
				? [...items.filter((item) => isOtherLangLink(item, context)), normalized.value]
				: [...items, normalized.value];
		},
	};
}

/** Who links, in which lang, from which host kind, under which frame pairing. */
interface AddNewElementLinkOptions {
	principal: Principal;
	lang: string | undefined;
	temporalHost: boolean;
	/** A dataframe save's pairing (applyAddNewElement `options.pairing`), else null. */
	pairing: DataframePairing | null;
}

/** Where an add_new_element links: the host component and the target it creates in. */
interface AddNewElementSite {
	targetSectionTipo: string;
	componentTipo: string;
	sectionTipo: string;
	sectionId: number;
}

/** The insert context of an add_new_element link — the component's own facts. */
async function addNewElementInsertContext(
	items: unknown[],
	where: AddNewElementSite,
	options: AddNewElementLinkOptions,
): Promise<RelationInsertContext> {
	const { getModelByTipo, getTranslatableByTipo } = await import('../ontology/resolver.ts');
	const { currentDataLang } = await import('../resolve/request_lang.ts');
	return {
		componentTipo: where.componentTipo,
		model: (await getModelByTipo(where.componentTipo)) ?? '',
		hostSectionTipo: where.sectionTipo,
		hostSectionId: where.sectionId,
		translatable: await getTranslatableByTipo(where.componentTipo),
		lang: options.lang ?? currentDataLang(),
		existingItems: items,
		principal: options.principal,
		attributedUserId: options.principal.userId,
		...(options.temporalHost ? { hostIsTemporal: true } : {}),
		...(options.pairing !== null ? { pairing: options.pairing } : {}),
	};
}

/**
 * Gate 4 for an add_new_element link, on the held set IN HAND (never a DB
 * re-read: the temporal door's `sectionId` is a sentinel naming a stranger's
 * record). Throws the typed refusal; returns otherwise.
 */
async function assertLinkWithinCap(
	items: readonly unknown[],
	context: RelationInsertContext,
	targetSectionTipo: string,
): Promise<void> {
	const { resolveSelectionLimit } = await import('./picker_constraint.ts');
	const limit = await resolveSelectionLimit(context.componentTipo);
	const held = inCapScope(items, null).length;
	const refusal = selectionLimitRefusal(
		{ selection_limit: limit, remaining: limit === null ? null : limit - held, targets: [] },
		held + 1,
		context.componentTipo,
	);
	if (refusal === null) return;
	throw refusalToError(
		{ locator: { section_tipo: targetSectionTipo }, status: 'refused', ...refusal },
		context,
	);
}

/** A held link a MONOVALUE replace keeps: another lang lane of a LANE-SLICED key (the save door's rule). */
function isOtherLangLink(item: unknown, context: RelationInsertContext): boolean {
	if (!isLangSlicedKey(context.model, context.translatable)) return false;
	if (item === null || typeof item !== 'object') return false;
	return (item as { lang?: unknown }).lang !== context.lang;
}

/**
 * The two `relation_search` LAWS. `relation_search[tipo]` is the autocomplete_hi
 * ancestor index: the recursive PARENT locators of every stored target (dedup,
 * closest-first, tagged with the items' relation type) — what `conform.ts` reads
 * for a broader-term search ('search Spain matches Madrid').
 *
 *  - `'save'`: only a node whose OWN stored model is the legacy
 *    `component_autocomplete_hi` keeps an index — the exact test `conform.ts`
 *    applies before it READS one. Every other model is left untouched (PHP
 *    save_component_dato).
 *  - `'removal'` (P1-7 / DATA-12): the three REMOVAL doors (the portal locator
 *    delete, the inverse-reference strip of a record delete, the data wipe). The
 *    same index for the same model; any OTHER model's key is DROPPED, should an
 *    earlier version have stored one: no search reads it (owner decision
 *    2026-12-23, RDA-233), and deriving it read every ancestor under the row lock.
 *
 * WHO APPLIES IT (CLOSURE_PLAN Step 2, the obligation ledger): the write
 * chokepoint itself (section_record/record_write.ts), in the SAME UPDATE as the
 * value — never a door. The per-door helpers that used to write it
 * (maintainRelationSearchIndex / reindexRelationSearchLikeSave /
 * reindexRelationColumnLikeSave) are gone; a door that restored a relation key
 * without remembering them left the index naming the ancestors of the value it
 * replaced (CORE-2). Gated by write_obligations_tripwire leg B3.
 */
export type RelationSearchLaw = 'save' | 'removal';

/** Whether a write of `componentTipo` derives its index, drops it, or leaves it (see RelationSearchLaw). */
export async function relationSearchLaw(
	componentTipo: string,
	law: RelationSearchLaw,
): Promise<'derive' | 'drop' | 'leave'> {
	const { getNode } = await import('../ontology/resolver.ts');
	if ((await getNode(componentTipo))?.model === 'component_autocomplete_hi') return 'derive';
	return law === 'removal' ? 'drop' : 'leave';
}

/**
 * DERIVE `relation_search[componentTipo]` from the value being written — PURE
 * (it reads the thesaurus parent chains, it writes nothing). `null` when the law
 * keeps no index for this tipo (the caller leaves the column untouched); an
 * array otherwise — EMPTY when the value names no target with ancestors or the law
 * drops the key, which the chokepoint writes as a key REMOVAL (PHP delete_key).
 */
export async function deriveRelationSearch(
	componentTipo: string,
	items: unknown,
	law: RelationSearchLaw,
): Promise<Record<string, unknown>[] | null> {
	const kept = await relationSearchLaw(componentTipo, law);
	if (kept !== 'derive') return kept === 'drop' ? [] : null;
	const values = Array.isArray(items) ? items : [];
	const relationType = ((values[0] as { type?: string } | null)?.type ?? 'dd151') || 'dd151';
	const seenAncestors = new Set<string>();
	const searchValue: Record<string, unknown>[] = [];
	const targets = values.filter(
		(item): item is { section_tipo: string; section_id: unknown } =>
			typeof (item as { section_tipo?: unknown } | null)?.section_tipo === 'string',
	);
	for (const chain of await parentChainsOf(targets)) {
		for (const parent of chain) {
			const key = `${parent.section_tipo}|${parent.section_id}`;
			if (seenAncestors.has(key)) continue;
			seenAncestors.add(key);
			searchValue.push({
				type: relationType,
				section_id: parent.section_id,
				section_tipo: parent.section_tipo,
				from_component_tipo: componentTipo,
			});
		}
	}
	return searchValue;
}

/**
 * PHP component_relation_common::validate_data_element (:1058-1198) — the
 * relation-family INSERT validation/normalization. The service_autocomplete
 * link_record flow depends on every step (found live 2026-07-09: the generic
 * insert used to persist the picker's raw client locator — paginated_key
 * kept, `type` missing, numeric section_id — polluting the shared data):
 *
 *  - section_id + section_tipo required, else the insert is IGNORED;
 *  - autoreference guard (self-link → ignored, PHP :1082);
 *  - `type` filled from the component's relation type (:1098);
 *  - component_relation_related additionally stamps `type_rel` (:1103);
 *  - `from_component_tipo` FORCED to the component's own tipo (:1107-19);
 *  - translatable relation locators carry the request lang (:1121-35);
 *  - transient `paginated_key` never persists (:1138-41);
 *  - locator normalization CANONICALIZES section_id to an INT
 *    (WC-2026-08-10-section-id-int-canonical, repealing the PHP-era string law
 *    "client 301 → stored \"301\"" that this list carried: the record address is
 *    an integer, so client 301 and client "301" both store 301). Values that are
 *    NOT convertible to an address — external-service remote ids like
 *    "001338683" or "Q42" — pass through VERBATIM; they are a different concept
 *    wearing the same field name and must never be cast;
 *  - duplicate rejection over get_locator_properties_to_check
 *    ([section_id, section_tipo, type, tag_id] + lang when translatable,
 *    :1146-98) — a dup returns null so the item is not added and the client's
 *    server-authoritative duplicate check (pagination.total unchanged) fires.
 *
 * Properties the client sent beyond the locator law are PRESERVED (S2-03
 * posture — dataframe id_key pairing must survive). Returns the normalized
 * locator, or null when the insert must be dropped (PHP returns false).
 *
 * DATAFRAME saves run through here TOO, with `pairing` set. They used to be
 * excluded (`!isDataframeSave` at all three save_component call sites), which
 * made component_dataframe the ONE relation column that persisted the client's
 * raw locator: no `type`, echoed `paginated_key`, numeric section_id, no dedup
 * — i.e. write-only frames the read predicate could never see again. PHP has
 * no such exclusion (component_dataframe::set_data delegates to
 * parent::set_data → validate_data_element like every other relation); it only
 * OVERRIDES the dedup key, which `pairing` reproduces here.
 *
 * THIS IS THE LENGTH-1 DOOR. The list above is `normalizeRelationInsert`;
 * everything else — the target, read-grant, selectability and selection-cap
 * constraints — is `validateRelationInserts`, the array door this delegates to.
 *
 * TWO KINDS OF REFUSAL, TWO SIGNALS. The PHP-era drops (bad_form /
 * autoreference / duplicate) keep this door's designed contract: null, read by
 * every caller as PHP's "ignored" (the client's server-authoritative duplicate
 * check is exactly an unchanged pagination.total). The CONSTRAINT
 * refusals are NOT ignorable facts — a null here was a silent success (the save
 * answered ok, the locator was never written, only a server console line said
 * why), which is the exact "silently narrowed scope" CLAUDE.md forbids. They
 * are THROWN as the registered errors below, so the save transaction rolls
 * back and the API answers a named refusal (`relation.insert_refused` 400 for
 * off_target / project_not_member / term_not_selectable / selection_limit — the
 * tree picker's `target_not_readable` 403 was retired with its gate, owner
 * decision (i), 2026-11-03).
 * Callers wanting per-locator verdicts WITHOUT a throw use the batch door.
 */
export async function validateRelationInsert(
	rawValue: Record<string, unknown>,
	context: RelationInsertContext,
): Promise<Record<string, unknown> | null> {
	return (await validateRelationInsertVerdict(rawValue, context)).value;
}

/**
 * The length-1 door WITH the drop's reason: exactly `validateRelationInsert`
 * (constraint refusals THROW the same typed errors), but a PHP-era drop
 * answers its `code` — and, for a `duplicate`, the existing item the law
 * matched (`duplicateOf`) — instead of a bare null. The CSV append merge needs
 * both: a duplicate re-pairs its file id with the matched item, any other drop
 * pairs with nothing.
 */
async function validateRelationInsertVerdict(
	rawValue: Record<string, unknown>,
	context: RelationInsertContext,
): Promise<{
	value: Record<string, unknown> | null;
	code?: RelationInsertRefusalCode;
	duplicateOf?: unknown;
}> {
	const { outcomes } = await validateRelationInserts([rawValue], context);
	const outcome = outcomes[0];
	if (outcome === undefined || outcome.status === 'refused') {
		if (outcome !== undefined && isConstraintRefusal(outcome)) {
			throw refusalToError(outcome, context);
		}
		return { value: null, code: outcome?.code, duplicateOf: outcome?.duplicateOf };
	}
	return { value: outcome.value ?? null };
}

/**
 * The CSV APPEND's door (append_merge.ts mergeRelationItems): the length-1
 * verdict ({@link validateRelationInsertVerdict}) of EVERY incoming locator, in
 * ONE batch — each judged with `existingItems` (the stored slot) plus the
 * locators accepted before it, a duplicate naming the item the law matched
 * (`duplicateOf`, by reference: a stored item or an earlier element's accepted
 * value). A constraint refusal THROWS, the first in input order — the row
 * rolls back, as it did when the length-1 door threw at that element. One call
 * builds the dedup / stored / cap indexes once; the append used to call the
 * length-1 door per element with `stored + accepted` copied in, rebuilding them
 * per element — O(m·(s+m)) for an import of m locators onto s stored
 * (RCZ, Z1 sweep of the RCZ-004 class).
 */
export async function validateRelationAppendVerdicts(
	rawValues: readonly Record<string, unknown>[],
	context: RelationInsertContext,
): Promise<
	{
		value: Record<string, unknown> | null;
		code?: RelationInsertRefusalCode;
		duplicateOf?: unknown;
	}[]
> {
	const { outcomes } = await validateRelationInserts([...rawValues], context);
	const constraint = outcomes.find(
		(outcome) => outcome.status === 'refused' && isConstraintRefusal(outcome),
	);
	if (constraint !== undefined) throw refusalToError(constraint, context);
	return outcomes.map((outcome) =>
		outcome.status === 'refused'
			? { value: null, code: outcome.code, duplicateOf: outcome.duplicateOf }
			: { value: outcome.value ?? null },
	);
}

/**
 * The length-1 door's contract over a WHOLE array, in ONE batch (RCZ-004): each
 * element judged exactly as `validateRelationInsert` judges it with the
 * elements accepted before it as its existing items — a constraint refusal
 * THROWS (the first, in input order), a PHP-era drop is dropped — and the
 * accepted values answered in input order. One call builds the dedup / stored /
 * cap indexes once (validateRelationInserts); calling the length-1 door per
 * element rebuilt them per element — O(m²) for one set_data of m locators.
 */
export async function validateRelationInsertsInOrder(
	rawValues: readonly Record<string, unknown>[],
	context: RelationInsertContext,
): Promise<Record<string, unknown>[]> {
	const { outcomes } = await validateRelationInserts([...rawValues], context);
	const accepted: Record<string, unknown>[] = [];
	for (const outcome of outcomes) {
		if (outcome.status === 'refused') {
			if (isConstraintRefusal(outcome)) throw refusalToError(outcome, context);
			continue;
		}
		if (outcome.value !== undefined) accepted.push(outcome.value);
	}
	return accepted;
}

/**
 * Whether a refused outcome is a CONSTRAINT refusal (it throws) rather than a
 * PHP-era drop (dropped silently) — the ONE verdict both insert doors read. The
 * code is a relation-insert verdict (RelationInsertRefusalCode), never a
 * write-door refusal: write_door.ts's classifiers do not apply to it.
 */
function isConstraintRefusal(outcome: RelationInsertOutcome): boolean {
	return outcome.code !== undefined && !PHP_ERA_DROPS.has(outcome.code);
}

/**
 * The typed error a constraint refusal becomes at the length-1 door. Kept
 * beside the door so the code→error mapping has ONE home; the reason string is
 * the LOG message (Error.message), never the wire — the wire carries the
 * registry message + the whitelisted details.
 */
function refusalToError(
	outcome: RelationInsertOutcome,
	context: RelationInsertContext,
): DedaloError {
	const targetSectionTipo = String(outcome.locator.section_tipo ?? '');
	const message = `validateRelationInsert: refused (${String(outcome.code)}) ${context.componentTipo} @ ${context.hostSectionTipo}/${String(context.hostSectionId)} — ${String(outcome.reason)}`;
	// LOG-ONLY coordinates: the host id rides as-is (int canonical,
	// WC-2026-08-10-section-id-int-canonical — never String()-minted).
	const coordinates = {
		tipo: context.componentTipo,
		section_tipo: context.hostSectionTipo,
		section_id: context.hostSectionId,
	};
	return new DedaloError('relation.insert_refused', {
		message,
		coordinates,
		details: { constraint: String(outcome.code), section_tipo: targetSectionTipo },
	});
}

/** The caller context both insert doors share. */
export interface RelationInsertContext {
	componentTipo: string;
	model: string;
	hostSectionTipo: string;
	hostSectionId: number | string;
	/**
	 * The host is a TEMPORAL instance: `hostSectionId` is the sentinel
	 * (temporal.ts TEMPORAL_SECTION_ID_SENTINEL), never a record — no locator is
	 * an autoreference of it (RCZ-103). A pick of the section's record 1 on a
	 * self-targeting temporal portal is a link, not a self-link.
	 */
	hostIsTemporal?: boolean;
	translatable: boolean;
	lang: string;
	/**
	 * The locators the component ALREADY holds in the scope of this save — the
	 * dedup set, and the baseline the selection cap counts from. For a dataframe
	 * save this is the CALLER's frame subset (save_component narrows it with
	 * filterCallerEntries), which is deliberate: the caller's frames are what the
	 * dedup, the client's own counter and the cap all reason about.
	 */
	existingItems: unknown[];
	/**
	 * The locators the component held BEFORE this save — the RE-PERSIST
	 * baseline, and it is a data-integrity control, not an optimisation.
	 *
	 * A `set_data` replays the WHOLE stored array through this door (the CSV
	 * import and the raw-export round trip both do exactly that). The
	 * constraint gates police GROWTH: a locator that is merely being written
	 * back must never be re-judged, because the facts they test are not
	 * stable over a record's life — a target hierarchy can be deactivated, a
	 * principal can lack read on a section a colleague linked years ago, a
	 * term's `is_indexable` flag can be cleared. Re-judging on an unrelated
	 * save turns any of those into SILENT DELETION of stored heritage data,
	 * with the save still reporting success. Refusing a new pick is a
	 * refusal; dropping a stored link is data loss.
	 *
	 * Absent (undefined) on the doors that only ever add — insert/update —
	 * where every value IS net-new and the baseline would be noise.
	 */
	storedItems?: unknown[];
	/**
	 * The ACTOR the read-grant gate judges — threaded EXPLICITLY by the caller
	 * that holds the request principal (save_component, from dispatch / the
	 * MCP write tools). `undefined` = not threaded: the door falls back to the
	 * request-context ALS, which is the documented BACKSTOP for the leaf callers
	 * that reach saveComponentData without a principal in hand (listed on
	 * `SaveRequest.principal`), never the primary channel. A write-validation
	 * path must not depend on ambient state it cannot see was set.
	 */
	principal?: Principal;
	/**
	 * The user the SAVE is attributed to (`SaveRequest.userId` — the Time
	 * Machine / activity author), threaded by save_component. Read by gate 2b
	 * ONLY, and only when no principal is threaded and none is ambient: the
	 * project assignment is then judged as the user the write is recorded
	 * under. That is not a skip — a credless in-repo door attributed to a
	 * non-admin is judged as that non-admin; one attributed to the superuser
	 * (the system doors: imports, fixtures, maintenance) is a global admin.
	 * Gate 2 does not read it: its scope (tree pickers) has no credless
	 * writer, and it stays fail-closed there. Absent → gate 2b refuses
	 * fail-closed.
	 */
	attributedUserId?: number;
	/**
	 * Frame pairing context — present ONLY for a component_dataframe save.
	 * Switches on the two dataframe particularities: the persisted-frame
	 * normalizer (forced dd490 + server-authoritative pairing fields) and
	 * the test_equal_properties dedup key.
	 */
	pairing?: DataframePairing | null;
	/**
	 * The save's ONE constraint reader (picker_constraint.ts pickerConstraintReader):
	 * a save that asks this door per change or per framed item reads the caller's
	 * limit, targets and stored entries once. Absent → this call reads its own.
	 */
	constraints?: PickerConstraintReader;
}

/**
 * WHY an insert was refused — a machine-readable code beside the human reason,
 * so the picker can title a refused chip with a repo-owned catalog label
 * instead of re-parsing English (labels are the picker's own step; this is the
 * key it maps on).
 *
 * The first three are the PHP-era drops this door has always made silently
 * (validate_data_element returning false); the rest are the constraint
 * refusals PHP never made (`project_not_member`: owner decision 2026-10-21, D2,
 * WC-2026-10-22-filter-project-pick-membership).
 */
export type RelationInsertRefusalCode =
	| 'bad_form'
	| 'autoreference'
	| 'duplicate'
	| 'off_target'
	| 'project_not_member'
	| 'preset_not_owner'
	| 'record_not_listed'
	| 'frame_on_other_model'
	| 'term_not_selectable'
	| 'selection_limit';

/** The drops that predate the constraint gates — see validateRelationInsert. */
const PHP_ERA_DROPS: ReadonlySet<RelationInsertRefusalCode> = new Set<RelationInsertRefusalCode>([
	'bad_form',
	'autoreference',
	'duplicate',
]);

/** One locator's answer. `value` (the normalized locator) rides an acceptance. */
export interface RelationInsertOutcome {
	/** The locator AS SENT — so a refusal names the entry the client can see. */
	locator: Record<string, unknown>;
	status: 'accepted' | 'refused';
	value?: Record<string, unknown>;
	code?: RelationInsertRefusalCode;
	reason?: string;
	/**
	 * On a `duplicate` refusal ONLY: the existing item (from `existingItems` or
	 * an earlier acceptance in the batch) the law matched, BY REFERENCE. The
	 * CSV append merge re-pairs a skipped duplicate's file id with it — read
	 * from the law's own match, never re-derived with a second key that could
	 * drift from this one (the normalized `type` fill, section_id canon).
	 */
	duplicateOf?: unknown;
}

export interface RelationInsertBatchResult {
	/** One entry per submitted locator, in submission order. Never shorter. */
	outcomes: RelationInsertOutcome[];
	/**
	 * The size of the resulting row set — `existingItems` plus the accepted
	 * locators. Server-authoritative, exactly as the single-locator path's
	 * pagination total already is (component_portal reads it as the truth about
	 * what landed, which is what makes the client's duplicate check work).
	 */
	total: number;
}

/**
 * THE RELATION INSERT CHOKEPOINT — an ARRAY in, a per-locator outcome out.
 *
 * A single locator is the length-1 case (`validateRelationInsert` above is
 * exactly that call), so no existing caller changes shape. The array form
 * exists because three of the checks below are properties of the SET, not of
 * one locator: N picks each individually under `data_limit` collectively break
 * it, and a batch validated one-request-at-a-time cannot see that. Evaluating
 * the whole array here — inside the caller's transaction, against a row set
 * that grows as entries are accepted — is what makes the cap an invariant
 * rather than a race.
 *
 * A PARTIALLY REFUSED BATCH IS NOT AN ERROR. The accepted locators are returned
 * for the caller to persist and the refused ones are NAMED, per entry. Dropping
 * an entry with no outcome row would be a silent scope narrowing; refusing the
 * whole batch because one term was off-target would throw away a curator's
 * other nine picks.
 *
 * FIVE CONSTRAINTS, ALL SERVER-RESOLVED (picker plan §2 + D2). None of them reads
 * anything the request carries — the caller ddo names itself and
 * `relations/picker_constraint.ts` derives the rest, which is the SAME resolver
 * the picker read calls for its affordances. Two call sites, one answer: a
 * stale or forged client cap changes nothing here.
 *
 *  1. TARGET — the locator's section must be one the caller declares (virtual
 *     resolved on both sides, `isTargetAllowed`). A caller that declares NO
 *     target is exempt, and that exemption is the `reason` on the branch, not a
 *     silent pass.
 *  2. (retired, owner decision (i) 2026-11-03) — no read grant on the linked
 *     section is asked: every caller, tree pickers included, is authorized by
 *     the caller grant dispatch enforced (see the gate-2 note in the body).
 *  2b. PROJECT MEMBERSHIP — a NET-NEW dd153 assignment on the projects-filter
 *     family must name one of the actor's own projects (global admins exempt;
 *     FAIL-CLOSED) — the write twin of the projects datalist (D2).
 *  3. SELECTABILITY — the term's own answer (`isTermSelectable`). The tree
 *     renders it, but a rendered affordance is not an authorization, so it is
 *     re-asked here. Scoped honestly: a target section that declares no
 *     `is_indexable` component has no selectability contract at all.
 *  4. THE SELECTION CAP — `properties.data_limit`, re-resolved server-side.
 *
 * The constraint is resolved ONCE per CAP SCOPE for the whole batch: the slot,
 * or — for a frame — the main item it extends (the caller's pairing, else the
 * frame's own main_component_tipo + id_key: an import frame has no caller
 * pairing, yet its `data_limit` is still per item, RCY-170 review).
 */
export async function validateRelationInserts(
	rawValues: Record<string, unknown>[],
	context: RelationInsertContext,
): Promise<RelationInsertBatchResult> {
	const outcomes: RelationInsertOutcome[] = [];
	if (rawValues.length === 0) {
		return { outcomes, total: context.existingItems.length };
	}

	// Resolved LAZILY, on the first locator of a CAP SCOPE that actually needs
	// judging, and then reused for the rest of the call. It is a property of the
	// caller ddo, the host record and the scope (capScopeOf), nothing else.
	//
	// WHY LAZY. The length-1 door is what production uses, so a `set_data` of N
	// locators enters here N times; resolving eagerly cost N `readMatrixRecord`s
	// of the same (growing) host row inside the caller's row lock — O(N^2) bytes
	// read on exactly the door a CSV import drives hardest. A re-persist needs no
	// constraint at all (every value is already stored), so the common bulk path
	// now resolves it ZERO times.
	// (A save hands ONE reader to all its calls, so even those share the reads.)
	const constraintFor =
		context.constraints ??
		pickerConstraintReader(context.componentTipo, context.hostSectionTipo, context.hostSectionId);
	// The actor: the principal the caller THREADED, else the request-context ALS
	// as the documented backstop (read per call, never captured at module
	// level). It is resolved once for the batch and handed to the membership
	// gate (refuseByPickerConstraint gate 2b), which falls back to the
	// attributed user and refuses fail-closed with no identity at all.
	const actor = context.principal ?? (await ambientPrincipal());

	// LINEAR (RCZ-004, class K1): the dedup, the re-persist test and the cap
	// count each read an index built ONCE per call — the link identity
	// (RelationLinkIndex) over existing + accepted and over the stored baseline,
	// and a running per-scope count. They were a `find` over existing + accepted,
	// a `some` over the stored array and two whole-array copies PER ELEMENT: one
	// set_data of m locators was O(m²) synchronous work on the event loop.
	const linked = new RelationLinkIndex(
		context.translatable,
		context.existingItems,
		await linksWithType(context.existingItems, context.componentTipo),
	);
	const storedLinks = new RelationLinkIndex(
		context.translatable,
		await linksWithType(context.storedItems ?? [], context.componentTipo),
	);
	const capCounts = new CapScopeCounts(context.existingItems);
	const accepted: Record<string, unknown>[] = [];
	const accept = (value: Record<string, unknown>): void => {
		accepted.push(value);
		linked.add(value);
		capCounts.add(value);
	};
	const refuseIntroduced = async (value: Record<string, unknown>) => {
		const misplaced = frameOnOtherModel(value, context);
		if (misplaced !== null) return misplaced;
		const scope = capScopeOf(value, context);
		return refuseByPickerConstraint(
			value,
			context,
			await constraintFor(scope),
			actor,
			// The size the CAP SCOPE would reach if this locator lands: the
			// component's own baseline for THIS save, every locator the batch writes
			// back and everything accepted before it, narrowed to the scope the cap is
			// declared in (the slot, or the main item for a frame). On an `update` the
			// caller's baseline excludes the item being rewritten, so this lands
			// back on the same count — an update never grows the set and never
			// trips the cap.
			resultingCountInCapScope(capCounts, scope),
			storedLinks,
		);
	};
	// RE-PERSISTS FIRST, before any constraint is even resolved: a locator the
	// component already holds is being written back, not introduced, and none of the
	// gates apply to it (see refuseByPickerConstraint gate 0 for the full reasoning).
	// They are counted before a net-new one is judged: the cap is a property of the SET,
	// and judged in submission order a new pick listed before the stored ones was
	// accepted, so a capped component grew at every save (RDA-230).
	const introduced: { at: number; value: Record<string, unknown> }[] = [];
	for (const [at, rawValue] of rawValues.entries()) {
		const normalized = await normalizeRelationInsert(rawValue, context, linked);
		if (normalized.value === undefined) {
			outcomes[at] = refusedInsert(rawValue, normalized);
		} else if (isAlreadyStored(normalized.value, storedLinks)) {
			accept(normalized.value);
			outcomes[at] = { locator: rawValue, status: 'accepted', value: normalized.value };
		} else {
			introduced.push({ at, value: normalized.value });
		}
	}
	for (const { at, value } of introduced) {
		const locator = rawValues[at] as Record<string, unknown>;
		// equal to one introduced earlier in this batch: the one duplicate left to find
		const refusal = duplicateLinkRefusal(value, context, linked) ?? (await refuseIntroduced(value));
		if (refusal !== null) {
			outcomes[at] = refusedInsert(locator, refusal);
			continue;
		}
		accept(value);
		outcomes[at] = { locator, status: 'accepted', value };
	}

	return { outcomes, total: context.existingItems.length + accepted.length };
}

/**
 * Client UI state that rides a locator payload but is NOT part of the locator:
 * the read's own stamps (READ_TIME_LOCATOR_KEYS) and `close_modal` (the
 * list link button's "keep the picker open" flag, render_list_section.js). PHP
 * rebuilt a `locator` object on save, dropping both; the TS door copies the
 * payload, so each must be named here or it is stored on every relation.
 */
const CLIENT_ONLY_LOCATOR_KEYS = [...READ_TIME_LOCATOR_KEYS, 'close_modal'] as const;

/** Remove every CLIENT_ONLY_LOCATOR_KEYS key from `value`, in place. */
function stripClientOnlyLocatorKeys(value: Record<string, unknown>): void {
	for (const key of CLIENT_ONLY_LOCATOR_KEYS) delete value[key];
}

/**
 * PHP validate_data_element proper — normalization + the three drops that
 * predate the constraint gates. The split exists so the batch door can run the
 * set-scoped constraints AFTER the dedup, on the row set that actually results.
 * The dedup asks THE link identity ({@link sameRelationLink}, RCY-170), the
 * predicate gate 0 asks too.
 *
 * `linked` indexes the component's existing items AND the locators accepted
 * EARLIER IN THE SAME BATCH: both are the dedup scope (PHP resets its lookup map
 * once per set_data call, not once per element), so two identical picks in one
 * submission collapse into one exactly as two successive single saves would.
 */
async function normalizeRelationInsert(
	rawValue: Record<string, unknown>,
	context: RelationInsertContext,
	linked: RelationLinkIndex,
): Promise<InsertRefusal & { value?: Record<string, unknown> }> {
	const value: Record<string, unknown> = { ...rawValue };
	const malformed = malformedOrSelfLink(value, context);
	if (malformed !== null) return malformed;
	await stampRelationLinkFields(value, context);

	// DATAFRAME normalization. The pairing fields are stamped from the SERVER's
	// caller context (overriding whatever the client sent for `type`, `id_key`
	// and `main_component_tipo`).
	//
	// A frame arriving with NO caller pairing — import, and every maintenance
	// door — is STILL a frame, and its identity is still id_key-scoped
	// (WC-2026-08-09-dataframe-import-id-key-identity): nothing is normalized
	// (with no caller context there is nothing authoritative to stamp, so the
	// entry's OWN `id_key`/`main_component_tipo` — carried in the file, written
	// by the export — are the identity; that is what makes a raw export round
	// trip), and {@link sameRelationLink} compares it as a frame.
	const candidate =
		context.pairing !== undefined && context.pairing !== null
			? normalizeDataframeEntry(value, context.pairing)
			: value;

	// Duplicate rejection over THE link identity (sameRelationLink) — the same
	// predicate gate 0 asks, so "already linked" and "already stored" are one
	// question (RCY-170).
	return duplicateLinkRefusal(candidate, context, linked) ?? { value: candidate };
}

/** Why an insert was refused: the outcome's `code`, `reason` and, for a duplicate, the link it equals. */
interface InsertRefusal {
	code?: RelationInsertRefusalCode;
	reason?: string;
	duplicateOf?: unknown;
}

/** The refusal of a link equal to one the index already holds, or null. */
function duplicateLinkRefusal(
	value: Record<string, unknown>,
	context: RelationInsertContext,
	linked: RelationLinkIndex,
): InsertRefusal | null {
	const duplicateOf = linked.find(value);
	if (duplicateOf === undefined) return null;
	return { code: 'duplicate', reason: duplicateReason(value, context), duplicateOf };
}

/** One refused locator's outcome row. */
function refusedInsert(
	locator: Record<string, unknown>,
	{ code, reason, duplicateOf }: InsertRefusal,
): RelationInsertOutcome {
	return {
		locator,
		status: 'refused',
		code,
		reason,
		...(duplicateOf !== undefined ? { duplicateOf } : {}),
	};
}

/** The two PHP-era drops that need no lookup: a bad-formed locator, a self-link. */
function malformedOrSelfLink(
	value: Record<string, unknown>,
	context: RelationInsertContext,
): { code: RelationInsertRefusalCode; reason: string } | null {
	if (isAbsent(value.section_id) || isAbsent(value.section_tipo)) {
		// bad-formed locator — ignored
		return { code: 'bad_form', reason: 'the locator carries no section_tipo + section_id' };
	}
	if (
		context.hostIsTemporal !== true &&
		compareLocators(
			value as never,
			{ section_tipo: context.hostSectionTipo, section_id: context.hostSectionId } as never,
			['section_tipo', 'section_id'],
		)
	) {
		// autoreference — avoid the infinite loop (locator law: loose section_id)
		return { code: 'autoreference', reason: 'a record cannot link to itself' };
	}
	return null;
}

function isAbsent(raw: unknown): boolean {
	return raw === undefined || raw === null;
}

/**
 * The server-derived link fields, stamped IN PLACE: `type` from the component
 * when absent, `type_rel` for component_relation_related, the forced
 * `from_component_tipo`, the request `lang` on a translatable relation, the
 * client-only keys stripped and the canonical stored address
 * (WC-2026-08-10-section-id-int-canonical: int for a record, verbatim for an
 * external remote id — never Number() blindly).
 */
async function stampRelationLinkFields(
	value: Record<string, unknown>,
	context: RelationInsertContext,
): Promise<void> {
	if (lacksType(value)) value.type = await getRelationTypeByTipo(context.componentTipo);
	await stampTypeRel(value, context);
	value.from_component_tipo = context.componentTipo;
	if (context.translatable) value.lang = context.lang;
	// client UI keys must be ABSENT in persisted data
	stripClientOnlyLocatorKeys(value);
	value.section_id = canonicalizeStoredSectionId(value.section_id);
}

function lacksType(link: Record<string, unknown>): boolean {
	return isAbsent(link.type) || link.type === '';
}

/**
 * Stored links as THE LINK LAW reads them: one with no `type` (PHP-era and seed
 * rows hold them) takes the component's own, exactly as
 * {@link stampRelationLinkFields} stamps the re-sent one. `type` is link
 * identity, so EVERY comparison of a stored link with an incoming one asks this
 * (RDA-679): gate 0, the dedup of an insert or an append, the id adoption of a
 * replace, the unlink door. Without it the write-back of such a link never
 * equalled itself: refused as a new pick, stored twice, or re-numbered — and the
 * frames paired to its old id released. Position by position; nothing is mutated.
 */
export async function linksWithType(
	stored: readonly unknown[],
	componentTipo: string,
): Promise<readonly unknown[]> {
	if (!stored.some((item) => isObjectLike(item) && lacksType(item))) return stored;
	const type = await getRelationTypeByTipo(componentTipo);
	return stored.map((item) => (isObjectLike(item) && lacksType(item) ? { ...item, type } : item));
}

/** component_relation_related's `type_rel`, from the node, when the value names none. */
async function stampTypeRel(
	value: Record<string, unknown>,
	context: RelationInsertContext,
): Promise<void> {
	if (context.model !== 'component_relation_related' || value.type_rel !== undefined) return;
	const { getNode } = await import('../ontology/resolver.ts');
	const { getRelationTypeRel } = await import('./related.ts');
	value.type_rel = getRelationTypeRel((await getNode(context.componentTipo))?.properties ?? null);
}

/** The duplicate drop's reason, per link kind (log text only). */
function duplicateReason(
	candidate: Record<string, unknown>,
	context: RelationInsertContext,
): string {
	if (!isDataframeEntry(candidate)) return 'that record is already linked here';
	return context.pairing !== undefined && context.pairing !== null
		? 'this record is already framed from that item'
		: 'the same frame is already stored';
}

/**
 * THE RELATION LINK IDENTITY — the ONE predicate for "is `a` the same link as
 * `b`", asked by the dedup ({@link normalizeRelationInsert}), the re-persist
 * short-circuit (gate 0, {@link isAlreadyStored}) and the id adoption of a
 * replace ({@link adoptStoredLocatorIds}). RCY-170: gate 0 used to answer on the
 * ADDRESS alone while the dedup keyed on type / tag_id / lang / id_key, so a
 * net-new locator that merely shared a stored target (a new tag_id on an
 * already-indexed record, another type, a frame for another main item) was
 * "already stored" — it skipped every constraint gate, the data_limit cap
 * included, on the set_data replace door.
 *
 *  - A FRAME (either side typed dd490): `dataframeEntriesEqual` — type,
 *    address, slot, main component and `id_key`, String-loose. Pairing or not:
 *    an import frame's own `id_key` is its identity.
 *  - Any other link: the address through `compareLocators` (the locator
 *    equality law — section_id LOOSE-NUMERIC, tipo strict) plus `type`,
 *    `tag_id` and, on a translatable relation, `lang`; absent ≡ null ≡ ''
 *    (PHP build_locator_lookup_key's String() key).
 *
 * `id`, `from_component_tipo` (forced by the normalizer) and any other carried
 * key are NOT identity: a re-persist legitimately rewrites them.
 */
export function sameRelationLink(a: unknown, b: unknown, translatable: boolean): boolean {
	if (!isObjectLike(a) || !isObjectLike(b)) return false;
	if (isDataframeEntry(a) || isDataframeEntry(b)) return dataframeEntriesEqual(a, b);
	return (
		compareLocators(a as never, b as never, ['section_tipo', 'section_id']) &&
		sameLinkScalars(a, b, translatable)
	);
}

/**
 * THE LINK IDENTITY AS AN INDEX (RCZ-004): items bucketed by a key that EVERY
 * pair sameRelationLink calls equal shares, each lookup refined by
 * sameRelationLink itself inside its bucket — so the answer is the predicate's,
 * and a lookup costs one key, not a scan. The key is exact for both identities:
 *  - a frame (dataframeEntriesEqual): its six identity properties as compared
 *    (String, null ≡ absent);
 *  - a link (compareLocators on the address + sameLinkScalars): the address key
 *    of the locator law (concepts/locator.ts locatorAddressKey), `type`, `tag_id`
 *    (+ `lang` when translatable) as linkScalar reads them. A link whose address
 *    has no key equals nothing: not indexed.
 * A frame never equals a link (dataframeEntriesEqual compares `type`), so the
 * two key spaces never meet. A non-object never equals anything: not indexed.
 */
export class RelationLinkIndex {
	readonly #buckets = new Map<string, { item: unknown; link: Record<string, unknown> }[]>();

	/** `links` — what each of `items` is compared AS (linksWithType), by position. */
	constructor(
		private readonly translatable: boolean,
		items: readonly unknown[] = [],
		links: readonly unknown[] = items,
	) {
		for (const [index, item] of items.entries()) this.add(item, links[index]);
	}

	add(item: unknown, link: unknown = item): void {
		if (!isObjectLike(link)) return;
		const key = relationLinkKey(link, this.translatable);
		if (key === null) return;
		const bucket = this.#buckets.get(key);
		if (bucket === undefined) this.#buckets.set(key, [{ item, link }]);
		else bucket.push({ item, link });
	}

	/** The FIRST indexed item (as it was given) sameRelationLink calls equal to `candidate`, if any. */
	find(candidate: unknown): unknown {
		const key = isObjectLike(candidate) ? relationLinkKey(candidate, this.translatable) : null;
		if (key === null) return undefined;
		return this.#buckets
			.get(key)
			?.find(({ link }) => sameRelationLink(link, candidate, this.translatable))?.item;
	}
}

/** The bucket key of RelationLinkIndex (see there); null = the item equals nothing. */
function relationLinkKey(item: Record<string, unknown>, translatable: boolean): string | null {
	if (isDataframeEntry(item)) return `frame${dataframeEntryKey(item)}`;
	const address = locatorAddressKey(item);
	if (address === null) return null;
	const scalars = translatable ? LINK_SCALARS_TRANSLATABLE : LINK_SCALARS;
	return JSON.stringify(['link', address, ...scalars.map((key) => linkScalar(item[key]))]);
}

/**
 * The running count of items per CAP SCOPE (resultingCountInCapScope, made
 * incremental — RCZ-004): the slot counts every item; a frame's main item counts
 * the items picker_constraint.inCapScope keeps for it (same main_component_tipo
 * and id_key, by String) — one Map entry per main item, built once over the
 * existing items and bumped per accepted one.
 */
class CapScopeCounts {
	#all = 0;
	readonly #byScope = new Map<string, number>();

	constructor(items: readonly unknown[]) {
		for (const item of items) this.add(item);
	}

	add(item: unknown): void {
		this.#all += 1;
		if (!isObjectLike(item)) return;
		const key = capScopeKey(item.main_component_tipo, item.id_key);
		this.#byScope.set(key, (this.#byScope.get(key) ?? 0) + 1);
	}

	/** How many items the scope would hold if one more lands in it. */
	resultingCount(scope: DataframePairing | null): number {
		if (scope === null) return this.#all + 1;
		return (this.#byScope.get(capScopeKey(scope.mainComponentTipo, scope.idKey)) ?? 0) + 1;
	}
}

/** One cap scope's key, as inCapScope compares it (String of both fields). */
function capScopeKey(mainComponentTipo: unknown, idKey: unknown): string {
	return `${String(mainComponentTipo)}\u0000${String(idKey)}`;
}

/** `type`, `tag_id` (+ `lang` when translatable) — absent ≡ null ≡ ''. */
function sameLinkScalars(
	a: Record<string, unknown>,
	b: Record<string, unknown>,
	translatable: boolean,
): boolean {
	const scalars = translatable ? LINK_SCALARS_TRANSLATABLE : LINK_SCALARS;
	return scalars.every((key) => linkScalar(a[key]) === linkScalar(b[key]));
}

/** The link fields beside the address (sameRelationLink). */
const LINK_SCALARS = ['type', 'tag_id'] as const;
const LINK_SCALARS_TRANSLATABLE = [...LINK_SCALARS, 'lang'] as const;

function linkScalar(raw: unknown): string {
	return isAbsent(raw) ? '' : String(raw);
}

/** Gates 2b + 2c (the added-relation-locators rule), then 2d (the actor's record list): the first refusal. */
async function refuseNetNewLocator(
	value: Record<string, unknown>,
	context: RelationInsertContext,
	actor: Principal | undefined,
): Promise<{ code: RelationInsertRefusalCode; reason: string } | null> {
	const addedRefusal = await refuseAddedRelationLocator(value, {
		componentTipo: context.componentTipo,
		hostSectionTipo: context.hostSectionTipo,
		model: context.model,
		actor,
		attributedUserId: context.attributedUserId,
	});
	return addedRefusal ?? refuseListWithheldPick(value, actor);
}

/**
 * Gate 2d — THE ACTOR'S RECORD LIST (dd478), the WRITE TWIN of what the pickers
 * offer (owner ruling 2026-12-30, WC-2026-12-30-link-targets-not-project-scoped).
 *
 * A user may link a record OUTSIDE their projects: the search that offered it is
 * not project-scoped, and neither is this door. The one record rule a pick meets
 * is the actor's own dd478 list — a record it withholds is never shown, searched
 * or picked, for a global admin too — so a NET-NEW locator naming one is refused
 * (`record_not_listed`).
 *
 * NO EXISTENCE ORACLE: the verdict reads the list alone (is this id one of the
 * ids the list names for the section?), never the target table, so an id that
 * addresses nothing is refused exactly like a real withheld record.
 *
 * NOT refused: a stored locator (gate 0 returned before this one — a save never
 * removes a link the actor merely cannot see), a locator into a section the list
 * does not name, and anything a user WITHOUT a list links — a locator to a
 * record that does not exist yet stays allowed (an import writes its rows in
 * file order). The actor is the principal the door judges every gate with (the
 * threaded one, else the request's); a write with no principal at all — an
 * engine door — is nobody's pick and meets no list.
 */
async function refuseListWithheldPick(
	value: Record<string, unknown>,
	actor: Principal | undefined,
): Promise<{ code: RelationInsertRefusalCode; reason: string } | null> {
	if (actor === undefined) return null;
	const list = await recordAllowList(actor);
	if (list.unrestricted) return null;
	if (list.admits(String(value.section_tipo), Number(value.section_id))) return null;
	// Names only the address the actor itself sent — nothing is disclosed.
	return {
		code: 'record_not_listed',
		reason: `${String(value.section_tipo)}/${String(value.section_id)} is outside the actor's record list (dd478)`,
	};
}

/**
 * THE CONSTRAINT GATES (picker plan §2.1-§2.3 + D2 gate 2b) — run on the NORMALIZED
 * locator, AFTER the dedup, so a duplicate is dropped exactly as it always was
 * and never counts against the cap. Returns the named refusal, or null to
 * accept.
 *
 * Every answer comes from `relations/picker_constraint.ts`, the resolver the
 * picker READ also calls. That is the whole point: the affordance the tree
 * offers and the persistence this door grants are the same computation, so they
 * cannot drift into "the UI let me pick it and the save silently dropped it".
 */
async function refuseByPickerConstraint(
	value: Record<string, unknown>,
	context: RelationInsertContext,
	constraint: PickerConstraint,
	actor: Principal | undefined,
	resultingCount: number,
	storedLinks: RelationLinkIndex,
): Promise<{ code: RelationInsertRefusalCode; reason: string } | null> {
	const targetSectionTipo = String(value.section_tipo);

	// 0. RE-PERSIST. This locator is already stored: the save is writing it
	// back, not introducing it. EVERY gate below is skipped, because every one
	// of them tests a fact that can change under a record after the link was
	// legitimately made — the target hierarchy deactivated, the saving
	// principal's read grant, the term's `is_indexable` flag, the declared cap
	// lowered. Judging a stored locator against today's answer would delete
	// heritage data on an unrelated save and report success (a `set_data`
	// replays the whole array through here — that is the CSV-import and
	// raw-export round trip). Gate 3 already carried this reasoning for its own
	// case; it is the same argument for all four, so it is made once, here.
	//
	// The gates keep their full force on NET-NEW locators, which is what they
	// exist to police.
	if (isAlreadyStored(value, storedLinks)) {
		return null;
	}

	// 1. TARGET. `isTargetAllowed` resolves BOTH sides through
	// getSectionRealTipo, so a virtual target (rsc170) and its real section
	// (rsc2) name the same thing in either direction.
	//
	// DECLARED EXEMPTION — `constraint.targets` is empty. The caller declares no
	// target section at all (component_relation_children projections, callers
	// whose request_config resolves to nothing on this install), and "no
	// declaration" is not "nothing is permitted": there is simply no target
	// constraint to enforce. Stated here rather than left as a fallthrough,
	// because it is the one escape this gate has and it must stay visible.
	// isTargetAllowed owns that branch so the read path cannot re-decide it.
	if (!(await isTargetAllowed(constraint.targets, targetSectionTipo))) {
		return {
			code: 'off_target',
			reason:
				`'${targetSectionTipo}' is not a target of '${context.componentTipo}' ` +
				`(declared: ${constraint.targets.join(', ')})`,
		};
	}

	// 2. (RETIRED 2026-11-03, owner decision (i) —
	// WC-2026-11-04-tree-picker-read-gate-retired superseding
	// WC-2026-08-14-relation-insert-target-validation addendum item 1.) There is
	// NO read-grant gate on the linked section, for tree pickers either. It was
	// the write twin of the picker read's hierarchy prune; both flipped
	// together: a user who can WRITE a `view:'tree'` component browses its
	// target thesaurus read-only through the component's verified caller chain
	// (area/read.ts, ts_object/ts_api.ts — security/writer_chain_scope.ts) and
	// saves the locator like any portal / autocomplete pick. Authorization IS
	// the caller grant (dispatch enforced >= 2 on componentTipo before this
	// door), exactly as PHP: the only target-permission check in
	// component_portal is delete_all (class.component_portal.php:211-219), and
	// every target reached through an authorized caller is floored to read
	// (permissions.inheritSubdatumPermission).

	// 2b. PROJECT MEMBERSHIP (owner decision 2026-10-21, D2) — the WRITE TWIN of
	// the projects datalist (what is OFFERED and what is PERSISTED are one law) —
	// and 2c. PRESET OWNER (RCX-120, E3): THE ADDED-RELATION-LOCATORS RULE,
	// stated once for every door that adds relation locators
	// (security/added_relation_locators.ts). Gate 0 above already returned for a
	// re-persist, so this locator IS net-new. Then 2d. THE ACTOR'S RECORD LIST
	// (dd478) — refuseListWithheldPick.
	const addedRefusal = await refuseNetNewLocator(value, context, actor);
	if (addedRefusal !== null) return addedRefusal;

	// 3. SELECTABILITY — the term's own answer, re-asked because a rendered
	// affordance is not an authorization (picker plan §2a).
	//
	// TWO DECLARED EXEMPTIONS, both derived on the SERVER (no client assertion
	// selects a code path here), because the plan scopes this gate to "inserts
	// arriving from a thesaurus-target picker" and both halves of that phrase
	// have to be true:
	//
	//  a. THE CALLER IS NOT A TREE PICKER. Relation-mode selectability is the
	//     tree's rule: the caller declares `properties.view: 'tree'` and the
	//     picker renders per-term affordances from `isIndexable`. An ordinary
	//     portal or autocomplete linking into the same thesaurus has NEVER
	//     consulted the flag — tool_indexation's tree was the only surface that
	//     did — so enforcing it there would not tighten an existing rule, it
	//     would invent one. And it would be destructive rather than strict: a
	//     `set_data` re-persists the WHOLE array through this door, so any
	//     stored term predating its section's `is_indexable` flag would be
	//     dropped from the save. Refusing a new pick is a refusal; deleting
	//     stored links on an unrelated save is data loss, and the premise
	//     reserves conservatism for exactly that.
	//  b. THE TARGET DECLARES NO CONTRACT. The section_map names the component
	//     carrying the flag; a target with no such declaration has no rule to
	//     check, and `isTermSelectable` cannot tell "no contract" from "not
	//     selectable" (false for both), so the scope is decided BEFORE asking.
	//     Reading section_map here is the exemption's SCOPE, never a second
	//     copy of the rule — the rule stays in ts_object.isIndexable, behind
	//     isTermSelectable.
	if (
		(await callerDeclaresTreePicker(context.componentTipo)) &&
		(await targetDeclaresSelectability(targetSectionTipo))
	) {
		const targetSectionId = Math.trunc(Number(value.section_id));
		if (!Number.isFinite(targetSectionId)) {
			return {
				code: 'term_not_selectable',
				reason: `'${targetSectionTipo}' declares selectable terms, but '${String(value.section_id)}' is not a record address`,
			};
		}
		if (!(await isTermSelectable(targetSectionTipo, targetSectionId))) {
			return {
				code: 'term_not_selectable',
				reason: `the term ${targetSectionTipo}/${targetSectionId} is not marked selectable in its thesaurus`,
			};
		}
	}

	// 4. THE SELECTION CAP — `properties.data_limit`, re-resolved server-side
	// and never read off the request. Enforced on the RESULTING row set inside
	// the caller's transaction, so N concurrent picks each individually under
	// the limit cannot collectively exceed it.
	//
	// THE SECOND CLAUSE IS NOT SLACK. A save is refused only when it would
	// leave the component holding more than its limit AND MORE THAN IT ALREADY
	// HELD. Live components exist over their declared cap (dd560 declares
	// data_limit 1 and holds 5 frames), and a bare `> limit` test would lock
	// their operators out of editing what is already there — a data-integrity
	// hazard, not a stricter rule. What the cap forbids is GROWTH past the
	// limit; an over-capacity component can be edited and shrunk, never grown.
	//
	// THE COUNT IS PER CAP SCOPE, NOT PER SLOT. `data_limit` on a dataframe is
	// declared per MAIN ITEM — one slot tipo stores the frames of every item of
	// the main component on the record (filterCallerEntries is the read twin of
	// this). Counting the slot would make a `data_limit:1` frame slot accept the
	// first item's frame and refuse every sibling item's, which on a whole-array
	// re-import silently truncates the record. The caller computes the scoped
	// count and hands it in; this gate only compares.
	//
	// BOTH SIDES IN THE SAME SCOPE. `held` (selection_limit − remaining) is
	// what the constraint counted as already stored, and the constraint was
	// resolved WITH the caller's pairing (validateRelationInserts hands it to
	// resolvePickerConstraint), so for a frame it counts the main item's frames,
	// not the slot's. A slot-wide `held` against a per-item `resultingCount`
	// let a `data_limit:1` slot grow item A to two frames as long as the OTHER
	// items' frames outnumbered two — the growth clause never fired.
	return selectionLimitRefusal(constraint, resultingCount, context.componentTipo);
}

/**
 * GATE 4's law — the ONE selection-cap test (also asked by an add_new_element
 * link, {@link assertLinkWithinCap}): refused when the resulting count exceeds
 * the declared limit AND grows past what the scope already held (a component
 * over a limit tightened after the fact may be re-saved, never grown).
 */
function selectionLimitRefusal(
	constraint: PickerConstraint,
	resultingCount: number,
	componentTipo: string,
): { code: RelationInsertRefusalCode; reason: string } | null {
	if (constraint.selection_limit === null || constraint.remaining === null) return null;
	const held = constraint.selection_limit - constraint.remaining;
	if (resultingCount <= constraint.selection_limit || resultingCount <= held) return null;
	return {
		code: 'selection_limit',
		reason: `'${componentTipo}' accepts at most ${constraint.selection_limit} linked record(s)`,
	};
}

/**
 * The CAP SCOPE of a locator: the caller's pairing when it states one; else, for
 * a frame carrying its own main_component_tipo + id_key (an import or
 * maintenance frame, no caller pairing), THAT item; else the slot (null).
 * `data_limit` on a dataframe slot is per main item whoever writes the frame:
 * counting the slot let a shared target (a rating on two items) refuse the
 * second item's frame once gate 0 stopped waving through address-equal frames.
 */
function capScopeOf(
	value: Record<string, unknown>,
	context: RelationInsertContext,
): DataframePairing | null {
	if (context.pairing !== undefined && context.pairing !== null) return context.pairing;
	if (context.model !== 'component_dataframe' || !isDataframeEntry(value)) return null;
	return framesOwnScope(value, context.componentTipo);
}

/**
 * A NET-NEW frame on a component that stores no frames (RDA-1787): refused. Every reader
 * tells a frame from a link by the entry's own keys (dataframe_slots.ts isFrameEntry), so
 * one stored in a portal would escape its `data_limit` and be dropped by a Time Machine
 * restore. One already stored is written back, as every stored link (gate 0).
 */
function frameOnOtherModel(
	value: Record<string, unknown>,
	context: RelationInsertContext,
): InsertRefusal | null {
	if (context.model === 'component_dataframe' || !isFrameEntry(value)) return null;
	return {
		code: 'frame_on_other_model',
		reason: `'${context.componentTipo}' holds links, not dataframe entries (type 'dd490' / main_component_tipo)`,
	};
}

/** A pairing-less frame's own main item (main_component_tipo + id_key), or null (legacy: no id_key). */
function framesOwnScope(frame: Record<string, unknown>, slotTipo: string): DataframePairing | null {
	const main = frame.main_component_tipo;
	const idKey = frame.id_key;
	if (typeof main !== 'string' || main === '') return null;
	if (typeof idKey !== 'number' && typeof idKey !== 'string') return null;
	return { frameTipo: slotTipo, mainComponentTipo: main, idKey };
}

/**
 * How many rows would the CAP SCOPE hold if this locator lands?
 *
 * The scope is the slot for an ordinary relation component, and the MAIN ITEM
 * for a dataframe frame — because that is the unit `data_limit` is declared in
 * (one slot tipo carries the frames of every main item on the record). Counting
 * the slot for a frame turns a `data_limit:1` label slot into "one frame per
 * RECORD" instead of "one frame per item", which silently truncates any
 * whole-array re-persist of a multi-item record.
 *
 * @param baseline the items already in the set for this save (stored or accepted), counted per scope.
 * @param scope    the cap scope (capScopeOf): the main item, or null for the slot.
 */
function resultingCountInCapScope(
	baseline: CapScopeCounts,
	scope: DataframePairing | null,
): number {
	// One scope predicate — `picker_constraint.inCapScope`, kept incrementally by
	// CapScopeCounts (same fields, same String comparison) — so the count the
	// resolver makes for `held` and the count made here for `resulting` are
	// the SAME filter, never two.
	return baseline.resultingCount(scope);
}

/**
 * Is this locator ALREADY STORED on the component — i.e. is this save writing
 * it back rather than introducing it?
 *
 * THE LINK IDENTITY ({@link sameRelationLink}) — the dedup's own predicate
 * (RCY-170). It used to compare the ADDRESS ONLY (plus the pairing block for a
 * caller-paired frame), so a net-new locator sharing a stored target — another
 * tag_id, another type, an import frame for another main item — read as a
 * re-persist and skipped every constraint gate, the data_limit cap included.
 * Only a locator EQUAL to a stored link is written back unjudged now; the
 * fields a re-persist legitimately rewrites (`id`, the forced
 * `from_component_tipo`) are not identity, and the address keeps the locator
 * law's loose section_id (a stored '05' IS record 5 — the int-vs-string
 * pre-sweep case), so a genuine re-persist is never handed to the gates.
 */
function isAlreadyStored(value: Record<string, unknown>, storedLinks: RelationLinkIndex): boolean {
	return storedLinks.find(value) !== undefined;
}

/**
 * The request-context principal, read per call — the BACKSTOP behind
 * `RelationInsertContext.principal`, never the primary channel.
 */
async function ambientPrincipal(): Promise<Principal | undefined> {
	const { currentPrincipal } = await import('../security/request_context.ts');
	return currentPrincipal();
}

/**
 * Is this caller a TREE PICKER? The SCOPE of gate 3's exemption (a), and only
 * that.
 *
 * The caller's own ontology `properties.view` — the same declaration the read
 * path resolves into `context.view === 'tree'` to grant picker mode, so the
 * write path's scope is derived from the identical fact and no client string
 * chooses it. A ddo_map-level `view` is deliberately NOT consulted: it is a
 * per-caller-context display choice that this door has no caller context for,
 * and guessing one would be the second, unvalidatable authority the picker
 * design exists to remove.
 */
async function callerDeclaresTreePicker(componentTipo: string): Promise<boolean> {
	const { getNode } = await import('../ontology/resolver.ts');
	return (
		((await getNode(componentTipo))?.properties as { view?: unknown } | null | undefined)?.view ===
		'tree'
	);
}

/**
 * Does this target section declare a per-term selectability contract? The SCOPE
 * of gate 3's exemption (b), and only that.
 *
 * The predicate itself lives in ontology/section_map.ts and is SHARED with
 * section/read.ts, which stamps the same answer on list rows so the picker's
 * affordance and this gate cannot disagree — ledger:
 * WC-2026-08-17-list-row-selectability-declared. It used to be a private copy
 * here; two copies of a gate predicate is how the arrow went missing on rows
 * this gate was already exempting.
 */
async function targetDeclaresSelectability(sectionTipo: string): Promise<boolean> {
	const { declaresTermSelectability } = await import('../ontology/section_map.ts');
	return await declaresTermSelectability(sectionTipo);
}

/**
 * The component's effective relation type (PHP component_relation_common
 * __construct :217-229): properties->config_relation->relation_type of the
 * component's OWN tipo, falling back to the concrete class default
 * (descriptor.defaultRelationType — PHP $default_relation_type). The
 * properties lookup MUST key on the tipo, not the normalized model: rsc860
 * normalizes component_autocomplete_hi → component_portal but its own
 * properties keep relation_type dd96 (the tool_indexation link type).
 */
export async function getRelationTypeByTipo(tipo: string): Promise<string> {
	const { getNode, getModelByTipo } = await import('../ontology/resolver.ts');
	const configured = (
		(await getNode(tipo))?.properties as {
			config_relation?: { relation_type?: unknown };
		} | null
	)?.config_relation?.relation_type;
	if (typeof configured === 'string' && configured !== '') return configured;
	const model = (await getModelByTipo(tipo)) ?? '';
	return getComponentModel(model)?.defaultRelationType ?? 'dd151';
}

/**
 * PHP trait.dataframe_common::remove_dataframe_data_by_id (:280-369) — the
 * server-authoritative cascade fired when ONE data item of a main component
 * is removed: every dataframe slot of the main (readMainSlots — relation AND
 * literal mains, iri's fixed dd560 and caller-injected slots included) loses
 * the frame
 * locators paired with that item (id_key contract), sibling items' frames
 * untouched.
 *
 * PHP-fidelity details (S1-05):
 * - The slot strip emits NO Time Machine row: PHP suppresses the slot's own
 *   TM entry (tm_record::$save_tm=false, REL-01) because the MAIN component's
 *   TM row captures the full state — true since 2026-09-27: every caller's
 *   main's lg-nolan row is written after this strip (relations/dataframe_slots.ts
 *   recordMainHistory — the two lanes), so it
 *   carries the slots' frames as the strip left them. A separate slot row
 *   would break TM restore ordering. The modified stamps are the caller's
 *   responsibility too (the main save/delete path refreshes them).
 * - The delete policy is the SLOT's (dataframeDeletePolicyOf, relations/
 *   dataframe.ts — PHP read it from the main, which no shipped node carried):
 *   'unlink' clears slot entries only; 'delete_target' empties the unlinked
 *   frame TARGET records, row kept (targets collected BEFORE clearing, wiped
 *   AFTER every slot write; per-target failures log and continue). No policy
 *   removes a target row — the v6 `hard_delete: true` is inert
 *   (WC-2026-09-29-dataframe-hard-delete-retired).
 *
 * `itemIds` — EVERY item the operation removed, in one call: each slot is read,
 * split and written once. One call per item re-read and re-wrote the record's
 * slots N times for a replace of N items (quadratic bytes, uncharged — the
 * RCZ-004 class).
 */
export async function removeDataframeDataById(
	table: string,
	sectionTipo: string,
	sectionId: number,
	mainComponentTipo: string,
	itemIds: readonly number[],
	userId: number,
	bulkProcessId: number | null = null,
): Promise<void> {
	if (itemIds.length === 0) return;
	const strippedIds = new Set(itemIds);
	// THE one slot-discovery law (dataframe_slots.ts readMainSlots — the set the
	// Time Machine composes): ontology dataframe children ∪ own show/hide ddos ∪
	// the model's fixed frames ∪ every key of THIS record holding one of the
	// main's frames — so a literal main switched on with has_dataframe,
	// component_iri's fixed dd560 slot AND a slot a caller injected (named only
	// by a caller's map; B3 review M3, owner ruling 2026-11-21) cascade exactly
	// like a relation main's declared slot. Read under the caller's row lock.
	const { slots: slotTipos } = await readMainSlots(
		{ table, sectionTipo, sectionId },
		mainComponentTipo,
	);
	if (slotTipos.length === 0) return;

	// Delete policy PER SLOT, read from the SLOT node (dataframeDeletePolicyOf:
	// `dataframe.delete_policy: "delete_target"` = soft wipe, else unlink). The targets are lifted from the RAW stored entries BEFORE the
	// strip and handed to the applier only AFTER every slot write; the applier
	// queues the deletes on the commit lane — a target is never deleted while a
	// locator still addresses it (see applyDataframeDeletePolicy).
	const pendingDeletes: SlotRelease[] = [];

	const { updateMatrixKeyData } = await import('../db/matrix_write.ts');
	for (const slotTipo of slotTipos) {
		const rows = (await sql.unsafe(
			`SELECT relation->$1 AS items FROM "${table}" WHERE section_tipo = $2 AND section_id = $3`,
			[slotTipo, sectionTipo, sectionId],
		)) as { items: unknown }[];
		const slotItems = Array.isArray(rows[0]?.items)
			? (rows[0].items as Record<string, unknown>[])
			: [];
		if (slotItems.length === 0) continue;

		const kept: Record<string, unknown>[] = [];
		const removed: Record<string, unknown>[] = [];
		for (const entry of slotItems) {
			const idKey = Number(entry.id_key);
			const stripped =
				strippedIds.has(idKey) && dataframeEntryMatches(entry, mainComponentTipo, idKey, slotTipo);
			(stripped ? removed : kept).push(entry);
		}
		if (removed.length === 0) continue; // nothing paired with these items

		const release = await slotRelease(slotTipo, removed, kept);
		if (release !== null) pendingDeletes.push(release);
		// Slot write with NO TM row (see the contract note above): null value
		// removes the key, like PHP set_data(null)+save on an emptied slot.
		await updateMatrixKeyData(
			table,
			sectionTipo,
			sectionId,
			'relation',
			slotTipo,
			kept.length > 0 ? kept : null,
		);
	}

	// Under a bulk run the wipes carry its id: each emptied target gets its
	// role-4 snapshot, so the run's revert can write its data back (D3).
	for (const pending of pendingDeletes) {
		await applyDataframeDeletePolicy(pending.policy, pending.targets, userId, bulkProcessId);
	}
}

/** The frame targets a slot's removed entries release, under its destructive policy. */
interface SlotRelease {
	policy: 'delete_target';
	targets: DataframeTarget[];
}

/**
 * What frames leaving a slot release, by the SLOT's own policy; null under
 * `unlink`. A target a KEPT frame still links keeps its data (noLongerLinked).
 */
async function slotRelease(
	slotTipo: string,
	removed: readonly Record<string, unknown>[],
	kept: readonly Record<string, unknown>[],
): Promise<SlotRelease | null> {
	const policy = dataframeDeletePolicyOf((await getNode(slotTipo))?.properties);
	if (policy === 'unlink') return null;
	return { policy, targets: dataframeTargetsOf(noLongerLinked(removed, kept)) };
}

/**
 * THE WRITE HALF of "a frame is served to its main's reader" (dataframe.ts
 * SEC7-095; RDA-646): whoever may not read a main may not store, replace or drop
 * its frames, whatever they hold on the slot. The mains judged are the caller's
 * pairing main and every main whose frames differ between `before` and `after`: a
 * whole-slot write by a reader the read withheld some frames from would drop
 * exactly those. No principal = an internal write, not judged. THROWS perm.denied.
 */
export async function assertSlotChangeMains(
	principal: Principal | undefined,
	slot: { tipo: string; sectionTipo: string; sectionId: number },
	callerMain: string | null,
	before: unknown,
	after: unknown,
): Promise<void> {
	if (principal === undefined) return;
	const frame = { section: slot.sectionTipo, slotTipo: slot.tipo, recordId: slot.sectionId };
	const mains = new Set(mainsOfSlotChange(before, after));
	if (callerMain !== null) mains.add(callerMain);
	for (const main of mains) {
		if ((await frameMainLevel(principal, frame, main)) >= 1) continue;
		throw new DedaloError('perm.denied', {
			message: `dataframe slot ${slot.tipo}: user ${principal.userId} may not read its main ${main}, so may not write its frames`,
			coordinates: { section_tipo: slot.sectionTipo, tipo: main, required: 1 },
		});
	}
}

/**
 * Frames unlinked by addressing their SLOT itself (RDA-638): the slot's policy
 * applies exactly as when the slot is saved, target write grant included.
 */
async function applyUnlinkedFramesPolicy(
	model: string,
	grant: RecordGrant,
	removed: readonly Record<string, unknown>[],
	kept: readonly Record<string, unknown>[],
): Promise<void> {
	if (model !== 'component_dataframe') return;
	const { componentTipo: tipo, sectionTipo, sectionId, userId } = grant;
	const actor = await resolvePrincipal(userId);
	await assertSlotChangeMains(actor, { tipo, sectionTipo, sectionId }, null, removed, []);
	const release = await slotRelease(tipo, removed, kept);
	if (release !== null) await applyDataframeDeletePolicy(release.policy, release.targets, userId);
}

/** The item ids `entries` hold — what pairs their frames; an entry with no id (pre-migration) pairs none. */
export function pairedItemIds(entries: readonly unknown[]): number[] {
	return entries
		.map((entry) => (entry as { id?: unknown } | null)?.id)
		.filter((id) => id !== undefined && id !== null)
		.map((id) => Math.trunc(Number(id)));
}

/**
 * What {@link deletePortalLocator} ANSWERS with. Not a wire envelope: a refusal
 * is a THROW, so `removed` is always a real count (0 = nothing matched).
 */
export interface PortalLocatorRemoval {
	/** How many stored locators the call removed. */
	removed: number;
	/** The operator narrative the panel prints (PHP `msg`, one line per outcome). */
	msg: string[];
}

/**
 * dd_component_portal_api.delete_locator (PHP): remove every stored locator
 * matching the given partial locator on ar_properties via
 * locator::compare_locators (empty ar_properties → full property-UNION strict
 * compare, property_exists semantics, section_id-only loose match,
 * paginated_key always excluded). A missing locator.type auto-sets to the
 * component's relation type; a MISMATCHED type aborts (PHP
 * remove_locator_from_data guard). Each removed locator cascades its paired
 * dataframe slot entries (remove_dataframe_data_by_id, S1-05). ANSWERS with a
 * `PortalLocatorRemoval` payload (never a wire envelope).
 *
 * THIS IS THE DOOR (SEC-2, closure 2026-09-26 Step 3): the target goes
 * through THE WRITE DOOR (`authorizeRecordAccess`: write, level 2, section
 * floor 2 — the dd128-aware PAIR and the record SCOPE) BEFORE any read, lock
 * or write; the effect ({@link removePortalLocatorUnderGrant}) is private and
 * takes the grant, so it cannot be reached with an unauthorized request. The
 * order: address → grammar → section floor 2 → pair 2 → scope → model →
 * locator → the locked transaction. REFUSES by THROWING (ERRORS_SPEC §4):
 *   - `request.invalid_options` — a missing address; once authorized, a
 *     missing / non-object locator;
 *   - `request.invalid`         — a tipo or section_id that is not a target
 *     (identifier grammar, an integer id);
 *   - `perm.denied`             — the section below 2 (consultation-capped) or
 *     the (section, portal) pair below 2 (dd128 own-record aware);
 *   - `perm.out_of_scope`       — the record is outside the caller's projects,
 *     or its id is not a record address (non-positive), admins included;
 *   - `request.invalid_model`   — once authorized, a component that stores no
 *     locators (its model is not a relation-column model, or unknown);
 *   - `record.derived_slot`     — once authorized, a COVERED observer slot (a
 *     derived mirror: the unlink would vanish at the next recompute).
 */
export async function deletePortalLocator(
	// `isDeveloper` is optional so an existing caller that only knows the
	// identity + admin flag still type-checks; it is only consulted for the
	// maintenance AREA gate, which no portal section can ever be, and a caller
	// that omits it is asserting "not a developer".
	principal: Omit<Principal, 'isDeveloper'> & Partial<Pick<Principal, 'isDeveloper'>>,
	// KEPT UNION: `source` is the RQO body of dd_component_portal_api
	// .delete_locator, an uncoerced wire door — legacy clients still post the
	// string form. The write door parses it (an integer id, gated tipos).
	source: { tipo?: string; section_tipo?: string; section_id?: string | number },
	options: { locator?: Record<string, unknown>; ar_properties?: string[] },
): Promise<PortalLocatorRemoval> {
	const tipo = source.tipo ?? '';
	const sectionTipo = source.section_tipo ?? '';
	const sectionId = source.section_id;
	// 1. The address — the door needs one to authorize.
	if (tipo === '' || sectionTipo === '' || sectionId === undefined || sectionId === null) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'Missing required source (section_tipo, tipo, section_id)',
			coordinates: { section_tipo: sectionTipo, tipo },
		});
	}
	// 2-4. THE WRITE DOOR: grammar, the section floor (2, consultation-capped:
	// PHP security::assert_section_permission($section_tipo, 2)), the PAIR at 2
	// (dd128 own-record aware — a user-manager cannot unlink their own
	// profile/active/admin) and the record SCOPE (the caller's projects; a
	// non-positive id refused for every caller, admins included). Nothing is
	// read, locked or written before it answers.
	const { authorizeRecordAccess } = await import('../security/write_door.ts');
	const actor: Principal = { isDeveloper: false, ...principal };
	const authorized = await authorizeRecordAccess(
		actor,
		{ section_tipo: sectionTipo, component_tipo: tipo, section_id: sectionId },
		{ mode: 'write', level: 2, sectionFloor: 2, door: 'relations.delete_portal_locator' },
	);
	// The links live under the DATA tipo (WC-020): an alias is authorized as itself, and
	// its target's slot is what is read, judged and written — as a save through it does.
	const grant = { ...authorized, componentTipo: await resolveDataTipo(authorized.componentTipo) };
	// 5. THE MODEL (owner ruling 2026-11-27, the dated addendum on
	// WC-2026-10-01-delete-locator-write-door) — after the door (an unauthorized
	// caller learns nothing about the model), before anything is read or locked:
	// this door unlinks LOCATORS, so the component must store in the relation
	// column; and a COVERED observer slot (a set_dato_external mirror) is derived
	// data — an unlink would vanish at the next recompute (record.derived_slot).
	await assertUnlinkableComponent(grant);
	// 6. The locator — validated only once the caller is authorized (an
	// unauthorized caller learns nothing about the payload's shape; the
	// delete_tag precedent).
	const locator = options.locator;
	if (locator === undefined || locator === null || typeof locator !== 'object') {
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'options.locator is mandatory',
			coordinates: { section_tipo: grant.sectionTipo, tipo: grant.componentTipo },
		});
	}
	// Empty/omitted ar_properties passes through as [] — PHP's API layer never
	// substitutes the method's 4-field default here, so compare_locators runs
	// its full property-UNION strict compare (substituting the default
	// over-deletes: a second locator to the same target with a different
	// tag_id would be destroyed).
	const properties = unlinkProperties(options.ar_properties, locator);
	return removePortalLocatorUnderGrant(grant, locator, properties);
}

/**
 * The unlink's compare list (RDA-668): names of the CLOSED set of locator
 * properties, each once, at least one of them carried by the posted locator
 * (`type` always is: the door stamps it). compareLocators SKIPS a property absent
 * on both sides, so a list of misspelled or absent names matched every stored
 * link and unlinked the whole component; and its length was the caller's, run
 * against every stored link under the row lock.
 */
function unlinkProperties(raw: unknown, locator: Record<string, unknown>): string[] {
	if (!Array.isArray(raw) || raw.length === 0) return [];
	const names = new Set<unknown>(raw);
	const isLocatorProperty = (name: unknown): name is string =>
		typeof name === 'string' && Object.hasOwn(locatorSchema.shape, name);
	const known = [...names].filter(isLocatorProperty);
	const compares = known.some((name) => name === 'type' || Object.hasOwn(locator, name));
	if (known.length === names.size && compares) return known;
	throw new DedaloError('request.invalid_options', {
		publicMessage:
			'options.ar_properties must name locator properties, one of them present in options.locator',
	});
}

/**
 * The stored-link test of one unlink. PHP locator::compare_locators semantics:
 * property present on exactly one side → not equal; absent on both → skip;
 * section_id loose, every other property strict (stored tag_id '7' vs sent 7 does
 * NOT match); READ_TIME_LOCATOR_KEYS always excluded: the client echoes them, storage never holds them.
 *
 * With no list the compare is over the UNION of both key sets, so two links with a
 * different number of keys are never equal: asked first, a posted locator of any
 * width costs one comparison per stored link, not its width.
 */
function unlinkMatcher(
	compare: Record<string, unknown>,
	properties: readonly string[],
): (link: unknown) => boolean {
	const width = (link: object) =>
		Object.keys(link).length -
		READ_TIME_LOCATOR_KEYS.filter((key) => Object.hasOwn(link, key)).length;
	const compareWidth = width(compare);
	return (link) => {
		if (!isObjectLike(link)) return false;
		if (properties.length === 0 && width(link) !== compareWidth) return false;
		return compareLocators(link as Locator, compare as Locator, properties, [
			...READ_TIME_LOCATOR_KEYS,
		]);
	};
}

/**
 * The unlink door's model law (step 5 of {@link deletePortalLocator}): the
 * granted component's model is known and stores in the `relation` column, else
 * `request.invalid_model`; a COVERED observer slot is `record.derived_slot`
 * (section_record/record_write.ts §3k). Reads only the ontology — no row.
 */
async function assertUnlinkableComponent(grant: RecordGrant): Promise<void> {
	const { componentTipo: tipo, sectionTipo, sectionId } = grant;
	const { getModelByTipo, getColumnNameByModel, getMatrixTableFromTipo } = await import(
		'../ontology/resolver.ts'
	);
	const model = await getModelByTipo(tipo);
	if (model === null || getColumnNameByModel(model) !== 'relation') {
		throw new DedaloError('request.invalid_model', {
			message: `delete_locator: '${tipo}' (${model ?? 'unknown model'}) holds no locators`,
			coordinates: { section_tipo: sectionTipo, tipo, model: model ?? '' },
		});
	}
	const { assertNotCoveredSlot } = await import('../section_record/index.ts');
	const table = (await getMatrixTableFromTipo(sectionTipo)) ?? 'matrix';
	await assertNotCoveredSlot(
		{ table, sectionTipo, sectionId },
		'relation',
		tipo,
		'relations.delete_portal_locator',
	);
}

/**
 * THE EFFECT of {@link deletePortalLocator}, reachable ONLY through it: module
 * private, and typed on the write door's {@link RecordGrant} — every address
 * (section, component, record) and the audit actor come from the grant. The
 * whole read-modify-write runs in ONE transaction under the row lock.
 */
async function removePortalLocatorUnderGrant(
	grant: RecordGrant,
	locator: Record<string, unknown>,
	properties: readonly string[],
): Promise<PortalLocatorRemoval> {
	// Every address below is the GRANT's — the door's validated, authorized
	// target — never the request it was authorized from (no `source` or
	// principal is in scope here).
	const { componentTipo: tipo, sectionTipo, sectionId } = grant;
	const { getMatrixTableFromTipo, getModelByTipo, getColumnNameByModel } = await import(
		'../ontology/resolver.ts'
	);
	const { readMatrixRecord } = await import('../db/matrix.ts');
	const { persistRelationRemovalKeys } = await import('../section_record/index.ts');
	const model = (await getModelByTipo(tipo)) ?? '';
	const column = getColumnNameByModel(model) ?? 'relation';
	const table = (await getMatrixTableFromTipo(sectionTipo)) ?? 'matrix';

	// W11 (2026-08-02, observer-cascade prerequisite): the read → JS filter →
	// whole-key replace below was an UNLOCKED read-modify-write on the pooled
	// connection — two concurrent removals on the same record each read the
	// full bag, each wrote its own filtered copy, and the second COMMIT undid
	// the first removal (lost update); any cascade wired through this door
	// would then propagate from a bag state that never existed. The whole RMW
	// (+ the dataframe cascade + the TM audit row) now runs in ONE transaction
	// with the row locked FOR UPDATE before the read, so concurrent removals
	// serialize and the write+audit commit atomically. The post-commit fan-out
	// (save event, permission caches, observers) stays OUTSIDE the transaction
	// — observers must see committed state and may never run in an ambient tx
	// (B6, see observers.ts runObserverCascadeHop).
	const outcome = await withTransaction(async () => {
		// Row lock first — the identifier is the allowlist-validated matrix
		// table; both values are bound. ZERO-ROW GUARD (review 2026-08-02): a
		// FOR UPDATE that matches no row LOCKS NOTHING, and under READ COMMITTED
		// the readMatrixRecord below takes a FRESH snapshot — a record committed
		// between the two statements would then be read-modify-written with NO
		// lock, re-opening the W11 lost-update window. Never proceed past the
		// lock unless it actually returned (and therefore locked) the row; a
		// record that does not exist under the lock has no locators to remove —
		// byte-identical empty-data response.
		const lockedRows = (await sql.unsafe(
			`SELECT id FROM "${table}" WHERE section_tipo = $1 AND section_id = $2 FOR NO KEY UPDATE`,
			[sectionTipo, sectionId],
		)) as { id: number }[];
		if (lockedRows.length === 0) {
			return {
				emptyData: true,
				typeMismatch: false,
				removed: 0,
				removedLocators: [] as Record<string, unknown>[],
			};
		}
		const record = await readMatrixRecord(table, sectionTipo, sectionId);
		const items =
			((
				record?.columns[column as keyof typeof record.columns] as Record<string, unknown[]> | null
			)?.[tipo] as Record<string, unknown>[]) ?? [];
		if (items.length === 0) {
			return {
				emptyData: true,
				typeMismatch: false,
				removed: 0,
				removedLocators: [] as Record<string, unknown>[],
			};
		}

		// type guard (PHP remove_locator_from_data): default a missing type to the
		// component's OWN relation type (config_relation.relation_type of the tipo,
		// then the class default — rsc860 is dd96, not dd151); abort on mismatch.
		// PHP isset() treats null like absent, so null auto-sets too. Runs AFTER
		// the empty-data check (PHP order — the empty-data message wins).
		const compare = { ...locator };
		const relationType = await getRelationTypeByTipo(tipo);
		if (compare.type === undefined || compare.type === null) {
			compare.type = relationType;
		} else if (compare.type !== relationType) {
			return {
				emptyData: false,
				typeMismatch: true,
				removed: 0,
				removedLocators: [] as Record<string, unknown>[],
			};
		}

		const kept: Record<string, unknown>[] = [];
		const removedLocators: Record<string, unknown>[] = [];
		const matches = unlinkMatcher(compare, properties);
		const links = await linksWithType(items, tipo);
		for (const [index, item] of items.entries()) {
			if (matches(links[index])) {
				removedLocators.push(item);
			} else {
				// PHP re-persists survivors through the locator class, which CASTS
				// tag_id to string — mirror the normalization.
				kept.push(
					item?.tag_id !== undefined && item.tag_id !== null
						? { ...item, tag_id: String(item.tag_id) }
						: item,
				);
			}
		}
		if (removedLocators.length > 0) {
			// The main's slots BEFORE the cascade strips them — the history's
			// BEFORE side (two lanes: a stripped frame is an lg-nolan change).
			const slotsBefore = await readMainSlots({ table, sectionTipo, sectionId: sectionId }, tipo);
			// Dataframe cascade (PHP remove_locator_from_data :1362): each removed
			// locator strips the frame entries paired with its item id (unified
			// id_key pairing). Pre-migration locators without an id have no id_key
			// to pair on — PHP skips them too.
			await removeDataframeDataById(
				table,
				sectionTipo,
				sectionId,
				tipo,
				pairedItemIds(removedLocators),
				grant.userId,
			);
			// THE SURVIVORS GO THROUGH THE WRITE CHOKEPOINT — its REMOVAL-LAW entry
			// (P1-8 / DATA-16 + DATA-17; CLOSURE_PLAN Step 2). This door used to
			// re-persist them with the raw per-key primitive, so the record's own
			// dd197/dd201 kept naming the PREVIOUS edit while the Time Machine said
			// "user U changed this at T" (PHP's delete_locator → $component->Save()
			// DID refresh the stamps), and nothing enqueued the record for re-index.
			// The chokepoint merges the stamps into the SAME UPDATE, derives
			// `relation_search` there too (P1-7 / DATA-12: the ancestor index moves
			// with the locators — this is one of the removal doors, so every
			// relation key is re-indexed), and its post-write hook fires the save
			// event (deferred to COMMIT), the security reaction (a removed
			// dd244/dd131 locator is an account transition — the revocation rides the
			// COMMIT-ONLY lane), the RAG index event (joins this transaction) AND the
			// observer cascade: the ledger records the key's before-image read under
			// this door's row lock and drains `{saved: kept, removed}` after COMMIT
			// (PHP delete_locator → Save() → propagate_to_observers).
			await persistRelationRemovalKeys(
				{ table, sectionTipo, sectionId: sectionId },
				[{ column: column as MatrixJsonbColumn, key: tipo, value: kept }],
				{ userId: grant.userId },
				{ actor: grant.userId },
			);
			// The history, two lanes (dataframe_slots.ts recordMainHistory): the
			// portal's kept locators in its value lane, and — when the cascade
			// above stripped a frame — the lg-nolan row with the slots as they
			// stand now. A slot tipo records the lg-nolan row of the main(s) the
			// removed frames belonged to, never its own.
			await recordKeyChangeRows(
				{ table, sectionTipo, sectionId: sectionId },
				tipo,
				{ before: items, after: kept, requestLang: 'lg-nolan', slotsBefore },
				historyStamp(grant.userId, null),
			);
			await applyUnlinkedFramesPolicy(model, grant, removedLocators, kept);
		}
		return {
			emptyData: false,
			typeMismatch: false,
			removed: removedLocators.length,
			removedLocators,
		};
	});

	return removalResponse(outcome, model, tipo);
}

/** The door's response to one removal outcome (PHP remove_locator_from_data's messages). */
function removalResponse(
	outcome: { emptyData: boolean; typeMismatch: boolean; removed: number },
	model: string,
	tipo: string,
): PortalLocatorRemoval {
	const msg: string[] = [];
	if (outcome.emptyData) {
		msg.push(`No locators are removed (${model} - ${tipo}). The component data is empty`);
		return { removed: 0, msg };
	}
	if (outcome.typeMismatch) {
		msg.push(`No locators are removed (${model} - ${tipo})`);
		return { removed: 0, msg };
	}
	const removed = outcome.removed;
	if (removed > 0) {
		// Cache invalidation + the security reaction (Opus review 2026-07-10, C2:
		// removing a SECURITY locator — dd244 admin flag, dd1725 profile, dd170
		// projects — used to leave every security cache stale until the TTL; a
		// demoted admin kept admin for up to 300s) are OBLIGATIONS OF THE WRITE
		// CHOKEPOINT since this door persists through it (above): the save event
		// and the idempotent cache clears were deferred to the COMMIT of the
		// transaction above, the revocation to its COMMIT-ONLY lane — so by this
		// line they have all run against the committed bag. Nothing to remember
		// here any more; the census gate pins the reach.
		// The observer cascade is NOT fired here any more: the removal-law write
		// above declared it to the obligation ledger, which drained it after the
		// COMMIT of the transaction above — `{saved: kept, removed}` from the
		// before-image read under the row lock (CLOSURE_PLAN Step 2, CORE-1).
		msg.push(`Deleted ${removed} locators (${model} - ${tipo})`);
	} else {
		msg.push(`No locators are removed (${model} - ${tipo})`);
	}
	return { removed, msg };
}

/**
 * `validated` (a relation `set_data` replace, already through the insert door)
 * with each ID-LESS locator given the id of the stored locator it IS — a copy,
 * the caller's objects never mutated. The relation twin of the literal
 * `adoptStoredItemIds` (concepts/item_value.ts): a CSV cell or a propagate
 * value names no locator id, and without this the save's id safety net
 * re-minted one per element, so an unchanged re-import (a) wrote an undo pair +
 * a visible row and (b) left every paired dataframe frame keyed (`id_key`) to
 * the OLD id — unpaired (review 2026-09-28).
 *
 * The same LINK: THE link identity ({@link sameRelationLink} — the dedup's and
 * gate 0's predicate, RCY-170). The stored twin at the
 * SAME position wins (a repeated target keeps its own id); otherwise the first
 * unclaimed match. No stored id is ever adopted twice, nor one an incoming
 * locator already names.
 *
 * LINEAR (RCZ-004): the "first unclaimed match" is read from the stored links
 * bucketed by the link key (RelationLinkIndex's), each bucket walked from a
 * cursor that only ever moves past CLAIMED entries — it was a `find` over the
 * whole stored array per id-less locator, O(m × stored) for one set_data.
 */
export function adoptStoredLocatorIds(
	validated: readonly Record<string, unknown>[],
	stored: readonly unknown[],
	options: { translatable: boolean },
): Record<string, unknown>[] {
	const sameLink = (a: Record<string, unknown>, b: Record<string, unknown>): boolean =>
		sameRelationLink(a, b, options.translatable);
	const storedLocators = stored.map((item) =>
		item !== null && typeof item === 'object' && !lacksId(item as Record<string, unknown>)
			? (item as Record<string, unknown>)
			: null,
	);
	const claimed = new Set(
		validated.filter((item) => !lacksId(item)).map((item) => String(item.id)),
	);
	const claimable = (candidate: Record<string, unknown> | null, locator: Record<string, unknown>) =>
		candidate !== null && !claimed.has(String(candidate.id)) && sameLink(locator, candidate);
	const buckets = new StoredLinkBuckets(storedLocators, options.translatable);
	return validated.map((locator, index) => {
		if (!lacksId(locator)) return locator;
		const twin = claimable(storedLocators[index] ?? null, locator)
			? storedLocators[index]
			: buckets.firstUnclaimed(locator, claimed, claimable);
		if (twin === undefined || twin === null) return locator;
		claimed.add(String(twin.id));
		return { ...locator, id: twin.id };
	});
}

/**
 * The stored links of adoptStoredLocatorIds by link key, in stored order, each
 * bucket with a cursor past its leading CLAIMED entries (claims only grow, so
 * a claimed entry is never claimable again — the walk is amortized linear).
 */
class StoredLinkBuckets {
	readonly #buckets = new Map<string, { items: Record<string, unknown>[]; cursor: number }>();

	constructor(
		storedLocators: readonly (Record<string, unknown> | null)[],
		private readonly translatable: boolean,
	) {
		for (const item of storedLocators) {
			if (item === null) continue;
			const key = relationLinkKey(item, translatable);
			if (key === null) continue;
			const bucket = this.#buckets.get(key);
			if (bucket === undefined) this.#buckets.set(key, { items: [item], cursor: 0 });
			else bucket.items.push(item);
		}
	}

	/** The first stored link, in stored order, `claimable` admits for `locator`. */
	firstUnclaimed(
		locator: Record<string, unknown>,
		claimed: ReadonlySet<string>,
		claimable: (
			candidate: Record<string, unknown> | null,
			locator: Record<string, unknown>,
		) => boolean,
	): Record<string, unknown> | undefined {
		const key = relationLinkKey(locator, this.translatable);
		const bucket = key === null ? undefined : this.#buckets.get(key);
		if (bucket === undefined) return undefined;
		while (
			bucket.cursor < bucket.items.length &&
			claimed.has(String(bucket.items[bucket.cursor]?.id))
		) {
			bucket.cursor += 1;
		}
		for (let at = bucket.cursor; at < bucket.items.length; at += 1) {
			const candidate = bucket.items[at] as Record<string, unknown>;
			if (claimable(candidate, locator)) return candidate;
		}
		return undefined;
	}
}

function lacksId(item: Record<string, unknown>): boolean {
	return item.id === undefined || item.id === null || item.id === '';
}

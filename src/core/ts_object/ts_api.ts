/**
 * DD_TS_API (PHP core/api/v1/common/class.dd_ts_api.php) — the thesaurus-tree
 * read/write API surface. Five actions, byte-parity envelopes and VERBATIM msg
 * strings (asserted by the PHP tests): get_node_data, get_children_data,
 * add_child, update_parent_data, save_order.
 *
 * Reads gate at permission ≥1, writes at ≥2 (PHP common::get_permissions on the
 * section). Every mutation runs inside ONE tree transaction (tree_locks.ts
 * withTreeTransaction — a deadlock victim is re-run from the start) that first
 * acquires the PHP-identical advisory node lock(s), then the row locks of the
 * lock law (relations/parent.ts MUTATION HALF), does all validation BEFORE any
 * write (no orphan window), writes every key through the record-write
 * chokepoint with its Time Machine rows (parent.ts persistTreeKeys — PHP
 * component->save()), and invalidates caches only AFTER commit. Cache invalidation and
 * the dd_ontology order sync run post-commit, never inside the tx.
 *
 * The thin wrappers in api/handlers/dd_ts_api.ts resolve the principal, forward
 * here, and are the ONE site that turns the outcome below into an envelope.
 * ENVELOPE v2 (engineering/ERRORS_SPEC.md §4): an action ANSWERS with a
 * `TsApiOutcome` payload and REFUSES by THROWING a registered DedaloError — the
 * PHP "always HTTP 200, failures ride as result:false" parity is repealed here,
 * so a refusal now carries the registry status and a machine-readable code.
 */

import { pickerNodesAsShown } from '../area/read.ts';
import type { Rqo } from '../concepts/rqo.ts';
import { coerceSectionId } from '../concepts/section_id.ts';
import { CLIENT_MAX_LIMIT, clampClientLimit } from '../concepts/sqo.ts';
import { readMatrixRecord } from '../db/matrix.ts';
import { lockMatrixRowsForKeyShare } from '../db/matrix_write.ts';
import { acquireNodeLock } from '../db/postgres.ts';
import { DedaloError, isDedaloError, SectionIdRefused } from '../errors/index.ts';
import { RELATION_TYPE_PARENT } from '../ontology/ontology_tipos.ts';
import { getMatrixTableFromTipo } from '../ontology/resolver.ts';
import { getSectionMap } from '../ontology/section_map.ts';
import { getSectionIdFromTipo, requiredOntologyTld } from '../ontology/tld.ts';
import { getChildren, getParentTipo } from '../relations/children.ts';
import {
	addParent,
	isAncestor,
	moveParent,
	persistTreeKeys,
	readChildOrderSlots,
	recalculateSiblingOrders,
	sortChildren,
	type TreeKeyWrite,
} from '../relations/parent.ts';
import {
	assertParentRendersChild,
	requireParentSectionWrite,
} from '../relations/parent_link_rule.ts';
import { createSectionRecord } from '../section/record/create_record.ts';
import type { Principal } from '../security/permissions.ts';
import { getPermissions } from '../security/permissions.ts';
import {
	asLinkAdmittedSections,
	assertRecordWriteTarget,
	scopeRecordHits,
	scopeRecords,
} from '../security/record_scope.ts';
import { authorizeRecordCreate } from '../security/write_door.ts';
import { scopeTargetsSection, type WriterChainScope } from '../security/writer_chain_scope.ts';
import { withTreeTransaction } from './tree_locks.ts';
import {
	absentParentChildrenData,
	invalidateNode,
	type ParseLocator,
	parseChildData,
	type TsNodeData,
	type TsOptions,
	trimNodeToScopeColumns,
	getChildrenData as tsGetChildrenData,
} from './ts_object.ts';

/**
 * What a dd_ts_api action ANSWERS with. Not a wire body: api/handlers/
 * dd_ts_api.ts is the one site that wraps it in `ok(...)`. A refusal is a THROW,
 * never a field here (ERRORS_SPEC §4).
 */
export interface TsApiOutcome {
	/** The envelope `data` (the client reads it as `result` through the compat block). */
	data: unknown;
	/**
	 * NON-FATAL findings the action completed in spite of (an incomplete
	 * section_map). They ride as the top-level `errors` extension key, which is
	 * where the tree client already reads them — a warning must not become a
	 * refusal: add_child still creates the node.
	 */
	warnings?: string[];
}

/**
 * THE dd_ts_api DOOR (WC-2026-08-10-section-id-int-canonical). Every section_id
 * in this API's RQO body addresses a TREE NODE, i.e. a matrix record — so it is
 * coerced here, once, counted under its own deprecable source key, instead of
 * riding a string leg into the engine's Number() casts. Non-address junk (a
 * synthetic token, a padded external id) refuses loudly as `section_id.
 * not_an_address` — the caught reason is the CAUSE (logged), never the wire.
 */
function doorSectionId(raw: unknown, door: string): number {
	try {
		return coerceSectionId(raw, `rqo.dd_ts_api.${door}`);
	} catch (error) {
		throw new SectionIdRefused('section_id.not_an_address', {
			cause: error,
			coordinates: { door: `rqo.dd_ts_api.${door}` },
		});
	}
}

/**
 * The same door for an OPTIONAL section_id: absent (or the legacy empty-string
 * spelling of absent) stays absent, present is coerced and counted. Refuses
 * exactly like `doorSectionId`.
 */
function optionalDoorSectionId(raw: unknown, door: string): number | undefined {
	if (raw === undefined || raw === null || raw === '') return undefined;
	return doorSectionId(raw, door);
}

/**
 * THE NAMED-NODE RULE of the tree WRITE doors (RC deep audit RCX-311): a node
 * the request NAMES but does not write — add_child's parent, update_parent_data's
 * new parent, save_order's parent — must be one the caller may SEE (the record
 * scope the tree's read doors already apply, RCX-012: section read grant,
 * projects filter, record ACL; global admins unscoped) BEFORE any existence or
 * ancestry probe runs. Without it the door answered a missing node
 * (`resource.not_found`), an ancestor (`tree.cycle`), a node with children
 * (`resource.conflict`) and a hidden one differently: an oracle on records
 * outside the caller's projects. A node the caller cannot see and one that does
 * not exist now answer the same `perm.out_of_scope`. The section WRITE grant
 * where the term is attached stays the parent-link rule's own question
 * (relations/parent_link_rule.ts THE GRANT). A non-positive id is no node for
 * any caller (scopeRecords keeps positive ids only).
 */
async function requireNamedNodeVisible(
	principal: Principal,
	sectionTipo: string,
	sectionId: number,
	door: string,
): Promise<void> {
	const address = { section_tipo: sectionTipo, section_id: sectionId };
	if ((await scopeRecordHits(sectionId >= 1 ? [address] : [], principal)).length === 1) return;
	throw new DedaloError('perm.out_of_scope', {
		message: `${door}: the named node ${sectionTipo}/${String(sectionId)} is not one the caller may see`,
		coordinates: { section_tipo: sectionTipo, section_id: sectionId, operation: door },
	});
}

/** The section grant every action gates on (reads 1, writes 2 — PHP parity). */
async function requireSectionLevel(
	principal: Principal,
	sectionTipo: string,
	minimum: number,
): Promise<void> {
	if ((await getPermissions(principal, sectionTipo, sectionTipo)) < minimum) {
		throw new DedaloError('perm.denied', {
			coordinates: { section_tipo: sectionTipo, required_level: minimum },
		});
	}
}

/**
 * How a tree node door admits ONE section (owner decision (i), W4b review):
 * by the principal's own read grant ('granted' — PHP parity, the node is built
 * exactly as before), ONLY through a tree picker's verified scope ('scoped' —
 * the node is then trimmed to what the writer component's config shows,
 * trimNodeToScopeColumns), or not at all (null).
 */
type TreeAdmission = 'granted' | 'scoped' | null;

/**
 * One request's tree-picker scope, resolved at most ONCE however many sections
 * the door judges (the caller-chain verification is the expensive part). The
 * picker client sends the same `source.caller` declaration on every node read
 * it makes (ts_object.js get_picker_caller): `{tipo, section_tipo, section_id,
 * callers}`. An absent, malformed or invalid declaration earns no scope.
 */
interface TreePickerScope {
	readonly source: Record<string, unknown>;
	resolved?: Promise<WriterChainScope | null>;
}

function treePickerScopeOf(source: Record<string, unknown>): TreePickerScope {
	return { source };
}

/** The request's verified picker scope (area/read.ts pickerTreeScope), or null. */
async function resolveTreePickerScope(
	picker: TreePickerScope,
	principal: Principal,
): Promise<WriterChainScope | null> {
	const declared = picker.source.caller;
	if (declared === undefined || declared === null) return null;
	if (picker.resolved === undefined) {
		picker.resolved = (async () => {
			const { pickerTreeScope } = await import('../area/read.ts');
			const { currentDataLang } = await import('../resolve/request_lang.ts');
			return pickerTreeScope(declared, principal, currentDataLang());
		})();
	}
	return picker.resolved;
}

/**
 * The sections a verified tree picker admits WITHOUT the principal's section
 * grant — its writer component's targets (treeAdmission's 'scoped' leg), handed
 * to the record-scope predicate as LEG 1 (security/record_scope.ts
 * scopeRecords). The same sections are the picker link's TARGETS, so their
 * records are admitted as a search through the link admits them: the caller's
 * dd478 list, the Users rule and a private preset's owner bind, their projects
 * do not (owner ruling 2026-12-30, record_scope.ts LinkAdmittedSections).
 * READ doors only — no tree write asks it. Undefined when the request declares
 * no picker, or one the server did not verify.
 */
async function pickerAdmittedSections(
	picker: TreePickerScope,
	principal: Principal,
): Promise<ReadonlySet<string> | undefined> {
	const scope = await resolveTreePickerScope(picker, principal);
	// The targets are also the picker link's own: their records are shown whatever
	// project they are in (WC-2026-12-30-link-targets-not-project-scoped).
	return scope === null ? undefined : asLinkAdmittedSections(scope.targets, scope.targets);
}

/**
 * Mode B's client list, BOUNDED (RC deep audit RCX-107): the distinct
 * addresses, first occurrence kept (parseChildData builds each once); more
 * than CLIENT_MAX_LIMIT distinct entries is refused, never cut — a page of the
 * tree is never that large, and a silent cut would hide nodes.
 */
function boundedClientChildren(children: readonly ParseLocator[]): ParseLocator[] {
	if (!Array.isArray(children)) {
		throw new DedaloError('request.invalid_options', {
			coordinates: { action: 'get_children_data', field: 'source.children' },
		});
	}
	const distinct = new Set<string>();
	for (const locator of children) {
		distinct.add(`${String(locator?.section_tipo)}_${String(locator?.section_id)}`);
		if (distinct.size > CLIENT_MAX_LIMIT) {
			throw new DedaloError('request.invalid_options', {
				message: `get_children_data: source.children names more than ${CLIENT_MAX_LIMIT} distinct nodes`,
				coordinates: {
					action: 'get_children_data',
					field: 'source.children',
					max: CLIENT_MAX_LIMIT,
				},
			});
		}
	}
	return [...children];
}

/** How `sectionTipo` is admitted (TreeAdmission). */
async function treeAdmission(
	principal: Principal,
	sectionTipo: string,
	picker: TreePickerScope,
): Promise<TreeAdmission> {
	if ((await getPermissions(principal, sectionTipo, sectionTipo)) >= 1) return 'granted';
	const scope = await resolveTreePickerScope(picker, principal);
	if (scope !== null && scopeTargetsSection(scope, sectionTipo)) return 'scoped';
	return null;
}

/**
 * The READ gate of the two tree NODE doors (get_node_data, get_children_data):
 * the section read grant (1), PHP parity — OR, for a TREE PICKER, the scope of
 * the component it opened for (owner decision (i), 2026-11-03 — a divergence
 * from PHP, WC-2026-11-04-tree-picker-read-gate-retired): the read declares the picker's `source.caller`, the
 * principal can WRITE that `view:'tree'` component through its VERIFIED caller
 * chain, and the node's section is one of the component's targets (area/read.ts
 * pickerTreeScope → security/writer_chain_scope.ts). Read-only browsing for
 * exactly that use: the node's own buttons stay at the principal's grant
 * (getPermissionsElement), so no write affordance appears, and a scoped node
 * carries only what the writer component's config shows (scopeNodes).
 */
async function requireTreeReadLevel(
	principal: Principal,
	sectionTipo: string,
	picker: TreePickerScope,
): Promise<'granted' | 'scoped'> {
	const admission = await treeAdmission(principal, sectionTipo, picker);
	if (admission !== null) return admission;
	throw new DedaloError('perm.denied', {
		coordinates: { section_tipo: sectionTipo, required_level: 1 },
	});
}

/**
 * The READ gate over EVERY section of a CLIENT-supplied node list (mode B of
 * get_children_data, owner decision (i), W4b review): the list is client
 * input, so each distinct section is judged by requireTreeReadLevel before a
 * node of it is built — once per section per request. (get_node_data's one
 * section rides it too; a null / empty section names nothing to judge.) Answers the sections
 * the scope ALONE admitted (their nodes are trimmed, scopeNodes).
 */
async function requireTreeReadLevels(
	principal: Principal,
	sectionTipos: Iterable<unknown>,
	picker: TreePickerScope,
): Promise<Set<string>> {
	const judged = new Set<string>();
	const scoped = new Set<string>();
	for (const sectionTipo of sectionTipos) {
		if (typeof sectionTipo !== 'string' || sectionTipo === '' || judged.has(sectionTipo)) continue;
		judged.add(sectionTipo);
		if ((await requireTreeReadLevel(principal, sectionTipo, picker)) === 'scoped') {
			scoped.add(sectionTipo);
		}
	}
	return scoped;
}

/**
 * Trim every node of a section the scope ALONE admitted to the writer
 * component's shown pairs (trimNodeToScopeColumns, owner decision (i)). Nodes
 * of granted sections pass untouched — except that, under a picker, a node the
 * caller sees ONLY because the picker's link shows it (a record of another
 * project) carries no record affordance (area/read.ts pickerNodesAsShown).
 */
async function scopeNodes(
	nodes: readonly TsNodeData[],
	scopedSections: ReadonlySet<string>,
	principal: Principal,
	picker: TreePickerScope,
): Promise<TsNodeData[]> {
	const scope = await resolveTreePickerScope(picker, principal);
	if (scope === null) return [...nodes];
	const shown = await pickerNodesAsShown(nodes, principal, scope);
	return shown.map((node) =>
		scopedSections.has(node.section_tipo) ? trimNodeToScopeColumns(node, scope.columnPairs) : node,
	);
}

/**
 * Mode A's children page under a declared tree picker (owner decision (i), W4b
 * review; RCY-069): the children component may hold children of OTHER
 * sections, so each child's section is judged too — a child the principal can
 * neither read nor reach through the scope is PRUNED from the page (never a
 * refusal of its readable siblings), a scoped child is trimmed. The page's
 * `pagination` stays the children component's own (offset / limit address
 * positions of that list; a pruned child only leaves its slot empty, so the
 * next page is still fetched at offset + limit). Also the page of a GRANTED
 * parent read under a declared picker (RCY-069): the picker's targets reached
 * the record scope, so a scope-only child must be trimmed here as well.
 */
async function scopedChildrenPage(
	nodes: readonly TsNodeData[],
	principal: Principal,
	picker: TreePickerScope,
): Promise<TsNodeData[]> {
	const admissions = new Map<string, TreeAdmission>();
	const kept: TsNodeData[] = [];
	const scopedSections = new Set<string>();
	for (const node of nodes) {
		let admission = admissions.get(node.section_tipo);
		if (admission === undefined) {
			admission = await treeAdmission(principal, node.section_tipo, picker);
			admissions.set(node.section_tipo, admission);
		}
		if (admission === null) continue;
		if (admission === 'scoped') scopedSections.add(node.section_tipo);
		kept.push(node);
	}
	return scopeNodes(kept, scopedSections, principal, picker);
}

/** The RQO carries no `source` — nothing addresses a node. */
function requireSource(rqo: Rqo, action: string): Record<string, unknown> {
	if (rqo.source === undefined) {
		throw new DedaloError('request.invalid_source', { coordinates: { action } });
	}
	return rqo.source as Record<string, unknown>;
}

/**
 * A mutation whose transaction rolled back. The caught reason is the CAUSE
 * (logged, never serialized); a refusal that was ALREADY typed inside the tx
 * passes through with its own code.
 */
function refuseRolledBack(
	error: unknown,
	action: string,
	coordinates: Record<string, string | number>,
): never {
	if (isDedaloError(error)) throw error;
	throw new DedaloError('tree.node_write_failed', {
		publicMessage: `Error on ${action}. The process was rolled back`,
		cause: error,
		coordinates: { ...coordinates, action },
	});
}

// ===========================================================================
// GET_NODE_DATA (PHP :95).
// ===========================================================================
export async function getNodeData(rqo: Rqo, principal: Principal): Promise<TsApiOutcome> {
	const source = requireSource(rqo, 'get_node_data');
	const sectionTipo = (source.section_tipo as string | undefined) ?? null;
	const sectionId = optionalDoorSectionId(source.section_id, 'get_node_data.section_id');
	const childrenTipo = (source.children_tipo as string | undefined) ?? null;
	const areaModel = (source.area_model as string | undefined) ?? 'area_thesaurus';
	const options = (rqo.options ?? {}) as Record<string, unknown>;
	const thesaurusViewMode = (options.thesaurus_view_mode as string | undefined) ?? 'default';

	// SEC: read ≥1 on the section — or a verified tree picker's scope
	// (requireTreeReadLevel, owner decision (i)); a scoped node is trimmed.
	const picker = treePickerScopeOf(source);
	const scopedSections = await requireTreeReadLevels(principal, [sectionTipo], picker);

	const tsOptions: TsOptions = { model: thesaurusViewMode === 'model', area_model: areaModel };
	const locator: ParseLocator = {
		section_tipo: sectionTipo ?? undefined,
		section_id: sectionId,
	};
	if (childrenTipo !== null && childrenTipo !== '') locator.from_component_tipo = childrenTipo;

	const arChildrenData = await parseChildData(
		[locator],
		areaModel,
		tsOptions,
		null,
		principal,
		await pickerAdmittedSections(picker, principal),
	);
	// A record outside the caller's scope (or missing) builds no node: the same
	// `data: null` either way, so the answer is no existence oracle (RCX-012).
	const [node] = await scopeNodes(arChildrenData, scopedSections, principal, picker);
	return { data: node ?? null };
}

// ===========================================================================
// GET_CHILDREN_DATA (PHP :211).
// ===========================================================================

/** The get_children_data RQO, read into its typed fields (defaults applied). */
interface ChildrenDataRequest {
	sectionTipo: string | null;
	sectionId: number | undefined;
	childrenTipo: string | null;
	areaModel: string;
	children: ParseLocator[] | null;
	pagination: Record<string, unknown> | null;
	thesaurusViewMode: string;
}

/**
 * Read the get_children_data RQO into `ChildrenDataRequest`, applying the PHP
 * defaults. Refuses only through the section_id door.
 */
function parseChildrenDataRequest(rqo: Rqo): ChildrenDataRequest {
	const source = rqo.source as Record<string, unknown>;
	const options = (rqo.options ?? {}) as Record<string, unknown>;
	return {
		sectionTipo: (source.section_tipo as string | undefined) ?? null,
		sectionId: optionalDoorSectionId(source.section_id, 'get_children_data.section_id'),
		childrenTipo: (source.children_tipo as string | undefined) ?? null,
		areaModel: (source.model as string | undefined) ?? 'area_thesaurus',
		children: (source.children as ParseLocator[] | undefined) ?? null,
		pagination: clampChildrenPagination(
			(options.pagination as Record<string, unknown> | undefined) ?? null,
			(source.section_tipo as string | undefined) ?? 'get_children_data',
		),
		thesaurusViewMode: (options.thesaurus_view_mode as string | undefined) ?? 'default',
	};
}

/**
 * The children door's pagination is CLIENT input and goes through the SAME
 * clamp as an SQO limit (DEC-07, audit P2-31 / CLI-30): a `limit` of 0, a
 * negative, a non-number or anything above CLIENT_MAX_LIMIT becomes the
 * ceiling; an ABSENT limit keeps the door's own default (300, applied by
 * ts_object.getChildrenData). Until this clamp the door took `pagination`
 * verbatim, so a client `limit: 0` was an UNPAGED read of the whole branch —
 * exactly what the post-duplicate refresh paths sent. Offset is coerced the way
 * sanitizeClientSqo coerces it; `total` is left to the delegate (it is the
 * client's cached count, trusted for the echo, never for the paging decision).
 * A null pagination stays null (the delegate's default page). Cloned: the
 * caller's object is never mutated.
 */
function clampChildrenPagination(
	pagination: Record<string, unknown> | null,
	scope: string,
): Record<string, unknown> | null {
	if (pagination === null) return null;
	const clamped: Record<string, unknown> = { ...pagination };
	if (clamped.limit !== undefined) {
		clamped.limit = clampClientLimit(clamped.limit, scope);
	}
	clamped.offset = Number.isFinite(Number(clamped.offset))
		? Math.max(0, Math.trunc(Number(clamped.offset)))
		: 0;
	return clamped;
}

/** The children page size when the request names none (PHP get_children_data). */
const CHILDREN_DEFAULT_LIMIT = 300;

export async function getChildrenData(rqo: Rqo, principal: Principal): Promise<TsApiOutcome> {
	const source = requireSource(rqo, 'get_children_data');
	const request = parseChildrenDataRequest(rqo);
	const { sectionTipo, sectionId, childrenTipo, areaModel, children } = request;

	// SEC: read ≥1 on the section — or a verified tree picker's scope
	// (requireTreeReadLevel, owner decision (i)).
	const picker = treePickerScopeOf(source);
	let parentAdmission: 'granted' | 'scoped' | null = null;
	if (sectionTipo !== null && sectionTipo !== '') {
		parentAdmission = await requireTreeReadLevel(principal, sectionTipo, picker);
	}

	const tsOptions: TsOptions = {
		model: request.thesaurusViewMode === 'model',
		area_model: areaModel,
	};

	// mode A: standard children resolution (delegates to ts_object.getChildrenData).
	if ((children === null || children.length === 0) && sectionId && childrenTipo) {
		return childrenComponentPage(request, tsOptions, parentAdmission, principal, picker);
	}
	return clientChildrenList(request, tsOptions, parentAdmission, principal, picker);
}

/**
 * Mode A of get_children_data: the children component's own page. ONE RULE
 * (RC delta re-audit RCY-069): whenever the request declares a VERIFIED tree
 * picker, its targets widen the record scope (LEG 1, pickerAdmittedSections),
 * so EVERY child is judged per node — unreadable ones pruned, scope-only ones
 * trimmed to the writer config (scopedChildrenPage) — whether the PARENT was
 * admitted by the principal's own grant or by the scope. Without a picker the
 * record scope admits only readable sections, so the page is served as built
 * (PHP parity: the parent section is the one judged; RCX-012 record scope).
 */
async function childrenComponentPage(
	request: ChildrenDataRequest,
	tsOptions: TsOptions,
	parentAdmission: 'granted' | 'scoped' | null,
	principal: Principal,
	picker: TreePickerScope,
): Promise<TsApiOutcome> {
	const admitted = await pickerAdmittedSections(picker, principal);
	// RCZ-125 — THE NAMED-NODE RULE on the read door: the PARENT itself must be a
	// record the caller may see (section grant or the picker's targets, projects
	// filter, record ACL — the scope its children are judged by). One it may not
	// see answers exactly like one that does not exist: no child counted.
	if (!(await parentVisible(request, principal, admitted))) {
		return {
			data: await absentParentChildrenData(
				request.sectionTipo as string,
				request.childrenTipo as string,
				CHILDREN_DEFAULT_LIMIT,
				request.pagination,
			),
		};
	}
	const childrenData = await tsGetChildrenData(
		request.sectionTipo as string,
		request.sectionId as number,
		request.childrenTipo as string,
		CHILDREN_DEFAULT_LIMIT,
		request.areaModel,
		tsOptions,
		request.pagination,
		principal,
		admitted,
	);
	// A 'scoped' parent implies a resolved scope, so `admitted` is set for it too.
	if (admitted !== undefined || parentAdmission === 'scoped') {
		childrenData.ar_children_data = await scopedChildrenPage(
			childrenData.ar_children_data,
			principal,
			picker,
		);
	}
	return { data: childrenData };
}

/** Whether the caller may see the named parent record (record scope, the picker's targets admitted). */
async function parentVisible(
	request: ChildrenDataRequest,
	principal: Principal,
	admitted: ReadonlySet<string> | undefined,
): Promise<boolean> {
	const sectionId = request.sectionId as number;
	if (!(sectionId >= 1)) return false;
	const parent = { section_tipo: request.sectionTipo as string, section_id: sectionId };
	const kept = await scopeRecords(
		principal,
		[parent],
		admitted === undefined ? {} : { admittedSections: admitted },
	);
	return kept.length === 1;
}

/**
 * Mode B of get_children_data: a pre-built children list. SEC: the list is
 * CLIENT input — every locator's section is judged BEFORE a node of it is
 * built, whether or not the request also names (or omits) `source.section_tipo`.
 */
async function clientChildrenList(
	request: ChildrenDataRequest,
	tsOptions: TsOptions,
	parentAdmission: 'granted' | 'scoped' | null,
	principal: Principal,
	picker: TreePickerScope,
): Promise<TsApiOutcome> {
	const { sectionTipo, sectionId, pagination } = request;
	const children = boundedClientChildren(request.children ?? []);
	const scopedSections = await requireTreeReadLevels(
		principal,
		children.map((locator) => locator.section_tipo),
		picker,
	);
	if (parentAdmission === 'scoped') scopedSections.add(sectionTipo as string);
	const parentLocator =
		sectionTipo && sectionId ? { section_tipo: sectionTipo, section_id: sectionId } : null;
	const builtChildren = await parseChildData(
		children,
		request.areaModel,
		tsOptions,
		parentLocator,
		principal,
		await pickerAdmittedSections(picker, principal),
	);
	const arChildrenData = await scopeNodes(builtChildren, scopedSections, principal, picker);
	return { data: { ar_children_data: arChildrenData, pagination } };
}

// ===========================================================================
// ADD_CHILD (PHP :352).
// ===========================================================================
export async function addChild(rqo: Rqo, principal: Principal): Promise<TsApiOutcome> {
	const source = (rqo.source ?? {}) as Record<string, unknown>;
	const sectionTipo = source.section_tipo as string;

	// SEC-10 + T0-2 / D4: add_child BIRTHS a record, so it asks the New-button
	// predicate (write_door.ts authorizeRecordCreate): the section ≥ 2 (the old
	// SEC-10 floor, now consultation-capped) AND the section's first button_new
	// ≥ 2 — the same rule as the portal "+", core duplicate and the MCP create.
	// NOT core create, which is SECTION level (authorizeSectionCreate, D4 REVISED).
	await authorizeRecordCreate(principal, sectionTipo, { door: 'add_child' });

	const sectionId = doorSectionId(source.section_id, 'add_child.section_id');
	// RCX-311: the node the term is born under is judged before it is probed.
	await requireNamedNodeVisible(principal, sectionTipo, sectionId, 'add_child');

	// Validations BEFORE any write (no orphan window).
	const sectionMap = await getSectionMap(sectionTipo);
	const thesaurus = (sectionMap?.thesaurus ?? {}) as {
		is_descriptor?: unknown;
		is_indexable?: unknown;
	};
	// NON-FATAL (unchanged): an incomplete section_map is reported — the child is
	// still created, and the finding travels back as a warning. The flags' VALUES
	// are not this door's: a tree-created term is born with what the ontology
	// declares (the create door's birth seed, record_defaults.ts `dato_default`)
	// and nothing else — no hardcoded dd64/1 (T2 THES-04/05). The release
	// declares the flags' defaults (M4, 2026-11-25); a flag declaring none is
	// born empty. Census: test/unit/release_ontology_preconditions.test.ts.
	const warnings: string[] = [];
	if (thesaurus.is_descriptor === undefined) {
		warnings.push("Invalid section_map 'is_descriptor' property from section");
	}
	if (thesaurus.is_indexable === undefined) {
		warnings.push("Invalid section_map 'is_indexable' property from section");
	}
	const parentRelationTipo = await getParentTipo(sectionTipo);
	if (parentRelationTipo === null) {
		throw new DedaloError('tree.parent_unresolved', {
			publicMessage: 'Error on get component_relation_parent from section. Model does not exists',
			coordinates: { section_tipo: sectionTipo, action: 'add_child' },
		});
	}

	let newSectionId: number;
	try {
		newSectionId = await withTreeTransaction(async () => {
			await acquireNodeLock(sectionTipo, sectionId);
			// RCD-21 review: the node the term is born under is a live record,
			// KEY SHARE-locked to COMMIT — before the birth, so nothing is minted.
			await requireLiveParent(
				{ sectionTipo, sectionId },
				{
					publicMessage: 'The term was not created: the parent term does not exist',
					coordinates: { section_tipo: sectionTipo, section_id: sectionId, action: 'add_child' },
				},
			);

			const createdId = await createSectionRecord(sectionTipo, principal.userId);

			const table = await getMatrixTableFromTipo(sectionTipo);
			if (table === null) throw new Error('Failed to resolve matrix table for new section');

			// The new node's own writes go through the chokepoint in ONE update
			// (stamped and historied; persistTreeKeys reads each key's before-image
			// itself). The is_descriptor / is_indexable flags are NOT among them:
			// the birth seed already wrote whatever the ontology declares.
			const target = { table, sectionTipo, sectionId: createdId };
			const defaults: TreeKeyWrite[] = [];
			const stage = (column: TreeKeyWrite['column'], key: string, after: unknown[] | null) => {
				defaults.push({ column, key, after });
			};

			// ontology7 (ONT-TLD): for a GOVERNED `<tld>0` section nothing happens
			// here — createSectionRecord's birth defaults derive the value from the
			// section itself (record_defaults.ts seed 3). This code used to COPY it
			// off the parent record instead, which inherited EMPTINESS whenever the
			// parent was itself tld-less: the mechanism that produced the tree's
			// invisible shell nodes. Deriving beats inheriting.
			//
			// EXCEPT for localontology0, which ONT-TLD exempts precisely because its
			// records declare a FOREIGN tld on purpose (they override a canonical node,
			// so they carry the OVERRIDDEN node's tld). Nothing derives that, so the
			// parent copy is still the only thing that can supply it — dropping it
			// wholesale left tree-created override records with no tld at all, which
			// is the very bug this change exists to remove.
			if (requiredOntologyTld(sectionTipo) === null && getSectionIdFromTipo(sectionTipo) === '0') {
				const parentRecord = await readMatrixRecord(table, sectionTipo, sectionId);
				const tldItems =
					((parentRecord?.columns.string as Record<string, unknown[]> | null)?.ontology7 as
						| unknown[]
						| undefined) ?? [];
				stage('string', 'ontology7', tldItems.length === 0 ? null : tldItems);
			}
			await persistTreeKeys(target, defaults, principal.userId);

			// link to the parent node.
			const added = await addParent(
				sectionTipo,
				createdId,
				parentRelationTipo,
				{
					section_tipo: sectionTipo,
					section_id: sectionId,
					from_component_tipo: parentRelationTipo,
					type: RELATION_TYPE_PARENT,
				},
				principal.userId,
			);
			if (!added) throw new Error('Failed add parent locator to new section');

			return createdId;
		});
	} catch (error) {
		refuseRolledBack(error, 'add_child', { section_tipo: sectionTipo, section_id: sectionId });
	}

	// post-commit invalidation.
	invalidateNode(sectionTipo, sectionId);

	return {
		data: Math.trunc(Number(newSectionId)),
		...(warnings.length === 0 ? {} : { warnings }),
	};
}

// ===========================================================================
// UPDATE_PARENT_DATA (PHP :627).
// ===========================================================================

/** The addresses a move names (door-coerced). */
interface MoveAddresses {
	sectionTipo: string;
	sectionId: number;
	newParentSectionTipo: string;
	newParentSectionId: number;
}

/**
 * The write right of a move, judged BEFORE the transaction (RCD-21,
 * WC-2026-11-28-update-parent-authz). The moved term's section is already at
 * level 2 (SEC-11); on top of it:
 *  - the NEW parent's section ≥ 2 — attaching a term under a node edits that
 *    node's children (the same right its edit form's children component asks),
 *    so a reader of a foreign thesaurus cannot graft into it;
 *  - the moved RECORD inside the caller's projects (record_scope.ts, the target
 *    gate of every record door; a non-positive id is refused for every caller);
 *  - the NEW parent a node the caller may see (requireNamedNodeVisible,
 *    RCX-311) — before the render / cycle / existence probes answer about it.
 * The old parent's link is removed on the child's record (moveParent answers
 * from_not_found otherwise); the old parent's REMAINING children are renumbered,
 * and those writes are judged where they land ({@link authorizeSiblingRenumber}).
 */
async function authorizeMove(principal: Principal, move: MoveAddresses): Promise<void> {
	// THE GRANT of the one parent-link rule (relations/parent_link_rule.ts).
	await requireParentSectionWrite(principal, move.newParentSectionTipo);
	await assertRecordWriteTarget(move.sectionTipo, move.sectionId, principal, 'update_parent_data');
	// RCX-311: the new parent is judged before the render, cycle and existence
	// probes below can answer anything about it.
	await requireNamedNodeVisible(
		principal,
		move.newParentSectionTipo,
		move.newParentSectionId,
		'update_parent_data',
	);
}

/**
 * The siblings a move renumbers (recalculateSiblingOrders on the OLD parent)
 * are written on THEIR records, so they are the caller's writes too (RCD-21
 * review): level 2 on every sibling section and every sibling record inside
 * the caller's projects — the save_order rule (RCD-20) for the same order
 * writes. Asked only for the siblings whose order actually changes; one refusal
 * rolls the whole move back.
 */
function authorizeSiblingRenumber(
	principal: Principal,
): (siblings: readonly { section_tipo: string; section_id: number }[]) => Promise<void> {
	return async (siblings) => {
		for (const sectionTipo of new Set(siblings.map((sibling) => sibling.section_tipo))) {
			await requireSectionLevel(principal, sectionTipo, 2);
		}
		const inScope = new Set(await scopeRecordHits([...siblings], principal));
		const outside = siblings.find((sibling) => !inScope.has(sibling));
		if (outside === undefined) return;
		throw new DedaloError('perm.out_of_scope', {
			message: `update_parent_data: renumbering ${outside.section_tipo}/${String(outside.section_id)} is outside the caller's scope`,
			coordinates: {
				section_tipo: outside.section_tipo,
				section_id: outside.section_id,
				operation: 'update_parent_data',
			},
		});
	};
}

/** A tree node address a mutation hangs a term under. */
interface ParentAddress {
	sectionTipo: string;
	sectionId: number;
}

/** The matrix table the parent lives in, or null when its address names no node. */
async function parentTable(parent: ParentAddress): Promise<string | null> {
	const sectionTipo: unknown = parent.sectionTipo;
	if (typeof sectionTipo !== 'string' || sectionTipo === '' || parent.sectionId < 1) {
		return null;
	}
	return getMatrixTableFromTipo(sectionTipo);
}

/**
 * The parent a term is hung under must be a RECORD, read under `FOR KEY SHARE`
 * held to COMMIT (RCD-21): a never-existed address (exempt from the T1-19 target
 * check, which only refuses DELETED targets) would leave the term under nothing,
 * gone from every tree; and the lock keeps a concurrent delete of the parent
 * from committing between this check and the link (the delete's FOR UPDATE
 * waits, then its inverse search strips the new link). Taken after the advisory
 * node locks and BEFORE the child row — the save door's pre-lock order,
 * deadlock-free against that delete (section_record/locator_targets.ts). A
 * section without a matrix table, or a non-positive id, addresses no node
 * either. Both doors that write a parent link ask it: update_parent_data (the
 * new parent) and add_child (the node the new term is born under).
 */
async function requireLiveParent(
	parent: ParentAddress,
	refusal: { publicMessage: string; coordinates: Record<string, string | number> },
): Promise<void> {
	const table = await parentTable(parent);
	const present =
		table === null
			? []
			: await lockMatrixRowsForKeyShare([
					{ table, sectionTipo: parent.sectionTipo, sectionId: parent.sectionId },
				]);
	if (present.length > 0) return;
	throw new DedaloError('resource.not_found', refusal);
}

async function requireLiveNewParent(move: MoveAddresses): Promise<void> {
	const { newParentSectionTipo: sectionTipo, newParentSectionId: sectionId } = move;
	await requireLiveParent(
		{ sectionTipo, sectionId },
		{
			publicMessage: 'The term was not moved: the new parent term does not exist',
			coordinates: {
				section_tipo: move.sectionTipo,
				section_id: move.sectionId,
				new_parent_section_tipo: sectionTipo,
				new_parent_section_id: sectionId,
				action: 'update_parent_data',
			},
		},
	);
}

export async function updateParentData(rqo: Rqo, principal: Principal): Promise<TsApiOutcome> {
	const source = (rqo.source ?? {}) as Record<string, unknown>;
	const sectionTipo = source.section_tipo as string;
	const oldParentSectionTipo = source.old_parent_section_tipo as string;
	const newParentSectionTipo = source.new_parent_section_tipo as string;

	// SEC-11: write ≥2.
	await requireSectionLevel(principal, sectionTipo, 2);

	const sectionId = doorSectionId(source.section_id, 'update_parent_data.section_id');
	const oldParentSectionId = doorSectionId(
		source.old_parent_section_id,
		'update_parent_data.old_parent_section_id',
	);
	const newParentSectionId = doorSectionId(
		source.new_parent_section_id,
		'update_parent_data.new_parent_section_id',
	);
	const move: MoveAddresses = { sectionTipo, sectionId, newParentSectionTipo, newParentSectionId };
	await authorizeMove(principal, move);

	const parentTipo = await getParentTipo(sectionTipo);
	if (parentTipo === null) {
		throw new DedaloError('tree.parent_unresolved', {
			publicMessage: 'Error. Unable to resolve component_relation_parent from section',
			coordinates: { section_tipo: sectionTipo, action: 'update_parent_data' },
		});
	}
	// THE RENDER CHECK of the one parent-link rule (relations/parent_link_rule.ts):
	// the new parent must be a node whose tree renders the moved term.
	await assertParentRendersChild(
		{
			parentTipo,
			childSectionTipo: sectionTipo,
			childSectionId: sectionId,
			parentSectionTipo: newParentSectionTipo,
		},
		'update_parent_data',
	);

	// PRE-mutation cycle guard — a FAST refusal only (unlocked, before the
	// transaction). The authoritative check is moveParent's locked walk inside
	// the transaction (relations/parent.ts), which also answers tree.cycle.
	const isSelfTarget = newParentSectionTipo === sectionTipo && newParentSectionId === sectionId;
	if (
		isSelfTarget ||
		(await isAncestor(sectionTipo, sectionId, newParentSectionTipo, newParentSectionId))
	) {
		throw new DedaloError('tree.cycle', {
			coordinates: {
				section_tipo: sectionTipo,
				section_id: sectionId,
				new_parent_section_tipo: newParentSectionTipo,
				new_parent_section_id: newParentSectionId,
			},
		});
	}

	try {
		await withTreeTransaction(async () => {
			// lock both parents in deterministic (strcmp) order.
			const lockKeys: [string, number][] = [
				[oldParentSectionTipo, oldParentSectionId],
				[newParentSectionTipo, newParentSectionId],
			];
			lockKeys.sort((a, b) => `${a[0]}_${a[1]}`.localeCompare(`${b[0]}_${b[1]}`, 'en'));
			for (const [tipo, id] of lockKeys) {
				await acquireNodeLock(tipo, id);
			}
			// RCD-21: the new parent is a live record, KEY SHARE-locked to COMMIT.
			await requireLiveNewParent(move);

			const moved = await moveParent(
				sectionTipo,
				sectionId,
				parentTipo,
				{
					section_tipo: oldParentSectionTipo,
					section_id: oldParentSectionId,
					from_component_tipo: parentTipo,
					type: RELATION_TYPE_PARENT,
				},
				{
					section_tipo: newParentSectionTipo,
					section_id: newParentSectionId,
					from_component_tipo: parentTipo,
					type: RELATION_TYPE_PARENT,
				},
				principal.userId,
			);
			if (moved === 'from_not_found')
				throw new Error(
					`Remove old parent locator failed: ${oldParentSectionTipo}_${oldParentSectionId}`,
				);
			if (moved === 'to_refused')
				throw new Error(
					`Add new parent locator failed: ${newParentSectionTipo}_${newParentSectionId}`,
				);

			await recalculateSiblingOrders(
				sectionTipo,
				oldParentSectionTipo,
				oldParentSectionId,
				principal.userId,
				authorizeSiblingRenumber(principal),
			);
		});
	} catch (error) {
		refuseRolledBack(error, 'update_parent_data', {
			section_tipo: sectionTipo,
			section_id: sectionId,
		});
	}

	invalidateNode(sectionTipo, sectionId);
	invalidateNode(oldParentSectionTipo, oldParentSectionId);
	invalidateNode(newParentSectionTipo, newParentSectionId);

	return { data: true };
}

// ===========================================================================
// SAVE_ORDER (PHP :841).
// ===========================================================================

/**
 * THE ORDER SLOTS save_order writes (P3-5, WC-2026-12-20-save-order-scoped-slots),
 * judged under the parent's node lock, so the sibling set cannot move between
 * this read and the write.
 *
 * The expected list is the parent's children THE CALLER MAY SEE (the record
 * scope its children page is built from — getChildrenData sends nothing else),
 * and the client list must be EXACTLY that set (assertCompleteSiblingList): a
 * missing visible sibling would keep a stale, colliding number, a foreign entry
 * would take a slot. Before, the expected set was the UNSCOPED children, so an
 * editor with a sibling outside its projects could never send it and was
 * refused "list out of date" forever.
 *
 *  - no hidden sibling (a global admin, every child in scope): undefined — the
 *    list is renumbered 1..n exactly as before;
 *  - hidden siblings: the SORTED slots the visible children already hold, so
 *    they trade places among themselves and a hidden sibling keeps its value
 *    and its relative position — never written, never moved;
 *  - hidden siblings and a visible slot null or duplicated: there is no slot set
 *    to trade within, and 1..n would renumber through the hidden records —
 *    refused `perm.out_of_scope`, nothing written.
 * A parent with no children relation at all is left to sortChildren (it answers
 * `false` → the section-map refusal).
 */
async function scopedOrderSlots(
	principal: Principal,
	arLocators: { section_tipo: string; section_id: number }[],
	parentSectionTipo: string,
	parentSectionId: number,
	sectionTipo: string,
): Promise<readonly number[] | undefined> {
	const current = await getChildren(parentSectionId, parentSectionTipo);
	if (current.length === 0) return undefined;
	const visible = await scopeRecordHits(current, principal);
	assertCompleteSiblingList(arLocators, visible, parentSectionTipo, parentSectionId, sectionTipo);
	if (visible.length === current.length) return undefined;
	const slots = distinctSortedSlots(
		await readChildOrderSlots(arLocators, parentSectionTipo, parentSectionId),
	);
	if (slots !== null) return slots;
	// The wire carries the registered perm.out_of_scope message (operator
	// disclosure): the caller learns only that the order touches records outside
	// its scope — which records, and why, stay in the log.
	throw new DedaloError('perm.out_of_scope', {
		message: `save_order: parent ${parentSectionTipo}/${parentSectionId} holds siblings outside the caller's record scope and the visible children have no distinct order slots to exchange (null or duplicated) — renumbering 1..n would move the hidden ones; an administrator must reorder this branch`,
		coordinates: {
			section_tipo: sectionTipo,
			parent_section_tipo: parentSectionTipo,
			parent_section_id: parentSectionId,
			operation: 'save_order',
			reason: 'hidden_siblings_unordered',
		},
	});
}

/** The slots sorted ascending when every one is set and none repeats; else null (nothing to trade within). */
function distinctSortedSlots(slots: readonly (number | null)[]): number[] | null {
	const held = slots.filter((slot): slot is number => slot !== null);
	if (held.length !== slots.length || new Set(held).size !== held.length) return null;
	return held.sort((left, right) => left - right);
}

/**
 * The client list must be EXACTLY the expected sibling set (scopedOrderSlots):
 * same members, same count, no duplicates — else `resource.conflict` "list out
 * of date", nothing written. WC-2026-11-07-save-order-complete-list.
 */
function assertCompleteSiblingList(
	arLocators: { section_tipo: string; section_id: number }[],
	current: readonly { section_tipo: string; section_id: number }[],
	parentSectionTipo: string,
	parentSectionId: number,
	sectionTipo: string,
): void {
	const key = (locator: { section_tipo: string; section_id: unknown }) =>
		`${locator.section_tipo}_${Number(locator.section_id)}`;
	const expected = new Set(current.map(key));
	const sent = new Set(arLocators.map(key));
	const complete =
		arLocators.length === expected.size &&
		sent.size === expected.size &&
		[...sent].every((entry) => expected.has(entry));
	if (complete) return;
	throw new DedaloError('resource.conflict', {
		publicMessage:
			'The order was not saved: the list of terms is out of date. Reload the tree and try again',
		coordinates: {
			section_tipo: sectionTipo,
			parent_section_tipo: parentSectionTipo,
			parent_section_id: parentSectionId,
			action: 'save_order',
		},
	});
}

/**
 * save_order rewrites the order component ON EACH CHILD RECORD
 * (`locator.section_tipo`, sortChildren), and the children of one parent may
 * live in a section other than the request-named `source.section_tipo` (every
 * hierarchy20 virtual shares one order component). So write (2) is required
 * on EVERY distinct child section, refused up front, before the transaction:
 * one unwritable section refuses the whole list — never half-applied. The
 * parent record itself is not written, so its section is not WRITE-gated here;
 * it must be visible to the caller (requireNamedNodeVisible, RCX-311).
 * RCD-20, WC-2026-11-28-save-order-section-binding.
 */
async function requireChildSectionsWrite(
	principal: Principal,
	arLocators: readonly { section_tipo: string }[],
): Promise<void> {
	for (const childSectionTipo of new Set(arLocators.map((locator) => locator.section_tipo))) {
		await requireSectionLevel(principal, childSectionTipo, 2);
	}
}

/**
 * The section grant is not the whole write right: each child RECORD whose order
 * is rewritten must also be inside the caller's projects (the record write
 * target gate every record door applies — record_scope.ts). One out-of-scope
 * child refuses the whole list, before the transaction. Batched: one scope probe
 * per (section, chunk), never one per child. The non-positive-id refusal runs
 * first and for every caller, global admins included (assertRecordWriteTarget's
 * order). The parent is not written; it is judged for visibility only
 * (requireNamedNodeVisible, RCX-311). RCD-20 review,
 * WC-2026-11-28-save-order-section-binding.
 */
async function requireChildRecordsInScope(
	principal: Principal,
	arLocators: readonly { section_tipo: string; section_id: number }[],
): Promise<void> {
	for (const child of arLocators) {
		if (child.section_id < 1) {
			await assertRecordWriteTarget(child.section_tipo, child.section_id, principal, 'save_order');
		}
	}
	const inScope = new Set(await scopeRecordHits([...arLocators], principal));
	const outside = arLocators.find((child) => !inScope.has(child));
	if (outside === undefined) return;
	throw new DedaloError('perm.out_of_scope', {
		message: `save_order: ${outside.section_tipo}/${String(outside.section_id)} is outside the caller's scope`,
		coordinates: {
			section_tipo: outside.section_tipo,
			section_id: outside.section_id,
			operation: 'save_order',
		},
	});
}

export async function saveOrder(rqo: Rqo, principal: Principal): Promise<TsApiOutcome> {
	const source = (rqo.source ?? {}) as Record<string, unknown>;
	const sectionTipo = source.section_tipo as string;
	const rawLocators =
		(source.ar_locators as { section_tipo: string; section_id: unknown }[] | undefined) ?? [];
	const parentSectionTipo = (source.parent_section_tipo as string | undefined) ?? null;
	const rawParentSectionId = source.parent_section_id;

	// SEC-12: write ≥2.
	await requireSectionLevel(principal, sectionTipo, 2);

	// Door coercion for the whole ordered list + the parent: each entry names a
	// sibling RECORD whose order row is about to be rewritten.
	const arLocators = rawLocators.map((locator) => ({
		...locator,
		section_id: doorSectionId(locator.section_id, 'save_order.ar_locators.section_id'),
	}));
	const coercedParentSectionId =
		rawParentSectionId === undefined || rawParentSectionId === null || rawParentSectionId === ''
			? undefined
			: doorSectionId(rawParentSectionId, 'save_order.parent_section_id');

	if (
		parentSectionTipo === null ||
		parentSectionTipo === '' ||
		coercedParentSectionId === undefined
	) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'Error. parent_section_tipo and parent_section_id are required',
			coordinates: { section_tipo: sectionTipo, action: 'save_order' },
		});
	}
	const parentSectionId = coercedParentSectionId;
	// RCD-20: the order lands on each CHILD's record, so write is required on
	// every child section the list names — not only on the request-named one.
	await requireChildSectionsWrite(principal, arLocators);
	await requireChildRecordsInScope(principal, arLocators);
	// RCX-311: the complete-list read below answers whether the parent has
	// children — only to a caller who may see the parent.
	await requireNamedNodeVisible(principal, parentSectionTipo, parentSectionId, 'save_order');

	let result: Awaited<ReturnType<typeof sortChildren>>;
	try {
		result = await withTreeTransaction(async () => {
			await acquireNodeLock(parentSectionTipo, parentSectionId);
			const orders = await scopedOrderSlots(
				principal,
				arLocators,
				parentSectionTipo,
				parentSectionId,
				sectionTipo,
			);
			const sorted = await sortChildren(
				sectionTipo,
				arLocators,
				parentSectionTipo,
				parentSectionId,
				principal.userId,
				orders,
			);
			// RCX-262: the dd_ontology order mirror rides THIS transaction (under the
			// mirrored tlds' projection lock, developer-only — ontology_write.ts).
			if (sorted !== false) {
				await mirrorOrderToDdOntology(sorted, parentSectionTipo, parentSectionId, principal);
			}
			return sorted;
		});
	} catch (error) {
		refuseRolledBack(error, 'save_order', {
			section_tipo: sectionTipo,
			parent_section_tipo: parentSectionTipo,
			parent_section_id: parentSectionId,
		});
	}

	// The section_map declares no `order` key, so there is no column to write the
	// sequence into: a STATE conflict, not a transport failure. Nothing was
	// written (sortChildren answered false before touching a row), so nothing is
	// invalidated or mirrored either — exactly as before.
	if (result === false) {
		throw new DedaloError('resource.conflict', {
			publicMessage:
				'Error. The order cannot be established. Invalid section map. Please, define a valid section list map such as {"order":"hierarchy49"}',
			coordinates: { section_tipo: sectionTipo, action: 'save_order' },
		});
	}

	invalidateNode(parentSectionTipo, parentSectionId);
	return { data: result };
}

/** The new order into dd_ontology.order_number (ontology_write.ts syncOrderToDdOntology — inside the caller's transaction). */
async function mirrorOrderToDdOntology(
	sorted: Exclude<Awaited<ReturnType<typeof sortChildren>>, false>,
	parentSectionTipo: string,
	parentSectionId: number,
	principal: Principal,
): Promise<void> {
	const { syncOrderToDdOntology } = await import('../ontology/ontology_write.ts');
	await syncOrderToDdOntology(
		sorted.map((change) => ({
			value: change.value,
			locator: {
				section_tipo: change.locator.section_tipo,
				section_id: Math.trunc(Number(change.locator.section_id)),
			},
		})),
		parentSectionTipo,
		parentSectionId,
		principal,
	);
}

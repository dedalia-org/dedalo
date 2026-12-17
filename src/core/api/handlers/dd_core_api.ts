/**
 * dd_core_api handlers (WS-C S2-25 extraction — bodies moved VERBATIM from
 * api/dispatch.ts; dispatch keeps registry assembly + gates + envelope).
 *
 * The `read` sub-action routing (relation-list / TM / resolve_data / get_data /
 * generic readSection) lives in the section facade —
 * src/core/section/read_facade.ts — so read semantics stay with the section
 * subsystem; this file keeps only the ACL gates and the menu/area model
 * dispatch that run BEFORE routing.
 */

import { config } from '../../../config/config.ts';
import { isDiffusionLangCode } from '../../../config/lang_code.ts';
import { dispatchAreaRead, refuseAreaWrite } from '../../area/read.ts';
import { AREA_MAINTENANCE_TIPO, isAreaModel } from '../../concepts/area.ts';
import { isTemporalSource, type Rqo, type RqoSource } from '../../concepts/rqo.ts';
import { isConsultationOnlySection, TM_NOTES_SECTION_TIPO } from '../../concepts/section.ts';
import {
	canonicalizeStoredSectionId,
	classifyWireSectionId,
	coerceSectionId,
	hostRecordId,
	isConvertibleSectionIdString,
	type WireSectionId,
} from '../../concepts/section_id.ts';
import { getSectionTipos } from '../../concepts/sqo.ts';
import { ok } from '../../errors/convert.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { specOf } from '../../errors/registry.ts';
import type { ApiNotice } from '../../errors/schema.ts';
import type { DataItem } from '../../resolve/component_data.ts';
import { currentApplicationLang, currentDataLang } from '../../resolve/request_lang.ts';
import { withTimeMachineReadScope } from '../../section/list_definitions/time_machine_list.ts';
import type { ProducedData } from '../../section/read.ts';
import { gateTimeMachineRead, routeSectionRead } from '../../section/read_facade.ts';
import {
	type ChangedDataItem,
	isLangSlicedModel,
	saveComponentData,
} from '../../section/record/save_component.ts';
import { saveRequestLang } from '../../section/record/save_request_lang.ts';
import { type NodeConfigStamp, recordConfigStamp } from '../../section_record/machine_name_save.ts';
import {
	canOpenAreaPage,
	getPermissions,
	isTmNoteCreatorWithAccess,
	type Principal,
	SUPERUSER_ID,
} from '../../security/permissions.ts';
import { declareRecordless } from '../../security/scope_ledger.ts';
import {
	confineLocators,
	directReadSourceLevel,
	searchPickAdmission,
} from '../../security/search_element_grant.ts';
import type { TargetSearchScope } from '../../security/writer_chain_scope.ts';
import { getTermByLocator } from '../../ts_object/term_resolver.ts';
import {
	type ActionHandler,
	type ApiRequestContext,
	requirePrincipal,
} from '../handler_context.ts';
import { chargeRequestBudget } from '../request_budget.ts';
import type { ApiResult } from '../response.ts';
import { relationTargetsAction } from './relation_targets.ts';
import { normalizeTermLocators, termIdentity } from './section_terms.ts';
import { admitTermLocators } from './section_terms_access.ts';

/**
 * SCALAR save echo: dispatch the model's emit-hook decorateItem on the echoed
 * item (registry facet, no model conditional — S2-24), the same decoration the
 * edit read applies. Without it the echo REPLACES the client's data with an
 * undecorated item and every per-model extra silently vanishes on save — found
 * live 2026-07-29: component_text_area's tags_persons/related_sections feed
 * disappeared after the first save, killing the person button (and tag
 * insertion with it) until a full reload. Relation saves reuse the full
 * get_data pipeline, hooks included. Best effort: a decoration hiccup never
 * fails a durable save. Hooks see door:'save_echo' and may omit edit-READ-only
 * payload the client already holds (security_access datalist,
 * WC-2026-11-09-security-access-save-echo-no-datalist), and the caller's
 * principal, so a cross-record hop is scoped exactly as on the read (RCD-03).
 * Returns the notices the decoration owes the save envelope (a refused
 * persons owner, WC-2026-11-28-text-area-emit-persons-scoped).
 */
async function decorateScalarSaveEcho(
	item: DataItem,
	echo: {
		model: string;
		source: { tipo: string; section_tipo: string };
		sectionId: number;
		lang: string;
		principal: Principal;
	},
): Promise<ApiNotice[]> {
	try {
		const { getEmitHook } = await import('../../components/emit_hooks.ts');
		const hook = getEmitHook(echo.model);
		if (hook?.decorateItem === undefined) return [];
		const { getMatrixTableFromTipo: tableFromTipo } = await import('../../ontology/resolver.ts');
		const { readMatrixRecord } = await import('../../db/matrix.ts');
		const { EmissionContext } = await import('../../resolve/component_data.ts');
		const { source, sectionId, lang } = echo;
		const table = await tableFromTipo(source.section_tipo);
		const record =
			table === null ? null : await readMatrixRecord(table, source.section_tipo, sectionId);
		if (record === null) return [];
		const emission = new EmissionContext([item]);
		await hook.decorateItem(item, {
			ddo: { tipo: source.tipo, section_tipo: source.section_tipo, mode: 'edit' } as never,
			record,
			row: { section_tipo: source.section_tipo, section_id: sectionId },
			model: echo.model,
			ddoMode: 'edit',
			ddoLang: lang,
			defaultMode: 'edit',
			defaultLang: lang,
			callerTipo: source.section_tipo,
			emission,
			door: 'save_echo',
			principal: echo.principal,
		});
		return emission.nodes.notices();
	} catch (error) {
		console.error('[save] emit-hook decoration of the save echo failed (echo kept bare):', error);
		return [];
	}
}

/** PHP safe_tipo grammar (shared/core_functions.php:2296). */
const SAFE_TIPO = /^[a-z]{2,}[0-9]+$/;

/**
 * get_indexation_grid's page when the client sends no limit (the thesaurus
 * "show indexations" page) — a door default, still bounded by the client
 * ceiling (clampClientPage).
 */
const INDEXATION_GRID_DEFAULT_LIMIT = 500;

/** The related search's owning-section wildcard (relation_list.js, build_graph_data.js send ['all']). */
const RELATED_ALL_SECTIONS = 'all';

/**
 * The relation save echo's CONTEXT: serialised from the element nodes of the
 * WINNING echo read (section/node_contexts.ts — the context and the data cannot
 * disagree), or, when no read won (the bare echo), from the main node the
 * get_data context door resolves from the rqo itself.
 */
async function saveEchoContext(
	rqo: Rqo,
	produced: ProducedData | null,
	savedData: unknown[],
	principal: Principal,
): Promise<{ context: unknown[]; notices: ApiNotice[] | undefined }> {
	const { buildGetDataContext } = await import('../../section/read.ts');
	if (produced !== null) {
		const context = await buildGetDataContext(rqo, produced, principal);
		// The winning read's notices, read AFTER its context build: the context
		// half resolves into the SAME registry, and what it adds rides the save
		// envelope too (read_facade reads them there).
		return { context, notices: produced.nodes.responseNotices() };
	}
	const { ElementNodeRegistry } = await import('../../relations/element_registry.ts');
	const context = await buildGetDataContext(
		rqo,
		{ items: savedData as DataItem[], nodes: new ElementNodeRegistry() },
		principal,
	);
	// A bare echo (no read won): no emission, no notices.
	return { context, notices: undefined };
}

/**
 * THE HOST GATE of the related search (sqo.mode 'related') — D3, 2026-10-21.
 * The related search answers "which records point AT these hosts": its
 * `section_tipo` axis is the OWNING sections, and the panel and the graph send
 * the literal ['all'], which is no section and no grant can name. What the
 * caller must be allowed to read is each HOST locator's section
 * (`filter_by_locators`); the owning records are then scoped row by row by the
 * related search's own predicate (D1, security/record_scope.ts rowScopeFor).
 *
 * Returns true when the sqo is a related search WITH hosts, all readable (the
 * caller may then skip the literal 'all' in its per-target gate); false for any
 * other sqo — a related sqo with no host keeps the literal gate, so 'all' never
 * passes on its own. Throws `perm.denied` on the first unreadable host. Shared
 * by read's Gate B and count, so the two can never gate differently.
 * Wire: WC-2026-10-22-related-search-one-scope.
 */
async function gateRelatedHosts(sqo: unknown, principal: Principal): Promise<boolean> {
	const related = sqo as { mode?: unknown; filter_by_locators?: unknown };
	if (related.mode !== 'related' || !Array.isArray(related.filter_by_locators)) return false;
	const hostSectionTipos = (related.filter_by_locators as { section_tipo?: unknown }[])
		.map((locator) => locator?.section_tipo)
		.filter((tipo): tipo is string => typeof tipo === 'string');
	if (hostSectionTipos.length === 0) return false;
	await assertHostSectionsReadable(hostSectionTipos, principal);
	await gateRelatedHostRecords(related.filter_by_locators, principal);
	return true;
}

/** The host SECTION half: read grant >= 1 on every distinct host section, else `perm.denied`. */
async function assertHostSectionsReadable(
	sectionTipos: readonly string[],
	principal: Principal,
): Promise<void> {
	for (const hostSectionTipo of new Set(sectionTipos)) {
		const level = await getPermissions(principal, hostSectionTipo, hostSectionTipo);
		if (level < 1) {
			throw new DedaloError('perm.denied', { coordinates: { section_tipo: hostSectionTipo } });
		}
	}
}

/** One indexation-grid host locator, canonical (int id). */
type GridHostLocator = { section_tipo: string; section_id: number };

/**
 * THE LOCATOR GATE of the indexation grid (WC-2026-11-10-indexation-grid-read-door,
 * addendum LOCATOR SWAP). The grid is BUILT from `sqo.filter_by_locators`, not from
 * `source` — so gating the source alone let a caller granted on one term name any
 * other host. Every entry is therefore a HOST and passes the source's own gate: the
 * section read grant >= 1 (assertHostSectionsReadable) + the record scope, batched
 * (scopeInverseReferenceHits — the same predicate principalCanAccessRecord asks per
 * id); one failure REFUSES the call with `perm.denied` (same for missing and
 * out-of-scope: no existence oracle) — a client naming a host it may not read is
 * refused, never narrowed. And the source term must be among them (the client sends
 * [term] for the direct badge, the term's whole subtree — the term included — for
 * the recursive one, render_ts_line.js), or the request is not about its source:
 * `search.invalid_sqo`. An entry that names no record (no id: a section-wide sweep;
 * a non-address id; no section) is malformed, refused the same way. An ABSENT/empty
 * list names nothing to show (the build answers an empty grid) and passes.
 * Returns the canonical entries: the build reads exactly what was gated.
 */
async function gateIndexationGridLocators(
	raw: unknown,
	source: GridHostLocator,
	principal: Principal,
): Promise<GridHostLocator[]> {
	const locators = canonicalGridLocators(raw);
	if (locators.length === 0) return locators;
	if (
		!locators.some(
			(l) => l.section_tipo === source.section_tipo && l.section_id === source.section_id,
		)
	) {
		throw invalidGridLocators('filter_by_locators does not name the source term');
	}
	await assertHostSectionsReadable(
		locators.map((locator) => locator.section_tipo),
		principal,
	);
	const { scopeInverseReferenceHits } = await import('../../security/record_scope.ts');
	const visible = new Set(
		(await scopeInverseReferenceHits(locators, principal)).map(
			(l) => `${l.section_tipo}|${l.section_id}`,
		),
	);
	const refused = locators.find((l) => !visible.has(`${l.section_tipo}|${l.section_id}`));
	if (refused !== undefined) {
		throw new DedaloError('perm.denied', { coordinates: { ...refused } });
	}
	return locators;
}

/** The wire `filter_by_locators` as canonical host locators; a malformed entry throws. */
function canonicalGridLocators(raw: unknown): GridHostLocator[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) throw invalidGridLocators('filter_by_locators is not an array');
	return raw.map((entry: { section_tipo?: unknown; section_id?: unknown } | null) => {
		const sectionId = canonicalGridLocatorId(entry?.section_id);
		if (typeof entry?.section_tipo !== 'string' || sectionId === null) {
			throw invalidGridLocators('a filter_by_locators entry names no record');
		}
		return { section_tipo: entry.section_tipo, section_id: sectionId };
	});
}

/** A positive record address (int, or the client's legacy string form), else null. */
function canonicalGridLocatorId(value: unknown): number | null {
	try {
		const id = coerceSectionId(value, 'rqo.dd_core_api.get_indexation_grid.filter_by_locators');
		return id >= 1 ? id : null;
	} catch {
		return null;
	}
}

function invalidGridLocators(reason: string): DedaloError {
	return new DedaloError('search.invalid_sqo', {
		message: `get_indexation_grid: ${reason}`,
		publicMessage: 'The indexation grid needs filter_by_locators naming its source term',
	});
}

/**
 * The host RECORD half: a section grant is not a record grant. "Who points at record N"
 * (a related search, the thesaurus indexation grid) is that record's data, so a host
 * outside the caller's projects is refused — the same perm.denied for a missing and an
 * out-of-scope id (no existence oracle), like start's deep link
 * (WC-2026-10-28-related-host-record-scope). A locator without an id names no record;
 * the id is read by hostRecordId — the related_search route's rule (read_facade): a
 * blank or non-integer id addresses no record of ours and the section grant answers it
 * (it was Number(): '' judged as record 0, 'Q42' a NaN statement → 500).
 */
async function gateRelatedHostRecords(locators: unknown[], principal: Principal): Promise<void> {
	const hosts = (locators as { section_tipo?: unknown; section_id?: unknown }[]).flatMap(
		(locator) => {
			const id = hostRecordId(locator?.section_id);
			return typeof locator?.section_tipo !== 'string' || id === null
				? []
				: [{ section_tipo: locator.section_tipo, section_id: id }];
		},
	);
	// BATCHED (RCY-022): deduped, one scope statement per section chunk — never one
	// probe per wire entry
	const { assertHostRecordsInScope } = await import('../../security/record_scope.ts');
	await assertHostRecordsInScope(principal, hosts, 'related_host');
}

async function assertHostRecordInScope(
	sectionTipo: string,
	sectionId: number,
	principal: Principal,
): Promise<void> {
	const { principalCanAccessRecord } = await import('../../security/record_scope.ts');
	if (!(await principalCanAccessRecord(sectionTipo, sectionId, principal))) {
		throw new DedaloError('perm.denied', {
			coordinates: { section_tipo: sectionTipo, section_id: sectionId },
		});
	}
}

/**
 * start's record half: a deep link that addresses a RECORD — a section page or a single
 * component of it, with an id >= 1 — must name a record the caller can access. Other
 * pages (areas, tools, id 0, a non-numeric external id) address no record of ours.
 */
async function deepLinkRecordInScope(
	pageModel: string | null,
	sectionTipo: string,
	sectionId: unknown,
	principal: Principal,
): Promise<boolean> {
	if (
		typeof sectionId !== 'number' ||
		sectionId < 1 ||
		(pageModel !== 'section' && !pageModel?.startsWith('component_'))
	) {
		declareRecordless('start: a page without a record deep link');
		return true;
	}
	const { principalCanAccessRecord } = await import('../../security/record_scope.ts');
	return principalCanAccessRecord(sectionTipo, sectionId, principal);
}

/**
 * The deep link's `locator` URL var (RCY-127): absent → null; a JSON object
 * (URL vars arrive as strings) or an object a programmatic caller sent → that
 * object. Anything else — a truncated or mail-mangled link that is not JSON, or
 * JSON that is not an object — is the caller's fault and is refused like every
 * other malformed deep-link part (request.invalid_source), never an untyped
 * SyntaxError answered as internal.unexpected. The coordinates name the
 * parameter, never its value.
 */
function deepLinkLocator(value: unknown): Record<string, unknown> | null {
	if (value === undefined || value === null || value === '') return null;
	let parsed: unknown = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			parsed = undefined;
		}
	}
	if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
		return parsed as Record<string, unknown>;
	}
	throw new DedaloError('request.invalid_source', {
		message: 'start: the deep link locator (search_obj.locator) is not a JSON object',
		coordinates: { param: 'search_obj.locator' },
	});
}

/**
 * The URL's `session_save` read the way the client reads it (page.js
 * instantiate_page_element: `JSON.parse` when present), so both sides agree on
 * an opted-out window: `false`, `0`, `null` opt out; absent or unparseable
 * does not.
 */
function sessionSaveOptedOut(value: unknown): boolean {
	// URL vars arrive as strings; a programmatic caller may send a boolean.
	if (typeof value !== 'string') return value === false;
	if (value === '') return false;
	try {
		return !JSON.parse(value);
	} catch {
		// Probe catch (CONVENTIONS.md): an unparseable value is not an opt-out.
		return false;
	}
}

/**
 * start's navigation half: the page-view SQO a plain section record deep link
 * reopens in (search/record_position.ts resolveDeepLinkNavigation), or null to
 * keep the single-record pin. Only the page's own plain section in its default
 * view qualifies — a viewer (`?view=`), a section_tool reroute (its config
 * names the target) and an opted-out window (`session_save=false`, which
 * declared itself outside session navigation) keep the record alone. Runs
 * AFTER deepLinkRecordInScope, so the record is one the caller may read.
 */
async function deepLinkNavigationSqo(options: {
	sectionRecordDeepLink: boolean;
	pageTipo: string;
	pageSectionTipo: string;
	pageSectionId: unknown;
	pageView: string | null;
	pageConfig: Record<string, unknown> | null;
	sessionSave: unknown;
	storedSqo: unknown;
	principal: Principal;
}): Promise<Record<string, unknown> | null> {
	const { pageSectionId } = options;
	// Each a reason the record stays pinned alone (see the docblock).
	const keepsThePin = [
		!options.sectionRecordDeepLink,
		options.pageView !== null,
		options.pageConfig !== null,
		options.pageSectionTipo !== options.pageTipo,
		sessionSaveOptedOut(options.sessionSave),
	];
	if (keepsThePin.includes(true)) return null;
	// Lazy (CONVENTIONS.md §2 rationale 3, rarely hit): only a section record
	// deep link reaches it — once per page boot, never on the read path.
	const { resolveDeepLinkNavigation } = await import('../../search/record_position.ts');
	return (await resolveDeepLinkNavigation(
		options.pageTipo,
		pageSectionId,
		options.principal,
		options.storedSqo,
	)) as Record<string, unknown> | null;
}

/**
 * Gate A: the request source (section_tipo, tipo). For a dd15 source the level
 * is the Time Machine floor, which reads the TM scope — so the caller must run
 * this inside withTimeMachineReadScope. The dd128 own-user-record rules apply
 * first (PHP resolve_component_read_permission): tool_user_admin reads the
 * actor's own name/email/password/image, which most profiles grant 0 on. A
 * FIXED dataframe slot source (dd560) is bound by its main, like its write
 * (write_door.ts sourceComponentLevel, T0-4). A recordless search-mode build
 * is judged on the search panel's family grant (searchElementGrant).
 */
async function gateReadSource(source: RqoSource | undefined, principal: Principal): Promise<void> {
	if (source?.section_tipo === undefined || source.tipo === undefined) return;
	// A RECORDLESS SEARCH build (mode 'search', no record id) is admitted on the
	// search panel's family grant — the same rule that offered the field
	// (security/search_element_grant.ts, WC-2026-12-07-search-element-grant);
	// every record read keeps the strict check.
	const level = await directReadSourceLevel(
		principal,
		source as RqoSource & { section_tipo: string; tipo: string },
		'read.gate_a',
	);
	if (level < 1) {
		throw new DedaloError('perm.denied', {
			coordinates: { section_tipo: source.section_tipo, tipo: source.tipo },
		});
	}
}

/**
 * Gate B's question per SQO target: the sections the principal holds < 1 on
 * (the related search's literal 'all' is not a section — gateRelatedHosts
 * gates its hosts instead).
 */
async function ungrantedTargetSections(
	sqo: NonNullable<Rqo['sqo']>,
	principal: Principal,
): Promise<string[]> {
	const relatedHosts = await gateRelatedHosts(sqo, principal);
	const ungranted: string[] = [];
	for (const targetSectionTipo of getSectionTipos(sqo)) {
		if (relatedHosts && targetSectionTipo === RELATED_ALL_SECTIONS) continue;
		// The TM NOTES section (T0-4): getPermissions' own rsc832 rule
		// (permissions.ts tmNotesSectionGrant) — read only on the audit path (a
		// profile grant) or by a global admin, as at every other section-level
		// door. A TM-path reader reaches one note through its own component
		// get_data (no sqo), never a list.
		const level = await getPermissions(principal, targetSectionTipo, targetSectionTipo);
		if (level < 1) ungranted.push(targetSectionTipo);
	}
	return ungranted;
}

/**
 * Gate B: every SQO target section, self-keyed — except the related search's
 * literal 'all' (D3, 2026-10-21), which is not a section: for mode 'related'
 * the gate is the HOST locators' sections, and the owning records are scoped
 * row by row by the related search's own predicate (D1).
 *
 * THE SCOPED TARGET SEARCH (owner decision (h), 2026-11-03 — a divergence from
 * PHP, WC-2026-11-04-writer-chain-scoped-search): an sqo section the principal holds NO read grant on is
 * admitted ONLY for the autocomplete of a component the principal can WRITE,
 * through its server-verified caller chain (security/writer_chain_scope.ts
 * resolveTargetSearchScope), and only for the sections that component's
 * effective config targets. The returned scope is threaded to the read / count
 * (its columns and filter paths are limited to what the component shows); null
 * = every target is granted, the read is the ordinary one. Anything else is
 * refused exactly as before — no chain, a refused chain, a read-only
 * component, a section the component does not target. The read and the count
 * door both decide here, so they cannot disagree.
 *
 * THE HOST-COMPONENT READ (WC-2026-11-09-component-get-data-host-gate): a
 * component's OWN get_data of one host record is a read of the HOST — its
 * sqo sections are only the component's targets. Admitted ONLY when
 * security/host_component_read.ts proves every fact of that shape (readable
 * host record + component, the component a column of the host section's map,
 * every sqo section a target of that column node, the sqo pinning exactly the
 * host); the verdict then carries the SERVER-DERIVED rqo the read serves
 * (re-rooted at the host map, client show / callers dropped), so the answer
 * is the slice the host read embeds. Same function at both doors. ONE
 * carve-out from "a column of the host map": a CONFIG-LESS
 * component_relation_index outside that map is admitted on the principal's
 * component grant (Gate A's check) with the host record's pointing sections as
 * its targets — not a widening, its inverse read never consults
 * `sqo.section_tipo` (host_component_read.ts header, configlessIndexTargets).
 */
async function gateReadTargets(
	rqo: Pick<Rqo, 'sqo' | 'source' | 'show' | 'search' | 'choose'>,
	principal: Principal,
): Promise<GateBVerdict> {
	const sqo = rqo.sqo;
	if (sqo === undefined) return ORDINARY_READ;
	const ungranted = await ungrantedTargetSections(sqo, principal);
	if (ungranted.length === 0) return ORDINARY_READ;
	const { admitHostComponentRead } = await import('../../security/host_component_read.ts');
	const hostRead = await admitHostComponentRead(principal, rqo);
	if (hostRead !== null) return { targetSearchScope: null, servedRqo: hostRead.rqo };
	const scope = await scopedTargetSearch(rqo, sqo, ungranted, principal);
	if (scope === null) {
		throw new DedaloError('perm.denied', { coordinates: { section_tipo: ungranted[0] as string } });
	}
	return { targetSearchScope: scope, servedRqo: null };
}

/**
 * What Gate B admitted: the scoped target search (h) to thread to the read /
 * count, and the server-derived rqo a host-component read is SERVED from
 * (null = serve the client's rqo).
 */
interface GateBVerdict {
	readonly targetSearchScope: TargetSearchScope | null;
	readonly servedRqo: Rqo | null;
}

/** Every sqo target granted: the ordinary read of the client's rqo. */
const ORDINARY_READ: GateBVerdict = Object.freeze({ targetSearchScope: null, servedRqo: null });

/** Gate B's writer-chain leg: the scoped target search (h) for `ungranted`, or null. */
async function scopedTargetSearch(
	rqo: Pick<Rqo, 'source'>,
	sqo: NonNullable<Rqo['sqo']>,
	ungranted: string[],
	principal: Principal,
): Promise<TargetSearchScope | null> {
	const { resolveTargetSearchScope } = await import('../../security/writer_chain_scope.ts');
	const source = rqo.source ?? {};
	return resolveTargetSearchScope(principal, {
		source,
		sqoMode: (sqo as { mode?: unknown }).mode,
		ungranted,
		lang: typeof source.lang === 'string' ? source.lang : currentDataLang(),
	});
}

/**
 * The generic section read behind its permission gates (BEFORE any search/DB
 * work — PHP build_json_rows gate A + the per-sqo-target gate). Runs inside
 * the request's TM scope (see the read handler).
 */
async function readGatedSection(
	rqo: Rqo,
	context: Parameters<ActionHandler>[1],
	principal: Principal,
): Promise<ApiResult> {
	await gateReadSource(rqo.source, principal);
	const { targetSearchScope, servedRqo } = await gateReadTargets(rqo, principal);

	// Sub-action routing + the generic section read live in the section
	// facade (S2-25) — everything below the gates is section semantics. A
	// host-component read is served from Gate B's derived rqo (the host map's
	// column node), never from the client's show / callers.
	const readResult = await routeSectionRead(
		servedRqo ?? rqo,
		principal,
		targetSearchScope === null ? {} : { targetSearchScope },
	);
	// LOAD activity (PHP dd_core_api::read :771 → log_activity): every
	// section/area page load appends a 'LOAD EDIT'/'LOAD LIST' audit row keyed
	// by the SECTION tipo. This is the stream the dashboard timeline aggregates
	// (metricActivity filters WHERE ∈ child sections) — without it the activity
	// card is permanently empty (only component-keyed SAVE rows exist, which
	// the section filter correctly ignores).
	await logReadActivity(rqo, principal, context, readResult);
	return readResult;
}

/**
 * The generic count behind the read's gates: Gate B on every SQO target, then
 * the §7.4 Time Machine admission gate (a no-op for a non-TM SQO) — the same
 * decision the read takes. Runs inside the request's TM scope.
 */
async function countGatedRows(
	rqo: Rqo,
	clientSqo: NonNullable<Rqo['sqo']>,
	context: Parameters<ActionHandler>[1],
	principal: Principal,
): Promise<ApiResult> {
	// Gate B — the SAME function the read takes (a scoped target search, owner
	// decision (h), is admitted or refused alike at both doors).
	const { targetSearchScope } = await gateReadTargets(
		{ sqo: clientSqo, source: rqo.source, show: rqo.show, search: rqo.search, choose: rqo.choose },
		principal,
	);
	await gateTimeMachineRead(rqo, principal);
	// The read STRATEGY owns counting: the default matrix source runs the
	// SQO full_count; the dd15 TM source counts matrix_time_machine with the
	// same scoping as its read (pagination parity — the generic SQO count
	// would hit the wrong table).
	const { sanitizeClientSqo } = await import('../../concepts/sqo.ts');
	const { pickReadSource } = await import('../../section/read_source.ts');
	const sqo = sanitizeClientSqo(structuredClone(clientSqo) as Record<string, unknown>);
	const readSource = await pickReadSource((clientSqo as { mode?: string }).mode);
	// The same subdatum read floor the rows read applies (SEC-1): a count
	// that refused what the page served would paginate a different set.
	const { subdatumReadFloor, withScopedPairs } = await import('../../security/read_floor.ts');
	const readFloor = withScopedPairs(
		await subdatumReadFloor(principal, rqo.source),
		targetSearchScope,
	);
	const total = await readSource.count(sqo, principal, readFloor);
	return { status: 200, body: ok({ total }, { requestId: context.requestId }) };
}

/**
 * THE SAVE ANSWER'S `config_state` (staged machine-name config plan P2/P4,
 * WC-2026-11-04-ontology-machine-names addenda 2026-12-07): the saved record's
 * live machine-name configuration — the ONE stamp builder
 * (section_record/machine_name_save.ts recordConfigStamp, the same answer the
 * edit read's `sections` entry, the tree node and the record info carry):
 * `{defects: [{kind, components}], held}` (a canonical record also lists the
 * `model_unresolved` the projection would hold it for), `defects: []` = complete,
 * `held` = defects AND the node's last good dd_ontology row exists. null (the wire
 * OMITS the key) when the record is not an ontology node / override record, the
 * rules are not armed, or the saver lacks a read grant on a component the stamp
 * states facts about (machine_name_save.ts principalReadsStamp — the read-door
 * component ACL applies to the answer too). Read AFTER saveComponentData, so it states what was
 * committed — any component of an in-scope record answers it, not only the
 * machine-name keys, which is how the editor learns the state of a record it did
 * not just break.
 */
async function savedRecordConfigState(
	sectionTipo: string,
	sectionId: number,
	principal: Principal,
): Promise<NodeConfigStamp | null> {
	return (await recordConfigStamp(sectionTipo, sectionId, principal))?.stamp ?? null;
}

/**
 * The save answer's `config_state` as a spreadable key: `{}` when absent (the key is
 * OMITTED, never null). NEVER THROWS: it is read AFTER the write committed, so a
 * failing read (a pool timeout, a reset connection) must not turn a durable save into
 * an error envelope nor skip its activity row — the failure is logged, the key omitted
 * (the same rule as staged_config_notices.ts drainStagedConfigNotices; gated:
 * ontology_node_staged_config_native G6 fail-soft leg).
 */
async function savedRecordConfigStateKey(
	sectionTipo: string,
	sectionId: number,
	principal: Principal,
): Promise<{ config_state?: NodeConfigStamp }> {
	try {
		const configState = await savedRecordConfigState(sectionTipo, sectionId, principal);
		return configState === null ? {} : { config_state: configState };
	} catch (error) {
		console.warn(
			`[machine_name] config_state read failed after the committed save of ${sectionTipo}/${sectionId} — key omitted: ${error instanceof Error ? error.message : String(error)}`,
		);
		return {};
	}
}

/**
 * The save echo of an `html` render-class model, rebased like the read (TODO-067):
 * the client's post-save baseline must equal what the editor holds — stored media
 * src are relative, the read serves them on webBase.
 */
async function servedRichTextEcho(model: string | null, items: unknown[]): Promise<unknown[]> {
	const { getComponentModel, getRenderClass } = await import('../../components/registry.ts');
	if (
		model === null ||
		getComponentModel(model) === undefined ||
		getRenderClass(model) !== 'html'
	) {
		return items;
	}
	return (await import('../../media/web_base_src.ts')).appServedMediaItems(items);
}

/** dd_core_api action handlers, keyed by action (registered in dispatch.ts). */
export const coreApiActions: Record<string, ActionHandler> = {
	read: async (rqo, context) => {
		// Permission gates BEFORE any search/DB work (PHP build_json_rows
		// gate A + per-sqo-target gate). The session is guaranteed here (read
		// is not in NO_LOGIN_ACTIONS).
		const principal = requirePrincipal(context);

		// Menu read (PHP menu::get_json). Navigation, not a section: it carries
		// its own fixed permission (level 2), so it is resolved BEFORE the
		// section permission gates rather than through the dd774 matrix.
		if ((rqo.source?.model ?? '') === 'menu') {
			declareRecordless('read: the menu (navigation structure)');
			return await readMenu(rqo, context, principal);
		}

		// Area-model reads (PHP area_*_json controllers) — tree areas
		// (thesaurus/ontology boot data), maintenance (widget catalog), and
		// — Phase B — the dashboard. dispatchAreaRead returns null for
		// dashboard-behavior areas until that engine lands, so they fall
		// through to the generic path exactly as before (engineering/AREA_SPEC.md §2).
		if (isAreaModel(rqo.source?.model ?? '')) {
			const areaResult = await dispatchAreaRead(rqo, principal);
			if (areaResult !== null) {
				// An area answers structure: the tree boot's hierarchy roots are
				// confined by the area's writer chain (owner decision (i)), the
				// dashboard's counts and activity by the reader's section grants.
				declareRecordless('read: an area (structure, grant-confined)');
				await logReadActivity(rqo, principal, context, areaResult);
				return areaResult;
			}
		}

		// ONE Time Machine scope for the WHOLE gated read
		// (WC-2026-10-22-tm-scope-whole-request): Gate A's dd15 floor, Gate B,
		// the §7.4 admission gate and the per-ddo floor all judge the caller
		// section the SQO proves. Opened only inside readSection, Gate A ran
		// unscoped and refused every non-admin — grant or no grant.
		return withTimeMachineReadScope(rqo.sqo, () => readGatedSection(rqo, context, principal));
	},
	save: async (rqo, context) => {
		// State-changing action: CSRF is enforced by the dispatch gate
		// (save is NOT in CSRF_EXEMPT_ACTIONS). Permission gate: level >= 2
		// on (section_tipo, component tipo) — PHP dd_core_api::save parity.
		const principal = requirePrincipal(context);
		const source = rqo.source ?? {};
		const dataPayload = (rqo.data ?? {}) as { changed_data?: ChangedDataItem[] };

		if (
			source.tipo === undefined ||
			source.section_tipo === undefined ||
			source.section_id === undefined ||
			source.section_id === null
		) {
			throw new DedaloError('request.invalid_source', {
				message: 'save: source.tipo/section_tipo/section_id are required',
			});
		}
		// TEMPORAL instance (WC-059): a tool's throwaway editable clone addresses
		// NO record — its section_id is a client sentinel, not an address. Resolve
		// and echo, never persist. FIRST, so it also short-circuits the record
		// scope gate, the activity log and the Time Machine below: none of them
		// have a record to speak about. The gate is a READ level, not a write one
		// — nothing is written (same reasoning as the search_<n> branch).
		if (isTemporalSource(source)) {
			if (!Array.isArray(dataPayload.changed_data)) {
				throw new DedaloError('request.invalid_data', {
					message: 'save: data.changed_data must be an array',
				});
			}
			// A read grant is enough BECAUSE nothing is persisted — with one
			// exception: `add_new_element` really creates a record in the target
			// section. Admitting that at level 1 would be a read→create escalation,
			// since this branch deliberately short-circuits the level-2 gate, the
			// record-scope gate and refuseAreaWrite below. So the required level is
			// a function of what the batch actually does.
			chargeChangedData(dataPayload.changed_data, 'save.temporal');
			const temporalCreates = dataPayload.changed_data.some(
				(change) => change.action === 'add_new_element',
			);
			const temporalLevel = await getPermissions(principal, source.section_tipo, source.tipo);
			if (temporalLevel < (temporalCreates ? 2 : 1)) {
				throw new DedaloError('perm.denied', {
					coordinates: {
						section_tipo: source.section_tipo,
						tipo: source.tipo,
						required: temporalCreates ? 2 : 1,
					},
				});
			}
			const { resolveTemporalSave } = await import('../../section/record/temporal.ts');
			return await resolveTemporalSave(rqo, principal);
		}
		await refuseAreaWrite(source.section_tipo, source.model);
		// ONE classification replaces the scattered `startsWith('search_')` sniffs
		// and the blind `Number(section_id)` casts below
		// (WC-2026-08-10-section-id-int-canonical). Branch parity with the sniff
		// era: 'record' → the write path (as the coerced int every downstream
		// consumer shares), 'synthetic'/'external-ref' → the non-persisting
		// resolve+echo branch, 'absent' → the required-field refusal. Deliberate,
		// WC-noted divergences: '' is 'absent' (the NaN era read record 0 via
		// Number('') === 0) and numeric-shaped junk ('007') refuses loudly instead
		// of silently becoming record 7. Classified AFTER the temporal branch so
		// the WC-059 sentinel never reaches the classifier.
		let wireId: WireSectionId;
		try {
			wireId = await classifyWireSectionId(
				source.section_id,
				source.section_tipo,
				'rqo.dd_core_api.save.section_id',
			);
		} catch (error) {
			// The classifier's own message names the offending value — LOG-ONLY
			// (coordinates + cause); the wire carries the registry sentence.
			throw new DedaloError('section_id.not_an_address', {
				cause: error,
				coordinates: {
					section_tipo: source.section_tipo,
					section_id: JSON.stringify(source.section_id ?? null),
				},
			});
		}
		if (wireId.kind === 'absent') {
			// '' lands here (the required-guard above only catches undefined/null).
			throw new DedaloError('request.invalid_source', {
				message: 'save: source.tipo/section_tipo/section_id are required',
			});
		}
		// Consultation-only sections (Activity dd542, Time Machine dd15, …) are
		// read-only regardless of any component-level grant (PHP dd_core_api:1330
		// "Illegal save to activity"). Only a RECORD-addressed save is a write:
		// synthetic ids (the search/list-preset flow within the section's list
		// view) land in the resolve+echo branch below, which persists nothing —
		// that is the old search_* exception, stated by kind instead of by prefix.
		// The write ENGINE (saveComponentData) enforces the same rule for
		// MCP/agent doors.
		if (isConsultationOnlySection(source.section_tipo) && wireId.kind === 'record') {
			throw new DedaloError('perm.denied', {
				message: `Illegal save to read-only section '${source.section_tipo}'`,
				coordinates: { section_tipo: source.section_tipo },
			});
		}
		// SEARCH-MODE relation link (portal/relation link_record + unlink_record):
		// the picker lands on a CLIENT-MINTED synthetic id ('search_<n>', search.js
		// get_section_id) that is NOT a matrix row. The picked locator is a search
		// FILTER (client entries → preset JSON → RQO q), never a persisted relation —
		// so RESOLVE it for the chip and ECHO it WITHOUT writing. The write path would
		// materialize the host record (createSectionRecord), which fails on the NaN id
		// and THROWS a 500 on read-only sections (Activity dd542 / Time Machine dd15).
		// Mirrors the resolve_data action; a read grant (>= 1) is enough — nothing is
		// written, and resolveSearchData applies its own per-target projects ACL.
		// The merge + resolve + echo is the shared non-persisting core
		// (section/record/resolve_echo.ts), which the temporal door reuses.
		// An external-service ref ('001338683', 'Q42') addresses no matrix row
		// either, so it takes the same never-write branch (the classifier's
		// BRANCH PARITY LAW).
		if (wireId.kind === 'synthetic' || wireId.kind === 'external-ref') {
			return resolveNonRecordSave(rqo, source, dataPayload, principal);
		}
		// From here down the save addresses a real record: the ONE coerced int that
		// the permission resolver, scope gate, write engine, audit row and echo all
		// share (the era of each site running its own Number()/String() is over).
		const sectionId = wireId.id;
		// THE WRITE DOOR (closure Step 3; WC-2026-09-30-write-door) — the ONE
		// order every record-addressed write shares: the (section, component) pair
		// through getRecordComponentPermission (the dd128 OWN-record rules run
		// BEFORE the matrix level and both raise and lower it — the DOWNGRADE is the
		// security half: without it a dd128 write grant sets its own profile or
		// developer flag; the UPGRADE is what makes tool_user_admin work, since most
		// profiles grant 0 on dd128), then the per-record write-target gate (PHP
		// assert_record_in_user_scope; the non-positive-id refusal AHEAD of the
		// admin bypass — SEC-05 — with the one self-service exception for an
		// account's own name/email/password/image, isSelfServiceAccountWrite).
		//
		// sectionFloor 0 — A NAMED EXCEPTION (write_door SECTION_FLOOR_ZERO_DOORS:
		// this door and its twin, dd_component_text_area_api.delete_tag; any other
		// door asking floor 0 is refused as internal.invariant): this door does not
		// ask the SECTION grant. PHP component_common::save asks the component
		// permission only, and inline editing of a subdatum portal TARGET (a
		// component of a section the profile holds 0 on, reached through a portal
		// the profile may edit) depends on it. Converging it to 1 is an owner-review
		// item of WC-2026-09-30-write-door, not a silent change here.
		//
		// frameOf (T0-4): a FIXED dataframe slot (dd560, the IRI label frame) is
		// judged against its MAIN — the client's caller_dataframe.main_component_tipo
		// (common.js), validated by the door; consulted only for a fixed slot.
		const callerDataframe =
			(
				source as {
					caller_dataframe?: { main_component_tipo?: string; id_key?: number | string };
				}
			).caller_dataframe ?? null;
		const { authorizeRecordAccess } = await import('../../security/write_door.ts');
		await authorizeRecordAccess(
			principal,
			{ section_tipo: source.section_tipo, component_tipo: source.tipo, section_id: sectionId },
			{
				mode: 'write',
				level: 2,
				sectionFloor: 0,
				door: 'save',
				frameOf: { mainTipo: callerDataframe?.main_component_tipo },
			},
		);
		if (!Array.isArray(dataPayload.changed_data)) {
			throw new DedaloError('request.invalid_data', {
				message: 'save: data.changed_data must be an array',
			});
		}
		chargeChangedData(dataPayload.changed_data, 'save');

		// The lang this request speaks: source.lang, or — when it names none —
		// the request's data lang for a translatable main, lg-nolan otherwise
		// (B10 request-lang law, owner ruling 2026-11-27 — one value for the
		// write, the activity row and the echo below).
		const requestLang = await saveRequestLang(source.tipo, source.lang);
		const outcome = await saveComponentData({
			componentTipo: source.tipo,
			sectionTipo: source.section_tipo,
			sectionId,
			lang: requestLang,
			changedData: dataPayload.changed_data,
			userId: principal.userId,
			// The actor the relation-insert read-grant gate judges — explicit, so
			// the write path never depends on ambient ALS state alone.
			principal,
			// Dataframe saves carry the pairing context (PHP source.caller_dataframe).
			callerDataframe,
		});
		if (!outcome.ok) {
			throw new DedaloError('record.save_failed', {
				message: `save failed: ${outcome.message}`,
				coordinates: {
					section_tipo: source.section_tipo,
					section_id: sectionId,
					tipo: source.tipo,
				},
			});
		}
		// Server-side observers (PHP propagate_to_observers) fire INSIDE the
		// saveComponentData chokepoint (post-commit — every save door
		// propagates, not just this one; 2026-07-24). The alias→data-tipo hop
		// happens there too (WC-020: observers watch the DATA component).
		// Same-record observer items (component_info recomputes) ride the
		// response data below (PHP observers_data merge — the client
		// refreshes the info widget in place).
		const observersData: unknown[] = outcome.observersData ?? [];
		// The record's machine-name CONFIG STATE, read AFTER the write committed
		// (staged machine-name config plan P2): present for an armed in-scope
		// ontology record whatever key was written, absent otherwise.
		const configStateKey = await savedRecordConfigStateKey(
			source.section_tipo,
			sectionId,
			principal,
		);
		// Activity audit (PHP logger 'SAVE' code 5) — never fails the save.
		{
			const { logActivity, hostFromClientIp } = await import('./activity_log.ts');
			const { getModelByTipo, getMatrixTableFromTipo } = await import('../../ontology/resolver.ts');
			const host = hostFromClientIp(context.clientIp);
			await logActivity({
				what: 'SAVE',
				tipo: source.tipo,
				userId: principal.userId,
				host,
				data: {
					msg: 'Saved component data',
					lang: requestLang,
					tipo: source.tipo,
					table: (await getMatrixTableFromTipo(source.section_tipo)) ?? 'matrix',
					// int, repealing the String() minting: a record address is emitted
					// in canonical form (WC-2026-08-10-section-id-int-canonical).
					section_id: sectionId,
					section_tipo: source.section_tipo,
					component_name: (await getModelByTipo(source.tipo)) ?? '',
				},
			});
		}
		// Return the saved component in the canonical DataItem shape the client
		// resolves by (component_common.js save()/build(): result.data.find(el =>
		// el.tipo===tipo && el.section_tipo===… && String(el.section_id)===…)).
		// PHP's save echoes this same {tipo, section_tipo, section_id, entries}
		// envelope; returning the bare items array left the client's .find()
		// empty, so the echoed value never round-tripped (client test suite:
		// "<component>. Data save using API").
		const { buildDataItem, filterItemsByLang } = await import('../../resolve/component_data.ts');
		// LANG SLICE — the echo must be the READ's twin. saveComponentData returns
		// the component's FULL item array (every language in one flat array, its
		// documented contract); the edit read emits only the request-lang slice
		// (resolveComponentValue). Echoing the full array made the client's
		// post-save `self.data = result.data.find(…)` swap a one-language entries
		// array for all of them — visible in the ontology tree, whose inline term
		// editor relabels the node by joining data.entries (ts_object.js), so a
		// term edit repainted "فهرس Inventari Katalog …" (2026-08-03). Same
		// predicate + effective lang as the write engine itself (isLangSlicedModel
		// / translatable-or-iri, PHP get_element_lang).
		const savedLang = requestLang;
		// The lang the echo item is STAMPED with: the slice's own lang (the
		// instance lang a read of this component would carry — a plain
		// non-translatable is lg-nolan whatever the request said, a
		// transliterable keeps its version's lang), so the echo and the read
		// agree on `lang` (a transliterable item keys its other-lang counterpart on it).
		let echoItemLang = savedLang;
		let savedItems = Array.isArray(outcome.data) ? outcome.data : [];
		{
			const { getModelByTipo, effectiveSaveLang } = await import('../../ontology/resolver.ts');
			const echoModel = await getModelByTipo(source.tipo);
			if (echoModel !== null && isLangSlicedModel(echoModel)) {
				const echoLang = await effectiveSaveLang(source.tipo, echoModel, savedLang);
				savedItems = filterItemsByLang(savedItems, echoLang);
				echoItemLang = echoLang;
			}
			savedItems = await servedRichTextEcho(echoModel, savedItems);
		}
		// Relation saves echo context too (populated in the block below); [] for scalars.
		let savedContext: unknown[] = [];
		let savedDataItem = buildDataItem(
			source.tipo,
			source.section_tipo,
			sectionId,
			'edit',
			echoItemLang,
			savedItems,
		);
		// The full response data payload: [main item] for scalars; for relation
		// saves the main item PLUS the linked targets' subdatum (below).
		let savedData: unknown[] = [savedDataItem];
		// The relation echo's emission notices (a record cycle, a depth-bound
		// stop, a refused deep 'self' met while re-reading the component — the
		// same notices its get_data would carry: relations/element_registry.ts).
		let echoNotices: ApiNotice[] | undefined;
		// Select-family AND filter-family components re-render from data.datalist
		// after a save (e.g. component_radio_button get_checked_value_label reads
		// self.data.datalist; view_default_edit_filter iterates it); the edit read
		// attaches it, so the save echo must too or the post-save render
		// dereferences undefined (client suite test_component_radio_button reset
		// flow). getEchoDatalist is the ONE router: select family → getEditDatalist,
		// filter family → its user-scoped sources.
		{
			const { echoesDatalist, getEchoDatalist } = await import('../../relations/datalist.ts');
			const { getModelByTipo, getNode, getColumnNameByModel } = await import(
				'../../ontology/resolver.ts'
			);
			const savedModel = await getModelByTipo(source.tipo);
			if (savedModel !== null && (await echoesDatalist(savedModel))) {
				// The edit door: the read's options completed against the SAVED
				// value (select_lang's "<name> *" entry), so echo == read.
				const savedNode = await getNode(source.tipo);
				(savedDataItem as { datalist?: unknown }).datalist = await getEchoDatalist(
					savedModel,
					source.tipo,
					savedNode?.properties ?? null,
					// The saved RECORD: a component_data fixed_filter reads its
					// value from it, exactly as the edit read does (echo == read).
					{ section_tipo: source.section_tipo, section_id: sectionId },
					savedItems,
				);
			}
			// Relation-column components (portal / relation_*): the client reuses the
			// save response as a BUILD response — link_record/unlink_record → refresh
			// → build_autoload reads result.context.length (component_portal.js:632)
			// and result.data.find(...).pagination.total (…:1063). The edit read emits
			// both (buildGetDataContext, relation_core.ts:140); the save echo must too
			// or the write op crashes / sees total:0 and returns false.
			const isRelationSave = savedModel !== null && getColumnNameByModel(savedModel) === 'relation';
			if (isRelationSave) {
				(savedDataItem as { pagination?: unknown }).pagination = {
					total: savedItems.length,
					limit: savedItems.length,
					offset: 0,
				};
				// PHP save answers get_json: the payload carries the component's
				// FULL resolved data — the main item plus the linked targets'
				// per-ddo subdatum values — so the client's link_record
				// refresh({tmp_api_response}) renders the picked chip WITHOUT a
				// second request (found live 2026-07-09: the picker link saved but
				// stayed blank until reload). Reuse the get_data pipeline; on any
				// resolution hiccup keep the bare echo (never fail a durable save).
				// The produced emission of the WINNING echo read (first or last page) and
				// its rqo: the context is serialised from the SAME element nodes its data
				// was emitted from (section/node_contexts.ts). A bare echo (no read won)
				// has no nodes — buildGetDataContext resolves the main node from the rqo.
				let echoProduced: ProducedData | null = null;
				let echoContextRqo: typeof rqo = rqo;
				try {
					const { readComponentDataEmission } = await import('../../section/read.ts');
					// The EMISSION variant: its notices ride this envelope (echoNotices).
					const readEcho = async (echo: typeof rqo) => {
						const produced = await readComponentDataEmission(echo);
						return { items: produced.items, produced, rqo: echo };
					};
					const findMain = (items: unknown[]) =>
						items.find(
							(item) =>
								(item as { tipo?: string }).tipo === source.tipo &&
								// String-compare on BOTH sides: stored items may still carry the
								// legacy string form until the repair sweep lands (WC-2026-08-10).
								String((item as { section_id?: unknown }).section_id) === String(sectionId),
						);
					// PHP pagination sync (dd_core_api::save :1453): the save rqo carries
					// NO sqo, so the read would page at the component's config limit —
					// but the client ships its CURRENT pagination in `data` (clone of
					// self.data), and its limit is the page size the portal is actually
					// showing (0/'show all' included). Honour it, as PHP did.
					const clientLimit = (rqo.data as { pagination?: { limit?: unknown } } | undefined)
						?.pagination?.limit;
					const echoRqo =
						typeof clientLimit === 'number'
							? ({
									...rqo,
									sqo: {
										...(rqo.sqo ?? {}),
										section_tipo: source.section_tipo,
										limit: clientLimit,
									},
								} as typeof rqo)
							: rqo;
					const firstRead = await readEcho(echoRqo);
					let fullData = firstRead.items;
					let winningRead = firstRead;
					let mainItem = findMain(fullData);
					// PHP :1459-1479 — after an ADD or a LINK the echo must answer the
					// LAST page, where the appended locator lives. The echo becomes the
					// client's next self.data, and the add button reads the new record as
					// `entries[entries.length-1]` (component_portal/js/buttons.js): on a
					// paginated portal a page-one echo made that the FIRST linked record,
					// so the modal opened the wrong one (oh1/oh17, `limit: 1`, reported
					// 2026-07-31). It also puts the paginator on the page the user is now
					// looking at instead of snapping back to page one.
					const firstAction = dataPayload.changed_data[0]?.action ?? null;
					if (
						(firstAction === 'add_new_element' || firstAction === 'insert') &&
						mainItem !== undefined
					) {
						const pagination = (
							mainItem as {
								pagination?: { total?: number; limit?: number; offset?: number };
							}
						).pagination;
						const total = pagination?.total ?? 0;
						const pageLimit = pagination?.limit ?? 0;
						// 'Show all' (limit clamped above the total) is a single page → 0.
						const lastPageOffset =
							pageLimit > 0 && pageLimit < total
								? pageLimit * (Math.ceil(total / pageLimit) - 1)
								: 0;
						if (lastPageOffset !== (pagination?.offset ?? 0)) {
							const lastPageRead = await readEcho({
								...echoRqo,
								sqo: {
									...(echoRqo.sqo ?? {}),
									section_tipo: source.section_tipo,
									limit: pageLimit,
									offset: lastPageOffset,
								},
							} as typeof rqo);
							const lastPageMain = findMain(lastPageRead.items);
							if (lastPageMain !== undefined) {
								fullData = lastPageRead.items;
								winningRead = lastPageRead;
								mainItem = lastPageMain;
							}
						}
					}
					if (mainItem !== undefined) {
						const carriedDatalist = (savedDataItem as { datalist?: unknown }).datalist;
						if (carriedDatalist !== undefined) {
							(mainItem as { datalist?: unknown }).datalist = carriedDatalist;
						}
						savedDataItem = mainItem as typeof savedDataItem;
						savedData = fullData;
						echoProduced = winningRead.produced;
						echoContextRqo = winningRead.rqo;
					}
				} catch {
					// bare echo fallback — the save itself is already durable
				}
				({ context: savedContext, notices: echoNotices } = await saveEchoContext(
					echoContextRqo,
					echoProduced,
					savedData,
					principal,
				));
			}
			// SCALAR saves: the edit read's emit-hook decoration on the echo
			// (decorateScalarSaveEcho — why, and the save_echo door law).
			if (!isRelationSave && savedModel !== null) {
				const hookNotices = await decorateScalarSaveEcho(savedDataItem as DataItem, {
					model: savedModel,
					source: { tipo: source.tipo as string, section_tipo: source.section_tipo as string },
					sectionId,
					lang: echoItemLang,
					principal,
				});
				if (hookNotices.length > 0) echoNotices = [...(echoNotices ?? []), ...hookNotices];
			}
		}
		// PHP observers_data merge (:1503): the same-record recomputed observer
		// items append AFTER the saved component's own data.
		if (observersData.length > 0) {
			savedData = [...savedData, ...observersData];
		}
		// created_section_id (WC-081, TS-native — PHP echoed no such key): the
		// ADDRESS of the record `add_new_element` just made in the target section.
		// The client's add button opened "the last echoed entry", which is only the
		// new record when the whole list fits on the echoed page — the address makes
		// it exact regardless of paging. Present ONLY when something was created.
		const createdSectionId = outcome.created_section_id;
		return {
			status: 200,
			body: ok(
				{
					context: savedContext,
					data: savedData,
					...(createdSectionId !== undefined ? { created_section_id: createdSectionId } : {}),
					...configStateKey,
				},
				{ requestId: context.requestId, notices: echoNotices },
			),
		};
	},
	read_raw: async (rqo, context) => {
		// Raw stored value(s) for a SQO's matched records (PHP read_raw).
		// Read-only; permission gate level >= 1 on every SQO target section.
		const principal = requirePrincipal(context);
		const options = (rqo.options ?? {}) as {
			section_tipo?: string;
			tipo?: string;
			model?: string;
			type?: string;
		};
		if (options.section_tipo === undefined) {
			throw new DedaloError('request.invalid_source', {
				message: 'read_raw: options.section_tipo is required',
			});
		}
		if (options.tipo === undefined) {
			throw new DedaloError('request.invalid_source', {
				message: 'read_raw: options.tipo is required',
			});
		}
		const targets = rqo.sqo !== undefined ? getSectionTipos(rqo.sqo) : [options.section_tipo];
		for (const targetSectionTipo of targets) {
			const level = await getPermissions(principal, targetSectionTipo, targetSectionTipo);
			if (level < 1) {
				throw new DedaloError('perm.denied', {
					coordinates: { section_tipo: targetSectionTipo },
				});
			}
		}
		const { readRaw } = await import('./read_raw.ts');
		const { readDoorNotices } = await import('../../security/read_door.ts');
		const outcome = await readRaw(
			{
				sectionTipo: options.section_tipo,
				tipo: options.tipo,
				model: options.model,
				type: options.type,
				sqo: rqo.sqo,
			},
			principal,
		);
		// P1-3: the per-component key inside readRaw may have NARROWED the rows
		// (a refused key is absent / null). Never silently: one notice per request.
		const notices = readDoorNotices();
		return {
			status: 200,
			// `table` is an owned top-level extension key (the client + the raw view
			// read it by name); the raw rows are the payload.
			body: ok(outcome.result, {
				requestId: context.requestId,
				extend: { table: outcome.table },
				...(notices === undefined ? {} : { notices }),
			}),
		};
	},
	// The "Open relationships" census (TS-only, WC-2026-10-30-search-referenced-by-leaf):
	// target sections of a source set + exact totals. Read-only; the strict
	// envelope, the source read gate and the labels live in handlers/relation_targets.ts.
	relation_targets: (rqo, context) => relationTargetsAction(rqo, context),
	create: async (rqo, context) => {
		// Create a new section record (PHP dd_core_api::create → create_record).
		// State-changing: CSRF enforced by the dispatch gate; permission gate
		// level >= 2 on (section_tipo, section_tipo). Returns the new section_id.
		const principal = requirePrincipal(context);
		const source = rqo.source ?? {};
		const sectionTipo = source.section_tipo;
		if (sectionTipo === undefined) {
			throw new DedaloError('request.invalid_source', {
				message: 'create: source.section_tipo is required',
			});
		}
		// WC-059: a temporal instance addresses no record, so a record-lifecycle
		// action on one is nonsense. Refusing is cheaper than reasoning about it,
		// and it keeps "every record-addressing door consults isTemporalSource"
		// literally true (temporal_instance_tripwire).
		if (isTemporalSource(source)) {
			throw new DedaloError('request.invalid_source', {
				message: 'create: temporal instances cannot create records',
			});
		}
		await refuseAreaWrite(sectionTipo, source.model);
		// THE WRITE DOOR (closure Step 3; T0-2 owner decision D4 REVISED
		// 2026-11-10, WC-2026-11-10-add-new-element-create-gate): a create names
		// no record, so the consultation-capped SECTION level ≥ 2 is its whole
		// authorization — PHP dd_core_api::create parity, the SECTION-LEVEL create
		// rule (write_door.ts authorizeSectionCreate). NOT the New-button
		// predicate: the feature-owned sections this door serves (text-area /
		// TM / index notes, references, dataframe frames, presets) ship no
		// button_new, so asking it refused them for everyone, root included.
		// Residual, as in PHP: a crafted `create` skips the New button. The
		// createSectionRecord engine backstops the consultation-only refusal.
		const { authorizeSectionCreate } = await import('../../security/write_door.ts');
		const grant = await authorizeSectionCreate(principal, sectionTipo, { door: 'create' });
		const { createSectionRecord } = await import('../../section/record/create_record.ts');
		const sectionId = await createSectionRecord(grant.sectionTipo, principal.userId);

		// The 'NEW' activity row is appended by createSectionRecord itself (P1-8 /
		// DATA-19, 2026-09-03): it used to live at this door "because the engine has
		// no client host of its own", which left the duplicate door, the MCP create
		// and the portal "+" each to remember it (duplicate never did). The engine
		// reads the host from the request scope (currentRequestContext) — the same
		// clientIp this handler holds. SAVE and DELETE rows stay at their doors:
		// their payloads are the door's own (the oracle's per-component shape).
		return { status: 200, body: ok(sectionId, { requestId: context.requestId }) };
	},
	duplicate: async (rqo, context) => {
		// Clone a record into a NEW one (PHP dd_core_api::duplicate). WRITE
		// permission required — duplication spawns records, so read-only users
		// must be refused (PHP §5.2 note). Non-admins must also be in the
		// source record's project scope (assert_record_in_user_scope) — that
		// per-record gate is enforced here via a principal-scoped existence
		// search when the caller is not a global admin.
		const principal = requirePrincipal(context);
		const source = rqo.source ?? {};
		const sectionTipo = source.section_tipo;
		if (sectionTipo === undefined) {
			throw new DedaloError('request.invalid_source', {
				message: 'duplicate: source.section_tipo is required',
			});
		}
		if (source.section_id === undefined || source.section_id === null) {
			throw new DedaloError('request.invalid_source', {
				message: 'duplicate: source.section_id is required',
			});
		}
		// WC-059 — see the create door.
		if (isTemporalSource(source)) {
			throw new DedaloError('request.invalid_source', {
				message: 'duplicate: temporal instances cannot duplicate records',
			});
		}
		await refuseAreaWrite(sectionTipo, source.model);
		// Coerce at the door (counted, deprecable string form) instead of the blind
		// Number() that minted NaN for junk (WC-2026-08-10-section-id-int-canonical).
		// A non-address refuses loudly here; the sniff era let NaN ride into the
		// scope gate / duplicate engine.
		let sourceSectionId: number;
		try {
			sourceSectionId = coerceSectionId(source.section_id, 'rqo.dd_core_api.duplicate.section_id');
		} catch (error) {
			throw new DedaloError('section_id.not_an_address', {
				cause: error,
				coordinates: {
					section_tipo: sectionTipo,
					section_id: JSON.stringify(source.section_id ?? null),
				},
			});
		}
		// THE WRITE DOOR (closure Step 3): the SECTION level, consultation-capped
		// (Activity/TM cap at read → duplicate refused; the duplicateSectionRecord
		// engine backstops the same rule for other doors), then the per-record
		// write-target gate: the source must be visible under the caller's
		// projects filter (PHP assert_record_in_user_scope), and no caller — global
		// admin included — may duplicate a non-positive section_id. SEC-05's second
		// consequence lived here: duplicating dd128/-1 copies the whole `string`
		// column, minting a positive-id user record carrying ROOT's Argon2 hash and
		// root's username. (A dd128 duplicate no longer carries any account's
		// dd132/dd133/dd134 — duplicate_record.ts step 1d, RCD-19 — and login
		// fails closed on a username two records hold; this gate still refuses
		// the non-positive source outright.)
		{
			const { authorizeSectionRecord } = await import('../../security/write_door.ts');
			await authorizeSectionRecord(
				principal,
				{ section_tipo: sectionTipo, section_id: sourceSectionId },
				{ level: 2, door: 'duplicate' },
			);
			// …and duplication BIRTHS a record the user asked for by pressing a
			// button: the NEW-BUTTON predicate on the section (T0-2 / D4 — section
			// ≥ 2 AND its button_new ≥ 2), unlike `create` above.
			const { authorizeRecordCreate } = await import('../../security/write_door.ts');
			await authorizeRecordCreate(principal, sectionTipo, { door: 'duplicate' });
		}
		const { duplicateSectionRecord } = await import('../../section/record/duplicate_record.ts');
		const newSectionId = await duplicateSectionRecord(
			sectionTipo,
			sourceSectionId,
			principal.userId,
		);
		return { status: 200, body: ok(newSectionId, { requestId: context.requestId }) };
	},
	delete: async (rqo, context) => {
		// Delete a section record (PHP dd_core_api::delete): delete_record
		// removes the row (TM snapshot first); delete_data (the PHP DEFAULT)
		// keeps the row and empties every component. State-changing: CSRF
		// enforced; permission gate level >= 2 on the section. Multi-record
		// sqo deletes are ledgered.
		const principal = requirePrincipal(context);
		const source = (rqo.source ?? {}) as {
			tipo?: string;
			section_tipo?: string;
			/** Raw wire value — unknown until coerceSectionId classifies it below. */
			section_id?: unknown;
			delete_mode?: string;
		};
		const sectionTipo = source.section_tipo ?? source.tipo;
		const deleteMode = source.delete_mode ?? 'delete_data';
		// PHP :1214 — the caller may accept subtree orphaning explicitly.
		const deleteWithChildren =
			(rqo.options as { delete_with_children?: boolean } | undefined)?.delete_with_children ===
			true;
		if (sectionTipo === undefined) {
			throw new DedaloError('request.invalid_source', {
				message: 'delete: source.section_tipo is required',
			});
		}
		// WC-059 — see the create door.
		if (isTemporalSource(rqo.source)) {
			throw new DedaloError('request.invalid_source', {
				message: 'delete: temporal instances cannot delete records',
			});
		}
		await refuseAreaWrite(sectionTipo, (rqo.source as { model?: string })?.model);
		if (deleteMode !== 'delete_record' && deleteMode !== 'delete_data') {
			throw new DedaloError('request.invalid_options', {
				// Public disclosure: the sentence states the CLOSED set, never the
				// rejected value (which is caller data).
				publicMessage: "source.delete_mode must be 'delete_record' or 'delete_data'",
				message: `delete: unknown delete_mode '${deleteMode}'`,
			});
		}
		const hasSqo = rqo.sqo !== undefined && rqo.sqo !== null;
		if ((source.section_id === undefined || source.section_id === null) && !hasSqo) {
			throw new DedaloError('request.invalid_source', {
				message: 'delete: source.section_id or rqo.sqo is required',
			});
		}
		// The level + scope gates run per branch below, through the write door:
		// a named record is a record target (authorizeSectionRecord — the id is
		// required by the door), an SQO multi-delete a section target.
		const { authorizeSectionRecord, authorizeSectionTarget } = await import(
			'../../security/write_door.ts'
		);
		// Targets: the explicit section_id, or the SQO's matched records
		// (PHP sections::delete runs the search then deletes each row).
		// Multi-record deletes are a GLOBAL-ADMIN operation (fail closed).
		let targets: number[];
		if (source.section_id !== undefined && source.section_id !== null) {
			// Coerce at the door (counted, deprecable string form) instead of the
			// blind Number() that minted NaN for junk
			// (WC-2026-08-10-section-id-int-canonical). Loud refusal; the sniff era
			// let NaN ride into the scope gate / delete engines.
			let targetId: number;
			try {
				targetId = coerceSectionId(source.section_id, 'rqo.dd_core_api.delete.section_id');
			} catch (error) {
				throw new DedaloError('section_id.not_an_address', {
					cause: error,
					coordinates: {
						section_tipo: sectionTipo,
						section_id: JSON.stringify(source.section_id ?? null),
					},
				});
			}
			// THE WRITE DOOR (closure Step 3): the SECTION level, consultation-capped
			// (Activity/TM cap at read → delete refused; the delete engines backstop
			// the same rule for other doors), then the per-record write-target gate
			// (PHP assert_record_in_user_scope): a level-2 user may only delete
			// records inside their projects filter — the level gate alone would let
			// them delete a record they can never see (cross-project IDOR) — and no
			// caller, admins included, may address a non-positive section_id (SEC-05;
			// the delete ENGINES already refused it, this door did not).
			//
			// THE TM-NOTE CREATOR ADMISSION (T0-4, owner Q-a): the creator of a TM
			// note deletes their OWN note on the TM path — the record is a note
			// (rsc832) BOUND to a TM row whose section the caller has TM access to,
			// and its dd200 is the caller. Named, narrow (one record, delete_record
			// only), and the whole of it: no rsc832 section grant is asked — the TM
			// path holds none. Everyone else (other users, admins, a delete_data)
			// goes through the section door below, unchanged (the audit path).
			const creatorDelete =
				sectionTipo === TM_NOTES_SECTION_TIPO &&
				deleteMode === 'delete_record' &&
				(await isTmNoteCreatorWithAccess(principal, targetId));
			if (!creatorDelete) {
				await authorizeSectionRecord(
					principal,
					{ section_tipo: sectionTipo, section_id: targetId },
					{ level: 2, door: 'delete' },
				);
			}
			targets = [targetId];
		} else {
			// A section target (no record named): the consultation-capped section
			// level first, then the multi-delete's own admin rule.
			await authorizeSectionTarget(
				principal,
				{ section_tipo: sectionTipo },
				{ level: 2, door: 'delete' },
			);
			if (!principal.isGlobalAdmin) {
				throw new DedaloError('perm.denied', {
					message: 'delete: sqo-based multi-delete requires global admin',
					coordinates: { section_tipo: sectionTipo, operation: 'delete_multi' },
				});
			}
			targets = await selectMultiDeleteTargets(principal, sectionTipo, rqo.sqo);
		}
		// THE RECORD-DELETE DOOR (RCD-05, WC-2026-11-28-record-delete-one-door):
		// the registry cascade (global admin), the children-exist refusal, the
		// engine, the Activity row, cache invalidation and revocation — ONE
		// orchestration shared with the MCP / agent delete tool. Int addresses
		// (WC-2026-08-10-section-id-int-canonical).
		const { deleteRecordsThroughDoor } = await import('../../section/record/delete_door.ts');
		const { deleted, notDeleted: skippedIds } = await deleteRecordsThroughDoor({
			principal,
			sectionTipo,
			targets,
			mode: deleteMode,
			deleteWithChildren,
			clientIp: context.clientIp,
			revocationReason: `${sectionTipo} record delete`,
		});
		// PHP keeps msg 'OK. Request done' even when records were skipped (its
		// :681 errors check tests an undefined local — always false); the skip
		// reasons travel in `errors` (PHP response->errors passthrough).
		// The skipped parents are a NON-FATAL CODED FACT, not a failure: what was
		// deleted really was deleted and stays the payload. `record.delete_children_refused`
		// carries the refused ids as its one declared detail (ERRORS_SPEC §3 notices).
		const notices =
			skippedIds.length === 0
				? undefined
				: [
						{
							code: 'record.delete_children_refused' as const,
							label_key: specOf('record.delete_children_refused').label_key,
							retryable: specOf('record.delete_children_refused').retryable,
							details: { not_deleted: skippedIds.join(',') },
						},
					];
		return { status: 200, body: ok(deleted, { requestId: context.requestId, notices }) };
	},
	count: async (rqo, context) => {
		// Record total for a search (PHP dd_core_api::count :1592): the SQO
		// runs with full_count=true; the same permission gates + projects
		// ACL as read apply.
		const principal = requirePrincipal(context);
		if (rqo.sqo === undefined) {
			throw new DedaloError('request.invalid_source', { message: 'count: rqo.sqo is required' });
		}

		// Inverse-reference count (mode 'related', relation_list paginator):
		// gate on the HOST record's section (the filter locators), since the
		// targets are 'all' by design (D3 — the same host gate as read's Gate B).
		// The total is the related search's own SCOPED question (D1): the owners
		// this caller may see, counted in SQL through the one record-scope
		// predicate the page and the past-the-page probe use — never an owner
		// enumeration filtered here (related_scope_equivalence_native).
		if ((rqo.sqo as { mode?: string }).mode === 'related') {
			const sqoRelated = rqo.sqo as {
				filter_by_locators?: { section_tipo?: string }[];
				section_tipo?: string[] | 'all';
				group_by?: string[];
			};
			// Read's Gate A too (no-op without source.tipo): count and read decide alike.
			await gateReadSource(rqo.source, principal);
			await gateRelatedHosts(rqo.sqo, principal);
			const locators = Array.isArray(sqoRelated.filter_by_locators)
				? sqoRelated.filter_by_locators
				: [];
			const sectionTipos = Array.isArray(sqoRelated.section_tipo)
				? sqoRelated.section_tipo.includes(RELATED_ALL_SECTIONS)
					? ('all' as const)
					: sqoRelated.section_tipo
				: ('all' as const);
			const { countInverseReferences } = await import('../../search/search_related.ts');
			const { rowScopeFor } = await import('../../security/record_scope.ts');
			const result = await countInverseReferences(locators as never, {
				sectionTipos,
				groupBy: sqoRelated.group_by,
				scope: rowScopeFor(principal),
			});
			return { status: 200, body: ok(result, { requestId: context.requestId }) };
		}

		// The same ONE TM scope and the same decision as read
		// (WC-2026-10-22-tm-scope-whole-request): a count must give the answer
		// the read gives, or the paginator either leaks a history total the read
		// refuses or refuses what the read serves. The scope matters when the
		// SQO targets dd15 itself: Gate B then asks the dd15 floor.
		const sqo = rqo.sqo;
		return withTimeMachineReadScope(sqo, () => countGatedRows(rqo, sqo, context, principal));
	},
	start: async (rqo, context) => {
		// The client's first boot call (PHP dd_core_api::start): environment
		// + a structure-context. NOT LOGGED → the LOGIN element context (the
		// client renders whatever element start describes, so this is what
		// makes the login form appear). Logged → the default section context.
		// The section extras section_map is ledgered uncovered.
		const { buildEnvironment: buildEnv } = await import('../../resolve/environment.ts');
		if (context.session === null) {
			const { buildLoginContext } = await import('./login_context.ts');
			return {
				status: 200,
				body: ok(
					{ context: [await buildLoginContext()], data: [] },
					{ requestId: context.requestId, extend: { environment: await buildEnv(null, null) } },
				),
			};
		}
		const { buildStructureContext } = await import('../../resolve/structure_context.ts');
		const principal = requirePrincipal(context);

		// Page element from the URL vars (PHP :266-300): the client forwards
		// its GET params as options.search_obj — t/tipo, st/section_tipo,
		// id/section_id, m/mode (or a whole locator). Defaults to the main
		// section in list mode.
		const searchObj = ((rqo.options as { search_obj?: Record<string, unknown> } | undefined)
			?.search_obj ?? {}) as Record<string, unknown>;
		const locator = deepLinkLocator(searchObj.locator);
		const pick = (...values: unknown[]): string | null => {
			for (const value of values) {
				if (typeof value === 'string' && value !== '') return value;
				if (typeof value === 'number') return String(value);
			}
			return null;
		};

		// TOOL deep link (PHP start tool case): ?tool=tool_x opens the tool in
		// its own window/tab — start describes the TOOL element so the client
		// renders the tool instead of a section (verified: PHP returns one
		// context entry, type='tool'). The tool must be authorized for the caller.
		const toolParam = pick(searchObj.tool);
		if (toolParam !== null && /^tool_[a-z0-9_]+$/.test(toolParam)) {
			const { buildToolElementContext } = await import('../../tools/registry.ts');
			// The one grant decision (tools/security.ts — closure Step 3 req 8).
			const { assertToolGranted } = await import('../../tools/security.ts');
			await assertToolGranted(principal, toolParam);
			const toolElementContext = await buildToolElementContext(toolParam);
			const toolStartContext: unknown[] = [];
			if ((rqo.options as { menu?: boolean } | undefined)?.menu === true) {
				const menuCtx = await buildStructureContext({
					configFrom: { source: 'own', reason: 'area-or-menu' },
					tipo: 'dd85',
					sectionTipo: 'dd85',
					mode: 'list',
					lang: currentDataLang(),
					langOverride: currentDataLang(),
					permissions: 2,
					addRequestConfig: false,
				});
				if (menuCtx !== null) toolStartContext.push(menuCtx);
			}
			if (toolElementContext !== null) toolStartContext.push(toolElementContext);
			declareRecordless('start: a tool page');
			return {
				status: 200,
				body: ok(
					{ context: toolStartContext, data: [] },
					{
						requestId: context.requestId,
						extend: { environment: await buildEnv(context.session, principal) },
					},
				),
			};
		}

		const requestedTipo =
			pick(locator?.tipo, searchObj.t, searchObj.tipo) ?? (await userLandingTipo(principal));

		// NO SECTION ASKED FOR, AND NONE CONFIGURED → the MENU (2026-08-22).
		// MAIN_SECTION used to default to one installation's section, so a login
		// with no deep link landed every OTHER installation on a tipo that need
		// not exist. The key is now install-neutral and may legitimately be empty,
		// which makes "no landing section" a real state rather than a
		// misconfiguration: answer with the menu the client already knows how to
		// mount (the same shape the tool deep link returns), not with a structure
		// read of the empty tipo.
		if (requestedTipo === null && config.mainSection === '') {
			const homeContext: unknown[] = [];
			const menuCtx = await buildStructureContext({
				configFrom: { source: 'own', reason: 'area-or-menu' },
				tipo: 'dd85',
				sectionTipo: 'dd85',
				mode: 'list',
				lang: currentDataLang(),
				langOverride: currentDataLang(),
				permissions: 2,
				addRequestConfig: false,
			});
			if (menuCtx !== null) homeContext.push(menuCtx);
			declareRecordless('start: the home menu');
			return {
				status: 200,
				body: ok(
					{ context: homeContext, data: [] },
					{
						requestId: context.requestId,
						extend: { environment: await buildEnv(context.session, principal) },
					},
				),
			};
		}

		let pageTipo = requestedTipo ?? config.mainSection;
		let pageSectionTipo =
			pick(locator?.section_tipo, searchObj.st, searchObj.section_tipo) ?? pageTipo;
		const pageMode = pick(locator?.mode, searchObj.m, searchObj.mode) ?? 'list';
		// The record id from the deep link (?id=1). PHP injects it onto the
		// page-element context (:480 section / :627 component) so the client
		// instance knows its section_id; a component/viewer deep link that omits
		// it leaves get_data reads with section_id null → they fall to
		// readSection and 500.
		//
		// PERMANENT coercion door (WC-2026-08-10-section-id-int-canonical):
		// URLSearchParams yields strings forever, so this conversion never
		// deprecates — it counts under its own 'url.*' key, excluded from the
		// RQO-body contraction gate. A convertible id becomes the canonical int;
		// anything else (synthetic tokens, external refs like '001338683'/'Q42')
		// rides VERBATIM — the old /^\d+$/ + Number() here silently turned a
		// leading-zero remote id into a wrong record address.
		const pageSectionIdRaw = pick(locator?.section_id, searchObj.id, searchObj.section_id);
		const pageSectionId =
			pageSectionIdRaw !== null && isConvertibleSectionIdString(pageSectionIdRaw)
				? coerceSectionId(pageSectionIdRaw, 'url.search_obj')
				: pageSectionIdRaw;
		// The deep-link view (?view=viewer) — PHP element->set_view($view). It
		// makes the client mount a DIFFERENT view (e.g. component_image's
		// view_viewer_image, the floating full-image popup) instead of the
		// default edit view. Without it the viewer window renders the edit UI.
		const pageView = pick(locator?.view, searchObj.view);

		// section_tool reroute (PHP dd_core_api start :386-426): a section_tool
		// page is an ontological ALIAS — the page element is overwritten with the
		// TARGET section and the tool activation ships on config.tool_context
		// (the client's tool_common.js cascade branch (1)). Without this the
		// client builds the tool from a synthetic single-entry ddo_map and the
		// components configured in properties.tool_config.<tool>.ddo_map never
		// render (numisdata201/numisdata670).
		let pageConfig: Record<string, unknown> | null = null;
		const { getModelByTipo, getPropertiesByTipo } = await import('../../ontology/resolver.ts');
		if ((await getModelByTipo(pageTipo)) === 'section_tool') {
			const sectionToolTipo = pageTipo;
			const properties = (await getPropertiesByTipo(sectionToolTipo)) as {
				config?: Record<string, unknown> | null;
				tool_config?: Record<string, unknown> | null;
			} | null;
			// overwrite (!) — PHP :395-398. The whole properties.config replaces
			// the built section context's config below (PHP set_config :456-458).
			const targetSectionTipo = properties?.config?.target_section_tipo;
			if (typeof targetSectionTipo === 'string' && targetSectionTipo !== '') {
				pageTipo = targetSectionTipo;
				pageSectionTipo = targetSectionTipo;
			}
			pageConfig = properties?.config != null ? structuredClone(properties.config) : null;
			// tool_context (PHP :400-424) from the CALLER's authorized tools; an
			// unauthorized/unregistered tool logs and ships WITHOUT tool_context.
			const toolConfigBag = properties?.tool_config;
			if (pageConfig !== null && toolConfigBag != null && typeof toolConfigBag === 'object') {
				const { getUserTools } = await import('../../tools/registry.ts');
				const { buildSectionToolContext } = await import('../../tools/section_tool_context.ts');
				const userTools = await getUserTools(context.session.userId, principal.isGlobalAdmin);
				const toolContext = await buildSectionToolContext(toolConfigBag, userTools);
				if (toolContext === null) {
					console.warn(
						`start: section_tool ${sectionToolTipo}: named tool not in user_tools — context ships without tool_context (PHP parity)`,
					);
				} else {
					pageConfig.tool_context = toolContext;
				}
			}
			// A section_tool whose rerouted tipo is still not a real section is an
			// ERROR in PHP too — section::get_instance returns false and start
			// fatals on ->set_lang (:430-434), answering a refusal (numisdata625,
			// pinned in section_tool_start_differential). Refuse loudly with a
			// registered code instead of emitting a bogus entry.
			if ((await getModelByTipo(pageTipo)) !== 'section') {
				const message = `start: section_tool ${sectionToolTipo} has no buildable target section (config.target_section_tipo)`;
				// A state refusal, not a caller fault: the ontology names a target that
				// is not a section. `resource.conflict` is the public-disclosure state
				// code, so the operator sentence still reaches the panel.
				throw new DedaloError('resource.conflict', {
					publicMessage: message,
					coordinates: { section_tool_tipo: sectionToolTipo, tipo: pageTipo },
				});
			}
		}

		// Permission gate on the requested element (a deep link must not leak
		// context the user cannot read). For a section_tool this gates the
		// REROUTED target section — the element the context actually describes.
		const pagePermissions = await getPermissions(principal, pageSectionTipo, pageTipo);
		if (pagePermissions < 1 || !(await pageDoorOpen(principal, pageTipo))) {
			// THE ENVIRONMENT RIDES THE REFUSAL
			// (WC-2026-08-12-authorization-denial-token). `start` is the client's
			// FIRST call: without it there is no `labels_version` to fetch labels by,
			// so the page could only render the refusal in the source language,
			// whatever the operator's interface language is. It is the same block the success path builds,
			// for the same authenticated caller — no permission is implied by it and
			// nothing about the refused element is in it.
			throw new DedaloError('perm.denied', {
				publicMessage: 'Insufficient permissions to read',
				extend: { environment: await buildEnv(context.session, principal) },
			});
		}
		// A SECTION deep link carrying a record id is the EDIT view (PHP start
		// :477-501 forces set_mode('edit')): `?tipo=rsc0&section_id=1054` means
		// "open this record", never a one-row list. The client inherits the mode
		// into its instance and its first read, so without this the record opens
		// as a list of one with no edit form (the inspector's "Local Ontology"
		// pen is one such caller). Components/areas keep their requested mode,
		// exactly like PHP's switch, which only forces on the section branch.
		const pageModel = await getModelByTipo(pageTipo);
		const sectionRecordDeepLink = pageSectionId !== null && pageModel === 'section';
		// The record behind a section OR component deep link is scope-gated like get_data,
		// but REFUSED (no empty shell): the same perm.denied for a missing and an
		// out-of-scope id, so no existence oracle (WC-2026-10-27-start-deep-link-record-scope,
		// WC-2026-10-28-start-component-deep-link-record-scope).
		if (!(await deepLinkRecordInScope(pageModel, pageSectionTipo, pageSectionId, principal))) {
			throw new DedaloError('perm.denied', {
				publicMessage: 'Insufficient permissions to read',
				extend: { environment: await buildEnv(context.session, principal) },
			});
		}
		// PHP start instantiates SECTION / AREA / menu page elements with
		// DEDALO_DATA_LANG and no nolan forcing (differentially verified: section
		// + menu contexts carry lg-spa). The client's instances INHERIT this lang
		// and thread it into every component read/save — nolan here made the
		// whole edit form save as lg-nolan. A COMPONENT page is the exception
		// (pageElementLangs, T2-O15-4).
		//
		// The three payload builds are independent reads — run them
		// concurrently (the request-context/lang ALS stores flow into every
		// Promise.all branch, engineering/REQUEST_ISOLATION.md); the context array is
		// then assembled in the original order (menu first) for wire stability.
		const menuWanted = (rqo.options as { menu?: boolean } | undefined)?.menu === true;
		const [sectionContext, menuContext, environment] = await Promise.all([
			buildStructureContext({
				configFrom: { source: 'own', reason: 'area-or-menu' },
				tipo: pageTipo,
				sectionTipo: pageSectionTipo,
				mode: sectionRecordDeepLink || pageMode === 'edit' ? 'edit' : 'list',
				...pageElementLangs(pageModel, pick(locator?.lang, searchObj.lang)),
				permissions: pagePermissions,
				addRequestConfig: false, // PHP start builds context without it
				view: pageView, // ?view=viewer → the client mounts the dedicated view
			}),
			// Menu shell context (PHP :372-380): when the client asks with
			// options.menu=true, start ALSO describes the menu element — the
			// client mounts the header from it and autoloads its tree via the
			// menu get_data read (already served by readMenu). The menu is
			// rendered at fixed permission level 2 (menu_json.php).
			menuWanted
				? buildStructureContext({
						configFrom: { source: 'own', reason: 'area-or-menu' },
						tipo: 'dd85',
						sectionTipo: 'dd85',
						mode: 'list',
						lang: currentDataLang(),
						langOverride: currentDataLang(),
						permissions: 2,
						addRequestConfig: false,
					})
				: null,
			// The FULL environment block (page_globals + plain_vars; labels ride their own resource) —
			// the copied client injects it via set_environment() at boot
			// (rewrite/client_seam.md seam item 1). Session is non-null on this
			// branch (the anonymous path returned above).
			buildEnv(context.session, principal),
		]);
		const startContext: unknown[] = [];
		if (menuContext !== null) startContext.push(menuContext);
		if (sectionContext !== null) {
			// section_tool config REPLACEMENT (PHP set_config :456-458 — dd_object
			// set_config swaps the whole config object, so keys the plain section
			// context carried, e.g. relation_list_tipo, are dropped on the wire).
			if (pageConfig !== null) {
				(sectionContext as { config?: unknown }).config = pageConfig;
			}
			// Inject the deep-link record id onto the page-element context (PHP
			// $current_context->section_id = $section_id). The client reads it to
			// set the instance's section_id, which every component read/save then
			// threads — without it a viewer/component deep link reads section_id null.
			//
			// A plain SECTION record deep link (?tipo=X&mode=edit&id=N — the
			// address bar of every edit view, so every RELOAD) reopens INSIDE a
			// navigation instead (WC-2026-11-09-start-deep-link-found-set-position):
			// the record's position in the user's stored found set, else in the
			// whole section, shipped exactly as the list→edit navigation ships it
			// (client render_list_section button_edit.navigate → page.navigate):
			// a `main` request_config carrying the page-view sqo + section_id_selected,
			// NO section_id — a section_id would make the client pin the record
			// alone (build_rqo_show), the 1/1 paginator this replaces.
			if (pageSectionId !== null) {
				const navigationSqo = await deepLinkNavigationSqo({
					sectionRecordDeepLink,
					pageTipo,
					pageSectionTipo,
					pageSectionId,
					pageView,
					pageConfig,
					sessionSave: searchObj.session_save,
					storedSqo: context.session.sqoSession?.[pageTipo],
					principal,
				});
				if (navigationSqo !== null) {
					const entry = sectionContext as {
						request_config?: unknown;
						section_id_selected?: unknown;
					};
					entry.request_config = [{ api_engine: 'dedalo', type: 'main', sqo: navigationSqo }];
					entry.section_id_selected = pageSectionId;
				} else {
					(sectionContext as { section_id?: unknown }).section_id = pageSectionId;
				}
			}
			startContext.push(sectionContext);
		}
		return {
			status: 200,
			body: ok(
				{ context: startContext, data: [] },
				{ requestId: context.requestId, extend: { environment } },
			),
		};
	},
	get_element_context: async (rqo, context) => {
		// One element's structure context, no data (PHP get_element_context →
		// element get_json(get_context=true, get_data=false)). Covers
		// section/component models; area/tool element contexts are ledgered.
		const { buildStructureContext } = await import('../../resolve/structure_context.ts');
		const principal = requirePrincipal(context);
		const source = rqo.source ?? {};

		// TOOL branch (PHP get_element_context tool branch): the client's
		// open_tool string path sends source:{model:'tool_x'} with NO tipo.
		// Require the tool to be authorized for the caller, then return its
		// full tool context (tipo/lang/labels/description/developer included).
		if (
			source.tipo === undefined &&
			typeof source.model === 'string' &&
			/^tool_[a-z0-9_]+$/.test(source.model)
		) {
			const { buildToolElementContext } = await import('../../tools/registry.ts');
			const toolName = source.model;
			// The one grant decision (tools/security.ts — closure Step 3 req 8), asked
			// of the PRINCIPAL `requirePrincipal` guarantees — never of a session
			// object it does not (the coverage plan's D8/L6 null dereference: a
			// session-less call used to THROW a 500 here instead of the 403).
			const { assertToolGranted } = await import('../../tools/security.ts');
			await assertToolGranted(principal, toolName);
			const toolContext = await buildToolElementContext(toolName);
			return {
				status: 200,
				body: ok(toolContext !== null ? [toolContext] : [], { requestId: context.requestId }),
			};
		}

		const tipo = source.tipo;
		if (tipo === undefined) {
			throw new DedaloError('request.invalid_source', {
				message: 'get_element_context: source.tipo is required',
			});
		}
		const sectionTipo = source.section_tipo ?? tipo;
		const mode = source.mode ?? 'list';
		// Omitted source.lang = the REQUEST's data lang (PHP DEDALO_DATA_LANG), never
		// an install literal: get_instance builds a model-less component from this
		// context's lang — a literal reads a translatable field in the wrong
		// language (WC-2026-10-20-element-context-default-lang).
		const lang = source.lang ?? currentDataLang();
		const { getModelByTipo } = await import('../../ontology/resolver.ts');
		const model = source.model ?? (await getModelByTipo(tipo));
		// Covered element families: sections, components, and the area models
		// (area, area_root, area_admin, … — plain ontology nodes whose context
		// the generic structure builder resolves). Tool element contexts are
		// still ledgered. The area default request_config null-skeleton is
		// ledgered too (TS area entries omit the key).
		const isCoveredModel =
			model !== null &&
			(model === 'section' || model.startsWith('component_') || isAreaModel(model));
		if (!isCoveredModel) {
			throw new DedaloError('request.invalid_model', {
				message: `get_element_context: model '${model}' not implemented (section/component/area only)`,
				coordinates: { tipo, model: model ?? 'null' },
			});
		}
		// Read gate: level >= 1 on (section_tipo, tipo) — PHP assert_section_permission.
		const permissions = await getPermissions(principal, sectionTipo, tipo);
		if (permissions < 1) {
			throw new DedaloError('perm.denied', { coordinates: { section_tipo: sectionTipo, tipo } });
		}
		const entry = await buildStructureContext({
			configFrom: { source: 'own', reason: 'element-context-request' },
			tipo,
			sectionTipo,
			mode,
			lang,
			// An explicit source.lang is kept by a TRANSLITERABLE component
			// (with_lang_versions / component_iri — resolver.ts elementLang); an
			// omitted one is NOT an ask, so such a component's context — and the
			// model-less client instance built from it (instances.js copies
			// context.lang) — runs in its lg-nolan base, never the ambient
			// default above. Translatable elements and areas keep `lang` either way.
			requestedLang: typeof source.lang === 'string' && source.lang !== '' ? source.lang : null,
			permissions,
			// P1-3 / SEC-13: WITH the principal, so a section context's buttons pass
			// the per-button grant (buildSectionButtons) — without it the builder
			// takes the caller-cap path and emits every button, level 0 included.
			principal,
		});
		return {
			status: 200,
			body: ok(entry !== null ? [entry] : [], { requestId: context.requestId }),
		};
	},
	get_section_elements_context: async (rqo, context) => {
		// The edit-mode search-filter panel's element list (PHP dd_core_api::
		// get_section_elements_context). Authenticated read; permissions are
		// ALWAYS enforced server-side (the client skip_permissions flag is
		// ignored). Returns the "simple" structure-context set per section.
		const principal = requirePrincipal(context);
		const { buildSectionElementsContext } = await import(
			'../../resolve/section_elements_context.ts'
		);
		const result = await buildSectionElementsContext(
			principal,
			(rqo.options ?? {}) as Record<string, unknown>,
		);
		return { status: 200, body: ok(result, { requestId: context.requestId }) };
	},
	get_section_terms: async (rqo, context) => {
		// Batch-resolve the section_map display term for a set of records (PHP
		// dd_core_api::get_section_terms :3482) — the graph view labels ALL its
		// nodes with one request instead of one datum read per node. The
		// locators/scope/lang ride at the TOP level of the rqo (client
		// build_graph_data.js fetch_section_terms), not under source/options.
		const principal = requirePrincipal(context);

		const rawLocators = (rqo as { locators?: unknown }).locators;
		if (!Array.isArray(rawLocators) || rawLocators.length === 0) {
			throw new DedaloError('section.bad_locators');
		}
		// Validate + dedup + cap the batch (pure; handlers/section_terms.ts).
		const locatorEntries = normalizeTermLocators(rawLocators);

		// scope null => the section_map main → thesaurus → relation_list chain.
		const scopeRaw = (rqo as { scope?: unknown }).scope;
		const scope = typeof scopeRaw === 'string' ? scopeRaw : null;
		const langRaw = (rqo as { lang?: unknown }).lang;
		const lang = typeof langRaw === 'string' ? langRaw : currentDataLang();

		// SEC (WC-2026-11-10-section-terms-read-door): per locator the section
		// grant + the grant on every term component + the record scope of the
		// address the term read hits; refused locators are OMITTED (batch
		// semantics) and recorded (readDoorNotices). Sections with no
		// section_map term are skipped too — otherwise getTermByLocator returns
		// the "{tipo}_{id}" fallback string, which would clobber the client's
		// own provisional node label (handlers/section_terms_access.ts).
		const admitted = await admitTermLocators(principal, locatorEntries, scope);
		const terms: Record<string, string | null> = {};
		for (const { key, section_tipo: sectionTipo, section_id: sectionId } of admitted) {
			// The term's identity is the canonical address, never the raw spelling
			// (RCZ-034: the term cache is process-wide); the map keeps the client's key.
			terms[key] = await getTermByLocator(
				{ section_tipo: sectionTipo, section_id: termIdentity(sectionId) },
				lang,
				true, // from_cache
				scope,
			);
		}

		const { readDoorNotices } = await import('../../security/read_door.ts');
		const notices = readDoorNotices();
		return {
			status: 200,
			body: ok(terms, {
				requestId: context.requestId,
				...(notices === undefined ? {} : { notices }),
			}),
		};
	},
	// get_matrix_ontology_locator: DELETED at the DEC-16 re-sync (2026-07-11)
	// together with the PHP endpoint and matrix_ontology_locator_differential —
	// the client's get_ontology_url 'local_ontology' case now derives the
	// locator locally (the pure tld+'0' / digit-run derivation its
	// 'master_ontology' case always used).
	get_indexation_grid: async (rqo, context) => {
		// The thesaurus "show indexations" grid (PHP dd_core_api::
		// get_indexation_grid :2845 → indexation_grid::build_indexation_grid).
		// Client: ts_object.js show_indexations → dd_grid view 'indexation'.
		const principal = requirePrincipal(context);
		const source = (rqo.source ?? {}) as {
			section_tipo?: string;
			/** Raw wire value — unknown until coerceSectionId classifies it below. */
			section_id?: unknown;
			tipo?: string;
			value?: unknown;
		};
		const sectionTipo = source.section_tipo ?? source.tipo;
		if (!source.section_tipo || !source.tipo || !source.section_id) {
			throw new DedaloError('request.invalid_source', {
				message:
					'get_indexation_grid: empty source properties (section_tipo, section_id, tipo are mandatory)',
			});
		}
		// SEC: read permission on the term's section. PHP threw
		// permission_exception → dd_manager:458 answered 'permissions_denied';
		// envelope v2 restates that as the registered `perm.denied` (403).
		const level = await getPermissions(principal, sectionTipo as string, sectionTipo as string);
		if (level < 1) {
			throw new DedaloError('perm.denied', {
				coordinates: { section_tipo: sectionTipo as string, required: 1, have: level },
			});
		}
		// The grid host is the THESAURUS TERM record: coerce at the door
		// (counted, deprecable RQO-body string form — the client still sends the
		// tree node id as text) so the engine works on the canonical int
		// (WC-2026-08-10-section-id-int-canonical). A non-address answers the
		// section's own HTTP-200 failure envelope, never a 500.
		let gridSectionId: number;
		try {
			gridSectionId = coerceSectionId(
				source.section_id,
				'rqo.dd_core_api.get_indexation_grid.section_id',
			);
		} catch (error) {
			// Same code the frozen PHP body maps to (test/parity/normalize.ts
			// FROZEN_ERROR_BODIES): a non-address section_id IS an invalid source.
			// The coercer's own message is LOG-ONLY (cause + coordinates).
			throw new DedaloError('request.invalid_source', {
				cause: error,
				coordinates: {
					section_tipo: sectionTipo as string,
					section_id: JSON.stringify(source.section_id ?? null),
				},
			});
		}
		// The window is a CLIENT page (READ-4): the one page primitive bounds it
		// at the ceiling, offset included. The door's own default (500, the
		// thesaurus "show indexations" page) applies to an absent limit and is
		// itself clamped. The notice follows the ONE rule of every client page
		// door (read_facade owedPageNotices): a SENT value that was changed owes
		// it always; a DEFAULTED page only when the default cut something the
		// CALLER could page to — any group past the page, scoped like the grid
		// itself (AUTHZ-05), is one the caller may see (indexationRowsPast); a
		// page served as sent never.
		const { clampClientPage, pageClampedNotice, requestedPage } = await import(
			'../../concepts/sqo.ts'
		);
		const asSent = requestedPage(rqo.sqo);
		const page = clampClientPage(
			asSent.limit,
			asSent.offset,
			'get_indexation_grid',
			INDEXATION_GRID_DEFAULT_LIMIT,
		);
		const { buildIndexationGrid, indexationRowsPast } = await import(
			'../../section/indexation_grid.ts'
		);
		// The grid lists who indexes THIS term record: scoped like the related search host.
		await assertHostRecordInScope(sectionTipo as string, gridSectionId, principal);
		// …and the build reads filter_by_locators: every entry is a host, gated alike,
		// the source among them (gateIndexationGridLocators). The build and the past
		// probe read exactly the gated list.
		const filterByLocators = await gateIndexationGridLocators(
			(rqo.sqo as { filter_by_locators?: unknown } | undefined)?.filter_by_locators,
			{ section_tipo: sectionTipo as string, section_id: gridSectionId },
			principal,
		);
		const gridSqo = {
			...(rqo.sqo ?? {}),
			filter_by_locators: filterByLocators,
			limit: page.limit,
			offset: page.offset,
		} as import('../../section/indexation_grid.ts').IndexationGridSqo;
		// Per ROW (WC-2026-11-10-indexation-grid-read-door): the indexing
		// section's read grant + the grant on the text_area its fragment is
		// quoted from; a refused row is OMITTED and the number withheld is NAMED
		// in the owned `withheld_rows` key (always present, 0 = nothing
		// withheld). Rows of AUTHZ-05 out-of-scope groups are never counted.
		const report = { withheldRows: 0 };
		const grid = await buildIndexationGrid(
			{
				sectionTipo: sectionTipo as string,
				sectionId: gridSectionId,
				tipo: source.tipo,
				sqo: gridSqo,
			},
			principal,
			report,
		);
		// indexationRowsPast applies the same quote key to the tail.
		const owesNotice =
			page.bounded === 'clamped' ||
			(page.bounded === 'defaulted' && (await indexationRowsPast(gridSqo, page, principal)));
		const { readDoorNotices } = await import('../../security/read_door.ts');
		const notices = [
			...(owesNotice
				? [pageClampedNotice('get_indexation_grid', asSent.limit, asSent.offset, page)]
				: []),
			...(readDoorNotices() ?? []),
		];
		return {
			status: 200,
			body: ok(grid, {
				requestId: context.requestId,
				extend: { withheld_rows: report.withheldRows },
				notices: notices.length > 0 ? notices : undefined,
			}),
		};
	},
	get_activity_metric: async (rqo, context) => {
		// On-demand activity dataset for the area dashboard's timeline range
		// switch (client dashboard.js fetch_range → 3m/6m/1y). The dashboard READ
		// serves only activity_30d inline; wider ranges are fetched here so the
		// initial payload stays small. Gated IDENTICALLY to the dashboard read
		// (area/read.ts readDashboardArea): read permission > 0 on the area.
		const principal = requirePrincipal(context);
		const options = (rqo.options ?? {}) as { area_tipo?: unknown; range_days?: unknown };
		const areaTipo = options.area_tipo;
		if (typeof areaTipo !== 'string' || !SAFE_TIPO.test(areaTipo)) {
			throw new DedaloError('request.invalid_tipo', {
				message: 'get_activity_metric: invalid area_tipo',
			});
		}
		const { getModelByTipo } = await import('../../ontology/resolver.ts');
		if (!isAreaModel((await getModelByTipo(areaTipo)) ?? '')) {
			throw new DedaloError('request.invalid_model', {
				message: 'get_activity_metric: not an area',
				coordinates: { tipo: areaTipo },
			});
		}
		const rangeDays = Number(options.range_days);
		const { ACTIVITY_RANGE_DAYS, getAreaActivityMetric } = await import('../../area/dashboard.ts');
		if (!ACTIVITY_RANGE_DAYS.has(rangeDays)) {
			throw new DedaloError('request.invalid_options', {
				publicMessage: `options.range_days must be one of ${[...ACTIVITY_RANGE_DAYS].join(', ')}`,
			});
		}
		// SEC: same permission boundary as the dashboard payload it extends.
		if ((await getPermissions(principal, areaTipo, areaTipo)) < 1) {
			throw new DedaloError('perm.denied', { coordinates: { section_tipo: areaTipo } });
		}
		const data = await getAreaActivityMetric(principal, areaTipo, rangeDays);
		return { status: 200, body: ok(data, { requestId: context.requestId }) };
	},
	get_ip_country: async (rqo, context) => {
		// Server-side IP→country resolution for the Activity (dd542) IP list view.
		// Replaces the former per-visitor browser fetch to a third-party service:
		// resolution is LOCAL and OFFLINE against the openly-licensed DB-IP
		// Country Lite database (src/core/geoip). Authenticated (dispatch gate) +
		// CSRF. Returns country_code:null for private/reserved/unresolved IPs (and
		// when the database is not loaded) so the client simply shows no flag.
		requirePrincipal(context);
		const options = (rqo.options ?? {}) as { ip?: unknown };
		const ip = options.ip;
		if (typeof ip !== 'string' || ip.length === 0 || ip.length > 64) {
			throw new DedaloError('request.invalid_options', {
				publicMessage: 'options.ip must be a non-empty address of at most 64 characters',
			});
		}
		const { resolveCountry } = await import('../../geoip/reader.ts');
		const resolved = resolveCountry(ip);
		return {
			status: 200,
			body: ok({ country_code: resolved?.country_code ?? null }, { requestId: context.requestId }),
		};
	},
	get_environment: async (_rqo, context) => {
		// The full client environment (PHP get_environment): page_globals +
		// plain_vars — the payload set_environment() injects (labels: page_globals.labels_version
		// → /api/v1/labels, WC-2026-11-07-labels-separate-resource).
		const { buildEnvironment } = await import('../../resolve/environment.ts');
		// Seeded once by dispatchRqo; null for the unauthenticated environment read.
		const principal = context.principal ?? null;
		// buildEnvironment answers the `{result:{page_globals, plain_vars}, …}`
		// block that ALSO rides `start` as its `environment`
		// extension key; here its `result` is the data.
		const environment = await buildEnvironment(context.session, principal);
		return { status: 200, body: ok(environment.result, { requestId: context.requestId }) };
	},
};

/** Preset sections excluded from LOAD activity (PHP DEDALO_TEMP_PRESET_SECTION_TIPO
 * dd655 / DEDALO_SEARCH_PRESET_SECTION_TIPO dd623 — user list/search presets are
 * not real navigation and must not pollute the activity timeline). */
const ACTIVITY_EXCLUDED_PRESET_TIPOS: ReadonlySet<string> = new Set(['dd655', 'dd623']);

/**
 * RCY-012 (E2): a save's WEIGHT is charged to the request budget BEFORE the
 * transaction, at every save door (persisted, temporal, non-record): one unit
 * per change plus one per item of an array value (a set_data carries the whole
 * value — a profile's permission matrix, a portal's every locator). The
 * changed_data LENGTH is also bounded by the parse door's structural walk
 * (SERVER_REQUEST_MAX_ARRAY); the values are payload the walk does not count,
 * so this charge is what bounds them, shared with the request's other fan-outs.
 */
function chargeChangedData(changedData: readonly unknown[], door: string): void {
	let units = changedData.length;
	for (const change of changedData) {
		const value = (change as { value?: unknown } | null)?.value;
		if (Array.isArray(value)) units += value.length;
	}
	chargeRequestBudget(units, `dd_core_api.${door}.changed_data`);
}

/**
 * LOAD activity for a section/area read (PHP dd_core_api::log_activity :3603).
 * Appends a 'LOAD EDIT'/'LOAD LIST' audit row keyed by the read's SECTION/AREA
 * tipo — the stream the dashboard timeline aggregates. Fire-and-swallow: an
 * audit write must never fail the read (logActivity already swallows its own
 * errors; this wrapper guards the model/preset lookups too).
 *
 * PHP exclusions mirrored: skip mode 'search'/'tm', skip the Activity section and
 * its own components (self-log loop guard — ACTIVITY_SECTION_TIPO dd542), skip
 * temp/search preset sections, and log ONLY section + area models (never a bare
 * component read, e.g. an autocomplete's get_data — dd_core_api :3628-3633).
 */
/**
 * The NON-PERSISTING half of the save door (hoisted out of `save` for the
 * complexity ratchet): a synthetic search id or an external remote id
 * addresses no matrix row, so a relation pick RESOLVES for the chip and
 * ECHOES without writing (the old search_* exception stated by kind), and any
 * other shape refuses loudly — the sniff era FELL THROUGH here and minted NaN
 * into the write path (WC-2026-08-10-section-id-int-canonical).
 */
async function resolveNonRecordSave(
	rqo: Rqo,
	source: RqoSource,
	dataPayload: { changed_data?: unknown },
	principal: Principal,
): Promise<ApiResult> {
	if (!Array.isArray(dataPayload.changed_data)) {
		throw new DedaloError('request.invalid_data', {
			message: 'save: data.changed_data must be an array',
		});
	}
	chargeChangedData(dataPayload.changed_data, 'save.non_record');
	const { getColumnNameByModel: columnOf, getModelByTipo: modelOf } = await import(
		'../../ontology/resolver.ts'
	);
	const searchModel = await modelOf(source.tipo as string);
	if (searchModel !== null && columnOf(searchModel) === 'relation') {
		// The strict (section, component) grant — or, for a pick on a recordless
		// search build, the search panel's FAMILY grant, confined to the targets
		// the same build's resolve_data serves (security/search_element_grant.ts
		// searchPickAdmission, WC-2026-12-07-search-element-grant).
		const admission = await searchPickAdmission(
			principal,
			source as RqoSource & { section_tipo: string; tipo: string },
			'save.search_pick',
		);
		if (!admission.admitted) {
			throw new DedaloError('perm.denied', {
				coordinates: { section_tipo: source.section_tipo ?? '', tipo: source.tipo ?? '' },
			});
		}
		const { currentChipsFromPayload, mergeRelationChips, resolveRelationEcho } = await import(
			'../../section/record/resolve_echo.ts'
		);
		const merged = mergeRelationChips(
			currentChipsFromPayload((rqo.data ?? {}) as { entries?: unknown; value?: unknown }),
			dataPayload.changed_data as Parameters<typeof mergeRelationChips>[1],
		);
		const picked =
			admission.allowed === null
				? merged
				: (confineLocators(merged, admission.allowed) as typeof merged);
		return await resolveRelationEcho({ rqo, principal, picked, mode: 'search' });
	}
	throw new DedaloError('section_id.not_an_address', {
		message: `save: section_id ${JSON.stringify(source.section_id)} addresses no record in '${source.section_tipo}'`,
		coordinates: {
			section_tipo: source.section_tipo ?? '',
			section_id: JSON.stringify(source.section_id ?? null),
		},
	});
}

async function logReadActivity(
	rqo: Rqo,
	principal: Principal,
	context: ApiRequestContext,
	result: ApiResult,
): Promise<void> {
	try {
		const source = rqo.source ?? {};
		const tipo = source.tipo ?? '';
		const mode = source.mode ?? '';
		if (tipo === '' || mode === 'search') return;
		// A TIME MACHINE read never logs activity. The test is the SQO's row source,
		// not the render mode: dd15 cells emit mode 'list' now
		// (WC-2026-08-14-tm-ddo-mode-retired), and `source.mode` was already 'list'
		// on the service's reads, so a `mode === 'tm'` check here catches nothing.
		// Without this every history browse, inspector history block and tool open
		// would append a dd542 Activity row — a write side effect of a read-only
		// surface, into the consultation-only twin of the section being read.
		if ((rqo.sqo as { mode?: string } | undefined)?.mode === 'tm') return;
		// (The self-log loop guard — dd542 and its own components — now lives in
		// logActivity, so every emitter inherits it. Not repeated here.)
		if (ACTIVITY_EXCLUDED_PRESET_TIPOS.has(tipo)) return;

		const { getModelByTipo } = await import('../../ontology/resolver.ts');
		const model = (await getModelByTipo(tipo)) ?? '';
		// Only sections and areas generate activity (PHP :3631) — a bare component
		// read (autocomplete get_data, resolve_data) leaves no footprint.
		if (model !== 'section' && !model.startsWith('area')) return;

		const modeToActivity = mode === 'list' ? 'list' : 'edit';
		const data: Record<string, unknown> = {
			msg: `HTML Page is loaded in mode: ${modeToActivity} [${mode}]`,
			tipo,
		};
		// section_id echoed only for a section EDIT load (PHP :3647), read from the
		// response's first entry, falling back to the request source.
		if (model === 'section' && mode === 'edit') {
			// Envelope v2: the payload is `data` (the compat `result` mirror is a
			// bounded fossil — ERRORS_SPEC §3.1 — never read here).
			const body = result.body as
				| { data?: { data?: { section_id?: unknown; entries?: { section_id?: unknown }[] }[] } }
				| undefined;
			const firstItem = body?.data?.data?.[0];
			const sectionId =
				firstItem?.entries?.[0]?.section_id ?? firstItem?.section_id ?? source.section_id ?? null;
			// Canonical emission (WC-2026-08-10-section-id-int-canonical): the value
			// may come from a stored entry that still carries the legacy string form
			// — '7' becomes 7; a non-convertible value rides verbatim.
			if (sectionId !== null && sectionId !== undefined) {
				data.id = canonicalizeStoredSectionId(sectionId);
			}
		}

		const { logActivity, hostFromClientIp } = await import('./activity_log.ts');
		const host = hostFromClientIp(context.clientIp);
		await logActivity({
			what: `LOAD ${modeToActivity.toUpperCase()}`, // 'LOAD EDIT' | 'LOAD LIST'
			tipo,
			userId: principal.userId,
			host,
			data, // PHP data_activity: {msg, tipo, id?} — nothing more
		});
	} catch (error) {
		console.error('LOAD activity log failed (swallowed):', error);
	}
}

/**
 * Menu read (PHP menu::get_json → menu_json.php). Returns the menu's structure
 * context plus one data item carrying the tree_datalist (the permitted
 * navigation nodes), the developer-only ontology-inspection flag, and the
 * current username. info_data (installation diagnostics for the About panel) is
 * ledgered — it is not needed for the boot render.
 */
async function readMenu(
	rqo: Rqo,
	context: ApiRequestContext,
	principal: Principal,
): Promise<ApiResult> {
	const { getMenuTreeDatalist } = await import('./menu.ts');
	const { buildStructureContext } = await import('../../resolve/structure_context.ts');
	const source = rqo.source ?? {};
	const menuTipo = source.tipo ?? 'dd85';
	const lang = source.lang ?? currentApplicationLang();
	// The fixed level 2 below is the MENU's, so it may describe only a MENU node
	// (RCY-011 tail, G1-R9): a client-named tipo of any other model (a component,
	// a section) got its structure context built at level 2 with no grant asked.
	// The section is the menu itself — never a client-chosen one.
	const { getModelByTipo } = await import('../../ontology/resolver.ts');
	if ((await getModelByTipo(menuTipo)) !== 'menu') {
		throw new DedaloError('request.invalid_source', {
			message: `read: source.model 'menu' names '${menuTipo}', which is not a menu node`,
			coordinates: { tipo: menuTipo },
		});
	}

	// The menu is always rendered at permission level 2 (PHP menu_json.php).
	const menuContext = await buildStructureContext({
		configFrom: { source: 'own', reason: 'area-or-menu' },
		tipo: menuTipo,
		sectionTipo: menuTipo,
		mode: 'list',
		lang,
		permissions: 2,
		addRequestConfig: false,
	});
	// The tree is viewer-scoped: admins+developers get it unfiltered; anyone
	// else gets the permission-filtered menu (PHP get_tree_datalist).
	const { tree_datalist } = await getMenuTreeDatalist({
		userId: principal.userId,
		isGlobalAdmin: principal.isGlobalAdmin,
		isDeveloper: principal.isDeveloper,
	});
	const { buildInfoData } = await import('../../resolve/environment.ts');

	const dataItem = {
		tipo: menuTipo,
		model: 'menu',
		tree_datalist,
		// Installation diagnostics (PHP get_info_data) — the header info bar
		// prefers these over page_globals; TS-runtime values.
		info_data: await buildInfoData(),
		show_ontology: principal.isDeveloper,
		username: context.session?.username ?? null,
	};
	return {
		status: 200,
		body: ok(
			{ context: menuContext !== null ? [menuContext] : [], data: [dataItem] },
			{ requestId: context.requestId },
		),
	};
}

/**
 * The landing page when the URL names no tipo (WC-2026-10-29-start-user-default-section):
 *   1. the SUPERUSER lands on Maintenance (dd88) — PHP's get_default_section
 *      answered the maintenance area for root before reading anything (T2-P03-a);
 *   2. the user's own dd1603 "Default section" (TODO-070) — but only a
 *      section/area the user may open; a stale or ungranted default falls
 *      through silently (it must never block a login);
 *   3. null → MAIN_FALLBACK_SECTION / the menu (the caller).
 */
async function userLandingTipo(principal: Principal): Promise<string | null> {
	if (principal.userId === SUPERUSER_ID) return AREA_MAINTENANCE_TIPO;
	const { resolveUserDefaultSection } = await import('../../security/user_identity.ts');
	const tipo = await resolveUserDefaultSection(principal.userId);
	if (tipo === null) return null;
	return (await landingPageOpens(principal, tipo)) ? tipo : null;
}

/** A dd1603 default is a landing only when it is a section/area page the user may open. */
async function landingPageOpens(principal: Principal, tipo: string): Promise<boolean> {
	const { getModelByTipo } = await import('../../ontology/resolver.ts');
	const model = (await getModelByTipo(tipo)) ?? '';
	if (model !== 'section' && !model.startsWith('area')) return false;
	if ((await getPermissions(principal, tipo, tipo)) < 1) return false;
	return pageDoorOpen(principal, tipo);
}

/**
 * A page whose area has its OWN door rule beyond the grant answers THE area
 * page door (security/permissions.ts canOpenAreaPage — the one the area read
 * asks: the ontology rule on dd5, the maintenance rule on dd88; T2-O15-2,
 * WC-2026-11-22-start-area-page-door), so `start` never describes a page the
 * next read refuses.
 */
async function pageDoorOpen(principal: Principal, pageTipo: string): Promise<boolean> {
	const { getModelByTipo } = await import('../../ontology/resolver.ts');
	return canOpenAreaPage(principal, pageTipo, (await getModelByTipo(pageTipo)) ?? '');
}

/**
 * The page element's lang (T2-O15-4, WC-2026-11-22-start-component-lang). A
 * SECTION / AREA page is stamped with the request data lang verbatim (PHP
 * instantiated them with DEDALO_DATA_LANG, no nolan forcing — the client
 * threads that lang into every child read/save). A COMPONENT page is an element
 * like any other: the URL's `lang` (validated) is what the caller asked for —
 * a translatable component runs in it (else the data lang), a non-translatable
 * one in lg-nolan, a transliterable one in the asked lang or its lg-nolan base
 * (structure_context entryLang → resolver elementLang). A malformed URL lang is
 * refused, never guessed.
 */
function pageElementLangs(
	pageModel: string | null,
	urlLang: string | null,
): { lang: string; langOverride?: string; requestedLang?: string | null } {
	if (!(pageModel ?? '').startsWith('component_')) {
		return { lang: currentDataLang(), langOverride: currentDataLang() };
	}
	if (urlLang !== null && !isDiffusionLangCode(urlLang)) {
		throw new DedaloError('request.invalid_source', {
			message:
				'start: the page lang (search_obj.locator.lang, else search_obj.lang) is not a language code',
			coordinates: { lang: urlLang },
		});
	}
	return { lang: urlLang ?? currentDataLang(), requestedLang: urlLang };
}

/**
 * THE SQO MULTI-DELETE SELECTION (RCZ-065 — the RCY-163 class: "principal dropped
 * before the assembler"). The caller's sanitized SQO is searched AS THE CALLER: the
 * assembler then adds the caller's record ACL, which for a global admin is their own
 * dd478 allow-list (an unrestricted admin's statement is byte-identical to the
 * principal-less one). Searched as nobody (`{}`, until 2026-12-17), a restricted
 * admin's multi-delete matched — and deleted — the records their list hides.
 * Only rows of the gated section are targets (no cross-section leak).
 * Gate: admin_allow_list_doors_native → "the sqo multi-delete selects only the list".
 */
export async function selectMultiDeleteTargets(
	principal: Principal,
	sectionTipo: string,
	clientSqo: unknown,
): Promise<number[]> {
	const { sanitizeClientSqo } = await import('../../concepts/sqo.ts');
	const { buildSearchSql } = await import('../../search/sql_assembler.ts');
	const { runSearch } = await import('../../search/search_statement.ts');
	const sqo = sanitizeClientSqo(structuredClone(clientSqo) as Record<string, unknown>);
	const matched = await runSearch<{ section_tipo: string; section_id: number }>(
		await buildSearchSql(sqo, { principal }),
	);
	return matched
		.filter((row) => row.section_tipo === sectionTipo)
		.map((row) => Number(row.section_id));
}

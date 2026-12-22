/**
 * dd_core_api::start — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { config } from '../../../../config/config.ts';
import { isDiffusionLangCode } from '../../../../config/lang_code.ts';
import { AREA_MAINTENANCE_TIPO } from '../../../concepts/area.ts';
import { coerceSectionId, isConvertibleSectionIdString } from '../../../concepts/section_id.ts';
import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import { currentDataLang } from '../../../resolve/request_lang.ts';
import {
	canOpenAreaPage,
	getPermissions,
	type Principal,
	SUPERUSER_ID,
} from '../../../security/permissions.ts';
import { declareRecordless } from '../../../security/scope_ledger.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';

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
	const { principalCanAccessRecord } = await import('../../../security/record_scope.ts');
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
			// swallow:probe malformed locator JSON leaves parsed undefined for caller refusal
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
	} catch (error) {
		// swallow:probe malformed session_save JSON is not an opt-out
		if (!(error instanceof SyntaxError)) throw error;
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
	const { resolveDeepLinkNavigation } = await import('../../../search/record_position.ts');
	return (await resolveDeepLinkNavigation(
		options.pageTipo,
		pageSectionId,
		options.principal,
		options.storedSqo,
	)) as Record<string, unknown> | null;
}

export const startAction: ActionHandler = async (rqo, context) => {
	// The client's first boot call (PHP dd_core_api::start): environment
	// + a structure-context. NOT LOGGED → the LOGIN element context (the
	// client renders whatever element start describes, so this is what
	// makes the login form appear). Logged → the default section context.
	// The section extras section_map is ledgered uncovered.
	const { buildEnvironment: buildEnv } = await import('../../../resolve/environment.ts');
	if (context.session === null) {
		const { buildLoginContext } = await import('../login_context.ts');
		return {
			status: 200,
			body: ok(
				{ context: [await buildLoginContext()], data: [] },
				{ requestId: context.requestId, extend: { environment: await buildEnv(null, null) } },
			),
		};
	}
	const { buildStructureContext } = await import('../../../resolve/structure_context.ts');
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
		const { buildToolElementContext } = await import('../../../tools/registry.ts');
		// The one grant decision (tools/security.ts — closure Step 3 req 8).
		const { assertToolGranted } = await import('../../../tools/security.ts');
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
	const { getModelByTipo, getPropertiesByTipo } = await import('../../../ontology/resolver.ts');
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
			const { getUserTools } = await import('../../../tools/registry.ts');
			const { buildSectionToolContext } = await import('../../../tools/section_tool_context.ts');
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
};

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
	const { resolveUserDefaultSection } = await import('../../../security/user_identity.ts');
	const tipo = await resolveUserDefaultSection(principal.userId);
	if (tipo === null) return null;
	return (await landingPageOpens(principal, tipo)) ? tipo : null;
}

/** A dd1603 default is a landing only when it is a section/area page the user may open. */
async function landingPageOpens(principal: Principal, tipo: string): Promise<boolean> {
	const { getModelByTipo } = await import('../../../ontology/resolver.ts');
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
	const { getModelByTipo } = await import('../../../ontology/resolver.ts');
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

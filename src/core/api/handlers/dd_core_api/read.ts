/**
 * dd_core_api::read — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { dispatchAreaRead } from '../../../area/read.ts';
import { isAreaModel } from '../../../concepts/area.ts';
import type { Rqo } from '../../../concepts/rqo.ts';
import { canonicalizeStoredSectionId } from '../../../concepts/section_id.ts';
import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import { reportDegraded } from '../../../errors/swallow.ts';
import { currentApplicationLang } from '../../../resolve/request_lang.ts';
import { withTimeMachineReadScope } from '../../../section/list_definitions/time_machine_list.ts';
import { routeSectionRead } from '../../../section/read_facade.ts';
import type { Principal } from '../../../security/permissions.ts';
import { declareRecordless } from '../../../security/scope_ledger.ts';
import {
	type ActionHandler,
	type ApiRequestContext,
	requirePrincipal,
} from '../../handler_context.ts';
import type { ApiResult } from '../../response.ts';
import { gateReadSource, gateReadTargets } from '../core_read_gates.ts';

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

export const readAction: ActionHandler = async (rqo, context) => {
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
};

/** Preset sections excluded from LOAD activity (PHP DEDALO_TEMP_PRESET_SECTION_TIPO
 * dd655 / DEDALO_SEARCH_PRESET_SECTION_TIPO dd623 — user list/search presets are
 * not real navigation and must not pollute the activity timeline). */
const ACTIVITY_EXCLUDED_PRESET_TIPOS: ReadonlySet<string> = new Set(['dd655', 'dd623']);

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

		const { getModelByTipo } = await import('../../../ontology/resolver.ts');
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

		const { logActivity, hostFromClientIp } = await import('../activity_log.ts');
		const host = hostFromClientIp(context.clientIp);
		await logActivity({
			what: `LOAD ${modeToActivity.toUpperCase()}`, // 'LOAD EDIT' | 'LOAD LIST'
			tipo,
			userId: principal.userId,
			host,
			data, // PHP data_activity: {msg, tipo, id?} — nothing more
		});
	} catch (error) {
		reportDegraded('activity', 'load_log_failed', error);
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
	const { getMenuTreeDatalist } = await import('../menu.ts');
	const { buildStructureContext } = await import('../../../resolve/structure_context.ts');
	const source = rqo.source ?? {};
	const menuTipo = source.tipo ?? 'dd85';
	const lang = source.lang ?? currentApplicationLang();
	// The fixed level 2 below is the MENU's, so it may describe only a MENU node
	// (RCY-011 tail, G1-R9): a client-named tipo of any other model (a component,
	// a section) got its structure context built at level 2 with no grant asked.
	// The section is the menu itself — never a client-chosen one.
	const { getModelByTipo } = await import('../../../ontology/resolver.ts');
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
	const { buildInfoData } = await import('../../../resolve/environment.ts');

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

/**
 * dd_core_api::save — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { refuseAreaWrite } from '../../../area/read.ts';
import { computeInfoWidgets } from '../../../components/component_info/widgets/registry.ts';
import { normalizeWidgetEntryKeys } from '../../../components/component_info/widgets/widget_common.ts';
import { getEmitHook } from '../../../components/emit_hooks.ts';
import { isMonovalueModel } from '../../../components/registry.ts';
import { isTemporalSource, type Rqo, type RqoSource } from '../../../concepts/rqo.ts';
import { isConsultationOnlySection } from '../../../concepts/section.ts';
import { classifyWireSectionId, type WireSectionId } from '../../../concepts/wire_section_id.ts';
import { readMatrixRecord } from '../../../db/matrix.ts';
import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import type { ApiNotice } from '../../../errors/schema.ts';
import { reportDegraded } from '../../../errors/swallow.ts';
import {
	effectiveSaveLang,
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getNode,
	getMatrixTableFromTipo as tableFromTipo,
} from '../../../ontology/resolver.ts';
import { echoesDatalist, getEchoDatalist } from '../../../relations/datalist.ts';
import { resolveClientConfig } from '../../../relations/request_config/client_config.ts';
import {
	buildDataItem,
	type DataItem,
	EmissionContext,
	filterItemsByLang,
} from '../../../resolve/component_data.ts';
import { currentDataLang } from '../../../resolve/request_lang.ts';
import { type ProducedData, readComponentDataEmission } from '../../../section/read.ts';
import { savedAnswerIncompleteNotice } from '../../../section/record/resolve_echo.ts';
import {
	type ChangedDataItem,
	isLangSlicedModel,
	saveComponentData,
} from '../../../section/record/save_component.ts';
import { saveRequestLang } from '../../../section/record/save_request_lang.ts';
import { resolveTemporalSave } from '../../../section/record/temporal.ts';
import {
	type NodeConfigStamp,
	recordConfigStamp,
} from '../../../section_record/machine_name_save.ts';
import { ddoIsAuthorized, getPermissions, type Principal } from '../../../security/permissions.ts';
import { confineLocators, searchPickAdmission } from '../../../security/search_element_grant.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';
import { chargeRequestBudget } from '../../request_budget.ts';
import type { ApiResult } from '../../response.ts';
import { hostFromClientIp, logActivity } from '../activity_log.ts';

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
	return (await attemptDecorateScalarSaveEcho(item, echo)) ?? [];
}

async function attemptDecorateScalarSaveEcho(
	item: DataItem,
	echo: {
		model: string;
		source: { tipo: string; section_tipo: string };
		sectionId: number;
		lang: string;
		principal: Principal;
	},
): Promise<ApiNotice[] | null> {
	try {
		const hook = getEmitHook(echo.model);
		if (hook?.decorateItem === undefined) return [];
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
		reportDegraded('save', 'echo_decoration_failed', error);
		return null;
	}
}

/** A same-record info observer the save recomputed (observers.ts recomputeInfoObserver). */
interface ObserverItem {
	section_tipo: string;
	section_id: number;
	tipo: string;
}

/**
 * THE OBSERVER ITEMS OF A SAVE RESPONSE, AS THIS CALLER'S READ WOULD SERVE THEM
 * (RDA-024). The observer recomputes for the Time Machine row, which belongs to
 * no user: default data language, superuser tool set (SEC7-106). That snapshot
 * went out unchanged and unasked, so a user holding 0 on a calculated total got
 * its value for saving one of its inputs. Here each item passes the read's own
 * grant (ddoIsAuthorized on its section and tipo), and its value is computed
 * again with the caller's identity and data language. An item that cannot be
 * computed is left out: the write is durable, and the client re-reads it.
 */
async function servedObserverItems(
	observersData: readonly unknown[],
	principal: Principal,
): Promise<unknown[]> {
	const served: unknown[] = [];
	for (const item of observersData as readonly ObserverItem[]) {
		if (!(await ddoIsAuthorized(principal, item.section_tipo, item.tipo))) continue;
		const computed = await attemptObserverItem(item, principal);
		if (computed !== null) served.push(computed);
	}
	return served;
}

/** The item with the caller's entries; null (reported) when they cannot be computed. */
async function attemptObserverItem(
	item: ObserverItem,
	principal: Principal,
): Promise<ObserverItem | null> {
	try {
		const entries = await callerInfoEntries(item, principal);
		return { ...item, entries } as ObserverItem;
	} catch (error) {
		reportDegraded('save', 'observer_item_failed', error);
		return null;
	}
}

/** One info component's entries, computed for `principal` in the request's data language. */
async function callerInfoEntries(item: ObserverItem, principal: Principal): Promise<unknown[]> {
	const computed = await computeInfoWidgets(item.tipo, {
		sectionTipo: item.section_tipo,
		sectionId: item.section_id,
		mode: 'list',
		lang: currentDataLang(),
		principal,
	});
	return normalizeWidgetEntryKeys(computed ?? []);
}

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
	const { buildGetDataContext } = await import('../../../section/read.ts');
	if (produced !== null) {
		const context = await buildGetDataContext(rqo, produced, principal);
		// The winning read's notices, read AFTER its context build: the context
		// half resolves into the SAME registry, and what it adds rides the save
		// envelope too (read_facade reads them there).
		return { context, notices: produced.nodes.responseNotices() };
	}
	const { ElementNodeRegistry } = await import('../../../relations/element_registry.ts');
	const context = await buildGetDataContext(
		rqo,
		{ items: savedData as DataItem[], nodes: new ElementNodeRegistry() },
		principal,
	);
	// A bare echo (no read won): no emission, no notices.
	return { context, notices: undefined };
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
	const configState = await tryReadSavedRecordConfigState(sectionTipo, sectionId, principal);
	return configState === null ? {} : { config_state: configState };
}

async function tryReadSavedRecordConfigState(
	sectionTipo: string,
	sectionId: number,
	principal: Principal,
): Promise<NodeConfigStamp | null> {
	try {
		return await savedRecordConfigState(sectionTipo, sectionId, principal);
	} catch (error) {
		reportDegraded('machine_name', 'config_state_read_failed', error);
		return null;
	}
}

/**
 * The save echo of an `html` render-class model, rebased like the read (TODO-067):
 * the client's post-save baseline must equal what the editor holds — stored media
 * src are relative, the read serves them on webBase.
 */
async function servedRichTextEcho(model: string | null, items: unknown[]): Promise<unknown[]> {
	const { getComponentModel, getRenderClass } = await import('../../../components/registry.ts');
	if (
		model === null ||
		getComponentModel(model) === undefined ||
		getRenderClass(model) !== 'html'
	) {
		return items;
	}
	return (await import('../../../media/web_base_src.ts')).appServedMediaItems(items);
}

export const saveAction: ActionHandler = async (rqo, context) => {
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
		return temporalSave(
			rqo,
			{ ...source, tipo: source.tipo, section_tipo: source.section_tipo },
			principal,
		);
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
	const { authorizeRecordAccess } = await import('../../../security/write_door.ts');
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
	await assertRelationEchoProperties(
		rqo,
		{ tipo: source.tipo, section_tipo: source.section_tipo },
		principal,
	);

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
	const configStateKey = await savedRecordConfigStateKey(source.section_tipo, sectionId, principal);
	const echo = await committedSaveEcho({
		rqo,
		source: { tipo: source.tipo, section_tipo: source.section_tipo },
		sectionId,
		lang: requestLang,
		principal,
		host: context.clientIp,
		firstAction: dataPayload.changed_data[0]?.action ?? null,
		saved: Array.isArray(outcome.data) ? outcome.data : [],
		observersData,
	});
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
				context: echo.context,
				data: echo.data,
				...(createdSectionId !== undefined ? { created_section_id: createdSectionId } : {}),
				...configStateKey,
			},
			{ requestId: context.requestId, notices: echo.notices },
		),
	};
};

/** A save on a TEMPORAL instance (WC-059): resolve + echo, nothing of the record is written. */
async function temporalSave(
	rqo: Rqo,
	source: { tipo: string; section_tipo: string },
	principal: Principal,
): Promise<ApiResult> {
	const dataPayload = (rqo.data ?? {}) as { changed_data?: ChangedDataItem[] };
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
	// Judged before anything is staged, as on the persisted door (RDA-1676).
	await assertRelationEchoProperties(rqo, source, principal);
	return await resolveTemporalSave(rqo, principal);
}

/** What the committed save answers with: the read of the saved component. */
interface SaveEcho {
	context: unknown[];
	data: unknown[];
	notices: ApiNotice[] | undefined;
}

/** What the echo of a committed save is built from. */
interface CommittedSave {
	rqo: Rqo;
	source: { tipo: string; section_tipo: string };
	sectionId: number;
	/** The lang this request speaks: the write's, the activity row's, the echo's. */
	lang: string;
	principal: Principal;
	/** The caller's address, for the activity row. */
	host: string;
	firstAction: string | null;
	/** The component's FULL stored item array (every language). */
	saved: unknown[];
	observersData: unknown[];
}

/**
 * THE POST-COMMIT BOUNDARY (RDA-659): the value is stored, so nothing here may
 * turn the save into an error envelope — the caller would believe it refused, and
 * a repeated "+" would create a second record. A failing echo answers what was
 * built of the saved item, no context, and the notice to reload.
 */
async function committedSaveEcho(save: CommittedSave): Promise<SaveEcho> {
	const built: { item?: DataItem } = {};
	const echo = await attemptedSaveEcho(save, built);
	if (echo !== null) return echo;
	return {
		context: [],
		data: built.item === undefined ? [] : [built.item],
		notices: [savedAnswerIncompleteNotice()],
	};
}

/** The echo, or null when it failed (counted and logged): `built` holds what was made of it. */
async function attemptedSaveEcho(
	save: CommittedSave,
	built: { item?: DataItem },
): Promise<SaveEcho | null> {
	try {
		await logSaveActivity(save);
		return await buildSaveEcho(save, built);
	} catch (error) {
		reportDegraded('save', 'echo_failed', error);
		return null;
	}
}

/** Activity audit (PHP logger 'SAVE' code 5) — never fails the save. */
async function logSaveActivity(save: CommittedSave): Promise<void> {
	const { source, sectionId, lang, principal } = save;
	await logActivity({
		what: 'SAVE',
		tipo: source.tipo,
		userId: principal.userId,
		host: hostFromClientIp(save.host),
		data: {
			msg: 'Saved component data',
			lang,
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

/**
 * The saved component in the canonical DataItem shape the client resolves by
 * (component_common.js save()/build(): result.data.find(el => el.tipo===tipo &&
 * el.section_tipo===… && the String() of el.section_id equal). PHP's save echoes
 * this same {tipo, section_tipo, section_id, entries} envelope.
 */
async function buildSaveEcho(save: CommittedSave, built: { item?: DataItem }): Promise<SaveEcho> {
	const model = await getModelByTipo(save.source.tipo);
	const { item, items } = await savedItemEcho(save, model);
	built.item = item;
	const echo = await decoratedSaveEcho(save, model, item, items, getColumnNameByModel);
	// PHP observers_data merge (:1503): the same-record recomputed observer
	// items append AFTER the saved component's own data, each as a READ of it
	// would serve it.
	const observed = await servedObserverItems(save.observersData, save.principal);
	return { ...echo, data: [...echo.data, ...observed] };
}

/** The echo item with its datalist, then the relation's or the scalar's own part. */
async function decoratedSaveEcho(
	save: CommittedSave,
	model: string | null,
	item: DataItem,
	items: unknown[],
	columnOf: (model: string) => string | null,
): Promise<SaveEcho> {
	if (model === null) return { context: [], data: [item], notices: undefined };
	await attachEchoDatalist(save, model, item, items);
	if (columnOf(model) === 'relation') return relationSaveEcho(save, item, items.length);
	// SCALAR saves: the edit read's emit-hook decoration on the echo
	// (decorateScalarSaveEcho — why, and the save_echo door law).
	const notices = await decorateScalarSaveEcho(item, {
		model,
		source: save.source,
		sectionId: save.sectionId,
		lang: item.lang ?? save.lang,
		principal: save.principal,
	});
	return { context: [], data: [item], notices: notices.length > 0 ? notices : undefined };
}

/**
 * LANG SLICE — the echo must be the READ's twin. saveComponentData returns the
 * component's FULL item array (every language in one flat array, its documented
 * contract); the edit read emits only the request-lang slice
 * (resolveComponentValue). Echoing the full array made the client's post-save
 * `self.data = result.data.find(…)` swap a one-language entries array for all of
 * them — visible in the ontology tree, whose inline term editor relabels the node
 * by joining data.entries (ts_object.js), so a term edit repainted "فهرس Inventari
 * Katalog …" (2026-08-03). Same predicate + effective lang as the write engine
 * itself (isLangSlicedModel / translatable-or-iri, PHP get_element_lang).
 *
 * The item is STAMPED with the slice's own lang (the instance lang a read of this
 * component would carry — a plain non-translatable is lg-nolan whatever the request
 * said, a transliterable keeps its version's lang), so the echo and the read agree
 * on `lang` (a transliterable item keys its other-lang counterpart on it).
 */
async function savedItemEcho(
	save: CommittedSave,
	model: string | null,
): Promise<{ item: DataItem; items: unknown[] }> {
	let lang = save.lang;
	let items = save.saved;
	if (model !== null && isLangSlicedModel(model)) {
		lang = await effectiveSaveLang(save.source.tipo, model, save.lang);
		items = filterItemsByLang(items, lang);
	}
	items = await servedRichTextEcho(model, items);
	const { tipo, section_tipo } = save.source;
	return { item: buildDataItem(tipo, section_tipo, save.sectionId, 'edit', lang, items), items };
}

/**
 * Select-family AND filter-family components re-render from data.datalist after a
 * save (e.g. component_radio_button get_checked_value_label reads
 * self.data.datalist; view_default_edit_filter iterates it); the edit read attaches
 * it, so the save echo must too or the post-save render dereferences undefined
 * (client suite test_component_radio_button reset flow). getEchoDatalist is the ONE
 * router: select family → getEditDatalist, filter family → its user-scoped sources.
 */
async function attachEchoDatalist(
	save: CommittedSave,
	model: string,
	item: DataItem,
	items: unknown[],
): Promise<void> {
	if (!(await echoesDatalist(model))) return;
	const node = await getNode(save.source.tipo);
	(item as { datalist?: unknown }).datalist = await getEchoDatalist(
		model,
		save.source.tipo,
		node?.properties ?? null,
		// The saved RECORD: a component_data fixed_filter reads its value from it,
		// exactly as the edit read does (echo == read).
		{ section_tipo: save.source.section_tipo, section_id: save.sectionId },
		// The edit door: the read's options completed against the SAVED value
		// (select_lang's "<name> *" entry), so echo == read.
		items,
	);
}

/**
 * Relation-column components (portal / relation_*): the client reuses the save
 * response as a BUILD response — link_record/unlink_record → refresh →
 * build_autoload reads result.context.length and result.data.find(...).pagination
 * (component_portal.js). The edit read emits both (buildGetDataContext,
 * relation_core.ts); the save echo must too or the write op crashes / sees total:0
 * and returns false.
 *
 * PHP save answers get_json: the payload carries the component's FULL resolved data
 * — the main item plus the linked targets' per-ddo subdatum values — so the client's
 * link_record refresh({tmp_api_response}) renders the picked chip WITHOUT a second
 * request (found live 2026-07-09: the picker link saved but stayed blank until
 * reload). Reuse the get_data pipeline; on any resolution hiccup keep the bare echo.
 *
 * The context is serialised from the SAME element nodes the WINNING echo read (first
 * or last page) emitted its data from (section/node_contexts.ts). A bare echo (no
 * read won) has no nodes — buildGetDataContext resolves the main node from the rqo.
 * The notices are the echo's emission notices (a record cycle, a depth-bound stop, a
 * refused deep 'self' met while re-reading the component — the same its get_data
 * would carry: relations/element_registry.ts).
 */
async function relationSaveEcho(
	save: CommittedSave,
	item: DataItem,
	total: number,
): Promise<SaveEcho> {
	const { rqo, source, sectionId, firstAction, principal } = save;
	(item as { pagination?: unknown }).pagination = { total, limit: total, offset: 0 };
	const read = await tryReadRelationEcho({
		rqo,
		source,
		sectionId,
		firstAction,
		savedDataItem: item,
	});
	const data = read?.savedData ?? [item];
	const { context, notices } = await saveEchoContext(
		read?.echoContextRqo ?? rqo,
		read?.echoProduced ?? null,
		data,
		principal,
	);
	return { context, data, notices };
}

/**
 * A relation save's `source.properties` is judged BEFORE the write (RDA-659): the echo
 * reads the component under them, and a refusal met there came after the commit. A
 * scalar save never reads them, so it is not judged.
 */
async function assertRelationEchoProperties(
	rqo: Rqo,
	source: { tipo: string; section_tipo: string },
	principal: Principal,
): Promise<void> {
	const model = await getModelByTipo(source.tipo);
	if (model === null || getColumnNameByModel(model) !== 'relation') return;
	await resolveClientConfig(rqo, principal, {
		tipo: source.tipo,
		sectionTipo: source.section_tipo,
		mode: rqo.source?.mode ?? 'edit',
		model,
	});
}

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
		'../../../ontology/resolver.ts'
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
			'../../../section/record/resolve_echo.ts'
		);
		const merged = mergeRelationChips(
			currentChipsFromPayload((rqo.data ?? {}) as { entries?: unknown; value?: unknown }),
			dataPayload.changed_data as Parameters<typeof mergeRelationChips>[1],
			isMonovalueModel(searchModel),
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

/**
 * The page the echo reads (PHP dd_core_api::save :1453): a save rqo carries NO sqo, but the client
 * ships its CURRENT pagination in `data` (clone of self.data). Its limit is the page size the
 * portal shows (0/'show all' included); its offset is the page the user is on, kept by every
 * save but one that appends, which answers the last page (RDA-1480).
 */
function echoPageRqo(rqo: Rqo, sectionTipo: string, appends: boolean): Rqo {
	const shown = (rqo.data as { pagination?: { limit?: unknown; offset?: unknown } } | undefined)
		?.pagination;
	if (typeof shown?.limit !== 'number') return rqo;
	const offset = !appends && typeof shown.offset === 'number' ? { offset: shown.offset } : {};
	return {
		...rqo,
		sqo: { ...(rqo.sqo ?? {}), section_tipo: sectionTipo, limit: shown.limit, ...offset },
	} as Rqo;
}

/**
 * The LAST page, when the echo must answer it instead of the one read: after an ADD or a LINK
 * (PHP :1459-1479: the appended locator lives there), and when the page read lies past the end
 * (its only row was unlinked). Null = the page read is the answer.
 */
function otherPageAfterSave(
	mainItem: unknown,
	appends: boolean,
): { limit: number; offset: number } | null {
	const page = (
		mainItem as { pagination?: { total?: number; limit?: number; offset?: number } } | undefined
	)?.pagination;
	if (page === undefined) return null;
	const { total = 0, limit = 0, offset = 0 } = page;
	if (!appends && offset < total) return null;
	// 'Show all' (limit clamped above the total) is a single page → 0.
	const last = limit > 0 && limit < total ? limit * (Math.ceil(total / limit) - 1) : 0;
	return last === offset ? null : { limit, offset: last };
}

async function tryReadRelationEcho(args: {
	rqo: Rqo;
	source: { tipo: string; section_tipo: string };
	sectionId: number;
	firstAction: string | null;
	savedDataItem: unknown;
}): Promise<{
	savedData: unknown[];
	echoProduced: ProducedData;
	echoContextRqo: Rqo;
} | null> {
	const { rqo, source, sectionId, firstAction, savedDataItem } = args;
	const appends = firstAction === 'add_new_element' || firstAction === 'insert';
	try {
		// The EMISSION variant: its notices ride this envelope (echoNotices).
		const readEcho = async (echo: Rqo) => {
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
		const echoRqo = echoPageRqo(rqo, source.section_tipo, appends);
		let winningRead = await readEcho(echoRqo);
		let mainItem = findMain(winningRead.items);
		const lastPage = otherPageAfterSave(mainItem, appends);
		if (lastPage !== null) {
			const lastPageRead = await readEcho({
				...echoRqo,
				sqo: { ...(echoRqo.sqo ?? {}), section_tipo: source.section_tipo, ...lastPage },
			} as Rqo);
			const lastPageMain = findMain(lastPageRead.items);
			if (lastPageMain !== undefined) {
				winningRead = lastPageRead;
				mainItem = lastPageMain;
			}
		}
		if (mainItem === undefined) return null;
		const carriedDatalist = (savedDataItem as { datalist?: unknown }).datalist;
		if (carriedDatalist !== undefined) {
			(mainItem as { datalist?: unknown }).datalist = carriedDatalist;
		}
		return {
			savedData: winningRead.items,
			echoProduced: winningRead.produced,
			echoContextRqo: winningRead.rqo,
		};
	} catch (error) {
		reportDegraded('save', 'relation_echo_failed', error);
		return null;
	}
}

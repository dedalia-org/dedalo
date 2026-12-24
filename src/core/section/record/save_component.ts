/**
 * Component SAVE — the TS re-expression of dd_core_api::save (type
 * 'component') + component_common::update_data_value/save (write path,
 * spec §6 lifecycle).
 *
 * PHP references: class.dd_core_api.php save (:1304), component_common
 * update_data_value (:4088), save (:1990), tm_record::create (:264).
 *
 * Flow (mirrors PHP):
 *   1. permission gate: component permissions >= 2 (read/write) — enforced by
 *      the CALLER (dispatch) with the request principal;
 *   2. read the component's current item array from the matrix row;
 *   3. apply each changed_data item — actions handled here: update, insert,
 *      remove (which MUST name an item id — see unnamedRemoveRefusal), clear,
 *      set_data, sort_data, sort_by_column, add_new_element
 *      (id-matched replace with numeric-string id normalization, PHP COMP-02;
 *      translatable lang-slice + get_id_from_key id-sync, S1-01);
 *   4. write the FULL updated array back to the component's column (the PHP
 *      save writes whole-column state, not deltas);
 *   5. append the Time Machine audit row with the NEW data snapshot.
 *
 * The RELATION-specific write hooks (sort_data, sort_by_column,
 * add_new_element, relation_search index maintenance, delete_locator) live in
 * src/core/relations/save.ts — this module keeps the generic pipeline
 * (update/insert/remove/clear/set_data, TM audit) and calls into them.
 *
 * DATAFRAME saves (relations rebuild Phase C): when the component is a
 * component_dataframe slot and the request carries source.caller_dataframe,
 * changes apply to the CALLER's frame subset and the write is the
 * sibling-preserving merge (relations/dataframe.ts), with id_key stamping
 * and legacy-key stripping. Item-id counters absorb explicit ids on every
 * save (PHP set_data :1009-1019).
 *
 * POST-SAVE CASCADE (re-dated 2026-09-30, CLOSURE_PLAN Step 2): the observer
 * propagation (PHP propagate_to_observers) is an obligation of the WRITE
 * CHOKEPOINT (section_record/record_write.ts → obligation_ledger.ts), drained
 * after this save's COMMIT; the activity log runs at the DISPATCH door after
 * this save returns (api/dispatch.ts save handler). This module keeps the data
 * write + TM audit. The dataframe removal cascade (PHP
 * remove_dataframe_data_by_id on item remove) is covered here (S1-05,
 * relations/save.ts removeDataframeDataById). Coverage-state lists live in
 * rewrite/STATUS.md, never in this header.
 */

import { INSTALLED_DATA_LANGS } from '../../../config/config.ts';
import {
	getComponentModel,
	getImportAppendPolicy,
	isLangSlicedKey,
	isLangSlicedModel,
	isMonovalueModel,
} from '../../components/registry.ts';
import { isOtherLangItem } from '../../concepts/lang_region.ts';
import { dataframePairingOf } from '../../concepts/rqo.ts';
import { isConsultationOnlySection } from '../../concepts/section.ts';
import { dataframeEntryMatches } from '../../concepts/subdatum.ts';
import { MATRIX_JSONB_COLUMNS, type MatrixJsonbColumn } from '../../db/matrix.ts';
import { absorbComponentItemIds, allocateComponentItemIds } from '../../db/matrix_write.ts';
import { deferPostTransaction, sql, withTransaction } from '../../db/postgres.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { isImageIdSibling } from '../../media/stem_rules.ts';
import { ONTOLOGY_TLD } from '../../ontology/ontology_tipos.ts';
import {
	effectiveSaveLang,
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getNode,
	getTranslatableByTipo,
} from '../../ontology/resolver.ts';
import { requiredOntologyTld } from '../../ontology/tld.ts';
import {
	applyDataframeDeletePolicy,
	dataframeDeletePolicyOf,
	dataframeTargetsOf,
	filterCallerEntries,
	mergeCallerEntries,
} from '../../relations/dataframe.ts';
import { assertFrameMainsInSection } from '../../relations/dataframe_slots.ts';
import { componentDeclaresOrder } from '../../relations/order_locators.ts';
import type { PendingParentItems } from '../../relations/parent.ts';
import { assertAddedParentLinksAllowed } from '../../relations/parent_link_rule.ts';
import {
	type PickerConstraintReader,
	pickerConstraintReader,
} from '../../relations/picker_constraint.ts';
import {
	adoptStoredLocatorIds,
	applyAddNewElement,
	applySortByColumn,
	applySortData,
	assertNoDeclaredOrder,
	assertSlotChangeMains,
	assertSortDataKeys,
	linksWithType,
	removeDataframeDataById,
	type ToolAddNewElementAccess,
	validateRelationAppendVerdicts,
	validateRelationInsert,
	validateRelationInsertsInOrder,
} from '../../relations/save.ts';
import {
	DATE_ITEM_FIELDS,
	dataItemEmptinessOf,
	holdsNoneOf,
	isEmptyComponentData,
	isFieldlessValueItem,
} from '../../resolve/data_item_emptiness.ts';
import {
	assertAddedLocatorTargetsLive,
	lockLocatorTargets,
	type ModifiedAuditTipo,
	persistAppendedKeyItems,
	persistRecordKeys,
	removedLocators,
	type WriteReceipt,
} from '../../section_record/index.ts';
import { ownedCopy } from '../../section_record/owned_value.ts';
import type { Principal } from '../../security/permissions.ts';
import { currentPrincipal } from '../../security/request_context.ts';
import {
	type AppendSkipReason,
	literalEqualityFamilyOf,
	mergeAppend,
	resolveAppendedIdMap,
} from './append_merge.ts';
import { beginSaveHistory, finishSaveHistory } from './bulk_capture.ts';
import { itemsOfChange } from './change_items.ts';
import { iriLabelIdRefusal } from './iri_label_guard.ts';
import { applyItemGate } from './item_gates.ts';
import { clientItemIdRefusal, introducedDuplicateIds, namedItemsOf } from './item_id_law.ts';
import {
	assertItemLaneTargets,
	isItemLaneKey,
	itemLaneSaveLang,
	untaggedScope,
} from './item_lanes.ts';
import {
	type AdmissionPorts,
	absorbSaveItemIds,
	assertDataframeMainsAreMembers,
	assertNoIntroducedDuplicateIds,
	buildSaveResult,
	createSaveUnit,
	itemIdLawError,
	type LockedComponentKey,
	openSaveHistory,
	preLockLinkTargets,
	refuseAbsentRecord,
	resolveSaveDataframeContext,
	resolveSaveTargetMeta,
	type SaveLane,
	type SaveUnit,
	saveAuditStamp,
	stampMissingItemIds,
	writtenKeyEcho,
} from './save_admission.ts';
import {
	type AppendPorts,
	type AppendSaveContext,
	appendRefusal,
	appendVerdictsOf,
	assertAppendImportRequest,
	attachAppendOutcome,
	isAppendImport,
	mergeAppendForSave,
} from './save_append.ts';
import { dataTipoRequest } from './save_data_tipo.ts';
import {
	applyDeltaLoop,
	type CollapseResult,
	type DeltaPorts,
	finalizeDeltaState,
	settledReleases,
} from './save_delta.ts';
import {
	applyFrameItems,
	attachFrameBatchOutcome,
	cascadeAppliedRemoves,
	type FrameBatchContext,
	type FramePorts,
	frameBatchSlotOf,
} from './save_frames.ts';
import { assertSectionStoresTipo } from './stored_members.ts';
import { valueShapeRefusal } from './value_shape.ts';
import { applyWriteValueGates } from './write_value_gates.ts';

/** One change from the client (PHP changed_data item). */
export interface ChangedDataItem {
	action: string;
	/**
	 * Target item id ('update', 'remove'); may arrive as a numeric string.
	 *
	 * A 'remove' MUST carry one (`unnamedRemoveRefusal` below): absent, it used
	 * to mean "empty the component in every language", which is now the separate
	 * `clear` action.
	 */
	id?: number | string | null;
	/** The new item value: {id, value, lang} for literals, a locator for relations. */
	value: unknown;
	/**
	 * The item's POSITION in the rendered array — a client render index, not an
	 * address the write engine resolves. Read by the lang-sliced 'insert' path
	 * only (getIdFromKey, the shared-id lookup across sibling languages); every
	 * other branch ignores it, which is why a 'remove' carrying a key and no id
	 * is refused rather than silently interpreted.
	 */
	key?: number | null;
}

export interface SaveRequest {
	componentTipo: string;
	sectionTipo: string;
	sectionId: number;
	lang: string;
	changedData: ChangedDataItem[];
	userId: number;
	/**
	 * Dataframe pairing context (PHP rqo source.caller_dataframe): required
	 * when componentTipo is a component_dataframe slot — the save then applies
	 * changes to the CALLER's frame subset only and merges siblings back
	 * (relations/dataframe.ts mergeCallerEntries).
	 */
	callerDataframe?: { main_component_tipo?: string; id_key?: number | string } | null;
	/**
	 * BULK import/propagation context (PHP component_common::set_bulk_process_id +
	 * tm_record::$save_tm — both are globals there, request state here).
	 *
	 * `bulkProcessId` makes this save part of the dd800 run's UNDO LOG
	 * (bulk_capture.ts, WC …-bulk-revert-undo-log): a hidden BEFORE image of the
	 * region it replaces plus its ordinary VISIBLE after-row, both carrying the
	 * run id, for every key it changes (nothing for a save that changes
	 * nothing — a save never births a record, so it never writes a BIRTH marker), and
	 * a target its dataframe cascade wipes gets a role-4 snapshot. That is what
	 * makes a bulk run revertable EXACTLY, as one operation.
	 * `saveTm: false` suppresses the TM row entirely — OUTSIDE a bulk run only.
	 * Under a bulk id it is IGNORED (decision D1): an unrecorded bulk write is
	 * the one write its revert could not undo.
	 * Absent → normal interactive behavior: audited, unattributed.
	 */
	bulkProcessId?: number | null;
	saveTm?: boolean;
	/**
	 * Suppress this record's dd197/dd201 modified-audit stamp for THIS save (PHP
	 * section::$save_modified = false).
	 *
	 * The importer sets it when the CSV itself carries modified_by_user (dd197) /
	 * modified_date (dd201): stamping "now, by the importing user" would overwrite
	 * the very values being imported, one column later in the same row. Any caller
	 * that OWNS the modified metadata it is writing may use it; nobody else should
	 * — an unstamped interactive save is an unauditable one.
	 */
	skipModifiedStamp?: boolean;
	/**
	 * Stamp ONLY this half of the dd197/dd201 pair (an `AUDIT_TIPOS` key), in the
	 * same update as the value: the caller writes the OTHER half itself (the CSV
	 * import's one-sided modified column — the missing half is the importer's,
	 * now). Ignored under `skipModifiedStamp`.
	 */
	modifiedStampOnly?: ModifiedAuditTipo;
	/**
	 * DECLARED ESCAPE for a LANGUAGE MIGRATION IN PROGRESS (DATA-01/DATA-25).
	 *
	 * A non-empty sentence here lets ONE save write a language this installation
	 * does not declare, and is logged with the lang and the component. It exists
	 * because the membership gate below is otherwise unconditional, and a
	 * migration that MOVES data between language codes (a rename, a retired
	 * language being emptied out) must be able to write the code it is moving
	 * off — the very code the install has already stopped declaring.
	 *
	 * NOT A WIRE FIELD: no rqo, no MCP schema and no tool option carries it, so
	 * no remote caller and no agent can reach it. Only an in-repo, server-side
	 * caller that OWNS the migration may set it, and it must say why — the
	 * `reason`-field form of a named exemption (AGENTS.md "never silently narrow
	 * scope"). The other, non-urgent escape is configuration: a language an
	 * install is ADDING belongs in DEDALO_PROJECTS_DEFAULT_LANGS, which is what
	 * the gate reads.
	 */
	langMigrationReason?: string;
	/**
	 * The REQUEST PRINCIPAL, threaded explicitly for the relation-insert
	 * read-grant gate (`relations/save.ts` gate 2). Dispatch and the MCP write
	 * tools hold one and pass it; the door falls back to the request-context ALS
	 * ONLY as the documented backstop for the leaf callers that reach here
	 * without a principal in hand — import_execute / import_csv_execute (dd800
	 * runs under mediaJobs, ALS present), transcription_asr, password_reset,
	 * section_permissions, area_maintenance export_hierarchy, ontology data_io,
	 * component_text_area tag_delete, media companion_writes. Inside gate 2's
	 * scope (a tree-picker caller) an absent actor REFUSES; a write-validation
	 * path never answers "allowed" because it could not see who was asking.
	 */
	principal?: Principal;
	/**
	 * CSV-import APPEND (plan §4): the one `set_data` change is MERGED onto the
	 * stored items instead of replacing them — per the model's `importAppend`
	 * descriptor policy (components/types.ts), in `append_merge.ts`, under this
	 * save's `FOR UPDATE` lock and after the value gates. Stored items are kept
	 * byte-for-byte (never replayed through the set_data re-validation);
	 * relations run the insert law with `existingItems = stored + accepted`.
	 * A `refuse` policy, or any change list other than exactly one `set_data`,
	 * throws `request.invalid_data` before the transaction opens.
	 *
	 * NOT A WIRE FIELD: no rqo, no MCP schema and no tool option carries it —
	 * every door builds its SaveRequest field by field (dd_core_api save never
	 * spreads the wire payload), so no remote caller can reach it. Only the
	 * CSV import executor and tool_import_rdf's executor set it — the census is
	 * a scan in test/unit/save_append_import_native.test.ts (the gate).
	 */
	appendImport?: true | AppendImportOptions;
	/**
	 * This save carries credentials another installation already stored, so a
	 * `component_password` value may be an Argon2id hash at the server's own
	 * parameters, kept verbatim (owner ruling D4). Absent — every other door — a
	 * pre-hashed password is refused: the password policy cannot judge it
	 * (SEC7-064).
	 *
	 * NOT A WIRE FIELD, for the reason `appendImport` states. Only the CSV import
	 * executor sets it — the census is in test/unit/argon2_cost_bound_native.test.ts.
	 */
	importsStoredCredential?: true;
	/**
	 * A TOOL-driven add_new_element (T0-2, owner decision D3 REVISED 2026-11-10):
	 * the access relations/save.ts `toolAddNewElementAccess(principal, tool)`
	 * mints — the SECTION-level create + target_sections membership, no
	 * New-button half. Absent → the USER door rule (the New-button predicate).
	 *
	 * NOT A WIRE FIELD, and unforgeable twice over: every door builds its
	 * SaveRequest field by field (dd_core_api save never spreads the wire
	 * payload), and the value carries a module-private SYMBOL brand that no JSON
	 * payload can produce — applyAddNewElement refuses an unbranded one. Who
	 * mints it is censused (create_door_census_tripwire: tool server code only).
	 */
	toolCreateAccess?: ToolAddNewElementAccess;
	/**
	 * THE FRAME BATCH (owner ruling 2026-12-14 "collapse per field per run") —
	 * a `component_dataframe` slot save for SEVERAL items of ONE main: the
	 * `id_key`s, in order, one per `changedData` entry (each a `set_data`, an
	 * append when `appendImport` is set, else a replace of that item's frames).
	 * `callerDataframe.main_component_tipo` names the main. Each entry is applied
	 * to ITS item's frame subset exactly as a single-pairing save applies it
	 * (filter, merge or replace with that pairing, the insert law per item, the
	 * merge back over the siblings); the slot is written ONCE and the history
	 * records ONE pair — N single saves wrote N whole-main pairs, O(N²) bytes.
	 *
	 * NOT A WIRE FIELD (built field by field by the importers that set it — the
	 * census is test/unit/save_frame_batch_native.test.ts).
	 */
	frameBatch?: readonly number[];
}

/** The object form of `SaveRequest.appendImport`. */
export interface AppendImportOptions {
	/**
	 * Item ids the executor PRE-ALLOCATED, by incoming position, so the
	 * translations of one row share one item id across lang saves. Every other
	 * incoming id is stripped (a file id is never a stored id).
	 */
	preallocatedIds?: readonly (number | undefined)[];
}

export interface SaveResult {
	ok: boolean;
	message: string;
	/** The component's full item array after the save. */
	data?: unknown[];
	/**
	 * Recomputed observer data items whose target IS the saved record (PHP
	 * observers_data) — filled post-commit by the chokepoint's observer ledger
	 * (the receipt); EMPTY when a caller's transaction defers the drain past
	 * this save's return. The dispatch save handler merges them into the
	 * response so the client refreshes info widgets in place.
	 */
	observersData?: unknown[];
	/**
	 * INTERNAL, never on the wire: the relation locators present BEFORE this
	 * save and absent after it (the ONE rule, obligation_ledger.ts
	 * removedLocators). The observer cascade computes its own from the
	 * chokepoint's before-image; this is for the callers that report it. Absent
	 * when the save removed nothing, and for every literal (non-relation) component.
	 */
	removedItems?: unknown[];
	/**
	 * The section_id `add_new_element` created in the TARGET section (WC-081).
	 * Absent on every other action — a save that creates nothing says nothing.
	 * The API door forwards it so the client can open the record it just made
	 * by ADDRESS instead of guessing it from the echoed page.
	 */
	created_section_id?: number;
	/**
	 * INTERNAL, never on the wire (appendImport saves only): incoming FILE item
	 * id (String()-keyed) → the final stored id — the new item's allocated id,
	 * or the existing item's id for a skipped duplicate. The CSV executor
	 * re-pairs dataframe frames (`id_key`) through it.
	 */
	appendedIdMap?: Map<string, unknown>;
	/** INTERNAL, never on the wire: incoming entries skipped as already present. */
	appendSkipped?: number;
	/**
	 * INTERNAL, never on the wire (appendImport saves only): every incoming
	 * item's fate, by incoming position — `added`, or why the merge skipped it
	 * (RCY-052: a batch appender reads per item what its ONE save did).
	 */
	appendVerdicts?: AppendItemVerdict[];
}

/**
 * One incoming item's fate in an append merge: `added` (stored by the save),
 * or the reason the merge skipped it. A constraint refusal is never a verdict:
 * it THROWS, exactly as the save throws it.
 */
export type AppendItemVerdict = 'added' | AppendSkipReason;

/**
 * A write was addressed to a component whose value is DERIVED from a
 * third-party service (WC-2026-08-06-external-write-refusal).
 *
 * SEPARATE CLASS, and a THROW rather than an `ok:false`: the consultation-only
 * guard above answers "this record is read-only for everyone", which the client
 * shows as a message; this answers "there is no place on disk where these bytes
 * could go", which is a contract violation by the caller and must reach the
 * operator's log with the tipo that caused it.
 */
export class ExternalWriteRefused extends DedaloError {
	readonly componentTipo: string;
	readonly sectionTipo: string;
	readonly model: string;

	constructor(fields: { componentTipo: string; sectionTipo: string; model: string; door: string }) {
		// Thin DedaloError family (ERRORS_SPEC §2.1): the fixed code
		// `record.external_write_refused` (caller, 400) is the wire identity; the
		// sentence below stays the LOG message; the tipos ride as coordinates.
		super('record.external_write_refused', {
			message: `${fields.door}: write refused to '${fields.componentTipo}' (${fields.model}) in section '${fields.sectionTipo}' — its value is DERIVED from a third-party service at read time, so the local record has no slot for it and the remote service is never written to`,
			coordinates: {
				tipo: fields.componentTipo,
				section_tipo: fields.sectionTipo,
				model: fields.model,
				door: fields.door,
			},
		});
		this.name = 'ExternalWriteRefused';
		this.componentTipo = fields.componentTipo;
		this.sectionTipo = fields.sectionTipo;
		this.model = fields.model;
	}
}

/**
 * THE WRITE REFUSAL for derived-from-remote components (2026-08-06).
 *
 * The predicate is the descriptor facet `emitHook: 'external'`, not a model
 * name list: a model whose emission is fully owned by the external hook derives
 * its value from a service at read time, and that IS the property that makes it
 * unwritable. A future second derived model is covered the day it declares the
 * hook, with no edit here.
 *
 * DELIBERATE DIVERGENCE FROM v6, ledgered in the WC entry: PHP's
 * `component_external` carried an explicit `# Tool Time machine case` branch
 * that called `parent::set_dato()`, so a TM restore DID write a snapshot of the
 * remote answer into the matrix column. The census that licenses removing it:
 * `matrix_time_machine` holds ZERO rows for any `component_external` tipo, and
 * the one external section (`zenon1`) has zero matrix rows in any table — there
 * is nothing to restore, and restoring would fossilize a stale remote answer
 * into a column the read path never consults.
 */
async function assertNotExternalWrite(componentTipo: string, sectionTipo: string): Promise<void> {
	const model = await getModelByTipo(componentTipo);
	if (model === null) return; // the unknown-tipo answer belongs to the save body
	if (getComponentModel(model)?.emitHook !== 'external') return;
	throw new ExternalWriteRefused({
		componentTipo,
		sectionTipo,
		model,
		door: 'saveComponentData',
	});
}

/**
 * THE LANGUAGES THIS INSTALLATION DECLARES FOR RECORD DATA (DATA-25).
 *
 * THE SET ITSELF LIVES IN `src/config/data_langs.ts` and is built in
 * `src/config/config.ts` (`INSTALLED_DATA_LANGS`), next to the keys it derives
 * from. What matters here is the property the chokepoint below leans on: it is
 * the READ-REACHABLE set — exactly the codes the read fallback chain
 * (`resolve/component_data.ts`) can resolve, namely
 * `DEDALO_PROJECTS_DEFAULT_LANGS` ∪ {`DEDALO_DATA_LANG_DEFAULT`} ∪ {`lg-nolan`}
 * ∪ the equivalence closure of those. A slice written under any other code is a
 * slice no read ever reaches through a language the install offers — ok:true,
 * and the bytes are gone.
 *
 * `DEDALO_DATA_LANG` IS NOT A MEMBER, and that is deliberate (2026-08-27): it is
 * the menu's current data language, not a read-chain candidate. Seeding it here
 * to keep the engine's own default write working bought a write language no read
 * reaches — the same silent loss through the other door. The outage it was
 * seeded against is closed where it belongs instead: `config.menu.dataLang` is
 * resolved AGAINST this set at boot (`resolveCurrentDataLang`), and
 * `currentDataLang()` falls back to `DEDALO_DATA_LANG_DEFAULT` outside any
 * request scope. So every language the engine can choose on its own behalf is
 * already a member, and no write of its own is ever refused.
 *
 * The set is a constant of the PROCESS (`config` is boot-frozen), never request
 * state. It is NOT the per-request write language — that is `currentDataLang()`,
 * threaded by each door; this only answers "does the install know this code at
 * all". The two accessors below are that question and its answer, kept here
 * because the refusal message is the one place an operator is shown the set.
 */

/** Does this installation declare `lang` as a data language? (see INSTALLED_DATA_LANGS) */
export function isInstalledDataLang(lang: string): boolean {
	return INSTALLED_DATA_LANGS.has(lang);
}

/**
 * REFUSE a data language this installation does not declare — THE membership
 * rule for a data language a CALLER names (review MED-3): `change_lang`'s
 * `dedalo_data_lang` (a session data language no read reaches is refused at the
 * door that stores it) and tool_identify's `cluster` `lang` (named or the
 * request's own) both call it, so the two can never disagree. Answers `lang`.
 * `field` names the option in the public sentence.
 */
export function assertInstalledDataLang(lang: string, field: string): string {
	if (isInstalledDataLang(lang)) return lang;
	throw new DedaloError('request.invalid_options', {
		message: `${field} '${lang}' is not a data language this installation declares`,
		publicMessage: `${field} '${lang}' is not a data language of this installation`,
		coordinates: { lang },
	});
}

/** The declared data languages, for a caller that must SHOW the operator the set. */
export function installedDataLangs(): readonly string[] {
	return [...INSTALLED_DATA_LANGS];
}

/**
 * Does the STORED component ALREADY carry an item in `request.lang`?
 *
 * THE DISTINCTION THE LAW TURNS ON (P0-7 review). The membership rule governs an
 * OPERATOR-CHOSEN write language — the language a save DECLARES its bytes to be
 * in. Several doors choose nothing: they forward the lang of a slice they just
 * READ, in order to write it back. `tool_update_cache`'s regenerate re-saves
 * each stored lang group; `component_text_area`'s tag_delete removes a tag from
 * the exact stored slice it was found in; `tool_tc` rewrites the time codes of
 * the component being edited. For those, a membership refusal refuses a re-save
 * of bytes ALREADY IN THE CORPUS — ordinary maintenance of a record whose
 * language the install has since stopped declaring, broken by the guard.
 *
 * So the ROUND TRIP is let through, and it is VERIFIED rather than declared: the
 * engine reads the slice its own write is about to land on and admits the
 * language only because the stored bytes already carry it. No caller can claim
 * it.
 *
 * WHAT THE ALLOWANCE ACTUALLY IS, stated plainly because an earlier version of
 * this comment overstated it: it is PER LANG SLICE, not per bytes. The question
 * asked is "does this component of this record already hold an item in this
 * language" — nothing compares the incoming values with the stored ones. Once a
 * slice exists in an undeclared language, ARBITRARY NEW CONTENT may be written
 * into THAT slice of THAT component: a `set_data` replacing it wholesale is
 * admitted, and so is content the record never held. What the allowance can
 * never do is CREATE a slice in a language the component does not already carry
 * — no new unreachable language appears, on this component or any other (the
 * question is asked per component tipo, not per record), which is the property
 * the law protects.
 *
 * Runs on the undeclared path ONLY: one unlocked read, asking a question about
 * stored state rather than writing. Under an ambient caller transaction it runs
 * on that connection and therefore sees the caller's uncommitted rows — correct
 * for the question, since those bytes are the ones the write will land on.
 */
async function storedSliceCarriesLang(request: SaveRequest): Promise<boolean> {
	// The search_* preset door addresses no row (section_id → NaN there).
	if (!Number.isFinite(Number(request.sectionId))) return false;
	const model = await getModelByTipo(request.componentTipo);
	if (model === null) return false;
	const column = getColumnNameByModel(model);
	if (column === null || !MATRIX_JSONB_COLUMNS.includes(column as MatrixJsonbColumn)) return false;
	const table = await getMatrixTableFromTipo(request.sectionTipo);
	if (table === null) return false;
	// The writer's own idiom (the FOR UPDATE read in applySaveComponentData),
	// minus the lock. The tipo rides as a BOUND parameter — cast to text so the
	// `->` operator resolves (jsonb->text vs jsonb->int is otherwise ambiguous).
	const rows = (await sql.unsafe(
		`SELECT "${column}"->($3::text) AS items FROM "${table}"
		 WHERE section_tipo = $1 AND section_id = $2`,
		[request.sectionTipo, request.sectionId, request.componentTipo],
	)) as { items: unknown }[];
	const items = rows[0]?.items;
	if (!Array.isArray(items)) return false;
	return items.some(
		(item) =>
			item !== null &&
			typeof item === 'object' &&
			(item as { lang?: unknown }).lang === request.lang,
	);
}

/**
 * THE LAW OF THIS DOOR: a write through `saveComponentData` may only name a
 * language this installation declares, or one the stored slice it is re-saving
 * already carries (DATA-01/DATA-23/DATA-24/DATA-25 — P0-7).
 *
 * ITS REAL SCOPE, because "THE ONE LAW" (an earlier version of this line) was
 * not true: it governs this chokepoint, which is every SAVE door — the client
 * API, the MCP tools, the agent change-plan, every import — and nothing else.
 * The two Time Machine write doors (`tool_time_machine` `apply_value` and
 * `bulk_revert_process`) deliberately bypass this function and write matrix data
 * directly (`restore_common.ts`: only the direct path can thread a bulk id and
 * replay a snapshot without the save pipeline's defaults firing), so a restore
 * can still land ANY language the audit row holds — including one this install
 * has stopped declaring. That is coherent with the round-trip allowance below
 * (a restore re-writes bytes the corpus already held) and it is NOT gated here;
 * naming it is the difference between a scope and a claim.
 *
 * A THROW, not an `ok:false` (contrast `ontologyTldRefusal`): every bulk door
 * folds an `ok:false` into a per-field "IGNORED" line and keeps going, which
 * would turn a whole run in a phantom language into a report nobody reads. The
 * caller's lang is stamped verbatim onto every stored item, so a wrong one is a
 * contract violation that must stop the write and reach the operator's log with
 * the code that caused it. Note what this costs the caller: it is the ONE save
 * refusal that throws where the others return `ok:false`.
 *
 * THREE WAYS THROUGH, in cost order: the declared set (one Set lookup on
 * boot-frozen config — the path every ordinary write takes), the verified round
 * trip (one unlocked read, see above), and the caller's declared migration
 * escape.
 *
 * WHERE THEY RUN, exactly: before THIS function opens its transaction. On the
 * interactive path that means no transaction exists at all — nothing to roll
 * back, no row to lock, and the refusal is observable while another connection
 * still holds the record's lock, which is how the gate tells a pre-flight
 * refusal from a rollback. A caller that ALREADY holds a transaction (the
 * per-record wrap in `import_execute`, the per-row wrap in
 * `import_csv_execute`) is a different story: `withTransaction` joins an ambient
 * transaction, so the checks run inside the caller's, and a refusal rolls back
 * whatever that record's transaction had written so far. That is the intended
 * behavior for a row-scoped import transaction — but it is not "before the
 * transaction opens", and the pre-flight gate measures the interactive path.
 */
async function assertInstalledWriteLang(request: SaveRequest): Promise<void> {
	if (INSTALLED_DATA_LANGS.has(request.lang)) return;
	// Bytes already in the corpus, being written back — not an operator's choice.
	if (await storedSliceCarriesLang(request)) return;
	const reason = (request.langMigrationReason ?? '').trim();
	if (reason !== '') {
		// The escape is LOUD by design: an undeclared language reaching storage is
		// an event, even when it was asked for.
		console.warn(
			`[save_component] language migration escape: writing undeclared lang '${request.lang}' ` +
				`to ${request.sectionTipo}/${request.sectionId} ${request.componentTipo} — ${reason}`,
		);
		return;
	}
	throw new DedaloError('record.lang_not_installed', {
		message:
			`save refused: lang '${request.lang}' is not one this installation declares ` +
			`(${installedDataLangs().join(', ')})`,
		details: { lang: request.lang },
		coordinates: {
			section_tipo: request.sectionTipo,
			section_id: request.sectionId,
			tipo: request.componentTipo,
			lang: request.lang,
		},
	});
}

/**
 * THE ONT-TLD WRITE REFUSAL (`ontology7`).
 *
 * A record of an ontology node section `<tld>0` parses into node tipo
 * `<tld><section_id>`, so its `ontology7` can only ever be `<tld>`. The value is
 * DERIVED from the section, never typed. Two ways a write can break that, both
 * of which lose the record:
 *   - a DIFFERENT tld — the record parses into another namespace entirely
 *     (ontology_state's `foreign` drift);
 *   - an EMPTY value — parseSectionRecordToOntologyNode returns null, no
 *     dd_ontology row is written, and the record vanishes from the ontology
 *     tree with no error anywhere.
 *
 * `ok:false`, not a throw (contrast ExternalWriteRefused above): a caller that
 * sends the wrong tld — an import file, an API client, a bulk edit — has made a
 * fixable data mistake and deserves an actionable 400 naming the right value,
 * not a 500. The edit form additionally renders the component read-only
 * (permissions.ts forces level 1), so the interactive door can barely reach
 * here; this is the belt for every other door.
 *
 * ALLOWLIST, NOT A BLOCKLIST — and the reason is a bug this guard shipped with.
 * The first version inspected the incoming value and refused what LOOKED wrong,
 * wrapping a non-array `set_data` value into `[value]` before checking it. The
 * executor does the opposite: `set_data` coerces a non-array to `[]`
 * (applySaveComponentData below). So `{action:'set_data', value:{…value:'actv'}}`
 * — a bare object carrying the CORRECT tld — passed the guard and then CLEARED
 * the component, losing the record in exactly the way ONT-TLD exists to prevent.
 * A guard that models the write differently from the writer is not a guard.
 *
 * So: permit ONE shape, the only one whose result is verifiable without
 * re-implementing the executor — a `set_data` carrying a non-empty ARRAY whose
 * every item's value is the required tld. Refuse everything else by shape,
 * naming the shape rather than a value that may never be stored. Fail-closed
 * costs nothing here: the field is derived, so no door has a legitimate reason
 * to send anything else, and every import door already sends exactly this shape
 * (import_execute.ts, import_csv_execute.ts).
 *
 * Returns the refusal message, or null when the write is allowed. Pure — the
 * answer depends only on the section tipo and the incoming values, which is why
 * the caller runs it BEFORE opening the transaction.
 */
export function ontologyTldRefusal(request: SaveRequest): string | null {
	if (request.componentTipo !== ONTOLOGY_TLD) return null;
	const required = requiredOntologyTld(request.sectionTipo);
	if (required === null) return null; // not a governed section (localontology0, ontology35, …)

	const refuse = (received: string): string =>
		`${ONTOLOGY_TLD} must be "${required}" in section '${request.sectionTipo}' — it is derived from the section, not typed (ONT-TLD); received ${received}`;

	for (const change of request.changedData) {
		// Only a whole-value replace can be checked against a derived value: an
		// update/insert/remove is a delta against stored items this function
		// deliberately does not read (it runs before the row is locked).
		if (change.action !== 'set_data') {
			return refuse(`action '${String(change.action)}' (only a full set_data replace is allowed)`);
		}
		// THE SHAPE, before the value: a non-array reaches the executor as `[]`.
		if (!Array.isArray(change.value)) {
			return refuse(
				change.value === null || change.value === undefined
					? 'an empty value'
					: 'a non-array set_data value (the write engine stores that as an empty component)',
			);
		}
		const items = change.value as unknown[];
		// A bulk replace with nothing in it clears the component just as surely.
		if (items.length === 0) return refuse('an empty value');
		for (const item of items) {
			// A stored literal item is an OBJECT carrying `value`. A bare scalar is
			// not the stored shape, so it is refused as a shape too.
			if (item === null || typeof item !== 'object') {
				return refuse('a non-object item (a stored literal is {id, lang, value})');
			}
			const raw = (item as { value?: unknown }).value;
			const value = raw === null || raw === undefined ? '' : String(raw);
			if (value !== required) {
				return refuse(value === '' ? 'an empty value' : `"${value}"`);
			}
		}
	}
	return null;
}

/**
 * THE REMOVE SENTINEL (DATA-06, 2026-08-30 — closes the P0-8 audit row).
 *
 * A `remove` that names no item id used to CLEAR THE COMPONENT IN EVERY
 * LANGUAGE and answer ok:true. One branch below it, a remove naming an id that
 * is not stored fails the whole save. That asymmetry was the defect: naming the
 * wrong item was refused, naming NO item destroyed everything and reported
 * success. The null id is not a caller saying "all" — it is every caller's
 * UNKNOWN-ID SENTINEL. What it cost, in the tree AS FOUND on 2026-08-30 (the
 * client sites are being ported to `clear` in the same audit batch):
 *   - `component_number` render_edit remove_handler passes `current_value?.id`,
 *     and its own renderer writes `id: item.id || null`, so an unsaved slot
 *     (and a stored id of 0) sent id:null — one row's delete button, and every
 *     number in the component was gone;
 *   - `component_input_text` / `component_email` `_do_remove` sent
 *     `{id, key}` with a null id for an unsaved row — a KEY, which addresses a
 *     position and which no branch of this engine resolves;
 *   - `component_filter_records` build_changed_data_item left `entry_id`
 *     null whenever the tipo was not in the entries it was handed — clearing one
 *     section's record filter dropped the user's filters for ALL sections,
 *     which WIDENS what that account can read;
 *   - the MCP door (`dedalo_save_component`) took an OPTIONAL `item_id` that
 *     mapped straight onto id:null, so an agent asked to "remove the English
 *     title" wiped every other language and was told it succeeded.
 *
 * So: a remove NAMES the item it removes, and emptying the component is the
 * separate, explicit `clear` action (applySaveComponentData below). Refused
 * before the transaction opens — the answer depends only on the incoming
 * changes, so there is nothing to roll back and no row to lock.
 *
 * Divergence from the PHP oracle, deliberately:
 * `engineering/wire_contract/WC-2026-08-30-remove-requires-item-id.md`.
 *
 * Returns the refusal message, or null when every remove names an id. Pure —
 * shared with the TEMPORAL door (./temporal.ts), which must refuse the same
 * shape or an in-memory instance would answer where the persisted one refuses.
 */
/**
 * THE THREE SPELLINGS OF "NO ID": null, undefined, and the empty string.
 * `JSON.stringify` DROPS an undefined id, and the client's `item.id || null` idiom
 * turns '' into null too — they all arrive here meaning "no id", and each one meant
 * one row somebody tried to delete.
 *
 * A VALUE test, never a falsiness test: `0` and `'0'` are real, deletable ids, and
 * eating them would turn this refusal into its own kind of data loss. The client
 * mirrors this exact set in `is_unresolved_id` (component_common.js); the two are
 * bonded by test/unit/remove_sentinel_native.test.ts.
 */
function namesNoItem(id: number | string | null | undefined): boolean {
	return id === null || id === undefined || id === '';
}

/**
 * A `key` names a POSITION in the rendered array, not an item — so a remove that
 * named one is the near-miss worth calling out, rather than letting the caller go
 * on believing a key is an address.
 */
function positionalNote(key: number | string | null | undefined): string {
	if (key === null || key === undefined) return '';
	return ` (this change named key ${key}, which addresses a POSITION in the rendered array, not an item)`;
}

export function unnamedRemoveRefusal(changedData: readonly ChangedDataItem[]): string | null {
	const unnamed = changedData.find(
		(change) => change.action === 'remove' && namesNoItem(change.id),
	);
	if (unnamed === undefined) return null;
	return (
		"a 'remove' must name the item id it removes" +
		`${positionalNote(unnamed.key)}; to empty the component in every language send {action:'clear'} instead`
	);
}

/**
 * The lang-slice gate lives with the component-model facets
 * (components/registry.ts `isLangSlicedModel`); re-exported here for the
 * temporal door and the tools that import it from the save path.
 */
export { isLangSlicedModel };

/*
 * MONOVALUE models — data is an array but only element 0 is ever read (PHP
 * component_common::$components_monovalue). THE law is the `monovalue`
 * descriptor facet, read through registry.ts isMonovalueModel (imported
 * above); this file used to carry a verbatim copy of the PHP list, and the
 * propagate tool a second one (DATA-14). PHP consults the registry on the
 * INSERT branch ("For monovalue components, replace the existing value instead
 * of appending", :4128-4131) — mirrored in the insert branch below; the
 * UPDATE branch (applyUpdate `monovalue`) is the deliberate TS extension
 * (WC-2026-08-08) that closes PHP's append-and-warn fallback (:4209-4213).
 */

/**
 * An id-less update of a lang slice: appended — or, for a MONOVALUE ITEM LANE,
 * the slice's one item REPLACED (the WC-2026-08-08 monovalue law, PER LANE: a
 * translatable media key holds one item per language). A lang-sliced CLASS
 * (translatable literals) keeps the PHP append.
 */
function slicedAppend(
	slice: readonly Record<string, unknown>[],
	value: unknown,
	monovalue: boolean,
	inheritId: (id: unknown) => void,
): unknown[] {
	if (!monovalue || slice.length !== 1) return [...slice, value];
	inheritId((slice[0] as { id?: unknown }).id ?? null);
	return [value];
}

/** COMP-02: numeric-string ids normalize to int, else strict matching
 * appends duplicates instead of updating. */
export function normalizeItemId(id: unknown): unknown {
	return typeof id === 'string' && /^\d+$/.test(id) ? Number.parseInt(id, 10) : id;
}

/** The stored items of each language, in stored order, without `skipLangs`. */
function itemsByLang(
	items: readonly unknown[],
	skipLangs: readonly string[],
): Map<string, { id?: unknown }[]> {
	const grouped = new Map<string, { id?: unknown }[]>();
	for (const item of items) {
		if (item === null || typeof item !== 'object') continue;
		const itemLang = (item as { lang?: string }).lang ?? null;
		if (itemLang === null || skipLangs.includes(itemLang)) continue;
		const group = grouped.get(itemLang);
		if (group === undefined) grouped.set(itemLang, [item as { id?: unknown }]);
		else group.push(item as { id?: unknown });
	}
	return grouped;
}

/** An item id as a positive integer (a number, or the text of one), else null. */
function positiveItemId(id: unknown): number | null {
	const numeric = typeof id === 'number' ? id : typeof id === 'string' ? Number(id) : Number.NaN;
	return Number.isFinite(numeric) && Math.trunc(numeric) > 0 ? Math.trunc(numeric) : null;
}

/**
 * The shared item id of EVERY array position, read off the sibling languages in
 * one pass (PHP component_common::get_id_from_key :1432-1486): the full stored
 * array is grouped by lang (without `skipLangs`, i.e. the language being
 * written) and a position takes the first valid positive numeric id the groups
 * hold there. Null when nothing resolves (a fresh id is minted). An append asks
 * once per new value, so a scan per question was new × stored (RDA-864).
 */
function siblingIdsByPosition(
	items: readonly unknown[],
	skipLangs: readonly string[],
): (position: number) => number | null {
	const ids = new Map<number, number>();
	for (const entries of itemsByLang(items, skipLangs).values()) {
		for (const [position, entry] of entries.entries()) {
			const id = positiveItemId(entry.id);
			if (id !== null && !ids.has(position)) ids.set(position, id);
		}
	}
	return (position) => ids.get(position) ?? null;
}

/**
 * Apply one 'update' change to the item array (PHP update_data_value 'update',
 * class.component_common.php:4152-4223): replace the FIRST item whose id
 * matches (PHP breaks after the first hit — translated items share ids by
 * design, so replacing every match destroys the sibling languages);
 * id-less/no-match appends (PHP fallback) — EXCEPT for a populated monovalue
 * model, which replaces (the `monovalue` descriptor facet, isMonovalueModel).
 *
 * `sliceLang` non-null = the PHP lang-slice semantics for translation-
 * supporting literal components (supports_translation && !is_relation):
 * the change applies to the CURRENT-LANG slice only, an id-less change with a
 * `key` resolves the shared id from the sibling languages (get_id_from_key),
 * and the write merges [other-lang items..., new slice...] — set_data_lang's
 * persisted shape (:1052-1128), with the slice lang re-stamped on a CLONE of
 * every slice item, so the same object reference is never stored at two array
 * positions.
 */
/**
 * The value fields of the models that declare no emptiness rule: `[{"number":5}]` in a
 * number and `[{"value":"1990"}]` in a date were stored as items that say nothing (RDA-899).
 */
const UNSLICED_VALUE_FIELDS: ReadonlyMap<string, readonly string[]> = new Map<
	string,
	readonly string[]
>([
	['component_number', ['value']],
	['component_date', DATE_ITEM_FIELDS],
]);

/** "Does this item hold its content in no field `model` stores?", or null for a model that has no such law. */
function fieldlessTestOf(model: string): ((item: unknown) => boolean) | null {
	if (isLangSlicedModel(model)) {
		const rule = dataItemEmptinessOf(model);
		return (item) => isFieldlessValueItem(rule, item);
	}
	const fields = UNSLICED_VALUE_FIELDS.get(model);
	return fields === undefined ? null : (item) => holdsNoneOf(fields, item);
}

/**
 * THE NO-FIELD REFUSAL (B3 review M2, owner ruling 2026-11-21): a value-carrying
 * change to a literal whose item holds its content in NONE of the model's value
 * fields (fieldlessTestOf) is refused, never collapsed or stored as an item that
 * says nothing.
 */
function fieldlessValueRefusal(
	model: string | null,
	changedData: readonly ChangedDataItem[],
): string | null {
	const isFieldless = model === null ? null : fieldlessTestOf(model);
	if (isFieldless === null) return null;
	for (const [index, change] of changedData.entries()) {
		const position = itemsOfChange(change).findIndex(isFieldless);
		if (position !== -1) {
			return `changed_data[${index}] (${change.action}) item ${position}: holds no field ${model} stores its value in`;
		}
	}
	return null;
}

/**
 * THE ID-LESS UPDATE THAT NAMES A STORED ITEM (item-id law, RCX-155 follow-up):
 * an `update` with no target id whose VALUE carries the id of an item already
 * stored in `candidates` addresses that item.
 */
function storedIdNamedByValue(change: ChangedDataItem, candidates: readonly unknown[]): unknown {
	const named = plainItemId(change.value);
	if (named === null || named === '') return null;
	return candidates.some((item) => plainItemId(item) === named) ? named : null;
}

/** The normalized `id` of a plain (non-array) object item; null for anything else. */
function plainItemId(item: unknown): unknown {
	if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
	return normalizeItemId((item as { id?: unknown }).id ?? null);
}

export function applyUpdate(
	items: unknown[],
	change: ChangedDataItem,
	sliceLang: string | null,
	monovalue = false,
	itemLane = false,
): unknown[] {
	let targetId: unknown = normalizeItemId(change.id ?? null);

	// PHP :4190-4193 (see also :4176-4178): the replacement value inherits the
	// matched/resolved id when it arrives without one. The client toggle sends
	// the bare datalist value (no id); dropping the id here would leave an
	// id-less item, so the NEXT update sends id:null and appends instead of
	// replacing — the array grows on every save (the component_publication
	// value-doubling bug).
	const inheritId = (id: unknown): void => {
		const value = change.value;
		if (
			value !== null &&
			typeof value === 'object' &&
			((value as { id?: unknown }).id === undefined ||
				(value as { id?: unknown }).id === null ||
				(value as { id?: unknown }).id === '')
		) {
			(value as { id?: unknown }).id = id;
		}
	};

	if (sliceLang === null) {
		// Non-sliced (relations & non-translatable classes): positional replace
		// on the full array, first-match stop.
		if (targetId === null) targetId = storedIdNamedByValue(change, items);
		if (targetId === null) {
			// MONOVALUE law (DELIBERATE PHP DIVERGENCE, WC-2026-08-08; the law is
			// the `monovalue` descriptor facet, isMonovalueModel):
			// only element 0 is ever read, so an id-less update of an
			// already-populated single-value component REPLACES it. PHP appends
			// and warns instead, which grows the array on every save: the map
			// reloads at the stale first position and the record publishes two
			// points. Narrow by construction — exactly one stored object item, so
			// it cannot touch a multi-value model, an empty array (the first save
			// must still create the item), or dirty legacy data.
			if (monovalue && items.length === 1 && items[0] !== null && typeof items[0] === 'object') {
				inheritId((items[0] as { id?: unknown }).id ?? null);
				return [change.value];
			}
			return [...items, change.value];
		}
		const updated = [...items];
		for (let index = 0; index < updated.length; index++) {
			const itemId = (updated[index] as { id?: number | string } | null)?.id;
			if (normalizeItemId(itemId) === targetId) {
				inheritId(itemId);
				updated[index] = change.value;
				return updated;
			}
		}
		return [...items, change.value];
	}

	// Lang-sliced path. get_data_lang (:1297-1332): the current-lang slice —
	// only objects carrying the slice lang. set_data_lang (:1093-1118) DROPS
	// non-objects and lang-orphan items from the merged result (PHP logs and
	// skips them), so they are not kept aside either.
	const slice: Record<string, unknown>[] = [];
	const otherLangs: unknown[] = [];
	for (const item of items) {
		if (item === null || typeof item !== 'object') continue;
		const itemLang = (item as { lang?: string }).lang;
		if (itemLang === sliceLang) {
			slice.push(item as Record<string, unknown>);
		} else if (isOtherLangItem(item, sliceLang)) {
			otherLangs.push(item);
		}
	}

	// PHP :4169-4180: id-less update with a key position resolves the shared id
	// from the sibling languages, so a first translation reuses the existing id
	// instead of minting a fresh one. A TRANSLATION rule: never on an ITEM lane
	// (item_lanes.ts — a media item's id is its own, unique across languages;
	// inheriting a sibling's put two languages under one id).
	if (!itemLane && targetId === null && change.key !== undefined && change.key !== null) {
		const resolved = siblingIdsByPosition(items, [sliceLang])(Number(change.key));
		if (resolved !== null) {
			targetId = resolved;
			inheritId(resolved);
		}
	}

	if (targetId === null) targetId = storedIdNamedByValue(change, slice);
	let newSlice: unknown[];
	if (targetId === null) {
		newSlice = slicedAppend(slice, change.value, monovalue && itemLane, inheritId);
	} else {
		let matched = false;
		newSlice = slice.map((item) => {
			if (!matched && normalizeItemId(item.id) === targetId) {
				matched = true;
				inheritId(item.id);
				return change.value;
			}
			return item;
		});
		if (!matched) {
			newSlice.push(change.value);
		}
	}

	// set_data_lang: every slice item is persisted as a CLONE stamped with the
	// slice lang (PHP clones to avoid side effects and force-corrects a
	// mismatched/missing lang), appended after the untouched other-lang items.
	const stamped = newSlice.map((item) =>
		item !== null && typeof item === 'object'
			? { ...(item as Record<string, unknown>), lang: sliceLang }
			: item,
	);
	return [...otherLangs, ...stamped];
}

/**
 * The security-cache clear a successful save owes (see the caller): queued on
 * the deferred lane under an ambient transaction, inline without one. ONLY for
 * a write that CAN touch a security cache (dd234 / dd128 —
 * permissions.ts writeTouchesSecurityCaches): every other save queued a no-op
 * closure, one per row of a bulk transaction (RCY-236).
 */
async function queueSecurityCacheClear(request: SaveRequest): Promise<void> {
	const { clearSecurityCachesForWrite, writeTouchesSecurityCaches } = await import(
		'../../security/permissions.ts'
	);
	if (!writeTouchesSecurityCaches(request.sectionTipo)) return;
	// The DATA tipo (alias hop applied) — grant/profile caches key on the
	// real component the write landed on.
	const invalidate = (): void =>
		clearSecurityCachesForWrite(
			request.sectionTipo,
			request.componentTipo,
			Number(request.sectionId),
		);
	// "Post-commit" is only true when this door OWNS the transaction. Under an
	// ambient caller transaction (the import doors' per-record/per-row wrap)
	// the line above returns with the transaction still OPEN, and clearing a
	// shared cache there re-opens the S1-14 window: a concurrent request
	// repopulates it from the state committed so far — which does NOT include
	// this write — and the entry is stale from the moment the caller commits.
	// `deferPostTransaction` is the house lane for exactly this (idempotent
	// cache clears, replayed after the transaction settles, on rollback too);
	// it returns false when there is no ambient transaction, which is the
	// interactive path, and then the clear runs inline exactly as before.
	if (!deferPostTransaction(invalidate)) invalidate();
}

/**
 * Save component data changes. AUTHORIZATION is the caller's responsibility —
 * dispatch enforces both the permission level (>= 2 on the component) AND the
 * per-record projects scope (isRecordInScope) with the request principal before
 * calling here. This function authorizes nothing about the record it writes; it
 * judges only what a VALUE adds beyond it — a relation's target (the insert
 * door), a parent link's new node (relations/parent_link_rule.ts, RCD-21).
 *
 * TRANSACTIONAL (S1-02 / DEC-01): the whole change application runs in ONE
 * transaction, so the FOR UPDATE row lock holds to COMMIT and the data write +
 * TM audit row are atomic — a deliberate break with the PHP oracle's
 * last-writer-wins window (DECISIONS.md DEC-01: recommendation (b)). A REFUSED
 * save (ok:false) leaves NO TRACE: everything it wrote before refusing — the
 * create-on-first-save record and its counter move, the NEW activity row, TM
 * rows, item-id absorption — is rolled back when this door owns the
 * transaction (runSaveAtomically; under a caller's transaction the caller
 * owns that choice). A THROWN error rolls back as always. The wire answer is
 * unchanged.
 */
export async function saveComponentData(givenRequest: SaveRequest): Promise<SaveResult> {
	// THE COPY-ON-WRITE LAW (RCX-026, section_record/owned_value.ts): the engine
	// below stamps item ids, langs and date `time`s IN PLACE, and a bulk door hands
	// the SAME value object to every record's save. Everything below works on the
	// door's own deep copy; the caller's values are never written.
	const request = ownedSaveRequest(givenRequest);
	// Consultation-only sections (Activity dd542, Time Machine dd15, …) are
	// read-only for EVERY save door — the client API save handler already denies
	// with a 403 (PHP dd_core_api:1330 "Illegal save to activity"); this is the
	// belt for the MCP tools, the agent change-plan, and any future caller that
	// reaches the write engine directly. Guarded on a real (finite) record id so
	// the search_* preset path (section_id → NaN here) is left to its own flow.
	if (isConsultationOnlySection(request.sectionTipo) && Number.isFinite(request.sectionId)) {
		return {
			ok: false,
			message: `Illegal save to read-only section '${request.sectionTipo}'`,
			data: [],
		};
	}
	// component_alias (WC-020): a save addressed to an ALIAS writes the
	// TARGET's data — the column key, item-id counters, TM audit,
	// relation_search index and the row serialization all derive from the data
	// tipo, so alias-door and direct-door edits share ONE identity (stored
	// data never contains the alias tipo; item ids stay unique across doors
	// and engines). The wire keeps the alias (the dispatch handler logs and
	// echoes the rqo's tipo).
	const effectiveRequest = await dataTipoRequest(request);
	const dataTipo = effectiveRequest.componentTipo;
	// THE WRITE LANGUAGE (P0-7): the caller's lang is stamped verbatim onto every
	// stored item, so it is checked against the install's declared data languages
	// before anything is written. AFTER the alias hop and on the effective
	// request, so the round-trip read below inspects the slice the write will
	// actually land on (stored data never carries the alias tipo); still BEFORE
	// the transaction — nothing to roll back, no row to lock. The ordinary write
	// pays one Set lookup on boot-frozen config, which is what lets this sit on
	// the hottest write path in the engine.
	await assertInstalledWriteLang(effectiveRequest);
	// Derived-from-remote components are refused BEFORE the transaction opens:
	// the answer is a property of the ontology, identical for every request, so
	// there is nothing to roll back and no row to lock (see assertNotExternalWrite).
	// After the alias hop, so an alias door onto an external tipo is refused too.
	await assertNotExternalWrite(effectiveRequest.componentTipo, effectiveRequest.sectionTipo);
	// THE SECTION-MEMBERSHIP LAW (stored_members.ts; RCD-50 sibling,
	// WC-2026-11-28-save-section-membership): a tipo the record's section does not
	// store is data of nothing — a foreign key no form, list or diffusion reads —
	// and no LEVEL can refuse it (a global admin holds 3 on every tipo). Same
	// pre-transaction reasoning: a property of the ontology. The alias door is a
	// member when the ALIAS is (its data tipo lands wherever the target lives).
	await assertSectionStoresTipo(
		effectiveRequest.sectionTipo,
		[request.componentTipo, dataTipo],
		effectiveRequest.sectionId,
	);
	// ONT-TLD, same pre-transaction reasoning: the required value is a property of
	// the section, so nothing to roll back and no row to lock.
	const tldRefusal = ontologyTldRefusal(effectiveRequest);
	if (tldRefusal !== null) {
		return { ok: false, message: tldRefusal, data: [] };
	}
	// component_relation_children OWNS NO DATA (descriptor `derived`, RELATIONS_SPEC
	// §6.3): a save on it is a set of saves of each CHILD's component_relation_parent
	// (relations/children_write.ts — its own transaction, node lock, per-child
	// authorization; WC-2026-10-02-relation-children-write-through). It used to fall
	// through to the generic engine below, which stored the locators under the
	// children tipo — bytes no read consults — and answered ok while no child
	// changed. BEFORE the remove sentinel: a child is removed BY LOCATOR (computed
	// children carry no item id). The append backstop still runs first — the
	// model's policy refuses an append import.
	// Dynamic import: CYCLE-BREAKING at this chokepoint (CONVENTIONS §2 rationale 1)
	// — the write-through's nested child saves call back into saveComponentData.
	const dataModel = await getModelByTipo(effectiveRequest.componentTipo);
	if (dataModel === 'component_relation_children') {
		await assertAppendImportRequest(effectiveRequest, APPEND_BACKSTOP_PORTS);
		const { saveRelationChildren } = await import('../../relations/children_write.ts');
		return saveRelationChildren(effectiveRequest);
	}

	// THE REMOVE SENTINEL (see unnamedRemoveRefusal above). Same pre-transaction
	// reasoning: the answer is a property of the incoming changes alone.
	// A THROW, not `ok:false`: the dispatch save handler wraps an ok:false in
	// `record.save_failed` (internal/500, disclosure `operator`), so the reason
	// would never reach the curator whose delete button did nothing — and this
	// refusal is only useful if the actor is told what to send instead.
	const removeRefusal = unnamedRemoveRefusal(effectiveRequest.changedData);
	if (removeRefusal !== null) {
		throw new DedaloError('record.remove_without_id', {
			message: `saveComponentData: ${removeRefusal}`,
			publicMessage: removeRefusal,
			coordinates: {
				section_tipo: effectiveRequest.sectionTipo,
				section_id: effectiveRequest.sectionId,
				tipo: effectiveRequest.componentTipo,
			},
		});
	}

	// THE VALUE-SHAPE LAW (value_shape.ts;
	// WC-2026-10-03-save-refuses-malformed-value-shape): a value the model's
	// column does not store — a bare scalar, a null item, a non-array set_data,
	// a string number — is refused here, not stored. Same pre-transaction reasoning: the answer is a property of the
	// model and the incoming changes alone. BEFORE the value gates
	// (applyWriteValueGates), which assume the item shape.
	const shapeRefusal = valueShapeRefusal(
		dataModel === null ? null : getColumnNameByModel(dataModel),
		effectiveRequest.changedData,
	);
	if (shapeRefusal !== null) {
		throw new DedaloError('request.invalid_data', {
			message: `saveComponentData: malformed value for ${dataModel ?? 'unknown model'} '${effectiveRequest.componentTipo}' — ${shapeRefusal}`,
			coordinates: {
				tipo: effectiveRequest.componentTipo,
				model: dataModel ?? 'unknown',
				section_tipo: effectiveRequest.sectionTipo,
				section_id: effectiveRequest.sectionId,
			},
		});
	}

	// THE ITEM-ID LAW, leg A (item_id_law.ts; RCX-155): an id the caller names in a
	// value is a positive integer within ITEM_ID_MAX, or absent — the engine mints
	// it. Same pre-transaction reasoning: a property of the incoming changes alone.
	assertClientItemIds(effectiveRequest, dataModel);

	// THE NO-FIELD REFUSAL (fieldlessValueRefusal above; B3 review M2). Same
	// pre-transaction reasoning, AFTER the shape law (items are objects by then):
	// nothing written, no counter raised, no Time Machine row.
	const fieldless = fieldlessValueRefusal(dataModel, effectiveRequest.changedData);
	if (fieldless !== null) {
		throw new DedaloError('request.invalid_data', {
			message: `saveComponentData: no value field for ${dataModel ?? 'unknown model'} '${effectiveRequest.componentTipo}' — ${fieldless}`,
			publicMessage: fieldless,
			coordinates: {
				tipo: effectiveRequest.componentTipo,
				model: dataModel ?? 'unknown',
				section_tipo: effectiveRequest.sectionTipo,
				section_id: effectiveRequest.sectionId,
			},
		});
	}

	// THE IRI LABEL LAW (iri_label_guard.ts; T0-12 §3.6, decision D1): an item of
	// the `iri` column never carries `label_id` — the label is its dd560 frame.
	// Same pre-transaction reasoning, and AFTER the shape law (items are objects
	// by then). Covers set_data, insert/update and the appendImport set_data.
	assertNoIriLabelId(effectiveRequest, dataModel);

	// APPEND BACKSTOP (plan §4), same pre-transaction reasoning: the policy is a
	// property of the model, the shape a property of the request. The tool
	// refuses per column first; this holds for any other caller.
	await assertAppendImportRequest(effectiveRequest, APPEND_BACKSTOP_PORTS);

	// THE RECEIPT (CLOSURE_PLAN Step 2): the write chokepoint's observer ledger
	// drains after the save's COMMIT — before runSaveAtomically returns, since
	// withTransaction awaits its commit-only lane — and hands back the recomputed
	// observer items whose target IS this record (PHP observers_data). Under a
	// caller's transaction the drain waits for THAT commit, so it stays empty.
	const receipt: WriteReceipt = { observersData: [] };
	const result = await runSaveAtomically(effectiveRequest, receipt);

	// Post-commit side effect — deliberately OUTSIDE the transaction (S1-14
	// posture: clearing a shared cache mid-tx invites repopulation with
	// uncommitted or about-to-be-stale state). Security-cache invalidation
	// (SEC): if this write touched a profile's grants or a user's
	// profile/projects assignment, drop the affected per-user caches so the
	// change takes effect on the next request rather than after a restart.
	// No-op for ordinary content writes.
	if (result.ok) {
		// `clearSecurityCachesForWrite`, NOT `invalidatePermissionsForWrite` (2026-08-28,
		// P1-4): the queue below REPLAYS ON ROLLBACK, and the full reaction also ends
		// the account's sessions. A rolled-back password edit that logged the target out
		// anyway is the fail-OPEN shape this batch exists to remove; the REVOCATION is
		// scheduled by the write chokepoint itself (section_record/record_write.ts) on
		// the COMMIT-ONLY lane.
		await queueSecurityCacheClear(effectiveRequest);
		// Server-side observers (PHP propagate_to_observers) are NOT fired here any
		// more: the write chokepoint declares every key change to the obligation
		// ledger (section_record/obligation_ledger.ts), which drains post-commit
		// for EVERY writer — this door, the restores, the undeletes, the bulk
		// revert (CLOSURE_PLAN Step 2, CORE-1). What the interactive door still
		// owes its caller is the same-record observer data, collected on the
		// receipt. A copy: the receipt belongs to the ledger.
		result.observersData = [...receipt.observersData];
	}
	// A credential (descriptor `secretValue`) never leaves the write engine: the
	// returned items are what every door echoes (the dispatch save response, the
	// MCP tools, the change-plan) — masked like every read
	// (WC-2026-09-30-password-hash-never-served). After the observer cascade
	// above, which is internal and reads the real items.
	if (Array.isArray(result.data) && result.data.length > 0) {
		const { getModelByTipo } = await import('../../ontology/resolver.ts');
		const model = await getModelByTipo(effectiveRequest.componentTipo);
		if (model !== null && getComponentModel(model)?.secretValue === true) {
			const { maskSecretItems } = await import('../../resolve/component_data.ts');
			return { ...result, data: maskSecretItems(result.data) ?? [] };
		}
	}
	return result;
}

/**
 * The SaveRequest fields that carry caller VALUES (objects the engine reads and
 * stamps). Every other field is a scalar or an identity (the principal, the
 * tool access) that is never written.
 */
const SAVE_REQUEST_VALUE_FIELDS = [
	'changedData',
	'callerDataframe',
	'appendImport',
	'frameBatch',
] as const satisfies readonly (keyof SaveRequest)[];

/**
 * The request with every VALUE field replaced by the door's own deep copy
 * (RCX-026); the rest passed through as it is.
 */
function ownedSaveRequest(request: SaveRequest): SaveRequest {
	const owned: Record<string, unknown> = { ...request };
	for (const field of SAVE_REQUEST_VALUE_FIELDS) {
		if (field in request) owned[field] = ownedCopy(request[field]);
	}
	return owned as unknown as SaveRequest;
}

// ---------------------------------------------------------------------------
// A REFUSED SAVE LEAVES NO TRACE (2026-09-29).
//
// applySaveComponentData answers a refusal with `{ok:false}` — some of them
// AFTER it already wrote (an item-id allocation, a meta counter raise) before
// the change loop refuses (e.g. a `remove` of an absent id). Committing that
// left a jumped counter for a save that reported failure. (The case that first
// exposed it — the old create-on-first-save branch materializing a missing
// record — is gone: a save never creates, WC-2026-11-10-save-never-creates.) The refusal is therefore carried OUT of the transaction as a
// throw (so it rolls back) and converted back to the unchanged ok:false
// result at this boundary — the throw never escapes saveComponentData.
//
// AMBIENT TRANSACTION (the import doors' per-record wrap): `withTransaction`
// joins, the throw is caught here, and the refused part's writes stay in the
// CALLER's transaction — its owner decides (the CSV door throws on ok:false and
// rolls the row back). Deliberately NOT a SAVEPOINT here: whether the refused
// part stays is the caller's decision, and a caller that wants it undone opens
// its own (tool_import_rdf: one per op). A save never births a record
// (refuseAbsentRecord, WC-2026-11-10-save-never-creates), so no refused part
// can leave a NEW activity row or bulk-run BIRTH marker behind.
// ---------------------------------------------------------------------------

/**
 * Leg A of the item-id law, thrown typed (clientItemIdRefusal). NOT asked of an
 * APPEND-IMPORT save.
 */
function assertClientItemIds(request: SaveRequest, model: string | null): void {
	if (isAppendImport(request)) return;
	const why = clientItemIdRefusal(request.changedData);
	if (why !== null) throw itemIdLawError(request, model, why);
}

/**
 * Throw `request.invalid` when an `iri`-column item carries `label_id`
 * (iri_label_guard.ts).
 */
function assertNoIriLabelId(request: SaveRequest, dataModel: string | null): void {
	const column = dataModel === null ? null : getColumnNameByModel(dataModel);
	const refusal = iriLabelIdRefusal(column, request.changedData);
	if (refusal === null) return;
	const message = `${dataModel ?? 'unknown model'} '${request.componentTipo}': ${refusal}`;
	throw new DedaloError('request.invalid', {
		message: `saveComponentData: ${message}`,
		publicMessage: message,
		coordinates: {
			tipo: request.componentTipo,
			model: dataModel ?? 'unknown',
			section_tipo: request.sectionTipo,
			section_id: request.sectionId,
		},
	});
}

class SaveRefusedRollback extends DedaloError {
	readonly result: SaveResult;

	constructor(result: SaveResult) {
		super('record.save_failed', { message: `saveComponentData refused: ${result.message}` });
		this.name = 'SaveRefusedRollback';
		this.result = result;
	}
}

/** Apply the save; a refusal becomes a throw so the enclosing transaction rolls it back. */
async function applyOrThrowRefusal(
	request: SaveRequest,
	receipt: WriteReceipt,
): Promise<SaveResult> {
	const result =
		request.frameBatch === undefined
			? await applySaveComponentData(request, receipt)
			: await applyFrameBatch(request, receipt);
	if (!result.ok) throw new SaveRefusedRollback(result);
	return result;
}

/** One save, atomically: committed whole on success, no trace on a refusal. */
async function runSaveAtomically(request: SaveRequest, receipt: WriteReceipt): Promise<SaveResult> {
	try {
		return await withTransaction(() => applyOrThrowRefusal(request, receipt));
	} catch (error) {
		if (error instanceof SaveRefusedRollback) return error.result;
		throw error;
	}
}

function isMatrixJsonbColumn(col: string): col is MatrixJsonbColumn {
	return MATRIX_JSONB_COLUMNS.includes(col as MatrixJsonbColumn);
}

/** The ONE constraint reader of a save: its cap and targets are read once, however often judged. */
function saveConstraints(request: SaveRequest): PickerConstraintReader {
	return pickerConstraintReader(request.componentTipo, request.sectionTipo, request.sectionId);
}

function appendPortsFor(
	context: AppendSaveContext,
): Pick<
	AppendPorts,
	| 'getImportAppendPolicy'
	| 'mergeAppend'
	| 'literalEqualityFamilyOf'
	| 'resolveAppendedIdMap'
	| 'validateRelationAppendVerdicts'
> {
	const { request } = context;
	return {
		getImportAppendPolicy,
		mergeAppend,
		literalEqualityFamilyOf,
		resolveAppendedIdMap,
		validateRelationAppendVerdicts: (raws, storedItems) =>
			validateRelationAppendVerdicts(raws, {
				componentTipo: request.componentTipo,
				model: context.model,
				hostSectionTipo: request.sectionTipo,
				hostSectionId: request.sectionId,
				translatable: context.translatable,
				lang: context.lang,
				existingItems: [...storedItems],
				pairing: context.dataframePairing,
				principal: request.principal,
				attributedUserId: request.userId,
				constraints: context.constraints,
			}),
	};
}

const APPEND_BACKSTOP_PORTS: Pick<
	AppendPorts,
	'getModelByTipo' | 'hasComponentModel' | 'getImportAppendPolicy'
> = {
	getModelByTipo,
	hasComponentModel: (model) => getComponentModel(model) !== undefined,
	getImportAppendPolicy,
};

const ADMISSION_PORTS: AdmissionPorts = {
	getModelByTipo,
	getColumnNameByModel,
	isMatrixJsonbColumn,
	getMatrixTableFromTipo,
	lockLocatorTargets,
	assertFrameMainsInSection,
	filterCallerEntries: (items, caller, tipo) => filterCallerEntries(items, caller, tipo),
	absorbComponentItemIds,
	allocateComponentItemIds,
	namedItemsOf,
	introducedDuplicateIds,
	removedLocators,
	beginSaveHistory,
};

const DELTA_PORTS: Omit<DeltaPorts, 'applyAddNewElementStep'> = {
	isMonovalueModel,
	isItemLaneKey,
	isEmptyComponentData,
	isImageIdSibling,
	componentDeclaresOrder,
	assertAddedParentLinksAllowed,
	adoptStoredLocatorIds,
	linksWithType,
	applySortByColumn,
	applySortData,
	assertNoDeclaredOrder,
	assertSortDataKeys,
	validateRelationInsert,
	validateRelationInsertsInOrder,
	applyItemGate,
	assertItemLaneTargets,
	untaggedScope,
	applyUpdate,
	resolveSiblingId: siblingIdsByPosition,
	appendPortsFor,
};

const FRAME_PORTS: FramePorts = {
	getModelByTipo,
	getMatrixTableFromTipo,
	getTranslatableByTipo,
	getNode,
	dataframeDeletePolicyOf,
	dataframeTargetsOf,
	applyDataframeDeletePolicy,
	removeDataframeDataById,
	dataframeEntryMatches,
	mergeCallerEntries: (full, subset, caller, tipo) =>
		mergeCallerEntries(full, subset, caller, tipo),
	allocateComponentItemIds,
	validateRelationInsertsInOrder,
	adoptStoredLocatorIds,
	linksWithType,
	appendPortsFor,
};

/**
 * THE APPEND VERDICT DOOR (RCY-052) — what an `appendImport` save of `request`
 * WOULD do with each incoming item against `existing`, WRITE-FREE.
 */
export async function judgeRelationAppend(
	givenRequest: SaveRequest,
	existing: readonly unknown[],
	pending: PendingParentItems | null,
): Promise<AppendItemVerdict[]> {
	const request = await judgedAppendRequest(givenRequest);
	const model = (await getModelByTipo(request.componentTipo)) as string;
	const lane = await saveLaneOf(request.componentTipo, model, request.lang);
	const changedData = await applyWriteValueGates(model, request.componentTipo, request.changedData);
	const value = (changedData[0] as { value?: unknown } | undefined)?.value;
	const incoming = Array.isArray(value) ? (value as unknown[]) : [];
	const context: AppendSaveContext = {
		request,
		model,
		column: 'relation',
		lang: lane.effectiveLang,
		langSliced: lane.langSliced,
		translatable: lane.translatable,
		dataframePairing: null,
		resolveSiblingId: siblingIdsByPosition,
		constraints: saveConstraints(request),
	};
	await preLockLinkTargets('relation', changedData, lockLocatorTargets);
	const outcome = await mergeAppendForSave(
		context,
		[...existing],
		incoming,
		appendPortsFor(context),
	);
	await assertAddedLocatorTargetsLive(
		{
			table: (await getMatrixTableFromTipo(request.sectionTipo)) ?? '',
			sectionTipo: request.sectionTipo,
			sectionId: request.sectionId,
		},
		request.componentTipo,
		'judgeRelationAppend',
		existing,
		outcome.items,
	);
	await judgeParentLinks(request, model, existing, outcome.items, pending);
	return appendVerdictsOf(outcome, incoming.length);
}

/** The verdict door's parent-link judge. */
async function judgeParentLinks(
	request: SaveRequest,
	model: string,
	before: readonly unknown[],
	after: readonly unknown[],
	pending: PendingParentItems | null,
): Promise<void> {
	if (model !== 'component_relation_parent') return;
	await assertAddedParentLinksAllowed({
		model,
		componentTipo: request.componentTipo,
		sectionTipo: request.sectionTipo,
		sectionId: request.sectionId,
		principal: request.principal,
		userId: request.userId,
		before,
		after,
	});
	const { assertParentLinksAcyclic } = await import('../../relations/parent.ts');
	const child = { section_tipo: request.sectionTipo, section_id: request.sectionId };
	await assertParentLinksAcyclic(child, before, after, pending ?? undefined);
}

/** Whether `componentTipo` is a field the verdict door judges. */
export async function isJudgeableRelationAppend(componentTipo: string): Promise<boolean> {
	const { resolveDataTipo } = await import('../../ontology/alias.ts');
	if ((await resolveDataTipo(componentTipo)) !== componentTipo) return false;
	const model = await getModelByTipo(componentTipo);
	if (model === null || getColumnNameByModel(model) !== 'relation') return false;
	if (typeof getImportAppendPolicy(model) === 'object') return false;
	return !(await judgeOutOfScope(componentTipo));
}

async function judgeOutOfScope(componentTipo: string): Promise<boolean> {
	const { isCoveredObserverTipo } = await import('./observers.ts');
	return isCoveredObserverTipo(componentTipo);
}

/** THE IRI VERDICT DOOR — `judgeRelationAppend`'s twin for `component_iri` appends. */
export async function judgeIriAppend(
	givenRequest: SaveRequest,
	existing: readonly unknown[],
): Promise<AppendItemVerdict[]> {
	const request = ownedSaveRequest(givenRequest);
	await assertAppendImportRequest(request, APPEND_BACKSTOP_PORTS);
	const judgeable =
		request.callerDataframe == null &&
		(await isJudgeableIriAppend(request.sectionTipo, request.componentTipo));
	if (!judgeable)
		throw appendRefusal(request, 'the iri verdict door judges a plain iri append only');
	const model = 'component_iri';
	const lane = await saveLaneOf(request.componentTipo, model, request.lang);
	const changedData = await applyWriteValueGates(model, request.componentTipo, request.changedData);
	const value = (changedData[0] as { value?: unknown } | undefined)?.value;
	const incoming = Array.isArray(value) ? (value as unknown[]) : [];
	const context: AppendSaveContext = {
		request,
		model,
		column: 'iri',
		lang: lane.effectiveLang,
		langSliced: lane.langSliced,
		translatable: lane.translatable,
		dataframePairing: null,
		resolveSiblingId: siblingIdsByPosition,
		constraints: saveConstraints(request),
	};
	const outcome = await mergeAppendForSave(
		context,
		[...existing],
		incoming,
		appendPortsFor(context),
	);
	return appendVerdictsOf(outcome, incoming.length);
}

/** Whether the IRI verdict door judges `componentTipo` of `sectionTipo`. */
export async function isJudgeableIriAppend(
	sectionTipo: string,
	componentTipo: string,
): Promise<boolean> {
	const { resolveDataTipo } = await import('../../ontology/alias.ts');
	if ((await resolveDataTipo(componentTipo)) !== componentTipo) return false;
	if ((await getModelByTipo(componentTipo)) !== 'component_iri') return false;
	if (await judgeOutOfScope(componentTipo)) return false;
	return !(await isImageIdSibling(sectionTipo, componentTipo));
}

async function judgedAppendRequest(givenRequest: SaveRequest): Promise<SaveRequest> {
	const request = ownedSaveRequest(givenRequest);
	await assertAppendImportRequest(request, APPEND_BACKSTOP_PORTS);
	const judgeable =
		request.callerDataframe == null && (await isJudgeableRelationAppend(request.componentTipo));
	if (!judgeable) {
		throw appendRefusal(request, 'the verdict door judges a plain relation append only');
	}
	return request;
}

/**
 * `SELECT … FOR UPDATE` of one component key — null when the ROW does not
 * exist. The `?` probe tells an absent key from a stored JSON null.
 */
async function lockComponentKey(
	table: string,
	column: MatrixJsonbColumn,
	componentTipo: string,
	sectionTipo: string,
	sectionId: number,
): Promise<LockedComponentKey | null> {
	const rows = (await sql.unsafe(
		`SELECT ("${column}" ? $3) AS present, "${column}"->$3 AS items FROM "${table}"
		 WHERE section_tipo = $1 AND section_id = $2 FOR NO KEY UPDATE`,
		[sectionTipo, sectionId, componentTipo],
	)) as { present: boolean | null; items: unknown }[];
	const row = rows[0];
	if (row === undefined) return null;
	const raw = row.items;
	return {
		items: Array.isArray(raw) ? raw : raw == null ? [] : [raw],
		image: row.present === true ? raw : undefined,
	};
}

/** A SAVE NEVER CREATES A RECORD (WC-2026-11-10-save-never-creates). */
async function lockExistingComponentKey(
	table: string,
	column: MatrixJsonbColumn,
	componentTipo: string,
	sectionTipo: string,
	sectionId: number,
): Promise<LockedComponentKey> {
	const locked = await lockComponentKey(table, column, componentTipo, sectionTipo, sectionId);
	return locked ?? refuseAbsentRecord(sectionTipo, sectionId);
}

/** The save's lane — ONE derivation for the save and its verdict door (judgeRelationAppend). */
async function saveLaneOf(componentTipo: string, model: string, lang: string): Promise<SaveLane> {
	const translatable = await getTranslatableByTipo(componentTipo);
	const effectiveLang = itemLaneSaveLang(
		model,
		translatable,
		await effectiveSaveLang(componentTipo, model, lang),
	);
	return { translatable, langSliced: isLangSlicedModel(model), effectiveLang };
}

/** Phase orchestrator: admit target/lock/history/dataframe context into a `SaveUnit`. */
async function admitSaveUnit(
	request: SaveRequest,
	receipt: WriteReceipt,
	changedData: ChangedDataItem[],
): Promise<SaveUnit | SaveResult> {
	await assertDataframeMainsAreMembers(
		(await getModelByTipo(request.componentTipo)) ?? '',
		request,
		changedData,
		assertFrameMainsInSection,
	);
	const target = await resolveSaveTargetMeta(
		request.componentTipo,
		request.sectionTipo,
		ADMISSION_PORTS,
	);
	if (!target.ok) return { ok: false, message: target.message };
	const { meta } = target;
	const lane = await saveLaneOf(request.componentTipo, meta.model, request.lang);
	const laneSliced = isLangSlicedKey(meta.model, lane.translatable);
	await preLockLinkTargets(meta.column, changedData, lockLocatorTargets);
	const locked = await lockExistingComponentKey(
		meta.table,
		meta.column,
		request.componentTipo,
		request.sectionTipo,
		request.sectionId,
	);
	const history = await openSaveHistory(
		{
			request,
			table: meta.table,
			column: meta.column,
			model: meta.model,
			lane,
			lockedImage: locked.image,
			callerMain: request.callerDataframe?.main_component_tipo ?? null,
		},
		beginSaveHistory,
	);
	const df = resolveSaveDataframeContext(
		meta.model,
		request.componentTipo,
		request.callerDataframe,
		locked.items,
		ADMISSION_PORTS.filterCallerEntries,
	);
	if (!df.ok) return { ok: false, message: df.message };
	const unit = createSaveUnit({
		request,
		receipt,
		meta,
		lane,
		laneSliced,
		changedData,
		locked,
		history,
		isDataframeSave: df.isDataframeSave,
		fullSlotItems: df.fullSlotItems,
		subsetItems: df.subsetItems,
		dataframePairing: df.dataframePairing,
		constraints: saveConstraints(request),
	});
	await absorbSaveItemIds(
		meta.table,
		request,
		changedData,
		unit.storedValue,
		isAppendImport(request),
		ADMISSION_PORTS,
	);
	return unit;
}

type SaveWritePlan =
	| {
			kind: 'write';
			value: unknown[] | Record<string, unknown>[] | null;
			onWritten?: (written: readonly { key: string; value: unknown }[]) => void;
			nextItems: (items: unknown[]) => unknown[];
	  }
	| { kind: 'append'; items: unknown[] }
	| { kind: 'none' };

function dataframeWritePlan(unit: SaveUnit, idAlone: boolean): SaveWritePlan {
	const { request, model } = unit;
	const merged = mergeCallerEntries(
		unit.fullSlotItems as Record<string, unknown>[],
		unit.items as Record<string, unknown>[],
		request.callerDataframe ?? {},
		request.componentTipo,
	);
	assertNoIntroducedDuplicateIds(
		request,
		model,
		unit.storedValue,
		merged,
		idAlone,
		introducedDuplicateIds,
	);
	return { kind: 'write', value: merged, nextItems: () => merged ?? [] };
}

/** Phase helper: stamp missing ids, run item-id law leg B, and choose the chokepoint write. */
async function prepareSaveWrite(
	unit: SaveUnit,
	collapse: CollapseResult,
	hasUpdates: boolean,
): Promise<SaveWritePlan> {
	const { request, model, table } = unit;
	if (hasUpdates || unit.atomicInserts.length > 0) {
		await stampMissingItemIds(
			{
				table,
				sectionTipo: request.sectionTipo,
				sectionId: request.sectionId,
				componentTipo: request.componentTipo,
			},
			unit.items,
			allocateComponentItemIds,
		);
	}
	const idAlone = isItemLaneKey(model, unit.lane.translatable);
	if (unit.isDataframeSave) return dataframeWritePlan(unit, idAlone);
	if (hasUpdates) {
		assertNoIntroducedDuplicateIds(
			request,
			model,
			unit.storedValue,
			unit.items,
			idAlone,
			introducedDuplicateIds,
		);
		const echo = writtenKeyEcho(request.componentTipo);
		return {
			kind: 'write',
			value: collapse.keyValue(unit.items),
			onWritten: echo.capture,
			nextItems: echo.valueOr,
		};
	}
	if (unit.atomicInserts.length > 0) {
		assertNoIntroducedDuplicateIds(
			request,
			model,
			unit.storedValue,
			unit.items,
			idAlone,
			introducedDuplicateIds,
		);
		return { kind: 'append', items: unit.atomicInserts };
	}
	return { kind: 'none' };
}

/**
 * A dataframe save writes only frames of mains its actor may read (RDA-646;
 * relations/save.ts assertSlotChangeMains). A paired save's `items` are its main's
 * frames alone, so the pairing's main is what it is judged by.
 */
async function assertSlotSaveMains(
	model: string,
	request: SaveRequest,
	stored: unknown,
	items: unknown,
): Promise<void> {
	if (model !== 'component_dataframe') return;
	const { componentTipo: tipo, sectionTipo, sectionId } = request;
	const callerMain =
		dataframePairingOf(request.callerDataframe ?? null)?.main_component_tipo ?? null;
	const change = callerMain === null ? { stored, items } : { stored: [], items: [] };
	await assertSlotChangeMains(
		request.principal ?? currentPrincipal(),
		{ tipo, sectionTipo, sectionId },
		callerMain,
		change.stored,
		change.items,
	);
}

/**
 * Transactional body of `saveComponentData` — orchestrates `SaveUnit` phases:
 * value gates → admission (target/lock/history/dataframe) → delta loop →
 * settlement (item gate/dates/releases/collapse/parent links) → persist →
 * absorb/cascade/history → result.
 */
async function applySaveComponentData(
	request: SaveRequest,
	receipt: WriteReceipt,
): Promise<SaveResult> {
	const model = await getModelByTipo(request.componentTipo);
	if (model === null) {
		return { ok: false, message: `unknown component tipo '${request.componentTipo}'` };
	}
	const changedData = await applyWriteValueGates(
		model,
		request.componentTipo,
		request.changedData,
		request.importsStoredCredential === true,
	);
	const admitted = await admitSaveUnit(request, receipt, changedData);
	if (!('changedData' in admitted)) return admitted;
	const deltaPorts: DeltaPorts = {
		...DELTA_PORTS,
		applyAddNewElementStep: (unit, change) =>
			applyAddNewElement(
				unit.items,
				String(change.value ?? ''),
				request.componentTipo,
				request.sectionTipo,
				request.sectionId,
				{
					access: request.toolCreateAccess ?? {
						mode: 'create',
						principal: request.principal ?? currentPrincipal(),
						membership: 'target_sections',
					},
					bulkProcessId: request.bulkProcessId,
					lang: unit.lane.effectiveLang,
					pairing: unit.dataframePairing,
				},
			),
	};
	const stop = await applyDeltaLoop(admitted, deltaPorts);
	if (stop !== null) return stop;
	const { collapse, hasUpdates } = await finalizeDeltaState(admitted, deltaPorts);
	await assertSlotSaveMains(admitted.model, request, admitted.storedValue, admitted.items);
	const plan = await prepareSaveWrite(admitted, collapse, hasUpdates);
	const writeTarget = {
		table: admitted.table,
		sectionTipo: request.sectionTipo,
		sectionId: request.sectionId,
	};
	const auditStamp = saveAuditStamp(request, request.userId);
	if (plan.kind === 'append') {
		await persistAppendedKeyItems(
			writeTarget,
			admitted.column,
			request.componentTipo,
			plan.items,
			auditStamp,
			{ actor: request.userId, receipt },
		);
	} else if (plan.kind === 'write') {
		await persistRecordKeys(
			writeTarget,
			[{ column: admitted.column, key: request.componentTipo, value: plan.value }],
			auditStamp,
			{ actor: request.userId, receipt, onWritten: plan.onWritten },
		);
		admitted.items = plan.nextItems(admitted.items);
	}
	await absorbComponentItemIds(
		admitted.table,
		request.sectionTipo,
		request.sectionId,
		request.componentTipo,
		admitted.items,
	);
	await cascadeAppliedRemoves(
		{
			model: admitted.model,
			table: admitted.table,
			sectionTipo: request.sectionTipo,
			sectionId: request.sectionId,
			componentTipo: request.componentTipo,
			userId: request.userId,
			removes: settledReleases(admitted.model, admitted.appliedRemoves, admitted.items),
			bulkId: admitted.history.bulkId,
		},
		FRAME_PORTS,
	);
	await finishSaveHistory(admitted.history, { saveTm: request.saveTm !== false, now: new Date() });
	const result = buildSaveResult(
		admitted.items,
		admitted.createdSectionId,
		admitted.preSaveItems,
		removedLocators,
	);
	attachAppendOutcome(
		result,
		admitted.appendOutcome,
		admitted.appendIncoming,
		resolveAppendedIdMap,
	);
	return result;
}

/**
 * The transactional body of a FRAME BATCH save (see SaveRequest.frameBatch):
 * the single slot save's gates, lock and history once, every item applied on
 * the working slot, ONE write, ONE history pair, the cascade of what the
 * replaces released.
 */
async function applyFrameBatch(request: SaveRequest, receipt: WriteReceipt): Promise<SaveResult> {
	const batch = await frameBatchSlotOf(request, FRAME_PORTS);
	const { componentTipo, sectionTipo, sectionId, userId } = request;
	const changedData = await applyWriteValueGates(batch.model, componentTipo, request.changedData);
	await assertDataframeMainsAreMembers(
		batch.model,
		request,
		changedData,
		assertFrameMainsInSection,
	);
	const lane = await saveLaneOf(componentTipo, batch.model, request.lang);
	await preLockLinkTargets('relation', changedData, lockLocatorTargets);
	const locked = await lockExistingComponentKey(
		batch.table,
		'relation',
		componentTipo,
		sectionTipo,
		sectionId,
	);
	const history = await openSaveHistory(
		{
			request,
			table: batch.table,
			column: 'relation',
			model: batch.model,
			lane,
			lockedImage: locked.image,
			callerMain: batch.main,
		},
		beginSaveHistory,
	);
	const stored = locked.items;
	await absorbSaveItemIds(
		batch.table,
		request,
		changedData,
		stored,
		isAppendImport(request),
		ADMISSION_PORTS,
	);
	const ctx: FrameBatchContext = {
		request,
		batch,
		lane,
		resolveSiblingId: siblingIdsByPosition,
		constraints: saveConstraints(request),
	};
	const applied = await applyFrameItems(ctx, stored, changedData, FRAME_PORTS);
	await assertSlotSaveMains(batch.model, request, stored, applied.slot);
	const result: SaveResult = {
		ok: true,
		message: 'ok',
		data: applied.changed ? applied.slot : stored,
	};
	attachFrameBatchOutcome(result, request, applied.outcomes);
	if (!applied.changed) return result;
	await writeFrameBatch(ctx, stored, applied.slot, receipt);
	await cascadeAppliedRemoves(
		{
			model: batch.model,
			table: batch.table,
			sectionTipo,
			sectionId,
			componentTipo,
			userId,
			removes: settledReleases(batch.model, applied.removes, applied.slot),
			bulkId: history.bulkId,
		},
		FRAME_PORTS,
	);
	await finishSaveHistory(history, { saveTm: request.saveTm !== false, now: new Date() });
	const removed = removedLocators([...stored], applied.slot);
	if (removed.length > 0) result.removedItems = removed;
	return result;
}

/** The batch's ONE write: leg B of the item-id law, then the slot key (null when empty). */
async function writeFrameBatch(
	ctx: FrameBatchContext,
	stored: readonly unknown[],
	slot: unknown[],
	receipt: WriteReceipt,
): Promise<void> {
	const { request, batch } = ctx;
	assertNoIntroducedDuplicateIds(request, batch.model, stored, slot, false, introducedDuplicateIds);
	await persistRecordKeys(
		{ table: batch.table, sectionTipo: request.sectionTipo, sectionId: request.sectionId },
		[{ column: 'relation', key: request.componentTipo, value: slot.length === 0 ? null : slot }],
		saveAuditStamp(request, request.userId),
		{ actor: request.userId, receipt },
	);
	await absorbComponentItemIds(
		batch.table,
		request.sectionTipo,
		request.sectionId,
		request.componentTipo,
		slot,
	);
}

/** For the gates only. */
export const __test = { siblingIdsByPosition };

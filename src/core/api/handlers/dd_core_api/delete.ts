/**
 * dd_core_api::delete — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { refuseAreaWrite } from '../../../area/read.ts';
import { isTemporalSource } from '../../../concepts/rqo.ts';
import { TM_NOTES_SECTION_TIPO } from '../../../concepts/section.ts';
import { coerceSectionId } from '../../../concepts/section_id.ts';
import { requestedPage, sanitizeClientSqo } from '../../../concepts/sqo.ts';
import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import { specOf } from '../../../errors/registry.ts';
import { isTmNoteCreatorWithAccess, type Principal } from '../../../security/permissions.ts';
import { authorizeSectionRecord, authorizeSectionTarget } from '../../../security/write_door.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';

export const deleteAction: ActionHandler = async (rqo, context) => {
	// Delete a section record (PHP dd_core_api::delete): delete_record
	// removes the row (TM snapshot first); delete_data (the PHP DEFAULT)
	// keeps the row and empties every component. State-changing: CSRF
	// enforced; permission gate level >= 2 on the section.
	const principal = requirePrincipal(context);
	const source = (rqo.source ?? {}) as {
		tipo?: string;
		section_tipo?: string;
		/** Raw wire value — unknown until coerceSectionId classifies it below. */
		section_id?: unknown;
		delete_mode?: string;
	};
	const sectionTipo = source.section_tipo ?? source.tipo;
	const deleteMode = requestedDeleteMode(source.delete_mode, rqo.options);
	// PHP :1214 — the caller may accept subtree orphaning explicitly.
	const deleteWithChildren =
		(rqo.options as { delete_with_children?: boolean } | undefined)?.delete_with_children === true;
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
	const hasSqo = rqo.sqo !== undefined && rqo.sqo !== null;
	if ((source.section_id === undefined || source.section_id === null) && !hasSqo) {
		throw new DedaloError('request.invalid_source', {
			message: 'delete: source.section_id or rqo.sqo is required',
		});
	}
	// ONE RECORD IS ONE RECORD, HOWEVER IT IS NAMED (RDA-580): the client deletes a list
	// row or a preset through an instance that holds no id, so the record comes as the
	// SQO's single pin. It is judged like source.section_id; an administrator's selection
	// already runs as a search under their own record list, and stays there.
	const recordId =
		source.section_id ?? (principal.isGlobalAdmin ? null : singlePinnedId(rqo.sqo, sectionTipo));
	const targets =
		recordId === null
			? await authorizedSelection(principal, sectionTipo, rqo.sqo)
			: [await authorizedRecord(principal, sectionTipo, recordId, deleteMode)];
	// THE RECORD-DELETE DOOR (RCD-05, WC-2026-11-28-record-delete-one-door):
	// the registry cascade (global admin), the children-exist refusal, the
	// engine, the Activity row, cache invalidation and revocation — ONE
	// orchestration shared with the MCP / agent delete tool. Int addresses
	// (WC-2026-08-10-section-id-int-canonical).
	const { deleteRecordsThroughDoor } = await import('../../../section/record/delete_door.ts');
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
};

/**
 * The mode the caller asked for: `source.delete_mode`, 'delete_data' when unsaid.
 *
 * A MODE SAID IN THE WRONG PLACE IS REFUSED (RDA-976): sent in `options` it was
 * ignored, so a caller asking to remove the records got them emptied and an `ok`.
 * An `options.delete_mode` that repeats the source's says nothing new and passes.
 */
function requestedDeleteMode(
	sent: string | undefined,
	options: unknown,
): 'delete_record' | 'delete_data' {
	const misplaced = (options as { delete_mode?: unknown } | undefined)?.delete_mode;
	if (misplaced !== undefined && misplaced !== sent) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: "delete_mode belongs in 'source', not in 'options'",
			message: 'delete: options.delete_mode is not read; the mode is source.delete_mode',
		});
	}
	const mode = sent ?? 'delete_data';
	if (mode === 'delete_record' || mode === 'delete_data') return mode;
	throw new DedaloError('request.invalid_options', {
		// Public disclosure: the sentence states the CLOSED set, never the
		// rejected value (which is caller data).
		publicMessage: "source.delete_mode must be 'delete_record' or 'delete_data'",
		message: `delete: unknown delete_mode '${mode}'`,
	});
}

/**
 * The one named record, through the write door as a RECORD target: its address, or the
 * refusal.
 */
async function authorizedRecord(
	principal: Principal,
	sectionTipo: string,
	recordId: unknown,
	deleteMode: 'delete_record' | 'delete_data',
): Promise<number> {
	const targetId = deleteAddress(sectionTipo, recordId);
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
	return targetId;
}

/**
 * Coerce at the door (counted, deprecable string form) instead of the blind Number()
 * that minted NaN for junk (WC-2026-08-10-section-id-int-canonical). Loud refusal; the
 * sniff era let NaN ride into the scope gate / delete engines.
 */
function deleteAddress(sectionTipo: string, recordId: unknown): number {
	try {
		return coerceSectionId(recordId, 'rqo.dd_core_api.delete.section_id');
	} catch (error) {
		throw new DedaloError('section_id.not_an_address', {
			cause: error,
			coordinates: { section_tipo: sectionTipo, section_id: JSON.stringify(recordId ?? null) },
		});
	}
}

/**
 * A selection of records, through the write door as a SECTION target: the
 * consultation-capped section level first, then the multi-delete's own rule — a
 * GLOBAL-ADMIN operation (fail closed) — then the matches (PHP sections::delete runs
 * the search and deletes each row).
 */
async function authorizedSelection(
	principal: Principal,
	sectionTipo: string,
	clientSqo: unknown,
): Promise<number[]> {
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
	return selectMultiDeleteTargets(principal, sectionTipo, clientSqo);
}

/**
 * The record id of an SQO that says nothing but ONE pin of the gated section; null for
 * any other selection — a filter, several pins, another section, a page past the first
 * — which stays a multi-delete.
 */
function singlePinnedId(clientSqo: unknown, sectionTipo: string): unknown {
	const {
		section_tipo: sections = sectionTipo,
		filter_by_locators: pins,
		offset,
		limit: _oneRecordWhateverTheLimit,
		...rest
	} = clientSqo as Record<string, unknown>;
	const saysMore = Object.values(rest).some((value) => value !== null && value !== undefined);
	if (saysMore || Number(offset) > 0 || !Array.isArray(pins) || pins.length !== 1) return null;
	const named = [sections, pins[0]?.section_tipo].flat();
	return named.every((tipo) => tipo === sectionTipo) ? pins[0].section_id : null;
}

/**
 * THE SQO MULTI-DELETE SELECTION (RCZ-065 — the RCY-163 class: "principal dropped
 * before the assembler"). The caller's sanitized SQO is searched AS THE CALLER: the
 * assembler then adds the caller's record ACL, which for a global admin is their own
 * dd478 allow-list (an unrestricted admin's statement is byte-identical to the
 * principal-less one). Searched as nobody (`{}`, until 2026-12-17), a restricted
 * admin's multi-delete matched — and deleted — the records their list hides.
 * Only rows of the gated section are targets (no cross-section leak).
 *
 * THE WHOLE SELECTION OR NONE (RDA-032). A destructive selection is not a page:
 * the client limit clamp turned "all records found" into the first 1000, deleted
 * them and answered a plain success. The limit is therefore the one the client
 * SENT (requestedPage: the wire schema clamps it too): null, 0 or 'all' is every
 * match, a number is that many records exactly, never fewer. An ABSENT limit is
 * refused: a destructive call says "all" explicitly, it never deletes everything
 * by omission. A pin list the
 * sanitizer would cut is refused, and so is a query naming another section, whose
 * matches this door never deletes: all before anything is deleted.
 * Gate: admin_allow_list_doors_native → "the sqo multi-delete selects only the list".
 */
export async function selectMultiDeleteTargets(
	principal: Principal,
	sectionTipo: string,
	clientSqo: unknown,
): Promise<number[]> {
	const { buildSearchSql } = await import('../../../search/sql_assembler.ts');
	const { runSearch } = await import('../../../search/search_statement.ts');
	const raw = structuredClone(clientSqo) as Record<string, unknown>;
	const sqo = sanitizeClientSqo(raw);
	assertWholeSelection(raw, sqo, sectionTipo);
	sqo.limit = deleteSelectionLimit(requestedPage(clientSqo).limit, sectionTipo);
	const matched = await runSearch<{ section_tipo: string; section_id: number }>(
		await buildSearchSql(sqo, { principal, idsOnly: true }),
	);
	return matched
		.filter((row) => row.section_tipo === sectionTipo)
		.map((row) => Number(row.section_id));
}

/** How many matches a multi-delete takes: 'all', or the exact number, as the client SAID. */
function deleteSelectionLimit(sent: unknown, sectionTipo: string): number | 'all' {
	if (sent === null || sent === 0 || sent === 'all') return 'all';
	const limit = sent === undefined ? Number.NaN : Number(sent);
	if (Number.isSafeInteger(limit) && limit > 0) return limit;
	throw new DedaloError('search.invalid_sqo', {
		message:
			sent === undefined
				? "delete: the selection states no limit (null, 0 or 'all' deletes every match)"
				: 'delete: the selection limit is not a number of records',
		coordinates: { section_tipo: sectionTipo, operation: 'delete_multi' },
	});
}

/** Refuse a selection this door could only delete in part (see selectMultiDeleteTargets). */
function assertWholeSelection(
	raw: Record<string, unknown>,
	sqo: { filter_by_locators?: unknown; section_tipo?: unknown },
	sectionTipo: string,
): void {
	const lengthOf = (list: unknown) => (Array.isArray(list) ? list.length : 0);
	const cutPins = lengthOf(raw.filter_by_locators) !== lengthOf(sqo.filter_by_locators);
	const sections = [sqo.section_tipo ?? []].flat();
	const foreign = sections.some((tipo) => tipo !== sectionTipo);
	if (!cutPins && !foreign) return;
	throw new DedaloError('search.invalid_sqo', {
		message: cutPins
			? 'delete: the selection names more records than one request may pin'
			: 'delete: the selection names a section other than the one being deleted from',
		coordinates: { section_tipo: sectionTipo, operation: 'delete_multi' },
	});
}

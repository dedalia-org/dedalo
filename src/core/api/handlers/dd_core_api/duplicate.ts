/**
 * dd_core_api::duplicate — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { refuseAreaWrite } from '../../../area/read.ts';
import { isTemporalSource } from '../../../concepts/rqo.ts';
import { coerceSectionId } from '../../../concepts/section_id.ts';
import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';

export const duplicateAction: ActionHandler = async (rqo, context) => {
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
		const { authorizeSectionRecord } = await import('../../../security/write_door.ts');
		await authorizeSectionRecord(
			principal,
			{ section_tipo: sectionTipo, section_id: sourceSectionId },
			{ level: 2, door: 'duplicate' },
		);
		// …and duplication BIRTHS a record the user asked for by pressing a
		// button: the NEW-BUTTON predicate on the section (T0-2 / D4 — section
		// ≥ 2 AND its button_new ≥ 2), unlike `create` above.
		const { authorizeRecordCreate } = await import('../../../security/write_door.ts');
		await authorizeRecordCreate(principal, sectionTipo, { door: 'duplicate' });
	}
	const { duplicateSectionRecord } = await import('../../../section/record/duplicate_record.ts');
	const newSectionId = await duplicateSectionRecord(sectionTipo, sourceSectionId, principal.userId);
	return { status: 200, body: ok(newSectionId, { requestId: context.requestId }) };
};

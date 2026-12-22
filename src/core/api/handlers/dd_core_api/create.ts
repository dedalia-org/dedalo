/**
 * dd_core_api::create — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { refuseAreaWrite } from '../../../area/read.ts';
import { isTemporalSource } from '../../../concepts/rqo.ts';
import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';

export const createAction: ActionHandler = async (rqo, context) => {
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
	const { authorizeSectionCreate } = await import('../../../security/write_door.ts');
	const grant = await authorizeSectionCreate(principal, sectionTipo, { door: 'create' });
	const { createSectionRecord } = await import('../../../section/record/create_record.ts');
	const sectionId = await createSectionRecord(grant.sectionTipo, principal.userId);

	// The 'NEW' activity row is appended by createSectionRecord itself (P1-8 /
	// DATA-19, 2026-09-03): it used to live at this door "because the engine has
	// no client host of its own", which left the duplicate door, the MCP create
	// and the portal "+" each to remember it (duplicate never did). The engine
	// reads the host from the request scope (currentRequestContext) — the same
	// clientIp this handler holds. SAVE and DELETE rows stay at their doors:
	// their payloads are the door's own (the oracle's per-component shape).
	return { status: 200, body: ok(sectionId, { requestId: context.requestId }) };
};

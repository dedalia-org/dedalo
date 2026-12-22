/**
 * dd_core_api::read_raw — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { getSectionTipos } from '../../../concepts/sqo.ts';
import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import { getPermissions } from '../../../security/permissions.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';

export const readRawAction: ActionHandler = async (rqo, context) => {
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
	const { readRaw } = await import('../read_raw.ts');
	const { readDoorNotices } = await import('../../../security/read_door.ts');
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
};

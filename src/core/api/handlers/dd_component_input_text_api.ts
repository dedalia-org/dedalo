/**
 * dd_component_input_text_api — `check_hidden_duplicate`: the server half of the
 * `unique` warning (RDA-1497, WC-2026-12-25-unique-hidden-duplicate).
 *
 * READ. Answers `{ used_in_hidden_record: boolean }` for ONE text typed in ONE
 * record: does a record of the section the caller cannot open hold it already?
 * That a value EXISTS is the whole disclosure (owner ruling 2026-12-25); nothing
 * else about the record leaves the server.
 *
 * AUTHZ, before the value is read:
 *  1. the write door at level 2 on the component, for the record being edited
 *     (component of the section, record in scope) — the warning exists only while
 *     editing, so a reader cannot ask;
 *  2. the section's own read grant, which the visible search asks (Gate B). Asked
 *     apart because the write door skips the section for an account editing itself;
 *  3. the component is a component_input_text whose ONTOLOGY properties ask for
 *     `unique` — resolved here, never taken from the request.
 */

import { isHeldByHiddenRecord } from '../../components/component_input_text/hidden_duplicate.ts';
import { ok } from '../../errors/convert.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { getEffectivePropertiesByTipo } from '../../ontology/alias.ts';
import { getModelByTipo } from '../../ontology/resolver.ts';
import { authorizeRecordAccess } from '../../security/write_door.ts';
import { type ActionHandler, requirePrincipal } from '../handler_context.ts';
import { assertHostSectionsReadable } from './core_read_gates.ts';

const DOOR = 'dd_component_input_text_api.check_hidden_duplicate';

/**
 * The component asks for the duplicate check. Truthiness is the client's rule: the
 * ontologies write `true` or an object (`{"check": true, …}`).
 */
async function asksForUnique(tipo: string): Promise<boolean> {
	if ((await getModelByTipo(tipo)) !== 'component_input_text') return false;
	const properties = (await getEffectivePropertiesByTipo(tipo)) as { unique?: unknown } | null;
	return Boolean(properties?.unique);
}

async function assertUniqueComponent(tipo: string, sectionTipo: string): Promise<void> {
	if (await asksForUnique(tipo)) return;
	throw new DedaloError('request.invalid_source', {
		message: `${DOOR}: '${tipo}' is not a component_input_text with the property 'unique'`,
		coordinates: { tipo, section_tipo: sectionTipo },
	});
}

/** ONE text: a list (or any other shape) would make the door a bulk probe. */
function oneValue(options: unknown): string {
	const value = (options as { value?: unknown } | undefined)?.value;
	if (typeof value === 'string' && value !== '') return value;
	throw new DedaloError('request.invalid_options', {
		publicMessage: 'options.value must be one non-empty text',
	});
}

/** dd_component_input_text_api action handlers (registered in dispatch.ts). */
export const componentInputTextApiActions: Record<string, ActionHandler> = {
	check_hidden_duplicate: async (rqo, context) => {
		const principal = requirePrincipal(context);
		const source = (rqo.source ?? {}) as Record<string, unknown>;
		const grant = await authorizeRecordAccess(
			principal,
			{
				section_tipo: source.section_tipo,
				component_tipo: source.tipo,
				section_id: source.section_id,
			},
			{ mode: 'write', level: 2, sectionFloor: 1, door: DOOR },
		);
		await assertHostSectionsReadable([grant.sectionTipo], principal);
		await assertUniqueComponent(grant.componentTipo, grant.sectionTipo);
		const used = await isHeldByHiddenRecord(principal, grant, oneValue(rqo.options));
		return {
			status: 200,
			body: ok({ used_in_hidden_record: used }, { requestId: context.requestId }),
		};
	},
};

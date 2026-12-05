/**
 * Unit-test access to a `JudgedConfig` THROUGH THE DOOR — never a cast. A gate
 * that exercises a builder's override semantics hands its properties to
 * resolveClientConfig as an internal read (no principal: every tool entry is a
 * candidate, no section grant is judged); the door's own rules still apply, so
 * a fixture that sends a data-selecting key the door refuses fails here, loudly.
 */

import { getModelByTipo } from '../../src/core/ontology/resolver.ts';
import {
	type JudgedConfig,
	resolveClientConfig,
} from '../../src/core/relations/request_config/client_config.ts';

export async function judgedConfig(
	properties: Record<string, unknown>,
	target: { tipo: string; sectionTipo: string; mode?: string; model?: string },
): Promise<JudgedConfig> {
	const judged = await resolveClientConfig({ source: { properties } }, undefined, {
		tipo: target.tipo,
		sectionTipo: target.sectionTipo,
		mode: target.mode ?? 'edit',
		model: target.model ?? (await getModelByTipo(target.tipo)) ?? '',
	});
	if (judged === undefined) throw new Error('judgedConfig: the door judged nothing');
	return judged;
}

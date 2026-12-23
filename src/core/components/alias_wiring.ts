import { getColumnNameByModel } from '../ontology/resolver.ts';

/**
 * THE ALIAS-WIRING LAW (WC-020 v1, T2-U04) — may a component_alias point at a
 * target of this RUNTIME model? ONE predicate, three askers: the read guard
 * (section/read.ts emitDdoData — it refuses an unwired face loudly), the
 * ontology health report (ontology_state.ts `aliasTargetDefects`) and the
 * release gate over the vendored ontology (alias_target_grammar_native).
 *
 * Wired = the emission keys its data by the DATA tipo (resolveDataTipo):
 *   - relation column: the PORTAL engine only (expandPortal). Every other
 *     relation face — children / parent / related / index, the select-family
 *     datalists — reads by the ddo's own tipo and would serve the alias's
 *     EMPTY slot;
 *   - any other column: the generic literal path (resolveComponentValue hops
 *     internally) — so every model EXCEPT one whose emit hook OWNS the whole
 *     emission (`emitItem`: media, section_id).
 *
 * Its own module, so that ontology/alias.ts — which half the engine reads — holds no edge
 * to the components. The emit-hook table is read lazily (CONVENTIONS §2): emit_hooks.ts
 * imports every hook module, and several of those reach this one's askers.
 */
export async function isAliasWiredTargetModel(model: string): Promise<boolean> {
	if (getColumnNameByModel(model) === 'relation') return model === 'component_portal';
	// lazy:cycle emit_hooks.ts imports hook modules that reach section/read.ts
	const { getEmitHook } = await import('./emit_hooks.ts');
	return getEmitHook(model)?.emitItem === undefined;
}

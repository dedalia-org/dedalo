/**
 * A SAVE'S ADDRESS, HOPPED TO WHERE IT IS STORED — the one place a save request
 * leaves the wire's tipos (a component_alias) for the data tipos (WC-020).
 */

import { isValidTipo } from '../../concepts/ontology.ts';
import { resolveDataTipo } from '../../ontology/alias.ts';
import { getModelByTipo } from '../../ontology/resolver.ts';
import type { ChangedDataItem, SaveRequest } from './save_component.ts';

/**
 * The save as it is STORED (WC-020): a component_alias's data, and the main of every
 * frame it writes, are its target's (RDA-644 — a frame filed under the alias pairs with
 * no reader). `request` is the door's own copy.
 */
export async function dataTipoRequest(request: SaveRequest): Promise<SaveRequest> {
	const componentTipo = await resolveDataTipo(request.componentTipo);
	const stored = { ...request, componentTipo };
	if ((await getModelByTipo(componentTipo)) !== 'component_dataframe') return stored;
	if (request.callerDataframe != null) {
		stored.callerDataframe = await withDataMain(request.callerDataframe);
	}
	stored.changedData = await Promise.all(request.changedData.map(changeWithDataMains));
	return stored;
}

/** A change whose frames name their main by its data tipo. */
async function changeWithDataMains(change: ChangedDataItem): Promise<ChangedDataItem> {
	if (!('value' in change)) return change;
	const value = Array.isArray(change.value)
		? await Promise.all(change.value.map(withDataMain))
		: await withDataMain(change.value);
	return { ...change, value };
}

/** `entry` with its `main_component_tipo` hopped to the data tipo; any other value as it is. */
async function withDataMain<T>(entry: T): Promise<T> {
	const main = (entry as { main_component_tipo?: unknown } | null | undefined)?.main_component_tipo;
	if (typeof main !== 'string' || !isValidTipo(main)) return entry;
	return { ...entry, main_component_tipo: await resolveDataTipo(main) };
}

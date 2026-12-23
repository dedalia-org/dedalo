/**
 * THE STORED ITEMS OF ONE COMPONENT OF ONE RECORD, read by the tipo the caller has.
 *
 * Stored data never contains a `component_alias` tipo (ontology/alias.ts): the save
 * door writes the TARGET's key, so a "is it empty / already linked?" read keyed by the
 * alias always answered "empty" — and the write that followed replaced a curator's
 * single choice, appended beside their text, or added another intermediate record on
 * every run (RDA-085). A caller that decides a write from what is stored asks here,
 * where the alias hop and the row lock cannot be left out.
 */

import { type MatrixJsonbColumn, readMatrixRecord } from '../db/matrix.ts';
import { readMatrixKeyForUpdate } from '../db/matrix_write.ts';
import { DedaloError } from '../errors/index.ts';
import { resolveDataTipo } from '../ontology/alias.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
} from '../ontology/resolver.ts';
import { readComponentItems } from '../resolve/component_data.ts';

/** One component of one record, as a request or an ontology node names it (alias allowed). */
export interface ComponentAddress {
	readonly sectionTipo: string;
	readonly sectionId: number;
	readonly componentTipo: string;
}

/** Where the items are: the table, the column, the key. */
interface ItemsSlot {
	readonly table: string;
	readonly column: MatrixJsonbColumn;
	readonly dataTipo: string;
	readonly model: string;
}

/** The slot of a component; null when the pair has none (no such node, no table, no column). */
async function itemsSlot(address: ComponentAddress): Promise<ItemsSlot | null> {
	const dataTipo = await resolveDataTipo(address.componentTipo);
	const model = await getModelByTipo(dataTipo);
	const table = await getMatrixTableFromTipo(address.sectionTipo);
	const column = model === null ? null : getColumnNameByModel(model);
	if (model === null || table === null || column === null) return null;
	return { table, column: column as MatrixJsonbColumn, dataTipo, model };
}

/** The items as the row stands now, WITHOUT a lock; null when there is no such record or component. */
export async function readStoredComponentItems(
	address: ComponentAddress,
): Promise<unknown[] | null> {
	const slot = await itemsSlot(address);
	if (slot === null) return null;
	const record = await readMatrixRecord(slot.table, address.sectionTipo, address.sectionId);
	return record === null ? null : (readComponentItems(record, slot.dataTipo, slot.model) ?? []);
}

/**
 * The items read AFTER taking the row lock, which is held to COMMIT; null when the
 * record does not exist (`request.invalid_tipo` when there is no such component: a
 * write is about to follow). `readMatrixKeyForUpdate` refuses outside a transaction, so
 * the lock cannot be silently lost. The items come from the read chokepoint on the
 * same connection (`readComponentItems`: legacy shapes included), never from the
 * lock's own answer, which is `[]` for a non-array value.
 */
export async function readLockedComponentItems(
	address: ComponentAddress,
): Promise<unknown[] | null> {
	const { sectionTipo, sectionId } = address;
	const slot = await itemsSlot(address);
	if (slot === null) {
		throw new DedaloError('request.invalid_tipo', {
			coordinates: { tipo: address.componentTipo, section_tipo: sectionTipo },
		});
	}
	const { table, column, dataTipo } = slot;
	const locked = await readMatrixKeyForUpdate(table, sectionTipo, sectionId, column, dataTipo);
	return locked === null ? null : readStoredComponentItems(address);
}

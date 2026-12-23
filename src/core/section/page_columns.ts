/**
 * THE JSONB COLUMNS A PAGE LOADS (RDA-042 follow-up): the ones its direct cells show.
 * The request pays for every byte of the page's records, so a column no cell reads is
 * not loaded; reading it anyway throws (db/partial_record.ts), it is never empty.
 *
 * A cell reads its model's column, plus `relation` (a literal's dataframe frames, a
 * text's original language, the page prefetch) and `data`; a literal with dataframe
 * slots reads `meta` too (the frame item counter — component_data.ts itemCounterOf).
 * A cell that may read ANY component of its record — a media path or its external
 * source, an info widget, an external service's address, a row's thesaurus breadcrumb —
 * makes the page load its records whole.
 */

import { getComponentModel } from '../components/registry.ts';
import type { EmitHookId } from '../components/types.ts';
import { SELF_SENTINEL } from '../concepts/ddo.ts';
import type { GoverningDdo } from '../concepts/governing_ddo.ts';
import { MATRIX_JSONB_COLUMNS, type MatrixJsonbColumn } from '../db/matrix.ts';
import { getEffectivePropertiesByTipo } from '../ontology/alias.ts';
import { getColumnNameByModel, getModelByTipo } from '../ontology/resolver.ts';

/** Columns every page loads (see the header). */
const ALWAYS: readonly MatrixJsonbColumn[] = ['relation', 'data'];

/**
 * Does this emit hook read only its own component, `relation` and `data` on the host
 * record? A new hook does not compile until it answers.
 */
const OWN_COLUMN_HOOK: Readonly<Record<EmitHookId, boolean>> = {
	section_id: true,
	text_area: true,
	filter_records: true,
	security_access: true,
	geo: true,
	inverse: true,
	lang_versions: true,
	media: false,
	info: false,
	external: false,
};

function readsWholeRecord(ddo: GoverningDdo, model: string): boolean {
	if ((ddo as { value_with_parents?: unknown }).value_with_parents === true) return true;
	const hook = getComponentModel(model)?.emitHook;
	return hook !== undefined && !OWN_COLUMN_HOOK[hook];
}

/** One direct cell's own columns, or undefined when it may read the whole record. */
async function cellColumns(ddo: GoverningDdo): Promise<MatrixJsonbColumn[] | undefined> {
	const model = await getModelByTipo(ddo.tipo);
	if (model === null) return undefined; // the emission refuses it, by name
	if (readsWholeRecord(ddo, model)) return undefined;
	const column = getColumnNameByModel(model);
	const framed = await pairsWithFrames(ddo.tipo, model);
	// no jsonb column: a grouper, or the section id
	return MATRIX_JSONB_COLUMNS.filter((known) => known === column || (framed && known === 'meta'));
}

/** Whether the emission may pair the literal with dataframe slots (section/read.ts literalDeclaredFrames). */
async function pairsWithFrames(tipo: string, model: string): Promise<boolean> {
	if ((getComponentModel(model)?.fixedDataframeTipos ?? []).length > 0) return true;
	const properties = (await getEffectivePropertiesByTipo(tipo)) as {
		has_dataframe?: unknown;
	} | null;
	return properties?.has_dataframe === true;
}

/** The jsonb columns a page of `ddoMap` loads; undefined = whole records. */
export async function pageColumnsOf(
	ddoMap: readonly GoverningDdo[],
	callerTipo: string,
): Promise<readonly MatrixJsonbColumn[] | undefined> {
	const needed = new Set<MatrixJsonbColumn>(ALWAYS);
	// any other ddo reads its parent's target, never the page's row
	const cells = ddoMap.filter(({ parent = SELF_SENTINEL }) =>
		[SELF_SENTINEL, callerTipo].includes(parent ?? SELF_SENTINEL),
	);
	for (const ddo of cells) {
		const columns = await cellColumns(ddo);
		if (columns === undefined) return undefined;
		for (const column of columns) needed.add(column);
	}
	return MATRIX_JSONB_COLUMNS.filter((column) => needed.has(column));
}

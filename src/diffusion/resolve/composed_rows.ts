/**
 * composed_rows — a merge step AFTER a step that composed several sources into finished rows
 * (parser_text::text_format, parser_map::custom).
 *
 * Such a row belongs to no source column: it carries no ddo handle any more, only the component and
 * record of its first value. Merged by the field's leaf `columns`, every row fell into one slot of
 * the first column and the others added empty slots: `["Ana Ruiz | Luis Gil, "]` for two people
 * (RDA-893; WC-2026-12-24-diffusion-composed-cells). Here each row is one record of ONE
 * column, so every merge style means what it means for source values: 'flat' is one text per row.
 */

import { fromItems, toItems } from '../parsers/item_bridge.ts';
import { merge } from '../parsers/parser_helper.ts';
import type { MetaValueIR, ParserContext, ParserItem } from '../parsers/types.ts';

const hasHandle = (atom: MetaValueIR): boolean => atom.meta?.sourceId != null;

/** Has a previous step composed these atoms — the source values had handles, they have none. */
export function areComposedRows(
	atoms: readonly MetaValueIR[],
	sourceValues: readonly MetaValueIR[],
): boolean {
	return (
		atoms !== sourceValues &&
		atoms.length > 0 &&
		sourceValues.some(hasHandle) &&
		!atoms.some(hasHandle)
	);
}

/** One item per row: a composing step wraps its rows in lists. */
function rowsOf(items: readonly ParserItem[]): ParserItem[] {
	return items.flatMap((item) =>
		Array.isArray(item.value) ? item.value.map((value) => ({ ...item, value })) : [item],
	);
}

function groupedByLang(rows: readonly ParserItem[]): ParserItem[][] {
	const byLang = new Map<string | null, ParserItem[]>();
	for (const row of rows) {
		const group = byLang.get(row.lang);
		if (group === undefined) byLang.set(row.lang, [row]);
		else group.push(row);
	}
	return [...byLang.values()];
}

/** The merge step over ONE language's rows. */
function mergeRows(
	rows: ParserItem[],
	options: Record<string, unknown>,
	columns: readonly { tipo: string; model: string }[],
	ctx: ParserContext,
): ParserItem[] {
	const first = rows[0] as ParserItem;
	// objects (parser_map::custom) have no text form: they are listed, never joined
	if (rows.some((row) => typeof row.value === 'object' && row.value !== null)) {
		const { columns: _none, ...listOptions } = options;
		return merge(rows, listOptions, ctx) ?? [];
	}
	const tipo = first.tipo ?? '';
	const model = columns.find((column) => column.tipo === tipo)?.model ?? '';
	const asRecords = rows.map((row, index) => ({
		...row,
		tipo,
		section_id: index,
		section_tipo: null,
	}));
	const merged = merge(asRecords, { ...options, columns: [{ tipo, model }] }, ctx) ?? [];
	const { section_id, section_tipo } = first;
	return merged.map((item) => ({ ...item, section_id, section_tipo }));
}

/** A merge step over composed rows, each language on its own (its rows are already complete). */
export function mergeComposedRows(
	atoms: MetaValueIR[],
	options: Record<string, unknown>,
	columns: readonly { tipo: string; model: string }[],
	ctx: ParserContext,
): MetaValueIR[] {
	const groups = groupedByLang(rowsOf(toItems(atoms)));
	return fromItems(groups.flatMap((rows) => mergeRows(rows, options, columns, ctx)));
}

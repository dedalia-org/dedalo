/**
 * Transform + column fan-out — DIFFUSION_SPEC §4.1 stage E and the per-column
 * half of stage F (DIFFUSION_PLAN D3-P1).
 *
 * This is the seam the legacy-fixture replay gate exercises: resolved value
 * atoms (MetaValueIR) run through the field's parser chain and land in a
 * per-column lang→string map (ColumnLangValues) that project/lang_ladder.ts
 * expands into per-lang rows. Behavior is a faithful port of the old engine's
 * PHASE 1 (oracle diffusion/api/v1/lib/diffusion_processor.ts:350-655) and its
 * parser-chain state machine (apply_parser_chain :873-1070):
 *
 * - chain steps with an `id` consume only the atoms whose ddo handle matches
 *   and park their result in per-id state — an EMPTY result too: the handle is
 *   then empty, never its unparsed value again (RDA-1242); id-less steps consume the combined
 *   state (or the last unmapped result) — :896-938;
 * - the DEFAULT COMPLETION collapses array-valued results: column-aware
 *   merge() when every merge column is covered (:1017-1034), else per-lang
 *   join by the last parser's records_separator (:1036-1064);
 * - fields with merge columns and NO parser auto-apply merge(columns,
 *   merge:'string') (:457-502); fields with neither parser nor columns take
 *   the join_items_to_string default (:594-608, oracle parser_text.ts:33-60);
 * - the fan-out stringifies per output_format (json/int/string — :438-455,
 *   :548-584) and stores 'nolan' values only when non-null (:452-454,:614-618).
 *
 * Everything here is PURE (no I/O, no clock): the resolver hands atoms already
 * read from the matrix, terms already prefetched on chain links.
 */

import { fromItems, toItems } from '../parsers/item_bridge.ts';
import { langViewsOf } from '../parsers/lang_views.ts';
import { merge } from '../parsers/parser_helper.ts';
import { recordSlotKey } from '../parsers/record_slot.ts';
import { RUNTIME_PARSERS } from '../parsers/registry.ts';
import type { MetaValueIR, ParserContext, ParserItem, ValueMeta } from '../parsers/types.ts';
import type { ParserStepConfig } from '../plan/types.ts';
import type { ColumnLangValues } from '../project/lang_ladder.ts';
import { NOLAN_KEY } from '../project/lang_ladder.ts';
import { areComposedRows, mergeComposedRows } from './composed_rows.ts';

/** One merge column: a leaf source component (oracle ctx.columns entry). */
export interface MergeColumnRef {
	tipo: string;
	model: string;
}

/**
 * A step fn implemented OUTSIDE the runtime parser registry — the resolver
 * passes its rewriter implementations here so recovered full chains (rewriter
 * + runtime steps, original ontology order) execute through one machine.
 */
export type ExtraStepFn = (
	values: MetaValueIR[],
	options: Record<string, unknown>,
	ctx: ParserContext,
) => MetaValueIR[];

/** How one field's atoms become one column (compiled off FieldPlan). */
export interface FieldTransformSpec {
	/** Ordered chain steps (runtime + resolver-provided rewriter fns). */
	transform: ParserStepConfig[];
	/** 'json' | 'int' | undefined (string) — FieldPlan.outputFormat. */
	outputFormat?: string;
	/** Leaf source columns; presence switches on the column-aware paths. */
	mergeColumns?: MergeColumnRef[];
	/** Extra fn table consulted before RUNTIME_PARSERS (rewriters). */
	extraFns?: ReadonlyMap<string, ExtraStepFn>;
	/** The column's type holds ONE value (INT, DATE…): a joined text would not fit it. */
	singleValued?: boolean;
}

/** Read an atom's provenance bag (stamped by the resolver / replay adapter). */
function metaOf(value: MetaValueIR): ValueMeta | undefined {
	return value.meta;
}

/** A relation atom as the oracle's wire carried it: its value null, its identity in provenance. */
function withoutValue(atom: MetaValueIR): MetaValueIR {
	return { kind: 'scalar', value: null, lang: atom.lang, meta: atom.meta } as MetaValueIR;
}

/** Normalize an atom/item lang to a ladder key (null/'lg-nolan' → nolan). */
function langKeyOf(lang: string | null | undefined): string {
	return !lang || lang === 'lg-nolan' ? NOLAN_KEY : lang;
}

/** Oracle val_str per output format (diffusion_processor.ts:548-573). */
function formatItemValue(value: unknown, outputFormat: string | undefined): string | null {
	if (value === null || value === undefined) return null;
	if (outputFormat === 'int') {
		const parsed = String(Number.parseInt(String(value), 10));
		return parsed === 'NaN' ? '0' : parsed;
	}
	if (outputFormat === 'json') {
		// Already-string values pass through (oracle: avoid double-encoding).
		return typeof value === 'string' ? value : JSON.stringify(value);
	}
	return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/**
 * v6's PER-SOURCE grouping, rebuilt from the atoms' chainGroup ordinal.
 *
 * resolve_value loops the field's own locator list and json_encodes EACH
 * source's result separately, then implodes the encoded arrays with ' | '
 * (class.diffusion_sql.php :5241-5299) — so one cell holds SEVERAL json arrays,
 * not one merged array (games.indexations_related: `[{…}] | [{…},{…}]`).
 * An empty source contributes nothing at all (:5264 skips '' / '[]' / '{}').
 *
 * Returns null when no atom carries an ordinal, so every other json column
 * keeps its existing single-array shape byte-for-byte. A single non-empty group
 * also serializes exactly as before.
 */
function groupedJsonOrNull(items: ParserItem[], separator: string): string | null {
	// EVERY atom must carry a group, or we do not group at all. A MIXED set
	// (some stamped, some not) used to keep the stamped ones and silently drop
	// the rest — section-label atoms are appended after the stamping block, and
	// only the FIRST chain step stamps, so a second root step's atoms vanished
	// from the column. Falling back to the flat join loses nothing.
	if (!items.every((item) => item.chainGroup !== undefined)) return null;
	const byGroup = new Map<number, unknown[]>();
	for (const item of items) {
		if (item.chainGroup === undefined) continue;
		const bucket = byGroup.get(item.chainGroup);
		const values = Array.isArray(item.value) ? item.value : [item.value];
		const kept = values.filter((entry) => entry !== null && entry !== undefined && entry !== '');
		if (bucket === undefined) byGroup.set(item.chainGroup, [...kept]);
		else bucket.push(...kept);
	}
	const parts: string[] = [];
	for (const ordinal of [...byGroup.keys()].sort((a, b) => a - b)) {
		const values = byGroup.get(ordinal) as unknown[];
		if (values.length === 0) continue; // v6 drops an empty source's slot
		parts.push(JSON.stringify(values));
	}
	return parts.length > 0 ? parts.join(separator) : null;
}

/** Oracle join_items_to_string (parser_text.ts:33-60): the no-parser default. */
function joinItemsToString(items: ParserItem[]): string | null {
	if (items.length === 0) return null;
	const parts: string[] = [];
	for (const item of items) {
		const value = item.value;
		if (value === null || value === undefined) continue;
		if (Array.isArray(value)) {
			const joined = value
				.filter((entry) => entry !== null && entry !== undefined && entry !== '')
				.map((entry) => stringifyLoose(entry))
				.join(', ');
			if (joined) parts.push(joined);
		} else {
			const single = stringifyLoose(value);
			if (single) parts.push(single);
		}
	}
	return parts.length === 0 ? null : parts.join(' | ');
}

/** Oracle stringify_value shape for join contexts (item_bridge.stringifyValue twin). */
function stringifyLoose(value: unknown): string {
	if (typeof value === 'string') return value;
	if (typeof value === 'number') return String(value);
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (Array.isArray(value)) return value.map((entry) => stringifyLoose(entry)).join(', ');
	if (typeof value === 'object' && value !== null) return JSON.stringify(value);
	return '';
}

/**
 * inject_columns_into_parser (oracle :839-860): merge columns + main_lang are
 * injected into every step's options — EXCEPT a merge(unique) step, which is a
 * value dedupe, not a column merge (injecting columns would derail it).
 */
function injectStepOptions(
	step: ParserStepConfig,
	spec: FieldTransformSpec,
	ctx: ParserContext,
): Record<string, unknown> {
	const options = step.options ?? {};
	if (spec.mergeColumns === undefined || spec.mergeColumns.length === 0) return options;
	if (step.fn === 'parser_helper::merge' && options.merge === 'unique') return options;
	const injected: Record<string, unknown> = { ...options, columns: spec.mergeColumns };
	if (ctx.mainLang) injected.main_lang = ctx.mainLang;
	return injected;
}

/** Resolve a step fn: resolver-provided rewriters first, then the registry. */
function stepFnOf(fn: string, spec: FieldTransformSpec): ExtraStepFn {
	const extra = spec.extraFns?.get(fn);
	if (extra !== undefined) return extra;
	const runtime = RUNTIME_PARSERS.get(fn);
	if (runtime !== undefined) return runtime as ExtraStepFn;
	// The plan compiler guarantees only registered fns survive; reaching here
	// means a recovered chain carries an unimplemented fn — fail loud.
	throw new Error(`diffusion transform: no implementation for parser fn '${fn}'`);
}

/** The linked record an atom was read from; undefined when it carries none. */
function recordKeyOf(atom: MetaValueIR): string | undefined {
	const meta = metaOf(atom);
	if (meta?.sectionId == null) return undefined;
	return recordSlotKey({ section_id: meta.sectionId, section_tipo: meta.sectionTipo ?? null });
}

/** Each linked record's position: the order its first atom was read in. */
function readOrderOf(values: readonly MetaValueIR[]): Map<string | undefined, number> {
	const order = new Map<string | undefined, number>();
	for (const atom of values) {
		const key = recordKeyOf(atom);
		if (key !== undefined && !order.has(key)) order.set(key, order.size);
	}
	return order;
}

/**
 * The parked per-handle results (their handle stamped back) plus the original atoms whose handle was
 * never parked — IN THE ORDER THE RECORDS WERE READ. Parked results used to go first, so a parser on
 * one handle moved every record holding that handle to the front of the column
 * (WC-2026-12-23-diffusion-handle-parser-record-order). The order inside one record is unchanged,
 * and an atom of no known record keeps its place at the front.
 */
function combineParked(state: Map<string, MetaValueIR[]>, values: MetaValueIR[]): MetaValueIR[] {
	const combined: MetaValueIR[] = [];
	for (const [key, parked] of state) {
		for (const atom of parked) combined.push({ ...atom, meta: { ...atom.meta, sourceId: key } });
	}
	for (const atom of values) {
		const sourceId = metaOf(atom)?.sourceId;
		if (sourceId != null && !state.has(String(sourceId))) combined.push(atom);
	}
	const readOrder = readOrderOf(values);
	const rank = (atom: MetaValueIR): number => readOrder.get(recordKeyOf(atom)) ?? -1;
	return combined.sort((a, b) => rank(a) - rank(b));
}

/**
 * The parser-chain state machine (oracle apply_parser_chain :873-1070) over
 * typed atoms. Returns null for the oracle's "no data" outcome.
 */
export function runFieldTransform(
	values: MetaValueIR[],
	spec: FieldTransformSpec,
	ctx: ParserContext,
): MetaValueIR[] | null {
	if (spec.transform.length === 0) return values;

	const state = new Map<string, MetaValueIR[]>();
	let lastUnmapped: MetaValueIR[] = values;
	let lastOptions: Record<string, unknown> = {};

	for (const step of spec.transform) {
		if (!step.fn) continue;

		let input: MetaValueIR[];
		if (step.id !== undefined && step.id !== '') {
			// id step: parked state wins, else the original atoms with that handle.
			input =
				state.get(step.id) ??
				values.filter((atom) => String(metaOf(atom)?.sourceId ?? '') === step.id);
		} else if (state.size > 0) {
			// null-handle atoms stay out (oracle :904-934 — already visible to every id step)
			input = combineParked(state, values);
			state.clear();
		} else {
			input = lastUnmapped;
		}

		const fn = stepFnOf(step.fn, spec);
		// PHP datum contract for merge: a raw relation locator's entry VALUE is
		// null — its identity travels in provenance (process_datum :1204-1208).
		// The item bridge materializes chain links into values for the locator
		// projections; merge is NOT one of them, and a locator-array value would
		// corrupt its slots ('[object Object]' where the oracle emits '').
		const effectiveInput =
			step.fn === 'parser_helper::merge'
				? input.map((atom) => (atom.kind === 'chain' ? withoutValue(atom) : atom))
				: input;
		const result =
			MERGE_STEPS.has(step.fn) && areComposedRows(input, values)
				? mergeComposedRows(input, mergeOptionsOf(step), spec.mergeColumns ?? [], ctx)
				: fn(effectiveInput, injectStepOptions(step, spec, ctx), ctx);

		if (step.id !== undefined && step.id !== '') {
			state.set(step.id, result);
			if (result.length > 0) lastOptions = step.options ?? {};
			continue;
		}
		// oracle: null result on an id-less step aborts the whole chain.
		if (result.length === 0) return null;
		lastOptions = step.options ?? {};
		lastUnmapped = result;
	}

	// End of chain with parked state: combine + re-integrate (oracle :971-998).
	if (state.size > 0) return combineParked(state, values);

	return applyDefaultCompletion(
		lastUnmapped,
		completionSpecOf(lastUnmapped, values, spec),
		ctx,
		lastOptions,
	);
}

/** The merge step and its alias. */
const MERGE_STEPS: ReadonlySet<string> = new Set([
	'parser_helper::merge',
	'parser_text::default_join',
]);

/** A merge step's own options, with the style `default_join` stands for. */
function mergeOptionsOf(step: ParserStepConfig): Record<string, unknown> {
	const options = step.options ?? {};
	return step.fn === 'parser_text::default_join' ? { ...options, merge: 'string' } : options;
}

/**
 * Composed rows complete WITHOUT the leaf columns (they belong to none of them, composed_rows.ts):
 * joined per language by the last step's records_separator. One text row of a one-column field is
 * that column's value, and keeps the column's completion.
 */
function completionSpecOf(
	current: MetaValueIR[],
	values: MetaValueIR[],
	spec: FieldTransformSpec,
): FieldTransformSpec {
	if (!areComposedRows(current, values)) return spec;
	const oneTextEach = toItems(current).every(
		({ value }) => Array.isArray(value) && value.length === 1 && typeof value[0] === 'string',
	);
	return spec.mergeColumns?.length === 1 && oneTextEach ? spec : { ...spec, mergeColumns: [] };
}

/**
 * DEFAULT COMPLETION (oracle :1000-1067): array-valued results are collapsed —
 * column-aware merge when every merge column is covered by an output tipo,
 * else per-lang join with the last step's records_separator.
 */
function applyDefaultCompletion(
	current: MetaValueIR[],
	spec: FieldTransformSpec,
	ctx: ParserContext,
	lastOptions: Record<string, unknown>,
): MetaValueIR[] {
	if (current.length === 0) return current;
	if (!toItems(current).some((item) => isListValue(item.value))) return current;
	return collapsePerLang(current, spec, ctx, lastOptions);
}

/** A non-empty list of anything — numbers too: a record address is an INT (RDA-621). */
function isListValue(value: unknown): boolean {
	return Array.isArray(value) && value.length > 0 && (value[0] ?? null) !== null;
}

/** The completion itself: every language's values become ONE value. */
function collapsePerLang(
	current: MetaValueIR[],
	spec: FieldTransformSpec,
	ctx: ParserContext,
	lastOptions: Record<string, unknown>,
): MetaValueIR[] {
	const items = toItems(current);
	const columns = spec.mergeColumns;
	if (columns !== undefined && columns.length > 0 && spec.outputFormat !== 'json') {
		const outputTipos = new Set(items.map((item) => item.tipo).filter(Boolean));
		const allCovered = columns.every((column) => outputTipos.has(column.tipo));
		if (allCovered) {
			const mergeOptions: Record<string, unknown> = { columns, merge: 'string' };
			if (ctx.mainLang) mergeOptions.main_lang = ctx.mainLang;
			const merged = merge(items, mergeOptions, ctx);
			if (merged !== null && merged.length > 0) return itemsToAtoms(merged);
			return current;
		}
	}

	// No columns (or not fully covered): group by lang, flatten array values,
	// join with the last parser's records_separator (json keeps the array).
	const langGroups = new Map<string, ParserItem[]>();
	for (const item of items) {
		const key = item.lang ?? '__nolan__';
		const group = langGroups.get(key);
		if (group === undefined) langGroups.set(key, [item]);
		else group.push(item);
	}
	const separator = (lastOptions.records_separator as string | undefined) ?? ' | ';
	const collapsed: ParserItem[] = [];
	for (const [key, group] of langGroups) {
		// Array entries stay RAW (oracle :1050-1053 spreads item.value verbatim):
		// json output must JSON.stringify locator OBJECTS, not their String()
		// form — coercing here turned dd_relations into '["[object Object]"]'.
		// Scalar values BESIDE arrays keep the oracle's String() coercion (:1055);
		// scalars alone keep their type (two split ids are [1,2], as unsplit).
		const besideArrays = group.some((item) => Array.isArray(item.value));
		const flat: unknown[] = group.flatMap((item) => {
			if (Array.isArray(item.value)) return item.value.filter((entry) => !isEmptyValue(entry));
			if (isEmptyValue(item.value)) return [];
			return [besideArrays ? String(item.value) : item.value];
		});
		const first = group[0] as ParserItem;
		const grouped = spec.outputFormat === 'json' ? groupedJsonOrNull(group, separator) : null;
		collapsed.push({
			...first,
			lang: key === '__nolan__' ? null : key,
			value: grouped ?? (spec.outputFormat === 'json' ? flat : flat.join(separator)),
		});
	}
	return itemsToAtoms(collapsed);
}

function isEmptyValue(value: unknown): boolean {
	return value === null || value === undefined || value === '';
}

/** How many of the atoms each language key holds. */
function countPerLang(atoms: readonly MetaValueIR[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const atom of atoms) {
		const key = langKeyOf(atom.lang);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return counts;
}

/**
 * ONE value per language before the fan-out: a cell holds one, and the fan-out writes by language,
 * so of several values only the last linked record's was published (RDA-621). Several values are
 * collapsed by the completion's rule; an empty one beside others is no value. A column that holds
 * one number or date (`singleValued`, format 'int') keeps the last, as before: it takes no list.
 */
function oneValuePerLang(
	atoms: MetaValueIR[],
	spec: FieldTransformSpec,
	ctx: ParserContext,
): MetaValueIR[] {
	if (spec.singleValued === true || spec.outputFormat === 'int') return atoms;
	const items = toItems(atoms);
	const filled = countPerLang(atoms.filter((_, index) => !isEmptyValue(items[index]?.value)));
	const kept = atoms.filter(
		(atom, index) => !isEmptyValue(items[index]?.value) || !filled.has(langKeyOf(atom.lang)),
	);
	const shared = new Set([...filled].filter(([, count]) => count > 1).map(([key]) => key));
	if (shared.size === 0) return kept;
	const several = kept.filter((atom) => shared.has(langKeyOf(atom.lang)));
	const single = kept.filter((atom) => !shared.has(langKeyOf(atom.lang)));
	const lastOptions = spec.transform.at(-1)?.options ?? {};
	return [...single, ...collapsePerLang(several, spec, ctx, lastOptions)];
}

/** Items back to atoms, keeping provenance (item_bridge.fromItems inline twin). */
function itemsToAtoms(items: ParserItem[]): MetaValueIR[] {
	return items.map((item) => {
		const lang = !item.lang || item.lang === 'lg-nolan' ? null : item.lang;
		const meta: ValueMeta = {};
		if (item.id !== null && item.id !== undefined) meta.sourceId = item.id;
		if (item.tipo !== null && item.tipo !== undefined) meta.tipo = item.tipo;
		if (item.section_id !== null && item.section_id !== undefined) meta.sectionId = item.section_id;
		if (item.section_tipo !== null && item.section_tipo !== undefined) {
			meta.sectionTipo = item.section_tipo;
		}
		const raw = item.value;
		const atom: MetaValueIR =
			raw === null ||
			raw === undefined ||
			typeof raw === 'string' ||
			typeof raw === 'number' ||
			typeof raw === 'boolean'
				? { kind: 'scalar', value: raw ?? null, lang }
				: { kind: 'json', value: raw, lang };
		if (Object.keys(meta).length > 0) atom.meta = meta;
		return atom;
	});
}

/** Source atoms as each language shows them: a neutral source stands in every one (lang_views.ts). */
function shownPerLang(atoms: MetaValueIR[], ctx: ParserContext): MetaValueIR[] {
	const views = langViewsOf(toItems(atoms), ctx.mainLang ?? null);
	return fromItems(views.flatMap(({ lang, items }) => items.map((item) => ({ ...item, lang }))));
}

/**
 * One field's resolved atoms → its ColumnLangValues (the PHASE-1 outcome for
 * one column). The FOUR oracle paths, selected exactly like process_record:
 *
 * 1. parser chain present → runFieldTransform + per-item fan-out;
 * 2. merge columns, no parser, json output → direct fan-out (:467-475);
 * 3. merge columns, no parser → auto merge(columns, merge:'string') (:476-501);
 * 4. neither → per-lang join_items_to_string / int / json (:594-608).
 */
export function fieldValuesToColumn(
	values: MetaValueIR[],
	spec: FieldTransformSpec,
	ctx: ParserContext,
): ColumnLangValues {
	const langValues: ColumnLangValues = new Map();
	if (values.length === 0) return langValues;

	const setLangValue = (lang: string | null | undefined, value: string | null): void => {
		const key = langKeyOf(lang);
		// nolan is stored only when non-null: a nolan null would block the
		// main-lang fallback in the ladder (oracle :614-618).
		if (key !== NOLAN_KEY || value !== null) langValues.set(key, value);
	};

	if (spec.transform.length > 0) {
		const result = runFieldTransform(values, spec, ctx);
		if (result === null) return langValues;
		for (const atom of toItems(oneValuePerLang(result, spec, ctx))) {
			setLangValue(atom.lang, formatItemValue(atom.value, spec.outputFormat));
		}
		return langValues;
	}

	// NO-parser paths see the oracle wire shape: a relation/portal group's
	// VALUE is null — the locator lives in the item's provenance fields
	// (PHP datum contract; the bridge materializes links only for the locator
	// parsers). Without this, a bare relation field would join locator objects
	// instead of reproducing the oracle's empty slots.
	const items = toItems(values).map((item, index) =>
		values[index]?.kind === 'chain' ? { ...item, value: null } : item,
	);

	if (spec.mergeColumns !== undefined && spec.mergeColumns.length > 0) {
		if (spec.outputFormat === 'json') {
			// json + columns: fan out raw values; stringify preserves structure.
			const atoms = values.map((atom) => (atom.kind === 'chain' ? withoutValue(atom) : atom));
			for (const item of toItems(oneValuePerLang(shownPerLang(atoms, ctx), spec, ctx))) {
				if (item.value === null || item.value === undefined) continue;
				const value = typeof item.value === 'string' ? item.value : JSON.stringify(item.value);
				langValues.set(langKeyOf(item.lang), value);
			}
			return langValues;
		}
		const mergeOptions: Record<string, unknown> = { columns: spec.mergeColumns, merge: 'string' };
		if (ctx.mainLang) mergeOptions.main_lang = ctx.mainLang;
		const merged = merge(items, mergeOptions, ctx);
		if (merged !== null) {
			for (const item of merged) {
				setLangValue(item.lang, formatItemValue(item.value, spec.outputFormat));
			}
		}
		return langValues;
	}

	// Standard mode: the oracle parsed per lang group; without a parser the
	// grouping only decides which lang key each joined value lands under.
	const langGroups = new Map<string | null, ParserItem[]>();
	for (const item of items) {
		const key = !item.lang || item.lang === 'lg-nolan' ? null : item.lang;
		const group = langGroups.get(key);
		if (group === undefined) langGroups.set(key, [item]);
		else group.push(item);
	}
	for (const [lang, group] of langGroups) {
		let columnValue: string | null;
		if (spec.outputFormat === 'json') {
			columnValue =
				groupedJsonOrNull(group, ' | ') ?? JSON.stringify(group.flatMap((item) => item.value));
		} else if (spec.outputFormat === 'int') {
			const parsed = String(Number.parseInt(String(group[0]?.value), 10));
			columnValue = parsed === 'NaN' ? '0' : parsed;
		} else {
			columnValue = joinItemsToString(group);
		}
		setLangValue(lang, columnValue);
	}
	return langValues;
}

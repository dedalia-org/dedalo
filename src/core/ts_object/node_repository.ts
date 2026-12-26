/**
 * TS_NODE_REPOSITORY (PHP core/ts_object/class.ts_node_repository.php) — batched,
 * read-only access to the raw matrix rows behind thesaurus tree nodes.
 *
 * The tree hot path needs, per child node: its sibling ORDER value and its
 * IS_INDEXABLE flag; and per grandchild: its IS_DESCRIPTOR flag. Rather than one
 * component load per node (N+1), this repository issues ONE SQL query per
 * section_tipo group, reading the SAME raw JSONB values the components would:
 *   - order:        number  -> {order_tipo}       -> value paired to the parent
 *   - is_indexable: relation -> {is_indexable_tipo} -> [0].section_id === 1
 *   - is_descriptor: relation -> {is_descriptor_tipo} -> [0].section_id (1|2)
 *
 * BATCH-FIRST, NO LEGACY FALLBACK (plan decision 3): PHP's null→component-path
 * fallback is not ported (TS has no component machinery; both PHP paths yield the
 * same values). PHP's partial-data semantics ARE folded in:
 *   - missing row  → {order:null, is_indexable:false}
 *   - fetchNodeInfo: an unresolvable section (bad table/tipo grammar) THROWS
 *   - batchDescriptorFlags: an unresolvable section per-tipo → null-skip (not abort)
 *
 * PHP anchors: fetch_node_info (:70), batch_descriptor_flags (:262),
 * format_number_value (:378), pick_order_value_for_parent (:466).
 */

import {
	formatNumber,
	NUMBER_FORMAT_NONE,
	type NumberFormatSource,
	numberFormatOf,
	resolveNumberFormat,
} from '../components/component_number/number_format.ts';
import { pickOrderValueForParent } from '../concepts/parent_order.ts';
import { int4RowIds } from '../concepts/section_id.ts';
import { isMatrixTable, type MatrixTableName } from '../db/matrix.ts';
import { sql } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { getMatrixTableFromTipo, getModelByTipo, getNode } from '../ontology/resolver.ts';
import { getSectionMap } from '../ontology/section_map.ts';

/**
 * A node locator (section coords).
 *
 * KEPT UNION (WC-2026-08-10-section-id-int-canonical): the batch feeders hand
 * this interface RAW STORED locators — the `link_children` / portal arrays read
 * straight off unswept jsonb, plus the dd_ts_api mode-B `children` list — so a
 * pre-sweep string id legitimately arrives here. groupLocators is the tolerance
 * point: it validates and trunc-casts, throwing on anything that is not an
 * address. Never narrow this without first narrowing what feeds it.
 */
export interface NodeLocator {
	section_tipo?: string;
	section_id?: number | string;
	[extra: string]: unknown;
}

/** One resolved node's batched info. */
export interface NodeInfo {
	order: number | string | null;
	is_indexable: boolean;
}

/**
 * The RECORD table a tree node's section lives in — branded, so the statements
 * below interpolate a proven identifier (plan Q5.1, P2-11). The repository reads
 * record columns (`number`, `relation`), so a section whose store is not a
 * matrix record table (the dd15 log store, an unresolvable section) is refused
 * here, naming the door, never queried.
 */
async function nodeRecordTable(sectionTipo: string, door: string): Promise<MatrixTableName> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null || !isMatrixTable(table)) {
		throw new DedaloError('request.invalid_tipo', {
			message: `${door}: no matrix table for section '${sectionTipo}' (none, or not a record table)`,
			coordinates: { section_tipo: sectionTipo },
		});
	}
	return table;
}

/** PHP safe_tipo: the tipo grammar `[a-z]+[0-9]+`. */
const TIPO_GRAMMAR = /^[a-z]+[0-9]+$/;
function safeTipo(tipo: string): string | null {
	return TIPO_GRAMMAR.test(tipo) ? tipo : null;
}

/**
 * Group locators by section_tipo, validating shape. Throws on a malformed
 * locator (PHP returns null → caller falls back; TS has no fallback path, so a
 * bad shape is a hard error the caller must surface).
 */
function groupLocators(locators: NodeLocator[]): Map<string, number[]> {
	const groups = new Map<string, number[]>();
	for (const locator of locators) {
		const sectionTipo = locator.section_tipo;
		const sectionId = locator.section_id;
		if (
			typeof sectionTipo !== 'string' ||
			sectionId === undefined ||
			sectionId === null ||
			!Number.isFinite(Number(sectionId))
		) {
			throw new DedaloError('section.bad_locators', {
				message: 'ts_node_repository: invalid locator (missing section_tipo/section_id)',
			});
		}
		const list = groups.get(sectionTipo) ?? [];
		list.push(Math.trunc(Number(sectionId)));
		groups.set(sectionTipo, list);
	}
	return groups;
}

/**
 * FORMAT_NUMBER_VALUE (PHP :378): the order value as a component read carries it
 * — component_number's format law (`component_number/number_format.ts`, T1-40),
 * the ONE copy shared with the save door. v6 empty semantics: null / '' / false
 * → null, but `0` and `'0'` are the number 0 (frozen v7's `empty()` also nulled
 * `'0'` — a regression vs v6). A string is read as PHP `(float)` reads it
 * (leading number); one with no number at all is no order (null).
 */
export function formatNumberValue(value: unknown, format: NumberFormatSource): number | null {
	if (value === null || value === undefined || value === '' || value === false) {
		return null;
	}
	const numeric = typeof value === 'string' ? Number.parseFloat(value.trim()) : Number(value);
	return Number.isFinite(numeric) ? formatNumber(numeric, resolveNumberFormat(format)) : null;
}

/**
 * The order component's number format (type/precision from the order node's
 * props), resolved LAZILY (T1-40 review): a malformed order node refuses
 * (`ontology.invalid_node`) only when a row carries an order value to format —
 * never eagerly for a whole section group (PHP failed per formatted value).
 */
async function orderFormatSource(orderTipo: string | null): Promise<NumberFormatSource> {
	if (orderTipo === null) return NUMBER_FORMAT_NONE;
	const properties = (await getNode(orderTipo))?.properties ?? null;
	return () => numberFormatOf(properties, orderTipo);
}

/** The component_relation_parent tipo of a child section (resolved by walk). */
async function parentRelationTipo(sectionTipo: string): Promise<string | null> {
	const { getParentTipo } = await import('../relations/children.ts');
	return getParentTipo(sectionTipo);
}

/**
 * FETCH_NODE_INFO (PHP :70): resolve order + is_indexable for a set of locators,
 * one query per section_tipo group. Order is parent-aware when `parentLocator` is
 * given (dataframe entry paired to that parent). Missing rows fill in
 * {order:null, is_indexable:false}. Throws on an unresolvable section (bad
 * table/tipo grammar) — no legacy fallback in TS.
 */
export async function fetchNodeInfo(
	locators: NodeLocator[],
	parentLocator: NodeLocator | null = null,
): Promise<Map<string, NodeInfo>> {
	const groups = groupLocators(locators);
	const info = new Map<string, NodeInfo>();

	for (const [sectionTipo, sectionIds] of groups) {
		const table = await nodeRecordTable(sectionTipo, 'fetch_node_info');

		const sectionMap = await getSectionMap(sectionTipo);
		const thesaurus = (sectionMap?.thesaurus ?? {}) as {
			order?: unknown;
			is_indexable?: unknown;
		};
		const orderTipo = typeof thesaurus.order === 'string' ? thesaurus.order : null;
		const isIndexableTipo =
			typeof thesaurus.is_indexable === 'string' ? thesaurus.is_indexable : null;
		const safeOrderTipo = orderTipo !== null ? safeTipo(orderTipo) : null;
		const safeIndexableTipo = isIndexableTipo !== null ? safeTipo(isIndexableTipo) : null;
		if (
			(orderTipo !== null && safeOrderTipo === null) ||
			(isIndexableTipo !== null && safeIndexableTipo === null)
		) {
			throw new DedaloError('ontology.invalid_node', {
				message: `fetch_node_info: invalid tipo grammar in section_map of '${sectionTipo}'`,
				coordinates: { section_tipo: sectionTipo },
			});
		}

		const orderNumberFormat = await orderFormatSource(safeOrderTipo);

		// is_indexable section-level rules (PHP: roots never indexable; unresolved model → false).
		const indexablePossible =
			safeIndexableTipo !== null &&
			!sectionTipo.startsWith('hierarchy') &&
			!sectionTipo.startsWith('ontology') &&
			(await getModelByTipo(sectionTipo)) !== null;

		// parent-aware order: read the whole order + parent-relation arrays and
		// resolve per-row via pickOrderValueForParent.
		let parentAware = parentLocator !== null && safeOrderTipo !== null;
		let safeParentRelTipo: string | null = null;
		if (parentAware) {
			const relTipo = await parentRelationTipo(sectionTipo);
			safeParentRelTipo = relTipo !== null ? safeTipo(relTipo) : null;
			if (safeParentRelTipo === null) parentAware = false;
		}

		const orderSelect =
			parentAware && safeOrderTipo !== null && safeParentRelTipo !== null
				? `"number"->'${safeOrderTipo}' AS order_arr, relation->'${safeParentRelTipo}' AS parent_arr`
				: `${safeOrderTipo !== null ? `"number"->'${safeOrderTipo}'->0->>'value'` : 'NULL'} AS order_value`;
		const indexableSelect =
			safeIndexableTipo !== null ? `relation->'${safeIndexableTipo}'->0->>'section_id'` : 'NULL';

		const rows = (await sql.unsafe(
			`SELECT section_id, ${orderSelect}, ${indexableSelect} AS indexable_value
			 FROM "${table}"
			 WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
			// THE INT4 ROW-ID LAW (concepts/section_id.ts): a stored past-int4 id
			// names no row — dropped, never a cast that aborts the batch (22003)
			[sectionTipo, `{${int4RowIds(sectionIds).join(',')}}`],
		)) as Record<string, unknown>[];

		for (const row of rows) {
			let orderValue: unknown;
			if (parentAware && parentLocator !== null) {
				const orderItems = Array.isArray(row.order_arr)
					? (row.order_arr as Record<string, unknown>[])
					: [];
				const parentItems = Array.isArray(row.parent_arr)
					? (row.parent_arr as Record<string, unknown>[])
					: [];
				orderValue = pickOrderValueForParent(
					orderItems,
					parentItems,
					String(parentLocator.section_tipo),
					Math.trunc(Number(parentLocator.section_id)),
				);
			} else {
				orderValue = row.order_value ?? null;
			}
			const formatted = formatNumberValue(orderValue, orderNumberFormat);
			const isIndexable =
				indexablePossible &&
				row.indexable_value !== null &&
				row.indexable_value !== undefined &&
				Math.trunc(Number(row.indexable_value)) === 1;
			info.set(`${sectionTipo}_${row.section_id}`, { order: formatted, is_indexable: isIndexable });
		}

		// missing rows → order null, not indexable.
		for (const sectionId of sectionIds) {
			const key = `${sectionTipo}_${sectionId}`;
			if (!info.has(key)) info.set(key, { order: null, is_indexable: false });
		}
	}

	return info;
}

/**
 * BATCH_DESCRIPTOR_FLAGS (PHP :262): resolve is_descriptor (1=descriptor,
 * 2=non-descriptor) for a set of locators, one query per section_tipo group.
 * Sections whose model or is_descriptor tipo cannot be resolved get null flags
 * (per-section null-skip, NOT a batch abort — the divergence from fetchNodeInfo).
 * A bad tipo grammar / missing table still throws.
 */
export async function batchDescriptorFlags(
	locators: NodeLocator[],
): Promise<Map<string, number | null>> {
	const groups = groupLocators(locators);
	const flags = new Map<string, number | null>();

	for (const [sectionTipo, sectionIds] of groups) {
		const model = await getModelByTipo(sectionTipo);
		if (model === null) {
			for (const sectionId of sectionIds) flags.set(`${sectionTipo}_${sectionId}`, null);
			continue;
		}
		const sectionMap = await getSectionMap(sectionTipo);
		const thesaurus = (sectionMap?.thesaurus ?? {}) as { is_descriptor?: unknown };
		const isDescriptorTipo =
			typeof thesaurus.is_descriptor === 'string' ? thesaurus.is_descriptor : null;
		if (isDescriptorTipo === null) {
			for (const sectionId of sectionIds) flags.set(`${sectionTipo}_${sectionId}`, null);
			continue;
		}
		const safeDescriptorTipo = safeTipo(isDescriptorTipo);
		if (safeDescriptorTipo === null) {
			throw new DedaloError('ontology.invalid_node', {
				message: `batch_descriptor_flags: invalid tipo '${isDescriptorTipo}'`,
				coordinates: { section_tipo: sectionTipo, is_descriptor_tipo: isDescriptorTipo },
			});
		}
		const table = await nodeRecordTable(sectionTipo, 'batch_descriptor_flags');

		const rows = (await sql.unsafe(
			`SELECT section_id, relation->'${safeDescriptorTipo}'->0->>'section_id' AS descriptor_value
			 FROM "${table}"
			 WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
			// THE INT4 ROW-ID LAW (concepts/section_id.ts): a stored past-int4 id
			// names no row — dropped, never a cast that aborts the batch (22003)
			[sectionTipo, `{${int4RowIds(sectionIds).join(',')}}`],
		)) as { section_id: number; descriptor_value: string | null }[];

		for (const row of rows) {
			flags.set(
				`${sectionTipo}_${row.section_id}`,
				row.descriptor_value !== null ? Math.trunc(Number(row.descriptor_value)) : null,
			);
		}
		for (const sectionId of sectionIds) {
			const key = `${sectionTipo}_${sectionId}`;
			if (!flags.has(key)) flags.set(key, null);
		}
	}

	return flags;
}

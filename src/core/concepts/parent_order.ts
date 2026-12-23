import { compareLocators, type Locator } from './locator.ts';

type Item = Readonly<Record<string, unknown>>;

/** Do these two values address this parent? (The locator law: a stored '5' is 5.) */
function isParent(tipo: unknown, id: unknown, parentTipo: string, parentId: number): boolean {
	return compareLocators(
		{ section_tipo: tipo, section_id: id } as Locator,
		{ section_tipo: parentTipo, section_id: parentId } as unknown as Locator,
		['section_tipo', 'section_id'],
	);
}

/** The id of the locator that links a child to this parent (its order's pairing key), or 0. */
function parentLinkId(parentItems: readonly Item[], parentTipo: string, parentId: number): number {
	const link = parentItems.find(
		(loc) =>
			loc?.id !== undefined && isParent(loc.section_tipo, loc.section_id, parentTipo, parentId),
	);
	return link === undefined ? 0 : Math.trunc(Number(link.id));
}

/** `id` is the written pairing field; `id_key` first, for a row that carries PHP's name for it. */
function pairedWith(item: Item, linkId: number): boolean {
	const key = item?.id_key ?? item?.id;
	return linkId > 0 && key !== undefined && Math.trunc(Number(key)) === linkId;
}

function namesParent(item: Item, parentTipo: string, parentId: number): boolean {
	return isParent(item?.section_tipo_key, item?.section_id_key, parentTipo, parentId);
}

/** No pairing key of ANY generation. */
function isUnkeyed(item: Item): boolean {
	return [item?.id, item?.id_key, item?.section_id_key].every((key) => key === undefined);
}

/**
 * PICK_ORDER_VALUE_FOR_PARENT (PHP :466): select a child's order value under a
 * specific parent from its order dataframe. Priority: (1) id-keyed entry paired
 * to the parent-link locator item id; (2) legacy section-coords entry
 * (section_tipo_key/section_id_key); (3) legacy unkeyed single value; else the
 * first entry. Reading index 0 blindly is the reorder-does-not-persist bug.
 *
 * The pairing key of a keyed entry is the item's `id` — the field BOTH engines'
 * write paths produce (PHP trait.dataframe_common::add_value_by_id_key writes
 * `{value, id}`; TS relations/dataframe.ts addInlineValueByIdKey likewise).
 * PHP's picker matches `$item->id_key`, a field no write path has ever written,
 * so for a multi-item dataframe (multi-parent / moved node) it falls through to
 * the unkeyed scan and returns the FIRST item's stale value — the
 * reorder-reverts-on-reload bug. Deliberate divergence: WC-015.
 *
 * THE ONE RULE (WC-2026-09-05-children-order-one-rule): the tree
 * (ts_object/node_repository.ts), the children engine (relations/children.ts) and the
 * parent engine (relations/parent.ts) all ask it here, a leaf none of them has to reach
 * another for. Step 3 plus the first-entry fallback preserve the POSITIONAL v6 read
 * (mht160/6).
 */
export function pickOrderValueForParent(
	orderItems: readonly Record<string, unknown>[],
	parentItems: readonly Record<string, unknown>[],
	parentTipo: string,
	parentId: number,
): unknown {
	const linkId = parentLinkId(parentItems, parentTipo, parentId);
	const picked =
		orderItems.find((item) => pairedWith(item, linkId)) ??
		orderItems.find((item) => namesParent(item, parentTipo, parentId)) ??
		orderItems.find(isUnkeyed) ??
		orderItems[0];
	return picked?.value ?? null;
}

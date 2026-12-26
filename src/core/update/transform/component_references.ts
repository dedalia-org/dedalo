/**
 * THE REFERENCES TO ONE VALUE of a record, through move_to_portal: the source record
 * stays, but some of its components' values now live on another record. An index or a tag
 * locator names the value itself — `{section_tipo, section_id, component_tipo, tag_id}` —
 * so it must follow the value, in records, in text marks and in the history; a locator to
 * the record alone stays with the record. And a moved relation value's own back-references
 * (`from_component_tipo`, a frame's `main_component_tipo`) name its new component.
 */

import { movableSectionIdOf } from '../../concepts/section_id.ts';
import { type AddressMap, addressKey } from './address_map.ts';
import { changedText, type RewrittenValue } from './reference_walk.ts';
import { moveMarkAddresses } from './text_marks.ts';

type Node = Record<string, unknown>;

/** Every node of a decoded value (objects only), depth first. */
function eachObject(value: unknown, visit: (node: Node) => boolean): boolean {
	if (value === null || typeof value !== 'object') return false;
	let changed = Array.isArray(value) ? false : visit(value as Node);
	for (const item of Object.values(value)) changed = eachObject(item, visit) || changed;
	return changed;
}

/** A decoded value with every string in it (keys aside) through `map`. */
function mapStrings(value: unknown, map: (text: string) => string): unknown {
	if (typeof value === 'string') return map(value);
	if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
	if (value === null || typeof value !== 'object') return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, mapStrings(item, map)]),
	);
}

/** Point one component-level locator at the value's new address. */
function follow(node: Node, map: AddressMap): boolean {
	const { component_tipo: componentTipo, section_tipo: sectionTipo, section_id: id } = node;
	const sectionId = movableSectionIdOf(id);
	if (typeof componentTipo !== 'string' || typeof sectionTipo !== 'string' || sectionId === null)
		return false;
	const to = map.records.get(addressKey({ componentTipo, sectionTipo, sectionId }));
	if (to === undefined) return false;
	node.component_tipo = to.componentTipo;
	node.section_tipo = to.sectionTipo;
	node.section_id = typeof id === 'string' ? String(to.sectionId) : to.sectionId;
	return true;
}

/** A stored value with every reference to a moved value following it; null: none does. */
export function followedReferences(text: string, map: AddressMap): RewrittenValue | null {
	const decoded = JSON.parse(text) as unknown;
	const followed = (node: unknown): boolean => eachObject(node, (one) => follow(one, map));
	followed(decoded);
	const tipos = new Set([...map.records.keys()].map((key) => key.slice(0, key.indexOf('_'))));
	let unreadable = 0;
	const marks = (value: string): string => {
		let next = value;
		for (const tipo of tipos) {
			if (!next.includes(`'${tipo}'`) && !next.includes(`"${tipo}"`)) continue;
			const moved = moveMarkAddresses(next, tipo, followed);
			next = moved.text;
			unreadable += moved.unreadable;
		}
		return next;
	};
	const next = changedText(text, mapStrings(decoded, marks));
	return next === text && unreadable === 0 ? null : { text: next, unreadableMarks: unreadable };
}

/** The keys by which a relation value names the component that holds it. */
const HOLDER_KEYS = ['from_component_tipo', 'main_component_tipo'] as const;

/** A moved relation value's own back-references, on its new component; null: it has none. */
export function renamedHolders(
	text: string,
	tipos: ReadonlyMap<string, string>,
): RewrittenValue | null {
	const decoded = JSON.parse(text) as unknown;
	const renamed = eachObject(decoded, (node) => {
		let changed = false;
		for (const key of HOLDER_KEYS) {
			const next = tipos.get(String(node[key] ?? ''));
			if (next === undefined) continue;
			node[key] = next;
			changed = true;
		}
		return changed;
	});
	return renamed ? { text: changedText(text, decoded) } : null;
}

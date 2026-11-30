/**
 * A SECRET VALUE IS NEVER SERVED RAW (owner ruling D3, 2026-11-30 — RC deep
 * audit RCX-134 / RCX-136; WC-2026-09-30-password-hash-never-served).
 *
 * A component model whose descriptor declares `secretValue: true`
 * (component_password, dd133 on the users section) has NO read path that
 * yields its stored bytes: the resolved read masks it (resolve/component_data.ts
 * resolveComponentValue), and every door that hands out a STORED SLICE — the
 * raw read (`read_raw` component/section, the raw GET view), the raw export
 * (tool_export `dedalo_raw`), the SQO dev console's `db_data` — passes it
 * through here first. The redaction is
 * FIXED (the same SECRET_MASK the resolved read shows; empty stays empty) and
 * unconditional: no grant, no principal, no superuser unmasks it.
 *
 * KEYED ON THE ONTOLOGY'S MODEL of the component tipo, never on a model the
 * caller supplied (read_raw accepts a runtime `model` to pick the column: a
 * caller claiming `component_input_text` for dd133 must still get the mask),
 * and never on a section name (a denylist names the one section somebody
 * thought of).
 *
 * Gate: test/unit/secret_value_never_raw_native.test.ts — the door set is
 * DERIVED from READ_DOOR_POSTURE (every value-emitting door is a probed stored
 * door or carries its reason) and the export formats from EXPORT_DATA_FORMATS;
 * every secretValue model from the descriptor registry.
 */

import { getComponentModel } from '../components/registry.ts';
import { getModelByTipo } from '../ontology/resolver.ts';
import { maskSecretItems } from '../resolve/component_data.ts';

/** Is `componentTipo`'s ONTOLOGY model a secretValue model? */
export async function isSecretComponent(componentTipo: string): Promise<boolean> {
	const model = await getModelByTipo(componentTipo);
	return model !== null && getComponentModel(model)?.secretValue === true;
}

/**
 * The slice a door may hand out for `componentTipo`: the stored slice itself,
 * or — for a secretValue model — the fixed redaction of it. A non-array slice
 * of a secret component (a hand-edited row) is redacted whole.
 */
export async function redactStoredSlice(componentTipo: string, slice: unknown): Promise<unknown> {
	if (!(await isSecretComponent(componentTipo))) return slice;
	if (slice === null || slice === undefined) return slice;
	return Array.isArray(slice) ? maskSecretItems(slice) : maskSecretItems([slice])?.[0];
}

/**
 * Every `{ [componentTipo]: slice }` map of a row's jsonb columns with its
 * secret slices redacted. Columns that are not component maps pass as they are.
 */
export async function redactStoredColumns(
	columns: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
	const out: Record<string, unknown> = {};
	for (const [column, value] of Object.entries(columns)) {
		if (value === null || typeof value !== 'object' || Array.isArray(value)) {
			out[column] = value;
			continue;
		}
		const map: Record<string, unknown> = {};
		for (const [componentTipo, slice] of Object.entries(value as Record<string, unknown>)) {
			map[componentTipo] = await redactStoredSlice(componentTipo, slice);
		}
		out[column] = map;
	}
	return out;
}

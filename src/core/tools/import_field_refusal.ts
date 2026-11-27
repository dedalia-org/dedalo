/**
 * The import tools' ONE "the write door refused THIS field" predicate — shared
 * by import_execute (tool_import_files / JSON import) and import_csv_execute
 * (tool_import_csv), whose per-field / per-column door calls report such a
 * refusal as IGNORED and skip the field instead of rolling the row back.
 *
 * A field-level refusal is: any `perm.*`, a malformed target
 * (`request.invalid`), or a FIXED dataframe slot (dd560) asked without a valid
 * main (`request.invalid_source`, T0-4). Anything else is not the door's
 * answer about this field and must propagate (the record rolls back, the run
 * reports). Its sibling for the one field no door call refuses — a COVERED
 * observer slot — is coveredSlotImportRefusal below.
 */

import { type DedaloError, isDedaloError } from '../errors/index.ts';

export function isFieldWriteRefusal(error: unknown): error is DedaloError {
	if (!isDedaloError(error)) return false;
	return (
		error.code.startsWith('perm.') ||
		error.code === 'request.invalid' ||
		error.code === 'request.invalid_source'
	);
}

/**
 * §3k of the record-write chokepoint, as an importer (owner ruling 2026-11-27,
 * WC-2026-09-30-record-write-obligation-ledger addendum): a field whose DATA is
 * a COVERED observer slot (a set_dato_external mirror — derived, recomputed
 * from the records that reference this one) is REPORTED AND SKIPPED, never a
 * row failure: the rest of the record lands, and the mirror follows from the
 * imported referencers. The chokepoint (`record.derived_slot`) stays the
 * backstop. The field tipo AND its data tipo are asked: a component_alias onto
 * a covered slot stores under the slot's key, the same write. Answers the
 * IGNORED sentence, or null for any other field.
 */
export async function coveredSlotImportRefusal(componentTipo: string): Promise<string | null> {
	// Dynamic: the observer kernel reaches the write path the importers feed.
	const { isCoveredObserverTipo } = await import('../section/record/observers.ts');
	const { resolveDataTipo } = await import('../ontology/alias.ts');
	const dataTipo = await resolveDataTipo(componentTipo);
	const covered =
		(await isCoveredObserverTipo(componentTipo)) ||
		(dataTipo !== componentTipo && (await isCoveredObserverTipo(dataTipo)));
	if (!covered) return null;
	return 'IGNORED: a derived slot (recomputed from the records that reference this one) — the field was NOT imported';
}

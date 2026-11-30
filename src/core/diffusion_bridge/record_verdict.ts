/**
 * THE MATRIX'S VERDICT on whether a record belongs in the public tier — the ONE
 * door every unpublish asks before it removes anything (ruling D7, RCX-055 /
 * RCX-065 / RCX-202): the retry drain and the post-commit settle of a delete
 * (diffusion_delete.ts settlePendingRow), and the public_tier reconcile's scan
 * and apply (src/diffusion/targets/mariadb/public_tier_reconcile.ts).
 *
 *   publishable     the record exists and is flagged publishable — it BELONGS
 *                   in the tier: an unpublish owed for it is superseded
 *                   (a Time Machine undelete, a re-flag), never executed;
 *   unpublishable   exists, flagged not publishable — the unpublish is owed;
 *   absent          no matrix row — the unpublish is owed;
 *   unknown_section the ontology no longer resolves the section's table.
 *
 * Flag rule = the resolver's isRecordPublishable, verbatim: the FIRST
 * component_publication locator must be dd64/1; a section without the
 * component is always publishable.
 */

import { isLocatorInArray, type Locator } from '../concepts/locator.ts';
import { sql } from '../db/postgres.ts';
import { findFirstDescendantTipoByModel, getMatrixTableFromTipo } from '../ontology/resolver.ts';

/** PHP DEDALO_SECTION_SI_NO_TIPO / NUMERICAL_MATRIX_VALUE_YES (dd_tipos.php:83): the "yes" locator. */
const YES_LOCATOR: Locator = { section_tipo: 'dd64', section_id: 1 };

/** The matrix's verdict on one record: exists? flagged publishable? */
export type MatrixVerdict = 'publishable' | 'unpublishable' | 'absent' | 'unknown_section';

/** Batched verdicts for `ids` of one section (one read). Throws on a failed read — callers fail closed. */
export async function recordPublicationVerdicts(
	sectionTipo: string,
	ids: readonly number[],
): Promise<Map<number, MatrixVerdict>> {
	const verdicts = new Map<number, MatrixVerdict>();
	if (ids.length === 0) return verdicts;
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) {
		for (const id of ids) verdicts.set(id, 'unknown_section');
		return verdicts;
	}
	const publicationTipo = await findFirstDescendantTipoByModel(
		sectionTipo,
		'component_publication',
	);
	const rows = (await sql.unsafe(
		`SELECT section_id, relation FROM "${table}"
		 WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		// Bun.sql binds an array as a PG array LITERAL (node_repository.ts idiom).
		[sectionTipo, `{${ids.join(',')}}`],
	)) as { section_id: number; relation: Record<string, unknown> | string | null }[];
	for (const id of ids) verdicts.set(id, 'absent');
	for (const row of rows) {
		verdicts.set(Number(row.section_id), flagVerdict(publicationTipo, row.relation));
	}
	return verdicts;
}

/** One existing row's verdict from its relation bag. */
function flagVerdict(
	publicationTipo: string | null,
	relationColumn: Record<string, unknown> | string | null,
): MatrixVerdict {
	if (publicationTipo === null) return 'publishable';
	const items = relationBag(relationColumn)[publicationTipo];
	const first = Array.isArray(items) ? (items[0] as Locator | undefined) : undefined;
	// The locator law (concepts/locator.ts): loose section_id, exact tipo.
	const flagged =
		first !== undefined && isLocatorInArray(first, [YES_LOCATOR], ['section_tipo', 'section_id']);
	return flagged ? 'publishable' : 'unpublishable';
}

/** The relation column as an object (the driver may hand jsonb back as text). */
function relationBag(
	relationColumn: Record<string, unknown> | string | null,
): Record<string, unknown> {
	if (typeof relationColumn === 'string')
		return JSON.parse(relationColumn) as Record<string, unknown>;
	return relationColumn ?? {};
}

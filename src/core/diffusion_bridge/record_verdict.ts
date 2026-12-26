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
 * Flag rule: THE one rule the runner's gate also calls (publication_flag.ts
 * isFlaggedPublishable / publicationComponentOf — never a copy, W7 review #3),
 * AFTER the compiled table-level override the gate asks first (RCY-093 — the
 * `override` argument).
 */

import { int4RowIds } from '../concepts/section_id.ts';
import type { MatrixRecord } from '../db/matrix.ts';
import { sql } from '../db/postgres.ts';
import { getMatrixTableFromTipo } from '../ontology/resolver.ts';
import { isFlaggedPublishable, publicationComponentOf } from './publication_flag.ts';

/** The matrix's verdict on one record: exists? flagged publishable? */
export type MatrixVerdict = 'publishable' | 'unpublishable' | 'absent' | 'unknown_section';

/** Did the matrix hold the record? Only an existing record is judged by the plan's override. */
export function recordExists(verdict: MatrixVerdict): boolean {
	return verdict === 'publishable' || verdict === 'unpublishable';
}

/**
 * Batched verdicts for `ids` of one section (one read). Throws on a failed read
 * — callers fail closed.
 *
 * `override` is the publishing element's COMPILED table-level is_publishable
 * for the section (SectionPlan.publishable — src/diffusion/api/
 * publication_override.ts): the runner's gate asks it BEFORE the flag
 * (resolver.ts resolveGate), so every door judging a record by that gate does
 * too (RCY-093). true → an existing record is publishable whatever its flag;
 * false → unpublishable; undefined → the flag decides. Absence is never
 * overridden: a deleted record owes its unpublish under any plan.
 */
export async function recordPublicationVerdicts(
	sectionTipo: string,
	ids: readonly number[],
	override?: boolean,
): Promise<Map<number, MatrixVerdict>> {
	const verdicts = new Map<number, MatrixVerdict>();
	if (ids.length === 0) return verdicts;
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) {
		for (const id of ids) verdicts.set(id, 'unknown_section');
		return verdicts;
	}
	const publicationTipo = await publicationComponentOf(sectionTipo);
	for (const id of ids) verdicts.set(id, 'absent');
	for (const row of await readVerdictRows(table, sectionTipo, ids)) {
		const record = recordOf(sectionTipo, row);
		verdicts.set(record.section_id, existingVerdict(record, publicationTipo, override));
	}
	return verdicts;
}

type VerdictRow = { section_id: number; relation: Record<string, unknown> | string | null };

/**
 * The rows of `ids` that exist, in one read. THE INT4 ROW-ID LAW: an id past the int4
 * `section_id` column names no row — it stays 'absent' (it owes its unpublish), never a
 * `::int[]` cast that fails the whole verdict read (22003).
 */
async function readVerdictRows(
	table: string,
	sectionTipo: string,
	ids: readonly number[],
): Promise<VerdictRow[]> {
	const rowIds = int4RowIds(ids);
	if (rowIds.length === 0) return [];
	return (await sql.unsafe(
		`SELECT section_id, relation FROM "${table}"
		 WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		// Bun.sql binds an array as a PG array LITERAL (node_repository.ts idiom).
		[sectionTipo, `{${rowIds.join(',')}}`],
	)) as VerdictRow[];
}

/** An existing row's verdict: the plan override first, then the shared flag rule. */
function existingVerdict(
	record: MatrixRecord,
	publicationTipo: string | null,
	override: boolean | undefined,
): MatrixVerdict {
	if (override === true) return 'publishable';
	if (override === false) return 'unpublishable';
	return flagVerdict(record, publicationTipo);
}

/** An existing row's verdict by the shared flag rule. */
function flagVerdict(record: MatrixRecord, publicationTipo: string | null): MatrixVerdict {
	return isFlaggedPublishable(record, publicationTipo) ? 'publishable' : 'unpublishable';
}

/** The row as the shared flag rule reads it: its relation column only. */
function recordOf(
	sectionTipo: string,
	row: { section_id: number; relation: Record<string, unknown> | string | null },
): MatrixRecord {
	return {
		id: 0,
		section_id: Number(row.section_id),
		section_tipo: sectionTipo,
		columns: { relation: relationBag(row.relation) },
		rawText: {},
	};
}

/** The relation column as an object (the driver may hand jsonb back as text). */
function relationBag(
	relationColumn: Record<string, unknown> | string | null,
): Record<string, unknown> {
	if (typeof relationColumn === 'string')
		return JSON.parse(relationColumn) as Record<string, unknown>;
	return relationColumn ?? {};
}

/**
 * ONT-5 — THE TRANSFORMS' POST-WRITE CYCLE CHECK. A transform that re-addresses
 * records or renames keys in bulk (move_tld tipos.ts, move_locator locators.ts)
 * writes raw, past the record chokepoint's per-write check — and can bring an
 * edge ALIVE: a dangling parent locator (legal: a save never refuses one) that
 * names the address a record now holds, or a key renamed onto a
 * component_relation_parent. So after its writes, in the file's transaction,
 * every record it touched has every stored parent link checked as ADDED
 * (relations/parent.ts assertParentLinkKeysAcyclic, `birth` mode), under its row
 * lock, in chunks. Any cycle a new edge closes passes through a touched record
 * (the edge comes from it or points at it), so the check is total — for
 * move_locator, whose rebase also rewrites holders it does not check, only
 * because its offset is the destination's counter floor (locators.ts header,
 * "why the moved records are enough"; gate C6b). A cycle
 * throws tree.cycle and the definition file rolls back.
 * Gates: tree_cycle_race_native C6 `update.move_tld`, `update.move_tld(section)`,
 * `update.move_locator`.
 */

import { sql } from '../../db/postgres.ts';
import { assertParentLinkKeysAcyclic } from '../../relations/parent.ts';

/** Records read per chunk. */
const CYCLE_CHECK_CHUNK = 500;

/** A stored record as the check reads it. */
interface LinkRow {
	section_tipo: string;
	section_id: number;
	relation: string;
}

/** Every touched row of `table`, by row id. */
export async function assertRowLinksAcyclic(
	table: string,
	rowIds: readonly number[],
): Promise<void> {
	await checkChunks(table, rowIds, (chunk) =>
		sql.unsafe(
			`SELECT section_tipo, section_id, relation::text AS relation FROM "${table}"
			  WHERE id = ANY(string_to_array($1, ',')::bigint[]) AND relation IS NOT NULL
			  ORDER BY id FOR NO KEY UPDATE`,
			[chunk],
		),
	);
}

/** Every record of `sectionTipo` in `table` at one of `sectionIds` (a moved section's new addresses). */
export async function assertSectionLinksAcyclic(
	table: string,
	sectionTipo: string,
	sectionIds: readonly number[],
): Promise<void> {
	await checkChunks(table, sectionIds, (chunk) =>
		sql.unsafe(
			`SELECT section_tipo, section_id, relation::text AS relation FROM "${table}"
			  WHERE section_tipo = $2 AND section_id = ANY(string_to_array($1, ',')::bigint[])
			    AND relation IS NOT NULL
			  ORDER BY id FOR NO KEY UPDATE`,
			[chunk, sectionTipo],
		),
	);
}

/** Read `values` in chunks (deduplicated, ascending) and check each row read. */
async function checkChunks(
	table: string,
	values: readonly number[],
	read: (chunk: string) => Promise<unknown>,
): Promise<void> {
	const unique = [...new Set(values)].sort((a, b) => a - b);
	for (let start = 0; start < unique.length; start += CYCLE_CHECK_CHUNK) {
		const rows = (await read(
			unique.slice(start, start + CYCLE_CHECK_CHUNK).join(','),
		)) as LinkRow[];
		for (const row of rows) await assertStoredLinksAcyclic(table, row);
	}
}

/** One record's stored parent links, every one checked as added. */
async function assertStoredLinksAcyclic(table: string, row: LinkRow): Promise<void> {
	const relation = JSON.parse(row.relation) as Record<string, unknown>;
	await assertParentLinkKeysAcyclic(
		{ table, sectionTipo: row.section_tipo, sectionId: Number(row.section_id) },
		Object.entries(relation).map(([key, value]) => ({ column: 'relation', key, value })),
		'birth',
	);
}

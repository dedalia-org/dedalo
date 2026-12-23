/**
 * GATE-SIDE INSPECTION of a built search: the assembler's statement as plain
 * `{ sql, params, carriesReferencedBy }`, for gates that assert the SQL shape
 * or replay it by hand.
 *
 * The assembler (src/core/search/sql_assembler.ts `buildSearchSql`) returns an
 * OPAQUE SearchStatement that production code can only run through the one
 * executor (src/core/search/search_statement.ts — the chokepoint, pinned by
 * test/unit/search_statement_chokepoint_tripwire.test.ts). Gates read the text
 * through `searchStatementText`, the inspection door; this helper is that read,
 * shaped like the pre-chokepoint `{ sql, params }` result. Use the real
 * `buildSearchSql` when a gate must hand the statement to an engine door.
 *
 * EVERY BOUND VALUE IS NAMED (RDA-585): a value no `$N` of the text names makes
 * Postgres refuse the whole statement ("could not determine data type of
 * parameter"), so a statement built here with one throws, whatever the gate asserts.
 */

import { searchStatementText } from '../../src/core/search/search_statement.ts';
import { buildSearchSql as buildSearchStatement } from '../../src/core/search/sql_assembler.ts';

function assertEveryParamNamed(text: string, bound: number): void {
	const named = new Set([...text.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])));
	const orphans = Array.from({ length: bound }, (_, index) => index + 1).filter(
		(index) => !named.has(index),
	);
	if (orphans.length > 0) {
		throw new Error(`search statement binds values no placeholder names: $${orphans.join(', $')}`);
	}
}

export async function buildSearchSql(
	...args: Parameters<typeof buildSearchStatement>
): Promise<{ sql: string; params: unknown[]; carriesReferencedBy: boolean }> {
	const shown = searchStatementText(await buildSearchStatement(...args));
	assertEveryParamNamed(shown.sql, shown.params.length);
	return {
		sql: shown.sql,
		params: [...shown.params],
		carriesReferencedBy: shown.carriesReferencedBy,
	};
}

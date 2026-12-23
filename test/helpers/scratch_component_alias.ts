/**
 * ONE scratch `component_alias` node standing for `target` while `run` works (box-parked
 * under test34, removed after): the situation of a tool whose configuration names a
 * component by its alias, whose stored data is the target's (ontology/alias.ts).
 */

import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const TLD = 'zzcalias';

export async function withScratchAlias<T>(
	target: string,
	run: (alias: string) => Promise<T>,
): Promise<T> {
	await assertTestDatabase('withScratchAlias');
	const alias = `${TLD}1`;
	try {
		await upsertDdOntologyNode({
			tipo: alias,
			parent: 'test34',
			model: 'component_alias',
			tld: TLD,
			term: { 'lg-spa': `scratch alias of ${target}` },
			is_model: false,
			is_translatable: false,
			is_main: false,
			properties: { alias_of: target },
		});
		await clearOntologyDerivedCaches();
		return await run(alias);
	} finally {
		await deleteTldNodes(TLD);
		await clearOntologyDerivedCaches();
	}
}

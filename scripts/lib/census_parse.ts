/**
 * The vacuity census's OWN parser (P3-14 review): the census rules are the files its
 * fingerprint covers (scripts/gate_vacuity_budget.ts censusFiles — vacuity_census.ts and
 * its relative-import closure), so the census parses with this small module instead of
 * the shared door_census toolkit: an edit to an unrelated door census never reads as a
 * change of the vacuity rules. Same options as door_census `parseModule` (TypeScript +
 * legacy decorators, ES module). A parse failure THROWS: a test the census cannot read
 * is not a clean one.
 */

import { parse } from '@babel/parser';
import type { AstNode } from '../../test/helpers/ast_walk.ts';

export function parseTestProgram(file: string, source: string): AstNode {
	try {
		const ast = parse(source, {
			sourceType: 'module',
			plugins: ['typescript', 'decorators-legacy'],
		});
		return ast.program as unknown as AstNode;
	} catch (error) {
		throw new Error(`vacuity census: cannot parse ${file}`, { cause: error });
	}
}

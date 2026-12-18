/**
 * EVERY INT4 CAST OF A VALUE THE PROCESS HANDS TO POSTGRES, with the code the value came
 * from — the census behind the int4 row-id law (concepts/section_id.ts int4RowIds).
 *
 * `$n::int` / `$n::int[]` aborts the WHOLE statement (22003 / 22P02) when the bound value is
 * not an int4. A site here is one such cast in a SQL literal: of a placeholder (`$2`, the
 * search fragment's `_Q1_`), of a placeholder inside a function (`string_to_array($2, ',')`),
 * or of an interpolation (`${id}::int`, `ARRAY[${ids}]::int[]`). A cast of a column or of a
 * jsonb path is not one: it converts stored data (value_law_agreement_tripwire's class).
 *
 * `checked` is read from the DATA, not from the neighbourhood: the bound argument, followed
 * through the local `const`s that make it, holds a call to int4RowIds; or the statement is the
 * consequent of a conditional that asks fitsInt4Id. A site whose value is bounded another way
 * (a parameter its callers filtered), or is not a row id, is not "checked" — the gate
 * enumerates it.
 *
 * HONEST LIMIT. A bind with NO cast (`section_id = $2`) is not a site: the driver infers int4
 * from the column and raises the same 22003. Those are single-record addresses, judged at
 * their door (parseSectionIdParam and the RQO grammar).
 */

import { parse } from '@babel/parser';
import { type AstNode, patternNames, walkAst } from './ast_walk.ts';

export interface Int4Bind {
	line: number;
	/** The cast as written, whitespace folded. */
	cast: string;
	checked: boolean;
}

const INT4 = String.raw`\s*::\s*(?:int|integer|int4)\b(?!\s*8)(?:\s*\[\s*\])?`;
/** A placeholder, a call or ARRAY[…] holding one, or an interpolation hole (⟦n⟧). */
const OPERAND = String.raw`(?:\$\d+|_Q\d+_|⟦\d+⟧|'\{⟦\d+⟧\}')`;
const CAST = new RegExp(
	String.raw`(?:${OPERAND}|\b\w+\([^()]*?(?:\$\d+|_Q\d+_)[^()]*\)|\bARRAY\[[^\]]*?${OPERAND}[^\]]*\])${INT4}`,
	'gi',
);
/** `pg_advisory_xact_lock($1::int, …)`: a lock CLASS, owned by advisory_lock_class_tripwire. */
const ADVISORY = /pg_(?:try_)?advisory_\w+\(\s*[^()]*$/i;

interface Literal {
	text: string;
	holes: AstNode[];
	line: number;
	ancestors: readonly AstNode[];
	node: AstNode;
}

function literalOf(node: AstNode, ancestors: readonly AstNode[]): Literal | null {
	const line = (node.loc as { start: { line: number } }).start.line;
	if (node.type === 'StringLiteral') {
		return { text: node.value as string, holes: [], line, ancestors, node };
	}
	if (node.type !== 'TemplateLiteral') return null;
	const quasis = node.quasis as Array<{ value: { cooked: string | null; raw: string } }>;
	const holes = node.expressions as AstNode[];
	const text = quasis
		.map((q, i) => (q.value.cooked ?? q.value.raw) + (i < holes.length ? `⟦${i}⟧` : ''))
		.join('');
	return { text, holes, line, ancestors, node };
}

/** Does `node` call int4RowIds, itself or through the `const`s in scope it names? */
function callsTheLaw(
	node: unknown,
	scope: ReadonlyMap<string, AstNode>,
	seen: Set<string>,
): boolean {
	let found = false;
	walkAst(node, [], (inner) => {
		if (found) return;
		const callee = inner.callee as AstNode | undefined;
		if (inner.type === 'CallExpression' && callee?.type === 'Identifier') {
			if (callee.name === 'int4RowIds') found = true;
		}
		if (inner.type !== 'Identifier') return;
		const name = inner.name as string;
		const made = scope.get(name);
		if (made === undefined || seen.has(name)) return;
		seen.add(name);
		found = callsTheLaw(made, scope, seen) || found;
	});
	return found;
}

/** Is the site built only when `fitsInt4Id` said yes (`fitsInt4Id(x) ? <site> : …`)? */
function guardedByTheLaw(literal: Literal): boolean {
	const path = [...literal.ancestors, literal.node];
	return path.some(
		(node, i) =>
			node.type === 'ConditionalExpression' &&
			path[i + 1] === node.consequent &&
			((node.test as AstNode).callee as AstNode | undefined)?.name === 'fitsInt4Id',
	);
}

/** The `const name = <init>` declarations of the innermost function that holds a site, outwards. */
function constsInScope(ancestors: readonly AstNode[]): Map<string, AstNode> {
	const scope = new Map<string, AstNode>();
	for (const holder of ancestors.filter((a) => a.type === 'BlockStatement')) {
		for (const statement of holder.body as AstNode[]) {
			if (statement.type !== 'VariableDeclaration') continue;
			for (const declared of statement.declarations as AstNode[]) {
				if (declared.init === null || declared.init === undefined) continue;
				for (const name of patternNames(declared.id)) scope.set(name, declared.init as AstNode);
			}
		}
	}
	return scope;
}

/** What the cast's operand is bound to: the hole, the n-th argument, or the fragment's `_Qn_`. */
function boundValue(cast: string, literal: Literal): AstNode | undefined {
	const hole = /⟦(\d+)⟧/.exec(cast);
	if (hole !== null) return literal.holes[Number(hole[1])];
	const host = [...literal.ancestors].reverse().find((a) => 'arguments' in a || 'properties' in a);
	if (host === undefined) return undefined;
	const siblings = ((host.arguments ?? host.properties) as AstNode[]).map((argument) =>
		argument.type === 'ObjectProperty' ? (argument.value as AstNode) : argument,
	);
	const token = /_Q\d+_/.exec(cast)?.[0];
	for (const sibling of siblings) {
		if (token !== undefined && sibling.type === 'ObjectExpression') {
			const property = (sibling.properties as AstNode[]).find(
				(p) => (p.key as AstNode | undefined)?.name === token,
			);
			if (property !== undefined) return property.value as AstNode;
		}
		const position = /\$(\d+)/.exec(cast)?.[1];
		if (position !== undefined && sibling.type === 'ArrayExpression') {
			return (sibling.elements as AstNode[])[Number(position) - 1];
		}
	}
	return undefined;
}

/** Every int4 bind of one source file. */
export function int4BindsOf(source: string): Int4Bind[] {
	if (!/::\s*int/i.test(source)) return [];
	const found: Int4Bind[] = [];
	const ast = parse(source, { sourceType: 'module', plugins: ['typescript'] });
	walkAst(ast.program.body, [], (node, ancestors) => {
		const literal = literalOf(node, ancestors);
		if (literal === null) return;
		for (const match of literal.text.matchAll(CAST)) {
			if (ADVISORY.test(literal.text.slice(0, match.index))) continue;
			const value = boundValue(match[0], literal);
			found.push({
				line: literal.line + literal.text.slice(0, match.index).split('\n').length - 1,
				cast: match[0].replace(/⟦\d+⟧/g, '${…}').replace(/\s+/g, ' '),
				checked:
					guardedByTheLaw(literal) ||
					(value !== undefined && callsTheLaw(value, constsInScope(ancestors), new Set())),
			});
		}
	});
	return found;
}

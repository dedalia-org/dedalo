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
 * through the local `const`s that make it, is made of int4RowIds' result and nothing else; or
 * the statement is the consequent of a conditional that asks fitsInt4Id about that value. A site whose value is bounded another way
 * (a parameter its callers filtered), or is not a row id, is not "checked" — the gate
 * enumerates it.
 *
 * HONEST LIMIT. A bind with NO cast (`section_id = $2`) is not a site: the driver infers int4
 * from the column and raises the same 22003. Those are single-record addresses, judged at
 * their door (parseSectionIdParam and the RQO grammar). SQL assembled across statements is
 * read piece by piece, and a parameter shadowing an outer `const` of its name is not told apart.
 */

import { parse } from '@babel/parser';
import { type AstNode, isNameOnly, walkAst } from './ast_walk.ts';

export interface Int4Bind {
	line: number;
	/** The cast as written, whitespace folded. */
	cast: string;
	checked: boolean;
}

const TYPE = String.raw`(?:int|integer|int4)\b(?:\s*\[\s*\])?`;
/** A placeholder (its number may itself be interpolated) or an interpolation hole (⟦n⟧). */
const BARE = String.raw`(?:\$\d+|\$?⟦\d+⟧|_Q\d+_|'\{⟦\d+⟧\}')`;
/** … as it stands, in parentheses, inside a call or inside ARRAY[…] … */
const OPERAND = String.raw`(?:${BARE}|\(\s*${BARE}\s*\)|\b\w+\([^()]*?(?:\$\d+|_Q\d+_)[^()]*\)|\bARRAY\[[^\]]*?${BARE}[^\]]*\])`;
/** … already cast to something else on its way (`$1::text::int`). */
const STEPS = String.raw`(?:\s*::\s*\w+(?:\[\])?)*?`;
const CAST = new RegExp(
	String.raw`${OPERAND}${STEPS}\s*::\s*${TYPE}|\bCAST\(\s*${OPERAND}${STEPS}\s+AS\s+${TYPE}\s*\)`,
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

const isConcatenation = (node: AstNode | undefined) =>
	node?.type === 'BinaryExpression' && node.operator === '+';

/** The text of a string expression, every non-text part a hole `⟦n⟧` numbered from `holes`. */
function textOf(node: AstNode, holes: AstNode[]): string {
	if (node.type === 'StringLiteral') return node.value as string;
	if (isConcatenation(node))
		return textOf(node.left as AstNode, holes) + textOf(node.right as AstNode, holes);
	if (node.type !== 'TemplateLiteral') return `⟦${holes.push(node) - 1}⟧`;
	const quasis = node.quasis as Array<{ value: { cooked: string | null; raw: string } }>;
	const inner = node.expressions as AstNode[];
	return quasis
		.map((quasi, i) => {
			const hole = inner[i];
			const text = quasi.value.cooked ?? quasi.value.raw;
			return hole === undefined ? text : `${text}⟦${holes.push(hole) - 1}⟧`;
		})
		.join('');
}

/** A string literal, a template, or a whole `a + b + c` — read once, at its outermost node. */
function literalOf(node: AstNode, ancestors: readonly AstNode[]): Literal | null {
	const isText = node.type === 'StringLiteral' || node.type === 'TemplateLiteral';
	if (!(isText || isConcatenation(node)) || isConcatenation(ancestors.at(-1))) return null;
	const holes: AstNode[] = [];
	const text = textOf(node, holes);
	const line = (node.loc as { start: { line: number } }).start.line;
	return { text, holes, line, ancestors, node };
}

/** Calls that keep a lawful list lawful: they drop, order or spell its items, never add one. */
const KEEPS_ITEMS = /^(?:join|slice|filter|sort|toSorted|reverse|toReversed|toString)$/;

/**
 * Is EVERY part of `node` a result of int4RowIds (itself, or through the `const`s in scope
 * that make it)? A value that mixes it with another operand, or only names a property spelled
 * like it, is not.
 */
function isLawful(node: AstNode | undefined, scope: ReadonlyMap<string, AstNode>): boolean {
	const lawful = (inner: unknown) => isLawful(inner as AstNode | undefined, scope);
	const all = (nodes: unknown) =>
		(nodes as AstNode[]).length > 0 && (nodes as AstNode[]).every(lawful);
	switch (node?.type) {
		case 'CallExpression':
			return isLawfulCall(node, lawful);
		case 'Identifier': {
			const made = scope.get(node.name as string);
			// A `const` is made of what was declared before it: following it ends.
			return made !== undefined && isLawful(made, scope);
		}
		case 'TemplateLiteral':
			return all(node.expressions);
		case 'ArrayExpression':
			return all(node.elements);
		case 'SpreadElement':
			return lawful(node.argument);
		default:
			return false;
	}
}

function isLawfulCall(node: AstNode, lawful: (inner: unknown) => boolean): boolean {
	const callee = node.callee as AstNode;
	if (callee.type === 'Identifier') return callee.name === 'int4RowIds';
	return (
		callee.type === 'MemberExpression' &&
		callee.computed !== true &&
		KEEPS_ITEMS.test((callee.property as AstNode).name as string) &&
		lawful(callee.object)
	);
}

/** The values `node` reads: its identifiers, less property names and the functions it calls. */
function valueNames(node: unknown): string[] {
	const names: string[] = [];
	walkAst(node, [], (inner, ancestors) => {
		const parent = ancestors.at(-1);
		if (inner.type !== 'Identifier' || isNameOnly(inner, parent)) return;
		if (parent?.type === 'CallExpression' && parent.callee === inner) return;
		names.push(inner.name as string);
	});
	return names;
}

/**
 * Is the site built only when `fitsInt4Id` said yes to ITS value
 * (`fitsInt4Id(x) ? <a site that binds x> : …`)?
 */
function guardedByTheLaw(literal: Literal, value: AstNode | undefined): boolean {
	const bound = valueNames(value);
	if (bound.length === 0) return false;
	const path = [...literal.ancestors, literal.node];
	return path.some((node, i) => {
		if (node.type !== 'ConditionalExpression' || path[i + 1] !== node.consequent) return false;
		const asked = node.test as AstNode;
		if ((asked.callee as AstNode | undefined)?.name !== 'fitsInt4Id') return false;
		const judged = valueNames(asked.arguments);
		return bound.every((name) => judged.includes(name));
	});
}

/** The `const name = <init>` declarations of the innermost function that holds a site, outwards. */
function constsInScope(ancestors: readonly AstNode[]): Map<string, AstNode> {
	const scope = new Map<string, AstNode>();
	for (const holder of ancestors.filter((a) => a.type === 'BlockStatement')) {
		for (const statement of holder.body as AstNode[]) {
			if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') continue;
			for (const declared of statement.declarations as AstNode[]) {
				const id = declared.id as AstNode;
				if (id.type === 'Identifier') scope.set(id.name as string, declared.init as AstNode);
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
	if (!/\bint(?:eger|4)?\b/i.test(source)) return [];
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
				checked: guardedByTheLaw(literal, value) || isLawful(value, constsInScope(ancestors)),
			});
		}
	});
	return found;
}

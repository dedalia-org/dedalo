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
 * read piece by piece, and a list changed through a second name for it is not told apart.
 */

import { parse } from '@babel/parser';
import { type AstNode, nameOf, patternNames, walkAst } from './ast_walk.ts';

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
function isLawful(node: AstNode | undefined, scope: Scope): boolean {
	const lawful = (inner: unknown) => isLawful(inner as AstNode | undefined, scope);
	const all = (nodes: unknown) =>
		(nodes as AstNode[]).length > 0 && (nodes as AstNode[]).every(lawful);
	switch (node?.type) {
		case 'CallExpression':
			return isLawfulCall(node, lawful);
		case 'Identifier': {
			const made = scope.get(node.name as string);
			// Read in the scope it was declared in, which is smaller: following it ends.
			return made !== undefined && isLawful(made.init, made.scope);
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

/** The one name a value is: itself, or itself through a call that only converts or binds it. */
function soleName(node: AstNode | undefined): string | undefined {
	if (node?.type === 'Identifier') return node.name as string;
	const call = node?.type === 'CallExpression' ? node : undefined;
	const args = (call?.arguments ?? []) as AstNode[];
	const converts = /^(?:Number|String|push)$/.test(nameOf(call?.callee));
	return converts && args.length === 1 ? soleName(args[0]) : undefined;
}

/**
 * Is the site built only when `fitsInt4Id` said yes to ITS value
 * (`fitsInt4Id(x) ? <a site that binds x> : …`)?
 */
function guardedByTheLaw(literal: Literal, value: AstNode | undefined): boolean {
	const bound = soleName(value);
	if (bound === undefined) return false;
	const path = [...literal.ancestors, literal.node];
	return path.some((node, i) => {
		if (node.type !== 'ConditionalExpression' || path[i + 1] !== node.consequent) return false;
		const asked = node.test as AstNode;
		return (
			nameOf(asked.callee) === 'fitsInt4Id' && soleName((asked.arguments as AstNode[])[0]) === bound
		);
	});
}

/** A `const`'s initialiser, with the names visible where it was declared. */
interface Made {
	init: AstNode;
	scope: Scope;
}
type Scope = ReadonlyMap<string, Made>;

const MUTATES = /^(?:push|unshift|splice|fill|copyWithin)$/;

/** The names whose content `root` changes in place (`x.push(…)`, `x[0] = …`). */
function mutatedNames(root: AstNode | undefined): Set<string> {
	const names = new Set<string>();
	walkAst(root, [], (node) => {
		const target = (node.type === 'AssignmentExpression' ? node.left : node.callee) as
			| AstNode
			| undefined;
		if (target?.type !== 'MemberExpression') return;
		if (node.type === 'AssignmentExpression' || MUTATES.test(nameOf(target.property)))
			names.add(nameOf(target.object));
	});
	return names;
}

/** The binding patterns `holder` introduces by itself: parameters, a loop's or a catch's variable. */
function headPatterns(holder: AstNode): unknown[] {
	const loop = (holder.left ?? holder.init) as AstNode | undefined;
	const declared =
		loop?.type === 'VariableDeclaration' ? (loop.declarations as AstNode[]).map((d) => d.id) : [];
	const params = Array.isArray(holder.params) ? (holder.params as unknown[]) : [];
	return [...params, ...declared, ...(holder.type === 'CatchClause' ? [holder.param] : [])];
}

/** The `const name = <init>` visible at a site, outermost holder first; a nearer name hides one. */
function constsInScope(ancestors: readonly AstNode[]): Scope {
	const mutated = mutatedNames(ancestors[0]);
	const scope = new Map<string, Made>();
	const hide = (pattern: unknown) => {
		for (const name of patternNames(pattern)) scope.delete(name);
	};
	for (const holder of ancestors) {
		headPatterns(holder).forEach(hide);
		if (holder.type !== 'BlockStatement') continue;
		for (const statement of holder.body as AstNode[]) {
			if (statement.type !== 'VariableDeclaration') continue;
			for (const declared of statement.declarations as AstNode[]) {
				const visible = new Map(scope);
				hide(declared.id);
				const name = nameOf(declared.id);
				if (statement.kind === 'const' && name !== '' && !mutated.has(name))
					scope.set(name, { init: declared.init as AstNode, scope: visible });
			}
		}
	}
	return scope;
}

/** What EVERY operand of the cast is bound to: a hole, the n-th argument, the fragment's `_Qn_`. */
function boundValues(cast: string, literal: Literal): Array<AstNode | undefined> {
	return [...cast.matchAll(/⟦(\d+)⟧|\$(\d+)|_Q\d+_/g)].map(([token, hole, position]) =>
		hole === undefined ? argumentAt(token, position, literal) : literal.holes[Number(hole)],
	);
}

function argumentAt(
	token: string,
	position: string | undefined,
	literal: Literal,
): AstNode | undefined {
	const host = [...literal.ancestors].reverse().find((a) => 'arguments' in a || 'properties' in a);
	if (host === undefined) return undefined;
	const siblings = ((host.arguments ?? host.properties) as AstNode[]).map((argument) =>
		argument.type === 'ObjectProperty' ? (argument.value as AstNode) : argument,
	);
	for (const sibling of siblings) {
		if (position === undefined && sibling.type === 'ObjectExpression') {
			const property = (sibling.properties as AstNode[]).find((p) => nameOf(p.key) === token);
			if (property !== undefined) return property.value as AstNode;
		}
		if (position !== undefined && sibling.type === 'ArrayExpression')
			return (sibling.elements as AstNode[])[Number(position) - 1];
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
			const scope = constsInScope(ancestors);
			found.push({
				line: literal.line + literal.text.slice(0, match.index).split('\n').length - 1,
				cast: match[0].replace(/⟦\d+⟧/g, '${…}').replace(/\s+/g, ' '),
				checked: boundValues(match[0], literal).every(
					(value) => guardedByTheLaw(literal, value) || isLawful(value, scope),
				),
			});
		}
	});
	return found;
}

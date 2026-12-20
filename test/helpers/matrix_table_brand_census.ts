/**
 * THE TABLE-IDENTIFIER BRAND CENSUS (plan Q5.1, P2-11) — read by
 * sql_confinement_tripwire's Q5.1 leg.
 *
 * A table name cannot be bound, so a statement interpolates it. The brand
 * (`MatrixTableName` / `SectionTableName`, src/core/db/matrix.ts) says at compile
 * time that the name was PROVEN against the closed set; this census says, per
 * interpolated table identifier of the corpus, whether the value placed there
 * carries that proof:
 *
 *  - LITERAL   the hole holds a string literal, or a const bound to one in the file;
 *  - BRANDED   the hole holds a name whose binding in its nearest scope is
 *              (a) a parameter typed with a brand, or a declarator whose
 *              annotation is a brand AND whose initialiser is branded (an
 *              annotation over an `any` proves nothing), (b) initialised
 *              from a call to a TRUSTED producer (a function whose declared
 *              return type is a brand: getMatrixTableFromTipo …), and never
 *              re-assigned; or (c) PROVEN on every path to the hole by a
 *              trusted asserter call (`asserts x is <Brand>`) as a statement of
 *              a block enclosing it, or a trusted predicate (`x is <Brand>`) as
 *              an `if` guard — the hole in its consequent, or after a negated
 *              guard whose consequent exits — with no re-assignment between the
 *              proof and the hole;
 *  - UNBRANDED everything else (a member read, a parameter typed `string`, a
 *              computed name) — the residue the gate banks per file, shrink-only.
 *
 * WHERE A HOLE IS: a `${…}` of a template literal whose text up to the hole
 * ends in a table-introducing keyword (FROM, JOIN, INTO, UPDATE, TABLE, ONLY,
 * EXISTS, TRUNCATE, ANALYZE, VACUUM, REFERENCES, COPY), or in the `ON` of an
 * `INDEX … ON` / `TRIGGER … ON` (never across a JOIN), followed by blanks and an
 * optional `"` / `public.` — the
 * identifier position, judged on the SQL text, not on a variable's name. The
 * keywords match UPPER CASE only: the corpus writes its SQL upper case, and the
 * case-blind reading matched only prose (`… into ${dir}`, `only ${n}` — 93 of
 * them, none SQL, measured at introduction). A lower-case statement is outside
 * the census — the stated residual limit.
 *
 * WHAT A BRAND IS, STRUCTURALLY: a reference to a brand, `Promise<brand>`, an
 * intersection holding one, or a union whose every member (null / undefined /
 * void aside) is one — `string | SectionTableName` is NOT: it admits an unproven
 * string. A brand inside another generic or an object member does not count.
 * The names come from the corpus itself — every `type X = <brand type>` alias
 * declared in a corpus file is a brand name too, so a narrowing alias cannot
 * hide a branded value from the census (nor plant one: it must be a brand by
 * the same structural rule).
 *
 * WHICH FUNCTION A CALL IS: the callee is resolved through the file's own
 * bindings — a top-level function of the file, a named import, a namespace
 * member — to its declaration; a name a function scope re-binds (a local
 * predicate shadowing the import) is that local. A declaration is TRUSTED when
 * it lives in the mint home (src/core/db/matrix.ts); or is a producer with a
 * body (tsc proves a branded return, given that nothing below lies); or is an
 * asserter / predicate whose body hands the narrowed parameter to a trusted
 * asserter / predicate. EVERY claim outside the home — asserter, predicate,
 * producer (tsc lets an `any` reach a brand-typed return uncast), brand-claiming
 * `declare function` — is listed for the gate (brandClaimsOutsideHome), which
 * allowlists them exactly: a producer's trust is that review.
 *
 * Stated limits: the scope model is per-function (a name's bindings in its
 * nearest enclosing function, else the module); a re-export chain
 * (`export … from`) is not followed (the callee is then unknown: unbranded,
 * loud); class methods are not read as asserters; an asserter's body is
 * trusted on calling a mint with the parameter, not on every path; an `any`
 * handed to a brand-typed PARAMETER at a call site is not followed (the
 * producer and declarator cases are).
 */

import { posix } from 'node:path';
import { parse } from '@babel/parser';
import { type AstNode, nameOf, patternNames, walkAst } from './ast_walk.ts';

/** The brands minted in src/core/db/matrix.ts. */
export const MINTED_BRANDS: readonly string[] = ['MatrixTableName', 'SectionTableName'];

/** The one file whose brand declarations are trusted as written: the mint. */
export const BRAND_MINT_HOME = 'src/core/db/matrix.ts';

/**
 * The text before a hole that makes it a TABLE identifier position: after a
 * table keyword (incl. the maintenance / DDL ones — ANALYZE, VACUUM [ANALYZE],
 * REFERENCES, COPY), or the `ON` of an `INDEX … ON` / `TRIGGER … ON` (anchored on
 * INDEX / TRIGGER and never across a JOIN, so a join's `ON ${alias}.col`
 * predicate is not one). Earlier holes appear in the text as U+0000.
 */
const TABLE_POSITION = new RegExp(
	[
		String.raw`\b(?:FROM|JOIN|INTO|UPDATE|TABLE|ONLY|EXISTS|TRUNCATE|ANALYZE|VACUUM|REFERENCES|COPY)\s+(?:public\.)?"?$`,
		String.raw`\b(?:INDEX|TRIGGER)\b(?:(?!\bJOIN\b)[^;])*?\bON\s+(?:ONLY\s+)?(?:public\.)?"?$`,
	].join('|'),
);

export type HoleVerdict = 'literal' | 'branded' | 'unbranded';

export interface TableHole {
	file: string;
	line: number;
	expression: string;
	verdict: HoleVerdict;
}

/** One corpus file, parsed. */
export interface CorpusFile {
	file: string;
	program: AstNode;
}

/**
 * A function that CLAIMS a brand: an asserter (`asserts x is <Brand>`), a
 * predicate (`x is <Brand>`) or a producer (its return type names a brand).
 */
export interface BrandDeclaration {
	/** `<file>#<name>` for a top-level function, `<file>#<name>@<line>` for a nested one. */
	id: string;
	file: string;
	line: number;
	kind: 'asserts' | 'predicate' | 'producer';
	/** The narrowed parameter's index (asserter / predicate); -1 for a producer. */
	param: number;
	/** A `declare function`: a claim with no body — nothing proves it. */
	declared: boolean;
	/**
	 * Trusted: declared in the mint home; or a producer with a body (tsc proves a
	 * branded return carries the brand — the casts and declares that could lie are
	 * gated apart); or an asserter / predicate whose body hands the narrowed
	 * parameter to a trusted asserter / predicate (fixed point).
	 */
	trusted: boolean;
}

export interface BrandCorpusFacts {
	/** Every type name that carries a brand (the minted ones + corpus aliases of them). */
	brandTypes: Set<string>;
	/** Every brand-claiming function of the corpus, by id. */
	declarations: Map<string, BrandDeclaration>;
	/** Per file: what a callee name or namespace refers to. */
	bindings: Map<string, FileBindings>;
}

interface FileBindings {
	/** A bare callee name → the declaration id it refers to (own top-level functions, named imports). */
	names: Map<string, string>;
	/** A namespace import's local name → the module file. */
	namespaces: Map<string, string>;
}

/** Parse one TS source, or null when Babel cannot (the census then skips it, loudly upstream). */
export function parseSource(source: string): AstNode | null {
	try {
		return parse(source, {
			sourceType: 'module',
			plugins: ['typescript', 'decorators-legacy'],
			errorRecovery: true,
		}) as unknown as AstNode;
	} catch {
		return null;
	}
}

/**
 * Is this type a brand, STRUCTURALLY (review 2026-12-20)? A reference to one of
 * `names`, `Promise<brand>`, an intersection holding one, or a union whose every
 * member (null / undefined / void aside) is one — so `string | SectionTableName`
 * is NOT branded: it admits an unproven string. A brand inside a generic argument
 * (other than Promise) or an object member does not count.
 */
function typeIsBranded(node: unknown, names: ReadonlySet<string>): boolean {
	const type = node as AstNode | null | undefined;
	if (type === null || type === undefined) return false;
	switch (type.type) {
		case 'TSTypeAnnotation':
		case 'TSParenthesizedType':
			return typeIsBranded(type.typeAnnotation, names);
		case 'TSTypeReference': {
			const typeName = type.typeName as AstNode;
			const name = typeName.type === 'TSQualifiedName' ? nameOf(typeName.right) : nameOf(typeName);
			if (names.has(name)) return true;
			// Babel 8 spells a reference's generic arguments `typeArguments`
			const generic = (type.typeArguments ?? type.typeParameters) as AstNode | undefined;
			const params = generic?.params as AstNode[] | undefined;
			return name === 'Promise' && params?.length === 1 && typeIsBranded(params[0], names);
		}
		case 'TSIntersectionType':
			return (type.types as AstNode[]).some((member) => typeIsBranded(member, names));
		case 'TSUnionType': {
			const members = (type.types as AstNode[]).filter(
				(member) =>
					member.type !== 'TSNullKeyword' &&
					member.type !== 'TSUndefinedKeyword' &&
					member.type !== 'TSVoidKeyword',
			);
			return members.length > 0 && members.every((member) => typeIsBranded(member, names));
		}
		default:
			return false;
	}
}

/** Does this type annotation node mention any of `names` anywhere (a cast's target)? */
function typeMentions(node: unknown, names: ReadonlySet<string>): boolean {
	let found = false;
	walkAst(node, [], (child) => {
		if (found) return;
		if (child.type === 'TSTypeReference') {
			const typeName = child.typeName as AstNode;
			const name = typeName.type === 'TSQualifiedName' ? nameOf(typeName.right) : nameOf(typeName);
			if (names.has(name)) found = true;
		}
	});
	return found;
}

const FUNCTION_TYPES = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
	'ObjectMethod',
	'ClassMethod',
	'ClassPrivateMethod',
	'TSDeclareFunction',
]);

/** The function-like node's name, when it has one (declaration, or `const f = …`). */
function functionName(node: AstNode, parent: AstNode | undefined): string | null {
	if (node.type === 'FunctionDeclaration' || node.type === 'TSDeclareFunction') {
		return nameOf(node.id) || null;
	}
	if (
		(node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') &&
		parent?.type === 'VariableDeclarator'
	) {
		return nameOf(parent.id) || null;
	}
	return null;
}

/** A relative module specifier, resolved to a corpus path (repo-relative, `.ts`). */
function resolveModule(fromFile: string, specifier: string): string | null {
	if (!specifier.startsWith('.')) return null;
	const joined = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
	return joined.endsWith('.ts') ? joined : `${joined}.ts`;
}

/** The bindings a file's top level gives callee names: own functions + imports. */
function fileBindings(file: string, program: AstNode): FileBindings {
	const names = new Map<string, string>();
	const namespaces = new Map<string, string>();
	walkAst(program, [], (node, ancestors) => {
		if (node.type === 'ImportDeclaration') {
			const module = resolveModule(file, String((node.source as AstNode).value));
			if (module === null) return;
			for (const specifier of (node.specifiers as AstNode[]) ?? []) {
				const local = nameOf(specifier.local);
				if (specifier.type === 'ImportNamespaceSpecifier') namespaces.set(local, module);
				if (specifier.type === 'ImportSpecifier') {
					const imported = specifier.imported as AstNode;
					const importedName =
						imported.type === 'StringLiteral' ? String(imported.value) : nameOf(imported);
					names.set(local, `${module}#${importedName}`);
				}
			}
			return;
		}
		if (ancestors.some((ancestor) => FUNCTION_TYPES.has(ancestor.type))) return;
		const name = functionName(node, ancestors.at(-1));
		if (name !== null) names.set(name, `${file}#${name}`);
	});
	return { names, namespaces };
}

/** What a function scope binds a name to. */
type LocalBinding =
	| { kind: 'none' }
	| { kind: 'local' }
	| { kind: 'import'; module: string; imported: string }
	| { kind: 'namespace'; module: string };

/** The module a `await import('<relative>')` initialiser loads, or null. */
function dynamicImportOf(file: string, init: AstNode | null | undefined): string | null {
	if (init === null || init === undefined) return null;
	const value = unwrap(init);
	const isImport =
		value.type === 'ImportExpression' ||
		(value.type === 'CallExpression' && (value.callee as AstNode).type === 'Import');
	if (!isImport) return null;
	const argument = (value.source ?? (value.arguments as AstNode[])[0]) as AstNode | undefined;
	return argument?.type === 'StringLiteral' ? resolveModule(file, String(argument.value)) : null;
}

/**
 * What `scope` (a function) binds `name` to itself — a parameter or a
 * declaration in its own body: a destructured / namespace DYNAMIC import
 * (`const { f } = await import('./m.ts')`, `const m = await import(…)`) is
 * followed to its module; anything else is a local.
 */
function scopeBinding(scope: AstNode, name: string, file: string): LocalBinding {
	for (const param of (scope.params as AstNode[]) ?? []) {
		const target = param.type === 'TSParameterProperty' ? (param.parameter as AstNode) : param;
		if (patternNames(target).includes(name)) return { kind: 'local' };
	}
	let binding: LocalBinding = { kind: 'none' };
	walkAst(scope.body, [], (node, ancestors) => {
		if (
			binding.kind !== 'none' ||
			ancestors.some((ancestor) => FUNCTION_TYPES.has(ancestor.type))
		) {
			return;
		}
		if (
			(node.type === 'FunctionDeclaration' || node.type === 'TSDeclareFunction') &&
			nameOf(node.id) === name
		) {
			binding = { kind: 'local' };
		}
		if (node.type !== 'VariableDeclarator' || !patternNames(node.id).includes(name)) return;
		binding = { kind: 'local' };
		const module = dynamicImportOf(file, node.init as AstNode | null);
		if (module === null) return;
		const id = node.id as AstNode;
		if (id.type === 'Identifier') {
			binding = { kind: 'namespace', module };
			return;
		}
		for (const property of (id.properties as AstNode[]) ?? []) {
			if (property.type !== 'ObjectProperty' || property.computed === true) continue;
			const value = property.value as AstNode;
			if (value.type === 'Identifier' && nameOf(value) === name) {
				binding = { kind: 'import', module, imported: nameOf(property.key) };
			}
		}
	});
	return binding;
}

/**
 * The declaration a call's callee refers to, through the bindings in scope:
 * `f(…)` → the nearest function scope's own binding of `f` (a dynamic import is
 * followed; any other local — a predicate shadowing the import — is that local,
 * never a mint), else the file's top-level function or named import;
 * `ns.f(…)` → `f` of the namespace's module (static or dynamic import).
 */
function calleeId(
	call: AstNode,
	file: string,
	chain: readonly AstNode[],
	facts: BrandCorpusFacts,
): string {
	const own = facts.bindings.get(file);
	const nearest = (name: string): LocalBinding => {
		for (const scope of [...chain].reverse()) {
			if (!FUNCTION_TYPES.has(scope.type)) continue;
			const binding = scopeBinding(scope, name, file);
			if (binding.kind !== 'none') return binding;
		}
		return { kind: 'none' };
	};
	const callee = call.callee as AstNode;
	if (callee.type === 'Identifier') {
		const name = nameOf(callee);
		const binding = nearest(name);
		if (binding.kind === 'import') return `${binding.module}#${binding.imported}`;
		if (binding.kind !== 'none') return `${file}#${name}@local`;
		return own?.names.get(name) ?? '';
	}
	if (
		callee.type === 'MemberExpression' &&
		callee.computed !== true &&
		(callee.object as AstNode).type === 'Identifier'
	) {
		const namespace = nameOf(callee.object);
		const binding = nearest(namespace);
		const module =
			binding.kind === 'namespace'
				? binding.module
				: binding.kind === 'none'
					? own?.namespaces.get(namespace)
					: undefined;
		if (module !== undefined) return `${module}#${nameOf(callee.property)}`;
	}
	return '';
}

/** The trusted declaration of `kind` a call refers to, or undefined. */
function trustedCallee(
	call: AstNode,
	kinds: readonly BrandDeclaration['kind'][],
	file: string,
	chain: readonly AstNode[],
	facts: BrandCorpusFacts,
): BrandDeclaration | undefined {
	const declaration = facts.declarations.get(calleeId(call, file, chain, facts));
	return declaration?.trusted === true && kinds.includes(declaration.kind)
		? declaration
		: undefined;
}

/**
 * Gather the corpus-wide facts: brand aliases (to a fixed point), every
 * brand-claiming function, each file's callee bindings — and which claims are
 * trusted (see BrandDeclaration.trusted).
 */
export function collectBrandFacts(corpus: readonly CorpusFile[]): BrandCorpusFacts {
	const brandTypes = new Set(MINTED_BRANDS);
	let grew = true;
	while (grew) {
		grew = false;
		for (const { program } of corpus) {
			walkAst(program, [], (node) => {
				if (node.type !== 'TSTypeAliasDeclaration') return;
				const name = nameOf(node.id);
				if (!brandTypes.has(name) && typeIsBranded(node.typeAnnotation, brandTypes)) {
					brandTypes.add(name);
					grew = true;
				}
			});
		}
	}
	const facts: BrandCorpusFacts = { brandTypes, declarations: new Map(), bindings: new Map() };
	const bodies = new Map<string, { node: AstNode; chain: AstNode[]; paramName: string }>();
	for (const { file, program } of corpus) {
		facts.bindings.set(file, fileBindings(file, program));
		walkAst(program, [], (node, ancestors) => {
			const name = functionName(node, ancestors.at(-1));
			if (name === null) return;
			const returnType = (node.returnType as AstNode | null | undefined)?.typeAnnotation as
				| AstNode
				| undefined;
			if (returnType === undefined) return;
			const predicate = returnType.type === 'TSTypePredicate';
			if (!typeIsBranded(predicate ? returnType.typeAnnotation : returnType, brandTypes)) return;
			const nested = ancestors.some((ancestor) => FUNCTION_TYPES.has(ancestor.type));
			const line = (node.loc as { start: { line: number } }).start.line;
			const id = nested ? `${file}#${name}@${line}` : `${file}#${name}`;
			const paramName = predicate ? nameOf(returnType.parameterName) : '';
			const declared = node.type === 'TSDeclareFunction';
			const kind: BrandDeclaration['kind'] = !predicate
				? 'producer'
				: returnType.asserts === true
					? 'asserts'
					: 'predicate';
			facts.declarations.set(id, {
				id,
				file,
				line,
				kind,
				param: predicate
					? ((node.params as AstNode[]) ?? []).findIndex((param) =>
							patternNames(param).includes(paramName),
						)
					: -1,
				declared,
				trusted: file === BRAND_MINT_HOME || (kind === 'producer' && !declared),
			});
			if (!declared && kind !== 'producer') {
				bodies.set(id, { node, chain: [...ancestors, node], paramName });
			}
		});
	}
	// an asserter / predicate outside the home is trusted once its body hands the
	// narrowed parameter to a trusted asserter / predicate — to a fixed point
	let proved = true;
	while (proved) {
		proved = false;
		for (const [id, body] of bodies) {
			const declaration = facts.declarations.get(id) as BrandDeclaration;
			if (declaration.trusted) continue;
			walkAst(body.node.body, [], (node, ancestors) => {
				if (declaration.trusted || node.type !== 'CallExpression') return;
				const chain = [...body.chain, ...ancestors];
				const mint = trustedCallee(node, ['asserts', 'predicate'], declaration.file, chain, facts);
				const argument = mint === undefined ? undefined : (node.arguments as AstNode[])[mint.param];
				if (argument?.type === 'Identifier' && nameOf(argument) === body.paramName) {
					declaration.trusted = true;
					proved = true;
				}
			});
		}
	}
	return facts;
}

/**
 * The brand claims OUTSIDE the mint home the gate must see: every asserter /
 * predicate (each one is a mint), every producer (a function whose declared
 * return is a brand — tsc lets an `any` reach it uncast, so each is REVIEWED),
 * every `declare function` claiming a brand (a claim nothing proves), and
 * whether each is trusted.
 */
export function brandClaimsOutsideHome(facts: BrandCorpusFacts): BrandDeclaration[] {
	return [...facts.declarations.values()]
		.filter((declaration) => declaration.file !== BRAND_MINT_HOME)
		.sort((left, right) => left.id.localeCompare(right.id));
}

/** Strip value wrappers that do not change WHICH value it is (`!`, parens, `await`). */
function unwrap(node: AstNode): AstNode {
	let current = node;
	while (
		current.type === 'TSNonNullExpression' ||
		current.type === 'ParenthesizedExpression' ||
		current.type === 'AwaitExpression'
	) {
		current = (current.expression ?? current.argument) as AstNode;
	}
	return current;
}

/** Where a hole is judged: its file, the chain of nodes above it, the facts. */
interface HoleContext {
	file: string;
	chain: readonly AstNode[];
	facts: BrandCorpusFacts;
	holeStart: number;
	holeEnd: number;
}

/** Is this initialiser a proof-carrying value (a trusted producer's answer)? */
function brandedInit(init: AstNode | null | undefined, context: HoleContext): boolean {
	if (init === null || init === undefined) return false;
	const value = unwrap(init);
	if (value.type === 'CallExpression') {
		return (
			trustedCallee(value, ['producer'], context.file, context.chain, context.facts) !== undefined
		);
	}
	if (value.type === 'LogicalExpression' || value.type === 'ConditionalExpression') {
		const arms =
			value.type === 'LogicalExpression'
				? [value.left, value.right]
				: [value.consequent, value.alternate];
		return (arms as AstNode[]).every(
			(arm) =>
				brandedInit(arm, context) ||
				unwrap(arm).type === 'NullLiteral' ||
				(unwrap(arm).type === 'Identifier' && nameOf(unwrap(arm)) === 'undefined'),
		);
	}
	return false;
}

const contains = (outer: AstNode, start: number, end: number) =>
	(outer.start as number) <= start && end <= (outer.end as number);

/** The operands of a `&&` (or `||`) chain, flattened. */
function chainOperands(node: AstNode, operator: '&&' | '||'): AstNode[] {
	const value = unwrap(node);
	if (value.type === 'LogicalExpression' && value.operator === operator) {
		return [
			...chainOperands(value.left as AstNode, operator),
			...chainOperands(value.right as AstNode, operator),
		];
	}
	return [value];
}

/** Does this statement always leave the block (throw / return / continue / break)? */
function exits(statement: AstNode): boolean {
	const last =
		statement.type === 'BlockStatement'
			? ((statement.body as AstNode[]).at(-1) ?? statement)
			: statement;
	return ['ThrowStatement', 'ReturnStatement', 'ContinueStatement', 'BreakStatement'].includes(
		last.type,
	);
}

/**
 * Where, in `scope` (not descending into nested functions), the value `matches`
 * picks out is PROVEN for the hole — the offsets each proof holds from:
 *  - an asserter call as a statement of a block that encloses the hole, ended
 *    before it (never inside a branch the hole is not in);
 *  - a predicate as the test (or an `&&` conjunct) of an `if` whose consequent
 *    encloses the hole;
 *  - a NEGATED predicate as the test (or an `||` disjunct) of an `if` whose
 *    consequent always exits, in a block enclosing the hole, ended before it.
 */
function proofOffsets(
	scope: AstNode,
	matches: (argument: AstNode) => boolean,
	context: HoleContext,
): number[] {
	const offsets: number[] = [];
	const { holeStart, holeEnd } = context;
	const proves = (call: AstNode, kinds: readonly BrandDeclaration['kind'][]) => {
		if (call.type !== 'CallExpression') return false;
		const mint = trustedCallee(call, kinds, context.file, context.chain, context.facts);
		const argument = mint === undefined ? undefined : (call.arguments as AstNode[])[mint.param];
		return argument !== undefined && matches(argument);
	};
	const body = FUNCTION_TYPES.has(scope.type) ? scope.body : scope;
	walkAst(body, [], (node, ancestors) => {
		if (ancestors.some((ancestor) => FUNCTION_TYPES.has(ancestor.type))) return;
		const parent = ancestors.at(-1);
		const enclosingBlock =
			parent !== undefined &&
			(parent.type === 'BlockStatement' || parent.type === 'Program') &&
			contains(parent, holeStart, holeEnd) &&
			(node.end as number) <= holeStart;
		if (node.type === 'ExpressionStatement' && enclosingBlock) {
			if (proves(unwrap(node.expression as AstNode), ['asserts'])) offsets.push(node.end as number);
		}
		if (node.type !== 'IfStatement') return;
		const consequent = node.consequent as AstNode;
		if (
			contains(consequent, holeStart, holeEnd) &&
			chainOperands(node.test as AstNode, '&&').some((operand) =>
				proves(operand, ['predicate', 'asserts']),
			)
		) {
			offsets.push(consequent.start as number);
		}
		if (
			enclosingBlock &&
			exits(consequent) &&
			chainOperands(node.test as AstNode, '||').some(
				(operand) =>
					operand.type === 'UnaryExpression' &&
					operand.operator === '!' &&
					proves(unwrap(operand.argument as AstNode), ['predicate']),
			)
		) {
			offsets.push(node.end as number);
		}
	});
	return offsets;
}

interface Binding {
	kind: 'param' | 'declarator';
	annotated: boolean;
	brandedAnnotation: boolean;
	literalInit: boolean;
	brandedInit: boolean;
	isConst: boolean;
}

/** Collect, in `scope` (not descending into nested functions), the facts about `name`. */
function scopeFacts(
	scope: AstNode,
	name: string,
	context: HoleContext,
): { bindings: Binding[]; reassignedAt: number[] } {
	const bindings: Binding[] = [];
	const reassignedAt: number[] = [];
	const { brandTypes } = context.facts;
	if (FUNCTION_TYPES.has(scope.type)) {
		for (const param of (scope.params as AstNode[]) ?? []) {
			const target = param.type === 'TSParameterProperty' ? (param.parameter as AstNode) : param;
			if (!patternNames(target).includes(name)) continue;
			const annotation = (
				(target.type === 'AssignmentPattern' ? (target.left as AstNode) : target).typeAnnotation as
					| AstNode
					| undefined
			)?.typeAnnotation;
			bindings.push({
				kind: 'param',
				annotated: annotation !== undefined,
				brandedAnnotation: annotation !== undefined && typeIsBranded(annotation, brandTypes),
				literalInit: false,
				brandedInit: false,
				isConst: false,
			});
		}
	}
	const body = FUNCTION_TYPES.has(scope.type) ? scope.body : scope;
	walkAst(body, [], (node, ancestors) => {
		// nested functions are their own scopes
		if (ancestors.some((ancestor) => FUNCTION_TYPES.has(ancestor.type))) return;
		if (node.type === 'VariableDeclarator' && patternNames(node.id).includes(name)) {
			const declaration = ancestors.at(-1);
			const id = node.id as AstNode;
			const annotation =
				id.type === 'Identifier'
					? ((id.typeAnnotation as AstNode | undefined)?.typeAnnotation as AstNode | undefined)
					: undefined;
			const init = node.init as AstNode | null;
			const literal =
				init !== null &&
				(init.type === 'StringLiteral' ||
					(init.type === 'TemplateLiteral' && (init.expressions as unknown[]).length === 0));
			bindings.push({
				kind: 'declarator',
				annotated: annotation !== undefined,
				// an annotation alone proves nothing for a declarator: `const t: Brand =
				// JSON.parse(s)` type-checks (an `any` needs no cast) — the value must be
				// branded too
				brandedAnnotation:
					annotation !== undefined &&
					typeIsBranded(annotation, brandTypes) &&
					id.type === 'Identifier' &&
					brandedInit(init, context),
				literalInit: id.type === 'Identifier' && literal,
				brandedInit: id.type === 'Identifier' && brandedInit(init, context),
				isConst: declaration?.kind === 'const',
			});
		}
		if (
			(node.type === 'AssignmentExpression' &&
				(node.left as AstNode).type === 'Identifier' &&
				nameOf(node.left) === name) ||
			(node.type === 'UpdateExpression' &&
				(node.argument as AstNode).type === 'Identifier' &&
				nameOf(node.argument) === name)
		) {
			reassignedAt.push(node.start as number);
		}
	});
	return { bindings, reassignedAt };
}

/**
 * A member path hole (`query.tableName`) is branded only by a proof on the SAME
 * path (by source text) in its nearest function (proofOffsets) —
 * `assertMatrixTable(query.tableName)` then `"${query.tableName}"`. Stated
 * limit: a write to that member between the two is not looked for.
 */
function memberProven(
	member: AstNode,
	program: AstNode,
	source: string,
	context: HoleContext,
): boolean {
	const path = source.slice(member.start as number, member.end as number);
	const scope =
		[...context.chain].reverse().find((ancestor) => FUNCTION_TYPES.has(ancestor.type)) ?? program;
	const matches = (argument: AstNode) =>
		source.slice(argument.start as number, argument.end as number) === path;
	return proofOffsets(scope, matches, context).length > 0;
}

/** Judge one hole expression in its scope chain. */
function judgeHole(
	expression: AstNode,
	ancestors: readonly AstNode[],
	file: string,
	program: AstNode,
	source: string,
	facts: BrandCorpusFacts,
): HoleVerdict {
	const value = unwrap(expression);
	const context: HoleContext = {
		file,
		chain: ancestors,
		facts,
		holeStart: value.start as number,
		holeEnd: value.end as number,
	};
	if (value.type === 'StringLiteral') return 'literal';
	if (value.type === 'TemplateLiteral' && (value.expressions as unknown[]).length === 0) {
		return 'literal';
	}
	if (value.type === 'CallExpression') {
		return trustedCallee(value, ['producer'], file, ancestors, facts) !== undefined
			? 'branded'
			: 'unbranded';
	}
	if (value.type === 'MemberExpression' && value.computed !== true) {
		return memberProven(value, program, source, context) ? 'branded' : 'unbranded';
	}
	if (value.type !== 'Identifier') return 'unbranded';
	const name = nameOf(value);
	const scopes = [
		...ancestors.filter((ancestor) => FUNCTION_TYPES.has(ancestor.type)).reverse(),
		program,
	];
	for (const scope of scopes) {
		const found = scopeFacts(scope, name, context);
		if (found.bindings.length === 0) continue;
		// a proof holds from its offset until the name is re-assigned
		const proven = proofOffsets(
			scope,
			(argument) => argument.type === 'Identifier' && nameOf(argument) === name,
			context,
		).some((from) => !found.reassignedAt.some((at) => at >= from && at < context.holeStart));
		if (proven) return 'branded';
		if (found.reassignedAt.length > 0) return 'unbranded';
		if (
			found.bindings.every(
				(binding) => binding.literalInit && binding.isConst && !binding.annotated,
			)
		) {
			return 'literal';
		}
		const typed = found.bindings.every(
			(binding) =>
				binding.brandedAnnotation ||
				(!binding.annotated && binding.brandedInit) ||
				(binding.literalInit && binding.isConst),
		);
		return typed ? 'branded' : 'unbranded';
	}
	return 'unbranded';
}

/** Every table-identifier hole of one parsed file, judged. */
export function tableHolesOf(
	file: string,
	source: string,
	program: AstNode,
	facts: BrandCorpusFacts,
): TableHole[] {
	const holes: TableHole[] = [];
	walkAst(program, [], (node, ancestors) => {
		if (node.type !== 'TemplateLiteral') return;
		const quasis = node.quasis as Array<{ value: { raw: string } }>;
		const expressions = node.expressions as AstNode[];
		let text = '';
		for (let index = 0; index < expressions.length; index++) {
			text += quasis[index]?.value.raw ?? '';
			if (TABLE_POSITION.test(text)) {
				const expression = expressions[index] as AstNode;
				holes.push({
					file,
					line: (expression.loc as { start: { line: number } }).start.line,
					expression: source.slice(expression.start as number, expression.end as number),
					verdict: judgeHole(expression, [...ancestors, node], file, program, source, facts),
				});
			}
			text += '\u0000';
		}
	});
	return holes;
}

/** Every `as <Brand>` / `<Brand>x` cast of a parsed file (a mint outside matrix.ts). */
export function brandCastsOf(program: AstNode, facts: BrandCorpusFacts): number[] {
	const lines: number[] = [];
	walkAst(program, [], (node) => {
		if (
			node.type !== 'TSAsExpression' &&
			node.type !== 'TSTypeAssertion' &&
			node.type !== 'TSSatisfiesExpression'
		) {
			return;
		}
		if (node.type === 'TSSatisfiesExpression') return;
		if (typeMentions(node.typeAnnotation, facts.brandTypes)) {
			lines.push((node.loc as { start: { line: number } }).start.line);
		}
	});
	return lines;
}

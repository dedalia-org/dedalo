/**
 * Tripwire (RCX-032 review #1): ONE door sets `surface: 'mcp_stdio'` — the
 * stand-alone MCP stdio server (src/ai/mcp/server.ts).
 *
 * The surface is what opens the MCP media import drop-box (a door that serves
 * the operator's own machine and nobody else); request_context.ts states the
 * sole-setter rule, and a rule stated in a header is tripwired or deleted. A
 * second setter — a web handler, the in-app assistant's bridge, a helper that
 * "just marks" its context — would hand the drop-box to the web.
 *
 * MEASURED ON THE PARSED PROGRAM, over the write-path corpus (every non-test
 * `.ts` under src/, tools/, scripts/ — test/helpers/write_path_corpus.ts,
 * floor WRITE_PATH_CORPUS_FLOOR). Two censuses:
 *
 * 1. THE LITERAL. Every string literal or template chunk CONTAINING `mcp_stdio`
 *    (a JSON-bearing string included) is classified; only three positions are
 *    legal —
 *    - the TYPE (`readonly surface?: 'mcp_stdio'`) in request_context.ts;
 *    - the SETTER (an object property `surface: 'mcp_stdio'`, `as const`
 *      allowed) in src/ai/mcp/server.ts — exactly one;
 *    - a READER: an `===` / `!==` comparison, anywhere.
 *    Anything else is red: a second setter, an alias (`const S = 'mcp_stdio'`)
 *    a setter could later spread, a template, a JSON string.
 * 2. THE ASSIGNMENT SITE, whatever its value. A setter need not spell the
 *    literal (`surface: body.surface`, `surface: parent.surface`, a shorthand
 *    `{ surface }`): EVERY object property keyed `surface` whose value is not a
 *    string literal is a COMPUTED surface site, and the census of them must
 *    EQUAL the reviewed list below (file + value text, each with its reason —
 *    today all are the read frontier's own `surface`, a different type). A new
 *    one is red until a reviewer decides it is not a request-context setter; a
 *    vanished one is red too (the list is exact). Every assignment to a
 *    `.surface` member is red (RequestContext.surface is readonly).
 * A file that does not parse is RED. Positive controls plant each violation
 * through the same classifiers.
 *
 * HONEST LIMIT: a computed key (`{ [k]: v }`), a spread of an object built
 * elsewhere (`{ ...fromJson }`), and `Object.assign` are undecidable from one
 * site's source.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import {
	REPO_ROOT,
	WRITE_PATH_CORPUS_FLOOR,
	writePathSourceFiles,
} from '../helpers/write_path_corpus.ts';

const SURFACE = 'mcp_stdio';
/** The value embedded in a longer string (`{"surface":"mcp_stdio"}`) — a whole
 * word, so a file name like `mcp_stdio_surface_tripwire.test.ts` is not one. */
const EMBEDDED = /(^|[^A-Za-z0-9_])mcp_stdio([^A-Za-z0-9_]|$)/;
const TYPE_FILE = 'src/core/security/request_context.ts';
const SETTER_FILE = 'src/ai/mcp/server.ts';

type Kind = 'type' | 'setter' | 'reader' | 'other' | 'computed' | 'assign';
interface Site {
	file: string;
	line: number;
	kind: Kind;
	/** For a computed surface site: the value's source text. */
	value?: string;
}

/**
 * The REVIEWED computed `surface:` sites — `<file> | <value text>` → why it is
 * not a RequestContext setter. None reaches runWithRequestContext.
 */
const COMPUTED_SURFACE_REVIEWED: Record<string, string> = {
	'src/core/identify/path_read.ts | scope.surface': 'read-frontier scope (FrontierSurface)',
	'src/core/search/conform.ts | scope.surface': 'read-frontier scope (FrontierSurface)',
	'src/core/search/hop_scope.ts | scope.surface': 'frontier refusal note (FrontierRefusal)',
	'src/diffusion/resolve/resolver.ts | scope.surface': 'frontier refusal note (FrontierRefusal)',
	'src/core/section/read.ts | (source as { tm_surface?: unknown }).tm_surface':
		'Time Machine list surface (TimeMachineScopeKind), validated',
	'src/core/resolve/read_tm.ts | source.tm_surface': 'Time Machine list surface, validated',
	'scripts/client_test_runner.ts | name': 'accessibility finding row (the page it was found on)',
	'scripts/lib/test_components.ts | tld': 'test-isolation graph edge label',
	'scripts/lib/test_components.ts | scope': 'test-isolation graph edge label',
	'scripts/lib/test_components.ts | file': 'test-isolation graph edge label',
};

interface Node {
	type: string;
	start?: number;
	end?: number;
	loc?: { start: { line: number } };
	[key: string]: unknown;
}

function isNode(value: unknown): value is Node {
	return typeof value === 'object' && value !== null && typeof (value as Node).type === 'string';
}

/** Walk with the ancestor chain; call `visit` on every node. */
function walk(node: Node, ancestors: Node[], visit: (node: Node, ancestors: Node[]) => void): void {
	visit(node, ancestors);
	const chain = [...ancestors, node];
	for (const [key, value] of Object.entries(node)) {
		if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments') continue;
		if (Array.isArray(value)) {
			for (const item of value) if (isNode(item)) walk(item, chain, visit);
		} else if (isNode(value)) {
			walk(value, chain, visit);
		}
	}
}

function keyName(property: Node): string | null {
	const key = property.key as Node | undefined;
	if (key === undefined) return null;
	if (key.type === 'Identifier') return key.name as string;
	if (key.type === 'StringLiteral') return key.value as string;
	return null;
}

/** The position of one `mcp_stdio` literal, judged by its parents. */
function classify(ancestors: Node[]): Kind {
	let index = ancestors.length - 1;
	// `'mcp_stdio' as const` / satisfies / parentheses: look through them.
	while (
		index >= 0 &&
		['TSAsExpression', 'TSSatisfiesExpression', 'ParenthesizedExpression'].includes(
			ancestors[index]?.type as string,
		)
	) {
		index--;
	}
	const parent = ancestors[index];
	if (parent === undefined) return 'other';
	if (parent.type === 'TSLiteralType') return 'type';
	if (parent.type === 'BinaryExpression' && ['===', '!=='].includes(parent.operator as string)) {
		return 'reader';
	}
	if (
		parent.type === 'ObjectProperty' &&
		keyName(parent) === 'surface' &&
		!(parent.computed as boolean)
	) {
		return 'setter';
	}
	return 'other';
}

/** A `surface` object property whose value is not a string literal. */
function computedSurface(node: Node, source: string): string | null {
	if (node.type !== 'ObjectProperty' || node.computed === true || keyName(node) !== 'surface') {
		return null;
	}
	let value = node.value as Node;
	while (
		['TSAsExpression', 'TSSatisfiesExpression', 'ParenthesizedExpression'].includes(value.type)
	) {
		value = value.expression as Node;
	}
	if (value.type === 'StringLiteral') return null; // a literal: the literal census judges it
	const raw = node.value as Node;
	return source.slice(raw.start ?? 0, raw.end ?? 0);
}

/** `x.surface = …` / `x['surface'] = …` — always red (the field is readonly). */
function assignsSurface(node: Node): boolean {
	if (node.type !== 'AssignmentExpression') return false;
	const left = node.left as Node;
	if (left.type !== 'MemberExpression') return false;
	const property = left.property as Node;
	return left.computed === true
		? property.type === 'StringLiteral' && property.value === 'surface'
		: property.type === 'Identifier' && property.name === 'surface';
}

/** Every `mcp_stdio` site and every computed / assigned `surface` in one source text. */
function sitesIn(file: string, source: string): Site[] {
	const ast = parse(source, {
		sourceType: 'unambiguous',
		plugins: file.endsWith('.ts') ? ['typescript'] : [],
		errorRecovery: false,
	}).program as unknown as Node;
	const sites: Site[] = [];
	walk(ast, [], (node, ancestors) => {
		const line = node.loc?.start.line ?? 0;
		const computed = computedSurface(node, source);
		if (computed !== null) sites.push({ file, line, kind: 'computed', value: computed });
		if (assignsSurface(node)) sites.push({ file, line, kind: 'assign' });
		if (node.type === 'StringLiteral' && node.value === SURFACE) {
			sites.push({ file, line, kind: classify(ancestors) });
		} else if (node.type === 'StringLiteral' && EMBEDDED.test(node.value as string)) {
			sites.push({ file, line, kind: 'other' }); // a JSON-bearing string
		} else if (node.type === 'TemplateElement') {
			const raw = (node.value as { raw?: string } | undefined)?.raw ?? '';
			if (raw.includes(SURFACE)) sites.push({ file, line, kind: 'other' });
		}
	});
	return sites;
}

function reviewKey(site: Site): string {
	return `${site.file} | ${site.value ?? ''}`;
}

/** The violations among sites, given where the type and the setter may live. */
function violations(sites: Site[]): string[] {
	const out: string[] = [];
	const setters = sites.filter((site) => site.kind === 'setter');
	for (const site of sites) {
		const where = `${site.file}:${site.line}`;
		if (site.kind === 'other')
			out.push(`${where}: '${SURFACE}' outside a type, setter or comparison`);
		if (site.kind === 'type' && site.file !== TYPE_FILE) out.push(`${where}: a second type site`);
		if (site.kind === 'setter' && site.file !== SETTER_FILE) {
			out.push(`${where}: a second setter of surface '${SURFACE}'`);
		}
		if (site.kind === 'assign') out.push(`${where}: an assignment to a .surface member`);
		if (site.kind === 'computed' && !(reviewKey(site) in COMPUTED_SURFACE_REVIEWED)) {
			out.push(`${where}: an unreviewed computed surface: ${site.value}`);
		}
	}
	if (setters.length !== 1) out.push(`expected exactly one setter, found ${setters.length}`);
	return out;
}

describe('mcp_stdio: the stand-alone MCP server is the ONE setter', () => {
	test('census over the write-path corpus: the type, the one setter, readers, the reviewed computed sites', () => {
		const files = writePathSourceFiles();
		expect(files.length).toBeGreaterThan(WRITE_PATH_CORPUS_FLOOR);
		const sites: Site[] = [];
		const unparsed: string[] = [];
		for (const file of files) {
			const source = readFileSync(join(REPO_ROOT, file), 'utf8');
			if (!source.includes(SURFACE) && !source.includes('surface')) continue;
			try {
				sites.push(...sitesIn(file, source));
			} catch (error) {
				unparsed.push(`${file}: ${String(error)}`);
			}
		}
		expect(unparsed).toEqual([]);
		expect(violations(sites)).toEqual([]);
		// Anti-vacuity: the census sees the real type, setter and reader.
		expect(sites.some((site) => site.kind === 'type' && site.file === TYPE_FILE)).toBe(true);
		expect(sites.filter((site) => site.kind === 'setter').map((site) => site.file)).toEqual([
			SETTER_FILE,
		]);
		expect(sites.some((site) => site.kind === 'reader')).toBe(true);
		// The reviewed list is EXACT: a vanished site is a stale review, red too.
		const seen = [...new Set(sites.filter((site) => site.kind === 'computed').map(reviewKey))];
		expect(seen.sort()).toEqual(Object.keys(COMPUTED_SURFACE_REVIEWED).sort());
	});

	test('positive controls: each planted route is red, the legal shapes are not', () => {
		const real = [
			{ file: TYPE_FILE, line: 1, kind: 'type' as const },
			{ file: SETTER_FILE, line: 1, kind: 'setter' as const },
		];
		const planted: Record<string, string> = {
			'a second setter (web handler)':
				"runWithRequestContext({ principal, surface: 'mcp_stdio' }, handler);",
			'a second setter, as const': "const context = { surface: 'mcp_stdio' as const };",
			'a quoted key setter': "const context = { 'surface': 'mcp_stdio' };",
			'an alias a setter could spread': "export const STDIO = 'mcp_stdio';",
			'a template': 'const s = `mcp_stdio`;',
			'an argument': "mark('mcp_stdio');",
			'a JSON-bearing string': 'const context = JSON.parse(\'{"surface":"mcp_stdio"}\');',
			'a computed setter from the body':
				"runWithRequestContext({ principal, surface: body.surface as RequestContext['surface'] }, f);",
			'a computed setter from a parent': 'const context = { ...base, surface: parent.surface };',
			'a shorthand setter': 'const surface = pick(); run({ requestId, surface });',
			'a concatenated value': "const context = { surface: ('mcp_' + 'stdio') as 'mcp_stdio' };",
			'an assignment': '(context as { surface?: string }).surface = name;',
			'a quoted assignment': "context['surface'] = name;",
		};
		for (const [name, source] of Object.entries(planted)) {
			const sites = sitesIn('src/core/zz_planted.ts', source);
			expect(sites.length, name).toBeGreaterThan(0);
			expect(violations([...real, ...sites]).length, name).toBeGreaterThan(0);
		}
		const legal = sitesIn(
			'src/core/zz_reader.ts',
			"if (ctx?.surface === 'mcp_stdio') x(); if ('mcp_stdio' !== y) z();",
		);
		expect(legal.map((site) => site.kind)).toEqual(['reader', 'reader']);
		expect(violations([...real, ...legal])).toEqual([]);
		// Without the real setter the census is red too (exactly one).
		expect(violations([real[0] as Site])).toContain('expected exactly one setter, found 0');
	});
});

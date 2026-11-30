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
 * MEASURED ON THE PARSED PROGRAM, over every `.ts`/`.js` under src/ and tools/:
 * EVERY occurrence of the literal `mcp_stdio` (string literal or template
 * chunk) is classified, and only three positions are legal —
 *   - the TYPE (`readonly surface?: 'mcp_stdio'`) in request_context.ts;
 *   - the SETTER (an object property `surface: 'mcp_stdio'`, `as const`
 *     allowed) in src/ai/mcp/server.ts — exactly one;
 *   - a READER: an `===` / `!==` comparison, anywhere.
 * Anything else is red: a second setter, an alias (`const S = 'mcp_stdio'`) a
 * setter could later spread, a template. A file that does not parse is RED.
 * Positive controls plant each violation through the same classifier.
 *
 * HONEST LIMIT: a value assembled at run time (`'mcp_' + 'stdio'`) is
 * undecidable from source.
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse } from '@babel/parser';

const ROOT = join(import.meta.dir, '..', '..');
const SURFACE = 'mcp_stdio';
const TYPE_FILE = 'src/core/security/request_context.ts';
const SETTER_FILE = 'src/ai/mcp/server.ts';

type Kind = 'type' | 'setter' | 'reader' | 'other';
interface Site {
	file: string;
	line: number;
	kind: Kind;
}

interface Node {
	type: string;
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

/** Every `mcp_stdio` site in one source text. */
function sitesIn(file: string, source: string): Site[] {
	const ast = parse(source, {
		sourceType: 'unambiguous',
		plugins: file.endsWith('.ts') ? ['typescript'] : [],
		errorRecovery: false,
	}).program as unknown as Node;
	const sites: Site[] = [];
	walk(ast, [], (node, ancestors) => {
		const line = node.loc?.start.line ?? 0;
		if (node.type === 'StringLiteral' && node.value === SURFACE) {
			sites.push({ file, line, kind: classify(ancestors) });
		} else if (node.type === 'TemplateElement') {
			const raw = (node.value as { raw?: string } | undefined)?.raw ?? '';
			if (raw.includes(SURFACE)) sites.push({ file, line, kind: 'other' });
		}
	});
	return sites;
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
	}
	if (setters.length !== 1) out.push(`expected exactly one setter, found ${setters.length}`);
	return out;
}

function sourceFiles(): string[] {
	const files: string[] = [];
	for (const tree of ['src', 'tools']) {
		for (const entry of readdirSync(join(ROOT, tree), { recursive: true }).map(String)) {
			if (entry.includes('node_modules')) continue;
			if (!/\.(ts|js)$/.test(entry) || entry.endsWith('.d.ts')) continue;
			files.push(join(ROOT, tree, entry));
		}
	}
	return files;
}

describe('mcp_stdio: the stand-alone MCP server is the ONE setter', () => {
	test('census over src/ and tools/: every site is the type, the setter or a reader', () => {
		const files = sourceFiles();
		expect(files.length).toBeGreaterThan(1_000);
		const sites: Site[] = [];
		const unparsed: string[] = [];
		for (const path of files) {
			const source = readFileSync(path, 'utf8');
			if (!source.includes(SURFACE)) continue;
			const file = relative(ROOT, path).split('\\').join('/');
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

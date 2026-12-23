/**
 * EVERY TEXT OF tool_sitebuilder IS A LABEL (register.json), in every language the tool speaks.
 *
 * Half its buttons, one of its blocking questions and its build notices were English literals: an
 * operator read "Delete site" beside "Publicar". The census is over the tool's whole client,
 * parsed, so a new literal is red wherever it is written:
 *
 *   - PROSE (a literal with a space or a capital between its letters) anywhere but in a position
 *     no user reads: an import, a class name, a selector, an HTTP header, the console, an Error;
 *   - ANY letters in a position a user does read: textContent, placeholder, title…, a chat line,
 *     a dialog;
 *   - the English beside a label (`label(name, english)`, shown while the tool's registration is
 *     older than its code) must BE the registered English, and the name a registered label.
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';

const TOOL = join(import.meta.dir, '../../tools/tool_sitebuilder');
const JS = join(TOOL, 'js');
const register = JSON.parse(readFileSync(join(TOOL, 'register.json'), 'utf8')) as {
	label: Record<string, string>;
	description: Record<string, string>;
	labels: { lang: string; name: string; value: string }[];
};
/** The languages the tools' own labels are written in. */
const LANGS = 'cat deu ell eng eus fra ita nep por spa'.split(' ').map((code) => `lg-${code}`);

const TEXT_PROPERTIES = new Set(
	'textContent innerText innerHTML placeholder title alt ariaLabel value'.split(' '),
);
const TEXT_CALLS = new Set(
	'append_line append_user toast render_empty_state confirm alert prompt Option append prepend'.split(
		' ',
	),
);
const UNREAD_CALLS = new Set(
	'warn error log querySelector querySelectorAll matches Error label indexOf get split startsWith'.split(
		' ',
	),
);

interface Found {
	readonly labels: { name: string; english: string }[];
	readonly literals: string[];
}
interface Node {
	readonly type: string;
	readonly [key: string]: unknown;
}
/** A node, and those around it, the nearest first. */
interface Placed {
	readonly node: Node;
	readonly around: readonly Node[];
}
type Position = 'read' | 'unread' | 'other';

const hasLetters = (text: string) => /\p{L}/u.test(text);
const isProse = (text: string) => hasLetters(text) && /\s|\p{Lu}/u.test(text.trim());
const isNode = (value: unknown): value is Node =>
	typeof (value as Node | null)?.type === 'string' && 'start' in (value as Node);

function* walk(node: Node, around: readonly Node[] = []): Generator<Placed> {
	yield { node, around };
	for (const child of Object.values(node).flat().filter(isNode))
		yield* walk(child, [node, ...around]);
}

/** The text of a literal: a string, or one fixed part of a template. */
function literalText(node: Node): string | null {
	if (node.type === 'StringLiteral') return node.value as string;
	return node.type === 'TemplateElement' ? (node.value as { cooked: string }).cooked : null;
}

/** The last name of `f`, `a.b.f`. */
function lastName(node: Node): string {
	const named = node.type === 'MemberExpression' ? (node.property as Node) : node;
	return named.type === 'Identifier' ? (named.name as string) : '';
}

function positionInCall(call: Node, child: Node): Position {
	const name = lastName(call.callee as Node);
	// append_line(class, text)
	if (name === 'append_line' && (call.arguments as Node[])[0] === child) return 'unread';
	if (TEXT_CALLS.has(name)) return 'read';
	return UNREAD_CALLS.has(name) ? 'unread' : 'other';
}

function positionInAssignment(node: Node): Position {
	const target = lastName(node.left as Node);
	if (TEXT_PROPERTIES.has(target)) return 'read';
	return target === 'className' ? 'unread' : 'other';
}

const POSITIONS: Record<string, (parent: Node, child: Node) => Position> = {
	// compared with, or a `case`: a value of the wire, never a text
	BinaryExpression: (parent) => (/^[!=]==?$/.test(parent.operator as string) ? 'unread' : 'other'),
	SwitchCase: (parent, child) => (parent.test === child ? 'unread' : 'other'),
	CallExpression: positionInCall,
	NewExpression: positionInCall,
	AssignmentExpression: positionInAssignment,
	ObjectProperty: (parent, child) => (parent.key === child ? 'unread' : 'other'),
	ImportDeclaration: () => 'unread',
	ExportNamedDeclaration: (parent, child) => (parent.source === child ? 'unread' : 'other'),
};

/** Where a literal ends up: what the nearest thing around it that knows says. */
function positionOf({ node, around }: Placed): Position {
	let child = node;
	for (const parent of around) {
		const position = POSITIONS[parent.type]?.(parent, child) ?? 'other';
		if (position !== 'other') return position;
		child = parent;
	}
	return 'other';
}

/** Values of the browser and the wire that look like prose and are not. */
const NOT_TEXT = new Set(['Content-Type', 'Accept', 'POST', 'X-Dedalo-Csrf-Token']);
/** A host name shown as the example of one: the same in every language (RFC 2606). */
const EXAMPLE = 'www.example.org';

function isUserText(placed: Placed, text: string): boolean {
	if (NOT_TEXT.has(text) || text === EXAMPLE) return false;
	const position = positionOf(placed);
	if (position === 'unread') return false;
	return position === 'read' ? hasLetters(text) : isProse(text);
}

function census(source: string): Found {
	const placed = [...walk(parse(source, { sourceType: 'module' }).program as unknown as Node)];
	const literals = placed.flatMap((at) => {
		const text = literalText(at.node);
		return text !== null && isUserText(at, text) ? [text] : [];
	});
	const labels = placed
		.filter(
			({ node }) => node.type === 'CallExpression' && lastName(node.callee as Node) === 'label',
		)
		.map(({ node }) => (node.arguments as Node[]).map((arg) => literalText(arg) ?? `(${arg.type})`))
		.map(([name = '', english = '']) => ({ name, english }));
	return { labels, literals };
}

const files = readdirSync(JS).filter((name) => name.endsWith('.js'));
const all = files.map((name) => ({ name, ...census(readFileSync(join(JS, name), 'utf8')) }));

describe('tool_sitebuilder: every text a user reads is a label', () => {
	test('no text is written in the code', () => {
		expect(files.length).toBeGreaterThanOrEqual(5);
		expect(all.flatMap(({ name, literals }) => literals.map((text) => `${name}: ${text}`))).toEqual(
			[],
		);
	});

	test('the English beside a label is the registered English', () => {
		const registered = new Map(
			register.labels
				.filter(({ lang }) => lang === 'lg-eng')
				.map(({ name, value }) => [name, value]),
		);
		const used = all.flatMap(({ labels }) => labels);
		expect(used.length).toBeGreaterThan(40);
		expect(used.filter(({ name, english }) => registered.get(name) !== english)).toEqual([]);
		// and none is registered for nobody
		const names = new Set(used.map(({ name }) => name));
		expect([...registered.keys()].filter((name) => !names.has(name))).toEqual([]);
	});

	test('each label, the title and the description are in every language, with the same values', () => {
		const slots = (text: string) => (text.match(/\{\d\}/g) ?? []).sort().join();
		const names = [...new Set(register.labels.map(({ name }) => name))];
		const wrong = names.filter((name) => {
			const rows = register.labels.filter((label) => label.name === name);
			const langs = rows.map(({ lang }) => lang).sort();
			return (
				langs.join() !== LANGS.join() || new Set(rows.map(({ value }) => slots(value))).size > 1
			);
		});
		expect(wrong).toEqual([]);
		expect(Object.keys(register.label).sort()).toEqual(LANGS);
		expect(Object.keys(register.description).sort()).toEqual(LANGS);
	});
});

describe('the census sees a literal wherever it is written', () => {
	test.each([
		["send.textContent = 'Send'", 'Send'],
		["reload.textContent = 'ok'", 'ok'],
		["self.append_line('sb_error', '✖ ' + (failed ? 'broken' : ''))", 'broken'],
		["window.confirm('Publish ' + slug)", 'Publish '],
		['self.toast(`Build of ${slug} done`)', 'Build of '],
		["const NAMES = { a: 'Not found' }", 'Not found'],
		["const go = () => 'Try again'", 'Try again'],
		["node.setAttribute('aria-label', 'Earlier releases')", 'Earlier releases'],
	])('%s', (source, text) => {
		expect(census(source).literals).toContain(text);
	});

	test('and nothing else', () => {
		const source = `
			import x from './A b.js'
			node.className = 'sb_line sb_user'
			if (body.type === 'Turn end') console.warn('[demo] Not a text', a)
			self.append_line('sb_error', self.label('demo', 'A text', value))
			fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } })`;
		expect(census(source).literals).toEqual([]);
	});
});

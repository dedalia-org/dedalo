/**
 * TOOL_EXPORT CELL TEXT — the server port (tools/tool_export/server/writers/cells.ts)
 * must say exactly what the CLIENT said for the same column/cell, because the
 * server-built files replace files the browser used to build.
 *
 * THE ORACLE IS THE CLIENT FILE ITSELF, not a copy: tools/tool_export/js/flat_table.js
 * is imported and its prototype methods (get_column_label, cell_to_text,
 * _build_header_cell, _build_cell) are run under a minimal window/document stub.
 * (The client's former PLAIN _build_cell mode — the file cells it built itself —
 * is gone with the client file builders; file text is `cell_to_text`, gated below.)
 * If either side changes semantics alone, this is red — which is the point: one
 * rule, two runtimes.
 *
 * Situation: hand-built col lines + cell values covering every branch — media
 * (img/av, multi-value, blank segments, absolute http), iri (multi-value href),
 * section_id/json/text/unknown, null/undefined/'', numbers, non-scalars (the raw
 * formats), label/key fallbacks, show_tipo_in_label with/without a leaf tipo.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cellTypeOfModel } from '../../src/diffusion/export/atoms.ts';
import {
	cellParts,
	cellToText,
	columnLabel,
	columnTitle,
	resolveMediaUrl,
} from '../../tools/tool_export/server/writers/cells.ts';
import { cellHtml } from '../../tools/tool_export/server/writers/html.ts';

const ORIGIN = 'https://dedalo.example.test';

/** A tiny DOM stand-in: only what _build_header_cell / _build_cell touch. */
interface FakeNode {
	tag: string;
	textContent: string;
	title?: string;
	src?: string;
	href?: string;
	target?: string;
	loading?: string;
	className?: string;
	children: FakeNode[];
	appendChild(child: FakeNode): FakeNode;
}

function fakeElement(tag: string): FakeNode {
	const node: FakeNode = {
		tag,
		textContent: '',
		children: [],
		appendChild(child) {
			node.children.push(child);
			return child;
		},
	};
	return node;
}

const globals = globalThis as Record<string, unknown>;
const saved = { window: globals.window, document: globals.document };

// biome-ignore lint/suspicious/noExplicitAny: the client module is untyped JS
let FlatTable: any;

beforeAll(async () => {
	globals.window = { location: { origin: ORIGIN } };
	globals.document = {
		createElement: (tag: string) => fakeElement(tag),
		createTextNode: (text: string) => ({ ...fakeElement('#text'), textContent: text }),
	};
	const module = (await import('../../tools/tool_export/js/flat_table.js')) as {
		flat_table: unknown;
	};
	FlatTable = module.flat_table;
});

afterAll(() => {
	globals.window = saved.window;
	globals.document = saved.document;
});

/** A client instance with the given label option. */
function client(showTipoInLabel: boolean) {
	const instance = new FlatTable();
	instance.config.show_tipo_in_label = showTipoInLabel;
	return instance;
}

const COLS: Record<string, unknown>[] = [
	{
		t: 'col',
		i: 0,
		key: 'section_id',
		label: 'Id',
		cell_type: 'section_id',
		path: [{ component_tipo: 'test102' }],
	},
	{
		t: 'col',
		i: 1,
		key: 'test52',
		label: 'Title',
		cell_type: 'text',
		path: [{ section_tipo: 'test3', component_tipo: 'test52' }],
	},
	{
		t: 'col',
		i: 2,
		key: 'test99.test52',
		label: '',
		cell_type: 'text',
		path: [{ component_tipo: 'test99' }, { component_tipo: 'test52' }],
	},
	{ t: 'col', i: 3, key: '', label: '', cell_type: 'json', path: [] },
	{ t: 'col', i: 4, key: 'img', label: 'Image', cell_type: 'img', path: [{}] },
	{ t: 'col', i: 5, key: 'av', label: 'Video', cell_type: 'av' },
	{ t: 'col', i: 6, key: 'iri', label: 'Link', cell_type: 'iri', path: 'not-an-array' },
	{ t: 'col', i: 7, key: 'x', label: 'Mystery', cell_type: 'future_type', path: [null] },
	{ t: 'col', i: 8, label: 0, key: 0 },
	{ t: 'col', i: 9, label: 'Números «ñ» <b>&</b>', key: 'k', path: [{ component_tipo: '' }] },
];

const VALUES: unknown[] = [
	null,
	undefined,
	'',
	0,
	42,
	'plain',
	' leading space',
	'=HYPERLINK("x")',
	'a | b',
	'/dedalo/media/image/1.5MB/0/test3_1.jpg',
	'/dedalo/media/image/a.jpg | https://cdn.example/b.jpg |  | /dedalo/media/image/c.jpg',
	' | ',
	'http://x.test/a, http://y.test/b',
	'HTTPS://X.TEST/upper',
	'mailto:a@b.test',
	'ftp://files.test/x',
	'javascript:alert(1)',
	'<script>alert(1)</script>',
	{ a: 1 },
	['x', 'y'],
	true,
];

describe('header text equals the client', () => {
	for (const showTipo of [false, true]) {
		test(`get_column_label (show_tipo_in_label=${showTipo}) and the <th> title`, () => {
			const oracle = client(showTipo);
			for (const col of COLS) {
				expect(columnLabel(col, { showTipoInLabel: showTipo })).toBe(
					String(oracle.get_column_label(col)),
				);
				const th = oracle._build_header_cell(col) as FakeNode;
				expect(columnLabel(col, { showTipoInLabel: showTipo })).toBe(String(th.textContent));
				expect(columnTitle(col)).toBe(String(th.title));
			}
		});
	}

	test('the tipo suffix is really exercised (anti-vacuity)', () => {
		expect(columnLabel(COLS[2], { showTipoInLabel: true })).toBe('test99.test52 [test52]');
		expect(columnLabel(COLS[1], { showTipoInLabel: false })).toBe('Title');
	});
});

describe('cell text equals the client', () => {
	test('cell_to_text over every column × value', () => {
		const oracle = client(false);
		let media = 0;
		for (const col of [...COLS, null]) {
			for (const value of VALUES) {
				const expected = oracle.cell_to_text(col, value);
				expect(cellToText(col, value, { origin: ORIGIN })).toBe(expected);
				if (col && (col.cell_type === 'img' || col.cell_type === 'av') && expected.includes(ORIGIN))
					media++;
			}
		}
		expect(media).toBeGreaterThan(0);
	});

	test('resolve_media_url', async () => {
		const { resolve_media_url } = (await import('../../tools/tool_export/js/flat_table.js')) as {
			resolve_media_url: (url: unknown) => string;
		};
		for (const url of [
			'',
			'/dedalo/media/x.jpg',
			'http://a.test/x',
			'https://a.test/x',
			'httpish/path',
			' /space',
		]) {
			expect(resolveMediaUrl(url, ORIGIN)).toBe(resolve_media_url(url));
		}
		expect(resolveMediaUrl(null, ORIGIN)).toBe(resolve_media_url(null));
		expect(resolveMediaUrl(undefined, ORIGIN)).toBe(resolve_media_url(undefined));
	});

	test('rich cells (_build_cell, the HTML download) carry the same parts', () => {
		const oracle = client(false);
		const seen = { link: 0, iriAsText: 0 };
		for (const col of [...COLS, null]) {
			for (const value of VALUES) {
				const td = oracle._build_cell(col, value) as FakeNode;
				const parts = cellParts(col, value, { origin: ORIGIN });
				switch (parts.kind) {
					case 'empty':
						expect(td.children).toEqual([]);
						expect(td.textContent).toBe('');
						break;
					case 'media':
						expect(td.textContent).toBe('');
						expect(
							td.children.map((img) => [img.tag, img.src, img.loading, img.className]),
						).toEqual(parts.urls.map((url) => ['img', url, 'lazy', 'export_media_thumb']));
						break;
					case 'links': {
						const items = td.children.filter((_, index) => index % 2 === 0);
						const separators = td.children.filter((_, index) => index % 2 === 1);
						expect(separators.map((node) => [node.tag, node.textContent])).toEqual(
							separators.map(() => ['#text', ' | ']),
						);
						expect(items.map((node) => [node.tag, node.href, node.textContent])).toEqual(
							parts.items.map((link) =>
								link.href === null ? ['#text', undefined, link.text] : ['a', link.href, link.text],
							),
						);
						for (const link of parts.items) link.href === null ? seen.iriAsText++ : seen.link++;
						break;
					}
					case 'text':
						expect(td.children).toEqual([]);
						expect(String(td.textContent)).toBe(parts.text);
						break;
				}
			}
		}
		// both IRI branches really ran: http(s) links AND non-http IRIs kept as text
		expect(seen.link).toBeGreaterThan(0);
		expect(seen.iriAsText).toBeGreaterThan(0);
	});

	test('RDA-315: every address of a link cell is its own link', () => {
		const iri = { t: 'col', cell_type: 'iri' };
		const hrefs = (value: string) => {
			const parts = cellParts(iri, value, { origin: ORIGIN });
			return parts.kind === 'links' ? parts.items.map((link) => link.href) : parts.kind;
		};
		expect(hrefs('http://a.org/1 | http://b.org/2')).toEqual(['http://a.org/1', 'http://b.org/2']);
		expect(hrefs('http://a.org/1 | http://b.org/2, Two')).toEqual([
			'http://a.org/1',
			'http://b.org/2',
		]);
		expect(hrefs('http://a.org/1, One | www.b.org')).toEqual(['http://a.org/1', null]);
	});

	test('RDA-1468: a declared glue and a title with " | " keep each link whole, in both readers', () => {
		const iri = { t: 'col', cell_type: 'iri' };
		const links = (value: string) => {
			const parts = cellParts(iri, value, { origin: ORIGIN });
			const items = parts.kind === 'links' ? parts.items.map((l) => [l.href, l.text]) : [];
			const td = client(false)._build_cell(iri, value) as FakeNode;
			const shown = td.children.filter((_, index) => index % 2 === 0);
			expect(shown.map((node) => [node.href ?? null, node.textContent])).toEqual(items);
			return items;
		};
		for (const glue of [' — ', ' - ', ' ', ': ', '; ', ', ', '|', ' | ']) {
			expect(links(`https://a.org/x${glue}Dédalo website`)).toEqual([
				['https://a.org/x', `https://a.org/x${glue}Dédalo website`],
			]);
		}
		expect(links('https://a.org/1, Vase | British Museum | https://b.org/2, Two')).toEqual([
			['https://a.org/1', 'https://a.org/1, Vase | British Museum'],
			['https://b.org/2', 'https://b.org/2, Two'],
		]);
		expect(links('https://a.org/1,2')).toEqual([['https://a.org/1,2', 'https://a.org/1,2']]);
		expect(links('Title only | https://b.org/2')).toEqual([
			[null, 'Title only'],
			['https://b.org/2', 'https://b.org/2'],
		]);
	});

	test('RDA-1468: a column that says its glue ends each address there, in both readers', () => {
		const first = (glue: string | undefined, value: string) => {
			const col = {
				t: 'col',
				cell_type: 'iri',
				...(glue === undefined ? {} : { fields_separator: glue }),
			};
			const parts = cellParts(col, value, { origin: ORIGIN });
			const items = parts.kind === 'links' ? parts.items.map((l) => [l.href, l.text]) : [];
			const td = client(false)._build_cell(col, value) as FakeNode;
			const shown = td.children.filter((_, index) => index % 2 === 0);
			expect(shown.map((node) => [node.href ?? null, node.textContent])).toEqual(items);
			return items[0]?.[0];
		};
		const page = 'https://a-b.org/x-y';
		// a glue an address may hold too: the last one before the title's first space
		for (const glue of ['-', ',', '/', '--', '.']) {
			expect(first(glue, `${page}${glue}Dédalo website`), glue).toBe(page);
			expect(first(glue, page), glue).toBe(page); // no title: nothing is cut
		}
		// an address without a title, then an item that is only a title: nothing is cut
		expect(first('-', `${page} | Catalogue`)).toBe(page);
		// a glue no address holds, beside the title or not
		for (const glue of ['—', '»', ' — ', ', ', ' - ', '|', ' | ', '  ']) {
			expect(first(glue, `${page}${glue}Dédalo`), glue).toBe(page);
			expect(first(glue, `${page}${glue}Dédalo website`), glue).toBe(page);
			expect(first(glue, page), glue).toBe(page);
		}
		// an address that ends in the sign the old reading took for glue
		expect(first(' - ', 'https://a.org/x; - Title')).toBe('https://a.org/x;');
		// an export written before the column said its glue: read as before
		expect(first(undefined, 'https://a.org/x, Title')).toBe('https://a.org/x');
		expect(first(undefined, 'https://a.org/x-Dédalo website')).toBe('https://a.org/x-Dédalo');
	});

	test('RDA-314: a video or 3D cell is its address as a link, never an <img>', () => {
		const av = { t: 'col', cell_type: 'av' };
		const value = '/dedalo/media/av/a.mp4 | https://cdn.example/b.glb';
		expect(cellHtml(cellParts(av, value, { origin: ORIGIN }))).toBe(
			`<a href="${ORIGIN}/dedalo/media/av/a.mp4" target="_blank" rel="noopener noreferrer">${ORIGIN}/dedalo/media/av/a.mp4</a>` +
				' | <a href="https://cdn.example/b.glb" target="_blank" rel="noopener noreferrer">https://cdn.example/b.glb</a>',
		);
		const td = client(false)._build_cell(av, value) as FakeNode;
		expect(td.children.map((node) => node.tag)).toEqual(['a', '#text', 'a']);
	});
});

describe('RDA-257 — the manual states the cell type the engine gives', () => {
	test.each(['component_image', 'component_av', 'component_3d', 'component_pdf', 'component_svg'])(
		'%s',
		(model) => {
			const page = readFileSync(
				join(import.meta.dir, '../../docs/core/components', `${model}.md`),
				'utf8',
			);
			const paragraph = page.split('\n').find((line) => line.startsWith('**Export.**')) ?? '';
			const stated = /`cell_type(?:`\s+`|:\s*)(\w+)`/.exec(paragraph)?.[1];
			expect(stated).toBe(cellTypeOfModel(model));
		},
	);
});

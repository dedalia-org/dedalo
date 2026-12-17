/**
 * RCY-243 (RCX-198 + RCX-199) — what the xml and rdf writers publish is a
 * WELL-FORMED XML 1.0 document:
 * - the streamed xml merge of a run spanning two sections (objects + the
 *   persons they link) nests the second section's records WITHOUT their own
 *   `<?xml …?>` (a declaration is legal only at offset 0);
 * - an XML-illegal code point (C0 control but tab/LF/CR — a Word vertical tab
 *   — U+FFFE/FFFF, a lone surrogate) never reaches a record file, the merged
 *   feed or an rdf/xml document: the ONE escaper (writers/xml_text.ts) turns it
 *   into U+FFFD in both writers.
 * The check is a strict structural reader, not a spelling: declaration only at
 * the start, every char an XML `Char`, tags balanced, one root.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { FieldPlan, SectionPlan } from '../../src/diffusion/plan/types.ts';
import {
	plainLiteral,
	RdfGraph,
	RdfNamespaceTable,
} from '../../src/diffusion/resolve/rdf_graph_ir.ts';
import { escapeXmlText } from '../../src/diffusion/writers/rdf.ts';
import { serialiseRdfXml } from '../../src/diffusion/writers/rdf_xml_serialiser.ts';
import { renderXmlRecord, writeMergedXml } from '../../src/diffusion/writers/xml.ts';
import { escapeXml } from '../../src/diffusion/writers/xml_text.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = scratchDir('ts_diffusion_xml_well_formed');

/** XML 1.0 §2.2 Char. */
function isXmlChar(codePoint: number): boolean {
	return (
		codePoint === 0x9 ||
		codePoint === 0xa ||
		codePoint === 0xd ||
		(codePoint >= 0x20 && codePoint <= 0xd7ff) ||
		(codePoint >= 0xe000 && codePoint <= 0xfffd) ||
		(codePoint >= 0x10000 && codePoint <= 0x10ffff)
	);
}

/** Throws (via expect) unless `document` is a well-formed XML 1.0 document. */
function expectWellFormed(document: string): void {
	for (const char of document) {
		const codePoint = char.codePointAt(0) as number;
		expect(isXmlChar(codePoint), `illegal XML char U+${codePoint.toString(16)}`).toBe(true);
	}
	const declarations = [...document.matchAll(/<\?xml/g)].map((match) => match.index);
	expect(
		declarations.every((index) => index === 0),
		'an <?xml?> declaration not at offset 0',
	).toBe(true);
	const body = document.replace(/^<\?xml[^>]*\?>/, '');
	const tagPattern = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>/g;
	const stack: string[] = [];
	let roots = 0;
	let tags = 0;
	let cursor = 0;
	for (const match of body.matchAll(tagPattern)) {
		tags++;
		const between = body.slice(cursor, match.index);
		expect(between.includes('<'), `stray '<' in ${JSON.stringify(between)}`).toBe(false);
		expect(/&(?!amp;|lt;|gt;|quot;|apos;|#)/.test(between)).toBe(false);
		const [, closing, name, , selfClosing] = match;
		if (stack.length === 0 && closing !== '/') roots++;
		if (closing === '/') expect(stack.pop()).toBe(name as string);
		else if (selfClosing !== '/') stack.push(name as string);
		cursor = (match.index as number) + match[0].length;
	}
	expect(body.slice(cursor).trim()).toBe('');
	// the tag scan read the document: an empty stack over zero tags proves nothing
	expect(tags).toBeGreaterThan(1);
	expect(stack).toEqual([]);
	expect(roots).toBe(1);
}

const field = (columnName: string): FieldPlan => ({
	id: `wf_${columnName}`,
	columnName,
	sourceChain: [],
	transform: [],
	column: { fieldModel: 'field_text' },
	policy: {},
});
const section = (tableName: string, sectionTipo: string): SectionPlan => ({
	sectionTipo,
	tableName,
	tableTipo: `${sectionTipo}_table`,
	fields: [field('title')],
});

const DIRTY = 'a\u000Bb\u0000c\u001Fd\uFFFEe\uD800f & <g> "h"\tok\r\n𝄞';

async function* iterate(paths: string[]): AsyncIterable<string> {
	for (const path of paths) yield path;
}

describe('one XML escaper (RCX-199)', () => {
	test('illegal code points → U+FFFD; legal whitespace and astral chars kept', () => {
		expect(escapeXml(DIRTY, false)).toBe(
			'a\uFFFDb\uFFFDc\uFFFDd\uFFFDe\uFFFDf &amp; &lt;g&gt; "h"\tok\r\n𝄞',
		);
		expect(escapeXml('"', true)).toBe('&quot;');
		// the xml writer's text escaper IS the one escaper
		expect(escapeXmlText(DIRTY)).toBe(escapeXml(DIRTY, false));
	});

	test('an xml record file with a vertical tab is well-formed', () => {
		const doc = renderXmlRecord(section('objects', 'test3'), [
			{ sectionId: 1, lang: null, columns: { title: DIRTY } },
		]);
		expectWellFormed(doc);
	});

	test('an rdf/xml document with control chars in a literal and an IRI is well-formed', () => {
		const graph = new RdfGraph();
		const subject = 'https://example.test/coin/1\u000B';
		graph.resource(subject, 'http://purl.org/dc/terms/Thing');
		graph.add(subject, 'http://purl.org/dc/terms/title', plainLiteral(DIRTY, 'en'));
		expectWellFormed(serialiseRdfXml(graph, new RdfNamespaceTable()));
	});
});

describe('streamed xml merge across two sections (RCX-198)', () => {
	test('the second section nests under the first root WITHOUT its declaration', async () => {
		const objects = section('objects', 'test3');
		const persons = section('persons', 'test4');
		const parts = [
			renderXmlRecord(objects, [{ sectionId: 1, lang: null, columns: { title: 'Coin' } }]),
			renderXmlRecord(persons, [{ sectionId: 7, lang: null, columns: { title: `P\u000B7` } }]),
			renderXmlRecord(objects, [{ sectionId: 2, lang: null, columns: { title: 'Coin 2' } }]),
			// a BOM-led part of another root
			`\uFEFF${renderXmlRecord(persons, [{ sectionId: 8, lang: null, columns: { title: 'P8' } }])}`,
		];
		const dir = `${ROOT}/merge_two_sections`;
		mkdirSync(dir, { recursive: true });
		const paths = parts.map((part, index) => {
			const path = `${dir}/part_${index}.xml`;
			writeFileSync(path, part, 'utf-8');
			return path;
		});
		const outPath = `${dir}/merged.xml`;
		const { parts: merged } = await writeMergedXml(iterate(paths), outPath);
		expect(merged).toBe(4);
		const document = readFileSync(outPath, 'utf-8');
		expectWellFormed(document);
		expect(document).toContain('<persons>\n  <title>P\uFFFD7</title>\n</persons>');
		expect(document).toContain('<title>Coin 2</title>');
	});

	test('a later section whose FIELD is named like the first root keeps every field (RCZ-180)', async () => {
		// Root matched by the part's DOCUMENT ELEMENT name: a substring search found the
		// `<coins>` FIELD of a types record (and the `<coinsx` root of another table) and kept
		// only that field's inner text — content lost from a feed that stays well-formed.
		const coins = section('coins', 'test3');
		const types: SectionPlan = {
			...section('types', 'test4'),
			fields: [field('coins'), field('title')],
		};
		const coinsx = section('coinsx', 'test5');
		const parts = [
			renderXmlRecord(coins, [{ sectionId: 1, lang: null, columns: { title: 'Coin' } }]),
			renderXmlRecord(types, [
				{ sectionId: 9, lang: null, columns: { coins: '1', title: 'Type A' } },
			]),
			renderXmlRecord(coinsx, [{ sectionId: 3, lang: null, columns: { title: 'X3' } }]),
		];
		const dir = `${ROOT}/merge_field_named_like_root`;
		mkdirSync(dir, { recursive: true });
		const paths = parts.map((part, index) => {
			const path = `${dir}/part_${index}.xml`;
			writeFileSync(path, part, 'utf-8');
			return path;
		});
		const outPath = `${dir}/merged.xml`;
		await writeMergedXml(iterate(paths), outPath);
		const document = readFileSync(outPath, 'utf-8');
		expectWellFormed(document);
		expect(document).toContain('<title>Type A</title>');
		expect(document).toContain('<types>');
		expect(document).toContain('<coinsx>');
		expect(document).toContain('<title>X3</title>');
		// floor: the first part's own root IS unwrapped (one <coins> root, its title directly under it)
		expect(document.split('<coins>').length - 1).toBe(2); // the root + the types record's field
	});
});

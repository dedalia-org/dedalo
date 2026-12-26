/**
 * PUBLISHED text_area HTML IS MARKUP-SAFE (RC deep audit RCX-041, published
 * half — WC-2026-12-06-published-text-area-entities).
 *
 * The render half (one pass over the stored text, tag_html_one_pass_native)
 * closed the head-inside-a-payload breakout. The PUBLICATION path kept a second
 * door: the component_text_area override decoded every entity of the rendered
 * value (PHP html_entity_decode), which undid the SEC-028 attribute escaping —
 * a tag payload's `"` ended `data-data="…"` and opened `onload=…`, and stored
 * text `&lt;img onerror=…&gt;` published as a live element. On the public site
 * no Dédalo CSP stands behind it, so that is script for anonymous visitors.
 *
 * Measured as a browser tokenizes it (HTMLRewriter): every element the
 * published value carries is one the renderer built, with only the renderer's
 * attributes. Both decode sites — parse_tag_to_html and the plain text_area
 * value — are driven.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import { toItems } from '../../src/diffusion/parsers/item_bridge.ts';
import { mapCustom } from '../../src/diffusion/parsers/parser_misc.ts';
import type { ParserItem } from '../../src/diffusion/parsers/types.ts';
import type { ResolveStep, SectionPlan } from '../../src/diffusion/plan/types.ts';
import { createSvgTagPathMemo, parseTagValueToHtml } from '../../src/diffusion/resolve/ddo_fns.ts';
import {
	decodeHtmlEntities,
	decodeMarkupKeptEntities,
	defaultPublicationValue,
	publicPublicationValue,
} from '../../src/diffusion/resolve/default_value.ts';
import { phpStripTags } from '../../src/diffusion/resolve/php_strip_tags.ts';
import { buildRdfRecordGraph, type RdfGraphEnv } from '../../src/diffusion/resolve/rdf_graph.ts';
import { resolveComponentFnAtoms } from '../../src/diffusion/resolve/resolver.ts';

const RENDERER_ATTRIBUTES = new Set([
	'id',
	'src',
	'class',
	'data-type',
	'data-tag_id',
	'data-state',
	'data-label',
	'data-data',
]);

/** The payload-carrying families (svg needs a media lookup: its payload is a locator). */
const FAMILIES = ['index', 'reference', 'draw', 'geo', 'page', 'person', 'note', 'lang'];

/** A raw `"` (editor text nodes store it unescaped) and its entity form. */
const BREAKOUTS = [
	'" onload="alert(1)" b="',
	'&quot; onload=&quot;alert(1)&quot; b=&quot;',
	'&#34; onload=&#x22;alert(1)&#34; b=&#34;',
];

/** Every element of `html` as a browser tokenizes it: [tag, attribute names]. */
function elements(html: string): { tag: string; attributes: string[] }[] {
	const found: { tag: string; attributes: string[] }[] = [];
	new HTMLRewriter()
		.on('*', {
			element(element) {
				found.push({
					tag: element.tagName,
					attributes: [...element.attributes].map(([name]) => name),
				});
			},
		})
		.transform(html);
	return found;
}

describe('parse_tag_to_html publishes only the renderer’s markup (RCX-041)', () => {
	test('a payload’s quote never leaves data-data, in any family, raw or entity-spelled', async () => {
		let checked = 0;
		for (const family of FAMILIES) {
			for (const breakout of BREAKOUTS) {
				const stored = `<p>[${family}-n-1-x-data:${breakout}:data] after</p>`;
				const published = await parseTagValueToHtml(stored);
				const built = elements(published).filter((element) => element.tag !== 'p');
				expect(built.length, `${family} ${breakout}: ${published}`).toBe(1);
				const foreign = (built[0]?.attributes ?? []).filter(
					(name) => !RENDERER_ATTRIBUTES.has(name),
				);
				expect(foreign, `${family} ${breakout}: ${published}`).toEqual([]);
				checked++;
			}
		}
		expect(checked).toBe(FAMILIES.length * BREAKOUTS.length);
	});

	test("attribute_quotes:'raw' writes ' as itself and still never leaves data-data", async () => {
		const raw = { rawSingleQuotes: true };
		const stored = "<p>it's [person-n-1-O'Neill-data:{'a':'b'}:data]</p>";
		expect(await parseTagValueToHtml(stored)).toContain(
			'data-data="{&#039;a&#039;:&#039;b&#039;}"',
		);
		expect(await parseTagValueToHtml(stored, undefined, raw)).toContain(
			`data-label="O'Neill" data-data="{'a':'b'}"`,
		);
		let checked = 0;
		for (const family of FAMILIES) {
			for (const breakout of BREAKOUTS) {
				const published = await parseTagValueToHtml(
					`<p>[${family}-n-1-x-data:${breakout}:data] after</p>`,
					undefined,
					raw,
				);
				const built = elements(published).filter((element) => element.tag !== 'p');
				expect(built.length, `${family} ${breakout}: ${published}`).toBe(1);
				const foreign = (built[0]?.attributes ?? []).filter(
					(name) => !RENDERER_ATTRIBUTES.has(name),
				);
				expect(foreign, `${family} ${breakout}: ${published}`).toEqual([]);
				checked++;
			}
		}
		expect(checked).toBe(FAMILIES.length * BREAKOUTS.length);
	});

	test('stored entity text stays text — it never publishes as an element', async () => {
		for (const text of [
			'&lt;img src=x onerror=alert(1)&gt;',
			'&#60;img src=x onerror=alert(1)&#62;',
			'&#x3C;script&#x3E;alert(1)&#x3C;/script&#x3E;',
		]) {
			const published = await parseTagValueToHtml(`<p>${text}</p>`);
			expect(elements(published).map((element) => element.tag)).toEqual(['p']);
		}
	});
});

describe('the plain text_area published value is markup-safe too (RCX-041)', () => {
	const TIPO = 'test17';
	const record = (value: string): MatrixRecord => ({
		id: 1,
		section_id: 1,
		section_tipo: 'test3',
		columns: { string: { [TIPO]: [{ id: 1, lang: 'lg-spa', value }] } },
		rawText: {},
	});

	test('stored &lt;img onerror&gt; publishes as text, ordinary entities still decode', () => {
		const atoms = defaultPublicationValue(
			record('<p>&lt;img src=x onerror=alert(1)&gt; caf&eacute;&#233;&nbsp;x</p>'),
			TIPO,
			'component_text_area',
			{ tipo: TIPO },
		);
		expect(atoms.length).toBe(1);
		const value = String((atoms[0] as { value: unknown }).value);
		expect(elements(value).map((element) => element.tag)).toEqual(['p']);
		expect(value).toContain('é x');
	});
});

describe('decodeHtmlEntities — the five markup characters keep their entity', () => {
	test('& < > " \' stay encoded in every spelling; the rest decodes as PHP did', () => {
		for (const kept of [
			'&amp;',
			'&lt;',
			'&gt;',
			'&quot;',
			'&apos;',
			'&#38;',
			'&#60;',
			'&#x3c;',
			'&#X3E;',
			'&#34;',
			'&#039;',
			'&#x27;',
		]) {
			expect(decodeHtmlEntities(kept)).toBe(kept);
		}
		expect(decodeHtmlEntities('&#225;&#xE9;&nbsp;')).toBe('áé ');
	});

	test('an out-of-range numeric reference stays as written (no RangeError)', () => {
		expect(decodeHtmlEntities('a&#1114112;b&#x110000;c')).toBe('a&#1114112;b&#x110000;c');
	});
});

describe('PLAIN-TEXT sinks complete the decode (RCX-041 review #5)', () => {
	const TIPO = 'test17';
	const BASE = 'https://example.test/id/';
	const record: MatrixRecord = {
		id: 1,
		section_id: 7,
		section_tipo: 'test3',
		columns: {
			string: {
				[TIPO]: [{ id: 1, lang: 'lg-eng', value: '<p>Tom &amp; Jerry &quot;Q&quot; &#233;</p>' }],
			},
		},
		rawText: {},
	};
	const atoms = () =>
		defaultPublicationValue(record, TIPO, 'component_text_area', { tipo: TIPO, sourceId: 'a' });

	test('the HTML atom keeps its markup-significant entities and is marked markupSafe', () => {
		const [atom] = atoms();
		expect(String((atom as { value: unknown }).value)).toBe(
			'<p>Tom &amp; Jerry &quot;Q&quot; é</p>',
		);
		expect(atom?.meta?.markupSafe).toBe(true);
	});

	test('an RDF literal of a text_area holding "Tom &amp; Jerry" publishes "Tom & Jerry"', async () => {
		const predicate = 'http://purl.org/dc/terms/title';
		const section = {
			sectionTipo: 'test3',
			rdfClass: {
				classTipo: 'zzptae1',
				typeUri: 'http://example.test/ns#Thing',
				subject: { baseTitle: 'self', baseComponentTipo: 'zzptaebase' },
				properties: [
					{
						kind: 'literal',
						nodeTipo: 'zzptae2',
						predicate,
						fieldId: 'zzptae2',
						endDdos: [{ tipo: TIPO, id: 'a' }],
					},
					{
						kind: 'section_id',
						nodeTipo: 'zzptae3',
						predicate: 'http://example.test/ns#id',
						fieldId: 'zzptae3',
					},
				],
			},
		} as unknown as SectionPlan;
		const env = {
			plan: {
				elementTipo: 'zzptae0',
				langPolicy: { langs: ['lg-eng'], mainLang: 'lg-eng' },
			},
			sectionPlanOfClass: () => section,
			resolveField: async () => atoms(),
			loadRecord: async () => null,
			isPublishable: async () => true,
			linkAllowed: async () => true,
			textLinkAllowed: async () => true,
			iriTitles: async () => new Map<string, string>(),
			baseMemo: new Map<string, string | null>([['zzptaebase|self', BASE]]),
			maxLinkItems: 1,
			maxLinkDepth: 1,
			linkSkipCeiling: 1000,
			documentRecordCeiling: 10_000,
		} as unknown as RdfGraphEnv;
		const { graph, errors } = await buildRdfRecordGraph(env, section, record);
		expect(errors).toEqual([]);
		const literals = graph
			.resources()
			.flatMap((subject) => [...graph.properties(subject).values()].flat())
			.filter((term) => term.kind === 'literal')
			.map((term) => (term as { value: string }).value);
		// PHP: html_entity_decode, then strip_tags — the literal is plain text
		expect(literals).toContain('Tom & Jerry "Q" é');
		expect(literals.filter((value) => value.includes('&amp;') || value.includes('&lt;'))).toEqual(
			[],
		);
	});

	// RCX-041 fold review #4: a resource_link IRI part from a markupSafe value is
	// DECODED — `&amp;` is the text_area's storage spelling, the IRI is what the
	// user wrote; rdf_xml_serialiser escapes it again inside rdf:resource. An
	// unmarked value (input_text, iri…) is used exactly as stored.
	test('a resource_link IRI part: markupSafe value decoded, unmarked value as stored', async () => {
		const predicate = 'http://example.test/ns#link';
		const section = {
			sectionTipo: 'test3',
			rdfClass: {
				classTipo: 'zzptae1',
				typeUri: 'http://example.test/ns#Thing',
				subject: { baseTitle: 'self', baseComponentTipo: 'zzptaebase' },
				properties: [
					{
						kind: 'resource_link',
						nodeTipo: 'zzptae4',
						predicate,
						fieldId: 'zzptae4',
						base: null,
					},
				],
			},
		} as unknown as SectionPlan;
		const linkAtoms = [
			{
				kind: 'scalar',
				value: 'http://example.test/q?a=1&amp;b=2',
				lang: null,
				meta: { markupSafe: true },
			},
			{ kind: 'scalar', value: 'http://example.test/r?c=1&amp;d=2', lang: null, meta: {} },
		];
		const env = {
			plan: {
				elementTipo: 'zzptae0',
				langPolicy: { langs: ['lg-eng'], mainLang: 'lg-eng' },
			},
			sectionPlanOfClass: () => section,
			resolveField: async () => linkAtoms,
			loadRecord: async () => null,
			isPublishable: async () => true,
			linkAllowed: async () => true,
			textLinkAllowed: async () => true,
			iriTitles: async () => new Map<string, string>(),
			baseMemo: new Map<string, string | null>([['zzptaebase|self', BASE]]),
			maxLinkItems: 1,
			maxLinkDepth: 1,
			linkSkipCeiling: 1000,
			documentRecordCeiling: 10_000,
		} as unknown as RdfGraphEnv;
		const { graph, errors } = await buildRdfRecordGraph(env, section, record);
		expect(errors).toEqual([]);
		const uris = graph
			.resources()
			.flatMap((subject) => graph.properties(subject).get(predicate) ?? [])
			.filter((term) => term.kind === 'resource')
			.map((term) => (term as { uri: string }).uri)
			.sort();
		expect(uris).toEqual(['http://example.test/q?a=1&b=2', 'http://example.test/r?c=1&amp;d=2']);
	});

	test('a strip_tags map (mapCustom) completes the decode of a markupSafe item only', () => {
		const items = [
			{ ...toItems(atoms())[0], section_id: 7, section_tipo: 'test3' },
			{
				id: 'b',
				value: 'Ben &amp; Co',
				tipo: 'test52',
				lang: null,
				section_id: 7,
				section_tipo: 'test3',
			},
		] as ParserItem[];
		const out = mapCustom(
			items,
			{
				map: [{ section_tipo: 'test3', title: '${a}', other: '${b}' }],
			},
			{ langs: ['lg-eng'], mainLang: 'lg-eng' },
		);
		const row = (out as { value: Record<string, unknown>[] }[])[0]?.value[0];
		expect(row?.title).toBe('Tom & Jerry "Q" é');
		// a NON-text_area value is never decoded (PHP never decoded it either)
		expect(row?.other).toBe('Ben &amp; Co');
	});

	test('the two passes together are a full decode; the completion alone touches only the five', () => {
		const text = '&amp;&lt;&gt;&quot;&#039;&#x26;&#233;&nbsp;';
		expect(decodeMarkupKeptEntities(decodeHtmlEntities(text))).toBe('&<>"\'&é\u00a0');
		expect(decodeMarkupKeptEntities('&eacute;&nbsp;&#233;')).toBe('&eacute;&nbsp;&#233;');
	});
});

// A mark stored with its characters encoded is read as a mark by whoever reads the page: the
// address it carries is judged like a literal one's (addendum 2026-12-26).
describe('a mark stored encoded never publishes a refused address', () => {
	const ADDRESS = "{'section_tipo':'test3','section_id':'7','component_tipo':'test17'}";
	const person = (open: string, close: string, address = ADDRESS) =>
		`${open}person-n-1-AB-data:${address}:data${close}`;
	const ENCODED: Record<string, string> = {
		decimal: person('&#91;', '&#93;'),
		'decimal, zero-padded, no semicolon': person('&#0091', '&#093'),
		hexadecimal: person('&#x5b;', '&#X5D;'),
		named: person('&lbrack;', '&rbrack;'),
		'named, short': person('&lsqb;', '&rsqb;'),
		'open only': person('&#91;', ']'),
		'close only': person('[', '&rsqb;'),
		mixed: person('&#x5B;', '&rbrack;'),
		'encoded twice': person('&amp;#91;', '&amp;amp;rsqb;'),
		'quotes too': person('&#91;', '&#93;', ADDRESS.replaceAll("'", '&#x27;')),
		'its word too': person('&#91;', '&#93;').replace('person', 'p&#101;rson'),
		'a mark that need not carry one': person('&lbrack;', '&rbrack;').replace('person', 'geo'),
	};
	const step = (
		fn: string,
		options?: Record<string, unknown>,
	): Extract<ResolveStep, { kind: 'component' }> => ({
		kind: 'component',
		tipo: 'test17',
		model: 'component_text_area',
		sectionTipo: 'test3',
		fn,
		...(options === undefined ? {} : { options }),
	});
	const recordWith = (value: string) =>
		({
			section_tipo: 'test3',
			section_id: 1,
			columns: { string: { test17: [{ id: 1, lang: 'lg-eng', value }] } },
			rawText: {},
		}) as unknown as MatrixRecord;
	const firstValue = (atoms: { value?: unknown }[] | object[]): string =>
		String((atoms[0] as { value?: unknown } | undefined)?.value ?? '');
	const fnValue = async (
		value: string,
		allowed: boolean,
		fn: string,
		options?: Record<string, unknown>,
	) =>
		firstValue(
			await resolveComponentFnAtoms(
				{
					langs: ['lg-eng'],
					pairedGeolocationTipo: async () => null,
					targetSectionTableOf: () => null,
					svgTagPathMemo: createSvgTagPathMemo(),
					targetAllowed: async () => allowed,
				},
				recordWith(value),
				step(fn, options),
			),
		);
	/** Every way a stored text area reaches the public tier. */
	const DOORS: Record<string, (value: string, allowed: boolean) => Promise<string>> = {
		'parse_tag_to_html, stored entities': (value, allowed) =>
			fnValue(value, allowed, 'parse_tag_to_html', { entities: 'stored' }),
		parse_tag_to_html: (value, allowed) => fnValue(value, allowed, 'parse_tag_to_html'),
		get_plain_text: (value, allowed) => fnValue(value, allowed, 'get_plain_text'),
		'no fn': async (value, allowed) =>
			firstValue(
				await publicPublicationValue(
					recordWith(value),
					'test17',
					'component_text_area',
					{ tipo: 'test17' },
					async () => allowed,
				),
			),
	};
	/** The published text as a reader sees it, however deep it is encoded. */
	const asRead = (html: string): string => {
		let text = html;
		for (let depth = 0; depth < 4; depth++)
			text = decodeMarkupKeptEntities(decodeHtmlEntities(text));
		return text;
	};

	for (const [door, publish] of Object.entries(DOORS)) {
		for (const [form, mark] of Object.entries(ENCODED)) {
			test(`${door}: ${form}`, async () => {
				const published = await publish(`<p>uno&nbsp;&eacute; ${mark} dos</p>`, false);
				expect(asRead(published)).not.toContain('section_tipo');
				expect(published).not.toContain('test3');
				expect(published).toContain('&eacute;');
				expect(published).toContain('dos');
			});
		}
	}

	test('the stored text changes nowhere but in the payload, and only when refused', async () => {
		const stored = `<p>uno&nbsp;&eacute; ${ENCODED.named} &#233;&amp;lt;</p>`;
		const publish = DOORS['parse_tag_to_html, stored entities'] as (typeof DOORS)[string];
		expect(await publish(stored, true)).toBe(stored);
		expect(await publish(stored, false)).toBe(stored.replace(ADDRESS, ''));
	});

	test('get_plain_text takes the encoded marks out whole, readable address or not', async () => {
		for (const mark of [...Object.values(ENCODED), '&#91;index-n-1&#93;', '&#91;TC_00:00:01_TC]']) {
			expect(await fnValue(`<p>a&nbsp;${mark}b</p>`, true, 'get_plain_text')).toBe('a&nbsp;b');
		}
	});
});

// FOLD REVIEW #2: "every plain-text sink completes the decode" is a CENSUS, not a
// sentence. Every strip call in src/diffusion (comments stripped) is a sink,
// keyed by file + its normalized line; each is registered here as COMPLETES (a
// markupSafe value is decoded before it — the named leg above proves it, and was
// red under its mutant) or UNMARKED-ONLY (no markupSafe value can reach it, with
// the reason). A new sink, or a stale entry, is red. RCY-245: every sink strips
// with phpStripTags (PHP strip_tags: an UNTERMINATED opener is dropped to the end)
// — a bare core stripTags( in src/diffusion is red (it leaves `<img … onerror=…`
// in place). Honest limit: src/diffusion only — src/core's stripTags callers
// (tools: translation, babel) are not publication sinks and carry no markupSafe atoms.
describe('plain-text sink census over src/diffusion (RCX-041 fold review #2, RCY-245)', () => {
	const REPO_ROOT = join(import.meta.dir, '..', '..');
	const SINKS: Record<string, string> = {
		'src/diffusion/resolve/rdf_graph.ts :: const text = phpStripTags(value);':
			'COMPLETES — literalTriples; textEntriesOf decodes via plainTextOf (leg: an RDF literal of a text_area…)',
		'src/diffusion/resolve/rdf_graph.ts :: const text = phpStripTags(part);':
			'COMPLETES — section_id property; valueParts decodes via plainTextOf (same leg, section_id property)',
		'src/diffusion/parsers/parser_misc.ts :: return phpStripTags(item.markupSafe === true ? decodeMarkupKeptEntities(raw) : raw).trim();':
			'COMPLETES — mapCustom decodes a markupSafe item first (leg: a strip_tags map (mapCustom)…)',
		'src/diffusion/parsers/parser_text.ts :: const stripped = phpStripTags(item.value, keep);':
			'HTML OUT — strip_html publishes HTML text: the kept entities stay encoded, nothing is decoded after it',
		'src/diffusion/resolve/resolver.ts :: const value = phpStripTags(deleteEncodedMarks(deleteMarks(item.value)));':
			'HTML OUT — get_plain_text publishes the entities as stored, nothing is decoded after it',
		'src/diffusion/resolve/resolver.ts :: return phpStripTags(text);':
			'HTML OUT — plainMergedText joins projected columns, their kept entities stay encoded',
		'src/diffusion/parsers/parser_helper.ts :: const stripped = phpStripTags(text);':
			'UNMARKED-ONLY — guarded by model === component_input_text; only text_area atoms are marked markupSafe',
	};
	const sinksOf = (file: string, source: string): string[] =>
		stripComments(source)
			.split('\n')
			.filter((line) => /\b(?:phpStripTags|stripTags)\(/.test(line))
			.filter((line) => !/\bfunction\s+(?:phpStripTags|stripTags)\(/.test(line))
			.map((line) => `${file} :: ${line.trim().replace(/\s+/g, ' ')}`);

	test('every strip sink is registered, and every entry still exists', () => {
		const found: string[] = [];
		for (const file of new Glob('src/diffusion/**/*.ts').scanSync({ cwd: REPO_ROOT }))
			found.push(...sinksOf(file, readFileSync(join(REPO_ROOT, file), 'utf8')));
		expect(found.length).toBeGreaterThanOrEqual(4);
		expect(found.filter((site) => !(site in SINKS))).toEqual([]);
		expect(Object.keys(SINKS).filter((site) => !found.includes(site))).toEqual([]);
	});

	test('no sink strips with the complete-tags-only core stripTags (RCY-245)', () => {
		const bare: string[] = [];
		for (const file of new Glob('src/diffusion/**/*.ts').scanSync({ cwd: REPO_ROOT }))
			bare.push(
				...sinksOf(file, readFileSync(join(REPO_ROOT, file), 'utf8')).filter((site) =>
					/(^|[^\w])stripTags\(/.test(site.split(' :: ')[1] as string),
				),
			);
		expect(bare).toEqual([]);
	});

	test('controls: a new sink is seen, a commented one is not', () => {
		expect(sinksOf('x.ts', 'const a = stripTags(b);')).toEqual(['x.ts :: const a = stripTags(b);']);
		expect(sinksOf('x.ts', 'const a = phpStripTags(b);')).toEqual([
			'x.ts :: const a = phpStripTags(b);',
		]);
		expect(sinksOf('x.ts', '// const a = stripTags(b);')).toEqual([]);
		expect(sinksOf('x.ts', '/* stripTags(b) */')).toEqual([]);
	});
});

const stripComments = (src: string): string =>
	src
		.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
		.split('\n')
		.map((line) => line.replace(/(^|[^:'"`\\])\/\/.*$/, '$1'))
		.join('\n');

// RCY-245 — PHP strip_tags, not "complete tags only": the markup-safe completion
// in front of a plain-text sink decodes stored `&lt;img … onerror=…//` (no `&gt;`)
// to a live opener; PHP's strip_tags dropped everything from it to the end.
describe('plain-text sinks strip like PHP strip_tags (RCY-245)', () => {
	const OPENER = '&lt;img src=x onerror=alert(document.domain)//';

	test('phpStripTags: the PHP state machine on the inputs a sink sees', () => {
		expect(phpStripTags('<img src=x onerror=alert(1)//')).toBe('');
		expect(phpStripTags('safe <img src=x onerror=alert(1)//')).toBe('safe ');
		expect(phpStripTags('a < b and c > d')).toBe('a < b and c > d');
		expect(phpStripTags('<p>Tom <b>&amp;</b> Jerry</p>')).toBe('Tom &amp; Jerry');
		expect(phpStripTags('<a title="x>y">t</a>')).toBe('t');
		expect(phpStripTags("<a title='x>y'>t</a>")).toBe('t');
		expect(phpStripTags('<!-- c > d -->t')).toBe('t');
		expect(phpStripTags('<!DOCTYPE html>t')).toBe('t');
		expect(phpStripTags('<?php echo 1; ?>t')).toBe('t');
		expect(phpStripTags('x<y')).toBe('x');
		expect(phpStripTags('x<')).toBe('x');
		expect(phpStripTags('<b<i>>t')).toBe('t');
		expect(phpStripTags('no tags > here')).toBe('no tags > here');
	});

	test('mapCustom over a text_area holding an unterminated escaped opener publishes ""', () => {
		const record: MatrixRecord = {
			id: 1,
			section_id: 7,
			section_tipo: 'test3',
			columns: { string: { test17: [{ id: 1, lang: 'lg-eng', value: OPENER }] } },
			rawText: {},
		};
		const atoms = defaultPublicationValue(record, 'test17', 'component_text_area', {
			tipo: 'test17',
			sourceId: 'a',
		});
		const items = [{ ...toItems(atoms)[0], section_id: 7, section_tipo: 'test3' }] as ParserItem[];
		const out = mapCustom(
			items,
			{ map: [{ section_tipo: 'test3', title: 'by ${a}' }] },
			{ langs: ['lg-eng'], mainLang: 'lg-eng' },
		);
		const row = (out as { value: Record<string, unknown>[] }[])[0]?.value[0];
		expect(String(row?.title ?? '')).not.toContain('<');
		expect(String(row?.title ?? '')).not.toContain('onerror');
	});
});

// RCY-245 OUTCOME over the rdf sinks (review S3 #19): the census below only
// spells the strip call, so an aliased import of the complete-tags-only core
// stripTags would pass it. This feeds the unterminated escaped opener through
// buildRdfRecordGraph — a literal property AND a section_id property — and
// measures the published literals: the text before the opener survives, no
// '<' and no handler does.
describe('rdf literal sinks strip an unterminated opener (RCY-245 outcome)', () => {
	const OPENER = '&lt;img src=x onerror=alert(document.domain)//';
	const TIPO = 'test17';
	test('a literal and a section_id property publish "safe", never the opener', async () => {
		const record: MatrixRecord = {
			id: 1,
			section_id: 7,
			section_tipo: 'test3',
			columns: { string: { [TIPO]: [{ id: 1, lang: 'lg-eng', value: `safe ${OPENER}` }] } },
			rawText: {},
		};
		const section = {
			sectionTipo: 'test3',
			rdfClass: {
				classTipo: 'zzptae1',
				typeUri: 'http://example.test/ns#Thing',
				subject: { baseTitle: 'self', baseComponentTipo: 'zzptaebase' },
				properties: [
					{
						kind: 'literal',
						nodeTipo: 'zzptae2',
						predicate: 'http://purl.org/dc/terms/title',
						fieldId: 'zzptae2',
						endDdos: [{ tipo: TIPO, id: 'a' }],
					},
					{
						kind: 'section_id',
						nodeTipo: 'zzptae3',
						predicate: 'http://example.test/ns#id',
						fieldId: 'zzptae3',
					},
				],
			},
		} as unknown as SectionPlan;
		const env = {
			plan: { elementTipo: 'zzptae0', langPolicy: { langs: ['lg-eng'], mainLang: 'lg-eng' } },
			sectionPlanOfClass: () => section,
			resolveField: async () =>
				defaultPublicationValue(record, TIPO, 'component_text_area', { tipo: TIPO, sourceId: 'a' }),
			loadRecord: async () => null,
			isPublishable: async () => true,
			linkAllowed: async () => true,
			textLinkAllowed: async () => true,
			iriTitles: async () => new Map<string, string>(),
			baseMemo: new Map<string, string | null>([['zzptaebase|self', 'https://example.test/id/']]),
			maxLinkItems: 1,
			maxLinkDepth: 1,
			linkSkipCeiling: 1000,
			documentRecordCeiling: 10_000,
		} as unknown as RdfGraphEnv;
		const { graph, errors } = await buildRdfRecordGraph(env, section, record);
		expect(errors).toEqual([]);
		const literals = graph
			.resources()
			.flatMap((subject) => [...graph.properties(subject).values()].flat())
			.filter((term) => term.kind === 'literal')
			.map((term) => (term as { value: string }).value);
		// Non-degenerate: BOTH sinks published the text before the opener.
		expect(literals.filter((value) => value.startsWith('safe')).length).toBe(2);
		for (const value of literals) {
			expect(value, `published ${value}`).not.toContain('<');
			expect(value, `published ${value}`).not.toContain('onerror');
		}
	});
});

// RCY-248 — the markupSafe marker is set by EVERY producer whose value went
// through decodeHtmlEntities, not only the defaultPublicationValue text_area
// branch: the fn door's parse_tag_to_html and get_diffusion_v5_references_html
// atoms were unmarked, so an rdf literal / mapCustom published the kept entities.
describe('every decodeHtmlEntities PRODUCER marks its atoms (RCY-248)', () => {
	const TIPO = 'zzptae17';
	const STORED = '<p>Tom &amp; Jerry &quot;Q&quot; &#233;</p>';
	const record: MatrixRecord = {
		id: 1,
		section_id: 7,
		section_tipo: 'test3',
		columns: { string: { [TIPO]: [{ id: 1, lang: 'lg-eng', value: STORED }] } },
		rawText: {},
	};
	const fnEnv = {
		langs: ['lg-eng'],
		pairedGeolocationTipo: async () => null,
		svgTagPathMemo: createSvgTagPathMemo(),
		targetSectionTableOf: () => null,
	};
	const step = (fn: string): Extract<ResolveStep, { kind: 'component' }> => ({
		kind: 'component',
		tipo: TIPO,
		model: 'component_text_area',
		sectionTipo: 'test3',
		fn,
		ddoId: 'a',
	});

	for (const fn of ['parse_tag_to_html', 'get_diffusion_v5_references_html']) {
		test(`${fn}: the atom keeps the entities AND is marked`, async () => {
			const [atom, ...rest] = await resolveComponentFnAtoms(fnEnv, record, step(fn));
			expect(rest).toEqual([]);
			expect(String((atom as { value: unknown }).value)).toContain('Tom &amp; Jerry');
			expect(atom?.meta?.markupSafe).toBe(true);
		});

		test(`${fn} → an RDF literal publishes "Tom & Jerry" (never &amp;)`, async () => {
			const atoms = await resolveComponentFnAtoms(fnEnv, record, step(fn));
			const predicate = 'http://purl.org/dc/terms/title';
			const section = {
				sectionTipo: 'test3',
				rdfClass: {
					classTipo: 'zzptae1',
					typeUri: 'http://example.test/ns#Thing',
					subject: { baseTitle: 'self', baseComponentTipo: 'zzptaebase' },
					properties: [
						{
							kind: 'literal',
							nodeTipo: 'zzptae2',
							predicate,
							fieldId: 'zzptae2',
							endDdos: [{ tipo: TIPO, id: 'a' }],
						},
					],
				},
			} as unknown as SectionPlan;
			const env = {
				plan: { elementTipo: 'zzptae0', langPolicy: { langs: ['lg-eng'], mainLang: 'lg-eng' } },
				sectionPlanOfClass: () => section,
				resolveField: async () => atoms,
				loadRecord: async () => null,
				isPublishable: async () => true,
				linkAllowed: async () => true,
				textLinkAllowed: async () => true,
				iriTitles: async () => new Map<string, string>(),
				baseMemo: new Map<string, string | null>([['zzptaebase|self', 'https://example.test/id/']]),
				maxLinkItems: 1,
				maxLinkDepth: 1,
				linkSkipCeiling: 1000,
				documentRecordCeiling: 10_000,
			} as unknown as RdfGraphEnv;
			const { graph, errors } = await buildRdfRecordGraph(env, section, record);
			expect(errors).toEqual([]);
			const literals = (graph.properties('https://example.test/id/7').get(predicate) ?? []).map(
				(term) => (term as { value: string }).value,
			);
			expect(literals).toEqual(['Tom & Jerry "Q" é']);
		});

		test(`${fn} → a mapCustom map publishes "Tom & Jerry"`, async () => {
			const atoms = await resolveComponentFnAtoms(fnEnv, record, step(fn));
			const items = [
				{ ...toItems(atoms)[0], section_id: 7, section_tipo: 'test3' },
			] as ParserItem[];
			const out = mapCustom(
				items,
				{ map: [{ section_tipo: 'test3', title: '${a}' }] },
				{ langs: ['lg-eng'], mainLang: 'lg-eng' },
			);
			expect((out as { value: Record<string, unknown>[] }[])[0]?.value[0]?.title).toBe(
				'Tom & Jerry "Q" é',
			);
		});
	}

	// The CENSUS: every call of a decodeHtmlEntities producer in src/diffusion is
	// registered with the leg proving its atom is marked. A new caller is red
	// until it marks (markupSafeMeta) and is registered here.
	const REPO_ROOT = join(import.meta.dir, '..', '..');
	const PRODUCERS: Record<string, string> = {
		"src/diffusion/resolve/default_value.ts :: const decoded = typeof raw === 'string' ? decodeHtmlEntities(raw) : (raw ?? null);":
			'MARKED — text_area branch, textMeta = markupSafeMeta(meta) (leg: the HTML atom keeps… and is marked markupSafe)',
		'src/diffusion/resolve/ddo_fns.ts :: const html = storedEntities === true ? rendered : decodeHtmlEntities(rendered);':
			'DELEGATES — parseTagValueToHtml itself; its callers below are the producers',
		'src/diffusion/resolve/resolver.ts :: value: await parseTagValueToHtml(raw, env.svgTagPathMemo, tagOptions, env.targetAllowed),':
			'MARKED — parse_tag_to_html, htmlMeta = markupSafeMeta(meta) (leg: parse_tag_to_html: … is marked)',
		'src/diffusion/resolve/resolver.ts :: value: await parseTagValueToHtml(value, env.svgTagPathMemo, {}, env.targetAllowed),':
			'MARKED — v5ReferencesHtmlAtoms, htmlMeta = markupSafeMeta(meta) (leg: get_diffusion_v5_references_html: … is marked)',
	};
	test('every decodeHtmlEntities / parseTagValueToHtml call is a registered producer', () => {
		const found: string[] = [];
		for (const file of new Glob('src/diffusion/**/*.ts').scanSync({ cwd: REPO_ROOT }))
			found.push(
				...stripComments(readFileSync(join(REPO_ROOT, file), 'utf8'))
					.split('\n')
					.filter((line) => /\b(?:decodeHtmlEntities|parseTagValueToHtml)\(/.test(line))
					.filter((line) => !/\bfunction\s+(?:decodeHtmlEntities|parseTagValueToHtml)\(/.test(line))
					.map((line) => `${file} :: ${line.trim().replace(/\s+/g, ' ')}`),
			);
		expect(found.filter((site) => !(site in PRODUCERS))).toEqual([]);
		expect(Object.keys(PRODUCERS).filter((site) => !found.includes(site))).toEqual([]);
	});
});

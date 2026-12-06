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
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import { parseTagValueToHtml } from '../../src/diffusion/resolve/ddo_fns.ts';
import {
	decodeHtmlEntities,
	defaultPublicationValue,
} from '../../src/diffusion/resolve/default_value.ts';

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

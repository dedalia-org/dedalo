/**
 * GATE — A TAG MARK IS RENDERED ONLY WHERE THE STORED HTML HOLDS TEXT
 * (RCY-024, the RCX-041 class; WC-2026-12-13-tag-marks-data-state-only).
 *
 * The one-pass renderer scanned every `[` of the stored HTML, inside tags too.
 * A mark stored in an attribute value — `<img src="x" alt="[geo-n-1- onerror=alert(1)//-data::data]">`,
 * which the save sanitizer keeps (marks are text to it) — was replaced in place
 * by a badge whose own `"` closed the host attribute: the label became an
 * `onerror` attribute of the editor's element, in the list read (server), the
 * edit view (client tr.add_tag_img_on_the_fly) and the PUBLISHED html.
 *
 * Pinned, for BOTH renderers (server addTagImgOnTheFly, client tr.js), judged by
 * Bun's HTML5 tokenizer (HTMLRewriter):
 *   H. every family × host attribute {alt, title, data-x} × {"…", '…', unquoted}:
 *      the output is the input, byte for byte — nothing rendered, no attribute
 *      added — while a CONTROL mark of the same family in the text beside it
 *      renders one badge (non-vacuity), every attribute a badge's own.
 *   C. comments and raw-text bodies (script, style, textarea, title): literal.
 *   D. DIFFERENTIAL: the client's hand tokenizer (html_data_state.js) yields the
 *      same data-state runs as the server's (mapDataText) over the corpus and
 *      the tokenizer edge cases.
 *   F. FOREIGN CONTENT (review 2026-12-13): from `<svg>`/`<math>` to the end
 *      nothing renders — raw-text names inside it, CDATA, an implicit exit
 *      (`<b><svg></b>`), a self-closing `<style/>` (the server threw "No end
 *      tag") — while a mark BEFORE the root still renders.
 *   L. LENGTH (G1-R6-security-core-1): a value past the rewriter's markup limit is
 *      read in chunks — the same bytes, in linear time.
 *   P. PUBLISHED DECODE (review 2026-12-13): parse_tag_to_html's entity decode
 *      runs on text runs only — a sanitizer-kept `alt=a&#x9;onerror=…` (one
 *      unquoted value) publishes no `onerror`; text entities still decode.
 *
 * Mutants (each red, run 2026-12-13):
 *   - server renders over the whole text (mapDataText bypassed) → H red (server);
 *   - client renders over the whole text (map_data_text bypassed) → H red (client);
 *   - server raw-text elements not excluded → C (server) + D red;
 *   - client attribute values ignored (quote not honoured) → H + D red;
 *   - client comment end ignored → C + D red;
 *   - client foreign roots not withheld → F (client) + D red;
 *   - server foreign roots not withheld → F (server) + D red;
 *   - server raw-text handler unguarded (no foreign stop, onEndTag on a
 *     content-less element) → F (server) + D red (`<svg><style/>` throws "No end tag");
 *   - decodeHtmlEntities over the whole value → P red.
 * Pure: no database.
 */

import { describe, expect, test } from 'bun:test';
import {
	addTagImgOnTheFly,
	dataTextRuns,
} from '../../src/core/components/component_text_area/tag_html.ts';

const { tr } = (await import('../../client/dedalo/core/common/js/tr.js')) as {
	tr: { add_tag_img_on_the_fly: (text: string) => string };
};
const { map_data_text } = (await import(
	'../../client/dedalo/core/common/js/html_data_state.js'
)) as { map_data_text: (html: string, render: (text: string) => string) => string };

/**
 * The editor-chosen label: no '-' (the grammar's label is `[^-]{0,22}`). In an
 * UNQUOTED value a space would end the value (the stored HTML would itself carry
 * the `onerror` attribute — the save sanitizer's case, not the renderer's), so
 * there the label has none.
 */
const LABEL = ' onerror=alert(1)//';
const UNQUOTED_LABEL = 'onerror=alert(1)//';
const LOCATOR = "{'section_tipo':'zzdst1','section_id':'1','component_tipo':'zzdst2'}";

/** One mark per family, the label hostile where the family has one. */
const FAMILIES: Record<string, (id: number, label: string) => string> = {
	indexIn: (id, label) => `[index-n-${id}-${label}-data:x:data]`,
	indexOut: (id, label) => `[/index-n-${id}-${label}-data:x:data]`,
	referenceIn: (id, label) => `[reference-n-${id}-${label}-data:x:data]`,
	referenceOut: (id, label) => `[/reference-n-${id}-${label}-data:x:data]`,
	tc: (id) => `[TC_00:00:0${id}.000_TC]`,
	svg: (id, label) => `[svg-n-${id}-${label}-data:${LOCATOR}:data]`,
	draw: (id, label) => `[draw-n-${id}-${label}-data:x:data]`,
	geo: (id, label) => `[geo-n-${id}-${label}-data:x:data]`,
	page: (id, label) => `[page-n-${id}-${label}-data:x:data]`,
	person: (id, label) => `[person-a-${id}-${label}-data:${LOCATOR}:data]`,
	note: (id, label) => `[note-n-${id}-${label}-data:${LOCATOR}:data]`,
	lang: (id, label) => `[lang-a-${id}-${label}-data:x:data]`,
};

/** A host attribute holding the mark, in each attribute-value state ([wrap, label]). */
const HOSTS: Record<string, [(mark: string) => string, string]> = {
	'alt "…"': [(mark) => `<img src="x" alt="${mark}">`, LABEL],
	"title '…'": [(mark) => `<a href="#" title='${mark}'>a</a>`, LABEL],
	'data-x unquoted': [(mark) => `<span data-x=${mark}>s</span>`, UNQUOTED_LABEL],
	'alt unquoted': [(mark) => `<img src="x" alt=${mark}>`, UNQUOTED_LABEL],
	'title "…"': [(mark) => `<p title="${mark}">p</p>`, LABEL],
	"data-x '…'": [(mark) => `<span data-x='${mark}'>s</span>`, LABEL],
	// a '>' inside a quoted value does not end the tag (a quote-blind scanner's trap)
	'alt "…>…"': [(mark) => `<img src="x" alt="a > b ${mark}">`, LABEL],
	"title '…>…'": [(mark) => `<p title='a>b ${mark}'>p</p>`, LABEL],
};

/** Every attribute a badge of each renderer carries (tr.js adds alt + sizing). */
const BADGE_ATTRIBUTES: Record<string, ReadonlySet<string>> = {
	server: new Set([
		'id',
		'src',
		'class',
		'data-type',
		'data-tag_id',
		'data-state',
		'data-label',
		'data-data',
	]),
	client: new Set([
		'id',
		'alt',
		'src',
		'width',
		'height',
		'loading',
		'class',
		'data-type',
		'data-tag_id',
		'data-state',
		'data-label',
		'data-data',
	]),
};

/** Every attribute (name) of every element, as the browser tokenizes `html`. */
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

const RENDERERS: Record<string, (text: string) => string> = {
	server: (text) => addTagImgOnTheFly(text, { svgUrl: () => '/u.svg' }),
	client: (text) => tr.add_tag_img_on_the_fly(text),
};

/** The badge elements a renderer emits (img + reference), by class. */
const BADGE = /<(?:img|reference) [^>]*class="/g;

/** Foreign content: from its root to the end of the text nothing is data. */
const FOREIGN: ((mark: string) => string)[] = [
	(m) => `<svg><style><a title="</style>${m}">`,
	(m) => `<svg><script><a title="</script>${m}">`,
	(m) => `<svg><title><a title="</title>${m}">`,
	(m) => `<svg><textarea><a title="</textarea>${m}">`,
	(m) => `<math><style><a title="</style>${m}">`,
	(m) => `<svg><![CDATA[ > <!-- ]]><img alt="--> ${m}">`,
	(m) => `<b><svg></b><![CDATA[ > <img alt="]]>${m}">`,
	(m) => `<i><math></i><![CDATA[ > <img alt="]]>${m}">`,
	(m) => `<svg><style/>x ${m}`,
	(m) => `<math><script/>${m}`,
	(m) => `<svg/>${m}`,
];

describe('RCY-024 — a tag mark renders only in the data state', () => {
	for (const [renderer, render] of Object.entries(RENDERERS)) {
		for (const [family, mark] of Object.entries(FAMILIES)) {
			for (const [host, [wrap, label]] of Object.entries(HOSTS)) {
				test(`H. ${renderer} · ${family} in ${host}: literal; the control beside it renders`, () => {
					const hosted = wrap(mark(1, label));
					const hostAttributes = new Set(elements(hosted).flatMap((e) => e.attributes));
					// floor: the host HAS its attribute (alt / title / data-x) to inspect
					expect(hostAttributes.size).toBeGreaterThan(0);
					expect([...hostAttributes].filter((name) => name.startsWith('on'))).toEqual([]);
					// Alone: nothing to render, the stored bytes come back unchanged.
					expect(render(`<p>${hosted}</p>`)).toBe(`<p>${hosted}</p>`);
					// Beside a control mark in TEXT: the host keeps its bytes (so it
					// tokenizes as stored) and the control DID render.
					const control = mark(2, LABEL);
					const out = render(`<p>${hosted} ${control}</p>`);
					expect(out.startsWith(`<p>${hosted} `)).toBe(true);
					expect(out.endsWith(`${control}</p>`), `${family} control did not render`).toBe(false);
					const badge = BADGE_ATTRIBUTES[renderer] as ReadonlySet<string>;
					const rendered = elements(out);
					expect(rendered.length).toBeGreaterThan(1); // floor: host + the control's badge
					const foreign = rendered
						.flatMap((e) => e.attributes)
						.filter((name) => !badge.has(name) && !hostAttributes.has(name));
					expect(foreign).toEqual([]);
				});
			}
		}

		test(`C. ${renderer} · comments and raw-text bodies stay literal; text around them renders`, () => {
			const mark = FAMILIES.geo?.(1, LABEL) as string;
			for (const wrap of [
				(m: string) => `<!-- ${m} -->`,
				(m: string) => `<!--${m}--!>`,
				(m: string) => `<script>${m}</script>`,
				(m: string) => `<style>${m}</style>`,
				(m: string) => `<textarea>${m}</textarea>`,
				(m: string) => `<title>${m}</title>`,
				(m: string) => `<STYLE>${m}</Style >`,
			]) {
				const kept = wrap(mark);
				const out = render(`${kept}<p>${mark}</p>`);
				expect(out.startsWith(kept), kept).toBe(true);
				expect(out.slice(kept.length).match(BADGE)?.length, kept).toBe(1);
			}
		});
	}

	for (const [renderer, render] of Object.entries(RENDERERS)) {
		test(`F. ${renderer} · foreign content: nothing from its root on renders; before it does`, () => {
			const mark = FAMILIES.geo?.(1, LABEL) as string;
			for (const wrap of FOREIGN) {
				const foreign = wrap(mark);
				expect(render(foreign), foreign).toBe(foreign);
				const out = render(`<p>${mark}</p>${foreign}`);
				expect(out.endsWith(`</p>${foreign}`), foreign).toBe(true);
				expect(out.match(BADGE)?.length, foreign).toBe(1);
			}
		});
	}

	test('P. the published decode runs on text only: a sanitizer-kept unquoted attribute stays one value', async () => {
		const { sanitizeRichText } = await import('../../src/core/security/html_sanitize.ts');
		const { parseTagValueToHtml } = await import('../../src/diffusion/resolve/ddo_fns.ts');
		for (const stored of [
			'<p><img src="x.jpg" alt=a&#x9;onerror=alert(1)>t</p>',
			'<p><img src="x.jpg" alt=a&#10;onmouseover=alert(1)>t</p>',
			'<p><img src="x.jpg" alt=a&#xC;onerror=alert(1)>t</p>',
			'<p><a href="#" title=a&#32;style=color:red>z</a></p>',
			'<p><a href="#" title=a&#13;onclick=alert(1)>z</a></p>',
		]) {
			// The input is what the save door keeps: byte for byte.
			expect(sanitizeRichText(stored), stored).toBe(stored);
			const published = await parseTagValueToHtml(stored);
			const before = new Set(elements(stored).flatMap((e) => e.attributes));
			expect(before.size).toBeGreaterThan(0); // floor: the stored element's attributes were read
			const added = elements(published)
				.flatMap((e) => e.attributes)
				.filter((name) => !before.has(name));
			expect(added, `${stored} → ${published}`).toEqual([]);
		}
		// Control: a text run's references still decode.
		expect(await parseTagValueToHtml('<p title="a&#233;">caf&#233; &amp; t</p>')).toBe(
			'<p title="a&#233;">café &amp; t</p>',
		);
	});

	test('L. a long value renders what its short parts render, at linear cost', () => {
		const mark = FAMILIES.geo?.(1, LABEL) as string;
		const part = `<p title="${mark.replaceAll('"', '')}">${mark}</p>\uFEFF<b>x</b></i><!--${mark}--><br>`;
		const rendered = addTagImgOnTheFly(part);
		expect(rendered).not.toBe(part);
		expect(addTagImgOnTheFly(part.repeat(500))).toBe(rendered.repeat(500));
		// from a foreign root on, nothing: whatever the length on either side
		const rest = `<svg><![CDATA[${mark}]]></svg>${part.repeat(300)}`;
		expect(addTagImgOnTheFly(part.repeat(300) + rest)).toBe(rendered.repeat(300) + rest);

		// what the sanitizer stores verbatim: unclosed elements, then stray end tags
		const n = 150_000;
		const started = performance.now();
		const long = addTagImgOnTheFly(`${'<b>'.repeat(n)}${'</i>'.repeat(n)}${mark}`);
		// about 0.1 s here; one rewriter pass over the whole grows with the square of n
		expect(performance.now() - started).toBeLessThan(5_000);
		expect(long.endsWith(addTagImgOnTheFly(mark))).toBe(true);
	}, 120_000);

	test('D. the client tokenizer yields the server tokenizer’s data-state runs', () => {
		const corpus = [
			...Object.values(HOSTS).flatMap(([wrap, label]) =>
				Object.values(FAMILIES).map((mark) => `<p>${wrap(mark(1, label))} ${mark(2, LABEL)}</p>`),
			),
			'plain [geo-n-1--data::data] text',
			'a<b c',
			'a < b',
			'x</>y',
			'x</3 y>z',
			'x</',
			'x<',
			'<!-->a',
			'<!--->a',
			'<!-- a -- b -->c',
			'<!--a--!>b',
			'<!-- unterminated',
			'<?php x ?>y',
			'<!DOCTYPE html>z',
			'<p title="a>b">t</p>',
			"<p title='a\"b>c'>t</p>",
			'<p title=a>b>t</p>',
			'<p =x title="y">t</p>',
			'<p title = "y" >t</p>',
			'<p/title="x">t</p>',
			'<p title="x"title="y">t</p>',
			'<img src="x" alt="unterminated',
			'<p unterminated',
			'<SCRIPT>a</SCRIPT>b',
			'<script>a</scriptx>b</script>c',
			'<script>a</script x>b',
			'<textarea><p>x</p></textarea>y',
			'<plaintext>a<b>c',
			'<xmp>[geo-n-1--data::data]</xmp>d',
			'<noscript>n</noscript>e',
			'<iframe>i</iframe>f',
			'<p>a</p\n>b',
			'<br/>c<hr / >d',
			'<style/>x</style>y',
			'<script/>a</script>b',
			// case folding is ASCII, one code unit for one (RCZ-255): 'İ' lower-cases to
			// two, 'K' (Kelvin) to an ASCII 'k' — an offset or a name read from a
			// lower-cased copy is another string's
			...['textarea', 'TITLE', 'ScRiPt', 'xmp'].map(
				(name) =>
					`<p>a</p><${name}>${'\u0130'.repeat(13)}</${name}><img alt="${FAMILIES.geo?.(1, LABEL)}">b`,
			),
			'<script>\u0130</scr\u0130pt>a</script>b',
			'<title>\u212a</t\u0130tle>a</TITLE>b',
			'<scr\u0130pt>a</scr\u0130pt>b',
			...FOREIGN.map((wrap) => `a ${wrap(FAMILIES.geo?.(1, LABEL) as string)}`),
		];
		const serverRuns = (html: string) => dataTextRuns(html).filter((run) => run !== '');
		const clientRuns = (html: string) => {
			const runs: string[] = [];
			map_data_text(html, (run) => {
				runs.push(run);
				return run;
			});
			return runs.filter((run) => run !== '');
		};
		for (const html of corpus) {
			expect(clientRuns(html), html).toEqual(serverRuns(html));
		}
	});
});

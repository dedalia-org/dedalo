/**
 * READING A HARVESTED PAGE — src/core/harvest/html_selection.ts, the typed query layer the
 * acquisition tools' source parsers read third-party pages with (it replaced cheerio, whose
 * selector engine pinned an advisory-carrying css-what). Each leg pins one semantic the
 * parsers rely on, by OUTCOME — the jQuery-shaped meaning cheerio gave it, proven equal on
 * 220k differential comparisons when the port landed:
 *
 *  P  the HTML parse is the browser's: an implied <tbody>, a misnested tag repaired, entities
 *     decoded; XML keeps case and selects a prefixed name (`dc\:title`), CDATA is text;
 *  F  `find` returns DESCENDANTS only — never a context itself, unless ANOTHER context contains
 *     it (the nested-context case a fuzz found) — unique, in document order; a selector over
 *     the whole page also finds a top-level element;
 *  N  first/last/eq (out of range = empty), filter, parent (never the document), next(sel),
 *     children(sel), closest (self first);
 *  T  text concatenates every node, comments excluded; attr/html read the FIRST element,
 *     html of nothing is null;
 *  C  clone is detached: removing from it leaves the page as it was; each stops on false;
 *  S  the ONE deliberate divergence from cheerio: a raw `<`/`>` inside an attribute value
 *     serializes escaped (parse5 8, the current WHATWG rule).
 *
 * Pure: no database, no media, no network.
 */

import { describe, expect, test } from 'bun:test';
import { loadHtml, loadXml } from '../../src/core/harvest/html_selection.ts';

describe('P — the parse', () => {
	test('HTML is parsed as a browser does: implied tbody, misnesting repaired, entities decoded', () => {
		const $ = loadHtml('<table><tr><td>a &amp; b</td></tr></table><p><b>x<i>y</b>z</i></p>');
		expect($('table > tbody > tr > td').text()).toBe('a & b');
		// the adoption agency algorithm: the <i> is closed with the <b> and reopened after it.
		expect($('p').html()).toBe('<b>x<i>y</i></b><i>z</i>');
	});

	test('a fragment without <html>/<body> still yields a full document', () => {
		const $ = loadHtml('<div class="a">x</div>');
		expect($('html > body > div.a').length).toBe(1);
		expect($.root().text()).toBe('x');
	});

	test('XML keeps case, selects a prefixed name, decodes entities, reads CDATA as text', () => {
		const $ = loadXml(
			'<r><dc:title xml:lang="en">A &amp; B</dc:title><DC:title>upper</DC:title><d><![CDATA[<b>c</b>]]></d></r>',
		);
		expect($('dc\\:title').length).toBe(1);
		expect($('dc\\:title').text()).toBe('A & B');
		expect($('dc\\:title').attr('xml:lang')).toBe('en');
		expect($('d').text()).toBe('<b>c</b>');
	});
});

describe('F — find', () => {
	const page = `<div class="x" id="outer"><div class="x" id="inner"><span class="x" id="leaf"></span></div></div><p class="x" id="top"></p>`;

	test('the page-wide selector finds top-level and nested matches, in document order', () => {
		const $ = loadHtml(page);
		expect(
			$('.x')
				.toArray()
				.map((n) => $(n).attr('id')),
		).toEqual(['outer', 'inner', 'leaf', 'top']);
	});

	test('a context is never its own descendant', () => {
		const $ = loadHtml(page);
		expect($('#leaf').find('.x').length).toBe(0);
		expect(
			$('#outer')
				.find('.x')
				.toArray()
				.map((n) => $(n).attr('id')),
		).toEqual(['inner', 'leaf']);
	});

	test('a context contained in ANOTHER context is a descendant of it — kept, once', () => {
		const $ = loadHtml(page);
		const both = $('div.x'); // outer + inner, inner nested in outer
		expect(
			both
				.find('*')
				.toArray()
				.map((n) => $(n).attr('id')),
		).toEqual(['inner', 'leaf']);
	});

	test('an attribute-prefix selector and a child combinator from the page', () => {
		const $ = loadHtml(
			`<div class="g"><div id="lot1"></div><div id="other"></div><div><div id="lot2"></div></div></div>`,
		);
		expect(
			$(".g > [id^='lot']")
				.toArray()
				.map((n) => $(n).attr('id')),
		).toEqual(['lot1']);
	});
});

describe('N — navigation', () => {
	const $ = loadHtml(
		`<ul id="u"><li class="a">1</li><li class="b">2</li><li class="a">3</li></ul><div class="h"><span><b id="deep">d</b></span></div>`,
	);

	test('first / last / eq, and out of range is empty', () => {
		expect($('li').first().text()).toBe('1');
		expect($('li').last().text()).toBe('3');
		expect($('li').eq(1).text()).toBe('2');
		expect($('li').eq(9).length).toBe(0);
		expect($('li').eq(-1).length).toBe(0);
		expect($('nothing').first().length).toBe(0);
	});

	test('filter by predicate; parent is unique and never the document', () => {
		expect(
			$('li')
				.filter((_, n) => $(n).text() !== '2')
				.text(),
		).toBe('13');
		expect(
			$('li')
				.parent()
				.toArray()
				.map((n) => $(n).attr('id')),
		).toEqual(['u']);
		expect($('html').parent().length).toBe(0);
	});

	test('next keeps only a matching NEXT element sibling', () => {
		expect($('li.a').first().next().text()).toBe('2');
		expect($('li.a').first().next('.a').length).toBe(0);
		expect($('li.b').next('.a').text()).toBe('3');
	});

	test('children are elements only, optionally filtered', () => {
		expect($('#u').children().length).toBe(3);
		expect($('#u').children('.a').text()).toBe('13');
	});

	test('closest starts at the element itself, then ancestors', () => {
		expect($('#deep').closest('.h').length).toBe(1);
		expect($('#deep').closest('b').attr('id')).toBe('deep');
		expect($('#deep').closest('.none').length).toBe(0);
	});
});

describe('T — text, attr, html', () => {
	test('text concatenates every node and never a comment', () => {
		const $ = loadHtml('<p>a<!-- hidden -->b<br>c</p><p>d</p>');
		expect($('p').text()).toBe('abcd');
	});

	test('attr reads the FIRST element; a missing attribute is undefined', () => {
		const $ = loadHtml('<a href="/1"></a><a href="/2"></a>');
		expect($('a').attr('href')).toBe('/1');
		expect($('a').attr('title')).toBeUndefined();
		expect($('none').attr('href')).toBeUndefined();
	});

	test('html is the FIRST node inner HTML; nothing is null; a void element is empty', () => {
		const $ = loadHtml('<div><i>x</i> &amp;</div><div>second</div><img src="a">');
		expect($('div').html()).toBe('<i>x</i> &amp;');
		expect($('none').html()).toBeNull();
		expect($('img').html()).toBe('');
	});
});

describe('C — clone and each', () => {
	test('removing from a clone leaves the page untouched', () => {
		const $ = loadHtml('<div class="d"><p>keep</p><span class="drop">drop</span></div>');
		const copy = $('.d').clone();
		copy.find('.drop').remove();
		expect(copy.text()).toBe('keep');
		expect(copy.html()).toBe('<p>keep</p>');
		expect($('.d').text()).toBe('keepdrop');
	});

	test('each visits in order and stops on false', () => {
		const $ = loadHtml('<i>1</i><i>2</i><i>3</i>');
		const seen: string[] = [];
		$('i').each((_, n) => {
			seen.push($(n).text());
			return seen.length < 2 ? undefined : false;
		});
		expect(seen).toEqual(['1', '2']);
	});
});

describe('S — the one deliberate divergence from cheerio', () => {
	test('a raw < > inside an attribute value serializes escaped', () => {
		// broken markup: the quote never closes where the author meant, so "<" lands in a value.
		const $ = loadHtml('<div id="w"><span title="a<b>c">t</span></div>');
		expect($('#w').html()).toBe('<span title="a&lt;b&gt;c">t</span>');
	});
});

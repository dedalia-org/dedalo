// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/

/**
 * TEST_TR_MARK_SCAN
 * tr.get_mark_pattern's `-data:([^\n]*?):data` marks run the LINEAR scanner
 * (core/common/js/tr_mark_scan.js), not the lazy regex that was O(n²) on an
 * unterminated opener — a stored hostile text_area froze the tab of anyone who
 * opened the record (RC delta audit, residual of RCD-02b).
 *
 * WHY THESE ASSERTIONS.
 *  - The retired regexes, VERBATIM below, are the ORACLE: same source/flags,
 *    and on seeded texts the same match list (index + every capture, incl.
 *    `undefined`) through matchAll, replace(fn), match, search, test, split;
 *    add_tag_img_on_the_fly renders byte-identical HTML with the oracle swapped
 *    in. Every family must actually match (floored), so a dead pattern is red.
 *  - Hostile input (one line of unterminated openers per family) stays under a
 *    time bound the regex misses by an order of magnitude.
 * Backend-free: no request leaves the page.
 */

import { tr } from '../../../core/common/js/tr.js';
import { mark_regexp } from '../../../core/common/js/tr_mark_scan.js';

// the retired grammar, verbatim (tr.js before the scanner) save the payload `.`,
// read as PHP PCRE's: `[^\n]` — only `\n` ends one (owner 2026-12-13, "match
// PHP: only \n ends"); `\r` U+2028 U+2029 are payload bytes
const ORACLE = Object.freeze({
	index: /\[\/{0,1}(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\]/g,
	indexIn: /(\[(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g,
	indexOut: /(\[\/(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g,
	reference: /\[\/{0,1}(reference)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\]/g,
	referenceIn: /(\[(reference)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g,
	referenceOut: /(\[\/(reference)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g,
	svg: /(\[(svg)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/g,
	draw: /(\[(draw)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/g,
	geo: /(\[(geo)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/g,
	geo_full: /(\[geo-[a-z]-[0-9]{1,6}(-[^-]{0,22})?-data:([^\n]*?):data\])/g,
	page: /(\[(page)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g,
	person: /(\[(person)-([a-z])-([0-9]{0,6})-([^-]{0,22})-data:([^\n]*?):data\])/g,
	// tool_transcription assign_speakers' own scan (was inline there, lazy payload)
	person_tag: /\[person-([a-z])-([0-9]{1,6})-([^-]{0,22}?)-data:([^\n]*?):data\]/g,
	note: /(\[(note)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/g,
	lang: /(\[(lang)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/g,
});
const KEYS = Object.keys(ORACLE);

// seeded text generator (mulberry32): grammar pieces + structured heads
const mulberry32 = (seed) => {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
};
const LOCATOR = "{'section_tipo':'test3','section_id':'1'}";
const TYPES = ['index', 'svg', 'draw', 'geo', 'page', 'person', 'note', 'reference', 'lang'];
const STATES = ['a', 'b', 'd', 'n', 'r'];
const IDS = ['', '1', '3', '70', '123456', '1234567'];
const TAILS = [
	']',
	'-x]',
	'-data:',
	'-x-data:',
	'--data:',
	'-ab]cd]',
	':data]',
	`-data:${LOCATOR}:data]`,
	`-x-data:${LOCATOR}:data]`,
	`-${'L'.repeat(22)}-data:x:data]`,
	`-${'L'.repeat(23)}-data:x:data]`,
	'-data::data]',
	'-a]b-data:y:data]',
];
const PIECES = [
	'[',
	']',
	'/',
	'-',
	'x',
	' ',
	'<p>',
	'&amp;',
	'"',
	'<',
	'1',
	'12',
	'1234567',
	'-data:',
	':data',
	':data]',
	'-x-data:',
	'--data:',
	'-ab]cd]',
	'\n',
	'\r',
	' ',
	' ',
	'L'.repeat(22),
	'L'.repeat(23),
	LOCATOR,
	'[TC_00:01:02.5_TC]',
	'[/index-n-1',
	'[person-a-',
];
const pick = (random, list) => list[Math.floor(random() * list.length)];
const random_head = (random) => {
	const slash = random() < 0.3 ? '/' : '';
	return `[${slash}${pick(random, TYPES)}-${pick(random, STATES)}-${pick(random, IDS)}${pick(random, TAILS)}`;
};
const seeded_texts = (seed, count) => {
	const random = mulberry32(seed);
	const texts = [];
	for (let i = 0; i < count; i++) {
		let text = '';
		const pieces = 1 + Math.floor(random() * 16);
		for (let j = 0; j < pieces; j++) {
			text += random() < 0.45 ? random_head(random) : pick(random, PIECES);
		}
		texts.push(text);
	}
	return texts;
};
const TEXTS = seeded_texts(20261128, 4000);

// a match as plain data: index + every capture (undefined kept distinct from '')
const match_rows = (text, pattern) =>
	[...text.matchAll(pattern)].map((m) =>
		[m.index, ...m].map((v) => (v === undefined ? '<undefined>' : v)),
	);
const exec_row = (pattern, text) => {
	const result = pattern.exec(text);
	return result === null
		? null
		: [result.index, result.input === text, ...result].map((v) =>
				v === undefined ? '<undefined>' : v,
			);
};
const replace_calls = (text, pattern) => {
	const calls = [];
	const out = text.replace(pattern, (...args) => {
		calls.push(args.map((v) => (v === undefined ? '<undefined>' : v)));
		return '#';
	});
	return { out, calls };
};

// add_tag_img_on_the_fly with the ORACLE regexes swapped in
const render_with_oracle = (text) => {
	const real = tr.get_mark_pattern;
	tr.get_mark_pattern = (mark) =>
		ORACLE[mark] ? new RegExp(ORACLE[mark].source, ORACLE[mark].flags) : real(mark);
	try {
		return tr.add_tag_img_on_the_fly(text);
	} finally {
		tr.get_mark_pattern = real;
	}
};

describe('TR MARK SCAN (linear tag-mark matcher, regex-identical)', function () {
	this.timeout(30000);

	it('every data-payload mark is a mark_regexp with the verbatim source and flags', () => {
		for (const key of KEYS) {
			const pattern = tr.get_mark_pattern(key);
			assert.instanceOf(pattern, mark_regexp, key);
			assert.strictEqual(pattern.source, ORACLE[key].source, key);
			assert.strictEqual(pattern.flags, ORACLE[key].flags, key);
		}
	});

	for (const key of KEYS) {
		it(`${key}: matchAll + replace(fn) equal the regex on ${TEXTS.length} seeded texts`, () => {
			let matched = 0;
			let undefined_capture = 0;
			for (const text of TEXTS) {
				const expected = match_rows(text, ORACLE[key]);
				assert.deepEqual(
					match_rows(text, tr.get_mark_pattern(key)),
					expected,
					JSON.stringify(text),
				);
				assert.deepEqual(
					replace_calls(text, tr.get_mark_pattern(key)),
					replace_calls(text, ORACLE[key]),
					JSON.stringify(text),
				);
				matched += expected.length;
				undefined_capture += expected.filter((row) => row.includes('<undefined>')).length;
			}
			// non-vacuous: the family matches, and (where the grammar has an optional group) both branches occur
			assert.isAtLeast(matched, 150, `${key} matched ${matched}`);
			if (!key.startsWith('person')) {
				assert.isAtLeast(
					undefined_capture,
					10,
					`${key} optional-group-absent ${undefined_capture}`,
				);
			}
		});
	}

	it('match / search / test / split / sticky equal the regex', () => {
		let compared = 0;
		for (const text of TEXTS.slice(0, 1500)) {
			for (const key of KEYS) {
				const fresh = () => tr.get_mark_pattern(key);
				const oracle = () => new RegExp(ORACLE[key].source, ORACLE[key].flags);
				assert.deepEqual(text.match(fresh()), text.match(oracle()), `${key} match`);
				assert.strictEqual(text.search(fresh()), text.search(oracle()), `${key} search`);
				assert.strictEqual(fresh().test(text), oracle().test(text), `${key} test`);
				assert.deepEqual(text.split(fresh()), text.split(oracle()), `${key} split`);
				const sticky = new mark_regexp(fresh(), 'y');
				const sticky_oracle = new RegExp(ORACLE[key].source, 'y');
				sticky.lastIndex = sticky_oracle.lastIndex = Math.max(0, text.indexOf('['));
				assert.deepEqual(exec_row(sticky, text), exec_row(sticky_oracle, text), `${key} sticky`);
				assert.strictEqual(sticky.lastIndex, sticky_oracle.lastIndex, `${key} sticky lastIndex`);
				compared++;
			}
		}
		assert.isAtLeast(compared, 1500 * KEYS.length);
	});

	// RCX-177: one pass over the ORIGINAL text. For every ordered pair of
	// families, an outer payload hiding the inner head with an `onload=…` label
	// must render no attribute but a badge's own (parsed by the browser itself).
	it('add_tag_img_on_the_fly never re-scans its own output (nested heads inject no attribute)', () => {
		const allowed = new Set([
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
		]);
		const outer = ['index', '/index', 'reference', 'draw', 'geo', 'page', 'person', 'note', 'lang'];
		const inner = [
			'index',
			'/index',
			'reference',
			'svg',
			'draw',
			'geo',
			'page',
			'person',
			'note',
			'lang',
		];
		let elements = 0;
		for (const o of outer) {
			for (const i of inner) {
				const text = `[${o}-n-1-x-data:[${i}-a-2-a onload=alert(1) b-data::data] text [${i}-a-4-q-data:w:data]`;
				const doc = new DOMParser().parseFromString(
					`<div>${tr.add_tag_img_on_the_fly(text)}</div>`,
					'text/html',
				);
				for (const element of doc.body.querySelectorAll('*')) {
					elements++;
					for (const attribute of element.attributes) {
						assert.isTrue(allowed.has(attribute.name), `${text} -> ${attribute.name}`);
					}
				}
			}
		}
		assert.isAtLeast(elements, outer.length * inner.length * 2); // the marks DID render
	});

	it(`add_tag_img_on_the_fly renders byte-identical HTML to the regex render on ${TEXTS.length} seeded texts`, () => {
		let rendered = 0;
		for (const text of TEXTS) {
			const expected = render_with_oracle(text);
			assert.strictEqual(tr.add_tag_img_on_the_fly(text), expected, JSON.stringify(text));
			if (expected !== text) {
				rendered++;
			}
		}
		assert.isAtLeast(rendered, 1000, `texts with a rendered mark: ${rendered}`);
	});

	it('hostile input (a line of unterminated openers) is linear in every family and in the render', () => {
		const BOUND_MS = 300;
		const OPENERS = [
			'[index-n-1-a-data:',
			'[/index-n-1-a-data:',
			'[reference-n-1-a-data:',
			'[svg-n-1-a-data:',
			'[draw-n-1-a-data:',
			'[geo-n-1-a-data:',
			'[page-n-1-a-data:',
			'[person-n-1-a-data:',
			'[note-n-1-a-data:',
			'[lang-n-1-a-data:',
		];
		for (const opener of OPENERS) {
			const hostile = opener.repeat(Math.ceil(200000 / opener.length));
			const started = performance.now();
			const html = tr.add_tag_img_on_the_fly(hostile);
			const elapsed = performance.now() - started;
			assert.strictEqual(html, hostile, `${opener}: nothing to render`);
			assert.isBelow(
				elapsed,
				BOUND_MS,
				`${opener}: render took ${Math.round(elapsed)} ms on ${hostile.length} chars`,
			);
		}
		for (const key of KEYS) {
			const type = key.replace(/(In|Out|_full|_tag)$/, '');
			const slash = key.endsWith('Out') ? '/' : '';
			const hostile = `[${slash}${type}-n-1-a-data:`.repeat(10000);
			const started = performance.now();
			const found = [...hostile.matchAll(tr.get_mark_pattern(key))].length;
			const elapsed = performance.now() - started;
			assert.strictEqual(found, 0, key);
			assert.isBelow(
				elapsed,
				BOUND_MS,
				`${key}: matchAll took ${Math.round(elapsed)} ms on ${hostile.length} chars`,
			);
		}
	});

	// since 2026-12-13 only `\n` ends a payload: a `\r` U+2028 U+2029 (or nothing)
	// before ONE closer at the end lets every opener reach it — still linear
	it('hostile openers reaching one closer across \\r / U+2028 / U+2029 stay linear', () => {
		const BOUND_MS = 300;
		for (const gap of ['\r', '\u2028', '\u2029', '']) {
			for (const key of KEYS) {
				const type = key.replace(/(In|Out|_full|_tag)$/, '');
				const slash = key.endsWith('Out') ? '/' : '';
				const hostile = `${`[${slash}${type}-n-1-a-data:`.repeat(10000)}${gap}:data]`;
				const started = performance.now();
				const found = [...hostile.matchAll(tr.get_mark_pattern(key))].length;
				tr.add_tag_img_on_the_fly(hostile);
				const elapsed = performance.now() - started;
				assert.strictEqual(
					found,
					1,
					`${key} ${JSON.stringify(gap)}: the openers reach the one closer`,
				);
				assert.isBelow(
					elapsed,
					BOUND_MS,
					`${key} ${JSON.stringify(gap)}: ${Math.round(elapsed)} ms`,
				);
			}
		}
	});

	it('a terminated mark after hostile openers still renders (scanner does not give up)', () => {
		const text = `${'[index-n-1-a-data:'.repeat(5000)}\n[index-n-7-ok-data:x:data] [/index-n-7-ok-data:x:data]`;
		const html = tr.add_tag_img_on_the_fly(text);
		assert.include(html, 'data-type="indexIn" data-tag_id="7"');
		assert.include(html, 'data-type="indexOut" data-tag_id="7"');
		assert.strictEqual(html, render_with_oracle(text));
	});
});

// @license-end

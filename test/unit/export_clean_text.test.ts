/**
 * The export TEXT-CELL CLEANUP (T1-39 / OX1) — the port of PHP
 * export_tabulator::clean_text_value (tools/tool_export/class.export_tabulator
 * .php :1007-1034), pinned as a pure function. Its placement (every non-raw
 * value / grid_value cell, never dedalo_raw) is gated on the built database by
 * tool_export_coverage_native.test.ts. Wire: WC-2026-11-12-export-text-cell-clean.
 *
 * The first block is PHP's own unit table (export_tabulator_Test.php :558-572,
 * transcribed); the rest pins the edges a reimplementation gets wrong: the PCRE
 * `$` (no D flag) also matching before ONE trailing newline, the single-pass
 * strtr (an escaped entity decodes ONCE), an entity outside the map kept, and
 * the short-circuit.
 */

import { describe, expect, test } from 'bun:test';
import { cleanupInertJson } from '../../src/core/resolve/relation_list.ts';
import { cleanTextValue, stripTagMarks } from '../../src/diffusion/export/clean_text.ts';

describe('cleanTextValue — PHP export_tabulator_Test::test_clean_text_value', () => {
	test('paragraphs become line breaks, the outer <p> pair is stripped', () => {
		expect(cleanTextValue('<p>first</p><p>second</p>')).toBe('first\nsecond');
	});
	test('the legacy entity map decodes', () => {
		expect(cleanTextValue('a &amp; b &quot;c&quot; &lt;d&gt;')).toBe('a & b "c" <d>');
	});
	test('plain text is returned as is', () => {
		expect(cleanTextValue('plain')).toBe('plain');
	});
});

describe('cleanTextValue — the edges of the port', () => {
	test('the whole 11-entity map, numeric forms included; nbsp is a plain space', () => {
		expect(
			cleanTextValue('&nbsp;|&amp;|&#38;|&lt;|&#60;|&gt;|&#62;|&apos;|&#39;|&quot;|&#34;'),
		).toBe(` |&|&|<|<|>|>|'|'|"|"`);
	});
	test('ONE pass (strtr): an escaped entity decodes once, never twice', () => {
		expect(cleanTextValue('&amp;lt;')).toBe('&lt;');
		expect(cleanTextValue('&amp;amp;')).toBe('&amp;');
	});
	test('an entity outside the map is kept (no html_entity_decode)', () => {
		expect(cleanTextValue('a &hellip; b &copy;')).toBe('a &hellip; b &copy;');
		// exact spellings only (strtr keys): no numeric normalisation, no case folding
		expect(cleanTextValue('&#038; &#x26; &AMP; &#039;')).toBe('&#038; &#x26; &AMP; &#039;');
	});
	test('PCRE $ without D: </p> before ONE trailing newline is stripped, the newline kept', () => {
		expect(cleanTextValue('<p>x</p>\n')).toBe('x\n');
		// two trailing newlines: $ matches only at the end / before the last one
		expect(cleanTextValue('<p>x</p>\n\n')).toBe('x</p>\n\n');
	});
	test('only the ENDS are anchored: an inner </p>, <p> join survives (PHP cleans the joined cell)', () => {
		expect(cleanTextValue('<p>a</p>, <p>b</p>')).toBe('a</p>, <p>b');
	});
	test('an empty paragraph cleans to the empty string', () => {
		expect(cleanTextValue('<p></p>')).toBe('');
	});
	test('other markup is left untouched (the cleanup is not a sanitizer)', () => {
		expect(cleanTextValue('<p><b>x</b></p>')).toBe('<b>x</b>');
	});
	test('short-circuit: nothing to clean ⇒ the same string', () => {
		expect(cleanTextValue('')).toBe('');
		expect(cleanTextValue('a > b')).toBe('a > b');
	});
});

/**
 * C43 (owner 2026-11-13, WC-2026-11-13-export-tag-marks-plain-text): the
 * text_area tag MARKS are stripped to plain text — PHP's atom rendered each as
 * an `<img>` badge, the engine before this kept the raw mark. One case per
 * grammar shape (tag_grammar.ts), the full in-text form with label and
 * `-data:…:data` payload included; bracketed text that is NOT a mark stays.
 */
describe('cleanTextValue — text_area tag marks are stripped to plain text (C43)', () => {
	const MARKS: [string, string][] = [
		['index open, state + id + label', 'a [index-n-58-Label] b'],
		['index close', 'a [/index-n-58] b'],
		[
			'index with a data payload',
			"a [index-d-7--data:{'section_tipo':'test3','section_id':'1'}:data] b",
		],
		['timecode', 'a [TC_00:01:02.500_TC] b'],
		['timecode without millis', 'a [TC_0:1:2_TC] b'],
		['person with label', 'a [person-a-12-JD] b'],
		['person with empty id (the grammar allows it)', 'a [person-b--JD] b'],
		['geo', 'a [geo-n-3] b'],
		['page with label and data', 'a [page-n-4-p4-data:{"x":1}:data] b'],
		['note', 'a [note-n-9-nota] b'],
		['lang with label (no `-` in a label: the grammar)', 'a [lang-n-2-English] b'],
		['draw', 'a [draw-n-5-Draw] b'],
		['svg locator mark', "a [svg-n-1--data:{'section_tipo':'test65','section_id':'3'}:data] b"],
		[
			'a payload spanning lines (lazy to the FIRST :data])',
			'a [draw-n-5-D-data:{\n"paper":[1,\n2]}:data] b',
		],
	];
	for (const [name, text] of MARKS) {
		test(`stripped: ${name}`, () => {
			// the mark goes, its neighbours stay exactly (no re-flow: two spaces)
			expect(stripTagMarks(text)).toBe('a  b');
			expect(cleanTextValue(text)).toBe('a  b');
		});
	}

	test('several marks in one cell, with the paragraph cleanup around them', () => {
		expect(
			cleanTextValue('<p>[index-n-1-A]one[/index-n-1] &amp; [TC_00:00:01_TC]two</p><p>three</p>'),
		).toBe('one & two\nthree');
	});

	test('a mark alone cleans to the empty string (no `<` / `&` needed)', () => {
		expect(cleanTextValue('[index-n-1]')).toBe('');
	});

	test('bracketed text that is NOT a mark is text and stays', () => {
		for (const text of [
			'[1]',
			'[sic]',
			'a [index] b',
			'[index-n] x',
			'[TC_1_TC]',
			'["index-n-1"]',
			'[note-N-1]',
		]) {
			expect(stripTagMarks(text)).toBe(text);
			expect(cleanTextValue(text)).toBe(text);
		}
	});

	test('short-circuit: a text without `[` is the same string instance', () => {
		const text = 'plain text';
		expect(stripTagMarks(text)).toBe(text);
	});
});

describe('stripTagMarks is LINEAR and match-identical to the C43 regex (RCD-02)', () => {
	// THE ORACLE: the one-regex form shipped by 8a5c7d0d25 (C43). Its matches are
	// the contract; its lazy payload is O(n²) on unterminated openers, so it lives
	// HERE only, run on small fuzz inputs.
	const C43_TAG_MARK =
		/\[(?:TC_[0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(?:\.[0-9]{1,3})?_TC|\/?index-[a-z]-[0-9]{1,6}(?:-[^-\]]{0,22})?(?:-data:[\s\S]*?:data)?|(?:geo|page|note|lang|draw|svg)-[a-z]-[0-9]{1,6}(?:-[^-\]]{0,22})?(?:-data:[\s\S]*?:data)?|person-[a-z]-[0-9]{0,6}-[^-\]]{0,22}(?:-data:[\s\S]*?:data)?)\]/g;
	const FRAGMENTS = [
		'[',
		']',
		'-',
		'/',
		':',
		'index',
		'person',
		'svg',
		'draw',
		'lang',
		'note',
		'geo',
		'page',
		'TC_00:01:02_TC',
		'TC_1:2:3.45_TC',
		'a',
		'n',
		'N',
		'1',
		'12',
		'1234567',
		'-data:',
		':data',
		':data]',
		'data',
		'x',
		'\n',
		' ',
		'label',
		'abcdefghijklmnopqrstuvwxyz',
		'{"k":"v-w"}',
		'[index-a-1',
		'[/index-n-12',
		'[person-a--',
		'[person-b-7-JD',
		'[person-a-1',
		'[svg-a-3',
		'[TC_',
		'[[',
	];
	test('20 000 seeded random texts: same output as the regex', () => {
		let seed = 0x5eed;
		const next = (bound: number): number => {
			seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
			return (seed >>> 8) % bound;
		};
		const mismatches: string[] = [];
		let stripped = 0;
		for (let run = 0; run < 20_000; run++) {
			const parts: string[] = [];
			const count = 1 + next(14);
			for (let part = 0; part < count; part++)
				parts.push(FRAGMENTS[next(FRAGMENTS.length)] as string);
			const text = parts.join('');
			const expected = text.replace(C43_TAG_MARK, '');
			if (expected !== text) stripped++;
			if (stripTagMarks(text) !== expected) mismatches.push(JSON.stringify(text));
		}
		expect(mismatches.slice(0, 10)).toEqual([]);
		// non-vacuity: the fuzz really produces marks (measured ≈ 18% of runs)
		expect(stripped).toBeGreaterThan(1000);
	});
	test('label edges against the oracle: 22-char cap, payload after a capped label, dash inside payload', () => {
		for (const text of [
			`[index-a-1-${'x'.repeat(22)}]`,
			`[index-a-1-${'x'.repeat(23)}]`,
			`[index-a-1-${'x'.repeat(22)}-data:{}:data]`,
			'[index-a-1-data:x-y:data]',
			'[index-a-1-data:x:data]',
			'[index-a-1-data:data]',
			'[index-a-1--data:z:data]',
			'[person-a--data:p:data]',
			'[person-a-1]',
			'[person-a-1-data:p:data]',
			`[person-a-1-data:${'x'.repeat(30)}:data]`,
			`[index-a-1-data:${'x'.repeat(30)}:data]`,
			'[svg-a-1-data:\n{"a":1}\n:data] tail :data]',
			'[index-a-1-data: open [index-b-2] :data]',
			// the closer search starts AFTER `-data:` (its `:` is not a closer's)
			'[index-a-1-ab-data:data]',
			`[index-a-1-${'x'.repeat(22)}-data:data]`,
			'[index-a-1-data::data]',
			// the id is at most 6 digits (person: 0..6)
			'[index-a-123456]',
			'[index-a-1234567]',
			'[person-a-123456-x]',
			'[person-a-1234567-x]',
			'[TC_123:01:02_TC]',
			'[TC_00:01:02.1234_TC]',
		]) {
			expect(stripTagMarks(text)).toBe(text.replace(C43_TAG_MARK, ''));
		}
	});
	// The regex has no `u` flag: `[^-\]]` is ONE UTF-16 code unit (a lone
	// surrogate, `\r`, `\n` included) — the label cap counts units, not code points.
	const UNICODE_FRAGMENTS = [
		...FRAGMENTS,
		'😀',
		'\ud83d',
		'\ude00',
		'é',
		'é',
		'\r',
		'\r\n',
		'TC_',
		'_TC',
		'.',
		'.123',
		'00:01:02',
		'0',
		'[TC_00:01:02',
		'[TC_1:2:3.4567_TC]',
		'[/index-z-999999',
		'[geo-n-2-',
		']]',
		'x'.repeat(21),
		'x'.repeat(22),
		'-data:[index-a-2]:data]',
		'[person-a-1-data:',
		'[index-a-1-data:',
		'[index-a-1-😀',
		'[person-a--\ude00',
		'[TC_00:01:02_TC]',
	];
	test('5 000 seeded LONG texts (unicode, TC pieces, overlapping/adjacent marks): same output as the regex', () => {
		let seed = 0xc43;
		const next = (bound: number): number => {
			seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
			return (seed >>> 8) % bound;
		};
		const mismatches: string[] = [];
		const seen = { stripped: 0, surrogate: 0, payload: 0, person: 0, tc: 0 };
		for (let run = 0; run < 5_000; run++) {
			const parts: string[] = [];
			const count = 1 + next(30);
			for (let part = 0; part < count; part++)
				parts.push(UNICODE_FRAGMENTS[next(UNICODE_FRAGMENTS.length)] as string);
			const text = parts.join('');
			const expected = text.replace(C43_TAG_MARK, '');
			if (expected !== text) {
				seen.stripped++;
				const removed = text.match(C43_TAG_MARK) ?? [];
				if (removed.some((mark) => /[\ud800-\udfff]/.test(mark))) seen.surrogate++;
				if (removed.some((mark) => mark.includes('-data:'))) seen.payload++;
				if (removed.some((mark) => mark.startsWith('[person'))) seen.person++;
				if (removed.some((mark) => mark.startsWith('[TC_'))) seen.tc++;
			}
			if (stripTagMarks(text) !== expected) mismatches.push(JSON.stringify(text));
		}
		expect(mismatches.slice(0, 10)).toEqual([]);
		// non-vacuity: every edge class is really exercised by a stripped mark
		expect(seen.stripped).toBeGreaterThan(1000);
		// measured: stripped 2496, surrogate 585, payload 827, person 824, tc 903
		for (const count of [seen.surrogate, seen.payload, seen.person, seen.tc])
			expect(count).toBeGreaterThan(100);
	});
	test('astral label cap edges: the cap counts UTF-16 units, as the regex', () => {
		const cases: Array<[string, boolean]> = [
			[`[index-a-1-${'😀'.repeat(11)}]`, true], // 22 units
			[`[index-a-1-${'😀'.repeat(11)}x]`, false], // 23 units
			[`[index-a-1-${'x'.repeat(21)}😀]`, false], // 23 units, cap splits the pair
			[`[index-a-1-${'x'.repeat(21)}\ud83d]`, true], // 22 units, lone surrogate
			[`[person-a--${'😀'.repeat(12)}]`, false],
			[`[person-a--${'😀'.repeat(11)}-data:{}:data]`, true],
		];
		for (const [text, stripsAll] of cases) {
			const expected = text.replace(C43_TAG_MARK, '');
			expect(expected === '').toBe(stripsAll);
			expect(stripTagMarks(text)).toBe(expected);
		}
	});
	test('2 MB of unterminated payload openers cleans in well under a second (regex: minutes)', () => {
		const hostile = '[index-a-1-data:'.repeat(131_072); // 2 MiB
		const started = performance.now();
		expect(cleanTextValue(hostile)).toBe(hostile);
		const terminatedAtEnd = `${hostile}:data]`;
		expect(stripTagMarks(terminatedAtEnd)).toBe('');
		const person = '[person-a-1-data:'.repeat(131_072);
		expect(stripTagMarks(person)).toBe(person);
		const closerless = '[index-a-1-data::data'.repeat(100_000);
		expect(stripTagMarks(closerless)).toBe(closerless);
		const labelled = `${'[index-a-1-'.repeat(200_000)}${':data'.repeat(100_000)}`;
		expect(stripTagMarks(labelled)).toBe(labelled);
		expect(performance.now() - started).toBeLessThan(1000);
	});
});

describe('cleanupInertJson — a json export cell the cleanup cannot rewrite (T1-39 review)', () => {
	// every rule of the cleanup, inside JSON strings (and a backslash before a
	// `/`, which must stay one escaped backslash + one escaped slash)
	const ITEMS: unknown[] = [
		{ html: '<p>a</p><p>b</p>' },
		{ q: 'say &quot;hi&quot; &amp; &lt;x&gt; &amp;lt;' },
		{ tail: 'x</p>', lead: '<p>y' },
		'<p>only</p>',
		{ path: 'C:\\dir\\/x', url: 'https://example.org/a/b' },
		[{ type: 'Feature', properties: { popup: '<p>x</p><p>y &quot;z&quot;</p>' } }],
	];
	test('the plain encoding IS rewritten by the cleanup (the defect, non-vacuity)', () => {
		const plain = JSON.stringify(ITEMS[0]);
		expect(cleanTextValue(plain)).not.toBe(plain);
		expect(() => JSON.parse(cleanTextValue(JSON.stringify(ITEMS[1])))).toThrow();
	});
	for (const item of ITEMS) {
		test(`inert + lossless: ${JSON.stringify(item).slice(0, 40)}`, () => {
			const cell = cleanupInertJson(item);
			expect(cell).not.toContain('</');
			expect(cell).not.toContain('&');
			expect(cleanTextValue(cell)).toBe(cell);
			expect(JSON.parse(cell)).toEqual(item);
		});
	}
	test('joined beside cleaned text atoms (the tabulator cleans the JOIN)', () => {
		const cell = `<p>t &amp; u</p>, ${cleanupInertJson(ITEMS[0])}`;
		expect(cleanTextValue(cell)).toBe(`t & u</p>, ${cleanupInertJson(ITEMS[0])}`);
	});
});

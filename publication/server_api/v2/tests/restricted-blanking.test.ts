/**
 * RESTRICTED_TERMS, the blanking of ONE text (src/restricted/blank.ts): what a restricted passage
 * becomes, that everything around it — offsets, time codes, pages, other passages — still reads as
 * before, and that a text whose marks do not pair hides more, never less.
 */
import { describe, expect, test } from 'bun:test';
import { blankPassages } from '../src/restricted/blank';
import { tagPassage } from '../src/services/av-indexation.service';
import { extractFragments, pageAtPosition } from '../src/utils/fragments';
import { buildTimeline, fragmentWindow } from '../src/utils/timecode';

const SECRET = 'zarzamora';
const only =
	(...tags: number[]) =>
	(tagId: number) =>
		tags.includes(tagId);

/** Blank tag 7 (or `tags`), and prove the length kept and the secret gone. */
function hidden(text: string, ...tags: number[]): string {
	const out = blankPassages(text, only(...(tags.length === 0 ? [7] : tags)));
	expect(out.length).toBe(text.length);
	expect(out).not.toContain(SECRET);
	return out;
}

describe('a restricted passage', () => {
	test('is replaced character for character; the text around it is untouched', () => {
		const out = hidden(`antes [index-n-7]la ${SECRET} azul[/index-n-7] después`);
		expect(out).toBe(`antes [index-n-7] *** ${' '.repeat(12)}[/index-n-7] después`);
	});

	test('a text without a restricted tag is the same string', () => {
		const text = 'a [index-n-17]b[/index-n-17] [index-n-70]c[/index-n-70]';
		expect(blankPassages(text, only(7))).toBe(text);
	});

	test('time codes and pages inside it stay, so what follows keeps its moment and its page', () => {
		const text = `[TC_00:00:00.000_TC] uno [index-n-7]${SECRET} [TC_00:00:10.000_TC][page-n-3] ${SECRET}[/index-n-7] dos [index-n-8]tres[/index-n-8][TC_00:00:20.000_TC]`;
		const out = hidden(text);
		expect(out).toContain('[TC_00:00:10.000_TC][page-n-3]');
		expect(pageAtPosition(out, out.indexOf('dos'))).toBe(3);
		expect(tagPassage(out, 8)).toEqual(tagPassage(text, 8));
	});

	test('several stretches of one tag, and every state letter, are all blanked', () => {
		hidden(
			`[index-n-7]${SECRET}[/index-n-7] y [index-r-7]${SECRET}[/index-r-7] y [index-d-7]${SECRET}[/index-d-7]`,
		);
	});

	test('its label and data are blanked, and those of the marks it holds', () => {
		const label = `-${SECRET}-data::data`;
		const out = hidden(
			`[index-n-7${label}]x[index-n-9${label}]y[/index-n-9${label}][note-n-1-${SECRET}-data:${SECRET}:data][person-a-1-${SECRET}-data::data][/index-n-7${label}]z`,
		);
		expect(tagPassage(out, 9)).not.toBeNull();
	});

	test('markup stays balanced and loses its attributes; an unknown tag is words', () => {
		const out = hidden(
			`<p>a [index-n-7]<b title="${SECRET}">${SECRET}</b></p><p><${SECRET} x="1">${SECRET}[/index-n-7] b</p>`,
		);
		expect(out).toMatch(/^<p>a \[index-n-7\]<b +>.*<\/b><\/p><p>.*\[\/index-n-7\] b<\/p>$/);
	});
});

describe('passages that cross', () => {
	test('nested: a restricted one inside a public one leaves the rest of the public one', () => {
		const out = hidden(`[index-n-1]uno [index-n-7]${SECRET}[/index-n-7] dos[/index-n-1]`);
		expect(tagPassage(out, 1)?.text).toBe('uno *** dos');
	});

	test('a public one inside a restricted one is blanked, its marks still found', () => {
		const out = hidden(`[index-n-7]a [index-n-1]${SECRET}[/index-n-1] b[/index-n-7]`);
		expect(tagPassage(out, 1)?.text).toBe('***');
	});

	test('overlapping: only the shared stretch of the public one is blanked', () => {
		const out = hidden(`[index-n-7]uno [index-n-1]${SECRET}[/index-n-7] dos[/index-n-1] tres`);
		expect(tagPassage(out, 1)?.text).toBe('*** dos');
		expect(out.endsWith('tres')).toBe(true);
	});

	test('two restricted ones overlapping are one', () => {
		hidden(`[index-n-7]a [index-n-8]${SECRET}[/index-n-7] ${SECRET}[/index-n-8] z`, 7, 8);
	});
});

describe('marks that do not pair hide more, never less', () => {
	test('no closing mark: to the end of the text', () => {
		expect(hidden(`uno [index-n-7]${SECRET} dos ${SECRET}`)).toStartWith('uno [index-n-7] *** ');
	});

	test('no opening mark: from the start, or from the last closing one', () => {
		hidden(`${SECRET} [/index-n-7] dos`);
		hidden(`[index-n-7]a[/index-n-7] ${SECRET} [/index-n-7] dos`);
	});

	test('a tag opened twice hides from the first', () => {
		hidden(`[index-n-7]a [index-n-7]${SECRET}[/index-n-7] dos`);
	});
});

describe('marks stored in another spelling', () => {
	const spellings: [string, string, string][] = [
		['character references', '&#91;index-n-7&#93;', '&#91;/index-n-7&#93;'],
		['hexadecimal references', '&#x5B;index-n-7&#x5D;', '&#x5b;&#x2F;index-n-7&#x5d;'],
		['named references', '&lbrack;index-n-7&rbrack;', '&lsqb;&sol;index-n-7&rsqb;'],
		['twice encoded', '&amp;#91;index-n-7&amp;#93;', '&amp;#91;/index-n-7&amp;#93;'],
		['a JSON slash', '[index-n-7]', '[\\/index-n-7]'],
		['a label over the grammar', `[index-n-7-${'x'.repeat(60)}]`, `[/index-n-7-${'x'.repeat(60)}]`],
		['data over the grammar', `[index-n-7--data:${'y'.repeat(9000)}:data]`, '[/index-n-7]'],
		['a zero-padded number', '[index-n-007]', '[/index-n-007]'],
		['capitals', '[INDEX-N-7]', '[/INDEX-N-7]'],
	];
	for (const [name, open, close] of spellings) {
		test(name, () => {
			const out = hidden(`antes ${open}${SECRET}${close} después`);
			expect(out).toStartWith('antes ');
			expect(out).toEndWith(' después');
		});
	}
});

test('the words of a closing mark outside the grammar go too', () => {
	const long = 'x'.repeat(5000);
	hidden(`[index-n-7]a[/index-n-7-${SECRET}${long}] fin`);
	hidden(`&#91;index-n-7&#93;a&#91;/index-n-7-${SECRET}&#93; fin`);
	hidden(`[index-n-7]a[/index-n-7-l-data:[1] ${SECRET}${long}:data] fin`);
	hidden(`[index-n-7]a[/index-n-7-l-data: ${SECRET}`);
});

describe('an excerpt cut from a blanked text', () => {
	test('a hidden word is not found; one beside the passage is, without the passage', () => {
		const out = hidden(`la guerra [index-n-7]${SECRET} y ${SECRET}[/index-n-7] y la paz`);
		expect(extractFragments(out, SECRET, 40, 3)).toEqual([]);
		const [fragment] = extractFragments(out, 'guerra', 60, 3);
		expect(fragment?.text).toContain('<mark>guerra</mark>');
		expect(fragment?.text).not.toContain(SECRET);
	});
});

describe('the time codes of the public words', () => {
	const words = 'una palabra dicha '.repeat(10);
	const open = 'casa mesa silla '.repeat(12);
	const long = (n: number) => 'z'.repeat(n);
	const passages: [string, string][] = [
		['words', words],
		['entities', '&eacute;'.repeat(180)],
		['one entity', '&lt;'],
		['a note with its data', `${words}[note-n-1-lbl-data:${long(2000)}:data]`],
		['a note alone', `[note-n-1-lbl-data:${long(30)}:data]`],
		[
			'another passage, with label and data',
			`${words}[index-n-9-abc-data:${long(1000)}:data]q[/index-n-9-abc-data:${long(4096)}:data]`,
		],
		[
			'an index mark with a short label',
			'[index-n-9-a]q[/index-n-9-abcdefghi] [index-n-9--data::data]',
		],
		['a tag with attributes', `${words}<span class="${long(500)}">a</span>`],
		['the longest tags', `<span ${long(1020)}><zzz ${long(1020)}>a`],
		['an unknown short tag', '<z>'],
		['an unknown short tag of four', '<zz>'],
		['short entities', 'a&#9; &lt;'],
		['a line break', 'a<br class="z"/>b'],
		['pairs outside the BMP', 'a😀'],
		['many of them', '😀😀😀😀😀😀😀'],
		[
			'time codes inside',
			`${words}&aacute;[TC_00:00:50.000_TC]&aacute;&aacute;[note-n-1] ${words}`,
		],
	];
	for (const [name, passage] of passages) {
		test(`do not move when the passage holds ${name}`, () => {
			// Ten seconds a stretch, so one character out of place moves a window.
			const text = `[TC_00:00:00.000_TC] ${open}[index-n-7]${passage}[/index-n-7] ${open} PUBLIC ${open}[TC_01:40:00.000_TC]${open} LATER [TC_02:00:00.000_TC]`;
			const blanked = blankPassages(text, only(7));
			expect(blanked.length).toBe(text.length);
			for (const word of ['PUBLIC', 'LATER']) {
				const at = text.indexOf(word);
				const window = (of: string) => fragmentWindow(buildTimeline(of), at, at + word.length);
				expect(window(blanked), word).toEqual(window(text));
			}
			// Nothing of the passage but its marks, time codes and the names of its rich text tags.
			expect(blanked).not.toMatch(/palabra|zz|acute|lt;|note|😀/);
			// Well formed where the passage was: no tag of nothing left open, no entity XML does not know.
			if (/<(?!span|br)/.test(passage)) return;
			expect(blanked).not.toMatch(/<\/(?!span)|&(?!#\d+;)/);
			expect(blanked).not.toMatch(/<(?!\/?span)[^>]*[^/]>/);
		});
	}
});

test('the shapes of two passages of the same speech and length are told apart by nothing', () => {
	const pad = (text: string) => blankPassages(`a [index-n-7]${text}[/index-n-7] b`, only(7));
	// Seven units of markup and twelve of speech, wherever the markup stands and whatever it is.
	expect(pad('&aacute;una palabra')).toBe(pad('una palabr&aacute;a'));
});

test('a hostile text is read in linear time', () => {
	const started = performance.now();
	blankPassages(`[index-n-7]${'[index-n-7'.repeat(100_000)}`, only(7));
	blankPassages(`${'&amp;'.repeat(100_000)}[index-n-7]${'<a '.repeat(100_000)}`, only(7));
	blankPassages(`[index-n-7]${'[index-n-8--data:'.repeat(60_000)}`, only(7));
	// Closing marks outside the grammar, each searching its own end.
	blankPassages('[/index-n-7 '.repeat(100_000), only(7));
	blankPassages('&#91;/index-n-7-a-data:x&#93; '.repeat(40_000), only(7));
	blankPassages('[/index-n-7-_ata:'.repeat(60_000), only(7));
	expect(performance.now() - started).toBeLessThan(3000);
}, 30_000);

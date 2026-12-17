import { describe, expect, test } from 'bun:test';
import { config } from '../src/config';
import { tagPassage } from '../src/services/av-indexation.service';
import { extractFragments } from '../src/utils/fragments';
import {
	buildTimeline,
	fragmentWindow,
	mediaUrl,
	mediaWindowUrl,
	posterframeUrl,
	stripMarkup,
	subtitlesWindowUrl,
	tcMarkTable,
	timecodeAt,
} from '../src/utils/timecode';

// TODO-105 / WC-2026-12-07-publication-api-v2-timecode-estimate. The real Dédalo grammar is
// point marks `[TC_HH:MM:SS.mmm_TC]`; positions between marks are interpolated over SPOKEN
// characters (marks, HTML, entities excluded).

const tc = (seconds: number) => {
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = (seconds % 60).toFixed(3).padStart(6, '0');
	return `[TC_${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${s}_TC]`;
};

describe('tcMarkTable', () => {
	test('reads the real point-mark grammar, milliseconds kept', () => {
		const text = `${tc(0)} a ${tc(3714.569)} b`;
		const marks = tcMarkTable(text);
		expect(marks.count).toBe(2);
		expect([...marks.seconds.subarray(0, marks.count)]).toEqual([0, 3714.569]);
		expect([...marks.start.subarray(0, marks.count)]).toEqual([0, text.lastIndexOf('[TC_')]);
		expect(marks.end[1]).toBe(text.lastIndexOf('_TC]') + 4);
	});

	test('ignores the invented [tc-in-out] span grammar', () => {
		expect(tcMarkTable('[tc-0-10] hello').count).toBe(0);
		expect(tcMarkTable(`[tc-0-10] ${tc(1)}`).count).toBe(1); // floor: a real mark beside it IS read
	});
});

describe('spoken characters', () => {
	// 10 spoken chars between 0 s and 10 s → 1 s per spoken char; markup inside counts 0.
	const window = (inner: string) => {
		const text = `${tc(0)}${inner}${tc(10)}`;
		return timecodeAt(buildTimeline(text), text.indexOf('|'));
	};

	test('marks, HTML tags take no speaking time; an entity is one character', () => {
		// before '|': a b c & d = 5 spoken; after: 5 x → 10 total
		expect(window('<p>ab[index-n-3-label-data::data]c&amp;d|</p>[/index-n-3]xxxx')).toBeCloseTo(
			5,
			6,
		);
	});

	test('counts code points, not UTF-16 units', () => {
		expect(window('𐌰𐌱|xxxxxxx')).toBeCloseTo(2, 6);
	});

	test('a payload holding "]" is still one mark (ends at the first ":data]")', () => {
		expect(stripMarkup('a [draw-n-5-D-data:{"paper":[1,2]}:data] b')).toBe('a  b');
		expect(window('aaaaa[draw-n-5-D-data:{"paper":[1,2]}:data]|bbbb')).toBeCloseTo(5, 6);
	});

	test('a position inside a long mark is moved to the mark: estimates stay monotonic', () => {
		const tag = `[index-n-1-label-data:${'z'.repeat(3000)}:data]`;
		const text = `${tc(0)}${'x'.repeat(10)}${tag}${'x'.repeat(10)}${tc(20)}`;
		const timeline = buildTimeline(text);
		const tagStart = text.indexOf('[index');
		expect(timecodeAt(timeline, tagStart + 2900)).toBeCloseTo(10, 6);
		expect(timecodeAt(timeline, tagStart + tag.length)).toBeCloseTo(10, 6);
		// inside an HTML tag too
		const html = `${tc(0)}xxxxx<span class="${'c'.repeat(900)}">xxxxx${tc(10)}`;
		expect(timecodeAt(buildTimeline(html), html.indexOf('c') + 400)).toBeCloseTo(5, 6);
	});
});

describe('timecodeAt', () => {
	// 100 spoken chars between 10 s and 20 s → 0.1 s per char.
	const speech = 'x'.repeat(100);
	const text = `${tc(10)}${speech}${tc(20)}${speech}${tc(40)}`;
	const timeline = buildTimeline(text);
	const at = (offsetInSecondStretch: number) => tc(10).length + offsetInSecondStretch;

	test('exact at a mark', () => {
		expect(timecodeAt(timeline, 0)).toBe(10);
		expect(timecodeAt(timeline, text.indexOf('[TC_00:00:20'))).toBe(20);
	});

	test('interpolates linearly between marks', () => {
		expect(timecodeAt(timeline, at(50))).toBeCloseTo(15, 6);
		// Second stretch: 100 chars over 20 s → 0.2 s per char.
		const secondStart = text.indexOf('[TC_00:00:20') + tc(20).length;
		expect(timecodeAt(timeline, secondStart + 25)).toBeCloseTo(25, 6);
	});

	test('index marks and HTML inside a stretch take no speaking time', () => {
		const noisy = `${tc(10)}${'x'.repeat(50)}<p>[index-n-1-a long label-data:{"x":1}:data]${'x'.repeat(50)}${tc(20)}`;
		const t = buildTimeline(noisy);
		expect(timecodeAt(t, noisy.indexOf('[index-n-1'))).toBeCloseTo(15, 6);
	});

	test('no 55-character snap: a position 30 chars after a mark is not the mark', () => {
		expect(timecodeAt(timeline, at(30))).toBeCloseTo(13, 6);
	});

	test('after the last mark: the record rate extrapolates', () => {
		const tail = `${text}${'x'.repeat(10)}`;
		// Record rate: 30 s over 200 chars = 0.15 s/char → 40 + 1.5.
		expect(timecodeAt(buildTimeline(tail), tail.length)).toBeCloseTo(41.5, 6);
	});

	test('before the first mark: extrapolates backwards, never below 0', () => {
		const lead = `${'x'.repeat(20)}${tc(10)}${speech}${tc(20)}`;
		expect(timecodeAt(buildTimeline(lead), 0)).toBeCloseTo(8, 6);
		const longLead = `${'x'.repeat(500)}${tc(10)}${speech}${tc(20)}`;
		expect(timecodeAt(buildTimeline(longLead), 0)).toBe(0);
	});

	test('a stretch whose marks do not advance stays at the earlier mark', () => {
		const back = `${tc(30)}${speech}${tc(20)}`;
		expect(timecodeAt(buildTimeline(back), tc(30).length + 50)).toBe(30);
	});

	test('null when the text has no timecode at all', () => {
		expect(timecodeAt(buildTimeline('plain text'), 3)).toBeNull();
	});
});

describe('fragmentWindow', () => {
	const speech = 'x'.repeat(100);
	const text = `${tc(10)}${speech}${tc(20)}`;
	const timeline = buildTimeline(text);
	const base = tc(10).length;

	test('widens outward to whole seconds', () => {
		// 12.3 s → 12, 14.7 s → 15
		expect(fragmentWindow(timeline, base + 23, base + 47)).toEqual({ tcIn: 12, tcOut: 15 });
	});

	test('both 0 without marks', () => {
		expect(fragmentWindow(buildTimeline('no marks'), 0, 5)).toEqual({ tcIn: 0, tcOut: 0 });
	});

	test('after the only mark the end is unplaceable: tc_out 0 (play on), even for a fractional mark', () => {
		const fractional = `${tc(10.5)}${speech}`;
		expect(
			fragmentWindow(buildTimeline(fractional), tc(10.5).length + 10, tc(10.5).length + 90),
		).toEqual({
			tcIn: 10,
			tcOut: 0,
		});
	});

	test('an excerpt crossing the only mark is not cut at the mark', () => {
		const crossing = `${'x'.repeat(200)}${tc(300)}${'x'.repeat(500)}`;
		expect(fragmentWindow(buildTimeline(crossing), 0, 600)).toEqual({ tcIn: 0, tcOut: 0 });
	});

	test('tc_out 0 (play on) when the end cannot be placed after the start', () => {
		const single = `${tc(10)}${speech}`;
		expect(fragmentWindow(buildTimeline(single), base + 10, base + 90)).toEqual({
			tcIn: 10,
			tcOut: 0,
		});
	});
});

describe('free-search excerpt → media window', () => {
	test('the window covers the excerpt shown, not the whole stretch', () => {
		const before = 'a'.repeat(200);
		const after = 'b'.repeat(196);
		const text = `${tc(100)}${before}guerra${after}${tc(140)}`; // 402 spoken chars, 40 s
		const [fragment] = extractFragments(text, 'guerra', 40, 1);
		const { tcIn, tcOut } = fragmentWindow(buildTimeline(text), fragment.start, fragment.end);
		// Excerpt: 20 chars each side of the hit → spoken chars 180..226 → 117.9 s .. 122.5 s.
		expect(tcIn).toBe(117);
		expect(tcOut).toBe(123);
	});

	test('mediaWindowUrl builds the clip URL, empty without a video', () => {
		expect(mediaWindowUrl('av/v.mp4', 12, 15)).toBe(
			`${config.MEDIA_BASE_URL}/av/v.mp4?vbegin=12&vend=15`,
		);
		expect(mediaWindowUrl(undefined, 12, 15)).toBe('');
		// Whole seconds, widened outward (v1).
		expect(mediaWindowUrl('/m/v.mp4', 3714.569, 3751.95)).toBe('/m/v.mp4?vbegin=3714&vend=3752');
	});
});

// TODO-108: one rule for every media URL — a stored path as is, a bare file name under MEDIA_BASE_URL.
describe('media URLs', () => {
	test('a stored absolute path or URL is used as is; only a bare file name gets MEDIA_BASE_URL', () => {
		expect(mediaUrl('/dedalo/media/av/404/x.mp4')).toBe('/dedalo/media/av/404/x.mp4');
		expect(mediaUrl('https://cdn.example/av/x.mp4')).toBe('https://cdn.example/av/x.mp4');
		expect(mediaUrl('x.mp4')).toBe(`${config.MEDIA_BASE_URL}/x.mp4`);
		expect(mediaUrl(null)).toBe('');
	});

	test('the posterframe is derived from the video: quality folder → posterframe, extension → .jpg (v1)', () => {
		expect(posterframeUrl('/dedalo/media/av/404/rsc35_rsc167_59.mp4')).toBe(
			'/dedalo/media/av/posterframe/rsc35_rsc167_59.jpg',
		);
		expect(posterframeUrl('https://h/m/av/1080/a.b.mov')).toBe(
			'https://h/m/av/posterframe/a.b.jpg',
		);
		// a bucket subfolder after the quality folder stays (engine media grammar: quality + additional_path)
		expect(posterframeUrl('/dedalo/media/av/404/0/x.mp4')).toBe(
			'/dedalo/media/av/posterframe/0/x.jpg',
		);
		// no quality folder to swap: never invent a path nor rewrite a host
		expect(posterframeUrl('https://cdn.example.org/x.mp4')).toBe('');
		expect(posterframeUrl('https://av/404/x.mp4')).toBe('');
		expect(posterframeUrl('v.mp4')).toBe('');
		expect(posterframeUrl('')).toBe('');
	});

	test('the stored subtitles URL gets the window with v1 keys, zero values omitted', () => {
		const stored = '/dedalo/publication/server_api/v1/subtitles/?section_id=59&lang=lg-cat';
		expect(subtitlesWindowUrl(stored, 10, 20)).toBe(`${stored}&tc_in=10&tc_out=20`);
		expect(subtitlesWindowUrl(stored, 0, 20)).toBe(`${stored}&tc_out=20`);
		expect(subtitlesWindowUrl(stored, 0, 0)).toBe(stored);
		expect(subtitlesWindowUrl('/subs/x.vtt', 5, 0)).toBe('/subs/x.vtt?tc_in=5');
		expect(subtitlesWindowUrl(undefined, 5, 9)).toBe('');
	});
});

describe('tag passage (v1 build_fragment)', () => {
	const text = `${tc(0)} lead ${tc(56)} pre [index-n-52-label in 52-data::data]the tagged words[/index-n-52-label in 52-data::data] after ${tc(90)} rest [index-n-5-x-data::data]five[/index-n-5-x-data::data]`;

	test('the text between the index marks, the window from the TC marks around them', () => {
		expect(tagPassage(text, 52)).toEqual({ text: 'the tagged words', tcIn: 56, tcOut: 90 });
	});

	test('tag 5 is not tag 52; past the last TC the out is 0 (play on)', () => {
		expect(tagPassage(text, 5)).toEqual({ text: 'five', tcIn: 90, tcOut: 0 });
		expect(tagPassage(text, 2)).toBeNull();
		expect(tagPassage('[index-n-7-a-data::data] no out', 7)).toBeNull();
	});
});

describe('cost', () => {
	test('a request of 100 windows over a 10 MB stretch is one markup pass, not 100', () => {
		const big = `${tc(0)}${'lorem ipsum dolor sit amet '.repeat(400_000)}${tc(7200)}`;
		const started = performance.now();
		const timeline = buildTimeline(big);
		for (let k = 0; k < 100; k++) fragmentWindow(timeline, 1000 + k * 5000, 1300 + k * 5000);
		expect(performance.now() - started).toBeLessThan(2000);
	});
});

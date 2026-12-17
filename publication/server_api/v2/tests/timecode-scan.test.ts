/**
 * RCY-269 — every whole-transcription mark scan is LINEAR in the text.
 *
 * DEDALO_MARK_PATTERN bounds a `-data:` payload per OPENER ({0,4096}), so a published text
 * flooded with unterminated openers (`[index-a-1-data:`…) cost 4096 regex steps per opener:
 * ~200 ms per megabyte, on every anonymous AV request (buildTimeline, stripMarkup, the
 * indexation fragment's tag search). The scans now match on markScanText, which neutralises
 * the openers that can never terminate. Two outcomes are gated:
 *   - EQUIVALENCE: on a randomized corpus of mark soup (terminated and unterminated payloads,
 *     both letter cases, overlapping `-data:data]`, payloads past 4096) every scan answers
 *     exactly what the bare regex answers on the original text;
 *   - COST: a 4 MB opener flood costs what 4 MB of plain text costs, within a constant —
 *     measured as a ratio on the same machine, never a wall-clock bound.
 */
import { describe, expect, test } from 'bun:test';
import {
	DEDALO_MARK_PATTERN,
	HTML_ENTITY_PATTERN,
	HTML_TAG_PATTERN,
	MARK_DATA_MAX_CHARS,
} from '../src/constants';
import {
	__observeMarkScan,
	buildTimeline,
	firstMarkMatch,
	MAX_MARKUP_UNITS,
	markScanText,
	spokenAt,
	stripMarkup,
} from '../src/utils/timecode';

const MARKUP_SOURCE = `(${DEDALO_MARK_PATTERN.source})|(${HTML_TAG_PATTERN.source})|(${HTML_ENTITY_PATTERN.source})`;

const TOKENS = [
	'[index-a-1-data:',
	'[index-a-1-DATA:',
	':data]',
	':DATA]',
	'-data:',
	'-data:data]',
	'[/index-n-2]',
	'[index-n-2-label]',
	'[TC_00:00:01.000_TC]',
	'[TC_00:01:02.500_TC]',
	'[draw-n-1-data:{"a":[1,2]}:data]',
	'[geo-n-3-place-data:',
	'[person-a-12-Ana-data:x:data]',
	'<b>',
	'</i>',
	'&amp;',
	']',
	'[',
	'hola que tal ',
	'é',
	'😀',
	'x'.repeat(MARK_DATA_MAX_CHARS - 3),
	'y'.repeat(MARK_DATA_MAX_CHARS + 10),
];

/** A deterministic PRNG (mulberry32): the corpus is the same on every run. */
function prng(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const random = prng(269);
const corpus = Array.from({ length: 400 }, () =>
	Array.from(
		{ length: 1 + Math.floor(random() * 40) },
		() => TOKENS[Math.floor(random() * TOKENS.length)],
	).join(''),
);

const spansOf = (text: string, source: string, flags: string) =>
	[...text.matchAll(new RegExp(source, flags))].map((match) => [match.index, match[0].length]);

describe('RCY-269: the linear scan answers exactly what the bare regex answers', () => {
	test('markScanText keeps the length and every match of the mark regex (both flag sets)', () => {
		for (const text of corpus) {
			for (const flags of ['g', 'gi']) {
				const scan = markScanText(text, flags === 'gi');
				expect(scan.length).toBe(text.length);
				expect(spansOf(scan, DEDALO_MARK_PATTERN.source, flags)).toEqual(
					spansOf(text, DEDALO_MARK_PATTERN.source, flags),
				);
			}
			expect(spansOf(markScanText(text, true), MARKUP_SOURCE, 'gi')).toEqual(
				spansOf(text, MARKUP_SOURCE, 'gi'),
			);
		}
	});

	test('stripMarkup equals the two bare replaces', () => {
		for (const text of corpus) {
			const bare = text
				.replace(new RegExp(DEDALO_MARK_PATTERN.source, 'g'), '')
				.replace(new RegExp(HTML_TAG_PATTERN.source, 'gi'), '');
			expect(stripMarkup(text)).toBe(bare);
		}
	});

	test('the timeline counts exactly the speech the bare markup regex leaves (RCZ-193: no span list kept)', () => {
		// The reference: spoken characters before a position, from the bare regex's spans on the
		// original text — a position inside a span counts up to the span's start.
		const referenceSpokenAt = (text: string, position: number) => {
			let count = 0;
			let cursor = 0;
			for (const match of text.matchAll(new RegExp(MARKUP_SOURCE, 'gi'))) {
				if (match.index >= position) break;
				const end = match.index + match[0].length;
				count += [...text.slice(cursor, match.index)].length;
				if (end > position) return count;
				if (match[3] !== undefined) count += 1;
				cursor = end;
			}
			return count + [...text.slice(cursor, position)].length;
		};
		let probed = 0;
		for (const text of corpus) {
			const withMark = `[TC_00:00:00.000_TC]${text}`;
			const timeline = buildTimeline(withMark);
			const positions = new Set<number>([0, withMark.length]);
			for (const match of withMark.matchAll(new RegExp(MARKUP_SOURCE, 'gi'))) {
				for (const at of [match.index, match.index + 1, match.index + match[0].length])
					positions.add(at);
			}
			for (let at = 0; at < withMark.length; at += 997) positions.add(at);
			for (const at of positions) {
				if (at > withMark.length) continue;
				// A position inside a surrogate pair is no boundary the reference can count to.
				const code = withMark.charCodeAt(at);
				if (code >= 0xdc00 && code <= 0xdfff) continue;
				expect(spokenAt(timeline, at)).toBe(referenceSpokenAt(withMark, at));
				probed++;
			}
		}
		expect(probed).toBeGreaterThan(10_000);
	});

	test('MAX_MARKUP_UNITS holds the longest span each alternative can match', () => {
		const longest = [
			`[reference-z-999999-${'l'.repeat(22)}-data:${'p'.repeat(MARK_DATA_MAX_CHARS)}:data]`,
			`[person-z-999999-${'l'.repeat(22)}-data:${'p'.repeat(MARK_DATA_MAX_CHARS)}:data]`,
			`[/reference-z-999999-${'l'.repeat(22)}-data:${'p'.repeat(MARK_DATA_MAX_CHARS)}:data]`,
			`<a${'x'.repeat(1024)}>`,
			`&#x${'f'.repeat(8)};`,
			`&a${'b'.repeat(31)};`,
		];
		for (const span of longest) {
			const match = new RegExp(MARKUP_SOURCE, 'gi').exec(span);
			expect(match?.[0]).toBe(span); // each IS one whole span…
			expect(span.length).toBeLessThanOrEqual(MAX_MARKUP_UNITS); // …that the bound covers
		}
		// Floor: one unit more of payload is no longer a mark (the {0,4096} bound the constant follows).
		const over = `[reference-z-1-data:${'p'.repeat(MARK_DATA_MAX_CHARS + 1)}:data]`;
		expect(new RegExp(MARKUP_SOURCE, 'gi').exec(over)?.[0]).not.toBe(over);
	});

	test('firstMarkMatch equals the bare exec', () => {
		const pattern = () => /\[index-[a-z]-1(?:-[^\-\]]{0,22})?(?:-data:[\s\S]{0,4096}?:data)?\]/;
		for (const text of corpus) {
			const bare = pattern().exec(text);
			expect(firstMarkMatch(text, pattern())).toEqual(
				bare === null ? null : { index: bare.index, length: bare[0].length },
			);
		}
	});
});

describe('RCY-269: an unterminated-opener flood leaves the mark regex nothing to backtrack on', () => {
	// WORK, not wall-clock (review 2026-12-11). The flood's cost was the regex trying all 4096
	// payload lengths at every `-data:` opener with no `:data]` in range; the gate counts those
	// openers in the text the regex is actually RUN on (seen through the seam), and that every
	// scanning door hands its regex that text — a loaded host cannot flake a count.
	const MB = 4_000_000;
	const flood = `[TC_00:00:01.000_TC]${'[index-a-1-data:'.repeat(MB / 16)}`;
	const floodOpeners = MB / 16;
	/** `-data:` openers (case-insensitive) with no `:data]` within the payload bound — linear. */
	const unterminatedOpeners = (text: string) => {
		const terminators = [...text.matchAll(/:data\]/gi)].map((match) => match.index);
		let count = 0;
		let next = 0;
		for (const opener of text.matchAll(/-data:/gi)) {
			const from = opener.index + 6;
			while (next < terminators.length && (terminators[next] as number) < from) next++;
			const terminator = terminators[next];
			if (terminator === undefined || terminator > from + MARK_DATA_MAX_CHARS) count++;
		}
		return count;
	};
	const scannedBy = (fn: (text: string) => unknown) => {
		const seen: string[] = [];
		__observeMarkScan((scanText) => seen.push(scanText));
		try {
			fn(flood);
		} finally {
			__observeMarkScan(null);
		}
		return seen;
	};

	test('the control: the raw flood IS the backtracking case', () => {
		expect(unterminatedOpeners(flood)).toBe(floodOpeners);
	});

	const doors: Array<[string, (text: string) => unknown]> = [
		['buildTimeline', buildTimeline],
		['stripMarkup', stripMarkup],
		[
			'the indexation tag search (firstMarkMatch)',
			(text) =>
				firstMarkMatch(text, /\[index-[a-z]-1(?:-[^\-\]]{0,22})?(?:-data:[\s\S]{0,4096}?:data)?\]/),
		],
	];
	for (const [name, door] of doors) {
		test(`${name}: its regex runs on a same-length text with no unterminated opener`, () => {
			const seen = scannedBy(door);
			expect(seen.length).toBeGreaterThan(0);
			for (const scanText of seen) {
				expect(scanText.length).toBe(flood.length);
				expect(unterminatedOpeners(scanText)).toBe(0);
			}
		});
	}
});

/**
 * The stem law and the engine-name parsers agree (RCY-067, RCY-210) — pure.
 *
 * RCY-210: the counter reconcile's parser (counter_reconcile.parseMediaIdentifier)
 * and the stem law's record grammar (path.stemRecord, the media-protection grammar)
 * must read every name the SAME way: a name the counter takes as record X's file is
 * one the stem law also reads as X's — else a curator stem the law accepts
 * (`…_lg-<13 chars>`) raised another section's counter after every restore.
 * Differential over a seeded name space, both directions of the lang-length edge.
 *
 * RCY-067: on the record itself the law is COMPONENT-EXACT — a stem equal to
 * another component's identifier (`<other>_<section>_<id>[_<lang>]`) is refused.
 */
import { describe, expect, test } from 'bun:test';
import { parseMediaIdentifier } from '../../src/core/media/counter_reconcile.ts';
import { mediaFileStemRefusal, stemRecord } from '../../src/core/media/path.ts';

/** Deterministic PRNG (mulberry32): the space is the same on every run. */
function prng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const LANG_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

function names(count: number): string[] {
	const next = prng(0x5eed);
	const pick = (n: number) => Math.floor(next() * n);
	const out: string[] = [];
	for (let index = 0; index < count; index += 1) {
		const langLength = pick(17); // 0 = no lang; 1..16 straddles both bounds (2, 12)
		const lang =
			langLength === 0
				? ''
				: `_lg-${Array.from({ length: langLength }, () => LANG_ALPHABET[pick(36)]).join('')}`;
		out.push(
			`test${pick(200)}_test${pick(9)}_${1 + pick(999999)}${lang}.${['jpg', 'TIF', 'mp4'][pick(3)]}`,
		);
	}
	return out;
}

describe('RCY-210 one name grammar: counter parser ⊆ stem law', () => {
	test('every name the counter reads names the SAME record for the stem law', () => {
		const disagreements: string[] = [];
		let parsed = 0;
		for (const name of names(5000)) {
			const counter = parseMediaIdentifier(name);
			if (counter === null) continue;
			parsed += 1;
			const law = stemRecord(name.slice(0, name.lastIndexOf('.')));
			if (law?.sectionTipo !== counter.sectionTipo || law?.sectionId !== counter.sectionId) {
				disagreements.push(name);
			}
		}
		expect(disagreements.slice(0, 5)).toEqual([]);
		expect(parsed).toBeGreaterThan(2000); // anti-vacuity: the space is mostly parseable
	});

	test('the lang-length edges, both sides', () => {
		expect(parseMediaIdentifier('test99_test3_7_lg-spa.jpg')).toEqual({
			sectionTipo: 'test3',
			sectionId: 7,
		});
		expect(parseMediaIdentifier('test99_test3_7_lg-abcdefghijkl.jpg')).not.toBeNull(); // 12
		expect(parseMediaIdentifier('test99_test3_7_lg-abcdefghijklm.jpg')).toBeNull(); // 13
		expect(parseMediaIdentifier('test99_test3_7_lg-a.jpg')).toBeNull(); // 1
	});
});

describe('RCY-067 the stem law is component-exact on the record', () => {
	const identity = { componentTipo: 'test99', sectionTipo: 'test3', sectionId: 5, lang: null };
	test.each([
		['test88_test3_5', true],
		['test88_test3_5_lg-spa', true],
		['test99_test3_5', false], // its own identifier
		['test99_test3_5_lg-spa', false],
		['photo_test3_5', false], // no tipo-shaped prefix: names no component
		['IMG_20230512_142233', false], // a camera default names no record
		['inv_1987_23', false],
	] as const)('%s refused: %p', (stem, refused) => {
		expect(mediaFileStemRefusal(stem, identity) !== null).toBe(refused);
	});
	test('another record is still refused naming the record', () => {
		expect(mediaFileStemRefusal('test99_test3_6', identity)).toContain('test3/6');
	});
	test('RCZ-039: an upper-case spelling names the same record (a case-insensitive volume is one file)', () => {
		expect(mediaFileStemRefusal('TEST99_TEST3_6', identity)).toContain('test3/6');
		expect(mediaFileStemRefusal('TEST88_TEST3_5', identity)).not.toBeNull();
		expect(mediaFileStemRefusal('TEST99_TEST3_5', identity)).toBeNull(); // its own identifier
	});
});

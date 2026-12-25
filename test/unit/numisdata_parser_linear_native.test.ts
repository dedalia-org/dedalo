/**
 * NUMISDATA ACQUISITION PARSERS ARE LINEAR — the G2 class in
 * tools/tool_numisdata_acquisition/server (RC deep audit 2026-11-29: RCX-007,
 * RCX-142).
 *
 * The lot parsers searched pasted (preview_html) or fetched (preview_url)
 * auction pages with unanchored regexes — `([\d.,]+)\s*([A-Z]{3})\b`,
 * `(\d+(?:[.,]\d+)?)\s*g\.?(?=…)`, the material label, the ruler/date
 * suffix… — that re-scan a digit/letter/whitespace run from each of its
 * characters: O(n²), measured at minutes of event-loop stall for one card.
 * OUTCOMES:
 *  T  every extractor, driven through the real adapter parseLots where the
 *     path exists (biddr listing card = the RCX-007 repro, aureo card,
 *     jesusvico listing + lot detail), scales linearly on adversarial runs
 *     (N vs 4N, test/helpers/linear_timing.ts);
 *  D  every scanner returns what the retired regex returned — the regexes
 *     are kept VERBATIM below as the oracle — on a realistic corpus and on
 *     seeded hostile short inputs. Two rules were changed on purpose since, and
 *     their oracle is a regex of the NEW rule: a metal code cuts the reverse only
 *     where the metrology starts (RDA-1459), a citation is the whole code
 *     (RDA-1421);
 *  V  the values: weights in grams whatever the separators and unit, or left
 *     unread (RDA-1422); whole codes; the parenthesized heading;
 *  B  a price cell over MAX_PRICE_TEXT_CHARS parses to null (not a price),
 *     and preview_html refuses an `html` over MAX_PREVIEW_HTML_BYTES
 *     (request.invalid_options) before any parsing.
 *
 * Pure parsers — no database, no media (the preview_html refusals fire before
 * the handler's one read).
 */

import { describe, expect, test } from 'bun:test';
import {
	MAX_PREVIEW_HTML_BYTES,
	tool,
} from '../../tools/tool_numisdata_acquisition/server/index.ts';
import {
	__test,
	extractDenomination,
	extractDiameter,
	extractMaterial,
	extractRulerAndDate,
	extractWeight,
	findCatalogueCode,
	findMetrologyStart,
	findPrintedGrams,
	MAX_PRICE_TEXT_CHARS,
	parseEuropeanPrice,
	parsePrice,
	parsePriceRange,
	readGrams,
	readMillimetres,
	scanAmountRange,
	scanCodeAmount,
	scanEuropeanAmount,
	stripDigitGroupingSpaces,
} from '../../tools/tool_numisdata_acquisition/server/lib/extraction/parser-utils.ts';
import { aureoAdapter } from '../../tools/tool_numisdata_acquisition/server/lib/sources/aureo/adapter.ts';
import { biddrAdapter } from '../../tools/tool_numisdata_acquisition/server/lib/sources/biddr/adapter.ts';
import { BIDDR_TITLE_PREFIX } from '../../tools/tool_numisdata_acquisition/server/lib/sources/biddr/lot-parser.ts';
import { jesusvicoAdapter } from '../../tools/tool_numisdata_acquisition/server/lib/sources/jesusvico/adapter.ts';
import type { RawSource } from '../../tools/tool_numisdata_acquisition/server/lib/sources/types.ts';
import { assertLinear } from '../helpers/linear_timing.ts';

const { findGramWeight, findMillimetreSize, splitParenthesizedHeading } = __test;

/** Largest adversarial run timed (the retired regexes took seconds well below it). */
const MAX_N = 4_000_000;

const BIDDR_LISTING_URL = 'https://www.biddr.com/x?a=1';
const AUREO_URL = 'https://www.aureo.com/en/subasta/1';
const JESUSVICO_LISTING_URL = 'https://www.jesusvico.com/en/subasta/I410';
const JESUSVICO_LOT_URL = 'https://www.jesusvico.com/en/lot/I410/215';

function page(html: string, url: string): RawSource {
	return { html, finalUrl: url, httpStatus: 200, contentType: 'text/html' };
}

function biddrCard(priceText: string): RawSource {
	return page(
		`<div class="catalog-grid"><div id="lot1"><div class="catalog-lot"><div class="lot-price"><span>Start</span><span>${priceText}</span></div></div></div></div>`,
		BIDDR_LISTING_URL,
	);
}

function aureoCard(description: string): RawSource {
	return page(
		`<div class="card lot-item"><div class="row my-0 small"><div class="col-4">Lot 1</div></div><div class="item-text">${description}</div></div>`,
		AUREO_URL,
	);
}

function jesusvicoCard(title: string, priceText: string): RawSource {
	return page(
		`<div class="lot-card"><div class="card-lot-title">Lot 1</div><div class="card-title">${title}</div><div class="lot-salida-price-value">${priceText}</div></div>`,
		JESUSVICO_LISTING_URL,
	);
}

function jesusvicoDetail(description: string): RawSource {
	return page(`<div class="long-description">${description}</div>`, JESUSVICO_LOT_URL);
}

/** parseLots that must actually yield the lot (a gate timing an early exit proves nothing). */
function parseOneLot(adapter: typeof biddrAdapter, source: RawSource) {
	const lots = adapter.parseLots(source, source.finalUrl);
	if (lots.length !== 1) throw new Error(`expected one lot, got ${lots.length}`);
	return lots[0];
}

// ── the retired regexes, VERBATIM (the differential oracle) ─────────────────

const retired = {
	stripDigitGroupingSpaces: (text: string) => text.replace(/(\d)\s+(?=\d)/g, '$1'),
	codeAmount: (text: string) => {
		const match = text.match(/([\d.,]+)\s*([A-Z]{3})\b/);
		return match ? { amount: match[1], currency: match[2] } : null;
	},
	amountRange: (text: string) => {
		const match = text.match(/([\d.,]+)\s*[-–—]\s*([\d.,]+)\s*([A-Z]{3})?/);
		return match ? { low: match[1], high: match[2], currency: match[3] ?? null } : null;
	},
	europeanAmount: (text: string) => {
		const match = text.match(/([\d.]+(?:,\d+)?)\s*(€|\$|£|¥|CHF)/);
		return match ? { amount: match[1], symbol: match[2] } : null;
	},
	material: (text: string) => {
		const labelMatch = text.match(
			/(?:composition|metal|material)[:\s]*([a-zA-Z][a-zA-Z\s-]*?)[.,\n]/i,
		);
		if (labelMatch?.[1] !== undefined) {
			const value = labelMatch[1].trim();
			if (value.length > 0 && value.length < 40) return value;
		}
		const lower = text.toLowerCase();
		for (const material of RETIRED_MATERIALS) {
			if (new RegExp(`\\b${material}\\b`).test(lower)) {
				return material.charAt(0).toUpperCase() + material.slice(1);
			}
		}
		return null;
	},
	denomination: (text: string) => {
		const lower = text.toLowerCase();
		for (const denom of RETIRED_DENOMINATIONS) {
			const match = lower.match(new RegExp(`\\b${denom.replace(/\s/g, '\\s')}s?\\b`));
			if (match) return match[0].charAt(0).toUpperCase() + match[0].slice(1);
		}
		return null;
	},
	rulerAndDate: (title: string) => {
		for (const segment of title
			.split('.')
			.map((s) => s.trim())
			.filter(Boolean)) {
			const match = segment.match(
				/^(.+?),\s*((?:ND|CIRCA|C\.)?\s*\d{1,4}\s*(?:BC|AD)?\s*[-–—]\s*\d{1,4}\s*(?:BC|AD)?|\d{3,4}\s*(?:BC|AD))$/i,
			);
			if (match?.[1] !== undefined && match[2] !== undefined) {
				return { ruler: match[1].trim(), datePeriod: match[2].trim() };
			}
		}
		return { ruler: null, datePeriod: null };
	},
	gramWeight: (text: string) => {
		const match = text.match(/(\d+(?:[.,]\d+)?)\s*g\.?(?=\s|$|[,;)])/i);
		return match ? { start: match.index, amount: match[1] } : null;
	},
	millimetres: (text: string) => {
		const match = text.match(/(\d+(?:[.,]\d+)?)\s*mm\.?/i);
		return match ? { start: match.index, amount: match[1] } : null;
	},
	/** The NEW rule (RDA-1459): a code before the weight, or a sentence of its own; else the weight. */
	metrologyStart: (text: string) => {
		const grams = text.match(/(?<!\d[.,]?)\d+(?:[.,]\d+)*\s*g\.?(?=\s|$|[,;)])/i)?.index ?? null;
		const code = [
			...text.matchAll(
				/\b(?:AE|AR|AV|AU|BI|Æ)\b(?=[\s.,;:(–-]*\d+(?:[.,]\d+)*\s*g\.?(?:\s|$|[,;)]))|(?<=(?:^|[.;])\s*)\b(?:AE|AR|AV|AU|BI|Æ)\b(?=\.|$|[\s,;:(–-]*\d)/gi,
			),
		][0]?.index;
		if (code === undefined) return grams;
		return grams === null ? code : Math.min(code, grams);
	},
	parenthesizedHeading: (segment: string) => {
		const match = segment.match(/^(.+?)\s*\(([^)]+)\)$/);
		return match ? { ruler: match[1], datePeriod: match[2] } : null;
	},
	/** The NEW rule (RDA-1421): the whole code as printed, readable or not. */
	catalogueCode: (text: string, name: string) => {
		const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const printed = text.match(
			new RegExp(
				`\\b${escapedName}[\\s-]+(\\d(?:[\\p{L}\\p{N}]|\\.(?=\\d)|[/–-](?=[\\p{L}\\p{N}]))*(?:\\([\\p{L}\\p{N}]{1,8}\\))?)`,
				'u',
			),
		)?.[1];
		if (printed === undefined) return null;
		return { printed, code: /^\d+(?:[./]\d+)?[a-z]?$/i.test(printed) ? printed : null };
	},
	biddrTitlePrefix: /^biddr\.com\s*-\s*.*?,\s*lot\s*\d+\.\s*/i,
};

const RETIRED_MATERIALS = [
	'gold',
	'silver',
	'bronze',
	'copper',
	'billon',
	'electrum',
	'nickel',
	'brass',
	'lead',
	'tin',
	'platinum',
	'orichalcum',
	'potin',
	'aluminium',
	'aluminum',
	'cupro-nickel',
	'copper-nickel',
];
const RETIRED_DENOMINATIONS = [
	'tetradrachm',
	'drachm',
	'obol',
	'stater',
	'hemidrachm',
	'didrachm',
	'denarius',
	'sestertius',
	'solidus',
	'follis',
	'antoninianus',
	'aureus',
	'siliqua',
	'thaler',
	'taler',
	'guinea',
	'sovereign',
	'crown',
	'florin',
	'groat',
	'shilling',
	'penny',
	'pence',
	'farthing',
	'half crown',
	'dollar',
	'dinar',
	'dirham',
	'rupee',
	'franc',
	'reichsmark',
	'ducat',
	'escudo',
	'real',
	'peso',
	'kreuzer',
	'gulden',
	'ruble',
	'rouble',
	'yuan',
	'sen',
	'rial',
];

// ── seeded hostile inputs ───────────────────────────────────────────────────

/** Deterministic PRNG (mulberry32) so a failure replays. */
function prng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Tokens that exercise every branch of the retired patterns (units, codes, separators, case). */
const TOKENS = [
	'1',
	'7',
	'12',
	'250',
	'6',
	'0',
	'.',
	',',
	'.',
	',',
	' ',
	' ',
	'  ',
	' ',
	' ',
	'\n',
	'\r',
	'\t',
	'-',
	'–',
	'—',
	'/',
	'(',
	')',
	';',
	':',
	'EUR',
	'GBP',
	'USD',
	'EURO',
	'eur',
	'Eur',
	'€',
	'$',
	'£',
	'¥',
	'CHF',
	'g',
	'G',
	'g.',
	'gr',
	'mm',
	'MM',
	'Mm',
	'm',
	'x',
	'a',
	'S',
	's',
	'_',
	'AR',
	'ar',
	'AE',
	'Æ',
	'æ',
	'AV',
	'BI',
	'AU',
	'Ø',
	'material',
	'Metal',
	'COMPOSITION',
	'silver',
	'Gold',
	'cupro-nickel',
	'tin',
	'denarius',
	'denariuss',
	'half crown',
	'half\ncrown',
	'Crowns',
	'real',
	'BC',
	'AD',
	'ad',
	'ND',
	'circa',
	'C.',
	'lot',
	'Lot',
	'biddr.com',
	'RIC I',
	'RIC',
	'ACIP',
	'K',
	'İ',
];

function hostile(random: () => number, maxTokens: number): string {
	const count = 1 + Math.floor(random() * maxTokens);
	let text = '';
	for (let index = 0; index < count; index += 1) {
		text += TOKENS[Math.floor(random() * TOKENS.length)];
	}
	return text;
}

/** Realistic lot texts (the shapes the parser comments cite, confirmed live). */
const REALISTIC = [
	'125 EUR',
	'20 GBP',
	'€1,250',
	'50 GBP',
	'1,234.56 EUR',
	'500 - 700 GBP',
	'500 – 700',
	'250 000 USD',
	'6.000 €',
	'1.234,56 €',
	'15 CHF',
	'Start: 100€',
	'6.000 € 7.000 €',
	'ENGLAND. Elizabeth I, 1558-1603. Shilling',
	'ROME. Augustus, 27 BC - AD 14. Denarius',
	'Philip V, ND 1700-1746',
	'Kings of Macedon, 336 BC',
	'Ruler, circa 300-280 BC',
	'Felipe II (1556-1598). 8 reales. Sevilla. A/ Escudo. R/ Cruz. AR. 26.92 g. 36.7 mm. MBC+.',
	'Isabel II (1833-1868). 100 reales. 1850. Madrid. AV. 8,35 g. Ø22 mm. EBC-.',
	'Weight: 7.68g. Diameter: 19 mm. Metal: Silver.',
	'Composition: Cupro-nickel, 24 mm',
	'Silver Shilling of Elizabeth I, 6,75 g',
	'AE follis, 3.21 g; 20mm',
	'Tetradrachm 17.1g)',
	'ACIP-1759; I-109',
	'RIC I 207',
	'RIC I (second edition) 3/4',
	'Cal-123.4',
	'biddr.com - Auction 12, lot 34. Augustus denarius',
	'biddr.com - Nomos, Obolos 5, lot 7. Title',
	'half crown 1902',
	'Two Half Crowns',
	'ANCIENT. Gold stater (c. 350 BC)',
];

/** Every input the differential runs: the realistic corpus plus seeded hostile strings. */
function differentialInputs(seed: number, count: number, maxTokens: number): string[] {
	const random = prng(seed);
	const inputs = [...REALISTIC];
	for (let index = 0; index < count; index += 1) inputs.push(hostile(random, maxTokens));
	return inputs;
}

const INPUTS = differentialInputs(0x5eed_007, 4000, 14);

/** The cases where `actual(input)` and `oracle(input)` disagree (empty = identical). */
function disagreements<T>(
	inputs: readonly string[],
	actual: (input: string) => T,
	oracle: (input: string) => T,
): { input: string; actual: T; oracle: T }[] {
	// The corpus floor: an empty verdict over an empty corpus would prove nothing.
	expect(inputs.length).toBeGreaterThan(0);
	return inputs
		.map((input) => ({ input, actual: actual(input), oracle: oracle(input) }))
		.filter((row) => !Bun.deepEquals(row.actual, row.oracle));
}

describe('D0 — the differential can fail', () => {
	test('a planted divergence is reported, an identical pair is not', () => {
		expect(INPUTS.length).toBeGreaterThan(1000);
		expect(
			disagreements(
				['a', 'b'],
				(s) => s,
				(s) => (s === 'b' ? 'x' : s),
			),
		).toHaveLength(1);
		expect(
			disagreements(
				['a', 'b'],
				(s) => s,
				(s) => s,
			),
		).toHaveLength(0);
	});
});

describe('T — every acquisition extractor scales linearly on adversarial runs', () => {
	test('T1 biddr listing card price (parsePrice through biddrAdapter.parseLots — the RCX-007 repro)', () => {
		// Cell length is capped by MAX_PRICE_TEXT_CHARS, so the card leg measures the cap; T2 times
		// the scanner itself, unbounded.
		assertLinear(
			'biddr card',
			(n) => biddrCard('1'.repeat(n)),
			(p) => parseOneLot(biddrAdapter, p),
			1_000,
			MAX_N,
		);
	});

	test('T2 the price scanners on an unbounded digit run with no currency', () => {
		assertLinear('scanCodeAmount', (n) => '1'.repeat(n), scanCodeAmount, 1_000, MAX_N);
		assertLinear('scanAmountRange', (n) => '1'.repeat(n), scanAmountRange, 1_000, MAX_N);
		assertLinear('scanAmountRange dashes', (n) => '1-'.repeat(n), scanAmountRange, 1_000, MAX_N);
		assertLinear('scanEuropeanAmount', (n) => '1'.repeat(n), scanEuropeanAmount, 1_000, MAX_N);
		assertLinear(
			'scanEuropeanAmount decimals',
			(n) => '1,1'.repeat(n),
			scanEuropeanAmount,
			1_000,
			MAX_N,
		);
	});

	test('T3 aureo card description: weight, material, ruler/date, denomination (aureoAdapter.parseLots)', () => {
		assertLinear(
			'aureo digits',
			(n) => aureoCard('1'.repeat(n)),
			(p) => parseOneLot(aureoAdapter, p),
			1_000,
			MAX_N,
		);
		assertLinear(
			'aureo labels',
			(n) => aureoCard('material '.repeat(n)),
			(p) => parseOneLot(aureoAdapter, p),
			200,
			MAX_N,
		);
	});

	test('T4 jesusvico listing card: European price + title metrology (jesusvicoAdapter.parseLots)', () => {
		assertLinear(
			'jesusvico card',
			(n) => jesusvicoCard('1'.repeat(n), '1'.repeat(n)),
			(p) => parseOneLot(jesusvicoAdapter, p),
			1_000,
			MAX_N,
		);
	});

	test('T5 jesusvico lot detail: weight, diameter, parenthesized heading (jesusvicoAdapter.parseLots)', () => {
		assertLinear(
			'jesusvico digits',
			(n) => jesusvicoDetail('1'.repeat(n)),
			(p) => parseOneLot(jesusvicoAdapter, p),
			1_000,
			MAX_N,
		);
		assertLinear(
			'jesusvico parens',
			(n) => jesusvicoDetail(`a${'('.repeat(n)}x`),
			(p) => parseOneLot(jesusvicoAdapter, p),
			1_000,
			MAX_N,
		);
	});

	test('T6 the description extractors on their worst shapes', () => {
		assertLinear('findGramWeight', (n) => '1'.repeat(n), findGramWeight, 1_000, MAX_N);
		assertLinear(
			'findGramWeight spaced',
			(n) => `1${' '.repeat(n)}x`.repeat(4),
			findGramWeight,
			1_000,
			MAX_N,
		);
		assertLinear('findMillimetreSize', (n) => '1'.repeat(n), findMillimetreSize, 1_000, MAX_N);
		assertLinear('findMetrologyStart', (n) => '1'.repeat(n), findMetrologyStart, 1_000, MAX_N);
		assertLinear(
			'findMetrologyStart codes',
			(n) => `x AE${' '.repeat(20)}`.repeat(n),
			findMetrologyStart,
			200,
			MAX_N,
		);
		assertLinear(
			'findPrintedGrams groups',
			(n) => `${'1.'.repeat(n)}1 g`,
			findPrintedGrams,
			1_000,
			MAX_N,
		);
		assertLinear(
			'extractMaterial labels',
			(n) => 'material '.repeat(n),
			extractMaterial,
			200,
			MAX_N,
		);
		assertLinear(
			'extractMaterial separators',
			(n) => `metal${':'.repeat(n)}`,
			extractMaterial,
			1_000,
			MAX_N,
		);
		assertLinear(
			'extractRulerAndDate ws',
			(n) => `a,${' '.repeat(n)}x`,
			extractRulerAndDate,
			1_000,
			MAX_N,
		);
		assertLinear(
			'extractRulerAndDate commas',
			(n) => 'a, '.repeat(n),
			extractRulerAndDate,
			1_000,
			MAX_N,
		);
		assertLinear(
			'extractDenomination',
			(n) => 'denariu'.repeat(n),
			extractDenomination,
			1_000,
			MAX_N,
		);
		assertLinear(
			'splitParenthesizedHeading',
			(n) => `a${'('.repeat(n)}x))`,
			splitParenthesizedHeading,
			1_000,
			MAX_N,
		);
		assertLinear(
			'stripDigitGroupingSpaces',
			(n) => `1${' '.repeat(n)}x`.repeat(4),
			stripDigitGroupingSpaces,
			1_000,
			MAX_N,
		);
		assertLinear(
			'findCatalogueCode',
			(n) => `RIC${' -'.repeat(n)}x `.repeat(4),
			(text) => findCatalogueCode(text, 'RIC'),
			1_000,
			MAX_N,
		);
		assertLinear(
			'biddr title prefix',
			(n) => `biddr.com - ${', lot 1'.repeat(n)}`,
			(text) => text.replace(BIDDR_TITLE_PREFIX, ''),
			1_000,
			MAX_N,
		);
	});
});

describe('D — the scanners return what the retired regexes returned', () => {
	test('D1 price scanners (code, range, European) and digit-group stripping', () => {
		expect(disagreements(INPUTS, scanCodeAmount, retired.codeAmount)).toEqual([]);
		expect(disagreements(INPUTS, scanAmountRange, retired.amountRange)).toEqual([]);
		expect(disagreements(INPUTS, scanEuropeanAmount, retired.europeanAmount)).toEqual([]);
		expect(
			disagreements(INPUTS, stripDigitGroupingSpaces, retired.stripDigitGroupingSpaces),
		).toEqual([]);
	});

	test('D2 metrology: grams, millimetres, the jesusvico metrology tail', () => {
		expect(disagreements(INPUTS, findGramWeight, retired.gramWeight)).toEqual([]);
		expect(disagreements(INPUTS, findMillimetreSize, retired.millimetres)).toEqual([]);
		expect(disagreements(INPUTS, findMetrologyStart, retired.metrologyStart)).toEqual([]);
	});

	test('D3 material, denomination, ruler/date, parenthesized heading', () => {
		expect(disagreements(INPUTS, extractMaterial, retired.material)).toEqual([]);
		expect(disagreements(INPUTS, extractDenomination, retired.denomination)).toEqual([]);
		expect(disagreements(INPUTS, extractRulerAndDate, retired.rulerAndDate)).toEqual([]);
		expect(disagreements(INPUTS, splitParenthesizedHeading, retired.parenthesizedHeading)).toEqual(
			[],
		);
	});

	test('D4 catalogue citations, every name shape (literal, punctuated, blank, separator-only)', () => {
		for (const name of ['RIC I', 'RIC', 'ACIP', 'Cal', 'R.I.C.', 'C(1)', 'a', '-', ' ', '', 'I-']) {
			const disagreeing = disagreements(
				INPUTS,
				(text) => findCatalogueCode(text, name),
				(text) => retired.catalogueCode(text, name),
			);
			expect({ name, disagreeing }).toEqual({ name, disagreeing: [] });
		}
	});

	test('D5 biddr lot-page title prefix on cleanText-ed titles (the only input it sees)', () => {
		const titles = INPUTS.map((input) => `biddr.com - ${input}`.replace(/\s+/g, ' ').trim());
		expect(
			disagreements(
				titles,
				(title) => title.replace(BIDDR_TITLE_PREFIX, ''),
				(title) => title.replace(retired.biddrTitlePrefix, ''),
			),
		).toEqual([]);
	});

	test('D6 realistic values parse as before (a fixed expectation, not only a differential)', () => {
		expect(parsePrice('250 000 USD')).toEqual({ amount: 250000, currency: 'USD' });
		expect(parsePriceRange('500 - 700 GBP')).toEqual({ low: 500, high: 700, currency: 'GBP' });
		expect(parseEuropeanPrice('1.234,56 €')).toEqual({ amount: 1234.56, currency: 'EUR' });
		expect(findGramWeight('A/ Escudo. R/ Cruz. AR. 26.92 g. 36.7 mm.')?.amount).toBe('26.92');
		expect(findMillimetreSize('26.92 g. 36.7 mm.')?.amount).toBe('36.7');
		expect(extractMaterial('Metal: Silver.')).toBe('Silver');
		expect(extractRulerAndDate('ENGLAND. Elizabeth I, 1558-1603.')).toEqual({
			ruler: 'Elizabeth I',
			datePeriod: '1558-1603',
		});
		expect(splitParenthesizedHeading('Felipe II (1556-1598)')).toEqual({
			ruler: 'Felipe II',
			datePeriod: '1556-1598',
		});
		expect(findCatalogueCode('ACIP-1759; I-109', 'ACIP')?.code).toBe('1759');
	});
});

describe('V — what a lot text is read as', () => {
	test('V1 a labelled weight is grams, whatever its separators and unit; one that reads two ways is not read (RDA-1422)', () => {
		const grams = (printed: string) => readGrams(extractWeight(`Weight: ${printed}`));
		expect(
			[
				'7.68 g',
				'7,68 g',
				'1.25 kg',
				'3,110.35 g',
				'3.110,35 g',
				'1,234.5 g',
				'.98 g',
				'1,234,567 g',
			].map(grams),
		).toEqual([7.68, 7.68, 1250, 3110.35, 3110.35, 1234.5, 0.98, 1234567]);
		expect(['3.456 g', '0,123 g', '1.1 kg'].map(grams)).toEqual([3.456, 0.123, 1100]);
		// 1.234 or 1234; and no grouping at all
		expect(['1,234 g', '12,34.5 g', '1.2.3 g'].map(grams)).toEqual([null, null, null]);
		// the printed text stays: the reviewer sees what was not read
		expect(extractWeight('Weight: 1,234 g')).toBe('1,234 g');
		expect(readMillimetres(extractDiameter('Diameter: 27,5 mm'))).toBe(27.5);
		expect(readGrams('29 mm')).toBeNull();
	});

	test('V2 a bare weight keeps the digit groups before it (jesusvico, aureo)', () => {
		const text = 'Lingote. AR. 3.110,35 g. 1850.';
		expect(readGrams(parseOneLot(aureoAdapter, aureoCard(text))?.weight)).toBe(3110.35);
		expect(readGrams(parseOneLot(jesusvicoAdapter, jesusvicoDetail(text))?.weight)).toBe(3110.35);
		expect(findMetrologyStart('Cruz. 3.110,35 g.')).toBe(6);
	});

	test('V3 a metal code inside a legend or a design does not cut the reverse (RDA-1459)', () => {
		const reverse = (text: string) => text.slice(0, findMetrologyStart(text) ?? undefined);
		expect(reverse(' VICTORIA AV G. Victoria a izquierda. AR. 26,92 g. MBC.')).toBe(
			' VICTORIA AV G. Victoria a izquierda. ',
		);
		expect(reverse(' Toro, encima AE. Ley. BILBILIS. AE. 12,3 g.')).toBe(
			' Toro, encima AE. Ley. BILBILIS. ',
		);
		expect(reverse(' Cruz AE 12,3 g.')).toBe(' Cruz ');
		expect(reverse(' Cruz. AR. MBC.')).toBe(' Cruz. ');
		// the size printed before the weight
		expect(reverse(' Cruz. AE 26 mm. 12,3 g.')).toBe(' Cruz. ');
	});

	test('V4 the whole code is cited, or none (RDA-1421)', () => {
		const cited = (text: string, name = 'RIC') => findCatalogueCode(text, name);
		expect(cited('RIC 207b. MBC')).toEqual({ printed: '207b', code: '207b' });
		expect(cited('RPC 1234A', 'RPC')?.code).toBe('1234A');
		expect(cited('Crawford 44/5a', 'Crawford')?.code).toBe('44/5a');
		expect(cited('RIC 207.')?.code).toBe('207');
		expect(cited('(RIC 207) (rare)')?.code).toBe('207');
		for (const printed of ['207-210', '207–210', '207.5.1', '207bis', '207/b', '207(b)']) {
			expect(cited(`RIC ${printed}, rare`)).toEqual({ printed, code: null });
		}
	});

	test('V5 a listing card reads the date of the heading as the lot page does (RDA-1460)', () => {
		const text = 'Felipe II (1556-1598). 8 escudos. Sevilla. AU. 27,02 g.';
		const lots = [
			parseOneLot(jesusvicoAdapter, jesusvicoCard(text, '')),
			parseOneLot(aureoAdapter, aureoCard(text)),
			parseOneLot(jesusvicoAdapter, jesusvicoDetail(text)),
		];
		for (const lot of lots) {
			expect(lot).toMatchObject({ ruler: 'Felipe II', datePeriod: '1556-1598' });
		}
		// a period inside the parenthesis, and a century
		const dated = (heading: string) =>
			parseOneLot(aureoAdapter, aureoCard(`${heading}. Denario. AR. 3,9 g.`))?.datePeriod;
		expect(dated('Augusto (27 a.C.-14 d.C.)')).toBe('27 a.C.-14 d.C.');
		expect(dated('Al-Andalus (Siglo XI)')).toBe('Siglo XI');
		// the comma form still reads, and a place in parentheses is no date
		const comma = parseOneLot(
			jesusvicoAdapter,
			jesusvicoCard('ESPAÑA. Carlos III, 1759-1788.', ''),
		);
		expect(comma?.datePeriod).toBe('1759-1788');
		const place = parseOneLot(aureoAdapter, aureoCard('Hispania (Carthago Nova). Semis.'));
		expect(place?.datePeriod).toBeNull();
	});
});

describe('B — input bounds', () => {
	test('B1 a price cell over MAX_PRICE_TEXT_CHARS is not a price (null), at the bound it parses', () => {
		const atBound = `${'1'.repeat(MAX_PRICE_TEXT_CHARS - 4)} EUR`;
		expect(parsePrice(atBound)?.currency).toBe('EUR');
		expect(parsePrice(`1${atBound}`)).toBeNull();
		expect(parsePriceRange(`1${atBound}`)).toBeNull();
		expect(parseEuropeanPrice(`${'1'.repeat(MAX_PRICE_TEXT_CHARS)} €`)).toBeNull();
		expect(parseOneLot(biddrAdapter, biddrCard(`1${atBound}`))?.startingPrice).toBeNull();
	});

	test('B2 preview_html refuses html over MAX_PREVIEW_HTML_BYTES before parsing (request.invalid_options)', async () => {
		const handler = tool.apiActions.preview_html?.handler;
		if (handler === undefined) throw new Error('preview_html is not registered');
		const refusal = async (html: string): Promise<{ code?: string; message?: string }> => {
			const context = { options: { url: 'http://www.biddr.com/x?a=1', html } };
			try {
				await handler(context as unknown as Parameters<typeof handler>[0]);
			} catch (error) {
				return error as { code?: string; message?: string };
			}
			throw new Error('preview_html accepted an http:// url');
		};
		// Oversize in UTF-8 while under the cap in UTF-16 units: the byte count decides.
		const oversize = '€'.repeat(Math.floor(MAX_PREVIEW_HTML_BYTES / 3) + 1);
		expect(oversize.length).toBeLessThan(MAX_PREVIEW_HTML_BYTES);
		const refused = await refusal(oversize);
		expect(refused.code).toBe('request.invalid_options');
		expect(refused.message).toContain(String(MAX_PREVIEW_HTML_BYTES));
		// At the bound the size check passes and the handler reaches its next refusal (https-only).
		const admitted = await refusal('x'.repeat(MAX_PREVIEW_HTML_BYTES));
		expect(admitted.code).toBe('request.invalid_options');
		expect(admitted.message).toContain('https');
	});
});

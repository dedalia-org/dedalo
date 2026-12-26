import { type HtmlSelection, loadHtml } from '../../../../../src/core/harvest/html_selection.ts';
import {
	findAtRunStarts,
	findWholeWord,
	hasLineTerminator,
	isAsciiLetterAt,
	isDigitAt,
	isUpperLetterAt,
	isWhitespaceAt,
	isWordBoundaryAt,
	isWordCharacterAt,
	occurrencesOf,
	skipWhile,
	startsWithIgnoreCase,
} from './linear-scan.ts';

export const PARSER_VERSION = '1.0.0';

/**
 * Longest text the price parsers read (RCX-007). A price or estimate cell is a
 * few dozen characters ("1,234.56 EUR", "500 - 700 GBP"); a longer cell is not
 * a price, so it parses to null instead of being scanned. The scanners below
 * are linear anyway — this bounds what one hostile cell can cost at all.
 */
export const MAX_PRICE_TEXT_CHARS = 256;

/** Collapse whitespace and trim; returns null for empty results. */
export function cleanText(input: string | null | undefined): string | null {
	if (!input) return null;
	const cleaned = input.replace(/\s+/g, ' ').trim();
	return cleaned.length > 0 ? cleaned : null;
}

/** Keep newlines (for multi-line descriptions) but collapse runs of spaces/tabs and trim each line. */
export function cleanMultilineText(input: string | null | undefined): string | null {
	if (!input) return null;
	const cleaned = input
		.split('\n')
		.map((line) => line.replace(/[ \t]+/g, ' ').trim())
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
	return cleaned.length > 0 ? cleaned : null;
}

/** An opening or closing tag that ends the text before it: a line break, or a block's boundary. */
const TEXT_BOUNDARY =
	/<(\/?(?:br|p|div|table|tr|t[dh]|ul|ol|li|dl|d[td]|h[1-6]|blockquote|hr)\b)/gi;

/**
 * The text of a selection with its line breaks and blocks kept apart by a newline.
 *
 * A plain `.text()` concatenates text nodes with nothing between them, so
 * `Lot 3001<br><a>Bid on this lot...</a>` (confirmed live on numisbids, no whitespace around the
 * `<br>`) collapses into "Lot 3001Bid on this lot...", and `RIC 207<br>18 mm` is cited as
 * RIC 20718 (RDA-1671). Every source reads a lot's running text through this.
 */
export function textWithLineBreaks(selection: HtmlSelection): string {
	const parts: string[] = [];
	selection.each((index) => {
		parts.push((selection.eq(index).html() ?? '').replace(TEXT_BOUNDARY, '\n<$1'));
	});
	return loadHtml(parts.join('\n')).root().text();
}

export interface ParsedPrice {
	amount: number;
	currency: string | null;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
	'€': 'EUR',
	$: 'USD',
	'£': 'GBP',
	'¥': 'JPY',
	CHF: 'CHF',
};

/**
 * Some sources (e.g. numisbids' "250 000 USD") use a narrow no-break space as a thousands
 * separator - confirmed live, without stripping it the amount regexes below only capture the
 * last digit group, silently turning 250000 into 0. Only strips whitespace *between two digits*,
 * so a required space before a currency code or a range's " - " stays untouched.
 */
export function stripDigitGroupingSpaces(text: string): string {
	// Each whitespace run is matched once, whole (`\s+` global), and dropped only when a digit
	// sits on both sides - the retired `(\d)\s+(?=\d)` behaviour without its lookahead, which the
	// ReDoS checker cannot prove (RCX-142).
	return text.replace(/\s+/g, (run: string, offset: number, whole: string) =>
		isDigitAt(whole, offset - 1) && isDigitAt(whole, offset + run.length) ? '' : run,
	);
}

/** `[\d.,]` - the amount class of the code/range price formats. */
function isAmountCharacterAt(text: string, index: number): boolean {
	return isDigitAt(text, index) || text[index] === '.' || text[index] === ',';
}

/** `[\d.]` - the amount class of the European price format ("," is its decimal mark). */
function isEuropeanAmountCharacterAt(text: string, index: number): boolean {
	return isDigitAt(text, index) || text[index] === '.';
}

/** An ISO-code-shaped `[A-Z]{3}` at `index`, or null. */
function currencyCodeAt(text: string, index: number): string | null {
	const isCode =
		isUpperLetterAt(text, index) &&
		isUpperLetterAt(text, index + 1) &&
		isUpperLetterAt(text, index + 2);
	return isCode ? text.slice(index, index + 3) : null;
}

/**
 * The first `([\d.,]+)\s*([A-Z]{3})\b` of `text`, scanned linearly (RCX-007: the retired regex
 * re-scanned a digit run from each of its digits). Exported for the linear-timing gate; callers
 * use parsePrice.
 */
export function scanCodeAmount(text: string): { amount: string; currency: string } | null {
	return findAtRunStarts(text, isAmountCharacterAt, (start) => {
		const amountEnd = skipWhile(text, start, isAmountCharacterAt);
		const codeStart = skipWhile(text, amountEnd, isWhitespaceAt);
		const currency = currencyCodeAt(text, codeStart);
		if (currency === null || isWordCharacterAt(text, codeStart + 3)) return null;
		return { amount: text.slice(start, amountEnd), currency };
	});
}

/**
 * The first `([\d.,]+)\s*[-–—]\s*([\d.,]+)\s*([A-Z]{3})?` of `text`, scanned linearly (RCX-007).
 * Exported for the linear-timing gate; callers use parsePriceRange.
 */
export function scanAmountRange(
	text: string,
): { low: string; high: string; currency: string | null } | null {
	return findAtRunStarts(text, isAmountCharacterAt, (start) => {
		const lowEnd = skipWhile(text, start, isAmountCharacterAt);
		const dash = skipWhile(text, lowEnd, isWhitespaceAt);
		if (!'-–—'.includes(text[dash] ?? 'x')) return null;
		const highStart = skipWhile(text, dash + 1, isWhitespaceAt);
		const highEnd = skipWhile(text, highStart, isAmountCharacterAt);
		if (highEnd === highStart) return null;
		const currency = currencyCodeAt(text, skipWhile(text, highEnd, isWhitespaceAt));
		return { low: text.slice(start, lowEnd), high: text.slice(highStart, highEnd), currency };
	});
}

/** The currency symbol `(€|\$|£|¥|CHF)` at `index`, or null. */
function currencySymbolAt(text: string, index: number): string | null {
	if (text.startsWith('CHF', index)) return 'CHF';
	const character = text[index];
	return character !== undefined && '€$£¥'.includes(character) ? character : null;
}

/**
 * The first `([\d.]+(?:,\d+)?)\s*(€|\$|£|¥|CHF)` of `text`, scanned linearly (RCX-007).
 * Exported for the linear-timing gate; callers use parseEuropeanPrice.
 */
export function scanEuropeanAmount(text: string): { amount: string; symbol: string } | null {
	return findAtRunStarts(text, isEuropeanAmountCharacterAt, (start) => {
		const integerEnd = skipWhile(text, start, isEuropeanAmountCharacterAt);
		// The optional `,\d+` is greedy. Only that reading can match when a decimal follows: without
		// it the symbol would have to start at the ",".
		const amountEnd =
			text[integerEnd] === ',' && isDigitAt(text, integerEnd + 1)
				? skipWhile(text, integerEnd + 1, isDigitAt)
				: integerEnd;
		const symbol = currencySymbolAt(text, skipWhile(text, amountEnd, isWhitespaceAt));
		return symbol === null ? null : { amount: text.slice(start, amountEnd), symbol };
	});
}

/**
 * Parses a price string as found on Biddr, e.g. "125 EUR", "20 GBP", "€1,250", "50 GBP".
 * Biddr consistently renders amount + ISO currency code, but we tolerate symbols too.
 */
export function parsePrice(text: string | null | undefined): ParsedPrice | null {
	const cleaned = cleanPriceText(text);
	if (!cleaned) return null;
	const normalized = stripDigitGroupingSpaces(cleaned);

	// "1,234.56 EUR" / "1234 GBP"
	const codeMatch = scanCodeAmount(normalized);
	if (codeMatch !== null) {
		const amount = parseAmount(codeMatch.amount);
		if (amount === null) return null;
		return { amount, currency: codeMatch.currency };
	}

	return parseSymbolPrefixedPrice(normalized);
}

/** Symbol-prefixed, e.g. "€1,250" - parsePrice's fallback when no ISO code follows an amount. */
function parseSymbolPrefixedPrice(normalized: string): ParsedPrice | null {
	const symbolMatch = normalized.match(/(€|\$|£|¥)\s*([\d.,]+)/);
	const symbol = symbolMatch?.[1];
	const symbolAmount = symbolMatch?.[2];
	if (symbol === undefined || symbolAmount === undefined) return null;
	const amount = parseAmount(symbolAmount);
	if (amount === null) return null;
	return { amount, currency: CURRENCY_SYMBOLS[symbol] ?? null };
}

/** cleanText for a price cell, or null when it is too long to be one (MAX_PRICE_TEXT_CHARS). */
function cleanPriceText(text: string | null | undefined): string | null {
	const cleaned = cleanText(text);
	return cleaned !== null && cleaned.length <= MAX_PRICE_TEXT_CHARS ? cleaned : null;
}

export interface ParsedPriceRange {
	low: number | null;
	high: number | null;
	currency: string | null;
}

/** Parses an estimate that may be a single value ("50 GBP") or a range ("500 - 700 GBP"). */
export function parsePriceRange(text: string | null | undefined): ParsedPriceRange | null {
	const cleaned = cleanPriceText(text);
	if (!cleaned) return null;
	const normalized = stripDigitGroupingSpaces(cleaned);

	const rangeMatch = scanAmountRange(normalized);
	if (rangeMatch !== null) {
		const low = parseAmount(rangeMatch.low);
		const high = parseAmount(rangeMatch.high);
		if (low !== null && high !== null) return { low, high, currency: rangeMatch.currency };
	}

	const single = parsePrice(cleaned);
	if (single) return { low: single.amount, high: single.amount, currency: single.currency };
	return null;
}

function parseAmount(raw: string): number | null {
	// Biddr uses "," as a thousands separator and "." as decimal, e.g. "1,234.56".
	const normalized = raw.replace(/,/g, '');
	const value = Number.parseFloat(normalized);
	return Number.isFinite(value) ? value : null;
}

/**
 * Parses a price in the European convention (e.g. jesusvico.com's "6.000 €", "1.234,56 €") -
 * "." as thousands separator.
 */
export function parseEuropeanPrice(text: string | null | undefined): ParsedPrice | null {
	const cleaned = cleanPriceText(text);
	if (!cleaned) return null;

	const match = scanEuropeanAmount(cleaned);
	if (match === null) return null;

	const amount = parseEuropeanAmount(match.amount);
	if (amount === null) return null;
	return { amount, currency: CURRENCY_SYMBOLS[match.symbol] ?? null };
}

function parseEuropeanAmount(raw: string): number | null {
	// "6.000" -> 6000, "1.234,56" -> 1234.56
	const normalized = raw.replace(/\./g, '').replace(',', '.');
	const value = Number.parseFloat(normalized);
	return Number.isFinite(value) ? value : null;
}

/** Two or more separator-divided digit groups that can only be thousands: "1,234", "3.110.350". */
function isThousandsGrouping(groups: readonly string[]): boolean {
	const [first = '', ...rest] = groups;
	return /^[1-9]\d{0,2}$/.test(first) && rest.every((group) => /^\d{3}$/.test(group));
}

/** An amount that uses ONE of the separators, as a period decimal; null when it can be read two ways. */
function amountOfOneSeparator(raw: string, separator: string): string | null {
	const groups = raw.split(separator);
	const thousands = isThousandsGrouping(groups);
	if (groups.length > 2) return thousands ? groups.join('') : null;
	// "1,234 g" is 1.234 g to one house and 1234 g to another. A lone period is a decimal mark in
	// every source's weights ("3.456 g").
	if (separator === ',' && thousands) return null;
	return `${groups[0] || '0'}.${groups[1]}`;
}

/** An amount that uses both separators: the last one is the decimal mark, the other groups. */
function amountOfTwoSeparators(raw: string): string | null {
	const decimalAt = Math.max(raw.lastIndexOf('.'), raw.lastIndexOf(','));
	const groups = raw.slice(0, decimalAt).split(raw[decimalAt] === '.' ? ',' : '.');
	return isThousandsGrouping(groups) ? `${groups.join('')}.${raw.slice(decimalAt + 1)}` : null;
}

/**
 * A printed amount as a plain period decimal ("7,68" → "7.68", "3,110.35" and "3.110,35" →
 * "3110.35", ".98" → "0.98"), or null when it is no amount or can be read two ways (RDA-1422:
 * only the first comma was replaced, and "3,110.35" was stored as 3.11).
 */
function plainAmount(raw: string): string | null {
	if (!/^[\d.,]*\d$/.test(raw)) return null;
	const separators = ['.', ','].filter((mark) => raw.includes(mark));
	if (separators.length === 0) return raw;
	return separators.length === 2
		? amountOfTwoSeparators(raw)
		: amountOfOneSeparator(raw, separators[0] as string);
}

/** `<amount><unit>` as a whole text. The amount is one character class: linear. */
const MEASURE = /^([\d.,]+)\s*([a-z]+)\.?$/i;

/** What one unit of a printed measure is worth in the unit its field stores. */
const GRAMS_BY_UNIT: Readonly<Record<string, number>> = {
	g: 1,
	gr: 1,
	gram: 1,
	grams: 1,
	gramme: 1,
	grammes: 1,
	kg: 1000,
};
const MILLIMETRES_BY_UNIT: Readonly<Record<string, number>> = { mm: 1 };

/** A lot's printed measure as the number its field stores, or null when it cannot be read for certain. */
function readMeasure(text: unknown, units: Readonly<Record<string, number>>): number | null {
	const match = typeof text === 'string' ? MEASURE.exec(text.trim()) : null;
	const factor = units[match?.[2]?.toLowerCase() ?? ''];
	const amount = plainAmount(match?.[1] ?? '');
	if (factor === undefined || amount === null) return null;
	// rounded far below a balance's precision: 1.1 kg is 1100 g, not 1100.0000000000002
	return Number((Number(amount) * factor).toFixed(6));
}

/** "6.75g", "3,110.35 g", "1.25 kg" → grams (the Weight field's unit). */
export const readGrams = (text: unknown): number | null => readMeasure(text, GRAMS_BY_UNIT);

/** "29.6mm" → millimetres (the Diameter field's unit). */
export const readMillimetres = (text: unknown): number | null =>
	readMeasure(text, MILLIMETRES_BY_UNIT);

/**
 * A printed measure in the preview's own form, `<period decimal><unit>`. One that cannot be read
 * for certain keeps the house's text: the reviewer sees it, and commit leaves its field empty and
 * says so.
 */
export function printedMeasure(amount: string, unit: string): string {
	return `${plainAmount(amount) ?? amount}${unit}`;
}

/** Extracts "Weight: 7.68g." style fields from free-text lot descriptions. */
export function extractWeight(text: string | null | undefined): string | null {
	const match = text?.match(/weight[:\s]*([\d.,]+)(\s*(?:g|gr|grams?|grammes?|kg))\b/i);
	return match ? printedMeasure(match[1] as string, match[2] as string) : null;
}

export function extractDiameter(text: string | null | undefined): string | null {
	const match = text?.match(/diameter[:\s]*([\d.,]+)(\s*mm)\b/i);
	return match ? printedMeasure(match[1] as string, match[2] as string) : null;
}

const KNOWN_MATERIALS = [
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

/** `[:\s]` - what may separate a material label from its value. */
function isLabelSeparatorAt(text: string, index: number): boolean {
	return text[index] === ':' || isWhitespaceAt(text, index);
}

/** `[a-zA-Z\s-]` minus "\n" - a material value's body (the lazy body stops at "\n" first). */
function isMaterialBodyAt(text: string, index: number): boolean {
	const character = text[index];
	if (character === '\n') return false;
	return isAsciiLetterAt(text, index) || character === '-' || isWhitespaceAt(text, index);
}

/**
 * The value of the first `(?:composition|metal|material)[:\s]*([a-zA-Z][a-zA-Z\s-]*?)[.,\n]`
 * (i) of `text`, scanned linearly (RCX-142). The retired regex re-scanned the same letter run
 * from every label inside it ("material material material…" cost O(n²)). Every label whose value
 * starts inside an already-scanned body run reaches the same run end - and that run already
 * failed - so it is skipped, not re-scanned.
 */
function findLabelledMaterial(text: string): string | null {
	const label = /composition|metal|material/gi;
	let failedBodyEnd = -1;
	for (let found = label.exec(text); found !== null; found = label.exec(text)) {
		const valueStart = skipWhile(text, label.lastIndex, isLabelSeparatorAt);
		if (!isAsciiLetterAt(text, valueStart) || valueStart < failedBodyEnd) continue;
		const bodyEnd = skipWhile(text, valueStart + 1, isMaterialBodyAt);
		if ('.,\n'.includes(text[bodyEnd] ?? 'x')) return text.slice(valueStart, bodyEnd);
		failedBodyEnd = bodyEnd;
	}
	return null;
}

/** Extracts material/composition, preferring an explicit "Composition:"/"Metal:" label over a keyword guess. */
export function extractMaterial(text: string | null | undefined): string | null {
	if (!text) return null;
	const labelled = findLabelledMaterial(text);
	if (labelled !== null) {
		const value = labelled.trim();
		if (value.length > 0 && value.length < 40) return value;
	}
	return guessKnownMaterial(text);
}

/** The first KNOWN_MATERIALS entry present as a whole word, capitalised - the keyword guess. */
function guessKnownMaterial(text: string): string | null {
	const lower = text.toLowerCase();
	const material = KNOWN_MATERIALS.find((candidate) => findWholeWord(lower, candidate) !== null);
	return material === undefined ? null : material.charAt(0).toUpperCase() + material.slice(1);
}

const DENOMINATIONS = [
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

/** Best-effort denomination guess from a title/description (e.g. "Silver Shilling"). */
export function extractDenomination(text: string | null | undefined): string | null {
	if (!text) return null;
	const lower = text.toLowerCase();
	for (const denom of DENOMINATIONS) {
		// `\b<denom>s?\b`, a space matching any \s - scanned, not a runtime-built RegExp (RCX-142).
		const word = findWholeWord(lower, denom, true);
		if (word !== null) return word.charAt(0).toUpperCase() + word.slice(1);
	}
	return null;
}

/**
 * The date half of `^(.+?),\s*(<date>)$` (i), with the retired pattern's adjacent `\s*` pairs
 * folded into one (`\s*(?:BC|AD)?\s*` became `\s*(?:(?:BC|AD)\s*)?` - the same language, no
 * O(n²) split of one whitespace run between two quantifiers; RCX-142). Anchored both ends.
 */
const RULER_DATE_SUFFIX =
	/^\s*((?:(?:ND|CIRCA|C\.)\s*)?\d{1,4}\s*(?:(?:BC|AD)\s*)?[-–—]\s*\d{1,4}\s*(?:BC|AD)?|\d{3,4}\s*(?:BC|AD))$/i;

/**
 * `^(.+?),\s*(<date>)$` on one segment, without the lazy `(.+?)` retrying every comma: a date
 * holds no comma, so only the LAST comma can start it, and `.` (the ruler) holds no line
 * terminator.
 */
function matchRulerAndDate(segment: string): { ruler: string; datePeriod: string } | null {
	const comma = segment.lastIndexOf(',');
	if (comma < 1) return null;
	const ruler = segment.slice(0, comma);
	if (hasLineTerminator(ruler)) return null;
	const datePeriod = RULER_DATE_SUFFIX.exec(segment.slice(comma + 1))?.[1];
	return datePeriod === undefined ? null : { ruler: ruler.trim(), datePeriod: datePeriod.trim() };
}

/**
 * Many Biddr coin descriptions start "COUNTRY/ISSUER. Ruler, date-range. ..." e.g.
 * "ENGLAND. Elizabeth I, 1558-1603." This is a heuristic, not guaranteed to match every
 * cataloguing style — callers should treat the result as best-effort.
 */
export function extractRulerAndDate(title: string | null | undefined): {
	ruler: string | null;
	datePeriod: string | null;
} {
	if (!title) return { ruler: null, datePeriod: null };
	const segments = title
		.split('.')
		.map((s) => s.trim())
		.filter(Boolean);
	for (const segment of segments) {
		const match = matchRulerAndDate(segment);
		if (match !== null) return match;
	}
	return { ruler: null, datePeriod: null };
}

/** What tells a date from a place in a heading's parenthesis. */
const HEADING_DATE = /\d\d|\bsiglos?\b/i;

/** The first sentence; a "." inside its parenthesis does not end it ("Augusto (27 a.C.-14 d.C.)."). */
function headingSentence(text: string): string {
	const first = text.split('.')[0] ?? '';
	const close = first.includes('(') && !first.includes(')') ? text.indexOf(')') : -1;
	const closesSentence = close !== -1 && (text[close + 1] ?? '.') === '.';
	return (closesSentence ? text.slice(0, close + 1) : first).trim();
}

/**
 * jesusvico.com and aureo.com open a description with "<Ruler/issuer> (<date range>)." - a date in
 * parentheses, on a listing card as on a lot's own page (RDA-1460). Only the first sentence is read,
 * and only a parenthesis that holds a number or a century is a date ("Hispania (Carthago Nova)" is a
 * place). The comma form of the other houses is the fallback.
 */
export function extractHeadingRulerAndDate(text: string | null | undefined): {
	ruler: string | null;
	datePeriod: string | null;
} {
	const heading = splitParenthesizedHeading(headingSentence(text ?? ''));
	if (heading === null || !HEADING_DATE.test(heading.datePeriod)) return extractRulerAndDate(text);
	return { ruler: heading.ruler.trim(), datePeriod: heading.datePeriod.trim() };
}

/**
 * Parses Biddr's timetable phrasing, e.g. "Tuesday, 18 August 2026, from 1:00 PM CEST" or
 * "Tuesday, 11 August 2026, from 2:00 PM CEST". Returns an ISO-ish string when the date portion
 * parses; falls back to the raw text so nothing is lost.
 */
export function parseBiddrDateText(text: string | null | undefined): string | null {
	if (!text) return null;
	const cleaned = cleanText(text);
	if (!cleaned) return null;

	const match = cleaned.match(
		/(\d{1,2}\s+[A-Za-z]+\s+\d{4})(?:,?\s*(?:from\s*)?(\d{1,2}:\d{2}\s*[AP]M))?/,
	);
	const datePart = match?.[1];
	if (datePart !== undefined) {
		const timePart = match?.[2] ?? '';
		const parsed = new Date(`${datePart} ${timePart}`.trim());
		if (!Number.isNaN(parsed.getTime())) {
			return parsed.toISOString();
		}
	}
	return cleaned;
}

/**
 * Parses a European-style date/time (e.g. jesusvico.com's "02/07/2026 11:00 CET") - DD/MM/YYYY,
 * optional HH:MM. Kept separate from parseBiddrDateText (English month names) for the same
 * ambiguity reason as parseEuropeanPrice above.
 */
export function parseEuropeanDateText(text: string | null | undefined): string | null {
	if (!text) return null;
	const cleaned = cleanText(text);
	if (!cleaned) return null;

	const match = cleaned.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
	if (!match) return cleaned;

	const [, day, month, year, hour, minute] = match;
	const parsed = new Date(
		Number(year),
		Number(month) - 1,
		Number(day),
		hour ? Number(hour) : 0,
		minute ? Number(minute) : 0,
	);
	return Number.isNaN(parsed.getTime()) ? cleaned : parsed.toISOString();
}

/** Extracts a query parameter's numeric/string value from a Biddr-style URL. */
export function getQueryParam(url: string, key: string): string | null {
	try {
		const parsed = new URL(url, 'https://www.biddr.com');
		return parsed.searchParams.get(key);
	} catch {
		// swallow:probe unparseable URL yields no query parameter
		return null;
	}
}

/** End of `\d+(?:[.,]\d+)?` from `start` (a digit), the optional decimal taken greedily. */
function decimalNumberEnd(text: string, start: number): number {
	const integerEnd = skipWhile(text, start, isDigitAt);
	const hasDecimal =
		(text[integerEnd] === '.' || text[integerEnd] === ',') && isDigitAt(text, integerEnd + 1);
	return hasDecimal ? skipWhile(text, integerEnd + 1, isDigitAt) : integerEnd;
}

/** `(?=\s|$|[,;)])` at `index`. */
function isWeightTerminatorAt(text: string, index: number): boolean {
	const character = text[index];
	return character === undefined || isWhitespaceAt(text, index) || ',;)'.includes(character);
}

/** `g\.?(?=\s|$|[,;)])` (i) at `index`: the `.` is optional, so either side of it may end the unit. */
function isGramUnitAt(text: string, index: number): boolean {
	if (text[index] !== 'g' && text[index] !== 'G') return false;
	return (
		(text[index + 1] === '.' && isWeightTerminatorAt(text, index + 2)) ||
		isWeightTerminatorAt(text, index + 1)
	);
}

/**
 * The first bare weight `(\d+(?:[.,]\d+)?)\s*g\.?(?=\s|$|[,;)])` (i) of `text` - "26.92 g.",
 * "6,75 g" - as its start index and raw amount; used by the jesusvico/aureo extractors and the
 * jesusvico design split. Scanned linearly (RCX-142: the retired regex re-scanned a digit run from
 * each digit, and its lookahead was unprovable by the ReDoS checker). Only the decimal-taking
 * reading can succeed when a decimal follows the integer - without it the unit would have to
 * start at the "." or ",".
 */
function findGramWeight(text: string): { start: number; amount: string } | null {
	return findAtRunStarts(text, isDigitAt, (start) => {
		const amountEnd = decimalNumberEnd(text, start);
		if (!isGramUnitAt(text, skipWhile(text, amountEnd, isWhitespaceAt))) return null;
		return { start, amount: text.slice(start, amountEnd) };
	});
}

/**
 * Where the number ending in the digit run at `start` begins as PRINTED: findGramWeight and
 * findMillimetreSize take the last two digit groups, so "3.110,35 g" was read as 110.35 (RDA-1422).
 * A separator is part of the number only with a digit before it ("AR.26,92 g" is 26,92).
 */
function printedAmountStart(text: string, start: number): number {
	let from = start;
	while (isDigitAt(text, from - 1) || (from > 1 && isGroupSeparatorBefore(text, from))) from -= 1;
	return from;
}

/** A "." or "," at `index - 1` with a digit before it. */
function isGroupSeparatorBefore(text: string, index: number): boolean {
	return (text[index - 1] === '.' || text[index - 1] === ',') && isDigitAt(text, index - 2);
}

/** The first bare weight of `text` as printed ("26.92", "3.110,35") and where it starts. */
export function findPrintedGrams(text: string): { start: number; amount: string } | null {
	const found = findGramWeight(text);
	if (found === null) return null;
	const start = printedAmountStart(text, found.start);
	return { start, amount: text.slice(start, found.start + found.amount.length) };
}

/** The first bare diameter of `text` as printed ("36.7"). */
export function findPrintedMillimetres(text: string): string | null {
	const found = findMillimetreSize(text);
	if (found === null) return null;
	return text.slice(printedAmountStart(text, found.start), found.start + found.amount.length);
}

/** The first bare `(\d+(?:[.,]\d+)?)\s*mm` (i) of `text` - "36.7 mm." (RCX-142). */
function findMillimetreSize(text: string): { start: number; amount: string } | null {
	return findAtRunStarts(text, isDigitAt, (start) => {
		const amountEnd = decimalNumberEnd(text, start);
		const unitStart = skipWhile(text, amountEnd, isWhitespaceAt);
		if (!startsWithIgnoreCase(text, unitStart, 'mm')) return null;
		return { start, amount: text.slice(start, amountEnd) };
	});
}

/** A metal code (AE, AR, AV, AU, BI, Æ) as a whole word - fixed-length, linear. */
const METAL_CODE = /\b(?:AE|AR|AV|AU|BI|Æ)\b/gi;

/** What may stand between a metal code and its weight: "AR. 26,92 g", "AE - 3 g". */
function isMetrologySeparatorAt(text: string, index: number): boolean {
	return isWhitespaceAt(text, index) || '.,;:-–('.includes(text[index] ?? 'x');
}

/** The last index before `index` that holds no whitespace, or -1. */
function lastPrintedBefore(text: string, index: number): number {
	let at = index - 1;
	while (at >= 0 && isWhitespaceAt(text, at)) at -= 1;
	return at;
}

/** It opens a sentence, and a "." or the end follows it, or a number: a size printed first ("AE 26 mm"). */
function opensMetrology(text: string, start: number, end: number): boolean {
	const before = lastPrintedBefore(text, start);
	if (before !== -1 && !'.;'.includes(text[before] as string)) return false;
	if (end === text.length || text[end] === '.') return true;
	return isDigitAt(text, skipWhile(text, end, isMetrologySeparatorAt));
}

/**
 * Where a jesusvico description's metrology tail starts: its first bare weight, or the metal code
 * before it: directly ("AR. 26,92 g"), or opening a sentence ("AR. MBC", "AE 26 mm. 12 g"). A code inside
 * a legend or a design ("VICTORIA AV G", "encima AE") is text of the reverse (RDA-1459: any of them
 * cut it short). Null when there is neither.
 */
export function findMetrologyStart(text: string): number | null {
	const weight = findPrintedGrams(text)?.start ?? null;
	for (const code of text.matchAll(METAL_CODE)) {
		if (weight !== null && code.index > weight) break;
		const end = code.index + code[0].length;
		if (skipWhile(text, end, isMetrologySeparatorAt) === weight) return code.index;
		if (opensMetrology(text, code.index, end)) return code.index;
	}
	return weight;
}

/**
 * `^(.+?)\s*\(([^)]+)\)$` - "Felipe II (1556-1598)" - without the regex's per-"(" rescans
 * (RCX-142: "a((((…" cost O(n²)). The date cannot hold a ")", so the "(" must follow the
 * second-to-last ")"; the lazy ruler takes the FIRST such "(" past index 0, ending where the
 * whitespace before that "(" begins. Later "(" only lengthen the ruler, so when the first one's
 * ruler holds a line terminator (`.` cannot match it) every later one fails as well. Untrimmed.
 */
function splitParenthesizedHeading(segment: string): { ruler: string; datePeriod: string } | null {
	const close = segment.length - 1;
	const open = headingOpenParenthesis(segment, close);
	if (open === -1) return null;
	const ruler = segment.slice(0, lazyRulerEnd(segment, open));
	return hasLineTerminator(ruler) ? null : { ruler, datePeriod: segment.slice(open + 1, close) };
}

/** The "(" opening the date of a heading whose last character `close` is ")", or -1. */
function headingOpenParenthesis(segment: string, close: number): number {
	if (close < 3 || segment[close] !== ')') return -1;
	const previousClose = segment.lastIndexOf(')', close - 1);
	const open = segment.indexOf('(', Math.max(previousClose + 1, 1));
	// The date `[^)]+` needs one character between "(" and ")".
	return open !== -1 && open <= close - 2 ? open : -1;
}

/** Where the lazy, non-empty `(.+?)` ruler ends: at the whitespace run before `open`, never at 0. */
function lazyRulerEnd(segment: string, open: number): number {
	let end = open;
	while (end > 1 && isWhitespaceAt(segment, end - 1)) end -= 1;
	return end;
}

/** `[\s-]` - between a catalogue name and its number. */
function isCitationSeparatorAt(text: string, index: number): boolean {
	return text[index] === '-' || isWhitespaceAt(text, index);
}

/** A letter or a digit of any script: what continues a catalogue number. */
const CODE_CHARACTER = /[\p{L}\p{N}]/u;
function isCodeCharacterAt(text: string, index: number): boolean {
	const character = text[index];
	return character !== undefined && CODE_CHARACTER.test(character);
}

/** A mark that joins two parts of one code ("44/5", "207-210", "207.5.1"); a "." only before a digit. */
function isCodeJointAt(text: string, index: number): boolean {
	if (text[index] === '.') return isDigitAt(text, index + 1);
	return '/-–'.includes(text[index] ?? 'x') && isCodeCharacterAt(text, index + 1);
}

/** The codes this tool can look up: a number, an optional sub-part, an optional letter ("44/5a"). */
const READABLE_CODE = /^\d+(?:[./]\d+)?[a-z]?$/i;

/** The code a description cites, as printed; `code` is null when its form is not one the tool reads. */
export interface CitedCode {
	printed: string;
	code: string | null;
}

/** The whole code printed at `start` (a digit), or null when no digit is there. */
function citedCodeAt(text: string, start: number): CitedCode | null {
	if (!isDigitAt(text, start)) return null;
	const end = skipWhile(
		text,
		start,
		(whole, index) => isCodeCharacterAt(whole, index) || isCodeJointAt(whole, index),
	);
	// "207(b)": the part in brackets belongs to the code, so 207 alone is another one
	const bracketed = /^\([\p{L}\p{N}]{1,8}\)/u.exec(text.slice(end, end + 10))?.[0] ?? '';
	const printed = text.slice(start, end) + bracketed;
	return { printed, code: READABLE_CODE.test(printed) ? printed : null };
}

/**
 * The code cited after catalogue `name` in `text` - the first `\b<name>[\s-]+<digit…>`,
 * "ACIP-1759" → "1759", "RIC 207b" → "207b" - as a scan, not a runtime-built RegExp the ReDoS
 * checker cannot see (RCX-142). `name` is matched literally, case-sensitively. The WHOLE code is
 * taken: cut to its digits, "207b" named another Type (RDA-1421).
 */
export function findCatalogueCode(text: string, name: string): CitedCode | null {
	for (const index of occurrencesOf(text, name)) {
		if (!isWordBoundaryAt(text, index)) continue;
		const separatorEnd = skipWhile(text, index + name.length, isCitationSeparatorAt);
		if (separatorEnd === index + name.length) continue;
		const cited = citedCodeAt(text, separatorEnd);
		if (cited !== null) return cited;
	}
	return null;
}

/** The scanners only the differential gate reads beside this module. */
export const __test = { findGramWeight, findMillimetreSize, splitParenthesizedHeading };

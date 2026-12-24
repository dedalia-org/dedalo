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

/** Extracts "Weight: 7.68g." style fields from free-text lot descriptions. */
/** Normalises a comma decimal ("7,68") to a period one ("7.68") - same fix jesusvico's own local
 * extractJesusvicoWeight/Diameter already apply, needed here too since biddr/sixbid/numisbids share
 * this extractor: parseLeadingNumber (index.ts) stops at the first non-period character, so an
 * un-normalised "7,68 g" silently became 7, not 7.68 (review item D1). */
function normalizeDecimalComma(value: string): string {
	return value.replace(',', '.');
}

export function extractWeight(text: string | null | undefined): string | null {
	if (!text) return null;
	const value = text.match(/weight[:\s]*([\d.,]+\s*(?:g|gr|grams?|grammes?|kg))\b/i)?.[1];
	return value !== undefined ? normalizeDecimalComma(value.trim()) : null;
}

export function extractDiameter(text: string | null | undefined): string | null {
	if (!text) return null;
	const value = text.match(/diameter[:\s]*([\d.,]+\s*mm)\b/i)?.[1];
	return value !== undefined ? normalizeDecimalComma(value.trim()) : null;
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
export function findGramWeight(text: string): { start: number; amount: string } | null {
	return findAtRunStarts(text, isDigitAt, (start) => {
		const amountEnd = decimalNumberEnd(text, start);
		if (!isGramUnitAt(text, skipWhile(text, amountEnd, isWhitespaceAt))) return null;
		return { start, amount: text.slice(start, amountEnd) };
	});
}

/** The amount of the first bare `(\d+(?:[.,]\d+)?)\s*mm` (i) of `text` - "36.7 mm." (RCX-142). */
export function findMillimetreSize(text: string): string | null {
	return findAtRunStarts(text, isDigitAt, (start) => {
		const amountEnd = decimalNumberEnd(text, start);
		const unitStart = skipWhile(text, amountEnd, isWhitespaceAt);
		return startsWithIgnoreCase(text, unitStart, 'mm') ? text.slice(start, amountEnd) : null;
	});
}

/** A metal code (AE, AR, AV, AU, BI, Æ) as a whole word - fixed-length, linear. */
const METAL_CODE = /\b(?:AE|AR|AV|AU|BI|Æ)\b/i;

/**
 * Where a jesusvico description's metrology tail starts: the leftmost of a metal code or a bare
 * weight - the retired `\b(?:AE|…)\b|\d+(?:[.,]\d+)?\s*g\.?(?=…)` (i), whose match index is the
 * smaller of its two alternatives' (RCX-142). Null when there is neither.
 */
export function findMetrologyStart(text: string): number | null {
	const metalCode = METAL_CODE.exec(text)?.index;
	const weight = findGramWeight(text)?.start;
	if (metalCode === undefined) return weight ?? null;
	return weight === undefined ? metalCode : Math.min(metalCode, weight);
}

/**
 * `^(.+?)\s*\(([^)]+)\)$` - "Felipe II (1556-1598)" - without the regex's per-"(" rescans
 * (RCX-142: "a((((…" cost O(n²)). The date cannot hold a ")", so the "(" must follow the
 * second-to-last ")"; the lazy ruler takes the FIRST such "(" past index 0, ending where the
 * whitespace before that "(" begins. Later "(" only lengthen the ruler, so when the first one's
 * ruler holds a line terminator (`.` cannot match it) every later one fails as well. Untrimmed.
 */
export function splitParenthesizedHeading(
	segment: string,
): { ruler: string; datePeriod: string } | null {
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

/** `\d+(?:[./]\d+)?` from `start`, or null when no digit is there. */
function citationNumberAt(text: string, start: number): string | null {
	if (!isDigitAt(text, start)) return null;
	const integerEnd = skipWhile(text, start, isDigitAt);
	const hasPart =
		(text[integerEnd] === '.' || text[integerEnd] === '/') && isDigitAt(text, integerEnd + 1);
	return text.slice(start, hasPart ? skipWhile(text, integerEnd + 1, isDigitAt) : integerEnd);
}

/**
 * The number cited after catalogue `name` in `text` - the first `\b<name>[\s-]+(\d+(?:[./]\d+)?)`,
 * "ACIP-1759" → "1759" - as a scan, not a runtime-built RegExp the ReDoS checker cannot see
 * (RCX-142). `name` is matched literally, case-sensitively, as the escaped pattern was.
 */
export function findCatalogueCode(text: string, name: string): string | null {
	for (const index of occurrencesOf(text, name)) {
		if (!isWordBoundaryAt(text, index)) continue;
		const separatorEnd = skipWhile(text, index + name.length, isCitationSeparatorAt);
		if (separatorEnd === index + name.length) continue;
		const code = citationNumberAt(text, separatorEnd);
		if (code !== null) return code;
	}
	return null;
}

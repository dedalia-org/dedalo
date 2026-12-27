/**
 * TAG MARKS STORED WITH THEIR CHARACTERS ENCODED (`&#91;person-…&#93;`, `&lbrack;`, `&amp;#91;`…).
 *
 * The mark grammar reads literal brackets only, but a page shows an encoded mark as text, address
 * included. These doors find the marks as a reader ends up seeing them and edit the STORED text, so
 * every other entity stays as written (WC-2026-12-24-diffusion-plain-text-values, addendum
 * 2026-12-26). Literal marks belong to the core doors (`withholdRefusedTagAddresses`, `deleteMarks`).
 */

import {
	type SvgTagReachable,
	withholdRefusedTagAddresses,
} from '../../core/components/component_text_area/tag_html.ts';
import { type MarkMatch, type MarkShape, scanMarks } from '../../core/resolve/tr_mark_scan.ts';
import {
	DRAW_SHAPE,
	GEO_SHAPE,
	INDEX_SHAPE,
	LANG_SHAPE,
	NOTE_SHAPE,
	PAGE_SHAPE,
	PERSON_SHAPE,
	REFERENCE_SHAPE,
	SVG_SHAPE,
	TC_PATTERN,
} from '../../core/resolve/tr_marks.ts';

const SHAPES: readonly MarkShape[] = [
	INDEX_SHAPE,
	REFERENCE_SHAPE,
	SVG_SHAPE,
	DRAW_SHAPE,
	GEO_SHAPE,
	PAGE_SHAPE,
	PERSON_SHAPE,
	NOTE_SHAPE,
	LANG_SHAPE,
];

/** The named references of the characters a mark or its payload is written with. */
const NAMED: ReadonlyMap<string, string> = new Map([
	['lbrack', '['],
	['lsqb', '['],
	['rbrack', ']'],
	['rsqb', ']'],
	['lcub', '{'],
	['lbrace', '{'],
	['rcub', '}'],
	['rbrace', '}'],
	['colon', ':'],
	['comma', ','],
	['sol', '/'],
	['lowbar', '_'],
	['UnderBar', '_'],
	['apos', "'"],
	['quot', '"'],
	['QUOT', '"'],
	['amp', '&'],
	['AMP', '&'],
	['nbsp', '\u00a0'],
]);

/** A character reference after its `&`; browsers accept a numeric one without `;`. */
const REFERENCE_BODY = /(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/iy;

/** A span of the stored text. */
interface Span {
	start: number;
	end: number;
}

interface EncodedMark extends Span {
	/** The mark with its references decoded. */
	mark: string;
	payload: Span;
}

function codePointText(digits: string, radix: number): string | undefined {
	const code = Number.parseInt(digits, radix);
	return code > 0x10ffff ? undefined : String.fromCodePoint(code);
}

/** The character a reference body at `at` names, or null. */
function referenceAt(text: string, at: number): { char: string; end: number } | null {
	REFERENCE_BODY.lastIndex = at;
	const match = REFERENCE_BODY.exec(text);
	if (match === null) return null;
	const [, hex, decimal, name] = match;
	const char =
		name !== undefined
			? NAMED.get(name)
			: codePointText(hex ?? (decimal as string), hex === undefined ? 10 : 16);
	return char === undefined ? null : { char, end: REFERENCE_BODY.lastIndex };
}

/** The `&` at `start` read as deep as it is encoded: `&amp;#91;` is `[` too. */
function characterAt(text: string, start: number): { char: string; end: number } {
	let read = { char: '&', end: start + 1 };
	while (read.char === '&') {
		const next = referenceAt(text, read.end);
		if (next === null) break;
		read = next;
	}
	return read;
}

/** The text with its references decoded, and where each of its characters starts in the stored one. */
function decodedView(text: string): { view: string; origins: number[] } {
	const parts: string[] = [];
	const origins: number[] = [];
	let at = 0;
	while (at < text.length) {
		const found = text.indexOf('&', at);
		const plainEnd = found === -1 ? text.length : found;
		parts.push(text.slice(at, plainEnd));
		for (; at < plainEnd; at++) origins.push(at);
		if (found === -1) break;
		const { char, end } = characterAt(text, found);
		parts.push(char);
		for (let unit = 0; unit < char.length; unit++) origins.push(found);
		at = end;
	}
	origins.push(text.length);
	return { view: parts.join(''), origins };
}

type FoundMark = Pick<MarkMatch, 'start' | 'end' | 'mark' | 'payload'>;

function marksIn(view: string): FoundMark[] {
	const timecodes = [...view.matchAll(TC_PATTERN)].map((match) => ({
		start: match.index,
		end: match.index + match[0].length,
		mark: match[0],
		payload: undefined,
	}));
	return [...timecodes, ...SHAPES.flatMap((shape) => scanMarks(view, shape))];
}

/** Every mark of `text` with at least one encoded character. */
function encodedMarksOf(text: string): EncodedMark[] {
	if (!text.includes('&')) return [];
	const { view, origins } = decodedView(text);
	const storedSpan = (start: number, end: number): Span => ({
		start: origins[start] as number,
		end: origins[end] as number,
	});
	return marksIn(view).flatMap(({ start, end, mark, payload = '' }) => {
		const span = storedSpan(start, end);
		if (text.slice(span.start, span.end) === mark) return [];
		const payloadEnd = end - ':data]'.length;
		return [{ ...span, mark, payload: storedSpan(payloadEnd - payload.length, payloadEnd) }];
	});
}

/** `text` without the spans, which may overlap. */
function withoutSpans(text: string, spans: readonly Span[]): string {
	let out = '';
	let kept = 0;
	for (const { start, end } of [...spans].sort((a, b) => a.start - b.start)) {
		if (start > kept) out += text.slice(kept, start);
		kept = Math.max(kept, end);
	}
	return out + text.slice(kept);
}

/** `text` with the payload of every encoded mark emptied when the core door would empty it. */
export async function withholdEncodedMarkAddresses(
	text: string,
	reachable: SvgTagReachable,
): Promise<string> {
	const withheld: Span[] = [];
	for (const { mark, payload } of encodedMarksOf(text)) {
		if ((await withholdRefusedTagAddresses(mark, reachable)) !== mark) withheld.push(payload);
	}
	return withoutSpans(text, withheld);
}

/** `text` without its encoded marks. */
export function deleteEncodedMarks(text: string): string {
	return withoutSpans(text, encodedMarksOf(text));
}

/** The address door of a public text: literal marks and encoded ones. */
export async function withholdMarkAddresses(
	text: string,
	reachable: SvgTagReachable,
): Promise<string> {
	return withholdEncodedMarkAddresses(
		await withholdRefusedTagAddresses(text, reachable),
		reachable,
	);
}

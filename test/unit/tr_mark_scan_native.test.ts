/**
 * THE LINEAR TAG-MARK SCANNER (RCD-02b) — src/core/resolve/tr_mark_scan.ts.
 *
 * Every server door that reads Dédalo transcription marks used to run PHP's
 * lazy `-data:(.*?):data` regexes: one long line of unterminated openers made
 * each door O(n²) (measured 256 KB ≈ 1.4–4 s, red on the regex doors). Now one
 * scanner, one shape per family.
 *  - THE PAYLOAD GRAMMAR IS PHP PCRE's (owner 2026-12-13, "match PHP: only \n
 *    ends"): every retired regex below reads its `.` as `[^\n]` — `\r`, U+2028,
 *    U+2029 are payload bytes, only `\n` ends one. The JS `.` (refusing all four)
 *    was the grammar until then; a scanner back on it is red here.
 *  - Part A: each retired regex, VERBATIM save that `.`, is the oracle of its shape — same
 *    match list (start, end, every capture incl. `undefined`) on 20 000 seeded
 *    texts per entry, non-vacuous per entry;
 *  - Part B: each door's retired BODY (kept below as the oracle) vs the door
 *    today, 5 000 seeded texts each — the sequential per-family passes and their
 *    order are part of the behaviour;
 *  - Part C: every door is linear on hostile input.
 * Pure: no DB, no I/O.
 */

import { describe, expect, test } from 'bun:test';
import {
	extractTagLocators,
	tagPayloadHits,
} from '../../src/core/components/component_text_area/tag_grammar.ts';
import {
	addTagImgOnTheFly,
	mapDataText,
} from '../../src/core/components/component_text_area/tag_html.ts';
import { cleanTextForSubtitles } from '../../src/core/media/tools/subtitles.ts';
import {
	decodeHtmlSpecialChars,
	stripTags,
	stripTagsExcept,
} from '../../src/core/resolve/html_text.ts';
import {
	type MarkMatch,
	type MarkShape,
	markShape,
	scanMarks,
	stripMarks,
} from '../../src/core/resolve/tr_mark_scan.ts';
import {
	DRAW_SHAPE,
	deleteMarks,
	GEO_SHAPE,
	INDEX_IN_SHAPE,
	INDEX_OUT_SHAPE,
	INDEX_SHAPE,
	LANG_SHAPE,
	markShapeById,
	NOTE_SHAPE,
	PAGE_SHAPE,
	PERSON_SHAPE,
	REFERENCE_IN_SHAPE,
	REFERENCE_OUT_SHAPE,
	REFERENCE_SHAPE,
	SVG_SHAPE,
	tagStatistics,
	tcToSeconds,
} from '../../src/core/resolve/tr_marks.ts';
import { fragmentFromTag } from '../../src/core/section/indexation_grid.ts';
import { escapeHtml } from '../../src/core/security/html_escape.ts';
import { __test as babel } from '../../src/core/tools/babel.ts';

const { addBabelNotransTags } = babel;

// ---------------------------------------------------------------------------
// The seeded text generator
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const LOCATOR = "{'section_tipo':'test3','section_id':'1'}";

/** Every grammar piece: types, `/`, ids 1..7 digits, label edges, delimiters, line terminators. */
const PIECES: readonly string[] = [
	'[',
	']',
	'/',
	'-',
	'x',
	'ab',
	' ',
	'<p>',
	'&amp;',
	'index',
	'svg',
	'draw',
	'geo',
	'page',
	'person',
	'note',
	'reference',
	'lang',
	'a',
	'n',
	'd',
	'r',
	'b',
	'1',
	'7',
	'12',
	'70',
	'123456',
	'1234567',
	'-data:',
	':data',
	':data]',
	'data:',
	'-x-data:',
	'-lbl-data:',
	'--data:',
	'-data::data]',
	'-ab]cd]',
	'ab]',
	'-ab',
	']cd',
	'\n',
	'\r',
	'\u2028',
	'\u2029',
	'L'.repeat(21),
	'L'.repeat(22),
	'L'.repeat(23),
	`-${'M'.repeat(22)}`,
	`-${'M'.repeat(23)}`,
	LOCATOR,
	'[TC_00:01:02.5_TC]',
	'[TC_1:2:3_TC]',
	'TC_',
	'[index-a-1',
	'[index-n-1',
	'[/index-n-1',
	'[/index-d-7',
	'[index-r-7',
	'[index-d-1',
	'[index-n-70',
	'[svg-b-12',
	'[svg-a-1',
	'[draw-a-3',
	'[geo-n-4',
	'[page-a-5',
	'[person-a-',
	'[person-b-9',
	'[note-a-1',
	'[note-b-2',
	'[reference-n-3',
	'[/reference-a-3',
	'[lang-a-6',
	'[/svg-a-1',
	'[/person-a-',
	'[/lang-a-1',
	'[/page-a-1',
	'[index-a-1234567',
];

const TYPES = ['index', 'svg', 'draw', 'geo', 'page', 'person', 'note', 'reference', 'lang'];
const STATES = ['a', 'b', 'd', 'n', 'r'];
const IDS = ['', '1', '3', '7', '70', '123456', '1234567'];
const TAILS = [
	']',
	'-x]',
	'-data:',
	'-x-data:',
	'--data:',
	'-ab]cd]',
	`-data:${LOCATOR}:data]`,
	`-x-data:${LOCATOR}:data]`,
	':data]',
];

/** A random structured mark head (+ a tail piece): most matches are born here. */
function randomHead(random: () => number): string {
	const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
	const slash = random() < 0.3 ? '/' : '';
	return `[${slash}${pick(TYPES)}-${pick(STATES)}-${pick(IDS)}${pick(TAILS)}`;
}

function randomText(random: () => number, maxPieces: number): string {
	const count = 1 + Math.floor(random() * maxPieces);
	let text = '';
	for (let i = 0; i < count; i++) {
		text += random() < 0.35 ? randomHead(random) : PIECES[Math.floor(random() * PIECES.length)];
	}
	return text;
}

function seededTexts(seed: number, count: number, maxPieces = 24): string[] {
	const random = mulberry32(seed);
	return Array.from({ length: count }, () => randomText(random, maxPieces));
}

/** Texts biased to the indexation-grid composite: opens and closes of ONE id, lines, payloads. */
function fragmentTexts(seed: number, count: number, id: string): string[] {
	const random = mulberry32(seed);
	const pieces = [
		`[index-n-${id}]`,
		`[index-a-${id}-x-data:${LOCATOR}:data]`,
		`[/index-n-${id}]`,
		`[/index-d-${id}-y-data:z:data]`,
		`[index-n-${id}-x-data:`,
		`[/index-n-${id}-x-data:`,
		`[index-n-${id}0]`,
		`[/index-n-${id}-ab]cd]`,
		'&amp;lt;b&amp;gt;',
		' txt ',
	];
	return Array.from({ length: count }, () => {
		const n = 1 + Math.floor(random() * 12);
		let text = '';
		for (let i = 0; i < n; i++) {
			const roll = random();
			text +=
				roll < 0.5
					? (pieces[Math.floor(random() * pieces.length)] as string)
					: roll < 0.75
						? randomHead(random)
						: (PIECES[Math.floor(random() * PIECES.length)] as string);
		}
		return text;
	});
}

// ---------------------------------------------------------------------------
// Part A — every retired regex is the oracle of its shape
// ---------------------------------------------------------------------------

type Groups = (string | undefined)[];
type Projection = (match: MarkMatch) => Groups;

/** `(-label-data:payload:data)?` — the joint group. */
const grp = (m: MarkMatch) =>
	m.label === undefined ? undefined : `-${m.label}-data:${m.payload}:data`;
/** `(-label)?` */
const lblGrp = (m: MarkMatch) => (m.label === undefined ? undefined : `-${m.label}`);
/** `(-data:payload:data)?` */
const payGrp = (m: MarkMatch) => (m.payload === undefined ? undefined : `-data:${m.payload}:data`);

const joint: Projection = (m) => [m.type, m.state, m.id, grp(m), m.label, m.payload];
const jointOuter: Projection = (m) => [m.mark, ...joint(m)];
const labelOptional: Projection = (m) => [m.type, m.state, m.id, lblGrp(m), m.label, m.payload];
const labelOptionalOuter: Projection = (m) => [m.mark, ...labelOptional(m)];
const person: Projection = (m) => [m.type, m.state, m.id, m.label, m.payload];
const personOuter: Projection = (m) => [m.mark, ...person(m)];

interface OracleEntry {
	name: string;
	regex: RegExp;
	shape: MarkShape;
	project: Projection;
}

const SVG_L = /\[(svg)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g;
const GRID_LABEL_THEN = (type: string, min: 0 | 1) =>
	markShape({
		types: [type],
		slash: 'optional',
		idMinDigits: min,
		tail: 'labelThenOptional',
	});

/** The retired regexes, verbatim (tr_marks, DELETE_PATTERNS, babel, subtitles, tag_html, resolver, grid). */
const ORACLES: OracleEntry[] = [
	{
		name: 'tr_marks INDEX_IN_PATTERN :21 / tag_html :278',
		regex: /(\[(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g,
		shape: INDEX_IN_SHAPE,
		project: jointOuter,
	},
	{
		name: 'tr_marks INDEX_OUT_PATTERN :25 / tag_html :294',
		regex: /(\[\/(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g,
		shape: INDEX_OUT_SHAPE,
		project: jointOuter,
	},
	{
		name: 'DELETE_PATTERNS index / subtitles :57',
		regex: /\[\/{0,1}(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\]/g,
		shape: INDEX_SHAPE,
		project: joint,
	},
	{
		name: 'DELETE_PATTERNS svg / babel :52',
		regex: SVG_L,
		shape: SVG_SHAPE,
		project: labelOptional,
	},
	{
		name: 'DELETE_PATTERNS draw',
		regex: /\[(draw)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g,
		shape: DRAW_SHAPE,
		project: labelOptional,
	},
	{
		name: 'DELETE_PATTERNS geo / babel :53',
		regex: /\[(geo)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g,
		shape: GEO_SHAPE,
		project: labelOptional,
	},
	{
		name: 'DELETE_PATTERNS page / babel :54',
		regex: /\[(page)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\]/g,
		shape: PAGE_SHAPE,
		project: joint,
	},
	{
		name: 'DELETE_PATTERNS person / babel :55',
		regex: /\[(person)-([a-z])-([0-9]{0,6})-([^-]{0,22})-data:([^\n]*?):data\]/g,
		shape: PERSON_SHAPE,
		project: person,
	},
	{
		name: 'tr_marks NOTE_PATTERN :82 / DELETE_PATTERNS note',
		regex: /\[(note)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g,
		shape: NOTE_SHAPE,
		project: labelOptional,
	},
	{
		name: 'DELETE_PATTERNS reference / babel :58 / resolver :1140',
		regex: /\[\/{0,1}(reference)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\]/g,
		shape: REFERENCE_SHAPE,
		project: joint,
	},
	{
		name: 'DELETE_PATTERNS lang',
		regex: /\[(lang)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g,
		shape: LANG_SHAPE,
		project: labelOptional,
	},
	{
		name: 'tag_html reference in :310',
		regex: /(\[(reference)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g,
		shape: REFERENCE_IN_SHAPE,
		project: jointOuter,
	},
	{
		name: 'tag_html reference out :319',
		regex: /(\[\/(reference)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g,
		shape: REFERENCE_OUT_SHAPE,
		project: jointOuter,
	},
	{
		name: 'tag_html SVG_MARK_PATTERN :80',
		regex: /(\[(svg)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/g,
		shape: SVG_SHAPE,
		project: labelOptionalOuter,
	},
	{
		name: 'tag_html page :383',
		regex: /(\[(page)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g,
		shape: PAGE_SHAPE,
		project: jointOuter,
	},
	{
		name: 'tag_html person :399',
		regex: /(\[(person)-([a-z])-([0-9]{0,6})-([^-]{0,22})-data:([^\n]*?):data\])/g,
		shape: PERSON_SHAPE,
		project: personOuter,
	},
	{
		name: 'tag_html note :414',
		regex: /(\[(note)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/g,
		shape: NOTE_SHAPE,
		project: labelOptionalOuter,
	},
	{
		name: 'tr_marks markPatternById(index, 7) :65',
		regex: /\[\/{0,1}index-[a-z]-7(-[^-]{0,22}-data:[^\n]*?:data)?\]/g,
		shape: markShapeById('index', '7'),
		project: (m) => [grp(m)],
	},
	{
		name: 'tr_marks markPatternById(reference, 3) :65',
		regex: /\[\/{0,1}reference-[a-z]-3(-[^-]{0,22}-data:[^\n]*?:data)?\]/g,
		shape: markShapeById('reference', '3'),
		project: (m) => [grp(m)],
	},
	{
		name: "tr_marks indexStatePattern('d') :71",
		regex: /\[\/{0,1}(index)-d-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\]/g,
		shape: markShape({ types: ['index'], slash: 'optional', state: 'd', tail: 'group' }),
		project: (m) => [m.type, m.id, grp(m), m.label, m.payload],
	},
	{
		name: "tr_marks noteStatePattern('a') :86",
		regex: /(\[(note)-(a)-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/g,
		shape: markShape({ types: ['note'], slash: 'none', state: 'a', tail: 'labelOptional' }),
		project: labelOptionalOuter,
	},
	{
		name: 'tag_grammar dataMarkerPattern(page) :321',
		regex: /\[page-[a-z]-[0-9]{1,6}-[^-]{0,22}-data:([^\n]*?):data\]/g,
		shape: markShape({ types: ['page'], slash: 'none', tail: 'labelRequired' }),
		project: (m) => [m.payload],
	},
	{
		name: 'indexation_grid deleteMarks :832 (index|geo|page|note|draw|reference)',
		regex:
			/\[\/?(index|geo|page|note|draw|reference)-[a-z]-[0-9]{1,6}(-[^-]{0,22})?(-data:[^\n]*?:data)?\]/g,
		shape: markShape({
			types: ['index', 'geo', 'page', 'note', 'draw', 'reference'],
			slash: 'optional',
			tail: 'bothOptional',
		}),
		project: (m) => [m.type, lblGrp(m), payGrp(m)],
	},
	{
		name: 'indexation_grid deleteMarks :835 person',
		regex: /\[\/?person-[a-z]-[0-9]{0,6}-[^-]{0,22}(-data:[^\n]*?:data)?\]/g,
		shape: GRID_LABEL_THEN('person', 0),
		project: (m) => [payGrp(m)],
	},
	{
		name: 'indexation_grid deleteMarks :836 lang',
		regex: /\[\/?lang-[a-z]-[0-9]{1,6}-[^-]{0,22}(-data:[^\n]*?:data)?\]/g,
		shape: GRID_LABEL_THEN('lang', 1),
		project: (m) => [payGrp(m)],
	},
	{
		name: 'indexation_grid deleteMarks :837 svg',
		regex: /\[\/?svg-[a-z]-[0-9]{1,6}(-[^-]{0,22})?(-data:[^\n]*?:data)?\]/g,
		shape: markShape({ types: ['svg'], slash: 'optional', tail: 'bothOptional' }),
		project: (m) => [lblGrp(m), payGrp(m)],
	},
];

function regexMatches(regex: RegExp, text: string): Groups[] {
	return [...text.matchAll(regex)].map((m) => [
		String(m.index),
		String((m.index ?? 0) + m[0].length),
		...m.slice(1),
	]);
}

function scannerMatches(shape: MarkShape, project: Projection, text: string): Groups[] {
	return scanMarks(text, shape).map((m) => [String(m.start), String(m.end), ...project(m)]);
}

describe('Part A — each shape is match-identical to the regex it retired', () => {
	for (const entry of ORACLES) {
		test(`${entry.name}: 20 000 seeded texts`, () => {
			let matched = 0;
			for (const text of seededTexts(0xd3da1 + entry.name.length, 20_000)) {
				const expected = regexMatches(entry.regex, text);
				const actual = scannerMatches(entry.shape, entry.project, text);
				if (JSON.stringify(actual) !== JSON.stringify(expected)) {
					throw new Error(
						`${entry.name} diverged on ${JSON.stringify(text)}\nregex:   ${JSON.stringify(expected)}\nscanner: ${JSON.stringify(actual)}`,
					);
				}
				if (expected.length > 0) matched++;
			}
			// non-vacuity: the fuzz reaches this family's matches
			expect(matched).toBeGreaterThan(200);
		});
	}

	test('hand edges: empty payload, label-greedy, line terminators, shorter label before ], ids', () => {
		const edges = [
			'[svg-a-1-data::data]',
			'[index-a-1--data::data]',
			'[svg-a-1-data:x:data]-data:y:data]',
			'[svg-a-1-lbl-data:x-data:y:data]',
			'[note-a-1-data:a\nb:data]',
			'[note-a-1-data:a\rb:data]',
			'[note-a-1-data:a\u2028b:data]',
			'[note-a-1-data:a\u2029b:data]',
			'[note-a-1-l\nb-data:x:data]',
			'[person-a--x-data:y:data]',
			'[person-a-1234567-x-data:y:data]',
			'[index-a-1-ab]cd]',
			'[/svg-a-1-ab]cd]',
			`[index-a-1-${'L'.repeat(22)}-data:x:data]`,
			`[index-a-1-${'L'.repeat(23)}-data:x:data]`,
			`[/index-n-1-${'L'.repeat(22)}]x]`,
			'[index-a-1-data:x\n:data][index-a-2]',
		];
		for (const entry of ORACLES) {
			for (const text of edges) {
				expect(scannerMatches(entry.shape, entry.project, text)).toEqual(
					regexMatches(entry.regex, text),
				);
			}
		}
	});
});

// ---------------------------------------------------------------------------
// Part B — each door against its retired body
// ---------------------------------------------------------------------------

/** The retired tr_marks DELETE_PATTERNS, verbatim. */
const OLD_DELETE_PATTERNS: RegExp[] = [
	/\[TC_[0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(\.[0-9]{1,3})?_TC\]/g,
	/\[\/{0,1}(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\]/g,
	/\[(svg)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g,
	/\[(draw)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g,
	/\[(geo)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g,
	/\[(page)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\]/g,
	/\[(person)-([a-z])-([0-9]{0,6})-([^-]{0,22})-data:([^\n]*?):data\]/g,
	/\[(note)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g,
	/\[\/{0,1}(reference)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\]/g,
	/\[(lang)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g,
];

function oldDeleteMarks(text: string, keepTimecodes = false): string {
	let clean = text;
	for (const pattern of keepTimecodes ? OLD_DELETE_PATTERNS.slice(1) : OLD_DELETE_PATTERNS) {
		clean = clean.replace(pattern, '');
	}
	return clean;
}

/** The mark scan is what is compared: the line-break law is RDA-1685's, here as a regex. */
function oldCleanTextForSubtitles(text: string): string {
	const broken = text.replace(
		/<\/?(?:p|br|div|li|ul|ol|blockquote|h[1-6]|table|tr|td|th)\b[^>]*>/gi,
		'\n',
	);
	let out = stripTagsExcept(broken.replace(/[\r\n]+/g, ' '), ['strong', 'em']);
	out = out.replaceAll('<strong>', '<b>').replaceAll('</strong>', '</b>');
	out = out.replaceAll('<em>', '<i>').replaceAll('</em>', '</i>');
	out = out.replace(/&nbsp;| /g, ' ');
	return oldDeleteMarks(out, true);
}

function oldTagStatistics(rawText: string): unknown {
	const all = (pattern: RegExp) => [...rawText.matchAll(pattern)];
	const tc = all(/\[TC_([0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(\.[0-9]{1,3})?)_TC\]/g);
	const arTcWrong: string[] = [];
	let previous: number | null = null;
	for (const match of tc) {
		const seconds = tcToSeconds(match[1] ?? '');
		if (previous !== null && seconds < previous) arTcWrong.push(match[1] ?? '');
		previous = seconds;
	}
	const indexIn = all(/(\[(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g);
	const indexOut = all(/(\[\/(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g);
	const inStates = indexIn.map((m) => m[3] ?? '');
	const outStates = indexOut.map((m) => m[3] ?? '');
	const missingIn = indexOut.filter((m) => !inStates.includes(m[3] ?? ''));
	const missingOut = indexIn.filter((m) => !outStates.includes(m[3] ?? ''));
	const ids = new Set([...indexIn, ...indexOut].map((m) => m[4] ?? ''));
	const state = (letter: string) =>
		new RegExp(
			`\\[\\/{0,1}(index)-${letter}-([0-9]{1,6})(-([^-]{0,22})-data:([^\\n]*?):data)?\\]`,
			'g',
		);
	const note = (letter: string) =>
		new RegExp(`(\\[(note)-(${letter})-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\\n]*?):data\\])`, 'g');
	const deleted = new Set(all(state('d')).map((m) => m[2] ?? ''));
	const toReview = new Set(all(state('r')).map((m) => m[1] ?? ''));
	let clean = oldDeleteMarks(rawText.trim());
	clean = decodeHtmlSpecialChars(stripTags(clean), { nbsp: ' ' });
	return {
		total_tc: tc.length,
		ar_tc_wrong: arTcWrong,
		total_index: ids.size,
		total_missing_tags: missingIn.length + missingOut.length + deleted.size,
		total_to_review_tags: toReview.size,
		total_private_notes: all(note('a')).length,
		total_public_notes: all(note('b')).length,
		total_chars: [...clean].length,
		total_chars_no_spaces: [...clean.replace(/[ \n]/g, '').replace(/ /g, '')].length,
		total_real_chars: [...rawText].length,
	};
}

/** The retired babel BABEL_PROTECTED_PATTERNS, verbatim, in order. */
const OLD_BABEL_PATTERNS: RegExp[] = [
	/(\[(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g,
	/(\[\/(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/g,
	/\[TC_([0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(\.[0-9]{1,3})?)_TC\]/g,
	/\[(svg)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g,
	/\[(geo)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g,
	/\[(page)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\]/g,
	/\[(person)-([a-z])-([0-9]{0,6})-([^-]{0,22})-data:([^\n]*?):data\]/g,
	/\[(note)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\]/g,
	/\[\/{0,1}(reference)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\]/g,
];

function oldBabel(text: string): string {
	let out = text;
	for (const pattern of OLD_BABEL_PATTERNS) {
		out = out.replace(pattern, '<apertium-notrans>$&</apertium-notrans>');
	}
	return out;
}

function oldTagPayloadHits(
	text: string,
	tags: readonly string[],
): { at: number; payload: string }[] {
	const hits: { at: number; payload: string }[] = [];
	for (const type of tags) {
		const label = type === 'page' ? '-[^-]{0,22}' : '(?:-[^-]{0,22})?';
		const pattern = new RegExp(`\\[${type}-[a-z]-[0-9]{1,6}${label}-data:([^\\n]*?):data\\]`, 'g');
		for (const match of text.matchAll(pattern)) {
			hits.push({ at: match.index ?? 0, payload: match[1] ?? '' });
		}
	}
	return hits.sort((left, right) => left.at - right.at);
}

function oldGridDeleteMarks(text: string): string {
	return text
		.replace(/\[TC_[0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(\.[0-9]{1,3})?_TC\]/g, '')
		.replace(
			/\[\/?(index|geo|page|note|draw|reference)-[a-z]-[0-9]{1,6}(-[^-]{0,22})?(-data:[^\n]*?:data)?\]/g,
			'',
		)
		.replace(/\[\/?person-[a-z]-[0-9]{0,6}-[^-]{0,22}(-data:[^\n]*?:data)?\]/g, '')
		.replace(/\[\/?lang-[a-z]-[0-9]{1,6}-[^-]{0,22}(-data:[^\n]*?:data)?\]/g, '')
		.replace(/\[\/?svg-[a-z]-[0-9]{1,6}(-[^-]{0,22})?(-data:[^\n]*?:data)?\]/g, '');
}

function oldFragmentFromTag(tagId: string, rawText: string): unknown {
	if (tagId === '' || rawText === '') return null;
	const escaped = tagId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const pattern = new RegExp(
		`(\\[index-[a-z]-${escaped}(-[^-]{0,22}-data:[^\\n]*?:data)?\\])([^\\n]*)(\\[\\/index-[a-z]-${escaped}(-[^-]{0,22}-data:[^\\n]*?:data)?\\])`,
	);
	const match = pattern.exec(rawText);
	if (match === null || match[3] === undefined) return null;
	let text = match[3];
	if (text !== '') text = decodeHtmlSpecialChars(oldGridDeleteMarks(text));
	return {
		text,
		tag_in_pos: match.index,
		tag_out_pos: match.index + match[0].length,
		tag_in: match[1] ?? null,
		tag_out: match[4] ?? null,
	};
}

/** The retired tag_html regexes, one per family in PHP's precedence order (svgUrl stubbed). */
// biome-ignore lint/suspicious/noExplicitAny: the retired replace callbacks take positional groups
type OldFamily = [RegExp, (...groups: any[]) => string];
function oldTagFamilies(svgUrl: (locator: { section_id?: unknown }) => string): OldFamily[] {
	const tagUrl = '../component_text_area/tag/?id=';
	const e = (value: string | undefined) => escapeHtml(value);
	const sprite =
		(kind: string) =>
		(
			_m: string,
			_g1: string,
			g2: string,
			g3: string,
			g4: string,
			_g5: unknown,
			g6?: string,
			g7?: string,
		) => {
			const id = `[${e(g2)}-${e(g3)}-${e(g4)}-${e(g6)}]`;
			return `<img id="${id}" src="${tagUrl}${id}" class="${kind}" data-type="${kind}" data-tag_id="${e(g4)}" data-state="${e(g3)}" data-label="${e(g6)}" data-data="${e(g7)}">`;
		};
	return [
		[
			/(\[(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/y,
			(_m, _g1, g2: string, g3: string, g4: string, _g5, g6?: string, g7?: string) => {
				const id = `[${e(g2)}-${e(g3)}-${e(g4)}-${e(g6)}]`;
				return `<img id="${id}" src="${tagUrl}${id}" class="index" data-type="indexIn" data-tag_id="${e(g4)}" data-state="${e(g3)}" data-label="${e(g6)}" data-data="${e(g7)}">`;
			},
		],
		[
			/(\[\/(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/y,
			(_m, _g1, g2: string, g3: string, g4: string, _g5, g6?: string, g7?: string) => {
				const id = `[/${e(g2)}-${e(g3)}-${e(g4)}-${e(g6)}]`;
				return `<img id="${id}" src="${tagUrl}${id}" class="index" data-type="indexOut" data-tag_id="${e(g4)}" data-state="${e(g3)}" data-label="${e(g6)}" data-data="${e(g7)}">`;
			},
		],
		[
			/(\[(reference)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/y,
			(_m, _g1, _g2, g3: string, g4: string, _g5, g6?: string, g7?: string) =>
				`<reference id="reference_${e(g4)}" class="reference" data-type="reference" data-tag_id="${e(g4)}" data-state="${e(g3)}" data-label="${e(g6)}" data-data="${e(g7)}">`,
		],
		[
			/(\[\/(reference)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/y,
			() => '</reference>',
		],
		[
			/(\[TC_([0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(\.[0-9]{1,3})?)_TC\])/y,
			(_m, g1: string, g2: string) =>
				`<img id="${e(g1)}" src="${tagUrl}${e(g1)}" class="tc" data-type="tc" data-tag_id="${e(g1)}" data-state="n" data-label="${e(g2)}" data-data="${e(g2)}">`,
		],
		[
			/(\[(svg)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/y,
			(_m, _g1, g2: string, g3: string, g4: string, _g5, g6: string | undefined, g7: string) => {
				let locator: { section_id?: unknown } | null = null;
				try {
					const parsed: unknown = JSON.parse(g7.replace(/'/g, '"'));
					locator =
						parsed !== null && typeof parsed === 'object'
							? (parsed as { section_id?: unknown })
							: null;
				} catch {
					locator = null;
				}
				if (locator === null) return '';
				const data = g7.replace(/"/g, "'");
				return `<img id="[${e(g2)}-${e(g3)}-${e(g4)}-${e(g6)}]" src="${e(svgUrl(locator))}" class="svg" data-type="svg" data-tag_id="${e(g4)}" data-state="${e(g3)}" data-label="${e(g6)}" data-data="${e(data)}">`;
			},
		],
		[/(\[(draw)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/y, sprite('draw')],
		[/(\[(geo)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/y, sprite('geo')],
		[/(\[(page)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])/y, sprite('page')],
		[
			/(\[(person)-([a-z])-([0-9]{0,6})-([^-]{0,22})-data:([^\n]*?):data\])/y,
			(_m, _g1, g2: string, g3: string, g4: string, g5: string, g6: string) => {
				const id = `[${e(g2)}-${e(g3)}-${e(g4)}-${e(g5)}]`;
				return `<img id="${id}" src="${tagUrl}${id}" class="person" data-type="person" data-tag_id="${e(g4)}" data-state="${e(g3)}" data-label="${e(g5)}" data-data="${e(g6)}">`;
			},
		],
		[/(\[(note)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/y, sprite('note')],
		[/(\[(lang)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])/y, sprite('lang')],
	];
}

/**
 * The ONE-PASS oracle (RCX-041): at each `[` of the ORIGINAL text the retired
 * regexes are tried in precedence order, anchored there; the first that matches
 * is replaced and the scan resumes after it. No family ever reads markup an
 * earlier one emitted — the multi-pass body did, which is how a mark hidden in
 * one family's payload broke out of the attribute the earlier pass built.
 */
function oldAddTagImgOnTheFly(
	text: string,
	svgUrl: (locator: { section_id?: unknown }) => string,
): string {
	const families = oldTagFamilies(svgUrl);
	let out = '';
	let kept = 0;
	let at = text.indexOf('[');
	while (at !== -1) {
		let end = -1;
		for (const [pattern, render] of families) {
			pattern.lastIndex = at;
			const m = pattern.exec(text);
			if (m === null) continue;
			out += text.slice(kept, at) + render(...m);
			end = at + m[0].length;
			break;
		}
		if (end === -1) {
			at = text.indexOf('[', at + 1);
			continue;
		}
		kept = end;
		at = text.indexOf('[', end);
	}
	return out + text.slice(kept);
}

const svgStub = (locator: { section_id?: unknown }) => `u/${String(locator.section_id)}.svg`;
const LOCATOR_TAGS = ['svg', 'draw', 'geo', 'page', 'note', 'lang'];

const DOOR_DIFFERENTIALS: [string, (text: string) => unknown, (text: string) => unknown][] = [
	['tr_marks.deleteMarks', (t) => deleteMarks(t), (t) => oldDeleteMarks(t)],
	[
		'tr_marks.deleteMarks keepTimecodes',
		(t) => deleteMarks(t, { keepTimecodes: true }),
		(t) => oldDeleteMarks(t, true),
	],
	['subtitles.cleanTextForSubtitles', cleanTextForSubtitles, oldCleanTextForSubtitles],
	['tr_marks.tagStatistics', tagStatistics, oldTagStatistics],
	['babel.addBabelNotransTags', addBabelNotransTags, oldBabel],
	[
		'tag_grammar.tagPayloadHits',
		(t) => tagPayloadHits(t, LOCATOR_TAGS),
		(t) => oldTagPayloadHits(t, LOCATOR_TAGS),
	],
	[
		'indexation_grid.fragmentFromTag(1)',
		(t) => fragmentFromTag('1', t),
		(t) => oldFragmentFromTag('1', t),
	],
	[
		'indexation_grid.fragmentFromTag(7)',
		(t) => fragmentFromTag('7', t),
		(t) => oldFragmentFromTag('7', t),
	],
	[
		'tag_delete markShapeById(index, 7) count + strip',
		(t) => {
			const shape = markShapeById('index', '7');
			return [scanMarks(t, shape).length, stripMarks(t, shape)];
		},
		(t) => {
			const pattern = /\[\/{0,1}index-[a-z]-7(-[^-]{0,22}-data:[^\n]*?:data)?\]/g;
			return [t.match(pattern)?.length ?? 0, t.replace(pattern, '')];
		},
	],
	[
		'tag_html.addTagImgOnTheFly',
		(t) => addTagImgOnTheFly(t, { svgUrl: svgStub }),
		// RCY-024 (WC-2026-12-13-tag-marks-data-state-only): marks render only in
		// the HTML DATA state, so the retired body is the oracle PER data run — the
		// scan grammar is what this differential pins; the data-state split is
		// pinned by tag_marks_data_state_native.
		(t) => mapDataText(t, (run) => oldAddTagImgOnTheFly(run, svgStub)),
	],
];

describe('Part B — each door is output-identical to its retired body', () => {
	for (const [name, door, oracle] of DOOR_DIFFERENTIALS) {
		test(`${name}: 5 000 seeded texts`, () => {
			let changed = 0;
			const fragmentId = /fragmentFromTag\((\d+)\)/.exec(name)?.[1];
			const texts =
				fragmentId === undefined
					? seededTexts(0xb0d1 + name.length, 5_000, 32)
					: fragmentTexts(0xf4a6 + Number(fragmentId), 5_000, fragmentId);
			for (const text of texts) {
				const expected = oracle(text);
				const actual = door(text);
				if (JSON.stringify(actual) !== JSON.stringify(expected)) {
					throw new Error(
						`${name} diverged on ${JSON.stringify(text)}\nold: ${JSON.stringify(expected)}\nnew: ${JSON.stringify(actual)}`,
					);
				}
				if (JSON.stringify(expected) !== JSON.stringify(oracle(''))) changed++;
			}
			// non-vacuity: the fuzz reaches the door's non-trivial output
			expect(changed).toBeGreaterThan(100);
		});
	}

	test('extractTagLocators: the locators of a mixed text, document order', () => {
		const text = `[note-a-1-data:${LOCATOR}:data] [svg-a-2-x-data:{'section_tipo':'test3','section_id':'2'}:data]`;
		expect(extractTagLocators(text, ['svg', 'note']).map((l) => l.section_id)).toEqual([1, 2]);
	});
});

// ---------------------------------------------------------------------------
// Part C — TIMING: every door is linear on hostile input
// ---------------------------------------------------------------------------

const HOSTILE_BYTES = 256 * 1024;
const DOOR_BUDGET_MS = 300;

const OPENERS = [
	'[index-a-1-x-data:',
	'[/index-a-1-x-data:',
	'[note-a-1-data:',
	'[person-a-1-x-data:',
	'[svg-a-1-data:',
	'[page-a-1-x-data:',
	'[reference-a-1-x-data:',
	'[geo-a-1-data:',
	'[lang-a-1-x-data:',
	'[draw-a-1-data:',
];

function repeatTo(unit: string, bytes: number): string {
	return unit.repeat(Math.ceil(bytes / unit.length));
}

/** One long LINE of openers; variants put ONE closer at the end behind a line terminator. */
function hostileTexts(): [string, string][] {
	const mixed = OPENERS.join('');
	const out: [string, string][] = OPENERS.map((opener) => [
		opener,
		repeatTo(opener, HOSTILE_BYTES),
	]);
	// every opener FINDS the one closer, and a terminator before it refuses it
	for (const opener of OPENERS) {
		out.push([`${opener} + \\n:data] at the end`, `${repeatTo(opener, HOSTILE_BYTES)}\n:data]`]);
	}
	out.push(['mixed', repeatTo(mixed, HOSTILE_BYTES)]);
	out.push(['mixed + \\n:data] at the end', `${repeatTo(mixed, HOSTILE_BYTES)}\n:data]`]);
	// since 2026-12-13 only `\n` refuses: `\r` U+2028 U+2029 (and nothing) before
	// the one closer let EVERY opener reach it — the scan must stay linear
	for (const [label, gap] of [
		['\\r', '\r'],
		['U+2028', '\u2028'],
		['U+2029', '\u2029'],
		['nothing', ''],
	]) {
		for (const opener of OPENERS) {
			out.push([
				`${opener} + ${label}:data] at the end`,
				`${repeatTo(opener, HOSTILE_BYTES)}${gap}:data]`,
			]);
		}
		out.push([
			`mixed + ${label}:data] at the end`,
			`${repeatTo(mixed, HOSTILE_BYTES)}${gap}:data]`,
		]);
		out.push([
			`[index-a-1] + mixed + ${label}:data] + [/index-a-1], one line`,
			`[index-a-1]${repeatTo(mixed, HOSTILE_BYTES)}${gap}:data][/index-a-1]`,
		]);
	}
	// the indexation-grid composite: opens whose close never comes
	out.push(['bare index opens', repeatTo('[index-a-1]x', HOSTILE_BYTES)]);
	out.push([
		'bare index opens, the close on the NEXT line',
		`${repeatTo('[index-a-1]x', HOSTILE_BYTES)}\n[/index-a-1]`,
	]);
	// RCD-02b review: the grid's OWN deleteMarks (GRID_DELETE_SHAPES — the only
	// bothOptional / labelThenOptional users) runs only on the text BETWEEN an
	// open and a close of id 1 on ONE line — so the openers sit inside that pair
	for (const opener of OPENERS) {
		out.push([
			`[index-a-1] + ${opener} + [/index-a-1], one line`,
			`[index-a-1]${repeatTo(opener, HOSTILE_BYTES)}[/index-a-1]`,
		]);
	}
	out.push([
		'[index-a-1] + mixed + [/index-a-1], one line',
		`[index-a-1]${repeatTo(mixed, HOSTILE_BYTES)}[/index-a-1]`,
	]);
	// RCD-02b review: tagStatistics' PAIRING, not its scan — many TERMINATED
	// marks whose open and close states never meet (every lookup misses)
	const half = HOSTILE_BYTES / 2;
	out.push([
		'terminated index opens/closes, mismatched states',
		`${repeatTo('[index-a-1]', half)}${repeatTo('[/index-b-1]', half)}`,
	]);
	return out;
}

const svgUrl = () => 'u.svg';

const DOORS: [string, (text: string) => unknown][] = [
	['tr_marks.deleteMarks', (text) => deleteMarks(text)],
	['tr_marks.tagStatistics', (text) => tagStatistics(text)],
	['babel.addBabelNotransTags', (text) => addBabelNotransTags(text)],
	['subtitles.cleanTextForSubtitles', (text) => cleanTextForSubtitles(text)],
	['tag_html.addTagImgOnTheFly', (text) => addTagImgOnTheFly(text, { svgUrl })],
	[
		'tag_grammar.extractTagLocators',
		(text) => extractTagLocators(text, ['svg', 'draw', 'geo', 'page', 'note', 'lang']),
	],
	['indexation_grid.fragmentFromTag', (text) => fragmentFromTag('1', text)],
];

describe('Part C — every mark door is linear on one long line of unterminated openers', () => {
	const texts = hostileTexts();
	for (const [doorName, door] of DOORS) {
		test(`${doorName}: ${texts.length} hostile 256 KB texts, each < ${DOOR_BUDGET_MS} ms`, () => {
			for (const [textName, text] of texts) {
				const t0 = performance.now();
				door(text);
				const elapsed = performance.now() - t0;
				if (elapsed >= DOOR_BUDGET_MS) {
					throw new Error(`${doorName} on '${textName}': ${elapsed.toFixed(0)} ms`);
				}
			}
		}, 120_000);
	}
});

describe('Part C — the scanner itself, and no false strip on hostile input', () => {
	test('2 MiB of mixed unterminated openers: every exported family scans in < 1000 ms', () => {
		const text = repeatTo(OPENERS.join(''), 2 * 1024 * 1024);
		const shapes = [INDEX_SHAPE, SVG_SHAPE, PAGE_SHAPE, PERSON_SHAPE, NOTE_SHAPE, REFERENCE_SHAPE];
		const t0 = performance.now();
		for (const shape of shapes) expect(scanMarks(text, shape)).toEqual([]);
		expect(performance.now() - t0).toBeLessThan(1000);
	});

	test('hostile texts survive deleteMarks unchanged; the closer-at-end variants match the old body', () => {
		for (const [, text] of hostileTexts().slice(0, OPENERS.length)) {
			expect(deleteMarks(text) === text).toBe(true);
		}
		const small = `${OPENERS.join('').repeat(20)}\n:data]${OPENERS.join('')}:data]`;
		expect(deleteMarks(small)).toBe(oldDeleteMarks(small));
		expect(addBabelNotransTags(small)).toBe(oldBabel(small));
		expect(fragmentFromTag('1', small)).toEqual(oldFragmentFromTag('1', small) as never);
	});
});

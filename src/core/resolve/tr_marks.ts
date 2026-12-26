/**
 * TR mark patterns + timecode/char helpers (PHP shared/class.TR.php,
 * class.OptimizeTC.php) — the exact regexes the tags widget statistics run
 * over transcription text.
 *
 * Every mark family is a shape of the ONE linear scanner (tr_mark_scan.ts);
 * the lazy-payload regexes they replace were O(n²) on unterminated openers.
 *
 * Tag grammar (Dédalo transcription marks):
 *   [TC_HH:MM:SS.mmm_TC]                      timecode
 *   [index-<state>-<id>(-<label>-data:…:data)] index open  (state n|d|r)
 *   [/index-<state>-<id>…]                     index close
 *   [note-<state>-<id>(-<label>)?-data:…:data] annotation  (state a|b)
 */

import { DedaloError } from '../errors/dedalo_error.ts';
import { decodeHtmlSpecialChars, stripTags } from './html_text.ts';
import { type MarkShape, markShape, scanMarks, stripMarks } from './tr_mark_scan.ts';

/** [TC_…_TC] full-tag pattern; group 1 = full tag, group 2 = timecode value. Bounded: linear. */
export const TC_PATTERN = /\[TC_([0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(\.[0-9]{1,3})?)_TC\]/g;

/** The standalone timecode mark (deleteMarks' first family). Bounded: linear. */
const TC_MARK = /\[TC_[0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(\.[0-9]{1,3})?_TC\]/g;

// ---------------------------------------------------------------------------
// THE MARK FAMILIES — TR::get_mark_pattern's branches as declarative shapes of
// the ONE linear scanner (tr_mark_scan.ts, RCD-02b). The regex each replaces is
// quoted verbatim; test/unit/tr_mark_scan_native.test.ts runs it as the oracle.
// The lazy `(.*?):data` regex form is O(n²) on a line of unterminated openers;
// Part C of that gate times every door on such input.
// ---------------------------------------------------------------------------

/** indexIn: `(\[(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:(.*?):data)?\])` */
export const INDEX_IN_SHAPE = markShape({ types: ['index'], slash: 'none', tail: 'group' });
/** indexOut: `(\[\/(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:(.*?):data)?\])` */
export const INDEX_OUT_SHAPE = markShape({ types: ['index'], slash: 'required', tail: 'group' });
/** index, open AND close: `\[\/{0,1}(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:(.*?):data)?\]` */
export const INDEX_SHAPE = markShape({ types: ['index'], slash: 'optional', tail: 'group' });
/** referenceIn: `(\[(reference)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:(.*?):data)?\])` */
export const REFERENCE_IN_SHAPE = markShape({ types: ['reference'], slash: 'none', tail: 'group' });
/** referenceOut: `(\[\/(reference)-…(-([^-]{0,22})-data:(.*?):data)?\])` */
export const REFERENCE_OUT_SHAPE = markShape({
	types: ['reference'],
	slash: 'required',
	tail: 'group',
});
/** reference, open AND close: `\[\/{0,1}(reference)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:(.*?):data)?\]` */
export const REFERENCE_SHAPE = markShape({
	types: ['reference'],
	slash: 'optional',
	tail: 'group',
});
/** page: `\[(page)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:(.*?):data)?\]` */
export const PAGE_SHAPE = markShape({ types: ['page'], slash: 'none', tail: 'group' });
/** svg: `\[(svg)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:(.*?):data\]` */
export const SVG_SHAPE = markShape({ types: ['svg'], slash: 'none', tail: 'labelOptional' });
/** draw: `\[(draw)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:(.*?):data\]` */
export const DRAW_SHAPE = markShape({ types: ['draw'], slash: 'none', tail: 'labelOptional' });
/** geo: `\[(geo)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:(.*?):data\]` */
export const GEO_SHAPE = markShape({ types: ['geo'], slash: 'none', tail: 'labelOptional' });
/**
 * note of ANY state, WITH its data payload (PHP get_mark_pattern('note',
 * standalone=true) — the pattern get_annotations scans with):
 * `\[(note)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:(.*?):data\]`
 */
export const NOTE_SHAPE = markShape({ types: ['note'], slash: 'none', tail: 'labelOptional' });
/** lang: `\[(lang)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:(.*?):data\]` */
export const LANG_SHAPE = markShape({ types: ['lang'], slash: 'none', tail: 'labelOptional' });
/** person (empty id allowed, label required): `\[(person)-([a-z])-([0-9]{0,6})-([^-]{0,22})-data:(.*?):data\]` */
export const PERSON_SHAPE = markShape({
	types: ['person'],
	slash: 'none',
	idMinDigits: 0,
	tail: 'labelRequired',
});

/** index by STATE, open or close (PHP get_mark_pattern('index', true, false, false, state)). */
function indexStateShape(state: string): MarkShape {
	return markShape({ types: ['index'], slash: 'optional', state, tail: 'group' });
}

/** note by STATE (PHP get_mark_pattern('note', false, false, false, state)). */
function noteStateShape(state: string): MarkShape {
	return markShape({ types: ['note'], slash: 'none', state, tail: 'labelOptional' });
}

const INDEX_DELETED_SHAPE = indexStateShape('d');
const INDEX_TO_REVIEW_SHAPE = indexStateShape('r');
const NOTE_PRIVATE_SHAPE = noteStateShape('a');
const NOTE_PUBLIC_SHAPE = noteStateShape('b');

/**
 * Tag types deletable BY ID: the paired (open + close) mark families, which are
 * the ones PHP's id-targeted `get_mark_pattern` branches cover with a real UI
 * flow behind them (class.TR.php:52-89). Deliberately NOT the whole grammar —
 * a `markShapeById('note', …)` would strip a note's mark and orphan the note
 * RECORD, and no client asks for that (WC-077).
 */
export const ID_TARGETED_MARK_TYPES = ['index', 'reference'] as const;
export type IdTargetedMarkType = (typeof ID_TARGETED_MARK_TYPES)[number];

/** The id shape the grammar itself defines (RE_INDEX in tag_grammar.ts). */
export const TAG_ID_SHAPE = /^[0-9]{1,6}$/;

/**
 * ONE tag's marks, open AND close, any state — the family PHP builds for
 * `delete_tag_from_text` (get_mark_pattern($type, standalone, $id, false),
 * class.TR.php:53-54): `\[\/{0,1}<type>-[a-z]-<id>(-[^-]{0,22}-data:.*?:data)?\]`.
 *
 * SECURITY: PHP interpolated `$id` into the regex source RAW. `tagId` here must
 * match the grammar's own numeric id shape and THROWS otherwise — one check
 * that is simultaneously the injection guard and the grammar rule. Callers
 * pass client input, so this must never be relaxed into an escape-and-continue.
 */
export function markShapeById(type: IdTargetedMarkType, tagId: string): MarkShape {
	if (!ID_TARGETED_MARK_TYPES.includes(type)) {
		throw new DedaloError('request.invalid', {
			message: `markShapeById: tag type '${type}' is not deletable by id`,
			publicMessage: `Only ${ID_TARGETED_MARK_TYPES.join('/')} marks can be deleted by id`,
			coordinates: { tag_type: String(type) },
		});
	}
	if (!TAG_ID_SHAPE.test(tagId)) {
		throw new DedaloError('request.invalid', {
			message: `markShapeById: tag_id '${tagId}' is not a valid tag id (1-6 digits)`,
			publicMessage: 'A tag id must be 1-6 digits',
		});
	}
	return markShape({ types: [type], slash: 'optional', id: tagId, tail: 'group' });
}

/** Every mark family deleteMarks strips except the timecode, in PHP's order (class.TR.php). */
const NON_TC_DELETE_SHAPES: readonly MarkShape[] = [
	INDEX_SHAPE,
	SVG_SHAPE,
	DRAW_SHAPE,
	GEO_SHAPE,
	PAGE_SHAPE,
	PERSON_SHAPE,
	NOTE_SHAPE,
	REFERENCE_SHAPE,
	LANG_SHAPE,
];

/**
 * PHP TR::deleteMarks (every family, its defaults; `keepTimecodes` = PHP
 * deleteTC=false, the subtitles build; `keepPages` = the RAG chunker reads the page
 * tags as provenance): the text without its Dédalo bracket
 * marks — what a plain-text face of a transcript shows. One pass per family,
 * timecodes first, in PHP's order.
 */
export function deleteMarks(
	text: string,
	options: { keepTimecodes?: boolean; keepPages?: boolean } = {},
): string {
	let clean = options.keepTimecodes === true ? text : text.replace(TC_MARK, '');
	for (const shape of NON_TC_DELETE_SHAPES) {
		if (shape === PAGE_SHAPE && options.keepPages === true) continue;
		clean = stripMarks(clean, shape);
	}
	return clean;
}

/** PHP TC2seg: '00:01:25.627' → 85.627 (missing parts default 0). */
export function tcToSeconds(tc: string): number {
	const match = /([0-9]{1,2}):([0-9]{1,2}):([0-9]{1,2})(\.([0-9]{1,3}))?/.exec(tc);
	if (match === null) return 0;
	const hours = Number(match[1] ?? 0);
	const minutes = Number(match[2] ?? 0);
	const seconds = Number(match[3] ?? 0);
	const ms = match[5] ?? '0';
	return Number.parseFloat(`${hours * 3600 + minutes * 60 + seconds}.${ms}`);
}

/** The largest time a TC mark can spell (TC_PATTERN's hours are 1–2 digits). */
const TC_MAX_MS = (99 * 3600 + 59 * 60 + 59) * 1000 + 999;

/**
 * PHP seg2tc: 322.342 → '00:05:22.342'. ALWAYS a string TC_PATTERN reads back (RCX-100):
 * the value is rounded to whole milliseconds FIRST, so a fraction rounding up carries
 * into the seconds (1.9996 → '00:00:02.000', never the 4-digit '00:00:01.1000' the
 * fraction-only rounding wrote), and it is clamped to [0, 99:59:59.999] — a negative or
 * a 3-digit-hour value is no mark.
 */
export function secondsToTc(seconds: number): string {
	const totalMs = Math.min(TC_MAX_MS, Math.max(0, Math.round(seconds * 1000)));
	const totalSeconds = Math.floor(totalMs / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const pad = (value: number, width: number) => String(value).padStart(width, '0');
	return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(totalSeconds % 60, 2)}.${pad(totalMs % 1000, 3)}`;
}

/** PHP TR::get_chars_info: strip marks + html, decode entities, count. */
export function charsInfo(rawText: string): { total_chars: number; total_chars_no_spaces: number } {
	let clean = deleteMarks(rawText.trim());
	// strip_tags, then htmlspecialchars_decode + &nbsp; → space — ONE pass, so a
	// literal `&amp;lt;` counts as `&lt;` (4 chars), not `<` (CodeQL #7935).
	clean = decodeHtmlSpecialChars(stripTags(clean), { nbsp: ' ' });
	const totalChars = [...clean].length;
	const noSpaces = [...clean.replace(/[ \n]/g, '').replace(/ /g, '')].length;
	return { total_chars: totalChars, total_chars_no_spaces: noSpaces };
}

function matchAll(pattern: RegExp, text: string): RegExpExecArray[] {
	const out: RegExpExecArray[] = [];
	pattern.lastIndex = 0;
	let match = pattern.exec(text);
	while (match !== null) {
		out.push(match);
		match = pattern.exec(text);
	}
	return out;
}

export interface TagStatistics {
	total_tc: number;
	ar_tc_wrong: string[];
	total_index: number;
	total_missing_tags: number;
	total_to_review_tags: number;
	total_private_notes: number;
	total_public_notes: number;
	total_chars: number;
	total_chars_no_spaces: number;
	total_real_chars: number;
}

/**
 * The tags-widget statistics of one transcription text (PHP tags::get_data
 * computation body). Output ids NOT computed by PHP (total_struct,
 * struct_total_missing_tags, struct_total_to_review_tags) resolve to null via
 * the ?? in the caller.
 */
export function tagStatistics(rawText: string): TagStatistics {
	// tc count + wrong-order detection
	const tcMatches = matchAll(TC_PATTERN, rawText);
	const totalTc = tcMatches.length;
	const arTcWrong: string[] = [];
	let previousSeconds: number | null = null;
	for (const match of tcMatches) {
		const value = match[1] ?? '';
		const seconds = tcToSeconds(value);
		if (previousSeconds !== null && seconds < previousSeconds) {
			arTcWrong.push(value);
		}
		previousSeconds = seconds;
	}

	// index tags (PHP's group 2 = the STATE letter, group 3 = the numeric id).
	const indexIn = scanMarks(rawText, INDEX_IN_SHAPE);
	const indexOut = scanMarks(rawText, INDEX_OUT_SHAPE);
	// Sets, not arrays: a per-mark `includes` made the pairing O(k_in·k_out)
	// on terminated marks with mismatched states (RCD-02b review).
	const inStates = new Set(indexIn.map((match) => match.state));
	const outStates = new Set(indexOut.map((match) => match.state));

	// "missing" pairs — PHP compares the STATE lists (its group [2]): an out
	// whose state never opens, an in whose state never closes.
	const missingIn = indexOut.filter((match) => !inStates.has(match.state));
	const missingOut = indexIn.filter((match) => !outStates.has(match.state));

	// distinct index ids across in+out (PHP $ckey=3 → the numeric id)
	const distinctIds = new Set([...indexIn, ...indexOut].map((match) => match.id));
	const totalIndex = distinctIds.size;

	// deleted (blue) tags: state 'd', open or close, distinct by id
	const deleted = new Set(scanMarks(rawText, INDEX_DELETED_SHAPE).map((match) => match.id));
	const totalMissingTags = missingIn.length + missingOut.length + deleted.size;

	// to-review (red) tags: distinct by capture 1 (PHP quirk: group [1] is the
	// literal 'index' for every match → at most ONE distinct entry)
	const toReview = new Set(scanMarks(rawText, INDEX_TO_REVIEW_SHAPE).map((match) => match.type));
	const totalToReviewTags = toReview.size;

	// annotations
	const totalPrivateNotes = scanMarks(rawText, NOTE_PRIVATE_SHAPE).length;
	const totalPublicNotes = scanMarks(rawText, NOTE_PUBLIC_SHAPE).length;

	const chars = charsInfo(rawText);
	const totalRealChars = [...rawText].length;

	return {
		total_tc: totalTc,
		ar_tc_wrong: arTcWrong,
		total_index: totalIndex,
		total_missing_tags: totalMissingTags,
		total_to_review_tags: totalToReviewTags,
		total_private_notes: totalPrivateNotes,
		total_public_notes: totalPublicNotes,
		total_chars: chars.total_chars,
		total_chars_no_spaces: chars.total_chars_no_spaces,
		total_real_chars: totalRealChars,
	};
}

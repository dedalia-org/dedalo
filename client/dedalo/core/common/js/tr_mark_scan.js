// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * TR_MARK_SCAN
 * The LINEAR tag-mark scanner of the client — the vanilla-JS twin of the
 * server's src/core/resolve/tr_mark_scan.ts (RCD-02b), same algorithm, no
 * import from src/ (the client is plain ES modules).
 *
 * Why: every structured mark regex of tr.get_mark_pattern ends in a lazy
 * `-data:([^\n]*?):data` payload. On an UNTERMINATED opener the lazy body scans to
 * the line end before giving up, and the `g` iteration retries at the next `[`:
 * one long line of openers is O(n²). A stored hostile text_area therefore froze
 * the tab of anyone who opened the record (tr.add_tag_img_on_the_fly runs on
 * every render), and every tool that reuses the patterns (tool_tr_print,
 * tool_lang) with it.
 *
 * How: `mark_regexp` is a RegExp SUBCLASS built from the VERBATIM regex (same
 * `source`, same `flags`) that overrides only `exec`. Every String/RegExp door
 * (`replace`, `matchAll`, `match`, `test`, `search`, `split`) reaches the
 * matcher through `exec` (ECMA-262 RegExpExec), so callers keep the API and
 * get the scanner. The scanner gives the SAME match (index, every capture incl.
 * `undefined`) as the verbatim regex — gate:
 * client/dedalo/test/client/js/test_tr_mark_scan.js (the regexes are its oracle):
 *  - the HEAD (`[`, `/`, type, state, id) is a bounded sticky regex;
 *  - the LABEL (`[^-]{0,22}`) is tried in the regex's backtracking order;
 *  - the PAYLOAD end is the FIRST `:data]` at or after the payload start (a
 *    binary search over the closers collected once per text) with no `\n`
 *    before it — the regexes spell the payload `([^\n]*?)`: PHP PCRE's `.`,
 *    which refuses `\n` alone (owner 2026-12-13, "match PHP: only \n ends").
 *    `\r`, U+2028, U+2029 are payload bytes, as on the server
 *    (src/core/resolve/tr_mark_scan.ts) — the editor and the engine see the
 *    same marks.
 */

/** The payload delimiters and the label cap of the grammar. */
const DATA_OPEN = '-data:';
const DATA_CLOSE = ':data]';
const LABEL_MAX = 22;

/** The flags the scanner reproduces; any other flag falls back to the regex. */
const SCANNER_FLAGS = /^[gy]*$/;

// ---------------------------------------------------------------------------
// The per-text index: closers + line terminators, each collected once
// ---------------------------------------------------------------------------

/**
 * POSITIONS_OF
 * Every start of `needle` in `text`, ascending (the needle never overlaps itself).
 * @param {string} text
 * @param {string} needle
 * @returns {number[]}
 */
export const positions_of = (text, needle) => {
	const positions = [];
	for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
		positions.push(at);
	}
	return positions;
}; //end positions_of

/**
 * FIRST_AT_OR_AFTER
 * The first element >= `from` of an ascending array, or -1 (binary search).
 * @param {number[]} sorted
 * @param {number} from
 * @returns {number}
 */
export const first_at_or_after = (sorted, from) => {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (sorted[middle] < from) {
			low = middle + 1;
		} else {
			high = middle;
		}
	}
	return low < sorted.length ? sorted[low] : -1;
}; //end first_at_or_after

/**
 * LINE_TERMINATOR_POSITIONS
 * The positions the payload `[^\n]` refuses (`\n` only), ascending.
 * @param {string} text
 * @returns {number[]}
 */
const line_terminator_positions = (text) => {
	const positions = [];
	for (let at = 0; at < text.length; at++) {
		const code = text.charCodeAt(at);
		if (code === 10) {
			positions.push(at);
		}
	}
	return positions;
}; //end line_terminator_positions

/**
 * CREATE_MARK_INDEX
 * One text's scan index (O(n)): its closers, and its terminators on first need.
 * @param {string} text
 * @returns {{text:string, closers:number[], terminators:function():number[]}}
 */
export const create_mark_index = (text) => {
	const closers = text.includes(DATA_CLOSE) ? positions_of(text, DATA_CLOSE) : [];
	let terminators = null;
	return {
		text,
		closers,
		terminators() {
			terminators = terminators ?? line_terminator_positions(text);
			return terminators;
		},
	};
}; //end create_mark_index

// ---------------------------------------------------------------------------
// The tail pieces, in the regex's backtracking order
// ---------------------------------------------------------------------------

/**
 * PAYLOAD_AT
 * `-data:([^\n]*?):data\]` at `at`: the FIRST closer >= the payload start, no
 * `\n` before it.
 * @param {object} index
 * @param {number} at
 * @returns {{end:number, payload:string}|null}
 */
const payload_at = (index, at) => {
	if (!index.text.startsWith(DATA_OPEN, at)) {
		return null;
	}
	const from = at + DATA_OPEN.length;
	const closer = first_at_or_after(index.closers, from);
	if (closer === -1) {
		return null;
	}
	const terminator = first_at_or_after(index.terminators(), from);
	if (terminator !== -1 && terminator < closer) {
		return null;
	}
	return { end: closer + DATA_CLOSE.length, payload: index.text.slice(from, closer) };
}; //end payload_at

/**
 * BARE_AT
 * A bare `]` at `at`.
 * @param {object} index
 * @param {number} at
 * @returns {{end:number}|null}
 */
const bare_at = (index, at) => {
	return index.text[at] === ']' ? { end: at + 1 } : null;
}; //end bare_at

/**
 * LABEL_RUN_END
 * End of the dash-free run from `from`, scanning at most one char past the cap.
 * @param {string} text
 * @param {number} from
 * @returns {number}
 */
const label_run_end = (text, from) => {
	const limit = Math.min(text.length, from + LABEL_MAX + 1);
	let cursor = from;
	while (cursor < limit && text[cursor] !== '-') {
		cursor++;
	}
	return cursor;
}; //end label_run_end

/**
 * LABELLED_AT
 * `-([^-]{0,22})` at `at`, then `rest`. Every tail here continues with `-`
 * (`-data:`), which `[^-]` cannot swallow, so the only label length that can
 * succeed is the WHOLE dash-free run — and only when it fits the cap. (The
 * server scanner also tries shorter lengths: its grid tails may continue with a
 * bare `]`; no client family does.)
 * @param {object} index
 * @param {number} at
 * @param {function} rest - the tail reader after the label
 * @returns {{end:number, label:string, payload?:string}|null}
 */
const labelled_at = (index, at, rest) => {
	const text = index.text;
	if (text[at] !== '-') {
		return null;
	}
	const end = label_run_end(text, at + 1);
	if (end - (at + 1) > LABEL_MAX) {
		return null;
	}
	const tail = rest(index, end);
	return tail === null ? null : { ...tail, label: text.slice(at + 1, end) };
}; //end labelled_at

/**
 * TAIL_READERS
 * What follows the id, per family form (each alternative in the regex's order):
 *  group:         `(-label-data:payload:data)?]`  (index, reference, page)
 *  label_optional: `(-label)?-data:payload:data]` (svg, draw, geo, note, lang)
 *  label_required: `-label-data:payload:data]`    (person)
 */
const TAIL_READERS = Object.freeze({
	group: (index, at) => labelled_at(index, at, payload_at) ?? bare_at(index, at),
	label_optional: (index, at) => labelled_at(index, at, payload_at) ?? payload_at(index, at),
	label_required: (index, at) => labelled_at(index, at, payload_at),
});

// ---------------------------------------------------------------------------
// The capture layouts: each family's verbatim group numbering
// ---------------------------------------------------------------------------

/** `-label-data:payload:data` (the optional group of a `group` tail), or undefined. */
const group_capture = (m) =>
	m.payload === undefined ? undefined : `-${m.label}${DATA_OPEN}${m.payload}:data`;

/** `-label` (the optional label group of a `label_optional` tail), or undefined. */
const label_capture = (m) => (m.label === undefined ? undefined : `-${m.label}`);

/**
 * LAYOUTS
 * The capture list (groups 1..n) each family's regex produces.
 */
const LAYOUTS = Object.freeze({
	// \[\/{0,1}(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\]
	bare_group: (m) => [m.type, m.state, m.id, group_capture(m), m.label, m.payload],
	// (\[(index)-([a-z])-([0-9]{1,6})(-([^-]{0,22})-data:([^\n]*?):data)?\])
	wrapped_group: (m) => [m.mark, m.type, m.state, m.id, group_capture(m), m.label, m.payload],
	// (\[(svg)-([a-z])-([0-9]{1,6})(-([^-]{0,22}))?-data:([^\n]*?):data\])
	wrapped_label: (m) => [m.mark, m.type, m.state, m.id, label_capture(m), m.label, m.payload],
	// (\[geo-[a-z]-[0-9]{1,6}(-[^-]{0,22})?-data:([^\n]*?):data\])
	full_label: (m) => [m.mark, label_capture(m), m.payload],
	// (\[(person)-([a-z])-([0-9]{0,6})-([^-]{0,22})-data:([^\n]*?):data\])
	wrapped_person: (m) => [m.mark, m.type, m.state, m.id, m.label, m.payload],
	// \[person-([a-z])-([0-9]{1,6})-([^-]{0,22}?)-data:([^\n]*?):data\] (lazy label = the whole run: `-` follows)
	bare_person: (m) => [m.state, m.id, m.label, m.payload],
});

/**
 * MARK_SHAPE
 * Compile a family's shape: its bounded sticky head regex, its tail form and
 * its capture layout.
 * @param {object} spec
 * @param {string} spec.type - the mark type (`index`, `svg`, …)
 * @param {string} spec.slash - 'none' | 'optional' | 'required'
 * @param {number} [spec.id_min=1] - minimum id digits (0 only for person)
 * @param {string} spec.tail - a TAIL_READERS key
 * @param {string} spec.layout - a LAYOUTS key
 * @returns {object} frozen shape
 */
export const mark_shape = (spec) => {
	const slash = { none: '()', optional: '(\\/)?', required: '(\\/)' }[spec.slash];
	const head = new RegExp(`\\[${slash}(${spec.type})-([a-z])-([0-9]{${spec.id_min ?? 1},6})`, 'y');
	return Object.freeze({
		head,
		tail: TAIL_READERS[spec.tail],
		layout: LAYOUTS[spec.layout],
	});
}; //end mark_shape

/**
 * MARK_AT
 * The shape's mark starting exactly at `at` (the regex's first success there), or null.
 * @param {object} index
 * @param {number} at
 * @param {object} shape
 * @returns {object|null} {start, end, mark, type, state, id, label, payload}
 */
export const mark_at = (index, at, shape) => {
	shape.head.lastIndex = at;
	const head = shape.head.exec(index.text);
	if (head === null) {
		return null;
	}
	const tail = shape.tail(index, shape.head.lastIndex);
	if (tail === null) {
		return null;
	}
	return {
		start: at,
		end: tail.end,
		mark: index.text.slice(at, tail.end),
		type: head[2],
		state: head[3],
		id: head[4],
		label: tail.label,
		payload: tail.payload,
	};
}; //end mark_at

/**
 * NEXT_MARK
 * The first mark at or after `from` (sticky: only AT `from`), or null.
 * Candidates are the `[` positions, as in the regex's own iteration.
 * @param {object} index
 * @param {number} from
 * @param {object} shape
 * @param {boolean} sticky
 * @returns {object|null}
 */
const next_mark = (index, from, shape, sticky) => {
	if (sticky) {
		return mark_at(index, from, shape);
	}
	let at = index.text.indexOf('[', from);
	while (at !== -1) {
		const match = mark_at(index, at, shape);
		if (match !== null) {
			return match;
		}
		at = index.text.indexOf('[', at + 1);
	}
	return null;
}; //end next_mark

/**
 * MATCH_ARRAY
 * The exec result a built-in RegExp gives for `match`.
 * @param {object} match
 * @param {object} shape
 * @param {string} input
 * @returns {Array}
 */
const match_array = (match, shape, input) => {
	const result = [match.mark, ...shape.layout(match)];
	result.index = match.start;
	result.input = input;
	result.groups = undefined;
	return result;
}; //end match_array

/**
 * MARK_REGEXP
 * A RegExp whose `exec` is the linear scanner. `source`/`flags` are the
 * verbatim regex's; a species copy (`matchAll`, `split`) keeps the shape.
 */
export class mark_regexp extends RegExp {
	/**
	 * @param {RegExp|string} pattern - the verbatim regex (or a mark_regexp to copy)
	 * @param {string} [flags]
	 * @param {object} [shape] - from mark_shape()
	 */
	constructor(pattern, flags, shape) {
		super(pattern, flags);
		this.mark_shape = shape ?? (pattern instanceof mark_regexp ? pattern.mark_shape : null);
		this.mark_index = null;
	}

	/**
	 * INDEX_FOR
	 * The scan index of `input`, reused across the exec calls of one iteration.
	 * @param {string} input
	 * @returns {object}
	 */
	index_for(input) {
		if (this.mark_index === null || this.mark_index.text !== input) {
			this.mark_index = create_mark_index(input);
		}
		return this.mark_index;
	}

	/**
	 * EXEC
	 * ECMA-262 RegExpBuiltinExec semantics (lastIndex for g/y), scanner matcher.
	 * @param {string} string
	 * @returns {Array|null}
	 */
	exec(string) {
		if (this.mark_shape === null || !SCANNER_FLAGS.test(this.flags)) {
			return super.exec(string);
		}
		const input = String(string);
		const stateful = this.global || this.sticky;
		const from = stateful ? Math.max(0, Math.trunc(Number(this.lastIndex)) || 0) : 0;
		const match =
			from > input.length
				? null
				: next_mark(this.index_for(input), from, this.mark_shape, this.sticky);
		if (stateful) {
			this.lastIndex = match === null ? 0 : match.end;
		}
		return match === null ? null : match_array(match, this.mark_shape, input);
	}
} //end mark_regexp

// @license-end

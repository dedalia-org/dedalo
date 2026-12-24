// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/



/**
* SHARED BROWSER TRANSLATION ENGINE
* Client-side AI translation orchestration shared by tool_lang and tool_lang_multi.
*
* Runs a translation model entirely in the browser through the Web Worker at
* tools/tool_lang/translators/browser_transformer/browser_transformer.js (HuggingFace
* Transformers + ONNX runtime). WHICH model is the operator's choice from the tool config's
* catalogue (register.json → browser_transformer.models; fallback copy and field list in
* browser_models.js): Qwen3, TranslateGemma, NLLB, MADLAD-400 or opus-mt (v6 40bf5eaacf +
* 23010156ad).
*
* Design:
* - A single module-level worker is reused across calls so the (heavy) model
*   is downloaded/compiled once and cached inside the worker. This is critical
*   for the tool_lang_multi "translate to all languages" loop where many target
*   langs are translated sequentially.
* - The worker is NOT terminated on a normal 'end'; use dispose_browser_worker()
*   to free resources (on tool destroy, fatal error or cancel).
*
* Translation pipeline for each call to translate_component_browser():
*   1. Refuse a component not in 'edit' mode (v6), an empty source, and a source whose own
*      text looks like a [[[n]]] token (it would be read back as one).
*   2. Replace Dédalo inline marks (index, tc, svg, …) with [[[n]]] tokens (placeholders.js)
*      in document order, classified as the open/close half of a pair or an atom; convert
*      the HTML to Markdown (html_to_markdown), every tag without a Markdown form SHIELDED
*      behind tokens as well — the model never sees markup (source_to_markdown).
*   3. Segment the Markdown (segment_markdown, ≤250 chars, v6 55c816b41c), balance each
*      segment's emphasis, hoist the tokens at its edges out of the model input and
*      renumber the rest locally (build_blocks).
*   4. Post the blocks + lang codes + the model definition to the shared worker. The worker
*      (block_runner.js) translates segment by segment — the model receives the segment and
*      nothing else (v6 92da452aa1: it cannot be instructed) — retries a looping one with a
*      stiffer penalty then sampling, normalises the tokens the model mangled, removes the
*      ones it invented, re-inserts the ones it dropped (repair_placeholders) and re-attaches
*      the hoisted ones, naming in repair_stats every token IT placed or removed.
*   5. Stream 'on_chunk' partial results (marks restored) into the target component's DOM.
*   6. On 'end' AND ONLY when every block translated: Markdown → HTML with every character
*      the model wrote ESCAPED, every token restored exactly once, inverted pairs put back in
*      order, every mark accounted for against the source, no mark outside the text, no
*      repetition loop (validate_translation) — then save() + refresh(). Positions WE chose
*      are saved and reported ('translation_saved_with_warnings'), never as a clean
*      completion (owner ruling Q2, 2026-11-22).
*   7. Otherwise the run is REFUSED (audit row A1-02 and its review): nothing is saved, the
*      target component's pre-run data is put back, the reason is named in the status area
*      and the returned Promise REJECTS. Saving it would overwrite the target language's
*      existing — possibly human-made — text with a damaged machine translation.
*   A worker 'error' with a code (no_model / unsupported_lang / unsupported_pair /
*   needs_webgpu / model_too_large) is a SOFT error: the run resolves {result:false} with the
*   worker's advice (v6). No model offered, or a source/target language with no locale code,
*   is refused the same soft way BEFORE the worker starts (A1-02 re-review: no fallback model,
*   no 'en' fallback language).
*
* Real-model behaviour is NOT exercised by any gate (no GPU in CI): the client suite drives
* this file and block_runner.js with a scripted model. The manual check is in the tool's
* developer reference.
*
* Exports:
*   get_browser_worker          — lazy-initialise the shared Worker
*   dispose_browser_worker      — terminate and null the shared Worker
*   cancel_browser_translation  — post a cancel signal to the worker
*   translate_component_browser — the main orchestrator (async)
* The pure steps between the source and the record are exported too —
* extract_dedalo_marks, extract_text_marks, replace_dedalo_marks_with_placeholders, source_has_token_shaped_text,
* source_to_markdown, build_blocks, reorder_inverted_tokens, restore_placeholders,
* reorder_inverted_pairs, validate_translation and mark_report_lines — so they stay
* side-effect-free and independently testable.
*/

// imports
	import {clone, get_json_langs, is_equal} from '../../../core/common/js/utils/index.js'
	import {create_shared_resource} from '../../../core/common/js/lifecycle.js'
	import {request_failed, request_skipped} from '../../../core/common/js/api_error.js'
	import {error_text} from '../../../core/common/js/render_api_error.js'
	import {escape_html, render_value} from '../../../core/common/js/utils/render_escape.js'
	import {tr} from '../../../core/common/js/tr.js'
	import {emphasis_tags_of, html_to_markdown, markdown_to_html, marks_in_text_nodes, segment_markdown, text_node_matches} from './markdown_utils.js'
	import {extract_placeholders, has_token_shaped_text, make_placeholder, normalize_placeholders, placeholder_re} from './placeholders.js'
	import {BLOCK_ERROR_CODES, is_too_long, script_length} from './block_runner.js'



/**
* Segment size handed to the model, in characters (v6 55c816b41c; see translate_component_browser).
* @type {number}
*/
const SEGMENT_MAX_CHARS = 250



/**
* ERROR_NODE
* Builds the `.error` status node with the message as a TEXT node. The message
* is engine/worker text (exception message, file path, stack fragment) and must
* NEVER be parsed as HTML (DS-1, error_report_xss_tripwire).
* @param {string} message
* @return HTMLElement
*/
const error_node = function(message) {

	const node = document.createElement('div')
	node.className	= 'error'
	node.textContent = String(message)

	return node
}//end error_node



/**
* STATUS_LINES_NODE
* Builds a multi-line status node: one child div per line, each line set as a
* TEXT node. Lines carry worker text (per-block exception messages, timeout
* text) and must NEVER be parsed as HTML (DS-1, error_report_xss_tripwire).
* @param {string} class_name - 'error' for a refused run, 'warning' while running,
*   'success_text' for a saved one.
* @param {Array<string>} lines
* @return HTMLElement
*/
const status_lines_node = function(class_name, lines) {

	const node = document.createElement('div')
	node.className = class_name

	for (let i = 0; i < lines.length; i++) {
		const line = document.createElement('div')
		line.textContent = String(lines[i])
		node.appendChild(line)
	}

	return node
}//end status_lines_node



/**
* The shared translation worker (P2-24). Shared on purpose: re-using one Worker across runs
* (and across tool_lang and tool_lang_multi) avoids re-downloading and re-compiling the
* multi-GB ONNX model. It is HELD, not global: each tool that runs the browser engine holds
* it through its own instance scope (get_browser_worker(scope)), and the last holder's
* destroy terminates it and frees the model — one tool's close never takes it from another
* still open, and a closed tool never keeps it alive. The resource is a SLOT: the Worker is
* built on first use and rebuilt after dispose_browser_worker() (a fatal worker error)
* without letting go of the holders.
* @type {Object}
*/
let live_slot = null
const browser_worker = create_shared_resource({
	create	: () => {
		live_slot = { worker : null }
		return live_slot
	},
	release	: (slot) => {
		terminate_slot(slot)
		if (live_slot===slot) {
			live_slot = null
		}
	}
})
/** holder scope → the slot it holds (one hold per scope, however many runs). */
const held_slots = new WeakMap()

/**
* TERMINATE_SLOT
* @param {Object|null} slot
* @returns {void}
*/
const terminate_slot = function(slot) {
	if (slot && slot.worker) {
		try {
			slot.worker.terminate()
		} catch (error) {
			console.error('Error terminating browser translation worker:', error)
		}
		slot.worker = null
	}
}//end terminate_slot



/**
* The operator's cancels so far (cancel_browser_translation). A run remembers the count it
* was asked under; a higher one means "stopped", whether it is running or still waiting its
* turn. It covers the last gap too: an 'end' the worker posted just before the cancel
* reached it is a cancellation, never saved.
* @type {number}
*/
let cancel_count = 0

/**
* The last id given to a worker run. Every message carries its run's id both ways (RDA-919):
* the worker is shared, so an answer is accepted only by the run that asked for it.
* @type {number}
*/
let last_run_id = 0

/**
* The end of the newest run's turn. ONE run at a time talks to the shared worker: a run asked
* for while another is going waits for this, then puts its own end here (take_turn).
* @type {Promise<void>}
*/
let turn_tail = Promise.resolve()



/**
* TAKE_TURN
* Queue behind every run already asked for.
* @returns {{ready: Promise<void>, done: Function}} `ready` settles when the turn comes;
*   `done()` hands it on, and must be called however the run ends (also while waiting).
*/
const take_turn = function() {

	const ready	= turn_tail
	let done	= () => {}
	const ended	= new Promise((resolve) => { done = resolve })
	turn_tail	= ready.then(() => ended)

	return { ready, done }
}//end take_turn



/**
* GET_BROWSER_WORKER
* The shared translation worker, held by `scope` (P2-24).
*
* The Worker is instantiated with `type: 'module'` so browser_transformer.js
* can use ES-module imports. The path is relative to the HTML page, not this
* module file, so it must remain the canonical tool_lang path regardless of
* which tool (tool_lang or tool_lang_multi) calls this function.
*
* The first call for a scope takes a hold on the shared worker (create_shared_resource:
* refcounted, released by the scope's dispose); later calls for the same scope reuse it.
* @param {Object} scope - lifecycle.js scope of the holder (the tool's instance_scope)
* @returns {Worker|null} the shared worker, or null for a holder that has already ended
*/
export const get_browser_worker = function(scope) {

	if (!scope || typeof scope.add!=='function') {
		throw new TypeError('get_browser_worker: the holder scope (the tool\'s instance_scope) is required')
	}
	if (scope.disposed) {
		return null
	}

	let slot = held_slots.get(scope)
	if (!slot) {
		slot = browser_worker.acquire(scope).value
		if (!slot) {
			return null
		}
		held_slots.set(scope, slot)
	}
	if (!slot.worker) {
		slot.worker = new Worker(
			'../../tools/tool_lang/translators/browser_transformer/browser_transformer.js',
			{ type : 'module' }
		)
	}

	return slot.worker
}//end get_browser_worker



/**
* DISPOSE_BROWSER_WORKER
* Terminate the shared worker NOW, freeing the ONNX model — after a fatal 'error' status
* from the worker, or a test resetting it. The holders keep their hold: the next get_browser_worker() builds a fresh
* worker and reloads the model. A tool's close does not call this — its instance scope
* releases its hold, and the last release terminates the worker (P2-24).
*
* Safe to call when no worker exists (no-op).
* @returns {boolean} Always true.
*/
export const dispose_browser_worker = function() {
	terminate_slot(live_slot)
	// a run of the terminated worker never answers: the next one does not wait for it
	turn_tail = Promise.resolve()
	return true
}//end dispose_browser_worker



/**
* CANCEL_BROWSER_TRANSLATION
* Ask the worker to abort the in-progress translation between blocks, and give up the runs
* still waiting their turn.
*
* Sends `{ cancel: true, run_id }` to the worker via postMessage. The worker checks
* this flag between block translations and responds with a 'cancelled' status
* message before stopping. The Promise returned by translate_component_browser
* resolves (not rejects) with `{ result: false, msg: 'Translation cancelled' }`
* when the worker acknowledges the cancellation.
*
* Note: cancellation is cooperative and takes effect only at a block boundary.
* A block already being processed by the model will run to completion first.
* The worker is NOT terminated — call dispose_browser_worker() afterwards if
* the user wants to fully release the model from memory.
*
* Nothing partial survives a cancellation: the blocks translated so far were
* streamed into the target component's live data by 'on_chunk', and the
* 'cancelled' handler puts the component's own value back before resolving. A
* cancel during the LAST block is still a cancellation: the worker re-checks before
* 'end', and an 'end' already in flight is not saved (cancel_count).
* @returns {boolean} Always true (the signal is fire-and-forget).
*/
export const cancel_browser_translation = function() {

	cancel_count++

	const worker = live_slot ? live_slot.worker : null
	if (worker) {
		// one run at a time is posted: the last id is the one going
		worker.postMessage({ cancel : true, run_id : last_run_id })
	}

	return true
}//end cancel_browser_translation



/**
* DEDALO_TO_LOCALE
* Convert a Dédalo lang code (e.g. 'lg-eng') to a BCP 47 base-language locale
* code (e.g. 'en') expected by the worker's models.
*
* The conversion uses the `locale` field of the matching entry in `json_langs`
* (the platform's language registry). Only the primary-language subtag is kept
* (everything before the first '-' in a full locale like 'en-US') because
* the worker's language tables expect short codes ('en', 'es', 'fr', …).
*
* NO FALLBACK (A1-02 re-review): an unknown Dédalo code, or an entry without a `locale`
* (lg-nolan, a language the registry does not map), is null and the caller REFUSES the
* run. The old 'en' fallback translated such a language as English — and saved the result
* as the target language's text.
* @param {string} dedalo_lang - Dédalo internal lang identifier, e.g. 'lg-eng'.
* @param {Array}  json_langs  - Array of lang-registry objects, each with at
*                               minimum { dd_lang: string, locale: string }.
*                               Obtained via get_json_langs() or options.json_langs.
* @returns {string|null} Short locale code ('en', 'es', 'fr', …), or null when unmapped.
*/
const dedalo_to_locale = function(dedalo_lang, json_langs) {

	const lang_obj = json_langs.find(item => item.dd_lang===dedalo_lang)
	const short = typeof lang_obj?.locale==='string'
		? lang_obj.locale.split('-')[0].trim()
		: ''

	return short || null
}//end dedalo_to_locale



/**
* Dédalo inline marks shielded from the model.
*
* Deliberately excludes 'html_style' (<strong>/<em>/<i>/<u>): those have native Markdown
* equivalents that html_to_markdown/markdown_to_html already round-trip, and the model
* handles Markdown emphasis far better than an opaque [[[n]]] token.
*
* 'reference' matches both halves of a reference pair (its pattern takes an optional '/').
* 'draw' is the pre-4.9.0 name of 'svg', still in records and still drawn (render_draw.js, the
* text_area layer picker): without it a draw mark travelled to the model as text (A1-02 final
* review, F2). Every key of tr.get_mark_pattern is here or in the gate's stated non-mark list
* (tool_lang_identity_roundtrip.test.ts), so a new tr.js mark cannot be missed again.
* @type {readonly string[]}
*/
export const DEDALO_MARKS = Object.freeze([
	'indexIn',
	'indexOut',
	'tc',
	'svg',
	'draw',
	'geo',
	'page',
	'person',
	'note',
	'reference',
	'lang'
])



/**
* EXTRACT_DEDALO_MARKS
* Find every Dédalo inline mark in a text, in document order, with its offsets.
*
* Two mark patterns can in principle match overlapping ranges; when they do, the
* first (and longest) match wins and the overlapped one is discarded, so a mark is
* never counted twice.
* @param {string} text - HTML string possibly containing Dédalo marks.
* @returns {Array<{start:number, end:number, mark:string}>} Sorted by start offset.
*/
export const extract_dedalo_marks = function(text) {

	const found = []
	for (let i = 0; i < DEDALO_MARKS.length; i++) {
		// tr.get_mark_pattern returns a FRESH global regex per call; matchAll copies it
		// and steps past a zero-length match, so the loop always terminates
		const pattern = tr.get_mark_pattern(DEDALO_MARKS[i])
		for (const match of text.matchAll(pattern)) {
			found.push({
				start	: match.index,
				end		: match.index + match[0].length,
				mark	: match[0]
			})
		}
	}

	// longest match first at any given offset, then drop anything it swallows
	found.sort((a, b) => (a.start - b.start) || (b.end - a.end))

	const marks = []
	let cursor = -1
	for (let i = 0; i < found.length; i++) {
		if (found[i].start < cursor) {
			continue
		}
		marks.push(found[i])
		cursor = found[i].end
	}

	return marks
}//end extract_dedalo_marks



/**
* SPANS_IN_TEXT
* Which of the given spans of an HTML string lie inside a TEXT node as the browser parses it
* (P1-2). Each span is swapped for a sentinel — a private-use delimiter pair around a fresh
* random nonce and the span's index — and the probe is parsed; a sentinel the parser left in a
* text node is a span in text. The sentinel holds no HTML metacharacter, so the swap cannot
* change the parse around it, and the nonce is drawn per call, so no stored text (raw or
* entity-encoded) can forge one.
* @param {string} text - HTML string.
* @param {Array<{start:number, end:number}>} spans - sorted, non-overlapping.
* @returns {Set<number>} indexes of the spans that lie in a text node.
*/
const spans_in_text = function(text, spans) {

	const in_text = new Set()
	if (spans.length===0) {
		return in_text
	}

	const nonce = Array.from(crypto.getRandomValues(new Uint32Array(2)), (n) => n.toString(16)).join('')

	// parsed in BODY context: a lone raw-text atom (a shielded <title>, <style>, <script>
	// fragment) would otherwise be hoisted into <head>, where no text node is walked
	let probe	= '<body>'
	let cursor	= 0
	for (let i = 0; i < spans.length; i++) {
		probe	+= text.slice(cursor, spans[i].start) + '\uE000' + nonce + ':' + i + '\uE001'
		cursor	= spans[i].end
	}
	probe += text.slice(cursor)

	const pattern = new RegExp('\uE000' + nonce + ':(\\d+)\uE001', 'g')
	for (const found of text_node_matches(probe, pattern)) {
		in_text.add(Number(found.slice(nonce.length + 2, -1)))
	}

	return in_text
}//end spans_in_text



/**
* EXTRACT_TEXT_MARKS
* The Dédalo marks of an HTML string that are TEXT (P1-2): each mark extract_dedalo_marks
* finds, kept only when it lies wholly inside one text node and carries no '<'.
*
* extract_dedalo_marks reads the string, attributes and comments included. A mark-shaped
* string inside a tag is MARKUP: shielded behind a token and put back as its raw bytes into
* the tag the browser re-serialised (double-quoted), a note mark in a single-quoted attribute
* — title='[note-…-data:"><img src=x onerror=…>:data]' — broke out of the attribute into the
* streaming overlay's innerHTML (stored XSS). Left alone, it travels inside the shielded tag
* as the browser serialises it ('"' as &quot;). '<' is refused on top: a mark that opens in
* text and closes inside a tag swallows the tag start, and its sentinel would read as text.
* @param {string} html - HTML string possibly containing Dédalo marks.
* @returns {Array<{start:number, end:number, mark:string}>} Sorted by start offset.
*/
export const extract_text_marks = function(html) {

	const text		= String(html)
	const marks		= extract_dedalo_marks(text)
	const in_text	= spans_in_text(text, marks)

	return marks.filter((mark, i) => in_text.has(i) && !mark.mark.includes('<'))
}//end extract_text_marks



/**
* RESTORE_TOKENS
* The ONE place a [[[n]]] token is put back as the bytes it stands for (P1-2). A token in a
* TEXT node is restored as written — a Dédalo mark, or a shielded tag, back where the source
* had it; a token anywhere else (an attribute, a tag, a comment: never placed there by the
* pipeline) is restored ESCAPED, so the bytes it stands for can never open an element or
* close an attribute. Single pass: a restored value is never read as a token again.
* @param {string} text - HTML carrying tokens.
* @param {Function} value_of - (token) => the string it stands for ('' drops it).
* @returns {string}
*/
const restore_tokens = function(text, value_of) {

	const occurrences	= [...text.matchAll(placeholder_re())].map((match) => ({
		start	: match.index,
		end		: match.index + match[0].length,
		token	: match[0]
	}))
	const in_text		= spans_in_text(text, occurrences)

	let out		= ''
	let cursor	= 0
	for (let i = 0; i < occurrences.length; i++) {
		const occurrence	= occurrences[i]
		const value			= String(value_of(occurrence.token) ?? '')
		out		+= text.slice(cursor, occurrence.start) + (in_text.has(i) ? value : escape_html(value))
		cursor	= occurrence.end
	}

	return out + text.slice(cursor)
}//end restore_tokens



/**
* MARK_PATTERN_SOURCES
* The Dédalo mark patterns as data, for the worker (A1-02 re-review 6, F2): block_runner.js
* finds a mark the model wrote in its raw answer before anything is conformed, and the
* worker never imports the Dédalo runtime — so the patterns travel with the blocks.
* @returns {Array<{source:string, flags:string}>}
*/
export const mark_pattern_sources = function() {

	return DEDALO_MARKS.map((mark) => {
		const pattern = tr.get_mark_pattern(mark)
		return { source: pattern.source, flags: pattern.flags }
	})
}//end mark_pattern_sources



/**
* CLASSIFY_MARK
* Decide whether a mark is one half of a paired mark or a standalone atom.
*
* index and reference marks come in pairs that wrap a span of text and share a numeric
* id — '[index-n-7-…]' … '[/index-n-7-…]'. Knowing that a token is the *close* of a
* specific *open* is what lets the repair place it deterministically when the model
* drops it. Everything else (tc, note, person, svg, draw, geo, page, lang) stands alone.
* @param {string} mark - The raw mark string.
* @returns {{kind:string, pair_key:string|null}} kind is 'open' | 'close' | 'atom'.
*/
const classify_mark = function(mark) {

	const match = mark.match(/^\[(\/)?(index|reference)-[a-z]-([0-9]{1,6})/)
	if (!match) {
		return { kind : 'atom', pair_key : null }
	}

	return {
		kind		: match[1] ? 'close' : 'open',
		pair_key	: `${match[2]}-${match[3]}`
	}
}//end classify_mark



/**
* REORDER_INVERTED_PAIRS
* Put a paired mark back in order when translation reversed it.
*
* index and reference marks come in an open/close pair sharing an id. Translation
* reorders words, and the model can emit the close before the open, producing invalid
* markup ('[/index-n-105]…[index-n-105]'). The mark multiset is intact, so the count
* check in validate_translation does not notice.
*
* The correct order is knowable from the mark itself (the '/' says which is the close),
* so this is a deterministic fix, not a guess: for any id whose close sits before its
* open, swap the two mark strings. Whatever text lies between them is then wrapped by a
* well-formed pair — approximately the right span, and always valid markup, which an
* inverted pair is not.
*
* Every reordered pair is returned so the caller can report it: we changed what the
* model produced, and the operator must see that we did. (v6 2cd51f17c7, 2026-07-15.)
* @param {string} text - Restored HTML, marks already back in place.
* @returns {{text:string, reordered:string[]}} reordered lists the open mark of each swapped pair.
*/
export const reorder_inverted_pairs = function(text) {

	// only marks in text (P1-2): moving a mark-shaped string out of an attribute into text
	// would plant whatever markup its bytes carry
	const marks = extract_text_marks(text)

	// group open/close by shared id
	const groups = new Map()
	for (const item of marks) {
		const classification = classify_mark(item.mark)
		if (!classification.pair_key) {
			continue
		}
		if (!groups.has(classification.pair_key)) {
			groups.set(classification.pair_key, {})
		}
		groups.get(classification.pair_key)[classification.kind] = item
	}

	// an edit swaps the two mark strings at their original offsets
	const edits		= []
	const reordered	= []
	for (const group of groups.values()) {
		if (group.open && group.close && group.close.start < group.open.start) {
			// the close currently sits earlier — put the open string there, and vice versa
			edits.push({ start : group.close.start, end : group.close.end, replacement : group.open.mark })
			edits.push({ start : group.open.start,  end : group.open.end,  replacement : group.close.mark })
			reordered.push(group.open.mark)
		}
	}

	if (edits.length===0) {
		return { text, reordered }
	}

	// apply right-to-left so earlier offsets stay valid as lengths change
	edits.sort((a, b) => b.start - a.start)

	let out = text
	for (const edit of edits) {
		out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end)
	}

	return { text : out, reordered }
}//end reorder_inverted_pairs



/**
* REPLACE_DEDALO_MARKS_WITH_PLACEHOLDERS
* Substitute Dédalo inline marks with numbered [[[n]]] tokens so the LLM never sees
* (and thus cannot corrupt) them.
*
* Tokens are numbered in DOCUMENT ORDER, not grouped by mark type. (The tags
* source_to_markdown shields are numbered after the marks; what the model sees is each
* block's tokens renumbered in order of appearance — build_blocks.)
* @param {string} source_text - Full HTML string, possibly containing Dédalo marks.
* @returns {{safe_source_text:string, placeholders:Object, descriptors:Array}}
*   placeholders maps token → original mark string.
*   descriptors is [{ token, kind, pair_key, pair }] with pair naming the token of the other half.
*/
export const replace_dedalo_marks_with_placeholders = function(source_text) {

	// only the marks in TEXT (P1-2): a mark-shaped string inside a tag travels in the tag
	const marks = extract_text_marks(source_text)

	const placeholders	= {}
	const descriptors	= []

	let safe_source_text	= ''
	let cursor				= 0

	for (let i = 0; i < marks.length; i++) {
		const mark	= marks[i]
		const token	= make_placeholder(i + 1)

		safe_source_text	+= source_text.slice(cursor, mark.start) + token
		cursor				= mark.end

		placeholders[token] = mark.mark

		const classification = classify_mark(mark.mark)
		descriptors.push({
			token		: token,
			kind		: classification.kind,
			pair_key	: classification.pair_key,
			pair		: null
		})
	}
	safe_source_text += source_text.slice(cursor)

	// link the two halves of each paired mark by their shared id
	const groups = new Map()
	for (let i = 0; i < descriptors.length; i++) {
		const descriptor = descriptors[i]
		if (!descriptor.pair_key) {
			continue
		}
		if (!groups.has(descriptor.pair_key)) {
			groups.set(descriptor.pair_key, [])
		}
		groups.get(descriptor.pair_key).push(descriptor)
	}
	for (const group of groups.values()) {
		const open	= group.find(item => item.kind==='open')
		const close	= group.find(item => item.kind==='close')
		if (open && close) {
			open.pair	= close.token
			close.pair	= open.token
		} else {
			// an unmatched half has no partner to anchor against — treat it as an atom
			// so the repair does not go looking for a token that was never there
			for (const item of group) {
				item.kind = 'atom'
			}
		}
	}

	return { safe_source_text, placeholders, descriptors }
}//end replace_dedalo_marks_with_placeholders





/**
* SOURCE_HAS_TOKEN_SHAPED_TEXT
* Does the source's own text contain something the pipeline would read as a [[[n]]] token?
*
* Tokens share their namespace with the record's text: a literal '[[[2]]]', '[[2]]' or
* '[[[ 2 ]]]' typed by a person would be normalised into the token [[[2]]] on the way back
* and take mark 2's place, or duplicate it. Such a source cannot be translated safely with
* bracket tokens, so the run is refused before the model starts (A1-02 review; the token
* form stays the v6 one — it is the form the models were shown to copy). The Dédalo marks
* themselves are removed first: their own brackets are not text.
* @param {string} source_text - The source HTML, marks intact.
* @returns {boolean}
*/
export const source_has_token_shaped_text = function(source_text) {

	// the marks a token replaces (extract_text_marks): one inside a tag travels in the tag as
	// written, so token-shaped text inside it would be read back as a token there
	const marks = extract_text_marks(source_text)

	let text	= ''
	let cursor	= 0
	for (const mark of marks) {
		text	+= source_text.slice(cursor, mark.start) + ' '
		cursor	= mark.end
	}
	text += source_text.slice(cursor)

	// NOT has_token_shaped_text(): that one skips the canonical [[[n]]] as a real token,
	// and the source has none yet — a literal '[[[3]]]' typed by a person is exactly the
	// collision this guards
	return extract_placeholders(normalize_placeholders(text)).length > 0
}//end source_has_token_shaped_text



/**
* SOURCE_TO_MARKDOWN
* The source HTML as the Markdown the model receives, with everything it must not touch
* turned into [[[n]]] tokens:
*   - the Dédalo marks (replace_dedalo_marks_with_placeholders), numbered first;
*   - every element with no Markdown form — <span style>, <sup>, <a href>, <img>, a table
*     with merged cells, anything unknown — through html_to_markdown's shield callback:
*     a start tag is an 'open' token, its end tag the paired 'close', a void or raw element
*     an 'atom'. The tag is restored like a mark — as the browser serialises it from the
*     source (DOMParser + outerHTML: attribute quoting and entities normalised, not a byte
*     copy of the stored string) — so the model never sees (and cannot corrupt, or forge)
*     markup, and markdown_to_html can escape everything it wrote (A1-02 review).
*     Headings, lists, quotes, rules, tables and <div> are shielded too: block structure
*     comes from the source, never from Markdown syntax the model writes (A1-02 re-review).
* @param {string} source_text - The source HTML (marks intact).
* @returns {{md:string, placeholders:Object, descriptors:Array, block_tokens:Set<string>, block_kinds:Map<string,string>, emphasis_tags:Object}}
*   placeholders: token → what it restores (a mark's bytes, or a serialised tag); descriptors: one per token,
*   shield tokens flagged `shield: true`; block_tokens: the tokens of block-level tags;
*   block_kinds: block token → 'open'|'close'|'atom' (segment_markdown cuts at their edges).
*/
export const source_to_markdown = function(source_text) {

	const { safe_source_text, placeholders, descriptors } = replace_dedalo_marks_with_placeholders(source_text)

	const block_tokens	= new Set()
	const block_kinds	= new Map()
	const by_token		= new Map(descriptors.map(item => [item.token, item]))

	const shield = function(request) {

		const token = make_placeholder(descriptors.length + 1)

		// a Dédalo mark INSIDE shielded markup (in the raw text of a <noembed> or <xmp>) travels
		// inside it: its token is put back into the markup here, so the mark is restored with
		// it — never left as a '[[[n]]]' no pass would restore. A mark-shaped string in an
		// attribute never became a token (extract_text_marks); restore_tokens escapes any token
		// outside a text node all the same (P1-2)
		placeholders[token] = restore_tokens(request.html, (inner) => placeholders[inner] ?? inner)

		const descriptor = {
			token		: token,
			kind		: request.kind,
			pair_key	: null,
			pair		: request.pair || null,
			shield		: true
		}
		descriptors.push(descriptor)
		by_token.set(token, descriptor)

		// the open half learns its close
		if (request.kind==='close' && request.pair && by_token.has(request.pair)) {
			by_token.get(request.pair).pair = token
		}
		if (request.block) {
			block_tokens.add(token)
			block_kinds.set(token, request.kind)
		}

		return token
	}

	// the source's own bold/italic tag names, so the Markdown comes back as them
	const emphasis_tags = emphasis_tags_of(safe_source_text)

	const md = html_to_markdown(safe_source_text, { shield, emphasis_tags })

	return { md, placeholders, descriptors, block_tokens, block_kinds, emphasis_tags }
}//end source_to_markdown



/**
* STRUCTURE_OUT_OF_ORDER
* How many of the shielded BLOCK tags (the text's structure: paragraphs of a shielded block,
* list items, cells, headings…) are not where the source had them, in relative order
* (A1-02 re-review). They never legitimately move — a translation moves words, not list
* items — and every one of them sits at a segment edge, hoisted out of the model's way; a
* model that still swapped '</li>' and '<li>' would build '<li>a<li></li>b</li>' and save
* it. Counted over the block tokens present exactly once in the result (a missing or
* duplicated one is accounted for elsewhere); any count above zero REFUSES the run.
* @param {string} source_md - The Markdown sent (document-wide tokens).
* @param {string} result_text - The translated Markdown (document-wide tokens).
* @param {Set<string>} block_tokens - source_to_markdown block_tokens.
* @returns {number} positions whose block token differs from the source's order.
*/
export const structure_out_of_order = function(source_md, result_text, block_tokens) {

	const result_tokens = extract_placeholders(result_text)
	const once = new Set(result_tokens.filter(token =>
		block_tokens.has(token) && result_tokens.indexOf(token)===result_tokens.lastIndexOf(token)
	))

	const expected	= extract_placeholders(source_md).filter(token => once.has(token))
	const got		= result_tokens.filter(token => once.has(token))

	let moved = 0
	for (let i = 0; i < expected.length; i++) {
		if (expected[i]!==got[i]) {
			moved++
		}
	}

	return moved
}//end structure_out_of_order



/**
* Paired Markdown emphasis delimiters, longest first so that '**' is matched before '*'.
* @type {string[]}
*/
const MD_DELIMITERS = ['**', '__', '*']



/**
* BALANCE_MARKDOWN_CHUNKS
* Make every chunk self-contained: close any emphasis run left open at the end of a chunk,
* and reopen it at the start of the next. (v6 55c816b41c)
*
* A chunk is a whole model input; handing the model '**Line one' — an opening delimiter
* with no partner — is handing it broken Markdown. segment_markdown prefers paragraph and
* line boundaries, so this rarely triggers; it still can when a paragraph is cut at a
* sentence.
*   in :  ['**Line one', 'Line two**']
*   out:  ['**Line one**', '**Line two**']
* An added delimiter goes inside the chunk's edge whitespace ('**a **' would not pair).
* The delimiters added are returned per chunk (closed / reopened): they are not the
* source's, and run_blocks removes them again where two translated chunks meet, so one
* emphasis run cut at a sentence comes back as ONE run (A1-02 re-review: '<b>a. b</b>'
* came back '<b>a.</b> <b>b</b>').
* @param {string[]} chunks - Markdown chunks, in document order.
* @returns {Array<{text:string, closed:string, reopened:string}>}
*/
const balance_markdown_chunks = function(chunks) {

	// delimiters left open when the previous chunk ended, innermost last
	let carried = []

	return chunks.map(function(chunk){

		// the added delimiters go INSIDE the chunk's edge whitespace: a delimiter is an
		// opener only before a non-space and a closer only after one (markdown_utils.js
		// delimiter_pairs) — ' __a' or 'a __' would be deleted as unpaired
		const reopened	= carried.join('')
		const lead		= chunk.match(/^\s*/)[0]
		const text		= lead + reopened + chunk.slice(lead.length)

		const open = []
		for (let i = 0; i < text.length; i++) {

			// every delimiter is one: the text's own '*' and '_' are tokens (markdown_utils.js
			// shield_literals)
			const delimiter = MD_DELIMITERS.find(item => text.startsWith(item, i))
			if (!delimiter) {
				continue
			}

			const position = open.lastIndexOf(delimiter)
			if (position===-1) {
				open.push(delimiter)
			}else{
				open.splice(position, 1)
			}
			i += delimiter.length - 1
		}

		// close what is still open, innermost first, and carry it into the next chunk
		carried = open.slice()

		const closed	= open.slice().reverse().join('')
		const trail		= text.match(/\s*$/)[0]

		return { text : text.slice(0, text.length - trail.length) + closed + trail, closed, reopened }
	})
}//end balance_markdown_chunks



/**
* HOIST_EDGE_PLACEHOLDERS
* Pull the markers off the front and back of a chunk so the model never sees them.
* (v6 55c816b41c)
*
* The most reliable way to stop the model corrupting a marker is not to show it one. A
* Dédalo mark overwhelmingly sits at a segment edge — a timecode opening a segment, an index
* close ending one — and an edge marker's position in the translation is not in question.
* Whitespace between the edge markers and the body stays with the marker, and edge
* whitespace with no marker is hoisted too (A1-02 re-review: the worker trims the model's
* answer, so a space before a <br> or at the end of a cell was lost), so
* prefix + body + suffix reproduces the chunk exactly. A chunk made ENTIRELY of markers is
* left whole (block_runner.js returns it without a model call).
* @param {string} chunk - Markdown chunk carrying document-wide [[[n]]] tokens.
* @returns {{prefix:string, body:string, suffix:string}}
*/
const hoist_edge_placeholders = function(chunk) {

	const leading	= chunk.match(/^(?:\s*\[\[\[\d+\]\]\])*\s*/)
	const prefix	= leading ? leading[0] : ''

	let body = chunk.slice(prefix.length)

	const trailing	= body.match(/\s*(?:\[\[\[\d+\]\]\]\s*)*$/)
	const suffix	= trailing ? trailing[0] : ''

	body = body.slice(0, body.length - suffix.length)

	if (body.trim().length===0) {
		return { prefix : '', body : chunk, suffix : '' }
	}

	return { prefix, body, suffix }
}//end hoist_edge_placeholders



/**
* BUILD_BLOCKS
* Turn the segmented Markdown into the block payload the worker consumes. (v6 55c816b41c)
*
* Chunks are balanced first (no chunk reaches the model with a dangling emphasis
* delimiter), their edge markers HOISTED out of the model input, and the tokens left in the
* body renumbered to a local 1..k sequence: local single-digit ids are cheaper for the model
* to copy than document-wide ones like [[[47]]]. The worker translates and repairs in local
* space and maps back to document-wide tokens via restore_map (block_runner.js
* to_global_tokens); the hoisted prefix/suffix are document-wide already.
*
* Each block carries the `sep` of its segment — the literal text that preceded it in the
* source — and the worker rejoins with it: a hardcoded '\n\n' turned a record of one <p>
* with four <br> into twenty-five <p>.
* @param {Array<{text:string, sep:string}>} segments - from segment_markdown.
* @param {Array} descriptors - Document-wide descriptors (source_to_markdown).
* `closed` / `reopened` are the emphasis delimiters balancing added (balance_markdown_chunks).
* @returns {Array<{text:string, placeholders:Array, restore_map:Object, prefix:string, suffix:string, sep:string, closed:string, reopened:string}>}
*/
export const build_blocks = function(segments, descriptors) {

	const by_token = new Map(descriptors.map(item => [item.token, item]))

	const balanced = balance_markdown_chunks(segments.map(item => item.text))

	return balanced.map(function({ text : chunk, closed, reopened }, index){

		const hoisted = hoist_edge_placeholders(chunk)

		// global token → local token, in order of appearance within the body
		const local_of = new Map()
		const tokens = extract_placeholders(hoisted.body)
		for (let i = 0; i < tokens.length; i++) {
			if (!local_of.has(tokens[i])) {
				local_of.set(tokens[i], make_placeholder(local_of.size + 1))
			}
		}

		// single pass, so a rewritten token can never be rewritten again
		const text = hoisted.body.replace(placeholder_re(), (match) => local_of.get(match) || match)

		const block_placeholders	= []
		const restore_map			= {}
		for (const [global_token, local_token] of local_of) {

			restore_map[local_token] = global_token

			const descriptor = by_token.get(global_token)
			// the other half of a pair may have landed in a different chunk or been hoisted
			// out of this one: with no anchor here, it behaves as an atom
			const pair_local = descriptor?.pair
				? local_of.get(descriptor.pair)
				: null

			block_placeholders.push({
				token	: local_token,
				kind	: pair_local ? descriptor.kind : 'atom',
				pair	: pair_local || null
			})
		}

		return {
			text			: text,
			placeholders	: block_placeholders,
			restore_map		: restore_map,
			prefix			: hoisted.prefix,
			suffix			: hoisted.suffix,
			sep				: segments[index].sep,
			closed			: closed,
			reopened		: reopened
		}
	})
}//end build_blocks



/**
* REORDER_INVERTED_TOKENS
* Put a shielded tag pair back in order when translation reversed it: the end tag's token
* before its start tag's ('</span>…<span style>') is invalid markup. The order is knowable
* from the descriptors, so this is a deterministic swap, reported like a reordered mark pair
* (reorder_inverted_pairs does the same for the Dédalo marks, after they are restored).
* @param {string} text - Translated Markdown, document-wide tokens.
* @param {Array} descriptors - source_to_markdown descriptors.
* @returns {{text:string, reordered:string[]}} reordered lists the open token of each swapped pair.
*/
export const reorder_inverted_tokens = function(text, descriptors) {

	const edits		= []
	const reordered	= []
	for (const descriptor of descriptors) {
		if (!descriptor.shield || descriptor.kind!=='open' || !descriptor.pair) {
			continue
		}
		const open_at	= text.indexOf(descriptor.token)
		const close_at	= text.indexOf(descriptor.pair)
		if (open_at===-1 || close_at===-1 || close_at > open_at) {
			continue
		}
		edits.push({ start : close_at, end : close_at + descriptor.pair.length, replacement : descriptor.token })
		edits.push({ start : open_at,  end : open_at + descriptor.token.length, replacement : descriptor.pair })
		reordered.push(descriptor.token)
	}

	// right to left, so earlier offsets stay valid
	edits.sort((a, b) => b.start - a.start)

	let out = text
	for (const edit of edits) {
		out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end)
	}

	return { text : out, reordered }
}//end reorder_inverted_tokens



/**
* RESTORE_PLACEHOLDERS
* Put the original bytes (Dédalo marks, shielded tags) back where their tokens ended up.
*
* Every token must be present EXACTLY ONCE, and nothing is guessed here:
*   - a DUPLICATED token: every copy is removed and it is reported — which copy is the
*     right one is unknowable, and keeping the first (v6) would put the mark at a guessed
*     place while reporting it as present;
*   - a MISSING token: reported (its mark is then missing, its tag pair unbalanced);
*   - a STRAY token ([[[99]]] when only 12 exist): removed and reported — it maps to
*     nothing, and left in it would be saved as the literal text '[[[99]]]'.
* The worker already guarantees each block's tokens exactly once, so on this side any of
* the three means an invariant broke: the caller refuses the run.
* @param {string} translated_text - Text carrying document-wide tokens.
* @param {Object} placeholders    - token → original bytes.
* @returns {{text:string, duplicated:string[], missing:string[], residual:string[]}} tokens.
*/
export const restore_placeholders = function(translated_text, placeholders) {

	const counts = new Map()
	for (const token of extract_placeholders(translated_text)) {
		counts.set(token, (counts.get(token) || 0) + 1)
	}

	const duplicated	= []
	const missing		= []
	const residual		= []
	for (const token of Object.keys(placeholders)) {
		const count = counts.get(token) || 0
		if (count===0) {
			missing.push(token)
		}else if (count > 1) {
			duplicated.push(token)
		}
	}
	for (const token of counts.keys()) {
		if (!Object.hasOwn(placeholders, token)) {
			residual.push(token)
		}
	}

	// single pass: a restored mark can never be read as a token again; a token outside a
	// text node is restored escaped (restore_tokens, P1-2)
	const drop = new Set([...duplicated, ...residual])
	const text = restore_tokens(translated_text, (token) => drop.has(token)
		? ''
		: placeholders[token])

	return { text, duplicated, missing, residual }
}//end restore_placeholders



/**
* COUNT_EMPHASIS_LOST
* How many inline formatting spans the translation dropped (opening tags only; a negative
* delta — emphasis added — is reported as zero). REPORTED, never a reason to refuse: losing
* an <em> is cosmetic, and treating it like a lost mark would make every run need review.
* (v6 55c816b41c)
* @param {string} source_text
* @param {string} restored_text
* @returns {number}
*/
const count_emphasis_lost = function(source_text, restored_text) {

	const pattern = /<(strong|b|em|i|u)\b[^>]*>/gi

	const source_count	= (source_text.match(pattern) || []).length
	const result_count	= (restored_text.match(pattern) || []).length

	return Math.max(0, source_count - result_count)
}//end count_emphasis_lost



/**
* IS_DEGENERATE
* Has the model produced a repetition loop rather than a translation? (v6 55c816b41c)
*
* The last line of defence, and the only one that does not depend on a heuristic having
* fired upstream: arithmetic on the plain text (markup and Dédalo marks removed, so a long
* index mark does not distort the ratio), the ratio and the measure of a script's characters
* being the worker's own (block_runner.js is_too_long). Sources under 20 are not judged.
* @param {string} source_text   - The original HTML value.
* @param {string} restored_text - The translated HTML value.
* @returns {boolean}
*/
const is_degenerate = function(source_text, restored_text) {

	const plain = (html) => html
		.replace(/<[^>]*>/g, ' ')
		.replace(/\[[^\]]*\]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()

	const source_plain = plain(source_text)
	if (script_length(source_plain) < 20) {
		return false
	}

	return is_too_long(plain(restored_text), source_plain)
}//end is_degenerate



/**
* VALIDATE_TRANSLATION
* Account for every Dédalo mark and every shielded tag between the source value and the
* translated one, and decide whether the result may be saved.
*
* The marks are counted directly — the multiset of marks must be preserved exactly (the
* translation may move them, never drop, invent or duplicate one): a dropped index mark
* silently breaks a thesaurus link. Shielded tags are accounted for by their tokens.
*
* REFUSED (nothing saved — audit row A1-02 and its review; v6 d3991c3a66 offered the
* operator an accept/discard choice instead, owner ruling Q2 2026-11-22 keeps the TS
* split):
*   missing / added       — marks the result lacks, or has that the source does not
*   unrepairable          — tokens the worker could not place (position unknown)
*   duplicated            — tokens the model wrote more than once (every copy removed)
*   tags_missing          — shielded tags whose token did not come back
*   stray                 — main-thread tokens that map to nothing
*   outside_text          — marks that ended up inside markup rather than text
*   structure_moved       — block tags out of their source order (structure_out_of_order)
*   tags_crossed          — tags that close inside another opened after them (tags_crossed)
*   degenerate            — the result is a repetition loop (is_degenerate)
* SAVED WITH WARNINGS (Q2: save-with-warning, no accept/discard step):
*   repaired / reordered  — positions WE chose
*   residual              — tokens the model invented, removed
*   sentences_short       — passages whose answer ends fewer sentences than the source
*                           (block numbers): possibly cut short (A1-02 re-review 5, L3)
*   emphasis_moved        — passages whose bold/italic/code sits on other words than the
*                           source's (block numbers; A1-02 final review, F1)
* REPORTED ONLY: emphasis_lost.
* @param {string} source_text   - The original HTML value (marks intact).
* @param {string} restored_text - The translated HTML value, restored and reordered.
* @param {Object} extra         - { repaired, unrepairable, duplicated, residual, reordered,
*   tags_missing, stray, outside_text, structure_moved, tags_crossed, sentences_short, emphasis_moved,
*   written_marks — marks found in the translated Markdown, where every real one is a token }
* @returns {Object} the report; `refused` and `uncertain_count` decide.
*/
export const validate_translation = function(source_text, restored_text, extra) {

	const source_marks = extract_dedalo_marks(source_text).map(item => item.mark)
	const result_marks = extract_dedalo_marks(restored_text).map(item => item.mark)

	const counts = new Map()
	for (const mark of source_marks) {
		counts.set(mark, (counts.get(mark) || 0) + 1)
	}
	for (const mark of result_marks) {
		counts.set(mark, (counts.get(mark) || 0) - 1)
	}

	const missing	= []
	const added		= []
	for (const [mark, delta] of counts) {
		for (let i = 0; i < delta; i++) {
			missing.push(mark)
		}
		for (let i = 0; i < -delta; i++) {
			added.push(mark)
		}
	}
	// a mark written into the Markdown that did not survive to the result as itself
	const surviving = [...added]
	for (const mark of extra?.written_marks || []) {
		const at = surviving.indexOf(mark)
		if (at === -1) {
			added.push(mark)
		} else {
			surviving.splice(at, 1)
		}
	}

	const report = {
		missing			: missing,
		added			: added,
		unrepairable	: extra?.unrepairable || [],
		duplicated		: extra?.duplicated || [],
		tags_missing	: extra?.tags_missing || [],
		stray			: extra?.stray || [],
		outside_text	: extra?.outside_text || 0,
		structure_moved	: extra?.structure_moved || 0,
		tags_crossed	: extra?.tags_crossed || 0,
		degenerate		: is_degenerate(source_text, restored_text),
		repaired		: extra?.repaired || [],
		reordered		: extra?.reordered || [],
		residual		: extra?.residual || [],
		sentences_short	: extra?.sentences_short || [],
		emphasis_moved	: extra?.emphasis_moved || [],
		emphasis_lost	: count_emphasis_lost(source_text, restored_text),
		total_marks		: source_marks.length
	}

	report.refused =
		report.missing.length>0 ||
		report.added.length>0 ||
		report.unrepairable.length>0 ||
		report.duplicated.length>0 ||
		report.tags_missing.length>0 ||
		report.stray.length>0 ||
		report.outside_text>0 ||
		report.structure_moved>0 ||
		report.tags_crossed>0 ||
		report.degenerate===true

	// positions or presence WE decided rather than the model: saved, and reported
	report.uncertain_count =
		report.repaired.length +
		report.reordered.length +
		report.residual.length +
		report.sentences_short.length +
		report.emphasis_moved.length

	return report
}//end validate_translation



/**
* TAGS_CROSSED
* How many tags of the result close INSIDE another that opened after them (A1-02
* re-review): '<span>a <sub>b</span> c</sub>', or emphasis crossing a shielded tag
* ('<strong>a <span>b</strong> c</span>'). Each half is present once and in order — the
* other checks pass — and the browser would still rebuild the markup into something the
* source never had. Counted over the shielded open/close tokens and the tags
* markdown_to_html emits (<p>, <strong>/<b>, <em>/<i>, <u>, <code> — the model's own '<' is escaped
* text), on the HTML BEFORE the tokens are restored; any count above zero REFUSES the run.
* The source is well nested by construction (a DOM, walked), so its own count is zero.
* @param {string} html - markdown_to_html output, tokens not yet restored.
* @param {Array} descriptors - source_to_markdown descriptors.
* @returns {number}
*/
export const tags_crossed = function(html, descriptors) {

	const pair_of = new Map()
	for (const descriptor of descriptors) {
		if (descriptor.shield && descriptor.pair && (descriptor.kind==='open' || descriptor.kind==='close')) {
			pair_of.set(descriptor.token, descriptor)
		}
	}

	const stack		= []
	const broken	= new Set() // opens already counted as crossed: their close is not counted again
	let crossed		= 0
	for (const match of String(html).matchAll(/\[\[\[\d+\]\]\]|<(\/?)(p|strong|b|em|i|u|code)>/g)) {
		let id		= null
		let closing	= false
		if (match[0].startsWith('[[[')) {
			const descriptor = pair_of.get(match[0])
			if (!descriptor) {
				continue // a Dédalo mark or an atom: no nesting of its own
			}
			closing	= descriptor.kind==='close'
			id		= closing ? descriptor.pair : descriptor.token
		}else{
			closing	= match[1]==='/'
			id		= match[2]
		}
		if (!closing) {
			stack.push(id)
			continue
		}
		const at = stack.lastIndexOf(id)
		if (at===-1) {
			if (broken.has(id)) {
				broken.delete(id)
			}else{
				crossed++ // a close whose open never opened
			}
			continue
		}
		// every tag still open above it is crossed by this close
		for (const crossed_id of stack.slice(at + 1)) {
			broken.add(crossed_id)
			crossed++
		}
		stack.length = at
	}

	return crossed
}//end tags_crossed



/**
* The render classes this engine reads and writes: 'html' (component_text_area) and 'text'
* (component_input_text), whose value is plain characters.
* @type {string[]}
*/
const TRANSLATABLE_CLASSES = ['html', 'text']



/**
* PLAIN_TO_HTML / HTML_TO_PLAIN
* A plain-text value as the HTML the pipeline works on, and back (RDA-892). Parsed as HTML
* unescaped, 'C<AES>AR' was an element and '&' came back as '&amp;', stored in a field that
* shows its characters as they are. A line break is a <br>, the only element such a value
* ever holds. The way back is ONE pass: '&amp;lt;' is the text '&lt;', never '<'.
* @param {string} text
* @returns {string}
*/
const plain_to_html = (text) => text
	.replaceAll('&', '&amp;')
	.replaceAll('<', '&lt;')
	.replaceAll('>', '&gt;')
	.replace(/\r\n|\r|\n/g, '<br>')

const PLAIN_CHARACTERS = {
	'<br>'		: '\n',
	'&lt;'		: '<',
	'&gt;'		: '>',
	'&quot;'	: '"',
	'&nbsp;'	: '\u00a0',
	'&amp;'		: '&'
}
const html_to_plain = (html) => html.replace(
	/<br>|&(?:lt|gt|quot|nbsp|amp);/g,
	(match) => PLAIN_CHARACTERS[match]
)//end html_to_plain



/**
* PREPARE_TRANSLATION
* The source HTML as the blocks the worker translates — the pre-run half of the one
* pipeline (finish_translation is the other; the identity round-trip gate runs both):
*   the token-collision check, source_to_markdown, segment_markdown with the block cuts,
*   build_blocks. &nbsp; is decoded by the PARSER, where it is an entity (text, attributes):
*   the model sees U+00A0 and escape_html writes it back as &nbsp;, so '10&nbsp;km' stays
*   '10&nbsp;km' (A1-02 re-review); in the raw text of a <xmp> or <noembed> it is six
*   characters, restored as they were (re-review 5 — a string-wide decode turned them into
*   U+00A0, and changed a Dédalo mark that carried one).
* @param {string} source_text - The source value, marks intact.
* @param {string} [render_class='html'] - the component's: 'text' for a plain-text value,
*   which finish_translation then gives back as plain text.
* @returns {Object} { refused: 'token_collision' } or { is_plain, edges, clean_source_text, md, placeholders,
*   descriptors, block_tokens, block_kinds, segments, blocks, to_html }
*/
export const prepare_translation = function(source_text, render_class='html') {

	const is_plain = render_class==='text'

	// the spaces at the ends of a plain value are not the model's: put back by to_stored_form
	const edges = is_plain ? [/^\s*/, /\s*$/].map(edge => String(source_text).match(edge)[0]) : ['', '']

	const clean_source_text = is_plain
		? plain_to_html(String(source_text).trim())
		: String(source_text)

	// the source's own text must not look like a token (it would be read back as one)
	if (source_has_token_shaped_text(clean_source_text)) {
		return { refused : 'token_collision' }
	}

	// shield the Dédalo marks and every tag without a Markdown form behind [[[n]]] tokens,
	// and convert the rest to Markdown (see source_to_markdown)
	const { md, placeholders, descriptors, block_tokens, block_kinds, emphasis_tags } = source_to_markdown(clean_source_text)
	if (has_token_shaped_text(md)) {
		// two tokens (or a token and a bracket of the text) that touch can form one
		return { refused : 'token_collision' }
	}

	// segment, then one block per segment (balanced, edges hoisted, tokens renumbered)
	// SEGMENT_MAX_CHARS is small on purpose (v6 55c816b41c): TranslateGemma is a
	// sentence-level model and 1000-character blocks were the dominant cause of its
	// repetition loops; at this size nearly every mark sits at a segment edge, where it is
	// hoisted out of the model's way. The cost is more model calls per record.
	// Every edge of a shielded block tag is a cut too (block_kinds): an item, a cell, a
	// paragraph of a shielded block is its own segment, its structural tokens hoisted.
	const segments	= segment_markdown(md, SEGMENT_MAX_CHARS, { block_kinds })
	const blocks	= build_blocks(segments, descriptors)

	// mark html for markdown_to_html: a shielded block-level element is not wrapped in <p>
	// and '**' / '*' as the source's own tag names
	const to_html = (markdown) => markdown_to_html(markdown, { block_tokens, emphasis_tags })

	return { is_plain, edges, clean_source_text, md, placeholders, descriptors, block_tokens, block_kinds, emphasis_tags, segments, blocks, to_html }
}//end prepare_translation



/**
* TO_STORED_FORM
* The pipeline's HTML in the form the component stores.
* @param {Object} prepared - prepare_translation() output.
* @param {string} html
* @returns {string}
*/
const to_stored_form = (prepared, html) => prepared.is_plain && html!==''
	? prepared.edges[0] + html_to_plain(html) + prepared.edges[1]
	: html



/**
* FINISH_TRANSLATION
* The worker's accumulated Markdown as the value to save (HTML, or the plain text of a
* 'text' component), and the report that decides
* whether it may be saved — the post-run half of the one pipeline:
*   shielded tag pairs the translation reversed go back in order (tokens); Markdown → HTML
*   (every character the model wrote escaped); nesting checked (tags_crossed); marks and
*   tags restored — every token exactly once; reversed Dédalo mark pairs put back in order;
*   validate_translation (the marks counted against the source directly — repair_stats
*   alone is not trusted).
* @param {Object} prepared - prepare_translation() output.
* @param {string} translated_md - document-wide-token Markdown (the worker's accumulated_text).
* @param {Object} [repair_stats] - the worker's { repaired, unrepairable, duplicated, residual, sentences_short,
*   emphasis_moved }.
* @returns {{restored_text:string, report:Object}}
*/
export const finish_translation = function(prepared, translated_md, repair_stats) {

	const { clean_source_text, md, placeholders, descriptors, block_tokens, to_html } = prepared

	const ordered_tokens	= reorder_inverted_tokens(String(translated_md ?? ''), descriptors)
	const html_tokens		= to_html(ordered_tokens.text)
	const restored			= restore_placeholders(html_tokens, placeholders)

	// translation can reverse a paired mark (close before open) — put it
	// back in order before validating and saving, and report it
	const ordered		= reorder_inverted_pairs(restored.text)
	const restored_text	= ordered.text

	const stats			= repair_stats || {}
	const shield_tokens	= new Set(descriptors.filter(item => item.shield).map(item => item.token))
	const outside_count	= (html) =>
		extract_dedalo_marks(html).length - marks_in_text_nodes(html, extract_dedalo_marks).length

	// every real mark is a token in the translated Markdown: a mark there was WRITTEN (by the
	// model, or a worker that let it through) — counted as added even if the Markdown
	// conversion mangles it into text (F2)
	const written_marks = extract_dedalo_marks(String(translated_md ?? '')).map(item => item.mark)

	const report = validate_translation(clean_source_text, restored_text, {
		written_marks	: written_marks,
		repaired		: stats.repaired || [],
		unrepairable	: stats.unrepairable || [],
		duplicated		: [...(stats.duplicated || []), ...restored.duplicated],
		residual		: stats.residual || [],
		sentences_short	: stats.sentences_short || [],
		emphasis_moved	: stats.emphasis_moved || [],
		reordered		: [...ordered.reordered, ...ordered_tokens.reordered],
		tags_missing	: restored.missing.filter(token => shield_tokens.has(token)),
		stray			: restored.residual,
		structure_moved	: structure_out_of_order(md, ordered_tokens.text, block_tokens),
		tags_crossed	: tags_crossed(html_tokens, descriptors),
		outside_text	: Math.max(0, outside_count(restored_text) - outside_count(clean_source_text))
	})

	return { restored_text : to_stored_form(prepared, restored_text), report }
}//end finish_translation



/**
* BLOCK_FAILURE_TEXT
* What went wrong with a failed block, in the operator's language (A1-02 re-review 5, L4):
* the worker sends a CODE (block_runner.js BLOCK_ERROR_CODES) and a detail, never words; the
* tool's register.json label 'block_<code>' words it, the English text is the fallback. A
* failure without a code (a timeout, a crashed model) shows the worker's message.
* @param {{code:(string|null), detail:string, message:string}} failed - a failed_blocks entry
* @param {Function} get_label - (key) => string|null; the tool label resolver.
* @returns {string}
*/
export const block_failure_text = function(failed, get_label) {

	if (!failed?.code || !Object.hasOwn(BLOCK_ERROR_CODES, failed.code)) {
		return failed?.message || ''
	}

	const worded = get_label(`block_${failed.code}`) || BLOCK_ERROR_CODES[failed.code]

	return failed.detail ? `${worded} (${failed.detail})` : worded
}//end block_failure_text



/**
* MARK_REPORT_LINES
* The operator-facing account of the report, most consequential first, one line per kind.
* Used both for a refused run (under 'translation_review_needed') and for a run saved with
* positions we chose (under 'translation_saved_with_warnings').
* @param {Object} report - validate_translation() output.
* @param {Function} get_label - (key, ...args) => string|null; the tool label resolver.
* @returns {string[]}
*/
export const mark_report_lines = function(report, get_label) {

	const lines = []

	// a loop instead of a translation: every other line is moot, the text is garbage
	if (report.degenerate===true) {
		lines.push(
			get_label('translation_degenerate')
			|| 'The model repeated itself instead of translating.'
		)
	}

	// marks (and shielded tags) that are gone or that nobody could place. A token the
	// model duplicated had every copy removed, so it is counted here as missing.
	const unplaced = report.missing.length + report.unrepairable.length + report.tags_missing.length
	if (unplaced>0) {
		lines.push(
			get_label('marks_unplaced', unplaced)
			|| `${unplaced} marks could not be placed`
		)
	}

	// marks in the translation that the source does not have
	if (report.added.length>0) {
		lines.push(
			get_label('marks_invented', report.added.length)
			|| `${report.added.length} marks that are not in the source text appeared in the translation`
		)
	}

	// marks that landed inside markup instead of text
	if (report.outside_text>0) {
		lines.push(
			get_label('marks_outside_text', report.outside_text)
			|| `${report.outside_text} marks ended up inside the markup instead of the text`
		)
	}

	// the text's structure (list items, cells, paragraphs of a shielded block) out of order
	if (report.structure_moved>0) {
		lines.push(
			get_label('tags_out_of_order', report.structure_moved)
			|| `${report.structure_moved} tags of the text's structure (paragraphs, list items, table cells) came back out of order`
		)
	}

	// tags that close inside another one: the browser would rebuild markup the source never had
	if (report.tags_crossed>0) {
		lines.push(
			get_label('tags_crossed', report.tags_crossed)
			|| `${report.tags_crossed} tags came back wrongly nested (closing inside another tag)`
		)
	}

	// marks we re-inserted ourselves: present, but WE chose the position
	if (report.repaired.length>0) {
		lines.push(
			get_label('marks_repositioned', report.repaired.length, report.total_marks)
			|| `${report.repaired.length} of ${report.total_marks} marks were repositioned automatically`
		)
	}

	// pairs the translation reversed, which we put back in open→close order
	if (report.reordered.length>0) {
		lines.push(
			get_label('marks_reordered', report.reordered.length)
			|| `${report.reordered.length} linked marks were reversed by the translation and reordered`
		)
	}

	// passages that came back with fewer sentences than they had: possibly cut short
	if (report.sentences_short.length>0) {
		lines.push(
			get_label('sentences_short', report.sentences_short.length)
			|| `${report.sentences_short.length} passages came back with fewer sentences than the source: the translation may be cut short`
		)
	}

	// passages whose bold/italic/code the model put on other words than the source's
	if (report.emphasis_moved.length>0) {
		lines.push(
			get_label('emphasis_moved', report.emphasis_moved.length)
			|| `${report.emphasis_moved.length} passages have bold, italic or code on other words than the source: check the formatting`
		)
	}

	// markers the model duplicated, invented, or that map to nothing — removed
	const invalid = report.residual.length + report.duplicated.length + report.stray.length
	if (invalid>0) {
		lines.push(
			get_label('marks_removed_invalid', invalid)
			|| `${invalid} invalid markers were removed`
		)
	}

	// formatting the model dropped: never a reason on its own, listed when lines are shown
	if (report.emphasis_lost>0 && lines.length>0) {
		lines.push(
			get_label('emphasis_lost', report.emphasis_lost)
			|| `${report.emphasis_lost} text styles (bold, italic) were lost`
		)
	}

	return lines
}//end mark_report_lines






/**
* MERGE_REPORTS
* One report for a run of several values (validate_translation's, one per value): lists
* joined, counts added, a flag up when any value raised it.
* @param {Object[]} reports - at least one
* @returns {Object}
*/
const merge_reports = function(reports) {

	const merge_values = (a, b) => {
		if (Array.isArray(a)) {
			return [...a, ...b]
		}
		return typeof a==='boolean' ? (a || b) : a + b
	}

	return reports.reduce((merged, report) => Object.fromEntries(
		Object.keys(merged).map(key => [key, merge_values(merged[key], report[key])])
	))
}//end merge_reports



/**
* GET_SOURCE_VALUES
* Every value of the source component that has text, in order (RDA-1227: only the first was
* read, and the run said 'completed').
*
* Dédalo component data can be shaped in two ways depending on the component type
* and the server response version:
*   - v7 style: `data.entries[]` — array of { id, value } objects (preferred)
*   - legacy:   `data.value[]`   — plain array of strings
*
* This function normalises both shapes: it looks for `entries` first, then falls
* back to `value`. A scalar (non-array) value is also accepted and wrapped in
* an array, which handles components that return a bare string.
* @param {Object} source_component - A fully initialised component instance with a
*                                    `data` property (entries[] or value[]).
* @returns {Array<{text: string, id: (number|string|null), key: number, ids: Array}>} `id` is
*   the item's, shared by its versions in every language; `key` its place in the source;
*   `ids` those of the whole source, blank items included.
*/
const get_source_values = function(source_component) {

	const raw_value = source_component.data.entries || source_component.data.value
	const source_entries = Array.isArray(raw_value)
		? raw_value
		: (raw_value ? [raw_value] : [])

	return source_entries
		.map((entry, key) => ({
			text	: typeof entry==='string' ? entry : String(entry?.value ?? ''),
			id		: entry?.id ?? null,
			key		: key,
			ids		: source_entries.map(item => item?.id ?? null)
		}))
		.filter(item => item.text.trim()!=='')
}//end get_source_values



/**
* TARGET_ENTRY_ID
* The id the translation of one source value is stored under. Item N in another language IS
* item N: the target's entry of the same id. Failing that, the target's entry in the same
* place when its id belongs to no source item, a blank one included (data from before the ids were shared).
* Failing both, the source's own id: a new version of that item.
* @param {Object} source_value - one get_source_values() item
* @param {Array} target_entries - the target component's stored entries
* @returns {number|string|null}
*/
const target_entry_id = function(source_value, target_entries) {

	const same = (a, b) => a!==null && a!==undefined && String(a)===String(b)

	if (target_entries.some(entry => same(entry?.id, source_value.id))) {
		return source_value.id
	}
	const in_place = target_entries[source_value.key]?.id
	const is_free = in_place!==undefined && in_place!==null
		&& !source_value.ids.some(id => same(id, in_place))

	return is_free ? in_place : source_value.id
}//end target_entry_id



/**
* SAVE_LANDED
* Whether a component_common save() answer means the translated entry IS STORED.
* save() never rejects, so its answer is the only evidence:
*  - a failure envelope: not stored (the server refused, the transport failed,
*    or save() refused to send — page identity revoked, already saving: Q8.1
*    `client.refused`);
*  - a SKIP (request_skipped): save() sent nothing. That is a success only when
*    the value was ALREADY stored — the no-change exit, decided by the same
*    comparison save() makes (the entry against db_data's entry of the same id);
*    a superseded edit wrote nothing;
*  - any other envelope: stored.
* Measures the outcome, never which internal exit save() took.
* @param {Object} target_component - the instance that was saved
* @param {Object} save_response - what save() resolved (always an envelope)
* @param {Object} entry - the entry that was sent ({id?, value})
* @return {boolean}
*/
const save_landed = function(target_component, save_response, entry) {

	if (!save_response || request_skipped(save_response)) {
		const entry_id = entry?.id
		if (entry_id===undefined || entry_id===null) {
			return false
		}
		const stored = target_component.db_data?.entries?.find(item => item?.id===entry_id)
		return stored!==undefined && is_equal(entry, stored)
	}

	return !request_failed(save_response)
}//end save_landed





/**
* Soft worker errors (v6 40bf5eaacf): the chosen model cannot run here — it has no model for
* the pair, needs a GPU the browser does not offer, or does not fit in memory. The worker is
* still fine; the run RESOLVES {result:false} with the worker's message, which names what to
* try instead. Nothing was saved.
* @type {string[]}
*/
const SOFT_ERROR_CODES = ['no_model', 'unsupported_lang', 'unsupported_pair', 'needs_webgpu', 'model_too_large']



/**
* TRANSLATE_COMPONENT_BROWSER
* Translate one source component into one target component fully client-side,
* streaming partial results into the target component's DOM and persisting the
* final result via component.save() + component.refresh().
*
* This is the primary export consumed by both tool_lang (single-pair) and
* tool_lang_multi (translate-all-languages loop). It wraps the entire
* async pipeline in a single Promise so callers can await or chain it.
*
* Worker communication (see browser_transformer.js for the full protocol):
*   Main → Worker: { run_id, options: { blocks[], sourceLangCode, targetLangCode, device, dtype, engine, model } }
*   Worker → Main: 'init' | 'on_chunk' | 'end' | 'on_block_error' | 'cancelled' | 'error', each
*   with the run_id it answers; any other id is ignored (RDA-919)
* A component with several values is translated one value per worker run and saved once, when
* every value passed. Runs wait their turn: one at a time on the shared worker.
*
* Before the worker starts, a run with no model definition (`model` null: none offered) or a
* source/target language with no locale code resolves {result:false, code:'no_model' |
* 'unsupported_lang'} (soft: nothing touched, the worker never started).
*
* Before the worker starts, the run is REFUSED (rejects, nothing touched) when a component
* is not in 'edit' mode (v6: in list/tm mode the value is truncated rendered HTML, not the
* raw marks — saving it back would destroy the record), the source is empty, or the
* source's own text contains token-shaped text (source_has_token_shaped_text).
*
* Data-model update on 'end' — ONLY for a run that passed every check:
*   Both `target_component.data.value[]` (legacy) and `target_component.data.entries[]`
*   (v7) are updated before save(). Each value keeps its item's shared id (target_entry_id).
*
* Refusals on 'end' (nothing saved, the target's own data put back, the reason named in
* the status area, the Promise REJECTS):
*   1. a block was lost (the worker SKIPS a failed block — 'on_block_error');
*   2. the result is empty (it would BLANK the target language);
*   3. a mark or tag cannot be accounted for, a mark sits outside the text, or the result
*      is a repetition loop (validate_translation → refused).
* Positions WE chose (repaired, reordered, invented tokens removed) are saved and the
* resolve says so: {result:true, msg:'OK. Translation saved with warnings', warnings:report}
* — the status area lists them (owner ruling Q2, 2026-11-22: save with warning, no
* accept/discard step).
*
* @param {Object} options
* @param {Object}        options.source_component           - Initialised component
*                                                             supplying the source text.
* @param {Object}        options.target_component           - Initialised component that
*                                                             will receive and save the
*                                                             translated text.
* @param {string}        options.source_lang                - Dédalo lang code, e.g. 'lg-eng'.
* @param {string}        options.target_lang                - Dédalo lang code, e.g. 'lg-spa'.
* @param {string}        [options.device='webgpu']          - 'webgpu' or 'wasm' (CPU).
* @param {string|null}   [options.dtype]                    - quantisation override (the q4/q8
*                                                             choice, among the model's pinned dtypes); null:
*                                                             the model's own dtype.
* @param {string}        [options.engine]                   - model name (browser_models.js);
*                                                             informative only — the worker
*                                                             runs `model`, never a name lookup.
* @param {Object|null}   [options.model]                    - the selected model's definition,
*                                                             one the installation OFFERS
*                                                             (selected_browser_options); null
*                                                             → soft refusal 'no_model'.
* @param {Array}         [options.alternatives]             - the offered models
*                                                             [{name, label, requires_webgpu}]
*                                                             a needs_webgpu / model_too_large
*                                                             refusal may suggest.
* @param {HTMLElement}   options.status_container           - Element for status/progress text.
* @param {HTMLElement|null} [options.streaming_overlay]     - Overlay element shown while
*                                                             translation is streaming.
* @param {HTMLElement|null} [options.streaming_overlay_content] - Inner element of the
*                                                             overlay; receives incremental HTML.
* @param {Array|null}    [options.json_langs]               - Pre-fetched lang-registry array.
* @param {Object}        options.owner_scope                - lifecycle.js scope of the calling tool
*                                                             (instance_scope): it holds the shared
*                                                             worker (P2-24).
* @param {Function}      [options.get_label]                - Tool label resolver: (key, ...args) => string
*                                                             (args fill the label's %s slots).
*                                                             Defaults to identity (key => key).
* @returns {Promise<{result: boolean, msg: string, warnings?: Object|null, code?: string}>}
*   Resolves {result:true} only when the save ANSWERED that the value is stored
*   (save_landed); `warnings` is the validate_translation report when positions were
*   chosen by us, else null. Resolves {result:false} on a cancellation or a soft worker
*   error (`code`). Rejects on every refusal above, a fatal worker error, an exception in
*   the message handler and a save that did not land. Rejection (not a resolve carrying
*   result:false) is load-bearing: a caller that counts resolves as done must never count
*   a refused run.
*/
export const translate_component_browser = async function(options) {

	// options
		const source_component			= options.source_component
		const target_component			= options.target_component
		const source_lang				= options.source_lang
		const target_lang				= options.target_lang
		const device					= options.device || 'webgpu'
		const dtype						= options.dtype || null
		const engine					= options.engine || null
		const model						= options.model || null
		const alternatives				= Array.isArray(options.alternatives) ? options.alternatives : []
		const status_container			= options.status_container
		const streaming_overlay			= options.streaming_overlay || null
		const streaming_overlay_content	= options.streaming_overlay_content || null
		const owner_scope				= options.owner_scope
		const get_label					= typeof options.get_label==='function'
			? options.get_label
			: (key) => key // identity fallback: show raw key when no label map is provided

	// what a run resolves with when the tool that asked for it closed
		const owner_ended = () => ({result: false, msg: 'Translation cancelled', code: 'owner_ended'})

	// refuse_before_run. Nothing has been touched yet: name the reason and reject.
		const refuse_before_run = function(lines) {
			if (status_container) {
				status_container.classList.remove('hide')
				status_container.classList.remove('loading_status')
				status_container.replaceChildren(status_lines_node('error', lines))
			}
			return Promise.reject(new Error(lines.join(' ')))
		}

	// mode guard (v6 40bf5eaacf). Only in 'edit' mode does component_text_area expose the
	// raw bracket marks this pipeline reads and writes; in list/tm mode data.value is
	// rendered HTML truncated for display — the marks would not be found, and saving that
	// string back would destroy the record.
		for (const component of [source_component, target_component]) {
			const mode = component?.mode || component?.context?.mode
			if (mode && mode!=='edit') {
				return refuse_before_run([
					`Translation requires components in 'edit' mode; got '${mode}'.`
				])
			}
		}

	// what the value is: markup or plain characters. Guessing one for a class this engine
	// does not know would rewrite the text (RDA-892)
		const render_class = target_component.context?.render_class ?? source_component.context?.render_class ?? 'html'
		if (!TRANSLATABLE_CLASSES.includes(render_class)) {
			return refuse_before_run([
				`This engine does not translate a component of class '${render_class}'.`
			])
		}

	// refuse_soft_before_run. The choice cannot run here (no model offered, a language the
	// model cannot be told): nothing touched, nothing saved — say so and resolve
	// {result:false, code}, like a soft worker error (the worker is never started).
		const refuse_soft_before_run = function(code, msg) {
			if (status_container) {
				status_container.classList.remove('hide')
				status_container.classList.remove('loading_status')
				status_container.replaceChildren(status_lines_node('warning', [
					msg,
					get_label('nothing_saved') || 'Nothing was saved. The existing text in the target language is unchanged.'
				]))
			}
			return Promise.resolve({ result : false, msg : msg, code : code })
		}

	// the model: the definition of one the installation OFFERS (selected_browser_options).
	// No fallback — the worker would have to guess, and could guess a model not offered.
		if (!model || typeof model.name!=='string' || !model.name) {
			return refuse_soft_before_run(
				'no_model',
				get_label('translation_no_model')
					|| 'Translation not started: this installation offers no browser translation model'
			)
		}

	// language mapping. A language without a locale is REFUSED (no 'en' fallback: it would be
	// translated as English and saved as the target language's text).
		const json_langs = options.json_langs || await get_json_langs() || []

		const source_lang_code = dedalo_to_locale(source_lang, json_langs)
		const target_lang_code = dedalo_to_locale(target_lang, json_langs)
		for (const [dedalo_lang, code] of [[source_lang, source_lang_code], [target_lang, target_lang_code]]) {
			if (!code) {
				return refuse_soft_before_run(
					'unsupported_lang',
					get_label('translation_lang_unmapped', dedalo_lang)
						|| `Translation not started: the language ${dedalo_lang} has no locale code a translation model understands`
				)
			}
		}

	// source → tokens + Markdown → segments → blocks (prepare_translation); a source whose
	// own text looks like a token is refused before the model starts
	// every value of the field, less the ones with nothing to translate
		const source_values = get_source_values(source_component)
			.map(item => ({ ...item, prepared : prepare_translation(item.text, render_class) }))
			.filter(item => item.prepared.refused || item.prepared.blocks.length>0)
		const prepared_values = source_values.map(item => item.prepared)
		if (source_values.length<1) {
			return refuse_before_run([
				get_label('source_empty') || 'The source language has no text to translate',
				get_label('nothing_saved') || 'Nothing was saved. The existing text in the target language is unchanged.'
			])
		}
		if (prepared_values.some(prepared => prepared.refused)) {
			return refuse_before_run([
				get_label('translation_token_collision')
					|| 'Translation refused: the text contains [[[n]]]-like sequences that the translation markers would be confused with',
				get_label('nothing_saved') || 'Nothing was saved. The existing text in the target language is unchanged.'
			])
		}
		// blocks of the values before each one, and of all: the run counts as one text
		const block_offsets	= prepared_values.map((item, i) =>
			prepared_values.slice(0, i).reduce((sum, previous) => sum + previous.blocks.length, 0)
		)
		const total_blocks	= prepared_values.reduce((sum, item) => sum + item.blocks.length, 0)

	// held from now on (P2-24), so the model outlives a tool that closes while this waits
		if (!get_browser_worker(owner_scope)) {
			// the tool was closed before the run could start: nothing to translate into
			return owner_ended()
		}

	// a cancel requested from now on wins over an 'end' already on its way
		const cancels_before	= cancel_count
		const cancel_requested	= () => cancel_count!==cancels_before

	// one run at a time on the shared worker (RDA-919): wait for the ones asked for before,
	// or for this tool's close
		const { ready, done : end_turn } = take_turn()
		let stop_waiting = () => {}
		await Promise.race([
			ready,
			new Promise((resolve) => { stop_waiting = owner_scope.add(resolve) })
		])
		stop_waiting()

	// reusable worker (model cached across calls); null when the tool closed meanwhile
		let translate_worker = null
		try {
			translate_worker = get_browser_worker(owner_scope)
		} catch (error) {
			end_turn()
			throw error
		}
		if (!translate_worker || cancel_requested()) {
			end_turn()
			return translate_worker
				? {result: false, msg: 'Translation cancelled'}
				: owner_ended()
		}

	// the run belongs to its tool (P2-24): forgotten when the run settles, run by the
	// tool's close while it is still going (see run_handler below)
	let release_run	= () => {}
	let settled		= false

	// wrap in a Promise to allow the caller to await completion
	const run = new Promise(function(resolve_run, reject_run){

		// settled at once, not when the caller's await comes round: a late message of a
		// finished run writes nothing
		const resolve	= (value) => { settled = true; resolve_run(value) }
		const reject	= (error) => { settled = true; reject_run(error) }

		// the value being translated, the finished ones, and the id its messages carry
		let current		= 0
		const finished	= []
		let run_id		= null

		if (status_container) {
			status_container.classList.remove('hide')
			status_container.classList.add('loading_status')
		}

		// show streaming overlay over the target component
		if (streaming_overlay) {
			streaming_overlay.classList.remove('hide')
			if (streaming_overlay_content) {
				streaming_overlay_content.innerHTML = ''
			}
		}

		// failed_blocks. Every 'on_block_error' the worker posts for THIS run — the
		// worker SKIPS a failed block, so its accumulated text is short by exactly those
		// paragraphs. 'end' also carries the worker's own list (data.failed_blocks); both
		// are merged by block number and 'end' refuses while either is non-empty.
			const failed_blocks = []
			const add_failed_block = function(item) {
				const block = item.block + block_offsets[current]
				if (!failed_blocks.some(failed => failed.block===block)) {
					failed_blocks.push({
						block	: block,
						total	: total_blocks,
						message	: item.message,
						code	: item.code ?? null,
						detail	: item.detail ?? ''
					})
				}
			}

		// target_data_snapshot. The target component's data as it was BEFORE any
		// partial result was streamed into it: 'on_chunk' writes the in-progress
		// translation straight into target_component.data.value, so a refused run
		// must put this back or the truncated text stays on screen looking saved.
		// has_value / has_entries keep the "key was absent" case distinct from
		// "key was present and empty" — a component that had no value must keep
		// having none.
			const target_data_snapshot = {
				has_value	: Object.hasOwn(target_component.data, 'value'),
				value		: clone(target_component.data.value ?? null),
				has_entries	: Object.hasOwn(target_component.data, 'entries'),
				entries		: clone(target_component.data.entries ?? null)
			}

		/**
		* TARGET_MOVED
		* Whether the target component left the language of this run (its language select was
		* used meanwhile). Its data is then another language's: never read, written or saved.
		* @return {boolean}
		*/
		const target_moved = function() {
			return target_component.lang!==undefined && target_component.lang!==target_lang
		}

		/**
		* RESTORE_TARGET_DATA
		* Undo the streaming preview: put target_component.data back to the snapshot
		* and re-render the component from it.
		*
		* Every run that does not save MUST call this. 'on_chunk' writes the partial
		* translation into the live instance data, so leaving it there hands the next
		* change_value/save of that component a machine-made fragment to persist —
		* the same silent overwrite, only deferred.
		* @return void
		*/
		const restore_target_data = function() {

			// it shows another language's data now: the snapshot is not that language's
				if (target_moved()) {
					return
				}

			// restore the pre-run data (delete the key when there was none)
				if (target_data_snapshot.has_value) {
					target_component.data.value = clone(target_data_snapshot.value)
				}else{
					delete target_component.data.value
				}
				if (target_data_snapshot.has_entries) {
					target_component.data.entries = clone(target_data_snapshot.entries)
				}else{
					delete target_component.data.entries
				}

			// re-render from the restored data. build_autoload:false rebuilds the
			// instance from its own data (common.refresh step 4) instead of
			// re-fetching — and that data IS the stored value, because these paths
			// never called save(). common.refresh returns false without rebuilding when
			// the instance status is not 'rendered'; the restored data is what any later
			// render reads either way, and the caller's outcome does not depend on it.
				Promise.resolve()
				.then(function(){
					return target_component.refresh({
						build_autoload : false
					})
				})
				.catch(function(refresh_error){
					// a failed re-render does not change the outcome: nothing was written
					console.error('Refresh failed after a translation that saved nothing:', refresh_error)
				})
		}//end restore_target_data

		const hide_overlay = function() {
			if (streaming_overlay) {
				streaming_overlay.classList.add('hide')
			}
		}

		/**
		* REFUSE_RUN
		* Abandon the translation WITHOUT WRITING ANYTHING: put the target
		* component's own data back, re-render it from that data, name what went
		* wrong in the status area and reject.
		* @param {Array<string>} lines - operator-facing message, one line each.
		* @return void
		*/
		const refuse_run = function(lines) {

			hide_overlay()

			restore_target_data()

			if (status_container) {
				status_container.classList.remove('loading_status')
				status_container.replaceChildren(status_lines_node('error', lines))
			}

			reject(new Error(lines.join(' ')))
		}//end refuse_run

		/**
		* FAIL_SAVE
		* The translation was complete but its save did not land. Unlike refuse_run,
		* the target data is NOT put back: component_common's save() registered the
		* edit as unsaved (marks + failed_changed_data), and its retry/unsaved-data
		* guard owns it from here. Names the failure (TEXT only, DS-1) and rejects —
		* a resolve would be counted as ok by both callers.
		* @param {Array<string>} lines - operator-facing message, one line each.
		* @return void
		*/
		const fail_save = function(lines) {

			if (status_container) {
				status_container.classList.remove('loading_status')
				status_container.replaceChildren(status_lines_node('error', lines))
			}

			reject(new Error(lines.join(' ')))
		}//end fail_save

		/**
		* PREVIEW_HTML
		* The accumulated translation of the current value with its marks and tags put back, in
		* its stored form — for display only;
		* the decision on them is taken at 'end'.
		* @param {string} accumulated - document-wide-token Markdown
		* @return {string}
		*/
		const preview_html = function(accumulated) {
			const prepared = prepared_values[current]
			return to_stored_form(
				prepared,
				restore_placeholders(prepared.to_html(accumulated), prepared.placeholders).text
			)
		}

		/**
		* ON_END
		* The worker has stopped. It posts 'end' whether or not every block translated, so
		* this decides between SAVING a result that passed every check and REFUSING one
		* that did not. Nothing above the refusals may report success or touch the stored
		* value.
		* @param {Object} data - the 'end' payload
		* @return void
		*/
		const on_end = function(data) {

			// the operator stopped the run: an 'end' already on its way does not save
			if (cancel_requested()) {
				on_cancelled()
				return
			}

			for (const item of (data.failed_blocks || [])) {
				add_failed_block(item)
			}

			// REFUSAL 0 — the target panel shows another language: the save would replace
			// THAT language's text with this one.
			if (target_moved()) {
				refuse_run([
					get_label('translation_target_changed') || 'Translation refused: the target language was changed during the run',
					get_label('nothing_saved') || 'Nothing was saved. The existing text in the target language is unchanged.',
					get_label('translation_retry') || 'Run the translation again to retry.'
				])
				return
			}

			// REFUSAL 1 — blocks were lost.
			// The accumulated text is missing those paragraphs. Saving it would
			// overwrite the target language's existing text — which may be a
			// human translation — with a shorter machine one. Name the lost blocks
			// (capped at MAX_LISTED) and state that the existing text is intact.
			if (failed_blocks.length > 0) {

				const MAX_LISTED	= 10
				const block_label	= get_label('block_error') || 'Block error'

				const lines = [
					`${get_label('translation_incomplete') || 'Translation refused: the model failed on part of the text'} (${failed_blocks.length}/${total_blocks})`
				]
				const listed = Math.min(failed_blocks.length, MAX_LISTED)
				for (let i = 0; i < listed; i++) {
					const failed = failed_blocks[i]
					lines.push(`${block_label} ${failed.block}/${failed.total}: ${block_failure_text(failed, get_label)}`)
				}
				if (failed_blocks.length > MAX_LISTED) {
					lines.push(`… +${failed_blocks.length - MAX_LISTED}`)
				}
				lines.push(get_label('nothing_saved') || 'Nothing was saved. The existing text in the target language is unchanged.')
				lines.push(get_label('translation_retry') || 'Run the translation again to retry.')

				refuse_run(lines)
				return
			}

			// Prefer accumulated_text (streaming model); fall back to stringifying
			// the raw data payload for non-streaming worker implementations.
			const translated_md = data.accumulated_text ?? String(data)

			// tokens back in order, Markdown → HTML, marks and tags restored, validated
			// (finish_translation — the one chain, the identity round-trip gate runs it too)
			const { restored_text, report } = finish_translation(prepared_values[current], translated_md, data.repair_stats)

			// REFUSAL 2 — the run produced no text at all.
			// The source was checked non-empty before the worker was started, so an
			// empty result is a failure however the worker reached it. Saving it would
			// BLANK the target language and answer ok.
			if (!restored_text || restored_text.trim()==='') {
				refuse_run([
					get_label('translation_empty_result') || 'Translation refused: the model returned no text',
					get_label('nothing_saved') || 'Nothing was saved. The existing text in the target language is unchanged.',
					get_label('translation_retry') || 'Run the translation again to retry.'
				])
				return
			}

			// REFUSAL 3 — a mark or tag cannot be accounted for, a mark sits outside the
			// text, the structure moved or crossed, or the result is a loop (report, from
			// finish_translation: the marks are counted against the source directly;
			// repair_stats alone is not trusted).
			if (report.refused) {
				refuse_run([
					get_label('translation_review_needed') || 'Translation needs review before saving',
					...mark_report_lines(report, get_label),
					get_label('nothing_saved') || 'Nothing was saved. The existing text in the target language is unchanged.',
					get_label('translation_retry') || 'Run the translation again to retry.'
				])
				return
			}

			// this value passed every check. The next one, or — with every value in hand —
			// the save: a run that refuses any value has written none
			finished.push({ restored_text, report })
			if (finished.length < prepared_values.length) {
				current++
				post_value()
				return
			}
			save_run()
		}//end on_end

		/**
		* SAVE_RUN
		* Every value translated and accepted: store them in ONE save.
		* @return void
		*/
		const save_run = function() {

			// (!) NOT 'completed' yet: that is only true once the save has
			// answered that the value is stored (see save_landed below).
			hide_overlay()

			const report		= merge_reports(finished.map(item => item.report))
			const mark_lines	= mark_report_lines(report, get_label)

			// v7 entry objects, each under its item's shared id (target_entry_id)
			// (!) the id may be null for brand-new components with no prior data;
			// in that case the server assigns an id on save and returns it in the response.
			const target_entries	= target_component.data.entries || []
			const entries			= finished.map((item, i) => {
				const id = target_entry_id(source_values[i], target_entries)
				return id!==null
					? { id : id, value : item.restored_text }
					: { value : item.restored_text }
			})

			// update the live data: entries (v7 data model) and the legacy value array
				const place_of = (entry, i) => {
					const at = entry.id===undefined
						? source_values[i].key
						: target_entries.findIndex(item => String(item?.id)===String(entry.id))
					return at>=0 && at<target_entries.length ? at : -1
				}
				const places = entries.map(place_of)
				target_component.data.entries = target_entries
				entries.forEach((entry, i) => {
					if (places[i]===-1) {
						target_entries.push(entry)
					}else{
						target_entries[places[i]] = entry
					}
				})
				target_component.data.value = target_entries.map(item => item?.value ?? item)

			const save_items = entries.map((entry, i) => ({
				action	: 'update',
				id		: entry.id ?? null,
				value	: entry,
				...(entries.length>1 ? { key : source_values[i].key } : {})
			}))
			// THE OUTCOME IS WHAT THE SAVE ANSWERED (T1-P01). component_common's
			// save() never rejects: a failed save RESOLVES its failure envelope, a
			// pre-wire refusal resolves `client.refused`, a skip resolves the skip
			// marker (Q8.1). The failed edit is NOT restored
			// here: save() already registered it as unsaved data.
			Promise.resolve()
			.then(function(){
				return target_component.save(save_items)
			})
			.then(function(save_response){
				if (!entries.every(entry => save_landed(target_component, save_response, entry))) {
					const lines = [
						get_label('translation_save_failed') || 'Translation not saved: the save failed'
					]
					if (request_failed(save_response)) {
						lines.push(error_text(save_response.error))
					}
					lines.push(get_label('translation_retry') || 'Run the translation again to retry.')
					fail_save(lines)
					return
				}
				// positions WE chose are saved but never reported as a clean completion:
				// the operator checks them
				const with_warnings = report.uncertain_count > 0
				if (status_container) {
					status_container.classList.remove('loading_status')
					status_container.replaceChildren(with_warnings
						? status_lines_node('warning', [
							get_label('translation_saved_with_warnings') || 'Translation saved — check the marks',
							...mark_lines
						])
						: status_lines_node('success_text', [
							get_label('translation_completed') || 'Translation completed'
						])
					)
				}
				resolve(with_warnings
					? {result: true, msg: 'OK. Translation saved with warnings', warnings: report}
					: {result: true, msg: 'OK. Translation completed', warnings: null})
				// the value is stored: a failed repaint does not change that outcome
				Promise.resolve()
				.then(function(){
					return target_component.refresh({
						build_autoload : false
					})
				})
				.catch(function(refresh_error){
					console.error('Refresh failed after a saved translation:', refresh_error)
				})
			})
			.catch(function(save_error){
				// a throwing save door (not component_common's): nothing is known stored
				console.error('Save failed after translation:', save_error)
				fail_save([
					get_label('translation_save_failed') || 'Translation not saved: the save failed',
					String(save_error?.message || save_error || ''),
					get_label('translation_retry') || 'Run the translation again to retry.'
				].filter(Boolean))
			})
		}//end save_run

		/**
		* ON_CANCELLED
		* The operator stopped the run. Nothing was saved, but 'on_chunk' left a fragment
		* in the live instance data — put the target's own value back.
		* @return void
		*/
		const on_cancelled = function() {
			hide_overlay()
			restore_target_data()
			if (status_container) {
				status_container.classList.remove('loading_status')
				status_container.textContent = get_label('translation_cancelled') || 'Translation cancelled'
			}
			resolve({result: false, msg: 'Translation cancelled'})
		}//end on_cancelled

		/**
		* HANDLE_MESSAGE
		* One worker message.
		* @param {string} status
		* @param {Object} data
		* @return void
		*/
		const handle_message = function(status, data) {

			switch (status) {

				// model is being downloaded and initialised; show progress percentage
				case 'init': {

					const progress		= data.progress
					const status_text	= data.status
					const device_text	= data.device

					// 'setting_up' label shown after model is loaded (GPU path);
					// 'procesing' (sic) is reused on the WASM path during model compile.
					const process_label = device_text==='webgpu' ? 'setting_up' : 'procesing'

					// 'ready'            — model is compiled, about to start translating
					// 'fallback_to_wasm' — WebGPU failed for a small model; the worker
					//                      fell back to WASM CPU
					// (other)            — model is still downloading/compiling
					const label = status_text==='ready'
						? get_label( process_label )
						: (status_text==='fallback_to_wasm')
							? (get_label('gpu_unavailable') || 'GPU unavailable, switching to CPU')
							: get_label( 'initializing' )

					// progress is a 0–100 number during download; absent once loading is done.
					const loaded = (progress)
						? ` : ${parseInt(progress).toString().padStart(2, 0)}%`
						: (status_text==='ready')
							? ''
							: ' : 00%'
					if (status_container) {
						status_container.textContent = `${label}${loaded}`
					}
					break;
				}

				// translation chunk received; stream into the target component
				case 'on_chunk': {

					if (status_container) {
						status_container.classList.remove('loading_status')
						const procesing_label = get_label('procesing') || 'Procesing'
						const remaining_label = get_label('remaining') || 'remaining'
						const remaining = data.remaining + total_blocks - block_offsets[current] - prepared_values[current].blocks.length
						status_container.innerText = `${procesing_label} (${remaining} ${remaining_label})`
					}

					// the accumulated translation, marks restored, into the component's live
					// data (put back by restore_target_data on every run that does not save)
					const html_accumulated = preview_html(data.accumulated_text)
					if (!target_moved()) {
						if (!target_component.data.value) {
							target_component.data.value = []
						}
						target_component.data.value[source_values[current].key] = html_accumulated
					}
					if (streaming_overlay_content) {
						// Machine translation of record text: rendered by the TARGET
						// component's server class (text_area 'html' passes, anything
						// else is escaped) — the ONE escaper, render_escape_tripwire.
						streaming_overlay_content.innerHTML = render_value(html_accumulated, target_component.context?.render_class)
					}
					break;
				}

				case 'end': {
					on_end(data)
					break;
				}

				// per-block failure. Non-fatal FOR THE WORKER (it skips the block and
				// translates the rest) but fatal for the RESULT. Record it — 'end' refuses
				// while failed_blocks is non-empty — and keep the run going so the operator
				// sees the whole account at once.
				case 'on_block_error': {
					add_failed_block(data)
					console.warn(`Block ${data.block}/${data.total} failed: ${data.message}`)
					if (status_container) {
						const block_warn_label = get_label('block_error') || 'Block error'
						// the RUNNING COUNT, not only the last failure
						status_container.replaceChildren(status_lines_node('warning', [
							`${block_warn_label}: ${data.block + block_offsets[current]}/${total_blocks} (${failed_blocks.length})`
						]))
					}
					if (data.accumulated_text && streaming_overlay_content) {
						streaming_overlay_content.innerHTML = render_value(preview_html(data.accumulated_text), target_component.context?.render_class)
					}
					break;
				}

				case 'cancelled': {
					on_cancelled()
					break;
				}

				case 'error': {

					// SOFT: the chosen model cannot run here (v6). The worker is fine; say
					// what to try instead and resolve {result:false} — nothing was saved.
					if (SOFT_ERROR_CODES.includes(data.code)) {
						hide_overlay()
						restore_target_data()
						if (status_container) {
							status_container.classList.remove('loading_status')
							status_container.replaceChildren(status_lines_node('warning', [String(data.message || data.code)]))
						}
						resolve({result: false, msg: String(data.message || data.code), code: data.code})
						break;
					}

					// fatal worker error; dispose worker and reject. Whatever had already
					// been streamed into the target component is a fragment of a run that
					// died — put the target's own value back.
					terminate_slot(live_slot)
					hide_overlay()
					restore_target_data()
					if (status_container) {
						status_container.classList.remove('loading_status')
					}
					const error_msg = data.message || data.name || String(data)
					console.error('Worker error details:', data)
					if (status_container) {
						// worker/engine text (exception message, file path): TEXT only (DS-1)
						status_container.replaceChildren(error_node(error_msg))
					}
					reject(new Error(error_msg))
					break;
				}
			}
		}//end handle_message

		// handle messages sent back from the worker.
		// An exception here (a malformed message, a converter bug) must not leave the
		// run hanging with the streamed fragment in the live data: the worker is told to
		// stop, this run stops listening, the target's own value is put back, the
		// overlay comes down and the Promise REJECTS (A1-02 review).
		const run_handler = function(e) {
			// an answer to another run, or to this one after it ended (RDA-919): the worker
			// is shared, and its text is in the other run's language
			if (settled || e.data?.run_id!==run_id) {
				return
			}
			try {
				handle_message(e.data?.status, e.data?.data)
			} catch (handler_error) {
				console.error('Translation message handler failed:', handler_error)
				translate_worker.onmessage = null
				translate_worker.postMessage({ cancel : true, run_id })
				hide_overlay()
				restore_target_data()
				if (status_container) {
					status_container.classList.remove('loading_status')
					status_container.replaceChildren(status_lines_node('error', [
						String(handler_error?.message || handler_error),
						get_label('nothing_saved') || 'Nothing was saved. The existing text in the target language is unchanged.'
					]))
				}
				reject(handler_error instanceof Error ? handler_error : new Error(String(handler_error)))
			}
		}
		translate_worker.onmessage = run_handler

		// the tool closed mid-run (P2-24): the worker may be shared with a tool still open,
		// so only THIS run is stopped — and only while the worker still talks to it (a later
		// run of another tool owns the handler then). Nothing more is written into the
		// closed tool's components; the caller's await ends as a cancel.
		release_run = owner_scope.add(function() {
			if (settled) {
				return // the run is over: the release only lets go, it stops nothing
			}
			if (translate_worker.onmessage===run_handler) {
				translate_worker.onmessage	= null
				translate_worker.onerror	= null
				translate_worker.postMessage({ cancel : true, run_id })
			}
			resolve(owner_ended())
		})

		// handle uncaught runtime errors from the worker
		// onerror fires for script-level failures (parse errors, missing imports)
		// that the worker itself cannot catch. These are always fatal — dispose
		// the broken worker so a fresh one is created on the next call.
		translate_worker.onerror = function(e) {
			const msg = e.message || e.filename || 'Unknown worker error'
			console.error('Worker error [browser_transformer]:', msg, e)
			terminate_slot(live_slot)
			hide_overlay()
			// same as the fatal 'error' case: nothing was saved, so nothing partial
			// may be left in the component's live data
			restore_target_data()
			if (status_container) {
				status_container.classList.remove('loading_status')
				// worker/engine text (exception message, file path): TEXT only (DS-1)
				status_container.replaceChildren(error_node(msg))
			}
			reject(e)
		}

		/**
		* POST_VALUE
		* Hand the current value's blocks to the worker, as a run of its own id.
		* camelCase property names (sourceLangCode / targetLangCode) are required by
		* the browser_transformer worker's message-handling contract.
		* @return void
		*/
		const post_value = function() {
			run_id = ++last_run_id
			translate_worker.postMessage({
				run_id	: run_id,
				options	: {
					blocks			: prepared_values[current].blocks,
					mark_patterns	: mark_pattern_sources(),
					sourceLangCode	: source_lang_code,
					targetLangCode	: target_lang_code,
					device			: device,
					dtype			: dtype,
					engine			: engine,
					model			: model,
					alternatives	: alternatives
				}
			})
		}//end post_value
		post_value()
	})

	// a settled run lets go of its tool (one registration per run, not per tool life)
	return run.finally(() => {
		release_run()
		end_turn()
	})
}//end translate_component_browser



// @license-end
